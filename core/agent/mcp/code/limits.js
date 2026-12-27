// @ts-check
// How much one script may use, whatever the app. A script that reaches a limit is told so: nothing is
// cut without saying it.
//
// The size of an app's answer is checked once it is in memory. A host that does not trust what it
// receives must limit it before parsing it.

module.exports = {
  /// Calls of one script, those refused before they leave included.
  MAX_CALLS: 1000,
  /// The wait before one look at a long job. It counts as a call, and in the script's whole time.
  MAX_WAIT_MS: 30000,
  /// Calls of one script on their way at the same time.
  CONCURRENCY: 6,
  MAX_NAME_CHARS: 200,
  /// The arguments of one call, and of all the calls of a script. The server's own thread parses them.
  MAX_ARGS_CHARS: 8e6,
  MAX_ALL_ARGS_CHARS: 64e6,
  /// The result of one call, as JSON, without its pictures.
  MAX_CALL_RESULT_CHARS: 16e6,

  /// Computing allowed to one script in all, on top of the limit between two calls.
  MAX_COMPUTE_MS: 60000,
  /// Scripts running at the same time: for one mode, and in this process. Each has its own thread.
  MAX_SCRIPTS: 10,
  MAX_ALL_SCRIPTS: 30,

  /// The tools an app lists over MCP, far above what the apps list.
  MAX_TOOLS: 5000,
  MAX_TOOL_PAGES: 200,
  MAX_TOOLS_CHARS: 16e6,

  /// What the model reads.
  MAX_RESULT_CHARS: 40000,
  MAX_ERROR_CHARS: 8000,
  MAX_NOTE_CHARS: 1000,
  MAX_LOG_CHARS: 8000,
  /// Reading the outline and asking for more costs about as much as reading this many characters.
  OUTLINE_OVER_CHARS: 4000,
  MAX_DEPTH: 200,
  MAX_SHOWN: 100,
  /// One answer of netsu_api, the app's guide aside. What is left out is named or counted.
  MAX_API_CHARS: 60000,
  MAX_API_NAMES: 100,

  /// What is kept between scripts. Pictures count as base64: one screenshot can be several million.
  MAX_STORE_CHARS: 5e6,
  MAX_MEDIA: 2000,
  MAX_MEDIA_CHARS: 128e6,
  KEEP_RUNS: 20,
  MAX_RUNS_CHARS: 64e6,
};
