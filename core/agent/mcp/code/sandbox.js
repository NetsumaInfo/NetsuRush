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

/// Uninterrupted computation allowed between two tool calls.
const SLICE_MS = 3000;
/// How long past that limit QuickJS gets to stop the script itself, with a cleaner state.
const GRACE_MS = 1000;
/// Starting the thread and the interpreter, on a machine that may be busy encoding.
const STARTUP_MS = 10000;

/**
 * @typedef {Object} SandboxHost
 * @property {(tool:string, action:string, args:any)=>Promise<any>} call  performs one tool call; a rejection becomes an exception in the script
 * @property {string} [store]  JSON of the `store` object the script starts with
 *
 * @typedef {import('./interpreter').Outcome & { logs:string[] }} SandboxOutcome
 */

/**
 * @param {string} code  body of an async function
 * @param {SandboxHost} host
 * @param {{ signal?:AbortSignal, sliceMs?:number, concurrency?:number }} [opts]
 * @returns {Promise<SandboxOutcome>}
 */
function runScript(code, host, opts = {}) {
  const sliceMs = opts.sliceMs || SLICE_MS;
  const { signal } = opts;
  /** @type {string[]} */
  const logs = [];

  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'interpreter.js'), {
      workerData: { code, store: host.store || '{}', sliceMs, concurrency: opts.concurrency || 6 },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      env: {},
      // Stdout carries the MCP protocol: nothing this thread prints may reach it.
      stdout: true,
      stderr: true,
    });
    let ended = false;
    /// Messages the thread has not finished handling; while there are some, it is computing.
    let unacknowledged = 1;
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
    const fail = (/** @type {string} */ error) => finish({ ok: false, error, shown: [] });
    let started = false;
    const tooLong = `the script computed for more than ${sliceMs / 1000} s without a tool call (infinite loop, or too much data?)`;
    const overran = () => (started ? fail(tooLong) : fail('the script engine did not start in time; retry'));
    const onAbort = () => fail(String((signal && signal.reason && signal.reason.message) || 'cancelled'));
    const watch = (/** @type {number} */ ms) => {
      clearTimeout(watchdog);
      if (unacknowledged && !ended) watchdog = setTimeout(overran, ms);
    };
    const answer = (/** @type {any} */ message) => {
      if (ended) return;
      unacknowledged += 1;
      // Already computing: the deadline of what it is on stands.
      if (unacknowledged === 1) watch(sliceMs + GRACE_MS);
      worker.postMessage(message);
    };

    worker.on('message', (m) => {
      if (ended) return;
      if (m.type === 'ready') { started = true; watch(sliceMs + GRACE_MS); }
      else if (m.type === 'idle') { unacknowledged -= 1; watch(sliceMs + GRACE_MS); }
      else if (m.type === 'log') logs.push(m.line);
      else if (m.type === 'overran') overran();
      else if (m.type === 'end') finish(m.outcome);
      else if (m.type === 'call') {
        Promise.resolve().then(() => host.call(m.tool, m.action, JSON.parse(m.args))).then(
          (result) => answer({ id: m.id, json: JSON.stringify(result === undefined ? null : result) }),
          (e) => answer({ id: m.id, error: String((e && e.message) || e) }),
        );
      }
    });
    worker.on('error', (e) => fail(`script engine failure: ${/** @type {any} */ (e).message || e}`));
    worker.on('exit', () => fail('script engine failure: it stopped unexpectedly'));
    watch(STARTUP_MS);

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort);
    }
  });
}

module.exports = { runScript };
