// @ts-check
// What the model gets of a script's result: as it is, outlined, or refused. A large result takes time
// to go through, so this runs in the script's own thread (interpreter.js), which can be stopped.

const { outline } = require('./outline');
const { MAX_RESULT_CHARS, OUTLINE_OVER_CHARS, MAX_STORE_CHARS, MAX_DEPTH } = require('./limits');

/**
 * @typedef {Object} Shaped
 * @property {number} size  of the whole result
 * @property {string} [json]  what to send: the result, or its outline
 * @property {boolean} [outlined]
 * @property {string} [refused]  why nothing is sent
 * @property {string} [store]  the store with the result as `last`, when it is not sent whole and fits
 */

/// What an oversized result looks like, so the next script can pick from it without a blind look.
/** @param {any} value */
function shapeOf(value) {
  const list = (/** @type {string[]} */ names) => names.slice(0, 20).map((name) => name.slice(0, 80)).join(', ');
  if (Array.isArray(value)) return `array of ${value.length}${value[0] && typeof value[0] === 'object' ? `, items {${list(Object.keys(value[0]))}}` : ''}`;
  if (value && typeof value === 'object') {
    return `{${list(Object.keys(value).slice(0, 20).map((key) => (Array.isArray(value[key]) ? `${key.slice(0, 50)}: array of ${value[key].length}` : key)))}}`;
  }
  return typeof value;
}

/// Some thousands of levels would overflow the stack of whoever reads or writes it next.
/** @param {string} json */
function isTooDeep(json) {
  let depth = 0;
  let inText = false;
  for (let i = 0; i < json.length; i += 1) {
    const c = json[i];
    if (inText) {
      if (c === '\\') i += 1;
      else if (c === '"') inText = false;
    } else if (c === '"') inText = true;
    else if (c === '[' || c === '{') {
      depth += 1;
      if (depth > MAX_DEPTH) return true;
    } else if (c === ']' || c === '}') depth -= 1;
  }
  return false;
}

/**
 * @param {string} json  the result
 * @param {string} store  JSON of the store
 * @param {boolean} whole  asked for, after an outline
 * @returns {Shaped}
 */
function shapeResult(json, store, whole) {
  const size = json.length;
  if (isTooDeep(json)) return { size, refused: `it is nested more than ${MAX_DEPTH} levels deep` };
  const fits = size <= MAX_RESULT_CHARS;
  if (size <= OUTLINE_OVER_CHARS || (whole && fits)) return { size, json };
  const tooLarge = `it is too large to return (${size} characters, limit ${MAX_RESULT_CHARS})`;
  // There is no room to keep it, and an outline is only given with the whole result kept.
  if (size > MAX_STORE_CHARS) return { size, refused: tooLarge };
  const value = JSON.parse(json);
  const last = () => {
    const kept = JSON.stringify({ ...JSON.parse(store), last: value });
    return kept.length <= MAX_STORE_CHARS ? { store: kept } : {};
  };
  if (!whole) {
    const outlined = JSON.stringify(outline(value));
    if (outlined.length <= MAX_RESULT_CHARS && outlined.length * 2 < size) {
      const kept = last();
      if (kept.store) return { size, json: outlined, outlined: true, ...kept };
    }
  }
  return fits ? { size, json } : { size, refused: `${tooLarge}: ${shapeOf(value)}`, ...last() };
}

module.exports = { shapeResult };
