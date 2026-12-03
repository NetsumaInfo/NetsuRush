// @ts-check
// Images and files a result points at stay here and the script only holds an id. Were it given the
// paths, or allowed to return its own, it could have any file of the machine read and sent.

const { MAX_IMAGES } = require('../format');
const { MAX_MEDIA, MAX_MEDIA_CHARS } = require('./limits');

/// What the pictures held in memory weigh. A path weighs nothing: its file is read when it is shown.
/** @param {any[]} images */
const weigh = (images) => images.reduce((sum, image) => sum + (image && image.data ? String(image.data).length : 0), 0);

function createMedia() {
  /** @type {Map<string, { images:any[], files:any[], weight:number }>} */
  const kept = new Map();
  let seq = 0;
  let total = 0;

  return {
    /// The result with an id in place of its media.
    /** @param {any} result */
    hold(result) {
      if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
      const { __images, __files, ...rest } = result;
      const images = Array.isArray(__images) ? __images : [];
      const files = Array.isArray(__files) ? __files : [];
      if (!images.length && !files.length) return rest;
      const id = `m${(seq += 1)}`;
      const weight = weigh(images);
      kept.set(id, { images, files, weight });
      total += weight;
      // The oldest go first, and the one just made stays.
      for (const [old, held] of kept) {
        if (old === id || (kept.size <= MAX_MEDIA && total <= MAX_MEDIA_CHARS)) break;
        kept.delete(old);
        total -= held.weight;
      }
      return { ...rest, _media: id };
    },

    /// What to attach for these ids, with notes about what is not.
    /** @param {string[]} ids */
    take(ids) {
      /** @type {{ images:any[], files:any[], notes:string[] }} */
      const out = { images: [], files: [], notes: [] };
      /** @type {string[]} */
      const gone = [];
      let left = 0;
      for (const id of ids) {
        const held = kept.get(id);
        if (!held) gone.push(id);
        // A result's images go together: cutting a grid's pages apart would pass for all of them.
        else if (out.images.length && out.images.length + held.images.length > MAX_IMAGES) left += 1;
        else { out.images.push(...held.images); out.files.push(...held.files); }
      }
      if (gone.length) out.notes.push(`no longer available: ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? ` and ${gone.length - 5} more` : ''}. Make those calls again to show them`);
      if (left) out.notes.push(`${left} shown result(s) not attached, over ${MAX_IMAGES} images: show them from the next script (keep results in store)`);
      return out;
    },

    clear() {
      kept.clear();
      total = 0;
    },
  };
}

module.exports = { createMedia, weigh };
