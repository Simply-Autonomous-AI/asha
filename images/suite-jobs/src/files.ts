// The jobs suite runner's channel files (docs/plans/archive/resource-scheduler.md A21), through the SDK's own file tools, so
// every byte is written and read by the rules a model member's are: `read_file` answers `{content, size}` or
// `{error: "not_found"}`, `write_file` `{path, size}`; any other answer is a failure, thrown naming the file.

/** Runs one file tool, its result the tool's JSON text. */
type RunTool = (name: 'read_file' | 'write_file', args: Readonly<Record<string, unknown>>) => Promise<string>;

/** The runner's readText and writeText over `run`. */
export function fileTools(run: RunTool): {
  readonly readText: (path: string) => Promise<string | null>;
  readonly writeText: (path: string, text: string) => Promise<void>;
} {
  return {
    readText: async (path) => {
      const answer = JSON.parse(await run('read_file', { path })) as {
        content?: unknown;
        error?: unknown;
        next_offset?: unknown;
      };
      if (answer.error === 'not_found') return null;
      if (typeof answer.content !== 'string' || answer.next_offset !== undefined)
        throw new Error(`read_file ${path} answered ${JSON.stringify(answer)}`);
      return answer.content;
    },
    writeText: async (path, text) => {
      const answer = JSON.parse(await run('write_file', { path, content: text })) as { path?: unknown; size?: unknown };
      if (answer.path !== path || answer.size !== Buffer.byteLength(text, 'utf8'))
        throw new Error(`write_file ${path} answered ${JSON.stringify(answer)}`);
    },
  };
}
