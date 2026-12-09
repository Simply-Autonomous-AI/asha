// The agent SDK's notes client and `context.notes` (docs/plans/archive/team-notes.md R12; A16): each call posted to its route
// with the run's token and the request alone, bounded at the client's requestTimeoutMs; exactly a NOTES_REFUSALS
// reason at its own status is data with its detail; anything else throws HarnessRequestError. `context.notes` is
// undefined without the welcome's notes, and fills `conversation` from the delivery in hand, throwing with none.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentTelemetry,
  HarnessClient,
  HarnessRequestError,
  TRACE_LIMITS,
  serveAgent,
  type AgentContext,
  type ServeAgentProps,
} from '../../src/agent-sdk/index.js';
import type { NotesReadResponse, NotesWriteResponse, TeamNote, WelcomeNotes } from '../../src/shared/protocol.js';
import { NOTES_REFUSALS, type Delivery } from '../../src/shared/protocol.js';
import { present } from '../../src/shared/assert-present.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

const BASE = 'http://harness.test:7000';
const TOKEN = 'tok';
const REQUEST_TIMEOUT_MS = 3_000;

const NOTE: TeamNote = {
  id: '0123456789abcdef',
  scope: 'server',
  kind: 'fact',
  key: 'edit.rung-x',
  text: 'outcome=missed',
  evidence: [],
  author: 'a',
  at: '2026-12-07T00:00:00.000Z',
  origin: { channel: 'main', conversation: 'c1' },
};

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

const telemetry = (): AgentTelemetry =>
  new AgentTelemetry({
    exporter: new InMemorySpanExporter(),
    writeLine: () => undefined,
    maxQueueSize: TRACE_LIMITS.maxQueueSize,
    maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
  });

afterEach(() => {
  vi.restoreAllMocks();
});

/** A HarnessClient over a fake daemon answering `status` and `text` to every request, recording each and its bound. */
function daemon(status: number, text: string) {
  const sent: Sent[] = [];
  const bounds: number[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    bounds.push(...timeout.mock.calls.map(([ms]) => ms));
    timeout.mockClear();
    return Promise.resolve(new Response(text, { status }));
  });
  const client = new HarnessClient({
    environment: { harnessUrl: BASE, agentToken: TOKEN },
    chatTimeoutMs: 1_000,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    filesRequestTimeoutMs: 30_000,
    streamIdleTimeoutMs: 60_000,
    fetch,
    telemetry: telemetry(),
  });
  return { client, sent, bounds };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('the agent SDK notes client (team-notes R12, A16)', () => {
  it("posts a read to its route with the run's token, the request alone, bounded at requestTimeoutMs; 200 is the value", async () => {
    const answer: NotesReadResponse = { notes: [NOTE] };
    const d = daemon(200, JSON.stringify(answer));
    const request = {
      conversation: 'c1',
      kinds: ['fact'],
      keys: ['edit.rung-x'],
      scopes: ['server' as const],
      limit: 5,
    };
    expect(await d.client.notesRead(request, signal())).toEqual({ ok: true, value: answer });
    expect(d.sent).toEqual([
      {
        url: `${BASE}/agent/v1/notes/read`,
        method: 'POST',
        authorization: `Bearer ${TOKEN}`,
        contentType: 'application/json',
        body: request,
      },
    ]);
    expect(d.bounds).toEqual([REQUEST_TIMEOUT_MS]);
  });

  it("posts a write to its route with the run's token, the request alone, bounded at requestTimeoutMs; 200 is the value", async () => {
    const answer: NotesWriteResponse = { note: NOTE, evicted: 0 };
    const d = daemon(200, JSON.stringify(answer));
    const request = { conversation: 'c1', kind: 'fact', key: 'edit.rung-x', text: 'outcome=missed', evidence: ['b7'] };
    expect(await d.client.notesWrite(request, signal())).toEqual({ ok: true, value: answer });
    expect(d.sent).toEqual([
      {
        url: `${BASE}/agent/v1/notes/write`,
        method: 'POST',
        authorization: `Bearer ${TOKEN}`,
        contentType: 'application/json',
        body: request,
      },
    ]);
    expect(d.bounds).toEqual([REQUEST_TIMEOUT_MS]);
  });

  it.each(Object.entries(NOTES_REFUSALS))('%s at %i is data with its detail', async (reason, status) => {
    const d = daemon(status, JSON.stringify({ error: reason, detail: `why ${reason}` }));
    expect(await d.client.notesWrite({ conversation: 'c1', kind: 'k', key: 'k', text: 't' }, signal())).toEqual({
      ok: false,
      reason,
      detail: `why ${reason}`,
    });
    expect(await d.client.notesRead({ conversation: 'c1', kinds: ['k'] }, signal())).toEqual({
      ok: false,
      reason,
      detail: `why ${reason}`,
    });
  });

  it.each([
    ['not_a_writer at 400, a reason at a status not its own', 400, '{"error":"not_a_writer","detail":"d"}'],
    ['a 500', 500, '{"error":"internal"}'],
    ['an unknown reason', 403, '{"error":"forbidden","detail":"d"}'],
    ['a refusal without its detail', 403, '{"error":"no_notes"}'],
    ['a body that is not JSON', 409, 'notes_full'],
  ])('%s throws HarnessRequestError', async (_, status, text) => {
    const d = daemon(status, text);
    const error = await d.client.notesRead({ conversation: 'c1', kinds: ['k'] }, signal()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessRequestError);
    expect((error as HarnessRequestError).message).toBe(
      new HarnessRequestError('/agent/v1/notes/read', status, text).message,
    );
  });
});

const WORKSPACE = mkdtempSync(join(tmpdir(), 'asha-sdk-notes-'));
const WELCOME_NOTES: WelcomeNotes = {
  kinds: [
    { kind: 'fact', scope: 'server', write: true },
    { kind: 'pref', scope: 'user', write: false },
  ],
};

const delivery = (deliveryId: string, conversation: string): Delivery => ({
  deliveryId,
  message: {
    id: conversation,
    channel: 'main',
    conversation,
    user: 'alice',
    from: 'user',
    to: null,
    kind: 'input',
    text: 'hi',
    at: '2026-12-07T00:00:00.000Z',
  },
  traceparent: `00-${traceIdFor(conversation)}-00000000000000aa-01`,
});

/** serveAgent over a client whose welcome names `notes` (or none), recording each notes call. */
async function serveWith(
  notes: WelcomeNotes | undefined,
  handler: (d: Delivery, context: AgentContext) => Promise<void>,
): Promise<{ reads: unknown[]; writes: unknown[] }> {
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  const queue = [delivery('d1', 'c1'), delivery('d2', 'c2')];
  const client = {
    open: () =>
      Promise.resolve({
        handle: 'a-1',
        channel: 'main',
        run: '0123abcd',
        tools: [],
        prompt: 'p',
        guidance: [],
        modules: [],
        bounds: () => ({ returnMs: 20_000, returnedBytes: 1, returnedFiles: 1 }),
        ...(notes === undefined ? {} : { notes }),
        deliveries: (async function* () {
          await Promise.resolve();
          yield* queue;
        })(),
      }),
    post: () => Promise.resolve(),
    ack: () => Promise.resolve(),
    notesRead: (request: unknown) => {
      reads.push(request);
      return Promise.resolve({ ok: true, value: { notes: [] } });
    },
    notesWrite: (request: unknown) => {
      writes.push(request);
      return Promise.resolve({ ok: true, value: { note: NOTE, evicted: 0 } });
    },
  } as unknown as ServeAgentProps['client'];
  await serveAgent({
    client,
    telemetry: telemetry(),
    name: 'a',
    handler,
    process: { onTerminate: () => () => undefined, exit: () => undefined },
    imageTools: {
      manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
      handlers: {},
    },
    workspace: WORKSPACE,
    channelSpace: null,
    drainMs: 1_000,
    log: new RecordingAgentLog(),
  });
  return { reads, writes };
}

describe('context.notes (team-notes R12, A16)', () => {
  it('is undefined without notes in the welcome', async () => {
    const seen: unknown[] = [];
    await serveWith(undefined, (_d, context) => {
      seen.push(context.notes);
      return Promise.resolve();
    });
    expect(seen).toEqual([undefined, undefined]);
  });

  it("names the welcome's kinds; each call's conversation is the delivery's; with none in hand it throws and sends nothing", async () => {
    let kept: AgentContext | undefined;
    const kinds: unknown[] = [];
    const calls = await serveWith(WELCOME_NOTES, async (d, context) => {
      kept = context;
      const notes = present(context.notes, 'context.notes');
      kinds.push(notes.kinds);
      await notes.write({ kind: 'fact', key: 'k', text: `a=${d.deliveryId}` });
      await notes.read({ kinds: ['fact'], limit: 1 });
    });
    expect(kinds).toEqual([WELCOME_NOTES.kinds, WELCOME_NOTES.kinds]);
    expect(calls).toEqual({
      writes: [
        { kind: 'fact', key: 'k', text: 'a=d1', conversation: 'c1' },
        { kind: 'fact', key: 'k', text: 'a=d2', conversation: 'c2' },
      ],
      reads: [
        { kinds: ['fact'], limit: 1, conversation: 'c1' },
        { kinds: ['fact'], limit: 1, conversation: 'c2' },
      ],
    });
    const notes = present(present(kept, 'the context').notes, 'context.notes');
    expect(() => notes.write({ kind: 'fact', key: 'k', text: 'a=b' })).toThrow(
      new Error('notes.write: no delivery is in hand, so there is no conversation to name'),
    );
    expect(() => notes.read({ kinds: ['fact'] })).toThrow(
      new Error('notes.read: no delivery is in hand, so there is no conversation to name'),
    );
    expect([calls.writes.length, calls.reads.length]).toEqual([2, 2]);
  });
});

describe("the welcome's notes (team-notes R12, A16)", () => {
  const WELCOME = {
    type: 'welcome',
    handle: 'a-1',
    channel: 'main',
    run: '0123abcd',
    tools: [],
    prompt: 'p',
    guidance: [],
  };
  /** The session HarnessClient.open makes of one welcome. */
  const open = (welcome: unknown) => daemon(200, `${JSON.stringify(welcome)}\n`).client.open('a');

  it('reaches the session as it came, and nothing for a welcome naming none', async () => {
    expect((await open({ ...WELCOME, notes: WELCOME_NOTES })).notes).toEqual(WELCOME_NOTES);
    expect('notes' in (await open(WELCOME))).toBe(false);
  });

  it.each([
    ['a list', [{ kind: 'fact', scope: 'server', write: true }]],
    ['kinds missing', {}],
    ['a scope of no scope', { kinds: [{ kind: 'fact', scope: 'team', write: true }] }],
    ['write not a boolean', { kinds: [{ kind: 'fact', scope: 'user', write: 'yes' }] }],
    ['a kind not a string', { kinds: [{ kind: 1, scope: 'user', write: true }] }],
  ])('fails a welcome whose notes are %s', async (_, notes) => {
    const welcome = { ...WELCOME, notes };
    await expect(open(welcome)).rejects.toStrictEqual(
      new HarnessRequestError(
        '/agent/v1/channel',
        200,
        `the welcome's notes are not {kinds: [{kind, scope, write}]}: ${JSON.stringify(welcome)}`,
      ),
    );
  });
});
