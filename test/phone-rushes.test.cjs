const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const mediaIdent = require('../core/mediaIdent');
const { createPhoneRushImporter, phoneRushesDir, safeRushName } = require('../core/phoneRushes');

const BYTES = Buffer.from('rush filmed on the phone\n'.repeat(80), 'utf8');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-phone-rush-'));
  const dataDir = path.join(dir, 'data');
  const dbPath = path.join(dir, 'ident.db');
  const source = path.join(dir, 'blob');
  fs.writeFileSync(source, BYTES);
  const folders = [];
  const added = [];
  const libraryStore = {
    listFolders: () => folders,
    saveFolder: ({ name }) => { folders.push({ id: `f${folders.length + 1}`, name, parentId: null }); return { ok: true, id: folders[folders.length - 1].id }; },
    addPaths: async (paths, folderId) => { added.push(...paths.map((p) => ({ path: p, folderId }))); return { ok: true, added: paths.length }; },
  };
  const readDb = () => (fs.existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : null);
  const identity = {
    signature: mediaIdent.signature,
    remember: (file) => mediaIdent.remember(file, { dbPath }),
    liveBySignature: (sig, size) => { const db = readDb(); try { return db ? mediaIdent.liveBySignature(sig, size, db) : null; } finally { db?.close(); } },
  };
  const logs = [];
  const importer = createPhoneRushImporter({ dataDir, libraryStore, mediaIdent: identity, log: (m) => logs.push(m) });
  return { dir, dataDir, source, folders, added, importer, logs, identity };
}

test('a received rush is copied out of the blob store, filed in the phone folder and recorded', async () => {
  const f = fixture();
  try {
    const sig = mediaIdent.signature(f.source).sig;
    const result = await f.importer.importRush({ sourcePath: f.source, name: 'Episode 3.mp4', sig, folderName: 'Téléphone' });
    assert.equal(result.ok, true);
    assert.equal(result.duplicate, false);
    assert.equal(path.dirname(result.path), phoneRushesDir(f.dataDir));
    assert.deepEqual(fs.readFileSync(result.path), BYTES);
    assert.deepEqual(f.folders.map((x) => x.name), ['Téléphone']);
    assert.deepEqual(f.added, [{ path: result.path, folderId: 'f1' }]);
    assert.equal(f.identity.liveBySignature(sig, BYTES.length), result.path);
    assert.equal(fs.existsSync(f.source), true, 'the blob store file is left alone');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('the same bytes arriving twice are filed once, and the folder is reused', async () => {
  const f = fixture();
  try {
    const first = await f.importer.importRush({ sourcePath: f.source, name: 'a.mp4', folderName: 'Téléphone' });
    const second = await f.importer.importRush({ sourcePath: f.source, name: 'b.mp4', folderName: 'Téléphone' });
    assert.equal(second.duplicate, true);
    assert.equal(second.path, first.path);
    assert.equal(f.added.length, 1);
    assert.equal(f.folders.length, 1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('a signature the phone got wrong is reported, the rush is still filed under its real one', async () => {
  const f = fixture();
  try {
    const result = await f.importer.importRush({ sourcePath: f.source, name: 'a.mp4', sig: 's1:1:aa', folderName: 'Téléphone' });
    assert.equal(result.ok, true);
    assert.equal(result.signatureMatches, false);
    assert.equal(f.logs.length, 1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('a name that is not a media file, or leaves the folder, is refused or flattened', async () => {
  const f = fixture();
  try {
    assert.equal((await f.importer.importRush({ sourcePath: f.source, name: 'notes.txt', folderName: 'T' })).ok, false);
    assert.equal(safeRushName(['..', '..', 'evil.mp4'].join(path.win32.sep)), 'evil.mp4');
    assert.equal(safeRushName('..'), '');
    const sneaky = await f.importer.importRush({ sourcePath: f.source, name: '../x.mp4', folderName: 'T' });
    assert.equal(path.dirname(sneaky.path), phoneRushesDir(f.dataDir));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('two different rushes with the same name do not overwrite each other', async () => {
  const f = fixture();
  try {
    const other = path.join(f.dir, 'blob2');
    fs.writeFileSync(other, Buffer.concat([BYTES, Buffer.from('more')]));
    const a = await f.importer.importRush({ sourcePath: f.source, name: 'same.mp4', folderName: 'T' });
    const b = await f.importer.importRush({ sourcePath: other, name: 'same.mp4', folderName: 'T' });
    assert.notEqual(a.path, b.path);
    assert.equal(path.basename(b.path), 'same (2).mp4');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
