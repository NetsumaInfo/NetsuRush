// @ts-check
// The API a code mode script calls, derived from the tool definitions the classic server lists:
// `nr.library.move({...})` is the tool netsu_library with action "move". Nothing is declared twice,
// so an action added to a domain table is callable from a script at once.
//
// Calls are checked here before they leave. A wrong action name would otherwise reach the gate as
// an unknown call, rated destructive, and prompt the user; a mistyped parameter would be silently
// ignored, over and over in a loop.

const { actionNames, actionHelp, usageLines, summaryOf, HELP_TOOL } = require('../../tools/compact');
const { MAX_NAME_CHARS, MAX_API_CHARS, MAX_API_NAMES } = require('./limits');
/// What is searched of a description when a name is wrong: its start says what the tool does.
const MAX_ABOUT_CHARS = 2000;

/** @param {string} toolName */
const shortName = (toolName) => toolName.replace(/^netsu_/, '');

/** @param {any} tool @returns {Record<string, any>} */
const propsOf = (tool) => (tool.inputSchema && tool.inputSchema.properties) || {};

/// `move(ids[]|id, folder?) — …` → `library.move({ids[]|id, folder?}) — …`: a script passes one
/// object, and a positional-looking signature makes models pass positional arguments.
/** @param {any} tool @param {string} usage */
function signature(tool, usage) {
  const open = usage.indexOf('(');
  let depth = 0;
  for (let i = open; i >= 0 && i < usage.length; i += 1) {
    if ('([{'.includes(usage[i])) depth += 1;
    else if (')]}'.includes(usage[i]) && (depth -= 1) === 0) {
      const inner = usage.slice(open + 1, i);
      return `${shortName(tool.name)}.${usage.slice(0, open)}(${inner ? `{${inner}}` : ''})${usage.slice(i + 1)}`;
    }
  }
  return `${shortName(tool.name)}.${usage}`;
}

/// A JSON Schema as a TypeScript-like type, nested shapes and their notes included: a script builds
/// these objects itself, and "object[]" would leave it guessing the fields.
/** @param {any} schema @param {Record<string, any>} defs @param {string[]} [inside] definitions being expanded @returns {string} */
function typeOf(schema, defs, inside = []) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (schema.$ref) {
    const name = String(schema.$ref).split('/').pop() || '';
    // A definition that contains itself is named the second time.
    return inside.includes(name) || !defs[name] ? name : typeOf(defs[name], defs, [...inside, name]);
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((/** @type {any} */ v) => JSON.stringify(v)).join('|');
  const union = schema.anyOf || schema.oneOf;
  if (union) return [...new Set(union.map((/** @type {any} */ s) => typeOf(s, defs, inside)))].join(' | ');
  if (schema.allOf) return schema.allOf.map((/** @type {any} */ s) => typeOf(s, defs, inside)).join(' & ');
  if (Array.isArray(schema.type)) return schema.type.map((/** @type {string} */ type) => typeOf({ ...schema, type }, defs, inside)).join('|');
  if (schema.type === 'array' || schema.items || schema.prefixItems) {
    if (schema.prefixItems) return `[${schema.prefixItems.map((/** @type {any} */ s) => typeOf(s, defs, inside)).join(', ')}]`;
    const item = typeOf(schema.items, defs, inside);
    return /[|&]/.test(item) && !item.startsWith('{') ? `(${item})[]` : `${item}[]`;
  }
  if (schema.properties && Object.keys(schema.properties).length) {
    const fields = Object.entries(schema.properties).map(([name, field]) => {
      const note = field && field.description ? ` /* ${field.description} */` : '';
      return `${name}${(schema.required || []).includes(name) ? '' : '?'}: ${typeOf(field, defs, inside)}${note}`;
    });
    return `{${fields.join(', ')}}`;
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') return `{[key]: ${typeOf(schema.additionalProperties, defs, inside)}}`;
  if ((schema.type === 'number' || schema.type === 'integer') && (schema.minimum !== undefined || schema.maximum !== undefined)) {
    return `${schema.type} ${schema.minimum ?? ''}..${schema.maximum ?? ''}`;
  }
  return schema.type || 'any';
}

/** @param {Record<string, any>} params @param {any} inputSchema @param {string[]} [required] */
function paramLines(params, inputSchema, required = []) {
  const defs = (inputSchema && (inputSchema.$defs || inputSchema.definitions)) || {};
  return Object.entries(params).map(([name, schema]) => (
    `  ${name}${required.includes(name) ? ' (required)' : ''}: ${typeOf(schema, defs)}${schema && schema.description ? ` — ${schema.description}` : ''}`
  ));
}

/// Past this many tools, a wrong name is answered with the closest ones instead of all of them.
const MAX_NAMES = 20;

/// Looking for names close to a very long one would take seconds, and its error would be as long.
/** @param {string} name */
function checkLength(name) {
  if (name.length > MAX_NAME_CHARS) throw new Error(`no tool or action has a name of ${name.length} characters`);
}

/// The tools that share the most words with a wrong name: in their name first, then in what they do,
/// so that "transcribe" finds a tool that only says it in its description.
/** @param {string} wrong @param {{ name:string, about:string }[]} tools */
function closest(wrong, tools) {
  const words = wrong.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);
  const hits = (/** @type {string} */ text) => words.filter((word) => text.includes(word)).length;
  return tools.map(({ name, about }) => ({ name, score: 2 * hits(name.toLowerCase()) + hits(about) })).filter((n) => n.score)
    .sort((a, b) => b.score - a.score).slice(0, MAX_NAMES / 2).map((n) => n.name);
}

/** @param {any[]} definitions */
function createApi(definitions) {
  const tools = definitions.filter((t) => t.name !== HELP_TOOL);

  /** @param {string} name */
  function find(name) {
    const tool = tools.find((t) => t.name === name) || tools.find((t) => t.name === `netsu_${name}`);
    if (tool) return tool;
    checkLength(name);
    const names = tools.map((t) => shortName(t.name));
    if (names.length <= MAX_NAMES) throw new Error(`unknown tool "${name}"; expected one of ${names.join(', ')}`);
    const near = closest(name, tools.map((t) => ({ name: shortName(t.name), about: String(t.description || '').slice(0, MAX_ABOUT_CHARS).toLowerCase() })));
    throw new Error(`unknown tool "${name}"${near.length ? `; the closest are ${near.join(', ')}` : ''}. netsu_api without names lists all ${names.length}`);
  }

  /// `object.list` for the tool object_list, which is how a grouped name reads: only when nothing has
  /// the name before the dot, and one tool has the whole of it.
  /** @param {string} toolName @param {string} action @returns {[string, string]} */
  function ungroup(toolName, action) {
    const has = (/** @type {string} */ name) => tools.some((t) => t.name === name || t.name === `netsu_${name}`);
    const whole = `${toolName.replace(/_$/, '')}_${action}`;
    return action && !has(toolName) && has(whole) ? [whole, ''] : [toolName, action];
  }

  /** @param {any} tool @param {string} action */
  function checkAction(tool, action) {
    const actions = actionNames(tool);
    const short = shortName(tool.name);
    if (action && !actions.includes(action)) {
      checkLength(action);
      throw new Error(actions.length
        ? `unknown action "${action}" for ${short}; expected one of ${actions.join(', ')}`
        : `${short} has no actions: call nr.${short}({...})`);
    }
  }

  /// One line per tool: all an agent needs to know which names to look up.
  function catalogue() {
    const single = tools.filter((t) => !actionNames(t).length).map((t) => shortName(t.name));
    return [
      ...tools.filter((t) => actionNames(t).length).map((t) => `${shortName(t.name)}: ${actionNames(t).join(' ')}`),
      ...(single.length ? [`no actions, nr.<name>({...}): ${single.join(' ')}`] : []),
    ].join('\n');
  }

  /// Every name, the shortest way: `uv_(unwrap align) render` is uv_unwrap, uv_align and render.
  function families() {
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    for (const name of tools.map((t) => shortName(t.name))) {
      const first = /^[^_]+_(?=.)/.exec(name)?.[0] || '';
      groups.set(first, [...(groups.get(first) || []), name.slice(first.length)]);
    }
    return [...groups].map(([first, rest]) => (first && rest.length > 1 ? `${first}(${rest.join(' ')})` : rest.map((r) => first + r).join(' '))).join(' ');
  }

  /// The definitions of these tools as the app lists them. A name it does not have is left out.
  /** @param {string[]} names */
  const pick = (names) => names.flatMap((name) => tools.filter((t) => t.name === name));

  /// Everything `describe` can say: each action with its parameters, when a tool has usage lines.
  const reference = () => tools.flatMap((t) => (usageLines(t).length && actionNames(t).length
    ? [`${shortName(t.name)}: ${summaryOf(t.description)}`, ...actionNames(t).map((a) => describe(`${shortName(t.name)}.${a}`))]
    : [describe(t.name)])).join('\n');

  /// "library" documents a whole tool, "library.move" one action with its parameters.
  /** @param {string} name */
  function describe(name) {
    const [first, second = ''] = String(name).replace(/^nr\./, '').split('.');
    const [toolName, action] = ungroup(first, second);
    const tool = find(toolName);
    checkAction(tool, action);
    const lines = usageLines(tool);
    if (action && lines.length) {
      const h = actionHelp(tool, action);
      if (h) {
        // A script waits with nr.job instead.
        const { waitSeconds: _wait, ...params } = h.params;
        return [signature(tool, h.usage), ...paramLines(params, tool.inputSchema)].join('\n');
      }
    }
    if (lines.length) return [`${shortName(tool.name)}: ${summaryOf(tool.description)}`, ...lines.map((u) => `- ${signature(tool, u)}`)].join('\n');
    const { action: _, ...params } = propsOf(tool);
    const required = ((tool.inputSchema && tool.inputSchema.required) || []).filter((/** @type {string} */ r) => r !== 'action');
    const call = actionNames(tool).length ? `nr.${shortName(tool.name)}.<action>({...})` : `nr.${shortName(tool.name)}({...})`;
    return [`${call} — ${tool.description}`, ...paramLines(params, tool.inputSchema, required)].join('\n');
  }

  /// The answer for several names. Nothing is left out without saying so.
  /** @param {string[]} names */
  function describeAll(names) {
    /** @type {string[]} */
    const parts = [];
    /** @type {string[]} */
    const left = [];
    let found = 0;
    let size = 0;
    for (const name of names) {
      if (parts.length >= MAX_API_NAMES || size >= MAX_API_CHARS) { left.push(name); continue; }
      let part;
      let known = false;
      try { part = describe(name); known = true; } catch (e) { part = `${name.slice(0, MAX_NAME_CHARS)}: ${/** @type {any} */ (e).message}`; }
      if (!parts.length && part.length > MAX_API_CHARS) part = `${part.slice(0, MAX_API_CHARS)}… (cut, ${part.length} characters: ask for its actions one by one if it has some)`;
      if (size + part.length > MAX_API_CHARS && parts.length) { left.push(name); continue; }
      parts.push(part);
      size += part.length;
      if (known) found += 1;
    }
    if (left.length) parts.push(`Not in this answer, which would be too long. Ask again for: ${left.slice(0, MAX_NAMES).map((n) => n.slice(0, MAX_NAME_CHARS)).join(', ')}${left.length > MAX_NAMES ? ` and the ${left.length - MAX_NAMES} others you asked for after them` : ''}`);
    return { text: parts.join('\n\n'), found };
  }

  /// All the names, or as many as fit and how to find the others.
  function listing() {
    const all = catalogue();
    if (all.length <= MAX_API_CHARS) return all;
    const names = tools.map((t) => shortName(t.name));
    let shown = 0;
    for (let size = 0; shown < names.length && size + names[shown].length < MAX_API_CHARS; shown += 1) size += names[shown].length + 1;
    return `${names.slice(0, shown).join(' ')}\n${names.length - shown} more tools are not in this list. Ask for a name you would expect: the closest ones are given.`;
  }

  /// Turns a script's call into a tool call, or throws an error that tells the agent how to fix it.
  /** @param {string} toolName @param {string} action @param {any} input */
  function resolve(toolName, action, input) {
    [toolName, action] = ungroup(toolName, action);
    const tool = find(toolName);
    const actions = actionNames(tool);
    const short = shortName(tool.name);
    const chosen = action || (actions.length && input.action ? String(input.action) : '');
    checkAction(tool, chosen);
    if (actions.length && !chosen) throw new Error(`${short} needs an action: nr.${short}.<${actions.join('|')}>({...})`);
    const label = chosen ? `${short}.${chosen}` : short;
    const args = chosen ? { ...input, action: chosen } : input;

    const schema = tool.inputSchema || {};
    const props = propsOf(tool);
    const help = () => `\n${describe(label)}`;
    if (Object.keys(props).length && schema.additionalProperties !== true && !schema.patternProperties) {
      const unknown = Object.keys(args).filter((k) => !Object.prototype.hasOwnProperty.call(props, k));
      if (unknown.length) {
        const some = unknown.slice(0, MAX_NAMES).map((k) => (k.length > MAX_NAME_CHARS ? `${k.slice(0, MAX_NAME_CHARS)}…` : k));
        throw new Error(`${label}: unknown parameter "${some.join('", "')}"${unknown.length > some.length ? ` and ${unknown.length - some.length} more` : ''}${help()}`);
      }
    }
    const missing = (schema.required || []).filter((/** @type {string} */ k) => args[k] === undefined);
    if (missing.length) throw new Error(`${label}: missing parameter "${missing.join('", "')}"${help()}`);
    return { name: tool.name, args, label };
  }

  return { catalogue, listing, families, reference, pick, describe, describeAll, resolve, toolNames: () => tools.map((t) => shortName(t.name)) };
}

module.exports = { createApi, signature, typeOf };
