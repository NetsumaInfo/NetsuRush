// @ts-check
// Compact tool listing for MCP clients. The full registry weighs about 23 000 tokens, and a client
// that loads every definition up front (Claude Desktop, Cursor, Codex) pays them on every
// conversation, used or not. The compact listing keeps what a model needs to pick a tool (its
// summary, its action names, its parameter names and types) and drops what it needs only to use
// one: per-action usage lines and parameter descriptions. `netsu_help` hands those back on demand,
// for a whole tool or several of its actions at once.
//
// Pure functions over tool definitions: the stdio server also requires this file, outside the core.

const HELP_TOOL = 'netsu_help';

/// A definition is compacted only when that clearly pays. Below this share of its size saved, the
/// model would lose real information (the frame rules of build_timeline) and owe a help call for it.
const MIN_SAVING = 0.3;

/** @param {any} schema @returns {any} */
function stripDescriptions(schema) {
  if (Array.isArray(schema)) return schema.map(stripDescriptions);
  if (!schema || typeof schema !== 'object') return schema;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    // Under `properties` the keys are parameter names, one of which may be called "description".
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, stripDescriptions(sub)]));
    } else if (key !== 'description') {
      out[key] = stripDescriptions(value);
    }
  }
  return out;
}

/// What a tool is for, without its action list. A domain tool puts that in everything before
/// "actions:", and it carries the rules of use, so it is kept whole.
/** @param {string} text */
function summaryOf(text) {
  const full = String(text || '');
  const at = full.indexOf('\nactions:\n');
  return (at >= 0 ? full.slice(0, at) : full).trim();
}

/** @param {any} tool @returns {string[]} */
function actionNames(tool) {
  const action = tool && tool.inputSchema && tool.inputSchema.properties && tool.inputSchema.properties.action;
  return action && Array.isArray(action.enum) ? action.enum.map(String) : [];
}

/// One MCP tool definition, compacted, or the original when `netsu_help` could not give its actions
/// back one by one (the resolve_* tools describe them in running text, with rules that must be
/// seen before choosing) or when it would barely shrink.
/** @param {any} tool */
function compactTool(tool) {
  if (!usageLines(tool).length) return tool;
  // The action names are already in the schema's enum: repeating them would pay for them twice.
  const description = `${summaryOf(tool.description)} Usage of each action: netsu_help {tool:"${tool.name}", actions:[…]}.`;
  const compact = { ...tool, description, inputSchema: stripDescriptions(tool.inputSchema) };
  return JSON.stringify(compact).length <= JSON.stringify(tool).length * (1 - MIN_SAVING) ? compact : tool;
}

/** @param {any[]} tools */
function compactTools(tools) {
  return tools.map(compactTool);
}

/// "summary\nactions:\n- usage\n- usage…" gives the usage lines; any other description gives none.
/** @param {any} tool @returns {string[]} */
function usageLines(tool) {
  const text = String((tool && tool.description) || '');
  const at = text.indexOf('\nactions:\n');
  if (at < 0) return [];
  return text.slice(at).split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
}

/// A usage line starts with the action's signature: `list(query?, folder|folderId?) — …`. The
/// parameters an action reads are the names in its parentheses.
/** @param {string} usage @returns {string[]} */
function usageParams(usage) {
  const open = String(usage).match(/^[\w-]+\(/);
  if (!open) return [];
  // Only the signature's own level names parameters: what nested brackets hold describes one of
  // them (`scenes?[{file_path, scene_index}]`, `framesPerShot? (2-4, leave out for smart)`).
  let depth = 1;
  let inner = '';
  for (let i = open[0].length; i < usage.length && depth > 0; i += 1) {
    const c = usage[i];
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (depth === 1) inner += c;
  }
  return inner.split(',')
    .flatMap((part) => part.trim().split(/[|+]/))
    .map((name) => (name.trim().match(/^\w+/) || [''])[0])
    .filter((name) => name && name !== 'null');
}

/// The usage line and parameters of one domain action, or null when the tool does not describe its
/// actions one per line.
/** @param {any} tool @param {string} action */
function actionHelp(tool, action) {
  const usage = usageLines(tool).find((u) => u.startsWith(`${action}(`));
  if (!usage) return null;
  const props = (tool.inputSchema && tool.inputSchema.properties) || {};
  /** @type {Record<string, any>} */
  const params = {};
  // waitSeconds applies to every long action, so no usage line repeats it.
  for (const p of [...usageParams(usage), 'waitSeconds']) if (props[p]) params[p] = props[p];
  return { usage, params };
}

/**
 * The full definition of one tool, or of some of its actions.
 * @param {any[]} tools  the definitions the caller may see
 * @param {{ tool?:string, actions?:string[]|string }} input
 */
function help(tools, input) {
  const name = String((input && input.tool) || '');
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    const names = tools.map((t) => t.name).filter((n) => n !== HELP_TOOL);
    return { ok: false, error: `unknown tool "${name}"; expected one of ${names.join(', ')}` };
  }
  const asked = input && input.actions ? [input.actions].flat().map(String) : [];
  const valid = actionNames(tool);
  const unknown = asked.filter((a) => !valid.includes(a));
  if (unknown.length) {
    return { ok: false, error: `unknown action "${unknown.join('", "')}" for ${name}; expected one of ${valid.join(', ') || '(none)'}` };
  }
  const whole = { ok: true, tool: name, description: tool.description, inputSchema: tool.inputSchema };
  const found = asked.map((a) => actionHelp(tool, a));
  if (!found.length || found.includes(null)) return whole;
  const parts = /** @type {{ usage:string, params:Record<string, any> }[]} */ (found);
  return { ok: true, tool: name, usage: parts.map((p) => p.usage), params: Object.assign({}, ...parts.map((p) => p.params)) };
}

module.exports = {
  HELP_TOOL, compactTools, compactTool, stripDescriptions, summaryOf, actionNames, usageLines, usageParams, actionHelp, help,
};
