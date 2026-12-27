// @ts-check
// The skills of one app on one machine, in a folder: <dir>/<name>/SKILL.md, scripts/run.js and
// scripts/example.json, the layout of the NetsuSkills rules. A host chooses the folder; a script never
// sees it. A name is checked before it becomes a path: only lowercase letters, digits and hyphens.

const fs = require('fs');
const path = require('path');

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/// What is read of a file that someone may have edited by hand.
const MAX_FILE_BYTES = 1e6;

/** @param {string} name */
const safe = (name) => {
  if (typeof name !== 'string' || name.length > 64 || !NAME.test(name)) throw new Error(`"${String(name).slice(0, 80)}" is not a skill name`);
  return name;
};

/** @param {string} file */
async function readSmall(file) {
  try {
    const { size } = await fs.promises.stat(file);
    if (size > MAX_FILE_BYTES) return null;
    return await fs.promises.readFile(file, 'utf8');
  } catch { return null; }
}

/// The two fields of the front matter this store writes. A hand-written one may quote or not.
/** @param {string} text */
function frontMatter(text) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of head ? head[1].split(/\r?\n/) : []) {
    const m = /^(name|description):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith('"')) try { value = JSON.parse(value); } catch { /* left as written */ }
    out[m[1]] = value;
  }
  return out;
}

/** @param {string} name @param {string} description @param {string} body */
const skillText = (name, description, body) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;

/** @param {string} dir */
function createSkillFiles(dir) {
  const folder = (/** @type {string} */ name) => path.join(dir, safe(name));

  return {
    /** Name and description of each skill, by name. */
    async list() {
      let names = [];
      try { names = await fs.promises.readdir(dir); } catch { return []; }
      const found = [];
      for (const name of names.filter((n) => NAME.test(n)).sort()) {
        const text = await readSmall(path.join(dir, name, 'SKILL.md'));
        if (text === null) continue;
        found.push({ name, description: frontMatter(text).description || '' });
      }
      return found;
    },

    /** @param {string} name */
    async read(name) {
      const text = await readSmall(path.join(folder(name), 'SKILL.md'));
      if (text === null) return null;
      const code = await readSmall(path.join(folder(name), 'scripts', 'run.js'));
      const example = await readSmall(path.join(folder(name), 'scripts', 'example.json'));
      return { name, description: frontMatter(text).description || '', text, code, example };
    },

    /** @param {{ name:string, description:string, body:string, code:string, example:string }} skill */
    async save({ name, description, body, code, example }) {
      const to = folder(name);
      await fs.promises.mkdir(path.join(to, 'scripts'), { recursive: true });
      await fs.promises.writeFile(path.join(to, 'scripts', 'run.js'), code);
      await fs.promises.writeFile(path.join(to, 'scripts', 'example.json'), example);
      // Last: a skill is listed once its SKILL.md is there, with its script already in place.
      await fs.promises.writeFile(path.join(to, 'SKILL.md'), skillText(name, description, body));
    },

    /** @param {string} name */
    async remove(name) {
      const to = folder(name);
      if (!fs.existsSync(path.join(to, 'SKILL.md'))) return false;
      await fs.promises.rm(to, { recursive: true, force: true });
      return true;
    },
  };
}

module.exports = { createSkillFiles, skillText, frontMatter };
