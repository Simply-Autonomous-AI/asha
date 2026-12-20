// The module side of the daemon–module framing (docs/plans/archive/extension-modules.md R34), run inside every ToolModule's
// and ModelProvider's container from the module base image: newline-delimited JSON on stdin and stdout, one request
// `{id, tool, arguments, idempotencyKey?}` per line, exactly one response `{id, ok, result | reason, detail?, usage?}`
// per request, any number of `{id, delta}` lines before a provider's response; several requests in flight, matched
// by id. The module's own code is its entry file's exports:
//
//   ToolModule:    call(tool, args, context) → {ok: true, result, usage?} | {ok: false, reason, detail?}
//   ModelProvider: chat(args, context) → {ok: true, result: {text, toolCalls}, usage} | {ok: false, reason, detail?}
//                  and, optionally, embed(args, context) and lifecycle(args, context) (the live check, R20)
//
// `context` holds the module's own declared secrets (R7), the call's idempotency key (R13) and, for a provider's
// chat, onDelta. A handler that throws is answered `module_unavailable`, and the error is one JSON line on stderr
// (which the daemon redacts and re-logs, R35).
//
// runModule is the process around it (R5, R34, R37): it reads the installed module's manifest, imports its entry, gives
// it only the secrets the manifest declares (from the container's environment, which holds no other, R7), and serves
// the framing on stdin and stdout. Its own records go to stderr as JSON lines.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export interface ModuleEntry {
  readonly call?: (tool: string, args: unknown, context: CallContext) => Promise<unknown>;
  readonly chat?: (args: unknown, context: CallContext) => Promise<unknown>;
  readonly embed?: (args: unknown, context: CallContext) => Promise<unknown>;
  readonly lifecycle?: (args: unknown, context: CallContext) => Promise<unknown>;
}

interface CallContext {
  readonly secrets: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
  readonly onDelta: (delta: unknown) => void;
}

export interface ServeModuleProps {
  readonly kind: 'ToolModule' | 'ModelProvider';
  readonly entry: ModuleEntry;
  readonly secrets: Readonly<Record<string, string>>;
  readonly write: (line: string) => void;
  readonly log: (record: Readonly<Record<string, unknown>>) => void;
}

interface ParsedRequest {
  readonly id: string;
  readonly tool: string;
  readonly arguments: unknown;
  readonly idempotencyKey?: string;
}

/** Parses and validates one request line, logging and answering `undefined` when it is not a request. */
function parseRequest(line: string, log: ServeModuleProps['log']): ParsedRequest | undefined {
  let request: { id?: unknown; tool?: unknown; arguments?: unknown; idempotencyKey?: unknown };
  try {
    request = JSON.parse(line) as typeof request;
  } catch (error) {
    log({ event: 'module.request_invalid', detail: (error as Error).message });
    return undefined;
  }
  const { id, tool } = request;
  if (typeof id !== 'string' || typeof tool !== 'string') {
    log({ event: 'module.request_invalid', detail: 'a request has a string id and tool' });
    return undefined;
  }
  return {
    id,
    tool,
    arguments: request.arguments,
    ...(typeof request.idempotencyKey === 'string' ? { idempotencyKey: request.idempotencyKey } : {}),
  };
}

/** The ModelProvider's handler for one of its three tools, or `undefined` for anything else. */
function providerHandler(entry: ModuleEntry, tool: string): ModuleEntry['chat' | 'embed' | 'lifecycle'] {
  if (tool === 'chat') return entry.chat;
  if (tool === 'embed') return entry.embed;
  if (tool === 'lifecycle') return entry.lifecycle;
  return undefined;
}

/** The ToolModule's single handler, bound to `tool` and `context`, or `undefined` when it declares none. */
function toolModuleHandler(
  entry: ModuleEntry,
  tool: string,
  context: CallContext,
): ((args: unknown) => Promise<unknown>) | undefined {
  const call = entry.call;
  if (call === undefined) return undefined;
  return (args: unknown) => call(tool, args, context);
}

function selectHandler(
  props: ServeModuleProps,
  tool: string,
  context: CallContext,
): ((args: unknown, context: CallContext) => Promise<unknown>) | undefined {
  if (props.kind === 'ToolModule') return toolModuleHandler(props.entry, tool, context);
  return providerHandler(props.entry, tool);
}

/** Calls `handler`, answering its outcome or, on a thrown error or a malformed outcome, a failure. */
async function invokeHandler(
  handler: (args: unknown, context: CallContext) => Promise<unknown>,
  args: unknown,
  context: CallContext,
  props: ServeModuleProps,
  tool: string,
  respond: (value: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  try {
    const outcome = (await handler(args ?? {}, context)) as Readonly<Record<string, unknown>> | null;
    if (typeof outcome !== 'object' || outcome === null || typeof outcome['ok'] !== 'boolean')
      throw new Error('the handler answered neither {ok: true, …} nor {ok: false, reason}');
    respond(outcome);
  } catch (error) {
    props.log({
      event: 'module.handler_failed',
      tool,
      detail: error instanceof Error ? error.message : String(error),
    });
    // A provider's reasons are ModelFailureReasons, a tool's ToolFailureReasons: each kind's own word for "it failed".
    respond({
      ok: false,
      reason: props.kind === 'ModelProvider' ? 'unavailable' : 'module_unavailable',
      detail: 'the module failed; see the daemon log',
    });
  }
}

/** Handles one request line; resolves once its response is written. */
export async function handleLine(props: ServeModuleProps, line: string): Promise<void> {
  const parsed = parseRequest(line, props.log);
  if (parsed === undefined) return;
  const { id, tool } = parsed;
  const respond = (value: Readonly<Record<string, unknown>>): void => {
    props.write(`${JSON.stringify({ id, ...value })}\n`);
  };
  const context: CallContext = {
    secrets: props.secrets,
    ...(parsed.idempotencyKey === undefined ? {} : { idempotencyKey: parsed.idempotencyKey }),
    onDelta: (delta) => {
      props.write(`${JSON.stringify({ id, delta })}\n`);
    },
  };
  const handler = selectHandler(props, tool, context);
  if (handler === undefined) {
    respond({
      ok: false,
      reason: props.kind === 'ModelProvider' ? 'unavailable' : 'unknown_tool',
      detail: `this module has no handler for ${tool}`,
    });
    return;
  }
  await invokeHandler(handler, parsed.arguments, context, props, tool, respond);
}

/** The parts of this process runModule uses: `process` in the image, streams in the tests. */
export interface ModuleProcess {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: { readonly write: (text: string) => unknown };
  readonly exit: (code: number) => void;
}

/** Runs the module installed at `moduleDir` on `proc`'s standard streams; rejects when it cannot be started. */
export async function runModule(proc: ModuleProcess, moduleDir: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(moduleDir, 'module.json'), 'utf8')) as {
    kind: string;
    entry: string;
    secrets: string[];
  };
  if (manifest.kind !== 'ToolModule' && manifest.kind !== 'ModelProvider')
    throw new Error(`the module base runs a ToolModule or a ModelProvider, not ${manifest.kind}`);
  const secrets: Record<string, string> = {};
  for (const name of manifest.secrets) {
    const value = proc.env[name];
    if (value === undefined) throw new Error(`the secret ${name} is not in this container's environment`);
    secrets[name] = value;
  }
  const entry = (await import(pathToFileURL(join(moduleDir, manifest.entry)).href)) as ModuleEntry;
  const log = (record: Readonly<Record<string, unknown>>): void => {
    proc.stderr.write(`${JSON.stringify(record)}\n`);
  };
  const kind: 'ToolModule' | 'ModelProvider' = manifest.kind;
  const props = {
    kind,
    entry,
    secrets,
    write: (line: string) => {
      proc.stdout.write(line);
    },
    log,
  };
  createInterface({ input: proc.stdin, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
    // handleLine answers every handler failure itself, an answer JSON cannot hold among them; what is left (stdout
    // refusing the answer) leaves the daemon no way to hear: logged, and the container exits, which fails its calls in
    // flight on the daemon's side.
    handleLine(props, line).catch((error: unknown) => {
      log({ event: 'module.runtime_failed', detail: error instanceof Error ? error.message : String(error) });
      proc.exit(1);
    });
  });
  proc.stdin.once('end', () => {
    proc.exit(0);
  });
}
