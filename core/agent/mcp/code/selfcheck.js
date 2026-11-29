// @ts-check
// Runs one script through the sandbox and exits 0 when it answers. The build script runs it on the
// staged tree, with the bundled Node: a dependency missing from the installer fails there.

const { runScript } = require('./sandbox');

runScript('return (await nr.ping.pong({ n: 20 })).n + 1;', { call: async (_tool, _action, args) => ({ n: args.n * 2 }) })
  .then((r) => {
    if (r.ok && r.json === '41') return;
    console.error(r.error || `unexpected result: ${r.json}`);
    process.exitCode = 1;
  });
