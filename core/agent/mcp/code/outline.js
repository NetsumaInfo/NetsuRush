// @ts-check
// Long lists as an outline. Agents print a whole list just to see what it looks like, and then read
// it again at every request. An outline counts every item and leaves out none: "Show S#E#.mkv" × 240
// and "notes.txt" × 1 say more than 241 names, in a few words.

/// A shorter list is sent as it is.
const MIN_ITEMS = 40;
const MAX_VALUES = 8;
const MAX_PATTERNS = 12;
const MAX_TEXT = 80;
const MAX_SAMPLE = 400;

/** @param {string} text */
const short = (text) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

/** @param {any[]} values @returns {[any, number][]} the values and how often each is there, most often first */
function count(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}
/** @param {[any, number][]} counts */
const list = (counts) => Object.fromEntries(counts.map(([value, times]) => [String(value), times]));

/** @param {string[]} texts */
function ofTexts(texts) {
  const values = count(texts);
  if (values.length <= MAX_VALUES && values.every(([text]) => text.length <= MAX_TEXT)) return list(values);
  const patterns = count(texts.map((text) => short(text.replace(/\d+/g, '#'))));
  // Nothing in common, like ids: there is no rule to find, nor an exception to it.
  if (patterns.length > texts.length / 2) return { different: values.length, 'such as': values.slice(0, 2).map(([text]) => short(text)) };
  if (patterns.length <= MAX_PATTERNS) return { 'patterns (# is a number)': list(patterns) };
  // The rare ones are where a mistake would hide.
  return {
    different: values.length,
    patterns: patterns.length,
    'most common (# is a number)': list(patterns.slice(0, MAX_VALUES)),
    'some of the rarest': list(patterns.slice(Math.max(MAX_VALUES, patterns.length - 4))),
  };
}

/**
 * Each kind of value in one field, so that the one number among 300 names is not lost.
 * @param {any[]} values @param {number} missing how many items do not have the field
 */
function ofValues(values, missing) {
  /** @type {Record<string, any>} */
  const out = {};
  const kind = (/** @type {any} */ v) => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v);
  for (const [type, times] of count(values.map(kind))) {
    const some = values.filter((v) => kind(v) === type);
    if (type === 'string') out.text = ofTexts(some);
    else if (type === 'number') {
      const numbers = count(some);
      const low = some.reduce((a, b) => Math.min(a, b));
      const high = some.reduce((a, b) => Math.max(a, b));
      out.number = numbers.length <= MAX_VALUES ? list(numbers) : `${times} numbers, ${low} to ${high}`;
    } else if (type === 'boolean') out.boolean = list(count(some));
    else if (type === 'list') out.list = `${times} lists, ${sizesOf(some)}`;
    else if (type === 'object') out.object = `${times} objects, with {${[...new Set(some.flatMap((o) => Object.keys(o)))].slice(0, 20).join(', ')}}`;
    else out[type] = times;
  }
  if (missing) out.missing = missing;
  // One kind only: no need to name it, unless it is the absence of a value.
  const kinds = Object.keys(out);
  return kinds.length === 1 && typeof out[kinds[0]] !== 'number' ? out[kinds[0]] : out;
}

/** @param {any[][]} lists */
function sizesOf(lists) {
  const sizes = lists.map((l) => l.length);
  const low = sizes.reduce((a, b) => Math.min(a, b));
  const high = sizes.reduce((a, b) => Math.max(a, b));
  return low === high ? `${low} items each` : `${low} to ${high} items each`;
}

/** @param {any[]} items */
function outlineOf(items) {
  // Rows are lists of columns: their positions are their names. A bare value has a field of its own.
  // In one pass: going through every item again for each field takes minutes when each item has its own.
  /** @type {Map<string, any[]>} */
  const fields = new Map();
  for (const item of items) {
    for (const [field, value] of item && typeof item === 'object' ? Object.entries(item) : [['(item itself)', item]]) {
      const values = fields.get(field);
      if (values) values.push(value);
      else fields.set(field, [value]);
    }
  }
  const samples = [items[0], items[1], items[items.length - 1]].filter((item) => JSON.stringify(item).length <= MAX_SAMPLE);
  return {
    _outline: `of ${items.length} items, all counted`,
    fields: Object.fromEntries([...fields].map(([field, values]) => [field, ofValues(values, items.length - values.length)])),
    ...(samples.length ? { 'first two and last': samples } : {}),
  };
}

/// Agents also join a list into one text, a line per item. Only what is plainly a list is taken for
/// one: the same columns on every line, or a few patterns of short lines. Never a note or a document.
/** @param {string} text @returns {any[] | null} */
function rowsOf(text) {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length < MIN_ITEMS) return null;
  for (const separator of ['|', '\t', ',', ';']) {
    const rows = lines.map((line) => line.split(separator).map((cell) => cell.trim()));
    if (rows[0].length > 1 && rows.every((row) => row.length === rows[0].length)) return rows;
  }
  const patterns = new Set(lines.map((line) => line.replace(/\d+/g, '#')));
  return patterns.size <= MAX_PATTERNS && lines.every((line) => line.length <= MAX_TEXT) ? lines : null;
}

/**
 * The same value with its long lists outlined, wherever they are.
 * @param {any} value a JSON value
 * @returns {any}
 */
function outline(value) {
  if (Array.isArray(value)) return value.length >= MIN_ITEMS ? outlineOf(value) : value.map(outline);
  if (typeof value === 'string') {
    const rows = rowsOf(value);
    return rows ? { ...outlineOf(rows), _outline: `of a text of ${rows.length} lines, all counted` } : value;
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, outline(v)]));
  return value;
}

module.exports = { outline, MIN_ITEMS };
