// Code mode as NetsuRush runs it: its copy of NetsuGate, and the way of a call through the gate. The
// whole suite of code mode is in NetsuGate.

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const { runScript } = require("../core/agent/mcp/code/sandbox.js");
const { buildDomainTool } = require("../core/agent/tools/app/domain.js");

const tools = [buildDomainTool({
  name: "netsu_library",
  summary: "The library.",
  actions: { list: { risk: "read", usage: "list(query?, limit?) — items", channel: "x" } },
  params: { query: { type: "string" }, limit: { type: "number" } },
}, { invoke: async () => null, jobs: {} })];

test("a script reaches nothing of Node, and an endless one is stopped", async () => {
  const host = { call: async () => null };
  const found = await runScript('return [typeof process, typeof require, typeof fetch, (0, eval)("typeof process")];', host);
  assert.deepEqual(JSON.parse(found.json), Array(4).fill("undefined"));
  assert.match((await runScript("while (true) {}", host, { sliceMs: 150 })).error, /without a tool call/);
});

test("end to end over stdio; a restricted surface never gets code mode", async (t) => {
  const seen = [];
  const lists = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { channel, args } = JSON.parse(body);
      seen.push(channel);
      if (channel === "agent:toolCall") assert.equal(args[2], "external", "every call goes through the external gate");
      if (channel === "agent:toolList") lists.push(args);
      const result = channel === "agent:toolList" ? tools : { ok: true, items: [1, 2], got: args[1] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const children = [];
  t.after(() => { children.forEach((c) => c.kill()); server.close(); });

  const ask = (surface, requests) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "..", "core", "agent", "mcp", "stdio.js")], {
      env: { ...process.env, NR_CORE_URL: `http://127.0.0.1:${server.address().port}`, NR_HOME: os.tmpdir(), NR_SURFACE: surface, NR_MCP_MODE: "code" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    children.push(child);
    const replies = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) replies.push(JSON.parse(buf.slice(0, nl)));
      if (replies.length === requests.length) resolve(replies.sort((a, b) => a.id - b.id));
    });
    requests.forEach(([method, params], id) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  });

  const [init, list, call] = await ask("external", [
    ["initialize", {}],
    ["tools/list", {}],
    ["tools/call", { name: "netsu_code", arguments: { code: "return (await nr.library.list({ limit: 2 })).items.length;" } }],
  ]);
  assert.equal(init.result.serverInfo.name, "netsurush-code");
  assert.deepEqual(list.result.tools.map((x) => x.name), ["netsu_code", "netsu_api"]);
  assert.deepEqual(JSON.parse(call.result.content[0].text), { ok: true, result: 2 });

  assert.ok(lists.every((args) => args[0] === "external" && args[1] === "full"), "scripts are checked against full definitions");

  const [restricted] = await ask("subagent", [["tools/list", {}]]);
  assert.equal(restricted.result.tools[0].name, "netsu_library");
});
