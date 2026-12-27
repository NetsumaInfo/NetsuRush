// @ts-check
// Worker thread of the code mode sandbox (see sandbox.js): one script in QuickJS compiled to
// WebAssembly. The script sees no Node API, no file, no network, no timer: only the host functions
// given here. Tool calls are posted to the parent, which carries them out.
//
// QuickJS's own time limit counts the script's instructions, so a heavy built-in (a huge string, an
// exhausted memory) can overrun it. Each message handled is therefore acknowledged, and the parent
// kills this thread when an acknowledgement is late.

const { parentPort, workerData } = require('worker_threads');
const { shapeResult } = require('./shape');
const { MAX_CALLS, MAX_NAME_CHARS, MAX_ARGS_CHARS, MAX_ALL_ARGS_CHARS, MAX_ERROR_CHARS, MAX_LOG_CHARS, MAX_SHOWN, MAX_STORE_CHARS } = require('./limits');

const MEMORY_BYTES = 64 * 1024 * 1024;
/// QuickJS counts that limit itself, in this same memory. This one holds without it: WebAssembly cannot
/// go past it. It also has room for QuickJS's own data and for a result on its way in. In 64 KB pages.
const WASM_PAGES = { initial: 256, maximum: 4096 };
/// Low enough for QuickJS to report a runaway recursion itself, before this thread's own stack ends.
const STACK_BYTES = 128 * 1024;
/// What a line costs on top of its text: without it, empty lines would be free.
const LINE_CHARS = 8;
/// What a message already cut says about it: it is not cut again for that.
const CUT_CHARS = 100;

/// Evaluated before the script. Its value is the function that starts it; the host functions stay in
/// its closure, so a script cannot reach them under their raw form.
const PRELUDE = `((hostCall, hostShow, hostLog, hostDone, hostKeep, storeJson, jobsJson) => {
  const text = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.message;
    const json = JSON.stringify(v);
    return json === undefined ? String(v) : json;
  };
  const invoke = async (tool, action, args, waitMs) => {
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new TypeError(tool + (action ? '.' + action : '') + ' takes one object of named parameters');
    }
    return JSON.parse(await hostCall(tool, action || '', JSON.stringify(args || {}), waitMs || 0));
  };
  const jobs = JSON.parse(jobsJson);
  const at = (value, path) => String(path).split('.').reduce((v, key) => (v === null || v === undefined ? undefined : v[key]), value);
  const look = (call, id, waitMs) => invoke(call.tool, call.action, Object.assign({}, call.args, { [call.arg]: id }), waitMs);
  const named = (get) => ({ get: (_, key) => (typeof key !== 'string' || key === 'then' ? undefined : get(key)) });
  const tool = (name) => new Proxy((args) => invoke(name, '', args), named((action) => (args) => invoke(name, action, args)));
  const helpers = {
    show: (...results) => { for (const r of results.flat()) hostShow(r && typeof r === 'object' ? String(r._media || '') : String(r)); },
    job: async (started) => {
      if (!jobs || !started || typeof started !== 'object' || (jobs.flag && !at(started, jobs.flag))) return started;
      const id = at(started, jobs.id);
      if (id === undefined || id === null || id === '') return started;
      let state = started;
      for (let looks = 0; ; looks += 1) {
        const now = String(at(state, jobs.state) ?? '').toLowerCase();
        if (jobs.done.includes(now)) break;
        if (jobs.failed.includes(now) || (looks > 0 && jobs.running && !jobs.running.includes(now))) {
          const why = at(state, jobs.error);
          throw new Error('job ' + text(id) + ' ' + (now || 'has no state') + (why ? ': ' + text(why) : ''));
        }
        // The host waits: the script has no timer. Each look is a call, like any other.
        state = await look(jobs.status, id, Math.min(jobs.every[0] * Math.pow(2, looks), jobs.every[1]) * 1000);
      }
      if (jobs.result) return look(jobs.result, id, 0);
      return jobs.output ? at(state, jobs.output) : state;
    },
  };
  globalThis.nr = new Proxy({}, named((key) => helpers[key] || tool(key)));
  globalThis.store = JSON.parse(storeJson);
  const log = (...parts) => hostLog(parts.map(text).join(' '));
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  const stringify = JSON.stringify;
  hostKeep(() => { try { return stringify(globalThis.store) || '{}'; } catch { return ''; } });
  return (main) => {
    (async () => {
      let value = await main();
      // A map() over an async function without Promise.all would otherwise come back as [{}, {}].
      if (Array.isArray(value)) value = await Promise.all(value);
      return stringify(value);
    })().then(
      (json) => hostDone(true, json === undefined ? '' : json),
      (e) => {
        const at = e && e.stack ? (String(e.stack).match(/script\\.js:(\\d+)/) || [])[1] : '';
        hostDone(false, e === null ? 'the script ran out of memory, or threw null' : text(e), at ? ' (line ' + at + ')' : '');
      },
    );
  };
})`;

/**
 * @typedef {Object} Outcome
 * @property {boolean} ok
 * @property {string} [json]   the script's return value as JSON; absent when it returned nothing
 * @property {string} [error]
 * @property {import('./shape').Shaped} [shaped]  instead of `json`, when asked for
 * @property {string} [store]  JSON of `store` at the end, absent when it could not be read
 * @property {boolean} [storeTooLarge]  and so it is not given
 * @property {number} [notSent]  calls of a script that failed which never left
 * @property {string[]} shown  ids passed to nr.show
 */

/** @param {import('worker_threads').MessagePort} port @param {{ code:string, store:string, sliceMs:number, concurrency:number, shape?:{ whole:boolean }, jobs?:string }} data */
async function main(port, { code, store, sliceMs, concurrency, shape, jobs }) {
  const { newQuickJSWASMModuleFromVariant, newVariant } = require('quickjs-emscripten-core');
  const { Memory } = /** @type {any} */ (globalThis).WebAssembly;
  const variant = /** @type {any} */ (require('@jitl/quickjs-wasmfile-release-sync'));
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant.default || variant, { wasmMemory: new Memory(WASM_PAGES) }));
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  let sliceEnd = 0;
  let overran = false;
  /// Over a limit, or halted by the parent: the script does not go on, and nothing more leaves.
  let stopped = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > sliceEnd) overran = true;
    return overran || stopped;
  });
  const vm = runtime.newContext();

  /** @type {Outcome | null} */
  let outcome = null;
  let ended = false;
  let active = 0;
  let callSeq = 0;
  let argChars = 0;
  let logChars = 0;
  let notSent = 0;
  /** @type {any} */
  let snapshot = null;
  /** @type {(()=>void)[]} */
  const queue = [];
  /** @type {Map<number, any>} */
  const waiting = new Map();
  /** @type {string[]} */
  const shown = [];

  const finish = (/** @type {Outcome} */ result) => {
    if (ended) return;
    ended = true;
    if (notSent) result.notSent = notSent;
    const { json, ...rest } = result;
    if (!shape || json === undefined) {
      port.postMessage({ type: 'end', outcome: result });
      return;
    }
    // Were it too long to go through, the parent already has all the rest.
    port.postMessage({ type: 'returned', outcome: rest });
    port.postMessage({ type: 'end', outcome: { ...rest, shaped: shapeResult(json, rest.store || store, shape.whole) } });
  };
  const crash = (/** @type {string} */ error) => finish({ ok: false, error, shown });

  /// The `store` as the script leaves it. It never gives more time: a script that replaces
  /// Promise.prototype.then can come here as often as it wants.
  const takeStore = () => {
    if (!snapshot) return {};
    const read = /** @type {any} */ (vm.callFunction(snapshot, vm.undefined));
    const kept = read.error ? '' : vm.getString(read.value);
    if (kept.length > MAX_STORE_CHARS) return { storeTooLarge: true };
    return kept ? { store: kept } : {};
  };

  /// The script has ended once it has settled AND no call is left: a forgotten `await` must not
  /// leave writes running after the agent has been told it is over.
  const settle = () => {
    if (ended) return;
    if (overran) { port.postMessage({ type: 'overran' }); return; }
    if (stopped) return;
    // Once the script has failed, a call not started yet is dropped rather than carried out.
    if (outcome && !outcome.ok) {
      notSent += queue.length;
      queue.length = 0;
    }
    while (active < concurrency && queue.length) { active += 1; /** @type {()=>void} */ (queue.shift())(); }
    if (active) return;
    finish(outcome || { ok: false, error: 'the script awaits something that can never resolve', shown });
  };

  /// Lets the script go on, then looks at where it stands.
  const pump = (/** @type {()=>void} */ enter) => {
    if (ended) return;
    sliceEnd = Date.now() + sliceMs;
    try {
      enter();
      const jobs = runtime.executePendingJobs();
      if (jobs.error && !overran && !stopped) {
        const error = vm.dump(jobs.error);
        crash(String((error && error.message) || error));
      }
    } catch (e) {
      if (!overran && !stopped) crash(`script engine failure: ${(e && /** @type {any} */ (e).message) || e}`);
    }
    settle();
  };

  const hostCall = vm.newFunction('call', (toolH, actionH, argsH, waitH) => {
    const id = (callSeq += 1);
    const name = (/** @type {any} */ handle) => vm.getString(handle).slice(0, MAX_NAME_CHARS + 1);
    /** @type {any} */
    const call = { type: 'call', id, tool: name(toolH), action: name(actionH), args: vm.getString(argsH), waitMs: waitH ? Number(vm.getNumber(waitH)) || 0 : 0 };
    if (call.args.length > MAX_ARGS_CHARS) {
      call.refusal = `its arguments are too large (${call.args.length} characters, limit ${MAX_ARGS_CHARS})`;
      call.args = '{}';
    }
    argChars += call.args.length;
    const limit = callSeq > MAX_CALLS ? `more than ${MAX_CALLS} calls in one script; use the actions that take lists, or split the work`
      : argChars > MAX_ALL_ARGS_CHARS ? `the arguments of this script's calls are too large in all (limit ${MAX_ALL_ARGS_CHARS} characters): split the work` : '';
    if (limit || stopped) {
      notSent += 1;
      if (!stopped) port.postMessage({ type: 'overused', error: limit });
      stopped = true;
      return { error: vm.newError(limit || 'stopped') };
    }
    const deferred = vm.newPromise();
    waiting.set(id, deferred);
    queue.push(() => port.postMessage(call));
    return deferred.handle;
  });
  const hostShow = vm.newFunction('show', (idH) => {
    const id = vm.getString(idH);
    if (!/^m\d+$/.test(id)) return { error: vm.newError('nr.show needs a result that has a _media field') };
    if (shown.includes(id)) return vm.undefined;
    if (shown.length >= MAX_SHOWN) return { error: vm.newError(`nr.show takes up to ${MAX_SHOWN} results in one script`) };
    shown.push(id);
    return vm.undefined;
  });
  const hostLog = vm.newFunction('log', (lineH) => {
    if (logChars >= MAX_LOG_CHARS) return;
    const line = vm.getString(lineH).slice(0, MAX_LOG_CHARS - logChars);
    logChars += line.length + LINE_CHARS;
    port.postMessage({ type: 'log', line });
    if (logChars >= MAX_LOG_CHARS) port.postMessage({ type: 'log', line: '(log limit reached, the rest is dropped)' });
  });
  const hostDone = vm.newFunction('done', (okH, textH, atH) => {
    const ok = !!vm.dump(okH);
    const text = vm.getString(textH);
    const error = ok ? '' : `${text.length > MAX_ERROR_CHARS + CUT_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}… (cut, ${text.length} characters)` : text}${vm.getString(atH).slice(0, 40)}`;
    outcome = { ok, shown, ...(ok ? (text ? { json: text } : {}) : { error }), ...takeStore() };
  });
  const hostKeep = vm.newFunction('keep', (snapshotH) => { if (!snapshot) snapshot = snapshotH.dup(); });

  port.on('message', (/** @type {any} */ reply) => {
    if (reply.halt) {
      notSent += queue.length;
      queue.length = 0;
      // Once only, and the script's own code does not run again: time to read its store.
      [sliceEnd, overran, stopped] = [Date.now() + sliceMs, false, false];
      const left = ended ? {} : takeStore();
      stopped = true;
      finish({ ok: false, error: reply.halt, shown, ...left });
      port.postMessage({ type: 'idle' });
      return;
    }
    const deferred = waiting.get(reply.id);
    waiting.delete(reply.id);
    active -= 1;
    pump(() => {
      if (reply.error === undefined) deferred.resolve(vm.newString(reply.json));
      else deferred.reject(vm.newError(reply.error));
    });
    port.postMessage({ type: 'idle' });
  });

  port.postMessage({ type: 'ready' });
  pump(() => {
    const start = vm.unwrapResult(vm.evalCode(PRELUDE, 'prelude.js'));
    // The body starts on the wrapper's own line, so reported line numbers are the script's.
    const body = /** @type {any} */ (vm.evalCode(`(async () => {${code}\n})`, 'script.js'));
    if (body.error) {
      const e = vm.dump(body.error);
      crash(`${(e && e.name) || 'Error'}: ${(e && e.message) || e}`);
      return;
    }
    const bound = vm.unwrapResult(vm.callFunction(start, vm.undefined, hostCall, hostShow, hostLog, hostDone, hostKeep, vm.newString(store), vm.newString(jobs || 'null')));
    vm.unwrapResult(vm.callFunction(bound, vm.undefined, body.value));
  });
  port.postMessage({ type: 'idle' });
}

if (parentPort) void main(parentPort, workerData);
