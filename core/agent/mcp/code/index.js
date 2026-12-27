// @ts-check
// Code mode: instead of all of an app's tools, an MCP client gets `netsu_code` (run a script that
// calls them) and `netsu_api` (look up how). A bulk job becomes one call, and only what the script
// returns reaches the model instead of every intermediate result.
//
// This module knows no app and no transport. An app gives two functions, and every call of a script
// goes through its `callTool`: whatever guards a classic call must be there, to guard these too.

const { randomUUID } = require('crypto');
const { runScript } = require('./sandbox');
const { createCatalogue, MAX_TRIES, RESTLESS } = require('./catalogue');
const { createCalls, stopOf } = require('./calls');
const { createMedia, weigh } = require('./media');
const { jobSpec } = require('./jobs'), { toCallResult } = require('../format');
const { createSkills, scriptOf } = require('./skills');
const { forgetRuns } = require('./runs'), { createSkillFiles } = require('./skillFiles');
const { INLINE_MS, GUIDE_AGAIN, instructions, codeDescription, withApi, codeTool, apiTool, textResult, cut, stopAdvice, unreadable, failureText } = require('./texts');
const { MAX_RESULT_CHARS, MAX_ERROR_CHARS, OUTLINE_OVER_CHARS, MAX_SCRIPTS, MAX_STORE_CHARS } = require('./limits');

const TOTAL_MS = 10 * 60000;
const CLOSED = 'this session is closed';
const BY_CLIENT = 'cancelled by the client';

/**
 * @typedef {Object} CodeModeApp
 * @property {string} app  the app's name, as the model reads it
 * @property {()=>any[]|Promise<any[]>} listTools  its MCP tool definitions, whole
 * @property {(name:string, args:any, context:{ script:string, call:string, signal:AbortSignal })=>Promise<any>} callTool
 *   Runs a tool and gives its result as an object. `__images` and `__files` are media to show (see
 *   format.js). `ok: false` with an `error` is a failure, which a script can catch. Adding a `stop`
 *   ends the script, which cannot catch it: 'denied' when the user said no, 'unknown' when a change may
 *   or may not have been made. An app can ignore all of the context. `script` is the same for every
 *   call of one script, `call` is never given twice, and `signal` asks to give up this call
 * @property {()=>string|Promise<string>} [guide]  what an agent must know to use the app; given
 *   whole with its first look at the API, since clients cut long instructions
 * @property {boolean} [guideGiven]  the app puts its guide in its own instructions: not given again
 *   unless asked
 * @property {string[]} [rules]  short rules of this app, added to the description of `netsu_code`
 * @property {boolean} [alwaysLoad]  asks the client to load these tools at the start, which saves the
 *   search for them. Off unless asked: tools come before the client's own prompt, so a description it
 *   has not seen lately makes it write all of that prompt to the cache again
 * @property {string[]} [direct]  tools also listed as they are, for a tool that takes code itself.
 *   Only with a guide the agent has from the start: nothing makes it look the API up first
 * @property {boolean | import('./jobs').JobSpec} [jobs]  `nr.job` waits for a long tool's job: `true` for
 *   the Netsu apps' `{background, jobId}` and `netsu_jobs`, or a spec of any other app (see jobs.js)
 * @property {{ list:Function, read:Function, save:Function, remove:Function }} [skills]  where this app's
 *   skills are kept on this machine (see skillFiles.js). Without it, there is no netsu_skill
 * @property {boolean} [openWorld]  its tools reach beyond the app, like the web. Only a hint for clients
 * @property {number} [inlineMs]
 * @property {number} [totalMs]
 * @property {number} [sliceMs]
 */

/** @param {CodeModeApp} deps */
function createCodeMode(deps) {
  const { app } = deps;
  const jobs = jobSpec(deps.jobs);
  const description = codeDescription(app, jobs, deps.rules || []);
  const inlineMs = deps.inlineMs ?? INLINE_MS;
  const totalMs = deps.totalMs ?? TOTAL_MS;
  let guideGiven = !!deps.guideGiven;
  const direct = deps.direct || [];
  let closed = false;
  let storeJson = '{}';
  /// Given the choice up front, agents ask for everything: they first see an outline, then may.
  let outlineGiven = false;
  const catalogue = createCatalogue(deps.listTools);
  const media = createMedia();
  /// Requests not answered yet, and what each can stop. Two may have the same id: some clients use an
  /// id again, and several of their conversations can come to one mode.
  /** @type {Set<{ id:any, controller:AbortController }>} */
  const requests = new Set();
  /// Scripts running, and those whose answer an agent may still ask for.
  /** @type {Map<string, any>} */
  const runs = new Map();
  const skills = deps.skills ? createSkills({ app, store: deps.skills, isClosed: () => closed }) : null;

  async function loadApi() {
    if (closed) throw new Error(CLOSED);
    const api = await catalogue.get();
    if (closed) throw new Error(CLOSED);
    return api;
  }

  /** @param {string} script @param {string} code @param {boolean} whole @param {AbortSignal} signal @param {any} source */
  async function execute(script, code, whole, signal, source) {
    const calls = createCalls({ script, loadApi, isCurrent: catalogue.isCurrent, callTool: deps.callTool, hold: media.hold });
    signal.addEventListener('abort', () => calls.abort(signal.reason), { once: true });
    const outcome = await runScript(code, { store: storeJson, call: calls.call }, { signal, sliceMs: deps.sliceMs, jobs, shape: { whole: whole && outlineGiven } });
    calls.end(outcome);
    if (closed) return textResult(CLOSED, true);

    const { images, files, notes } = media.take(outcome.shown);
    if (outcome.store !== undefined && outcome.store.length <= MAX_STORE_CHARS) storeJson = outcome.store;
    if (outcome.storeTooLarge) notes.push('store is too large and was not saved');
    /** @type {any} */
    const out = { ok: outcome.ok };
    const shaped = outcome.shaped;
    if (shaped && shaped.store) storeJson = shaped.store;
    // Already cut in its thread, with the line added: this is for a thread that would not do it.
    if (!outcome.ok) out.error = cut(String(outcome.error), 2 * MAX_ERROR_CHARS);
    else if (!shaped) {
      if (!outcome.logs.length && !outcome.shown.length) notes.push('the script returned nothing: use return');
    } else if (shaped.refused) {
      // Refused, never cut: half a list reads like a whole one. The calls are not lost with it.
      out.ok = false;
      out.error = `the script ran to its end, but not its result: ${shaped.refused}. ${shaped.store ? 'It is kept in store.last: filter it in another script, without redoing the work.' : 'Return less.'}`;
    } else {
      // A script that tampers with promises can give something else than JSON.
      try { out.result = JSON.parse(shaped.json || 'null'); } catch { [out.ok, out.error] = [false, 'the script ran to its end, but its result is not JSON']; }
      if (shaped.outlined) notes.push(`this is not the result itself (${shaped.size} characters): its long lists are outlined, with every item counted. The result is in store.last: write the next script from this outline, or look at the items in doubt. Only if you must read every item yourself, return what you need of store.last with whole: true`);
      if (shaped.outlined) outlineGiven = true;
      else if (whole && shaped.size > OUTLINE_OVER_CHARS) outlineGiven = false;
    }
    if (outcome.logs.length) out.logs = outcome.logs;
    calls.report(out);
    if (skills && out.ok && !out.failed && !out.notSent && !calls.anyUnknown()) skills.remember(script, source.code, source.input);
    if (calls.anyUnknown()) notes.push('the calls under "unknown" may have gone through, or may still do so: check before you repeat any of them');
    if (outcome.mayHaveQueued) notes.push('the calls that were waiting for their turn were not sent');
    if (notes.length) out.note = notes.join('; ');
    const reply = toCallResult({ ...out, __images: images, __files: files });
    // The text says it all: a client that forwards both would bill the result twice.
    delete reply.structuredContent;
    return reply;
  }

  /** @param {string} code @param {boolean} whole @param {AbortController} controller @param {any} source */
  async function start(code, whole, controller, source) {
    // So that a closed app is said at once.
    await loadApi();
    if (controller.signal.aborted) return textResult(JSON.stringify({ ok: false, error: `${controller.signal.reason.message}. Nothing was done` }), true);
    const running = [...runs.values()].filter((run) => !run.reply).length;
    if (running >= MAX_SCRIPTS) return textResult(JSON.stringify({ ok: false, error: `${running} scripts are already running here. Nothing was done: wait for one to end, then run this one again` }), true);
    /// The app knows the script by this id, and the agent follows or cancels it with the same one. It
    /// is not a permission: only the mode that ran the script finds it again.
    const id = randomUUID();
    /** @type {any} */
    const run = { id, controller, given: false, reply: null, weight: 0, settled: null };
    const timer = setTimeout(() => controller.abort(new Error(`stopped after ${totalMs / 1000} s`)), totalMs);
    runs.set(id, run);
    run.settled = execute(id, code, whole, controller.signal, source)
      .catch((e) => textResult(JSON.stringify({ ok: false, error: cut(String((e && e.message) || e)) }), true))
      .then((reply) => {
        clearTimeout(timer);
        run.reply = reply;
        run.weight = weigh(reply.content) + reply.content.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + (part.text || '').length, 0);
        // Answered at once: nobody was given its id.
        if (!run.given) runs.delete(id);
        forgetRuns(runs, run);
      });
    return follow(run);
  }

  /** @param {any} run */
  async function follow(run) {
    let timer;
    await Promise.race([run.settled, new Promise((r) => { timer = setTimeout(r, inlineMs); })]);
    clearTimeout(timer);
    if (run.reply) return run.reply;
    run.given = true;
    return textResult(JSON.stringify({ ok: true, running: true, runId: run.id }));
  }

  /** A tool listed as it is. @param {string} name @param {any} args @param {AbortSignal} signal */
  async function callDirect(name, args, signal) {
    const script = randomUUID();
    const call = `${script}:1`;
    let result;
    try {
      let api;
      for (let tries = 0; !api || !(catalogue.isCurrent(api) || signal.aborted); tries += 1) {
        if (tries === MAX_TRIES) throw new Error(RESTLESS);
        api = await loadApi();
      }
      // From here to `callTool`, nothing may wait (see calls.js).
      if (!api.pick([name]).length) return textResult(`${name} is not available any more. It was not called`, true);
    } catch (e) {
      return textResult(cut(`${/** @type {any} */ (e).message}. ${name} was not called`), true);
    }
    if (signal.aborted) return textResult(`${signal.reason.message}. Nothing was done`, true);
    try { result = await deps.callTool(name, args, { script, call, signal }); } catch (e) {
      return textResult(cut(String((e && /** @type {any} */ (e).message) || e)), true);
    }
    const stop = stopOf(result);
    if (stop) return textResult(`${cut(failureText(result))}. ${stopAdvice(stop, call)}`, true);
    try { return toCallResult(result); } catch (e) {
      return textResult(cut(result && result.ok === false ? failureText(result) : unreadable(e)), true);
    }
  }

  /// Signatures, with the app's guide before them the first time.
  /** @param {any} args */
  async function lookUp(args) {
    const names = args.names ? [args.names].flat().map(String) : [];
    const asked = names.filter((n) => n !== GUIDE_AGAIN);
    const again = !!deps.guide && asked.length < names.length;
    const guide = deps.guide && (again || !guideGiven) ? await deps.guide() : '';
    const before = guide ? textResult(`Guide of ${app}:\n${guide}`).content : [];
    if (again && !asked.length) {
      guideGiven = true;
      return guide ? { content: before, isError: false } : textResult(`${app} has no guide.`);
    }
    const api = await loadApi();
    guideGiven = true;
    if (!asked.length) return { content: [...before, ...textResult(api.listing()).content], isError: false };
    const { text, found } = api.describeAll(asked);
    return { content: [...before, ...textResult(text).content], isError: !found };
  }

  return {
    /// For the client's `initialize`. An app may add its own after them.
    instructions: instructions(app, !!deps.guide),

    /// Never fails: with the app closed the two tools are still listed, so a client started before
    /// the app does not lose the server for the whole session.
    async listTools() {
      let api = null;
      /** @type {any[]} */
      let listed = [];
      // Not known while the app is closed, or when its guide cannot be had: netsu_api then comes first.
      let guide = /** @type {string | null} */ (null);
      try {
        api = await loadApi();
        listed = api.pick(direct);
        guide = deps.guide && !deps.guideGiven ? await deps.guide() : '';
      } catch { /* app closed */ }
      const { text, guideIncluded } = withApi(description, app, api, guide, listed.map((t) => t.name));
      if (guideIncluded) guideGiven = true;
      const code = /** @type {any} */ (codeTool(text, deps.openWorld === true));
      if (skills) code.inputSchema = { ...code.inputSchema, properties: { ...code.inputSchema.properties, input: { type: 'object', description: 'Given to the script as `input`. A script that reads its values there can be saved as a skill.' } } };
      const tools = [code, apiTool(app), ...(skills ? [await skills.tool()] : []), ...listed];
      return deps.alwaysLoad ? tools.map((t) => ({ ...t, _meta: { ...t._meta, 'anthropic/alwaysLoad': true } })) : tools;
    },

    /// Either way of cancelling stops the script: `cancelRequest` with the id of the request, or
    /// `signal`, which can only be this one.
    /** @param {string} name @param {any} args @param {any} [requestId] @param {AbortSignal} [signal] */
    async callTool(name, args, requestId, signal) {
      if (closed) return textResult(CLOSED, true);
      if (name === 'netsu_api') return lookUp(args);
      // A skill is read once the request is known: nothing may wait before, or its cancel is lost.
      const prepared = scriptOf(skills, name, args);
      if (!(prepared instanceof Promise) && prepared.result) return prepared.result;
      const isDirect = direct.includes(name);
      if (!isDirect && name !== 'netsu_code' && !(prepared instanceof Promise)) return textResult(`unknown tool "${cut(String(name), 100)}"; this server has netsu_code and netsu_api${skills ? ' and netsu_skill' : ''}`, true);
      const run = name === 'netsu_code' && args.runId ? runs.get(String(args.runId)) : null;
      if (name === 'netsu_code' && args.runId && !run) return textResult(`unknown run: ${cut(String(args.runId), 100)}`, true);

      const request = { id: requestId, controller: run ? run.controller : new AbortController() };
      const onAbort = () => request.controller.abort(new Error(BY_CLIENT));
      requests.add(request);
      if (signal && signal.aborted) onAbort();
      else if (signal) signal.addEventListener('abort', onAbort);
      try {
        if (run && args.cancel) run.controller.abort(new Error('cancelled'));
        if (run) return await follow(run);
        if (isDirect) return await callDirect(name, args || {}, request.controller.signal);
        const { result, source, script } = prepared instanceof Promise ? await prepared : prepared;
        return result || await start(script, args.whole === true, request.controller, source);
      } finally {
        requests.delete(request);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    },

    /// The tools changed, or what this agent may use: the next call goes by a new list, in a script
    /// that is running too. Without this, a list is used for up to 30 s. This is not what protects the
    /// app: `callTool` must check each call.
    toolsChanged() { catalogue.changed(); },

    /// The client gave up on a request: its script must not go on changing things unseen. When several
    /// have that id, nothing says which one it is, and none is stopped.
    /** @param {any} requestId */
    cancelRequest(requestId) {
      if (requestId === undefined) return;
      const found = [...requests].filter((request) => request.id === requestId);
      if (found.length === 1) found[0].controller.abort(new Error(BY_CLIENT));
    },

    /// The agent is gone for good: stops its scripts and forgets all it kept. Resolves once they have
    /// stopped. The app is asked to give up the calls on their way, and may still carry them out.
    async close() {
      closed = true;
      const stopping = [...runs.values()].map((run) => run.settled);
      for (const { controller } of [...requests, ...runs.values()]) controller.abort(new Error(CLOSED));
      await Promise.all(stopping);
      runs.clear();
      media.clear();
      storeJson = '{}';
      catalogue.changed();
    },
  };
}

module.exports = { createCodeMode, createSkillFiles, MAX_RESULT_CHARS };
