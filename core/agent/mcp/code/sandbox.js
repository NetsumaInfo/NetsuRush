// @ts-check
// Runs one agent-written script, isolated from this machine. Two layers, each for its own reason:
//
// - QuickJS in WebAssembly (interpreter.js) is the security boundary. It is what keeps the
//   app's own checks meaningful: Node's `vm` is not a boundary, and a process that merely loses the
//   file system can still reach a local app over HTTP, and skip them.
// - A worker thread per run is what makes a script stoppable. Some work inside QuickJS ignores its
//   time limit, and on this thread it would freeze the whole MCP server.

const path = require('path');
const { Worker } = require('worker_threads');
const { CONCURRENCY, MAX_ALL_SCRIPTS, MAX_ARGS_CHARS, MAX_CALL_RESULT_CHARS, MAX_COMPUTE_MS, MAX_LOG_CHARS } = require('./limits');

/// Uninterrupted computation allowed between two tool calls.
const SLICE_MS = 3000;
/// How long past that limit QuickJS gets to stop the script itself, with a cleaner state.
const GRACE_MS = 1000;
/// Starting the thread and the interpreter, on a machine that may be busy encoding.
const STARTUP_MS = 10000;
/// Going through the result once the script has ended. A large one takes a fraction of a second, and
/// more than 5 s on a machine busy with other work.
const SHAPE_MS = 15000;
const SHAPE_LATE = 'late';

/// Thrown by `call`, it ends the script, which cannot catch it. Nothing more is sent, and the calls
/// already on their way are waited for. It is also how a result that cannot be given to the script
/// ends it: caught, that would look like a failure, and the script would make the same change again.
class Halt extends Error {}

/// Threads not stopped yet, of every script of this process.
let threads = 0;

/**
 * @typedef {Object} SandboxHost
 * @property {(tool:string, action:string, args:any, refusal?:string, stopped?:()=>boolean, waitMs?:number)=>Promise<any>} call
 *   performs one tool call; a rejection becomes an exception in the script, unless it is a Halt. With a
 *   `refusal`, the call must be refused for that reason, and its arguments are not given.
 *   Once `stopped()` is true, a call that has not left yet must not
 * @property {string} [store]  JSON of the `store` object the script starts with
 *
 * @typedef {import('./interpreter').Outcome & { logs:string[], mayHaveQueued?:boolean }} SandboxOutcome
 *   `mayHaveQueued`: the thread was stopped, and its calls waiting for their turn could not be counted
 */

/**
 * @param {string} code  body of an async function
 * @param {SandboxHost} host
 * @param {{ signal?:AbortSignal, sliceMs?:number, computeMs?:number, concurrency?:number, shapeMs?:number, shape?:{ whole:boolean }, jobs?:import('./jobs').JobSpec | null }} [opts]
 *   `shape`: gives what to send of the result as `shaped` (see shape.js), instead of `json`
 * @returns {Promise<SandboxOutcome>}
 */
function runScript(code, host, opts = {}) {
  const sliceMs = opts.sliceMs || SLICE_MS;
  const computeMs = opts.computeMs || MAX_COMPUTE_MS;
  const concurrency = opts.concurrency || CONCURRENCY;
  const { signal } = opts;
  const abortReason = () => String((signal && signal.reason && signal.reason.message) || 'cancelled');
  /** @type {string[]} */
  const logs = [];
  if (signal && signal.aborted) return Promise.resolve({ ok: false, error: abortReason(), shown: [], logs });
  if (threads >= MAX_ALL_SCRIPTS) {
    return Promise.resolve({ ok: false, error: `the server is already running ${threads} scripts. Nothing was done: run this one again later`, shown: [], logs });
  }

  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'interpreter.js'), {
      workerData: { code, store: host.store || '{}', sliceMs, concurrency, shape: opts.shape, jobs: JSON.stringify(opts.jobs || null) },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      env: {},
      // Stdout carries the MCP protocol: nothing this thread prints may reach it.
      stdout: true,
      stderr: true,
    });
    threads += 1;
    let ended = false;
    let started = false;
    /// Messages the thread has not finished handling; while there are some, it is computing.
    let unacknowledged = 1;
    let computed = 0;
    let computingSince = 0;
    /// Calls the host is carrying out.
    let pending = 0;
    let logChars = 0;
    /// Why the script was halted, how the thread left it, and the calls it posted since.
    let halted = '';
    /** @type {any} */
    let haltOutcome = null;
    let blocked = 0;
    /// The script has ended, and the thread is going through its result.
    /** @type {any} */
    let returned = null;
    /** @type {ReturnType<typeof setTimeout>} */
    let watchdog;

    const finish = (/** @type {any} */ outcome) => {
      if (ended) return;
      ended = true;
      clearTimeout(watchdog);
      if (signal) signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve({ ...outcome, logs });
    };
    /// A halted script is over once its thread and the calls on their way are.
    const settleHalt = (/** @type {any} */ outcome) => {
      if (outcome && !haltOutcome) {
        haltOutcome = outcome;
        clearTimeout(watchdog);
        void worker.terminate();
      }
      if (haltOutcome && !pending) finish({ ...haltOutcome, ok: false, error: halted, notSent: (haltOutcome.notSent || 0) + blocked });
    };
    const queued = () => ({ mayHaveQueued: pending >= concurrency });
    const fail = (/** @type {string} */ error) => {
      if (ended) return;
      if (halted) settleHalt({ shown: [], ...queued() });
      else if (returned && error === SHAPE_LATE) finish({ ...returned, ok: false, error: `the script ran to its end, but reading its result took more than ${(opts.shapeMs || SHAPE_MS) / 1000} s (the machine may be busy): return less. Its calls are not lost with it` });
      else if (returned) finish({ ...returned, ok: false, error: 'the script ran to its end, but its result is too complex to be read: return less' });
      else finish({ ok: false, error, shown: [], ...queued() });
    };
    const onAbort = () => {
      const error = halted ? `${halted} (then: ${abortReason()})` : abortReason();
      finish({ ...(haltOutcome || returned || { shown: [], ...queued() }), ok: false, error, notSent: ((haltOutcome && haltOutcome.notSent) || 0) + blocked });
    };

    const used = () => computed + (computingSince ? Date.now() - computingSince : 0);
    const overran = () => {
      if (!started) fail('the script engine did not start in time; retry');
      else if (used() >= computeMs) fail(`the script computed for more than ${computeMs / 1000} s in all: split the work`);
      else fail(`the script computed for more than ${sliceMs / 1000} s without a tool call (infinite loop, or too much data?)`);
    };
    const watch = (/** @type {number} */ ms) => {
      if (returned) return;
      clearTimeout(watchdog);
      if (unacknowledged && !ended) watchdog = setTimeout(overran, ms);
    };
    const watchSlice = () => watch(Math.max(0, Math.min(sliceMs + GRACE_MS, computeMs - used())));
    const send = (/** @type {any} */ message) => {
      unacknowledged += 1;
      // Already computing: the deadline of what it is on stands.
      if (unacknowledged === 1) {
        computingSince = Date.now();
        watchSlice();
      }
      worker.postMessage(message);
    };
    const halt = (/** @type {string} */ error) => {
      if (ended || halted || returned) return;
      halted = error;
      send({ halt: error });
    };
    const giveResult = (/** @type {any} */ m, /** @type {any} */ result) => {
      if (ended || halted) return;
      const through = `${m.action ? `${m.tool}.${m.action}` : m.tool}: this call went through, but its result`;
      let json;
      try { json = JSON.stringify(result === undefined ? null : result) || 'null'; } catch (e) {
        halt(`${through} cannot be read: ${/** @type {any} */ (e).message}. The script was stopped`);
        return;
      }
      if (json.length <= MAX_CALL_RESULT_CHARS) send({ id: m.id, json });
      else halt(`${through} is too large for a script (${json.length} characters, limit ${MAX_CALL_RESULT_CHARS}). The script was stopped: ask for less at a time`);
    };
    const carryOut = async (/** @type {any} */ m) => {
      const tooLong = m.args.length > MAX_ARGS_CHARS ? 'its arguments are too large' : '';
      const refusal = m.refusal || tooLong || undefined;
      return host.call(m.tool, m.action, refusal ? {} : JSON.parse(m.args), refusal, () => ended || !!halted, Number(m.waitMs) || 0);
    };

    worker.on('message', (m) => {
      if (ended) return;
      if (m.type === 'ready') {
        started = true;
        computingSince = Date.now();
        watchSlice();
      } else if (m.type === 'idle') {
        unacknowledged -= 1;
        if (!unacknowledged) {
          computed = used();
          computingSince = 0;
        }
        watchSlice();
      } else if (m.type === 'log') {
        // The thread has its own limit: this one is for a thread that would ignore it.
        logChars += m.line.length + 1;
        if (logChars <= 2 * MAX_LOG_CHARS) logs.push(m.line);
      } else if (m.type === 'overran') overran();
      else if (m.type === 'overused') halt(m.error);
      else if (m.type === 'returned') {
        if (halted || returned) return;
        clearTimeout(watchdog);
        returned = m.outcome;
        watchdog = setTimeout(() => fail(SHAPE_LATE), opts.shapeMs || SHAPE_MS);
      } else if (m.type === 'end') {
        if (halted) settleHalt(m.outcome);
        else finish(m.outcome);
      } else if (m.type === 'call') {
        if (halted) {
          blocked += 1;
          return;
        }
        pending += 1;
        carryOut(m).then(
          (result) => giveResult(m, result),
          (e) => {
            if (e instanceof Halt) halt(e.message);
            else if (!ended && !halted) send({ id: m.id, error: String((e && e.message) || e) });
          },
        ).finally(() => {
          pending -= 1;
          if (halted) settleHalt(null);
        });
      }
    });
    worker.on('error', (e) => fail(`script engine failure: ${/** @type {any} */ (e).message || e}`));
    worker.on('exit', () => {
      threads -= 1;
      fail('script engine failure: it stopped unexpectedly');
    });
    watch(STARTUP_MS);
    if (signal) signal.addEventListener('abort', onAbort);
  });
}

module.exports = { runScript, Halt };
