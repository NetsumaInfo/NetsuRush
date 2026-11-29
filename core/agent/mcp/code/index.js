// @ts-check
// Code mode: instead of all of an app's tools, an MCP client gets `netsu_code` (run a script that
// calls them) and `netsu_api` (look up how). A bulk job becomes one call, and only what the script
// returns reaches the model instead of every intermediate result.
//
// This module knows no app and no transport. An app gives two functions, and every call of a script
// goes through its `callTool`: whatever guards a classic call must be there, to guard these too.

const { randomUUID } = require('crypto');
const { runScript } = require('./sandbox');
const { createApi } = require('./api');
const { toCallResult, MAX_IMAGES } = require('../format');
const { INLINE_MS, CODE_SCHEMA, GUIDE_AGAIN, instructions, codeDescription, apiTool } = require('./texts');

const TOTAL_MS = 10 * 60000;
const API_TTL_MS = 30000;
/// Claude Code cuts a description at about 4 000 characters when it loads every tool up front.
const MAX_DESCRIPTION_CHARS = 3800;
const MAX_CALLS = 1000;
const MAX_RESULT_CHARS = 40000;
const MAX_STORE_CHARS = 5000000;
const MAX_MEDIA = 2000;
const KEEP_RUNS = 20;
const MAX_FAILURES = 5;
const MAX_NOTES = 5;
const MAX_FAILURE_CHARS = 800;

/** @param {string} text */
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

/// What an oversized result looks like, so the next script can pick from it without a blind look.
/** @param {any} value */
function shapeOf(value) {
  if (Array.isArray(value)) return `array of ${value.length}${value[0] && typeof value[0] === 'object' ? `, items {${Object.keys(value[0]).slice(0, 20).join(', ')}}` : ''}`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).slice(0, 20).map(([k, v]) => (Array.isArray(v) ? `${k}: array of ${v.length}` : k)).join(', ')}}`;
  }
  return typeof value;
}

/// Why a call failed, partial outcome included: a bulk action that half succeeded says which half in
/// its other fields, and may carry no `error` at all.
/** @param {any} result */
function failureText(result) {
  const { ok: _ok, error, __images: _images, __files: _files, ...rest } = result;
  const details = Object.keys(rest).length ? JSON.stringify(rest) : '';
  const cut = details.length > MAX_FAILURE_CHARS ? `${details.slice(0, MAX_FAILURE_CHARS)}… (cut)` : details;
  return [error || 'failed', cut].filter(Boolean).join(' ');
}

/**
 * @typedef {Object} CodeModeApp
 * @property {string} app  the app's name, as the model reads it
 * @property {()=>any[]|Promise<any[]>} listTools  its MCP tool definitions, whole
 * @property {(name:string, args:any, context:{ script:string })=>Promise<any>} callTool
 *   Runs a tool and gives its result as an object. `ok: false` with an `error` is a failure,
 *   `__images` and `__files` are media to show (see format.js). `script` is the same for every call
 *   of one script.
 * @property {()=>string|Promise<string>} [guide]  what an agent must know to use the app; given
 *   whole with its first look at the API, since clients cut long instructions
 * @property {string[]} [rules]  short rules of this app, added to the description of `netsu_code`
 * @property {boolean} [jobs]  a long tool may answer {background, jobId}, followed by the tool
 *   `netsu_jobs` with the action `wait`
 * @property {number} [inlineMs]
 * @property {number} [totalMs]
 * @property {number} [sliceMs]
 */

/** @param {CodeModeApp} deps */
function createCodeMode(deps) {
  const { app } = deps;
  const description = codeDescription(app, !!deps.jobs, deps.rules || []);
  const inlineMs = deps.inlineMs ?? INLINE_MS;
  const totalMs = deps.totalMs ?? TOTAL_MS;
  let guideGiven = false;
  let storeJson = '{}';
  /** @type {{ at:number, api:ReturnType<typeof createApi> } | null} */
  let cached = null;
  /// Images and files a result points at stay here and the script only holds an id. Were it given
  /// the paths, or allowed to return its own, it could have any file of the machine read and sent.
  /** @type {Map<string, { images:any[], files:any[] }>} */
  const media = new Map();
  let mediaSeq = 0;
  /** @type {Map<string, any>} */
  const runs = new Map();
  let runSeq = 0;

  async function loadApi() {
    if (cached && Date.now() - cached.at < API_TTL_MS) return cached.api;
    cached = { at: Date.now(), api: createApi(await deps.listTools()) };
    return cached.api;
  }

  /** @param {any} result */
  function holdMedia(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const { __images, __files, ...rest } = result;
    const images = Array.isArray(__images) ? __images : [];
    const files = Array.isArray(__files) ? __files : [];
    if (!images.length && !files.length) return rest;
    const id = `m${(mediaSeq += 1)}`;
    media.set(id, { images, files });
    if (media.size > MAX_MEDIA) media.delete(/** @type {string} */ (media.keys().next().value));
    return { ...rest, _media: id };
  }

  /** @param {string} code @param {ReturnType<typeof createApi>} api @param {AbortSignal} signal */
  async function execute(code, api, signal) {
    /** @type {Record<string, number>} */
    const done = {};
    /** @type {string[]} */
    const failures = [];
    /** @type {Set<string>} */
    const resultNotes = new Set();
    let failed = 0;
    let calls = 0;
    const script = randomUUID();
    /** @type {Set<string>} */
    const inFlight = new Set();

    const outcome = await runScript(code, {
      store: storeJson,
      call: async (toolName, action, input) => {
        calls += 1;
        if (calls > MAX_CALLS) throw new Error(`more than ${MAX_CALLS} calls in one script; use the actions that take lists, or split the work`);
        const key = `${calls}`;
        let label = action ? `${toolName}.${action}` : toolName;
        try {
          const call = api.resolve(toolName, action, input);
          label = call.label;
          inFlight.add(`${key} ${label}`);
          const result = await deps.callTool(call.name, call.args, { script });
          if (result && typeof result === 'object' && result.ok === false) throw new Error(`${label}: ${failureText(result)}`);
          done[label] = (done[label] || 0) + 1;
          // "Showing 200 of 300": only the script sees this result, and it does not read notes.
          if (result && typeof result.note === 'string' && !result.background && resultNotes.size < MAX_NOTES) resultNotes.add(`${label}: ${result.note}`);
          return holdMedia(result);
        } catch (e) {
          failed += 1;
          const message = String((e && /** @type {any} */ (e).message) || e);
          if (failures.length < MAX_FAILURES && !failures.includes(message)) failures.push(message);
          throw e;
        } finally {
          inFlight.delete(`${key} ${label}`);
        }
      },
    }, { signal, sliceMs: deps.sliceMs });

    /** @type {string[]} */
    const notes = [];
    /** @type {any[]} */
    const images = [];
    /** @type {any[]} */
    const files = [];
    let left = 0;
    for (const id of outcome.shown) {
      const held = media.get(id);
      if (!held) notes.push(`${id} is no longer available: make that call again to show it`);
      // A result's images go together: cutting a grid's pages apart would pass for all of them.
      else if (images.length && images.length + held.images.length > MAX_IMAGES) left += 1;
      else { images.push(...held.images); files.push(...held.files); }
    }
    if (left) notes.push(`${left} shown result(s) not attached, over ${MAX_IMAGES} images: show them from the next script (keep results in store)`);
    if (outcome.store !== undefined) {
      if (outcome.store.length <= MAX_STORE_CHARS) storeJson = outcome.store;
      else notes.push('store is too large and was not saved');
    }
    /** @type {any} */
    const out = { ok: outcome.ok };
    if (outcome.ok) {
      const value = outcome.json === undefined ? undefined : JSON.parse(outcome.json);
      if (value === undefined) {
        if (!outcome.logs.length && !outcome.shown.length) notes.push('the script returned nothing: use return');
      } else if (/** @type {string} */ (outcome.json).length > MAX_RESULT_CHARS) {
        // Refused, never cut: half a list reads like a whole one. The calls are not lost with it.
        const kept = JSON.stringify({ ...JSON.parse(storeJson), last: value });
        const saved = kept.length <= MAX_STORE_CHARS;
        if (saved) storeJson = kept;
        out.ok = false;
        out.error = `the script ran to its end, but its result is too large to return (${/** @type {string} */ (outcome.json).length} characters, limit ${MAX_RESULT_CHARS}): ${shapeOf(value)}. `
          + (saved ? 'It is kept in store.last: filter it in another script, without redoing the work.' : 'Return less.');
      } else out.result = value;
    } else out.error = outcome.error;
    if (outcome.logs.length) out.logs = outcome.logs;
    if (!out.ok && Object.keys(done).length) out.done = done;
    if (inFlight.size) out.unfinished = [...inFlight].map((entry) => entry.slice(entry.indexOf(' ') + 1));
    // Reported even when the script caught them, or lost them to a missing await. A single failure
    // that stopped the script is already its error.
    if (failed && (out.ok || failed > 1)) out.failed = { count: failed, errors: failures };
    if (resultNotes.size) out.resultNotes = [...resultNotes];
    if (notes.length) out.note = notes.join('; ');
    const reply = toCallResult({ ...out, __images: images, __files: files });
    // The text says it all: a client that forwards both would bill the result twice.
    delete reply.structuredContent;
    return reply;
  }

  /** @param {string} code @param {any} requestId */
  async function start(code, requestId) {
    const api = await loadApi();
    const controller = new AbortController();
    const run = { id: `run-${(runSeq += 1)}`, requestId, controller, reply: /** @type {any} */ (null), settled: /** @type {any} */ (null) };
    const timer = setTimeout(() => controller.abort(new Error(`stopped after ${totalMs / 1000} s`)), totalMs);
    run.settled = execute(code, api, controller.signal)
      .catch((e) => textResult(JSON.stringify({ ok: false, error: String((e && e.message) || e) }), true))
      .then((reply) => { clearTimeout(timer); run.reply = reply; });
    runs.set(run.id, run);
    for (const old of runs.values()) {
      if (runs.size <= KEEP_RUNS) break;
      if (old.reply) runs.delete(old.id);
    }
    return run;
  }

  /** @param {any} run */
  async function follow(run) {
    let timer;
    await Promise.race([run.settled, new Promise((r) => { timer = setTimeout(r, inlineMs); })]);
    clearTimeout(timer);
    run.requestId = undefined;
    return run.reply || textResult(JSON.stringify({ ok: true, running: true, runId: run.id }));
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
    if (!asked.length) return { content: [...before, ...textResult(api.catalogue()).content], isError: false };
    let found = 0;
    const parts = asked.map((n) => {
      try { const text = api.describe(n); found += 1; return text; } catch (e) { return `${n}: ${/** @type {any} */ (e).message}`; }
    });
    return { content: [...before, ...textResult(parts.join('\n\n')).content], isError: !found };
  }

  return {
    /// For the client's `initialize`. An app may add its own after them.
    instructions: instructions(app, !!deps.guide),

    /// Never fails: with the app closed the two tools are still listed, so a client started before
    /// the app does not lose the server for the whole session.
    async listTools() {
      let names = 'Tools and actions: call netsu_api without names.';
      try {
        const api = await loadApi();
        const full = `Tools and actions:\n${api.catalogue()}`;
        // Past the cut, the last tools would vanish without a word: name them all, without actions.
        names = description.length + 1 + full.length <= MAX_DESCRIPTION_CHARS
          ? full
          : `Tools (their actions: netsu_api): ${api.toolNames().join(' ')}`;
      } catch { /* app closed */ }
      return [
        {
          name: 'netsu_code',
          description: `${description}\n${names}`,
          inputSchema: CODE_SCHEMA,
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        },
        apiTool(app),
      ];
    },

    /** @param {string} name @param {any} args @param {any} [requestId] */
    async callTool(name, args, requestId) {
      if (name === 'netsu_api') return lookUp(args);
      if (name !== 'netsu_code') return textResult(`unknown tool "${name}"; this server has netsu_code and netsu_api`, true);
      if (args.runId) {
        const run = runs.get(String(args.runId));
        if (!run) return textResult(`unknown run: ${args.runId}`, true);
        if (args.cancel) run.controller.abort(new Error('cancelled'));
        return follow(run);
      }
      if (typeof args.code !== 'string' || !args.code.trim()) return textResult('code is required', true);
      return follow(await start(args.code, requestId));
    },

    /// The client gave up on a request: its script must not go on changing things unseen.
    /** @param {any} requestId */
    cancelRequest(requestId) {
      for (const run of runs.values()) {
        if (requestId !== undefined && run.requestId === requestId && !run.reply) run.controller.abort(new Error('cancelled by the client'));
      }
    },
  };
}

module.exports = { createCodeMode, MAX_RESULT_CHARS };
