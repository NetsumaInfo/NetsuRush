// @ts-check
// What an agent reads of code mode: the server's instructions and the definitions of its two tools.

const { MAX_IMAGES } = require('../format');

/// Clients drop a tool call after about a minute: a longer script answers with a runId before that.
const INLINE_MS = 40000;

/// The name that gives the guide again, for an agent that no longer has it.
const GUIDE_AGAIN = 'guide!';

const HOW = 'This server works by code: look up the actions you need with netsu_api, then do the whole job in as few netsu_code scripts as possible, filtering in the script and returning only what you need to read.';

/** @param {string} app @param {boolean} guide */
const instructions = (app, guide) => (guide
  ? `${HOW} Call netsu_api before your first script: its first answer also holds ${app}'s guide, which you must follow (names: ["${GUIDE_AGAIN}"] gives it again). A tool that answers in words resolves to {text}.`
  : HOW);

/** @param {string} app @param {boolean} jobs @param {string[]} rules */
const codeDescription = (app, jobs, rules) => `Runs JavaScript that drives ${app}. Batch the work: loop, filter and chain calls in one script, and return only what you need to read (counts, a few fields), never whole lists.
The script is the body of an async function: use await, and return the answer. No files, network, timers, import or require.
- await nr.<tool>.<action>({params}): one object of named parameters. Look signatures up with netsu_api first, do not guess them. Resolves to the tool's result object; throws on failure or refusal, and an uncaught error stops the script. Wrap a call in try/catch to carry on past a bad item.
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
    runId: { type: 'string', description: 'Wait for a script still running.' },
    cancel: { type: 'boolean', description: 'With runId: stop it. Calls already sent still complete.' },
  },
};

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
  annotations: { readOnlyHint: true, openWorldHint: false },
});

module.exports = { INLINE_MS, CODE_SCHEMA, GUIDE_AGAIN, instructions, codeDescription, apiTool };
