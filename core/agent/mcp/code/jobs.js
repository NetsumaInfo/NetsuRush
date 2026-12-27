// @ts-check
// Long work that a tool starts and does not finish in its answer: a video, an upscale, an export. Such a
// tool answers with a job id, and another tool says how the job stands. `nr.job(result)` waits for it.
//
// What a job looks like is given as data, never as code: it goes into the script's thread, where the
// prelude reads it. The wait between two looks happens in the host, and counts as a call: a script gets
// no timer of its own, and every look goes through `callTool` like any other call.

/**
 * @typedef {Object} JobCall
 * @property {string} tool  the tool to call, as the app lists it
 * @property {string} [action]  its `action`, for a tool that has one
 * @property {string} arg  the parameter that takes the job id
 * @property {Record<string, any>} [args]  other arguments, always the same
 *
 * @typedef {Object} JobSpec
 * @property {string} id  where a start result holds the job id: a field, or a path like `data.id`
 * @property {string} [flag]  a field that must be true in a start result, as `background`
 * @property {JobCall} status  the call that says how a job stands
 * @property {string} [state]  where its answer says it, `status` by default
 * @property {string[]} [done]  the states of a job that has ended well, in any case
 * @property {string[]} [failed]  those of a job that has ended badly
 * @property {string[]} [running]  when given, any other state is a failure too
 * @property {string} [error]  where a failed job says why, `error` by default
 * @property {string} [output]  where the answer of an ended job holds its result. Without it and
 *   without `result`, the whole answer is the result
 * @property {JobCall} [result]  a call that gives the result once the job has ended
 * @property {[number, number]} [every]  seconds before the first look, and the longest between two:
 *   the wait doubles from the first to the second. [2, 10] by default
 * @property {string} [about]  what the agent reads about it, in a few words
 */

/// NetsuRush and the other Netsu apps: `netsu_jobs` waits up to 20 s itself, so no pause between looks.
/** @type {JobSpec} */
const NETSU_JOBS = {
  id: 'jobId',
  flag: 'background',
  status: { tool: 'netsu_jobs', action: 'wait', arg: 'jobId', args: { seconds: 20 } },
  done: ['done'],
  running: ['running'],
  output: 'result',
  every: [0, 0],
  about: 'a long action (index, export, upscale) may return {background:true, jobId}; this waits for its real result.',
};

const DONE = ['done', 'completed', 'complete', 'succeeded', 'success', 'successful', 'finished', 'ready', 'ok'];
const FAILED = ['failed', 'failure', 'error', 'errored', 'canceled', 'cancelled', 'aborted', 'expired', 'rejected', 'nsfw'];
const MAX_WORDS = 40;
const MAX_ABOUT_CHARS = 300;

/** @param {any} value */
const isText = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200;

/** @param {any} call @param {string} where */
function checkCall(call, where) {
  if (!call || !isText(call.tool) || !isText(call.arg)) throw new Error(`jobs.${where} needs a tool and an arg`);
  if (call.action !== undefined && !isText(call.action)) throw new Error(`jobs.${where}.action must be a name`);
  if (call.args !== undefined && (!call.args || typeof call.args !== 'object' || Array.isArray(call.args))) throw new Error(`jobs.${where}.args must be an object`);
  return { tool: call.tool, ...(call.action ? { action: call.action } : {}), arg: call.arg, args: { ...(call.args || {}) } };
}

/** @param {any} list @param {string} name */
function words(list, name) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length > MAX_WORDS || !list.every(isText)) throw new Error(`jobs.${name} must be a list of up to ${MAX_WORDS} words`);
  return list.map((w) => w.toLowerCase());
}

/**
 * What `jobs` means for a mode: `true` for the Netsu apps, a spec for any other, nothing otherwise.
 * A spec that does not hold together is refused when the mode is made, not in the middle of a script.
 * @param {boolean | JobSpec | null | undefined} jobs @returns {Required<Omit<JobSpec, 'flag'|'running'|'output'|'result'>> & JobSpec | null}
 */
function jobSpec(jobs) {
  if (!jobs) return null;
  if (jobs === true) return jobSpec(NETSU_JOBS);
  if (typeof jobs !== 'object' || !isText(jobs.id)) throw new Error('jobs needs id: where a start result holds the job id');
  const every = jobs.every || [2, 10];
  if (!Array.isArray(every) || every.length !== 2 || !every.every((n) => typeof n === 'number' && n >= 0 && n <= 30) || every[0] > every[1]) {
    throw new Error('jobs.every must be [first, longest], in seconds, from 0 to 30');
  }
  for (const key of /** @type {const} */ (['flag', 'state', 'error', 'output'])) {
    if (jobs[key] !== undefined && !isText(jobs[key])) throw new Error(`jobs.${key} must be a field name`);
  }
  const running = words(jobs.running, 'running');
  return {
    id: jobs.id,
    ...(jobs.flag ? { flag: jobs.flag } : {}),
    status: checkCall(jobs.status, 'status'),
    state: jobs.state || 'status',
    done: words(jobs.done, 'done') || DONE,
    failed: words(jobs.failed, 'failed') || FAILED,
    ...(running ? { running } : {}),
    error: jobs.error || 'error',
    ...(jobs.output ? { output: jobs.output } : {}),
    ...(jobs.result ? { result: checkCall(jobs.result, 'result') } : {}),
    every: [every[0], every[1]],
    about: String(jobs.about || `${jobs.status.tool} follows a job that a tool started, and gives its result.`).slice(0, MAX_ABOUT_CHARS),
  };
}

/** The line of the description of netsu_code. @param {JobSpec} spec */
const jobLine = (spec) => (spec.flag
  ? `- await nr.job(result): ${spec.about}\n`
  : `- await nr.job(result): a long action answers with a job (${spec.id}), not its result. ${spec.about} nr.job waits until it ends and gives its result, or throws if it failed. Never start the action again to see how it stands: that starts a new job, which may be billed.\n`);

module.exports = { jobSpec, jobLine, NETSU_JOBS, DONE, FAILED };
