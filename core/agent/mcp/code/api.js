// @ts-check
// The API a code mode script calls, derived from the tool definitions the classic server lists:
// `nr.library.move({...})` is the tool netsu_library with action "move". Nothing is declared twice,
// so an action added to a domain table is callable from a script at once.
//
// Calls are checked here before they leave. A wrong action name would otherwise reach the gate as
// an unknown call, rated destructive, and prompt the user; a mistyped parameter would be silently
// ignored, over and over in a loop.

const { actionNames, actionHelp, usageLines, summaryOf, HELP_TOOL } = require('../../tools/compact');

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

/** @param {any[]} definitions */
function createApi(definitions) {
  const tools = definitions.filter((t) => t.name !== HELP_TOOL);

  /** @param {string} name */
  function find(name) {
    const tool = tools.find((t) => t.name === name) || tools.find((t) => t.name === `netsu_${name}`);
    if (!tool) throw new Error(`unknown tool "${name}"; expected one of ${tools.map((t) => shortName(t.name)).join(', ')}`);
    return tool;
  }

  /** @param {any} tool @param {string} action */
  function checkAction(tool, action) {
    const actions = actionNames(tool);
    const short = shortName(tool.name);
    if (action && !actions.includes(action)) {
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

  /// "library" documents a whole tool, "library.move" one action with its parameters.
  /** @param {string} name */
  function describe(name) {
    const [toolName, action = ''] = String(name).replace(/^nr\./, '').split('.');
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

  /// Turns a script's call into a tool call, or throws an error that tells the agent how to fix it.
  /** @param {string} toolName @param {string} action @param {any} input */
  function resolve(toolName, action, input) {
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
      if (unknown.length) throw new Error(`${label}: unknown parameter "${unknown.join('", "')}"${help()}`);
    }
    const missing = (schema.required || []).filter((/** @type {string} */ k) => args[k] === undefined);
    if (missing.length) throw new Error(`${label}: missing parameter "${missing.join('", "')}"${help()}`);
    return { name: tool.name, args, label };
  }

  return { catalogue, describe, resolve, toolNames: () => tools.map((t) => shortName(t.name)) };
}

module.exports = { createApi, signature, typeOf };
