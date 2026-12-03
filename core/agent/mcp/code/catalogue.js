// @ts-check
// The tools a mode may use, as its app lists them now. They can change while a script runs, when a
// user takes a right away: each call looks here again, and what is out of date is never used.

const { createApi } = require('./api');

const TTL_MS = 30000;
/// An app that never stops saying that its tools change must not keep the server busy for ever.
const MAX_TRIES = 3;
const RESTLESS = 'its tools keep changing: try again later';

/** @param {()=>any[]|Promise<any[]>} listTools */
function createCatalogue(listTools) {
  let version = 0;
  /** @type {{ version:number, at:number, api:ReturnType<typeof createApi> } | null} */
  let known = null;
  /// Several calls at the same time wait for the same list.
  /** @type {{ version:number, api:Promise<ReturnType<typeof createApi>> } | null} */
  let loading = null;

  /// The version each list was made for.
  /** @type {WeakMap<object, number>} */
  const versions = new WeakMap();

  function load() {
    const from = version;
    const job = { version, api: (async () => {
      const api = createApi(await listTools());
      versions.set(api, from);
      return api;
    })() };
    const done = () => { if (loading === job) loading = null; };
    job.api.then((api) => {
      if (job.version === version) known = { version, at: Date.now(), api };
      done();
    }, done);
    return job;
  }

  return {
    async get() {
      for (let tries = 0; tries < MAX_TRIES; tries += 1) {
        if (known && known.version === version && Date.now() - known.at < TTL_MS) return known.api;
        if (!loading || loading.version !== version) loading = load();
        const job = loading;
        const api = await job.api;
        // Otherwise the tools changed while they were being listed.
        if (job.version === version) return api;
      }
      throw new Error(RESTLESS);
    },

    /// Whether nothing changed since this list. To ask just before using it, **without waiting between
    /// the two**: `get` only comes back some turns after it has looked.
    /** @param {object} api */
    isCurrent: (api) => versions.get(api) === version,

    /// What is known is not used any more, nor a list being made.
    changed() {
      version += 1;
      known = null;
    },
  };
}

module.exports = { createCatalogue, MAX_TRIES, RESTLESS };
