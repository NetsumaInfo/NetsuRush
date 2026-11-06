// @ts-check
// Rushes received whole from the phone ("originals" mode): the file leaves the collaboration blob
// store for a stable place of its own, enters the rush Library, and has its content identity
// recorded so the shots the phone sorted on it (named by `sourceSig`) resolve right away.
//
// The blob store belongs to the collaboration engine, which collects a project's media after it is
// deleted. A rush the user can derush has to outlive that, hence a copy and not a link.

const path = require('path');
const fs = require('fs');
const { isMediaPath, sanitizeName } = require('./utils');

const RUSHES_DIR = 'rushes';
const PHONE_RUSHES_DIR = 'phone';
const MAX_NAME_ATTEMPTS = 1000;

/** Where received rushes live: `<data>/rushes/phone`, beside nothing the user manages by hand. */
function phoneRushesDir(dataDir) {
  return path.join(dataDir, RUSHES_DIR, PHONE_RUSHES_DIR);
}

/** A file name safe on Windows, without any folder part the phone could have sent. */
function safeRushName(name) {
  const base = sanitizeName(path.basename(String(name || '').replaceAll(path.win32.sep, path.posix.sep))).trim();
  return base && base !== '.' && base !== '..' ? base : '';
}

/** `name.ext` → `name (2).ext` … the first spelling that is not taken in `dir`. */
function freeName(dir, name) {
  const { name: stem, ext } = path.parse(name);
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const candidate = attempt === 1 ? name : `${stem} (${attempt})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
  throw new Error(`no free name for ${name} in ${dir}`);
}

/**
 * @param {{
 *   dataDir: string,
 *   libraryStore: { listFolders(): Array<{id:string,name:string,parentId:string|null}>,
 *                   saveFolder(f:{name:string}): {ok:boolean,id?:string,error?:string},
 *                   addPaths(paths:string[], folderId:string|null): Promise<{ok:boolean,added?:number,error?:string}> },
 *   mediaIdent: { signature(p:string): any, liveBySignature(sig:string,size:number): string|null, remember(p:string,o?:any): any },
 *   log?: (message: string) => void,
 * }} deps
 */
function createPhoneRushImporter({ dataDir, libraryStore, mediaIdent, log = () => {} }) {
  function libraryFolderId(folderName) {
    const existing = libraryStore.listFolders().find((f) => f.name === folderName && !f.parentId);
    if (existing) return existing.id;
    const saved = libraryStore.saveFolder({ name: folderName });
    if (!saved.ok || !saved.id) throw new Error(saved.error || 'could not create the phone library folder');
    return saved.id;
  }

  /**
   * @param {{ sourcePath: string, name: string, sig?: string, folderName: string }} request
   * @returns {Promise<{ ok: boolean, path?: string, duplicate?: boolean, signatureMatches?: boolean, error?: string }>}
   */
  async function importRush({ sourcePath, name, sig, folderName }) {
    try {
      const fileName = safeRushName(name);
      if (!fileName || !isMediaPath(fileName)) return { ok: false, error: `not a media file name: ${name}` };
      const identity = mediaIdent.signature(sourcePath);
      if (!identity) return { ok: false, error: `cannot read ${sourcePath}` };
      const signatureMatches = !sig || sig === identity.sig;
      if (!signatureMatches) log(`phone rush ${fileName}: the phone announced ${sig}, the bytes hold ${identity.sig}`);

      // The PC already holds these exact bytes (the rush was filmed elsewhere and copied, or this one
      // arrived before): a second copy would only double the disk use and split the analysis cache.
      const held = mediaIdent.liveBySignature(identity.sig, identity.size);
      if (held) return { ok: true, path: held, duplicate: true, signatureMatches };

      const dir = phoneRushesDir(dataDir);
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, freeName(dir, fileName));
      const partial = `${target}.part`;
      await fs.promises.copyFile(sourcePath, partial);
      await fs.promises.rename(partial, target);

      const added = await libraryStore.addPaths([target], libraryFolderId(folderName));
      if (!added.ok) return { ok: false, error: added.error || 'the library refused the rush' };
      // The rush is usable from here; a failed record only means the phone's shots wait for the next analysis pass.
      try {
        mediaIdent.remember(target);
      } catch (error) {
        log(`phone rush ${fileName}: identity not recorded: ${error}`);
      }
      return { ok: true, path: target, duplicate: false, signatureMatches };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  return { importRush };
}

module.exports = { createPhoneRushImporter, phoneRushesDir, safeRushName };
