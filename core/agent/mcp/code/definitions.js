// @ts-check
// Whether an answer that says `isError` can come after a change, for an app reached over MCP.
//
// With an output schema, a server may run the tool, refuse its result, and answer in the same way as
// for wrong arguments or an ordinary failure. Only the words differ, and they prove nothing. So what
// counts is whether the tool has a schema, in the definitions its server gave on this connection.

/** @param {()=>Promise<any[]>} list  all the definitions, from the server itself */
function createDefinitions(list) {
  let version = 0;
  /** @type {{ version:number, schemas:Map<string, boolean> } | null} */
  let known = null;

  async function read() {
    const from = version;
    const tools = await list();
    known = { version: from, schemas: new Map(tools.map((tool) => [tool.name, !!tool.outputSchema])) };
    return tools;
  }

  return {
    read,

    /// The server says that its tools changed: what is known is not used any more.
    changed() { version += 1; },

    /// To call before sending. It throws when the definitions cannot be read: do not send the call.
    /// Then, with the answer, the function it gives says whether an error leaves the end unknown. So it
    /// does for a tool that is not listed, and when the tools changed meanwhile: nothing says which
    /// definition the tool ran with. A server can also change them without a word: nobody can tell.
    /** @param {string} name */
    async before(name) {
      if (!known || known.version !== version) await read();
      const from = version;
      const uncertain = !known || known.version !== version || known.schemas.get(name) !== false;
      return () => uncertain || version !== from;
    },
  };
}

module.exports = { createDefinitions };
