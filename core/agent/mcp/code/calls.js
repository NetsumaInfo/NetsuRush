// @ts-check
// The calls of one script: carried out through the app, and what became of each of them.
//
// An agent must never repeat a change that may have gone through. So "it failed" and "nobody knows"
// are kept apart, and after the second the script cannot go on, not even to try again. Only the app or
// the host says which one it is: the annotations of a tool are hints, and are not looked at.

const { MAX_TRIES, RESTLESS } = require('./catalogue');
const { Halt } = require('./sandbox');
const { cut, failureText, stopAdvice, unreadable } = require('./texts');
const { MAX_CALLS, MAX_NAME_CHARS, MAX_NOTE_CHARS, MAX_WAIT_MS } = require('./limits');

const MAX_FAILURES = 5;
/// In the list of failures. The script itself gets more of each.
const MAX_LISTED_CHARS = 2000;
const MAX_NOTES = 5;

/// What a result says about going on: 'denied', 'unknown', or nothing.
/** @param {any} result @returns {'denied' | 'unknown' | ''} */
const stopOf = (result) => (result && typeof result === 'object' && result.ok === false && (result.stop === 'denied' || result.stop === 'unknown') ? result.stop : '');

/**
 * @param {Object} deps
 * @param {string} deps.script
 * @param {()=>Promise<ReturnType<typeof import('./api').createApi>>} deps.loadApi  what may be called now
 * @param {(api:object)=>boolean} deps.isCurrent  whether it is still what may be called
 * @param {(name:string, args:any, context:{ script:string, call:string, signal:AbortSignal })=>Promise<any>} deps.callTool
 * @param {(result:any)=>any} deps.hold  keeps the media of a result
 */
function createCalls({ script, loadApi, isCurrent, callTool, hold }) {
  /** @type {Record<string, number>} */
  const done = {};
  /** @type {string[]} */
  const errors = [];
  /** @type {Set<string>} */
  const resultNotes = new Set();
  /** @type {{ tool:string, call:string, error?:string }[]} */
  const unknown = [];
  /** Calls on their way. @type {Map<string, { tool:string, controller:AbortController }>} */
  const sent = new Map();
  let count = 0;
  let failed = 0;
  let notSent = 0;
  let over = false;
  /// Calls that wait for the list of tools, and whether one of the others has ended the script.
  let waiting = 0;
  let halted = false;
  /// Waits before a look at a job: `abort` ends them at once.
  /** @type {Set<()=>void>} */
  const pauses = new Set();
  const pause = (/** @type {number} */ ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); pauses.delete(done); resolve(undefined); };
    const timer = setTimeout(done, Math.min(Math.max(0, ms), MAX_WAIT_MS));
    pauses.add(done);
  });

  const halt = (/** @type {string} */ message) => {
    halted = true;
    return new Halt(message);
  };
  const fail = (/** @type {string} */ message) => {
    failed += 1;
    const listed = cut(message, MAX_LISTED_CHARS);
    if (errors.length < MAX_FAILURES && !errors.includes(listed)) errors.push(listed);
    return cut(message);
  };

  return {
    /**
     * @param {string} toolName @param {string} action @param {any} input @param {string} [refusal]
     * @param {()=>boolean} [stopped]  whether the script was stopped since it made this call
     * @param {number} [waitMs]  how long to wait before it leaves: only `nr.job` asks for it
     */
    async call(toolName, action, input, refusal, stopped = () => false, waitMs = 0) {
      count += 1;
      if (count > MAX_CALLS) {
        notSent += 1;
        throw halt(`more than ${MAX_CALLS} calls in one script; use the actions that take lists, or split the work`);
      }
      const call = `${script}:${count}`;
      let label = (action ? `${toolName}.${action}` : toolName).slice(0, MAX_NAME_CHARS);
      let result;
      try {
        if (refusal) throw new Error(`${label}: ${refusal}. It was not sent`);
        if (waitMs > 0 && !over && !halted && !stopped()) await pause(waitMs);
        waiting += 1;
        let api;
        try {
          for (let tries = 0; !api || !(isCurrent(api) || over || halted || stopped()); tries += 1) {
            if (tries === MAX_TRIES) throw new Error(RESTLESS);
            api = await loadApi();
          }
        } catch (e) {
          throw new Error(`${label}: the tools could not be listed (${/** @type {any} */ (e).message}). It was not sent`);
        } finally { if (!over) waiting -= 1; }
        // Anything can have happened meanwhile. From here to `callTool`, nothing may wait: a right taken
        // away or a stop would be missed.
        if (over) return null;
        if (halted || stopped()) {
          notSent += 1;
          return null;
        }
        const resolved = api.resolve(toolName, action, input);
        label = resolved.label;
        // One signal per call: those of the calls that have ended must not add up.
        const controller = new AbortController();
        sent.set(call, { tool: label, controller });
        result = await callTool(resolved.name, resolved.args, { script, call, signal: controller.signal });
        if (over) return null;
        if (result && typeof result === 'object' && result.ok === false && stopOf(result) !== 'unknown') throw new Error(`${label}: ${failureText(result)}`);
      } catch (e) {
        if (over) return null;
        if (e instanceof Halt) throw halt(fail(`${label}: ${e.message}`));
        const error = fail(String((e && /** @type {any} */ (e).message) || e));
        throw stopOf(result) ? halt(`${error}. The script was stopped. ${stopAdvice('denied', call)}`) : new Error(error);
      } finally {
        if (!over) sent.delete(call);
      }
      if (stopOf(result)) {
        const error = cut(failureText(result), MAX_NOTE_CHARS);
        unknown.push({ tool: label, call, error });
        throw halt(`${label}: ${error}. The script was stopped. ${stopAdvice('unknown', call)}`);
      }
      done[label] = (done[label] || 0) + 1;
      try {
        // "Showing 200 of 300": only the script sees this result, and it does not read notes.
        if (result && typeof result.note === 'string' && !result.background && resultNotes.size < MAX_NOTES) resultNotes.add(cut(`${label}: ${result.note}`, MAX_NOTE_CHARS));
        return hold(result);
      } catch (e) {
        throw halt(`${label}: ${unreadable(e)}. The script was stopped`);
      }
    },

    /// Asks the app to give up the calls on their way. It may still carry them out, and may say at once
    /// that they failed because of this: from here on, nobody knows how they end.
    /** @param {any} reason */
    abort(reason) {
      over = true;
      for (const done of [...pauses]) done();
      for (const { controller } of [...sent.values()]) controller.abort(reason);
    },

    /// The script is over: whatever comes later is not kept, and is not told to anyone.
    /** @param {import('./sandbox').SandboxOutcome} outcome */
    end(outcome) {
      this.abort(new Error('the script has ended'));
      notSent += (outcome.notSent || 0) + waiting;
      for (const [call, { tool }] of sent) unknown.push({ tool, call });
      sent.clear();
    },

    /// Adds to an answer what became of the calls. Counts, and each call nobody knows the end of:
    /// there are never more of these than calls on their way at the same time.
    /** @param {any} out */
    report(out) {
      if (!out.ok && Object.keys(done).length) out.done = done;
      // Reported even when the script caught them, or lost them to a missing await. A single failure
      // that stopped the script is already its error.
      if (failed && (out.ok || failed > 1 || unknown.length)) out.failed = { count: failed, errors };
      if (unknown.length) out.unknown = unknown;
      if (notSent) out.notSent = notSent;
      if (resultNotes.size) out.resultNotes = [...resultNotes];
    },

    anyUnknown: () => unknown.length > 0,
  };
}

module.exports = { createCalls, stopOf };
