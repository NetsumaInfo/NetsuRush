// Compact MCP listing: what an external client sees of each tool, and netsu_help, which hands back
// the usage and parameters the compact listing leaves out.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildDomainTool } = require("../core/agent/tools/app/domain.js");
const { signature } = require("../core/agent/mcp/code/api.js");
const { compactTool, stripDescriptions, summaryOf, actionNames, actionHelp, usageParams, help } = require("../core/agent/tools/compact.js");

const domain = {
  name: "netsu_things",
  summary: "Things in the library. Rules of use are kept.",
  actions: {
    list: { risk: "read", usage: "list(query?, folder|folderId?, limit?) — items", channel: "x:list" },
    move: { risk: "write", usage: "move(ids[]|id, folder|folderId) — move items", channel: "x:move" },
    shots: { risk: "read", usage: "shots(scenes?[{file_path, scene_index}]) — shots", channel: "x:shots" },
    cut: { risk: "write", usage: "cut(id) — long action", channel: "x:cut", long: true },
  },
  params: {
    waitSeconds: { type: "number" },
    query: { type: "string", description: "free text" },
    folder: { type: "string", description: "folder path" },
    folderId: { type: "string", description: "folder id" },
    limit: { type: "number", description: "max items" },
    ids: { type: "array", items: { type: "string", description: "one id" }, description: "item ids" },
    id: { type: "string", description: "one item" },
    scenes: { type: "array", description: "scenes" },
    description: { type: "string", description: "a parameter that happens to be called description" },
  },
};

const things = {
  ...buildDomainTool(domain, { invoke: async () => null, jobs: {} }),
  annotations: { readOnlyHint: false },
};
const prose = {
  name: "resolve_timeline",
  description: "Current timeline. action: list | remove_audio. REMOVING THE AUDIO IS SUPPORTED.",
  inputSchema: { type: "object", properties: { action: { type: "string", enum: ["list", "remove_audio"], description: "long ".repeat(200) } } },
};

test("descriptions are stripped from schemas, parameter names are kept", () => {
  const out = stripDescriptions({ type: "object", properties: domain.params }).properties;
  assert.deepEqual(out.query, { type: "string" });
  assert.deepEqual(out.ids, { type: "array", items: { type: "string" } });
  assert.deepEqual(out.description, { type: "string" }, "a parameter named description survives");
});

test("a domain summary is kept whole, abbreviations included", () => {
  assert.equal(summaryOf("Searches shots (e.g. a hug). Index first.\nactions:\n- run() — x"), "Searches shots (e.g. a hug). Index first.");
});

test("a compact domain tool keeps its summary, action names and parameter types", () => {
  const padded = { ...things, description: `${things.description} ${"usage ".repeat(200)}` };
  const c = compactTool(padded);
  assert.equal(c.description, 'Things in the library. Rules of use are kept. Usage of each action: netsu_help {tool:"netsu_things", actions:[…]}.');
  assert.deepEqual(c.inputSchema.properties.action.enum, ["list", "move", "shots", "cut"]);
  assert.deepEqual(c.inputSchema.properties.query, { type: "string" });
  assert.deepEqual(c.annotations, things.annotations);
});

test("a tool netsu_help cannot detail, or that would barely shrink, is listed whole", () => {
  assert.equal(compactTool(prose), prose);
  const small = { ...things, inputSchema: { type: "object", properties: {} }, description: "S.\nactions:\n- a() — b" };
  assert.equal(compactTool(small), small);
});

test("usage parameters come from the signature's own level", () => {
  assert.deepEqual(usageParams("list(query?, folder|folderId?, limit?) — items (all)"), ["query", "folder", "folderId", "limit"]);
  assert.deepEqual(usageParams("move(ids[]|id, folder|folderId) — x"), ["ids", "id", "folder", "folderId"]);
  assert.deepEqual(usageParams("shots(scenes?[{file_path, scene_index}], limit?) — x"), ["scenes", "limit"]);
  assert.deepEqual(usageParams("view(path, frames? (2-4, leave out for smart), charId|null) — x"), ["path", "frames", "charId"]);
  assert.deepEqual(usageParams("sheet(path, inFrame+outFrame | start+end (s), cols?) — x"), ["path", "inFrame", "outFrame", "start", "end", "cols"]);
  assert.deepEqual(usageParams("folders() — tree"), []);
});

test("netsu_help gives several actions at once, with only their parameters", () => {
  const r = help([things], { tool: "netsu_things", actions: ["move", "cut"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.usage, ["move(ids[]|id, folder|folderId) — move items", "cut(id) — long action"]);
  assert.deepEqual(Object.keys(r.params).sort(), ["folder", "folderId", "id", "ids", "waitSeconds"]);
  assert.equal(r.params.ids.description, "item ids");
  assert.deepEqual(help([things], { tool: "netsu_things", actions: "move" }).usage.length, 1, "a lone name is accepted");
});

test("netsu_help returns the whole definition without actions, or when they are described in prose", () => {
  assert.match(help([things], { tool: "netsu_things" }).description, /move\(ids/);
  assert.match(help([prose], { tool: "resolve_timeline", actions: ["list"] }).description, /REMOVING THE AUDIO/);
});

test("netsu_help refuses unknown actions and tools it was not given", () => {
  assert.match(help([things], { tool: "netsu_things", actions: ["move", "nope"] }).error, /"nope".*list, move, shots, cut/);
  assert.match(help([things], { tool: "pilot_only" }).error, /expected one of netsu_things$/);
});

test("every action of every real domain tool can be looked up with declared parameters", () => {
  const { createAppTools } = require("../core/agent/tools/app");
  const real = createAppTools({ invoke: async () => null, jobs: {}, subagents: {}, channels: () => [], channelSource: () => "" });
  let checked = 0;
  for (const tool of real) {
    if (compactTool(tool) !== tool) assert.ok(JSON.stringify(compactTool(tool)).length < JSON.stringify(tool).length * 0.71, tool.name);
    for (const action of actionNames(tool)) {
      const found = actionHelp(tool, action);
      assert.ok(found, `${tool.name}.${action} has no usage line`);
      for (const p of usageParams(found.usage)) assert.ok(tool.inputSchema.properties[p], `${tool.name}.${action}: "${p}" is not a parameter`);
      assert.match(signature(tool, found.usage), new RegExp(`^\\w+\\.${action}\\((\\{.*\\})?\\)`));
      checked += 1;
    }
  }
  assert.ok(checked > 150, `${checked} actions checked`);
});
