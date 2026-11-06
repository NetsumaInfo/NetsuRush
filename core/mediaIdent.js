// @ts-check
// Node side of the media identity table — read-side twin of `python/nrident.py`.
//
// The caches that matter (shot cuts, embeddings, faces, transcripts) are keyed by `file_path`, so a
// rush copied to another drive or simply renamed looks brand new and costs its analysis again.
// Python owns that table: it writes the witnesses and performs the transfers. Node only needs to
// ANSWER FAST on the read path — "is this file the one that was already cut, under another name or
// another timestamp?" — without spawning python for a question SQLite can settle.
//
//   signature = sha256("nrident1|<size>|" + first 8 MiB + last 8 MiB)   (whole file if <= 16 MiB)
//
// That framing is a CONTRACT with python/nrident.py#signature: change it here and the two stop
// recognising the same file (both sides are pinned by a shared fixture in the tests).
//
// Reading is all this module does on the hot path: the identity table is refreshed by python on the
// next real detection or indexing pass. A miss only costs a hash, never correctness. The one writer
// here is `remember`, for a file the app itself has just created (a rush received from the phone):
// waiting for the next analysis would leave the phone's shots unresolved until then.

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const CHUNK = 8 * 1024 * 1024;
const TWIN_LIMIT = 4; // candidates worth re-querying; a file has one or two copies, not twenty

/** Comparison form of a path: absolute, forward slashes, case-folded on Windows. */
function pathKey(p) {
  const q = path.resolve(String(p || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? q.toLowerCase() : q;
}

/** @returns {{size:number, mtime:number}|null} */
function fileStat(p) {
  try {
    const st = fs.statSync(p);
    return { size: st.size, mtime: st.mtimeMs / 1000 };
  } catch (_) { return null; }
}

/** Content signature of a file, or null when it cannot be read. */
function signature(filePath) {
  const st = fileStat(filePath);
  if (!st || !st.size) return null;
  const h = crypto.createHash('sha256');
  h.update(Buffer.from(`nrident1|${st.size}|`, 'ascii'));
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    if (st.size <= 2 * CHUNK) { // small file: hashed whole, no blind middle
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let pos = 0;
      while (pos < st.size) {
        const read = fs.readSync(fd, buf, 0, buf.length, pos);
        if (read <= 0) break;
        h.update(buf.subarray(0, read));
        pos += read;
      }
    } else {
      const head = Buffer.allocUnsafe(CHUNK);
      h.update(head.subarray(0, fs.readSync(fd, head, 0, CHUNK, 0)));
      const tail = Buffer.allocUnsafe(CHUNK);
      h.update(tail.subarray(0, fs.readSync(fd, tail, 0, CHUNK, st.size - CHUNK)));
    }
  } catch (_) {
    return null;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
  return { sig: `s1:${st.size}:${h.digest('hex').slice(0, 24)}`, size: st.size, mtime: st.mtime };
}

// Same path as python/detect.py#db_path — hard-coded there, so it does not follow the relocatable
// cache folder either.
function defaultDbPath() {
  return path.join(os.homedir(), '.netsurush', 'netsurush.db');
}

// Same DDL as python/nrident.py#DDL: whoever runs first creates the table, the other finds it.
const DDL = [
  'CREATE TABLE IF NOT EXISTS media_ident_v1(file_path TEXT PRIMARY KEY, path_key TEXT, sig TEXT, size INTEGER, mtime REAL, seen_at REAL)',
  'CREATE INDEX IF NOT EXISTS media_ident_v1_sig ON media_ident_v1(sig)',
  'CREATE INDEX IF NOT EXISTS media_ident_v1_key ON media_ident_v1(path_key)',
  'CREATE INDEX IF NOT EXISTS media_ident_v1_size ON media_ident_v1(size)',
];
const WRITE_BUSY_TIMEOUT_MS = 5000; // python may hold the write lock during an indexing pass

// Shared read-only handle on the cache database.
/** @type {any} */
let handle = null;   // DatabaseSync | null (not opened yet) | false (unavailable)
function sharedDb() {
  if (handle === false) return null;
  if (handle) return handle;
  try {
    const p = defaultDbPath();
    if (!fs.existsSync(p)) return null;  // nothing analysed yet: retry later, never create it here
    const { DatabaseSync } = require('node:sqlite');
    handle = new DatabaseSync(p, { readOnly: true });
    return handle;
  } catch (_) {
    handle = false;
    return null;
  }
}

// Statements are prepared PER CALL (never memoised): a kept StatementSync can be finalised by the
// GC → « statement has been finalized » on the next read (same trap as core/reference.js).
/** @param {any} db @param {string} sql @param {any[]} params */
function query(db, sql, params) {
  try { return /** @type {any[]} */ (db.prepare(sql).all(...params)); } catch (_) { return []; }
}

/** Identity row recorded by python for this exact path, or null. */
function identRow(db, filePath) {
  if (!db) return null;
  const rows = query(db, 'SELECT sig, size, mtime FROM media_ident_v1 WHERE file_path=?', [filePath]);
  return rows.length ? rows[0] : null;
}

/**
 * Paths that hold the same bytes as `filePath`, cheapest source first.
 *
 * The size index is what keeps this free: a rush nobody has ever analysed shares its size with
 * nothing, so the walk stops before hashing. Only a plausible twin is worth 16 MiB of reading.
 * @returns {string[]}
 */
function twinPaths(db, filePath) {
  if (!db) return [];
  const key = pathKey(filePath);
  const out = [];
  // Deduplicated on the EXACT string, not on the key: a path differing only by casing or separators
  // is precisely the twin we are after — the cache is filed under THAT spelling, so dropping it as
  // "the same path" would throw away the only way to reach those rows.
  const seen = new Set([String(filePath)]);
  const push = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const row of query(db, 'SELECT file_path FROM media_ident_v1 WHERE path_key=?', [key])) push(row.file_path);
  if (out.length) return out.slice(0, TWIN_LIMIT);
  const st = fileStat(filePath);
  if (!st || !st.size) return out;
  const sized = query(db, 'SELECT file_path, sig FROM media_ident_v1 WHERE size=? AND sig IS NOT NULL LIMIT ?',
    [st.size, TWIN_LIMIT * 4]);
  if (!sized.length) return out; // nothing of this size is known → no twin, and nothing hashed
  const mine = signature(filePath);
  if (!mine) return out;
  for (const row of sized) if (row.sig === mine.sig) push(row.file_path);
  return out.slice(0, TWIN_LIMIT);
}

/**
 * True when a cache written at `cachedMtime` still describes the current bytes of `filePath`.
 * Rescues the copy / restore / sync case, where only the timestamp moved.
 */
function sameBytesAsCached(db, filePath, cachedMtime, tolerance = 1.0) {
  if (!db || cachedMtime == null) return false;
  const known = identRow(db, filePath);
  if (!known || !known.sig) return false;
  if (Math.abs(Number(known.mtime) - Number(cachedMtime)) > tolerance) return false;
  const st = fileStat(filePath);
  if (!st || !st.size || st.size !== Number(known.size)) return false; // size alone settles it
  const mine = signature(filePath);
  return !!mine && mine.sig === known.sig;
}

/**
 * Signature recorded for a path, even one that is now OFFLINE — that is the whole point: the file
 * is gone, only the witness written when it was analysed can say what it held.
 * @returns {{sig:string, size:number}|null}
 */
function recordedIdent(filePath, db = sharedDb()) {
  const row = identRow(db, filePath);
  return row && row.sig ? { sig: String(row.sig), size: Number(row.size) || 0 } : null;
}

/**
 * A file that EXISTS on disk holding the same bytes as `filePath`, or null.
 *
 * Relocation without asking anything: the rush moved to another drive was analysed there too (or
 * simply seen), so the table already knows where the same bytes live now.
 */
function liveTwin(filePath, db = sharedDb()) {
  const known = recordedIdent(filePath, db);
  if (!known) return null;
  for (const row of query(db, 'SELECT file_path FROM media_ident_v1 WHERE sig=? LIMIT 32', [known.sig])) {
    const candidate = String(row.file_path || '');
    if (!candidate || candidate === filePath) continue;
    const st = fileStat(candidate);
    if (st && st.size === known.size) return candidate;
  }
  return null;
}

/**
 * First file of `candidates` whose content matches what `filePath` used to hold, or null.
 *
 * `candidates` are paths freshly scanned from a folder, so only same-sized ones are ever hashed —
 * a relink folder holding thousands of files costs a handful of reads, not a full sweep.
 */
function matchByContent(filePath, candidates, db = sharedDb(), cap = 8) {
  const known = recordedIdent(filePath, db);
  if (!known || !candidates || !candidates.length) return null;
  let hashed = 0;
  for (const candidate of candidates) {
    if (hashed >= cap) break;
    const st = fileStat(candidate);
    if (!st || st.size !== known.size) continue;
    hashed++;
    const sig = signature(candidate);
    if (sig && sig.sig === known.sig) return candidate;
  }
  return null;
}

/**
 * A file that EXISTS on disk and was recorded with this signature, or null.
 *
 * Another device (the phone) names a rush only by its signature: it never knows our paths. Size is
 * checked against the live file so a rush rewritten in place since it was recorded is not taken.
 */
function liveBySignature(sig, size, db = sharedDb()) {
  if (!sig || !size) return null;
  for (const row of query(db, 'SELECT file_path FROM media_ident_v1 WHERE sig=? AND size=? LIMIT 32', [sig, size])) {
    const candidate = String(row.file_path || '');
    const st = candidate ? fileStat(candidate) : null;
    if (st && st.size === size) return candidate;
  }
  return null;
}

/**
 * Record what `filePath` holds, exactly as python/nrident.py#remember does (same table, same columns),
 * so a later `liveBySignature` finds the file without waiting for an analysis pass.
 * Throws when the file cannot be read or the table cannot be written: the caller decides what that costs.
 * @param {string} filePath
 * @param {{ ident?: {sig:string,size:number,mtime:number}|null, dbPath?: string }} [options]
 * @returns {{sig:string,size:number,mtime:number}}
 */
function remember(filePath, options = {}) {
  const ident = options.ident || signature(filePath);
  if (!ident) throw new Error(`cannot read ${filePath} to record its identity`);
  const dbPath = options.dbPath || defaultDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout=${WRITE_BUSY_TIMEOUT_MS}`);
    for (const statement of DDL) db.exec(statement);
    db.prepare('INSERT OR REPLACE INTO media_ident_v1 (file_path, path_key, sig, size, mtime, seen_at) VALUES (?,?,?,?,?,?)')
      .run(filePath, pathKey(filePath), ident.sig, ident.size, ident.mtime, Date.now() / 1000);
  } finally {
    db.close();
  }
  if (handle === false) handle = null; // the table now exists: let the read side try again
  return ident;
}

module.exports = {
  pathKey, fileStat, signature, identRow, twinPaths, sameBytesAsCached,
  sharedDb, recordedIdent, liveTwin, liveBySignature, matchByContent, remember, CHUNK,
};
