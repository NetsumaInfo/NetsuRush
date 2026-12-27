// @ts-check
// Skills: scripts that did a job well, kept with how to use them, so that an agent runs one again
// instead of writing it again. They belong to one app on one machine, in the store the host gives.
//
// What the model is told is not enough, so the code holds the rules: the script of a skill is taken
// from a run of this session that ended well, never from the agent, and its text must pass the
// NetsuSkills rules below before anything is written.

const { MAX_DESCRIPTION_CHARS, textResult, cut } = require('./texts');

const MAX_SKILLS = 50;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION = 1024;
const MAX_LINES = 500;
const MAX_BODY_CHARS = 40000;
const MAX_CODE_CHARS = 200000;
const MAX_INPUT_CHARS = 1e6;
/// Runs that ended well, kept to be saved: the latest ones of this session.
const KEEP_PROVEN = 20;
/// What the list in the tool's description shows of each skill.
const LISTED_CHARS = 200;

/// The rules of NetsuSkills that a skill written by an agent can be checked against. Each says what
/// fails, so that the agent can fix it.
/** @param {{ name?:any, description?:any, body?:any }} skill @returns {string[]} */
function checkSkill({ name, description, body }) {
  const problems = [];
  const n = typeof name === 'string' ? name : '';
  const d = typeof description === 'string' ? description.trim() : '';
  const b = typeof body === 'string' ? body.trim() : '';
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(n) || n.length > MAX_NAME_CHARS) problems.push(`name: kebab-case, lowercase letters, digits and hyphens, ${MAX_NAME_CHARS} characters at most`);
  if (/^(super|ultra|pro|amazing|awesome|best|smart)-/.test(n)) problems.push('name: say the action or the domain, not a quality');
  if (!d || d.length > MAX_DESCRIPTION) problems.push(`description: 1 to ${MAX_DESCRIPTION} characters`);
  if (d && !/^Use when /.test(d)) problems.push('description: third person, starting with "Use when", with the words a user would type');
  if (/\bI (will|can|am)\b|\byou are an?\b/i.test(d)) problems.push('description: no "I will" or "you are"');
  if (!b) problems.push('body: the procedure is missing');
  if (b.split('\n').length > MAX_LINES || b.length > MAX_BODY_CHARS) problems.push(`body: ${MAX_LINES} lines and ${MAX_BODY_CHARS} characters at most`);
  if (b.startsWith('---')) problems.push('body: no front matter, it is written from name and description');
  if (b && !/^\s*1\.\s/m.test(b)) problems.push('body: numbered steps (1. ...), in the imperative');
  if (b && !(/^##\s+Anti-patterns\s*$/im.test(b) && /❌.*→.*✅/.test(b))) problems.push('body: an "## Anti-patterns" section, with lines "❌ what an agent does by default → ✅ what this skill does"');
  if (/you are an expert|it'?s important to note|it is important to note/i.test(b)) problems.push('body: no filler ("you are an expert", "it is important to note")');
  return problems;
}

/** @param {string} app */
const RULES = (app) => `Skills of ${app} on this machine: scripts that did a job well, saved with how to use them.
- Before you write a script, see if a skill does the job: action "read" gives its steps and code, "run" runs it with input.
- After a script that did a job worth doing again, save it: action "save", runId of that script ("last" for the latest), name, description, body. Only a script of this session that ended with ok, no failed and no unknown call can be saved. Its code is taken from the run: write it to read its values from \`input\` (netsu_code takes input) so that it works again with others.
- name: kebab-case. description: starts with "Use when", the words a user would type, up to ${MAX_DESCRIPTION} characters. body: numbered steps in the imperative, then "## Anti-patterns" with "❌ … → ✅ …" lines; no filler. replace: true to change a skill.`;

/** @param {string} app @param {{ name:string, description:string }[]} skills */
function skillTool(app, skills) {
  let description = RULES(app);
  const lines = skills.map(({ name, description: d }) => `- ${name}: ${cut(d, LISTED_CHARS)}`);
  const head = `\nSaved here (${skills.length}):\n`;
  let shown = 0;
  while (shown < lines.length && description.length + head.length + lines.slice(0, shown + 1).join('\n').length + 60 <= MAX_DESCRIPTION_CHARS) shown += 1;
  if (skills.length) description += `${head}${lines.slice(0, shown).join('\n')}${shown < lines.length ? `\n${lines.length - shown} more: action "list"` : ''}`;
  else description += '\nNone yet.';
  return {
    name: 'netsu_skill',
    description,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'run', 'save', 'remove'] },
        name: { type: 'string' },
        input: { type: 'object', description: 'run: given to the script as `input`.' },
        runId: { type: 'string', description: 'save: the script that ended well, or "last".' },
        description: { type: 'string', description: 'save' },
        body: { type: 'string', description: 'save: the steps, then ## Anti-patterns.' },
        replace: { type: 'boolean', description: 'save: change a skill that exists.' },
      },
      required: ['action'],
    },
    annotations: { title: 'Skills', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  };
}

/// The script as it runs: `input` first. JSON is a JavaScript expression.
/** @param {string} code @param {any} input */
function withInput(code, input) {
  const json = JSON.stringify(input === undefined ? null : input);
  if (json === undefined || json.length > MAX_INPUT_CHARS) throw new Error(`input: a JSON value of ${MAX_INPUT_CHARS} characters at most`);
  return `const input = ${json};\n${code}`;
}

/**
 * @param {{ app:string, store:any, isClosed:()=>boolean }} deps
 */
function createSkills({ app, store, isClosed }) {
  /** @type {Map<string, { code:string, input:any }>} */
  const proven = new Map();
  let last = '';

  /** @param {string} message */
  const refuse = (message) => ({ result: textResult(`${message}. Nothing was saved.`, true) });

  return {
    /** @returns {Promise<any>} */
    async tool() {
      let skills = [];
      try { skills = await store.list(); } catch { /* shown as none */ }
      return skillTool(app, skills);
    },

    /// A script ended with ok, no failed and no unknown call: it may become a skill.
    /** @param {string} id @param {string} code @param {any} input */
    remember(id, code, input) {
      if (code.length > MAX_CODE_CHARS) return;
      proven.set(id, { code, input });
      last = id;
      for (const key of proven.keys()) if (proven.size > KEEP_PROVEN) proven.delete(key);
    },

    /**
     * What `netsu_skill` does. `run` gives the script to run as one of netsu_code, with its input.
     * @param {any} args @returns {Promise<{ result?: any, source?: { code:string, input:any } }>}
     */
    async handle(args) {
      const action = String(args.action || '');
      if (action === 'list') {
        const skills = await store.list();
        return { result: textResult(skills.length ? skills.map((/** @type {any} */ s) => `${s.name}: ${s.description}`).join('\n') : `${app} has no skill on this machine yet.`) };
      }
      if (action === 'read' || action === 'run') {
        const skill = await store.read(String(args.name || ''));
        if (!skill || typeof skill.code !== 'string') return { result: textResult(`no skill "${cut(String(args.name), 80)}": action "list" gives them`, true) };
        if (action === 'read') {
          return { result: textResult(`${skill.text}\n\nscripts/run.js (it reads \`input\`):\n${skill.code}${skill.example ? `\n\nscripts/example.json, the input it worked with:\n${skill.example}` : ''}`) };
        }
        return { source: { code: skill.code, input: args.input === undefined ? null : args.input } };
      }
      if (action === 'remove') {
        const gone = await store.remove(String(args.name || ''));
        return { result: textResult(gone ? `removed: ${args.name}` : `no skill "${cut(String(args.name), 80)}"`, !gone) };
      }
      if (action !== 'save') return { result: textResult('action: list, read, run, save or remove', true) };

      const problems = checkSkill(args);
      if (problems.length) return refuse(`This skill breaks the rules:\n- ${problems.join('\n- ')}\nFix them and save again`);
      const id = args.runId === 'last' ? last : String(args.runId || '');
      const run = proven.get(id);
      if (!run) return refuse(`no script of this session that ended well has the id "${cut(id || String(args.runId), 80)}": only one that ended with ok, no failed and no unknown call can be saved`);
      const existing = await store.list();
      const there = existing.some((/** @type {any} */ s) => s.name === args.name);
      if (there && args.replace !== true) return refuse(`"${args.name}" exists: read it, then save with replace: true to change it`);
      if (!there && existing.length >= MAX_SKILLS) return refuse(`${app} has ${existing.length} skills here, the most there may be: remove one first`);
      if (isClosed()) return refuse('this session is closed');
      await store.save({ name: args.name, description: args.description.trim(), body: args.body, code: run.code, example: `${JSON.stringify(run.input === undefined ? null : run.input, null, 2)}\n` });
      return { result: textResult(`saved: ${args.name}. Run it with action "run" and its input.`) };
    },
  };
}

/**
 * The script a call runs, and what it comes from: a skill, or the code of netsu_code. A skill always
 * has `input`; a script only when it is given one. Or the answer itself, for anything else a skill does.
 * Only a skill waits: before a script, a request must be known at once, or its cancel would be lost.
 * @param {ReturnType<typeof createSkills> | null} skills @param {string} name @param {any} args
 * @returns {Prepared | Promise<Prepared>}
 */
function scriptOf(skills, name, args) {
  if (name === 'netsu_skill' && skills) {
    return skills.handle(args).then((asked) => (asked.result ? { result: asked.result, script: '' } : made(name, asked.source, true)), failed);
  }
  const isCode = name === 'netsu_code' && !args.runId;
  if (isCode && (typeof args.code !== 'string' || !args.code.trim())) return { result: textResult('code is required', true), script: '' };
  return isCode ? made(name, { code: args.code, input: args.input }, !!skills) : { script: '' };
}

/** @typedef {{ result?: any, source?: { code:string, input:any }, script: string }} Prepared */

/** @param {string} name @param {any} source @param {boolean} skills @returns {Prepared} */
function made(name, source, skills) {
  try {
    return { source, script: name === 'netsu_skill' || (skills && source.input !== undefined) ? withInput(source.code, source.input) : source.code };
  } catch (e) { return failed(e); }
}

/** @param {any} e @returns {Prepared} */
const failed = (e) => ({ result: textResult(cut(String((e && e.message) || e)), true), script: '' });

module.exports = { createSkills, checkSkill, withInput, scriptOf, MAX_SKILLS, MAX_INPUT_CHARS };
