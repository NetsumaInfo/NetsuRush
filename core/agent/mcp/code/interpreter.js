// @ts-check
// Worker thread of the code mode sandbox (see sandbox.js): one script in QuickJS compiled to
// WebAssembly. The script sees no Node API, no file, no network, no timer: only the host functions
// given here. Tool calls are posted to the parent, which carries them out.
//
// QuickJS's own time limit counts the script's instructions, so a heavy built-in (a huge string, an
// exhausted memory) can overrun it. Each message handled is therefore acknowledged, and the parent
// kills this thread when an acknowledgement is late.

const { parentPort, workerData } = require('worker_threads');

const MEMORY_BYTES = 64 * 1024 * 1024;
/// Low enough for QuickJS to report a runaway recursion itself, before this thread's own stack ends.
const STACK_BYTES = 128 * 1024;
const MAX_LOG_CHARS = 8000;

/// Evaluated before the script. Its value is the function that starts it; the host functions stay in
/// its closure, so a script cannot reach them under their raw form.
const PRELUDE = `((hostCall, hostShow, hostLog, hostDone, storeJson) => {
  const text = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.message;
    const json = JSON.stringify(v);
    return json === undefined ? String(v) : json;
  };
  const invoke = async (tool, action, args) => {
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new TypeError(tool + (action ? '.' + action : '') + ' takes one object of named parameters');
    }
    return JSON.parse(await hostCall(tool, action || '', JSON.stringify(args || {})));
  };
  const named = (get) => ({ get: (_, key) => (typeof key !== 'string' || key === 'then' ? undefined : get(key)) });
  const tool = (name) => new Proxy((args) => invoke(name, '', args), named((action) => (args) => invoke(name, action, args)));
  const helpers = {
    show: (...results) => { for (const r of results.flat()) hostShow(r && typeof r === 'object' ? String(r._media || '') : String(r)); },
    job: async (started) => {
      if (!started || !started.background) return started;
      for (;;) {
        const state = await invoke('netsu_jobs', 'wait', { jobId: started.jobId, seconds: 20 });
        if (state.status === 'done') return state.result;
        if (state.status !== 'running') throw new Error('job ' + started.jobId + ' ' + state.status + (state.error ? ': ' + state.error : ''));
      }
    },
  };
  globalThis.nr = new Proxy({}, named((key) => helpers[key] || tool(key)));
  globalThis.store = JSON.parse(storeJson);
  const log = (...parts) => hostLog(parts.map(text).join(' '));
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  const stringify = JSON.stringify;
  const snapshot = () => { try { return stringify(globalThis.store) || '{}'; } catch { return ''; } };
  return (main) => {
    (async () => {
      let value = await main();
      // A map() over an async function without Promise.all would otherwise come back as [{}, {}].
      if (Array.isArray(value)) value = await Promise.all(value);
      return stringify(value);
    })().then(
      (json) => hostDone(true, json === undefined ? '' : json, snapshot),
      (e) => {
        const at = e && e.stack ? (String(e.stack).match(/script\\.js:(\\d+)/) || [])[1] : '';
        hostDone(false, text(e) + (at ? ' (line ' + at + ')' : ''), snapshot);
      },
    );
  };
})`;

/**
 * @typedef {Object} Outcome
 * @property {boolean} ok
 * @property {string} [json]   the script's return value as JSON; absent when it returned nothing
 * @property {string} [error]
 * @property {string} [store]  JSON of `store` at the end, absent when it could not be read
 * @property {string[]} shown  ids passed to nr.show
 */

/** @param {import('worker_threads').MessagePort} port @param {{ code:string, store:string, sliceMs:number, concurrency:number }} data */
async function main(port, { code, store, sliceMs, concurrency }) {
  const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core');
  const variant = /** @type {any} */ (require('@jitl/quickjs-wasmfile-release-sync'));
  const quickjs = await newQuickJSWASMModuleFromVariant(variant.default || variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  let sliceEnd = 0;
  let overran = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > sliceEnd) overran = true;
    return overran;
  });
  const vm = runtime.newContext();

  /** @type {Outcome | null} */
  let outcome = null;
  let ended = false;
  let active = 0;
  let callSeq = 0;
  let logChars = 0;
  /** @type {(()=>void)[]} */
  const queue = [];
  /** @type {Map<number, any>} */
  const waiting = new Map();
  /** @type {string[]} */
  const shown = [];

  const finish = (/** @type {Outcome} */ result) => {
    if (ended) return;
    ended = true;
    port.postMessage({ type: 'end', outcome: result });
  };
  const crash = (/** @type {string} */ error) => finish({ ok: false, error, shown });

  /// The script has ended once it has settled AND no call is left: a forgotten `await` must not
  /// leave writes running after the agent has been told it is over.
  const settle = () => {
    if (ended) return;
    if (overran) { port.postMessage({ type: 'overran' }); return; }
    // Once the script has failed, a call not started yet is dropped rather than carried out.
    if (outcome && !outcome.ok) queue.length = 0;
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
      if (jobs.error && !overran) {
        const error = vm.dump(jobs.error);
        crash(String((error && error.message) || error));
      }
    } catch (e) {
      if (!overran) crash(`script engine failure: ${(e && /** @type {any} */ (e).message) || e}`);
    }
    settle();
  };

  const hostCall = vm.newFunction('call', (toolH, actionH, argsH) => {
    const id = (callSeq += 1);
    const call = { type: 'call', id, tool: vm.getString(toolH), action: vm.getString(actionH), args: vm.getString(argsH) };
    const deferred = vm.newPromise();
    waiting.set(id, deferred);
    queue.push(() => port.postMessage(call));
    return deferred.handle;
  });
  const hostShow = vm.newFunction('show', (idH) => {
    const id = vm.getString(idH);
    if (!/^m\d+$/.test(id)) return { error: vm.newError('nr.show needs a result that has a _media field') };
    if (!shown.includes(id)) shown.push(id);
    return vm.undefined;
  });
  const hostLog = vm.newFunction('log', (lineH) => {
    if (logChars >= MAX_LOG_CHARS) return;
    const line = vm.getString(lineH).slice(0, MAX_LOG_CHARS - logChars);
    logChars += line.length;
    port.postMessage({ type: 'log', line });
    if (logChars >= MAX_LOG_CHARS) port.postMessage({ type: 'log', line: '(log limit reached, the rest is dropped)' });
  });
  const hostDone = vm.newFunction('done', (okH, textH, snapshotH) => {
    const ok = !!vm.dump(okH);
    const text = vm.getString(textH);
    const called = /** @type {any} */ (vm.callFunction(snapshotH, vm.undefined));
    const kept = called.error ? '' : vm.getString(called.value);
    outcome = { ok, shown, ...(ok ? (text ? { json: text } : {}) : { error: text }), ...(kept ? { store: kept } : {}) };
  });

  port.on('message', (/** @type {any} */ reply) => {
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
    const bound = vm.unwrapResult(vm.callFunction(start, vm.undefined, hostCall, hostShow, hostLog, hostDone, vm.newString(store)));
    vm.unwrapResult(vm.callFunction(bound, vm.undefined, body.value));
  });
  port.postMessage({ type: 'idle' });
}

if (parentPort) void main(parentPort, workerData);
