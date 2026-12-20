// The shared module contract suite (docs/plans/archive/extension-modules.md R22, A21): runs a ToolModule's or ModelProvider's
// own entry through the real module runtime (`handleLine`, the code inside the module container) with `fetch` replaced
// by a recorded fake, and checks what every module owes the harness, whatever its vendor:
//
//   - exactly one response line per request, carrying the request's id, and delta lines only before it, and only from
//     a provider's chat: the module host fails a module on a delta from any other call;
//   - a failure's reason drawn from the closed set the module host accepts from its kind (MODULE_TOOL_FAILURE_REASONS,
//     every tool reason but the decision model's own, or MODEL_FAILURE_REASONS);
//   - every fetch to a host the manifest lists, over https, and nothing else reaching the network (the fake is the
//     only `fetch`: it rejects a call to an unlisted host, and the run fails after it whether or not the module
//     swallowed that rejection);
//   - each secret sent only as the Authorization header to a listed host, never in a URL, a body, a response, a
//     delta or a log line (R7, R24), whether the module passes a URL and an init or a Request object, and whatever
//     its body's type (read as text; a body the contract cannot read fails the run).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect } from 'vitest';

import { handleLine, type ModuleEntry } from '../../src/module-runtime/runtime.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { MODEL_FAILURE_REASONS } from '../../src/shared/protocol.js';
import { MODULE_TOOL_FAILURE_REASONS } from '../../src/shared/tools.js';
import { fixtureSecret } from './modules.js';

const MODULES_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'modules');
export const FAKES_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'modules');

/** One request the module made through the fake. */
export interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
}

/**
 * The fake's answer to one request: a status and a body (whole, or the chunks of a stream) that may break with
 * `streamError` once the status is given, as a connection that times out while the body is read does, or a thrown error.
 */
export type FakeAnswer =
  | { readonly status: number; readonly body: string | readonly string[]; readonly streamError?: Error }
  | { readonly throws: Error };

export interface ContractRun {
  /** Every line the module wrote, parsed. */
  readonly lines: readonly Readonly<Record<string, unknown>>[];
  /** The one response line. */
  readonly response: Readonly<Record<string, unknown>>;
  readonly deltas: readonly unknown[];
  readonly calls: readonly FetchCall[];
  readonly logs: readonly Readonly<Record<string, unknown>>[];
}

function loadManifest(id: string): ModuleManifest {
  return parseModuleManifest(
    JSON.parse(readFileSync(join(MODULES_ROOT, id, 'module.json'), 'utf8')),
    `modules/${id}/module.json`,
    id,
  );
}

async function loadEntry(id: string): Promise<ModuleEntry> {
  const manifest = loadManifest(id);
  if (manifest.kind === 'TeamPack') throw new Error(`module ${id} is a team pack: it has no entry to import`);
  return (await import(pathToFileURL(join(MODULES_ROOT, id, manifest.entry)).href)) as ModuleEntry;
}

function headersOf(headers: ConstructorParameters<typeof Headers>[0]): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => (out[key] = value));
  return out;
}

/**
 * The request as `fetch` would send it, whatever shape the module passed: a `Request` object's method, headers and
 * body, with an `init` over them as fetch applies it (its headers replace the request's), and any body (a string,
 * bytes, a form, a Blob, a stream) read as text, so the secrets check sees every byte sent. A body that cannot be read
 * is a rejection, which the run fails on though the module caught it.
 */
async function recordedCall(input: string | URL | Request, init: RequestInit | undefined): Promise<FetchCall> {
  const request = input instanceof Request ? input : undefined;
  const sent = init?.body ?? undefined;
  let body: string | undefined;
  if (sent !== undefined) body = await new Response(sent).text();
  else if (request !== undefined && request.body !== null) body = await request.clone().text();
  return {
    url: String(input instanceof Request ? input.url : input),
    method: init?.method ?? request?.method ?? 'GET',
    headers: headersOf(init?.headers ?? request?.headers),
    body,
  };
}

/**
 * The fake `fetch` a contract run installs: records the call, rejects anything off the manifest's allow-list
 * (host and https), then hands off to `answer` for the response or its thrown failure. Extracted out of
 * `runContract` so that function's own branching stays under the cognitive-complexity limit. Every failure is a
 * rejection, as a real fetch's is, never a synchronous throw (PRINCIPLES §9); a body it cannot read is also kept in
 * `unreadable`, which fails the run.
 */
function fakeFetch(
  manifest: ModuleManifest,
  answer: (call: FetchCall, index: number) => FakeAnswer,
  calls: FetchCall[],
  unreadable: string[],
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    let call: FetchCall;
    try {
      call = await recordedCall(input, init);
    } catch (error) {
      unreadable.push(`${String(input instanceof Request ? input.url : input)}: ${(error as Error).message}`);
      throw new Error(
        `contract: the module sent a request body the contract cannot read: ${(error as Error).message}`,
        {
          cause: error,
        },
      );
    }
    calls.push(call);
    if (!isListed(manifest, call.url))
      throw new Error(`contract: the module fetched ${call.url}, not an https URL on a host its manifest lists`);
    const picked = answer(call, calls.length - 1);
    if ('throws' in picked) throw picked.throws;
    const chunks = typeof picked.body === 'string' ? [picked.body] : picked.body;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        if (picked.streamError === undefined) controller.close();
        else controller.error(picked.streamError);
      },
    });
    return new Response(stream, { status: picked.status });
  };
}

/**
 * The one-response-last contract: every written line is itself one JSON object on one line, carries the
 * request's id, and the last is the one with `ok`; every earlier line is a `{ delta, id }` pair, and there is none
 * unless the call is a provider's chat, the one call the module host streams (it fails the module on a delta from any
 * other); a failure's reason is one the host accepts from the module's kind. Returns what `runContract` hands back to
 * its caller. Extracted out of `runContract` for its cognitive complexity.
 */
function assertSingleResponse(
  written: readonly string[],
  manifest: ModuleManifest,
  tool: string,
): {
  readonly lines: readonly Readonly<Record<string, unknown>>[];
  readonly response: Readonly<Record<string, unknown>>;
  readonly deltas: readonly unknown[];
} {
  for (const line of written) expect(line.endsWith('\n') && !line.slice(0, -1).includes('\n')).toBe(true);
  const lines = written.map((line) => JSON.parse(line) as Record<string, unknown>);
  for (const line of lines) expect(line['id']).toBe('req-1');
  const responses = lines.filter((line) => 'ok' in line);
  expect(responses).toHaveLength(1);
  expect(lines.at(-1)).toBe(responses[0]);
  const response = present(responses[0], 'the one response line');
  const deltas = lines.slice(0, -1).map((line) => line['delta']);
  for (const line of lines.slice(0, -1)) expect(Object.keys(line).sort(byCodeUnit)).toEqual(['delta', 'id']);
  const streams = manifest.kind === 'ModelProvider' && tool === 'chat';
  expect(deltas.length === 0 || streams, "contract: a delta only on a provider's chat").toBe(true);
  if (response['ok'] === false) {
    const reasons: readonly string[] =
      manifest.kind === 'ModelProvider' ? MODEL_FAILURE_REASONS : MODULE_TOOL_FAILURE_REASONS;
    expect(reasons, "contract: a failure's reason is one the module host accepts from this kind").toContain(
      response['reason'],
    );
  }
  return { lines, response, deltas };
}

/** Whether `url` is one the manifest allows: https, on a host it lists. */
const isListed = (manifest: ModuleManifest, url: string): boolean =>
  manifest.hosts.includes(new URL(url).hostname) && new URL(url).protocol === 'https:';

/** Every call the module made on the manifest's allow-list: one off it fails the run, though the module caught it. */
function assertCallsListed(manifest: ModuleManifest, calls: readonly FetchCall[]): void {
  const off = calls.filter((call) => !isListed(manifest, call.url)).map((call) => call.url);
  expect(off, 'contract: every fetch is an https URL on a host the manifest lists').toEqual([]);
}

/** Each secret only as the Authorization header to a listed host, never anywhere else a line was written or logged. */
function assertSecretsConfined(
  secrets: Readonly<Record<string, string>>,
  calls: readonly FetchCall[],
  written: readonly string[],
  logs: readonly Readonly<Record<string, unknown>>[],
): void {
  for (const value of Object.values(secrets)) {
    for (const call of calls) {
      expect(call.url).not.toContain(value);
      expect(call.body ?? '').not.toContain(value);
      for (const [key, header] of Object.entries(call.headers))
        if (key !== 'authorization') expect(header).not.toContain(value);
    }
    for (const line of [...written, ...logs.map((l) => JSON.stringify(l))]) expect(line).not.toContain(value);
  }
}

/**
 * Runs one request through the module's entry and the real runtime, with `answer` as every fetch's answer, and
 * checks the contract on everything that came out. The returned run is for the caller's exact assertions.
 */
export async function runContract(props: {
  readonly id: string;
  readonly tool: string;
  readonly arguments: unknown;
  readonly answer: (call: FetchCall, index: number) => FakeAnswer;
  readonly idempotencyKey?: string;
  /** The module's own entry unless a test of the contract itself names another, run under the module's manifest. */
  readonly entry?: ModuleEntry;
}): Promise<ContractRun> {
  const manifest = loadManifest(props.id);
  const entry = props.entry ?? (await loadEntry(props.id));
  const secrets = Object.fromEntries(manifest.secrets.map((name) => [name, fixtureSecret(name)]));
  const calls: FetchCall[] = [];
  const unreadable: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(manifest, props.answer, calls, unreadable);
  const written: string[] = [];
  const logs: Record<string, unknown>[] = [];
  try {
    await handleLine(
      {
        kind: manifest.kind === 'ModelProvider' ? 'ModelProvider' : 'ToolModule',
        entry,
        secrets,
        write: (line) => written.push(line),
        log: (record) => logs.push({ ...record }),
      },
      JSON.stringify({
        id: 'req-1',
        tool: props.tool,
        arguments: props.arguments,
        ...(props.idempotencyKey === undefined ? {} : { idempotencyKey: props.idempotencyKey }),
      }),
    );
  } finally {
    globalThis.fetch = original;
  }

  expect(unreadable, 'contract: every request body is one the contract can read').toEqual([]);
  assertCallsListed(manifest, calls);
  const { lines, response, deltas } = assertSingleResponse(written, manifest, props.tool);
  assertSecretsConfined(secrets, calls, written, logs);
  return { lines, response, deltas, calls, logs };
}

/** The fixture value of a module's secret, as the contract suite passes it. */
export function contractSecret(name: string): string {
  return fixtureSecret(name);
}
