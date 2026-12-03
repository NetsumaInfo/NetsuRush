// @ts-check
// What an agent reads of code mode: the server's instructions, the definitions of its two tools, and
// how results and failures are put into words.

const { MAX_IMAGES } = require('../format');
const { MAX_ERROR_CHARS } = require('./limits');

/// Clients drop a tool call after about a minute: a longer script answers with a runId before that.
const INLINE_MS = 40000;

/// The name that gives the guide again, for an agent that no longer has it.
const GUIDE_AGAIN = 'guide!';

/// Claude Code cuts the description of a tool loaded at the start, and instructions, at 4 096.
const MAX_DESCRIPTION_CHARS = 3800;
const MAX_FAILURE_CHARS = 800;

const HOW = 'This server works by code: do the whole job in as few netsu_code scripts as possible, filtering in the script and returning only what you need to read.';

/** @param {string} app @param {boolean} guide */
const instructions = (app, guide) => (guide
  ? `${HOW} Read the description of netsu_code first: it says whether to call netsu_api before your first script. When it does, that call is not optional: its first answer holds ${app}'s guide, which you must follow (names: ["${GUIDE_AGAIN}"] gives it again).`
  : HOW);

/** @param {string} app @param {boolean} jobs @param {string[]} rules */
const codeDescription = (app, jobs, rules) => `Runs JavaScript that drives ${app}. Batch the work: loop, filter and chain calls in one script, and return only what you need to read (counts, a few fields). A long list comes back outlined: its patterns and values, with counts.
The script is the body of an async function: use await, and return the answer. No files, network, timers, import or require.
- await nr.<tool>.<action>({params}): one object of named parameters. Never guess a signature. Resolves to the tool's result object ({text} when it answers in words); throws on failure or refusal, and an uncaught error stops the script. Wrap a call in try/catch to carry on past a bad item.
- Lists are capped by default: pass a high limit, and compare total with the number of items before acting on "all". resultNotes in the answer repeats such warnings.
- await Promise.all(...) for independent reads; one by one when order matters.
${jobs ? '- await nr.job(result): a long action (index, export, upscale) may return {background:true, jobId}; this waits for its real result.\n' : ''}${rules.map((rule) => `- ${rule}\n`).join('')}- nr.show(result): a result holding images has a _media field; this attaches them (up to ${MAX_IMAGES} images per script) so you can look at them. Nothing is attached otherwise.
- store: an object kept between scripts of this session. Put large data there rather than returning it.
- console.log(...) for short notes.
On failure, "done" counts the calls that had already gone through: do not repeat those writes. A script over ${INLINE_MS / 1000} s returns {running:true, runId}: call again with that runId.`;

const CODE_SCHEMA = {
  type: 'object',
  properties: {
    code: { type: 'string', description: 'The script. Omit when following a run.' },
    whole: { type: 'boolean', description: 'After an outline, sends the next long result whole, once. Ignored before one.' },
    runId: { type: 'string', description: 'Wait for a script still running.' },
    cancel: { type: 'boolean', description: 'With runId: stop it. Calls already sent may still complete.' },
  },
};

/**
 * The description of `netsu_code` with as much of the API as fits. Nothing in it is ever cut short:
 * half a list reads like a whole one.
 * @param {string} base @param {string} app
 * @param {ReturnType<typeof import('./api').createApi> | null} api  null while the app is closed
 * @param {string | null} guide  '' without one to give, null when it is not known
 * @param {string[]} direct
 */
function withApi(base, app, api, guide, direct) {
  if (!api) return { text: `${base}\nTools and actions: call netsu_api without names.`, guideIncluded: false };
  const also = direct.length
    ? `\nAlso tools of their own: ${direct.join(', ')}. Call one directly to run the code it takes. Use netsu_code for everything else, to chain calls, or to keep a large result out of your context.`
    : '';
  const first = guide === ''
    ? 'Look signatures up with netsu_api before you use them, all in one call. There is no guide to ask for.'
    : `Call netsu_api before your first script, with every name you need: it gives the signatures and ${app}'s guide.`;
  const names = api.toolNames().join(' ');
  const ways = [
    ...(guide === null ? [] : [{
      text: `${guide ? `\nGuide of ${app}, which you must follow:\n${guide}` : ''}\nAll there is to call, with its parameters (no need for netsu_api):\n${api.reference()}`,
      guideIncluded: !!guide,
    }]),
    ...[`Tools and actions:\n${api.catalogue()}`, `Tools (their actions: netsu_api): ${names}`, `Tools. Read "uv_(unwrap align)" as uv_unwrap and uv_align, and use those whole names: ${api.families()}`]
      .map((list) => ({ text: `\n${first}\n${list}`, guideIncluded: false })),
    { text: `\n${first}\n${api.toolNames().length} tools: netsu_api without names lists them.`, guideIncluded: false },
  ];
  const way = ways.find(({ text }) => base.length + also.length + text.length <= MAX_DESCRIPTION_CHARS) || ways[ways.length - 1];
  return { text: base + also + way.text, guideIncluded: way.guideIncluded };
}

/** @param {string} text */
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

/// It is never said to be read-only: its scripts call every tool. Nothing else here depends on these
/// hints, which a client is free to ignore.
/** @param {string} description @param {boolean} openWorld the app reaches beyond itself, like the web */
const codeTool = (description, openWorld) => ({
  name: 'netsu_code',
  description,
  inputSchema: CODE_SCHEMA,
  annotations: { title: 'Run a script', readOnlyHint: false, destructiveHint: true, openWorldHint: openWorld },
});

/// A message that says when it is cut, and by how much.
/** @param {string} text */
const cut = (text, max = MAX_ERROR_CHARS) => (text.length > max ? `${text.slice(0, max)}… (cut, ${text.length} characters)` : text);

/// What the agent must not do after a call that says to stop.
/** @param {'denied' | 'unknown'} stop @param {string} call */
const stopAdvice = (stop, call) => (stop === 'denied'
  ? 'Do not try this again unless the user asks for it.'
  : `Nobody knows whether this call went through (${call}): check before you repeat it.`);

/// A call that went through is not one to make again because its result is lost.
/** @param {any} e */
const unreadable = (e) => `this call went through, but its result cannot be read: ${(e && e.message) || e}`;

/// Why a call failed, partial outcome included: a bulk action that half succeeded says which half in
/// its other fields, and may carry no `error` at all.
/** @param {any} result */
function failureText(result) {
  const { ok: _ok, error, stop: _stop, __images: _images, __files: _files, ...rest } = result;
  // It must never throw: a stop would be lost with it.
  let details = '';
  try { details = Object.keys(rest).length ? JSON.stringify(rest) : ''; } catch { details = '(its details cannot be read)'; }
  return [error || 'failed', cut(details, MAX_FAILURE_CHARS)].filter(Boolean).join(' ');
}

/** @param {string} app */
const apiTool = (app) => ({
  name: 'netsu_api',
  description: `How to call ${app} from netsu_code. `
    + 'names: a tool ("library") or one of its actions ("library.move"), with parameters. '
    + 'Ask for everything you need in one call. Without names: the list of tools and actions.',
  inputSchema: {
    type: 'object',
    properties: { names: { type: 'array', items: { type: 'string' }, description: 'e.g. ["library", "collections.add_shots"]' } },
  },
  annotations: { title: 'Look up the API', readOnlyHint: true, openWorldHint: false },
});

module.exports = { INLINE_MS, GUIDE_AGAIN, MAX_DESCRIPTION_CHARS, instructions, codeDescription, withApi, codeTool, apiTool, textResult, cut, stopAdvice, unreadable, failureText };
