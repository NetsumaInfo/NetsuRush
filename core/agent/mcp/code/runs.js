// @ts-check
// The answers of scripts that an agent may still ask for, and how many are kept.

const { KEEP_RUNS, MAX_RUNS_CHARS } = require('./limits');

/// Forgets the oldest answers: never a script that is running, nor the one that has just ended.
/** @param {Map<string, any>} runs @param {any} latest */
function forgetRuns(runs, latest) {
  const ended = [...runs.values()].filter((run) => run.reply);
  let weight = ended.reduce((sum, run) => sum + run.weight, 0);
  let count = runs.size;
  for (const run of ended) {
    if (count <= KEEP_RUNS && weight <= MAX_RUNS_CHARS) break;
    if (run === latest) continue;
    runs.delete(run.id);
    count -= 1;
    weight -= run.weight;
  }
}

module.exports = { forgetRuns };
