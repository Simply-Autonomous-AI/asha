// The CLI's side of files for agents (docs/plans/archive/agent-files.md R1, R2, R3a, R7, R8, R12a, R13; A1, A2, A5, A6, A10),
// against a fake daemon that serves the space stream, reads the upload's streamed body, answers the conversation and
// serves returned files — recording, in one order, what the CLI asked and what it printed.

import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isatty } from 'node:tty';

import { describe, expect, it, vi } from 'vitest';

import { EXIT, USAGE, runCli, type CliContext } from '../../src/cli/commands.js';
import { cliContext } from '../../src/cli/process-context.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type {
  ConversationEvent,
  ConversationMessage,
  LaunchEvent,
  ReturnedFile,
  SpaceEvent,
  UploadResponse,
  WatchEvent,
} from '../../src/shared/protocol.js';
import { SSE_HEARTBEAT, sseEvent } from '../../src/shared/sse.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, json } from '../helpers/fakes.js';
import { listenAt } from '../helpers/unix-socket.js';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** `input` as `fetch` would log it: the URL string itself, never a default `Object#toString`. */
function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

// A garbage collection on demand, for the memory measure (A2): exposed for this file only, at run time.
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
const CREDENTIAL = 'c'.repeat(64);
const SSE_OK = { status: 200, headers: { 'content-type': 'text/event-stream' } } as const;
const sse = (events: readonly unknown[]) =>
  new Response(events.map((e) => sseEvent(e as { type: string })).join(''), SSE_OK);
const health = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-09-30T00:00:00.000Z',
  agents: [],
};

const msg = (over: Partial<ConversationMessage>): ConversationMessage => ({
  id: 'm1',
  channel: 'lab',
  conversation: 'm1',
  user: 'olga',
  from: 'olga',
  to: null,
  kind: 'input',
  text: 'hi',
  at: '2026-09-30T00:00:00.000Z',
  ...over,
});

/** A fake daemon: every route the CLI's file flows call, and the order of requests and prints. */
class FakeDaemon {
  readonly order: string[] = [];
  readonly uploads: { manifest: { name: string; size: number; sha256: string }[]; bytes: Buffer; query: string }[] = [];
  readonly conversations: Record<string, unknown>[] = [];
  readonly spaceRequests: unknown[] = [];
  /** What the space route streams. */
  space: SpaceEvent[] = [{ type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: [] }];
  /** How the upload is answered; by default 200 with each file in one folder. */
  uploadAnswer: (manifest: { name: string; size: number; sha256: string }[]) => Response | Promise<Response> = (
    manifest,
  ) =>
    json(200, {
      upload: 'u'.repeat(32),
      files: manifest.map((f) => ({ ...f, path: `/channel/upload-0123456789abcdef/${f.name}` })),
    } satisfies UploadResponse);
  /** The reply's files, and how each is served. */
  returned: ReturnedFile[] = [];
  readonly served = new Map<string, () => Response>();
  /**
   * Samples of process.memoryUsage().arrayBuffers while an upload's body is read, each after a full collection — taken
   * only when `sampleMemory` is set, by the one test that reads them (the unit-test review's R2-LAT-003).
   */
  readonly memory: number[] = [];
  sampleMemory = false;
  /** Extra events of a launch. */
  launch: LaunchEvent[] = [];
  /** The agents the lookup of a message without to= finds online (team-default-recipient R3). */
  agents: unknown[] = [];
  watch: WatchEvent[] = [];
  /** Open watch streams: a posted conversation's reply reaches them too, after the post, as the channel's watchers. */
  private readonly watchers: ReadableStreamDefaultController<Uint8Array>[] = [];

  readonly fetch = new FakeFetch(async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/v1/health') return json(200, health);
    this.order.push(`${init?.method ?? 'GET'} ${u.pathname}`);
    // The default addressee's lookup (team-default-recipient R3), in `order` with the rest: `agents` online, none unless
    // a test sets them, so a message here is to everyone.
    if (u.pathname === '/v1/telemetry')
      return json(200, { channel: u.searchParams.get('channel'), agents: this.agents });
    if (u.pathname === '/v1/channel/space') return this.handleSpace(init);
    if (u.pathname === '/v1/channel/files' && init?.method === 'POST') return this.handleUpload(u, init);
    if (u.pathname.startsWith('/v1/channel/files/')) return this.serveRequestedFile(u, init);
    if (u.pathname === '/v1/conversations') return this.handleConversation(init);
    if (u.pathname === '/v1/agents') return sse(this.launch);
    if (u.pathname === '/v1/channel') return this.handleWatch(init);
    throw new Error(`unexpected request ${init?.method ?? 'GET'} ${u.pathname}`);
  });

  private handleSpace(init: RequestInit | undefined): Response {
    this.spaceRequests.push(JSON.parse(present(init, 'init').body as string));
    return sse(this.space);
  }

  private async handleUpload(u: URL, init: RequestInit): Promise<Response> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of init.body as ReadableStream<Uint8Array>) {
      // What the CLI holds, not what it has let go and the collector has not reclaimed yet: collected, then sampled.
      if (this.sampleMemory) {
        collect();
        this.memory.push(process.memoryUsage().arrayBuffers);
      }
      // Kept only up to 1 MiB, the rest counted: a 20 MB body is never held here either.
      if (size < 1 << 20) parts.push(Buffer.from(chunk));
      size += chunk.byteLength;
    }
    const all = Buffer.concat(parts);
    const newline = all.indexOf(0x0a);
    const manifest = JSON.parse(all.subarray(0, newline).toString()) as {
      name: string;
      size: number;
      sha256: string;
    }[];
    this.uploads.push({ manifest, bytes: all.subarray(newline + 1), query: u.search });
    return this.uploadAnswer(manifest);
  }

  private serveRequestedFile(u: URL, init: RequestInit | undefined): Response {
    const id = present(u.pathname.split('/').at(-1), "u.pathname.split('/').at(-1)");
    const serve = this.served.get(id);
    if (serve === undefined) return json(404, { error: 'no such file', reason: 'not_found' });
    return abortable(serve(), init?.signal ?? undefined);
  }

  private handleConversation(init: RequestInit | undefined): Response {
    const body = JSON.parse(present(init, 'init').body as string) as Record<string, unknown>;
    this.conversations.push(body);
    const posted = msg({ text: String(body['message']), user: String(body['user']), from: String(body['user']) });
    const reply = msg({
      id: 'm2',
      from: 'hewo-1',
      to: String(body['user']),
      kind: 'output',
      text: 'Here you are.',
      ...(this.returned.length === 0 ? {} : { files: this.returned }),
    });
    const events: ConversationEvent[] = [
      { type: 'posted', message: posted, working: ['hewo-1'] },
      { type: 'message', message: reply, working: [] },
    ];
    // The channel's watchers see the reply as soon as the post is answered: a session waits for its view (R12a), so no
    // delay is needed to put the view after the post (the unit-test review's R2-LAT-002).
    const view: WatchEvent = { type: 'message', message: reply };
    for (const w of this.watchers) w.enqueue(new TextEncoder().encode(sseEvent(view)));
    return sse(events);
  }

  // A watch stays open until the watcher hangs up (its Ctrl-C aborts the request).
  private handleWatch(init: RequestInit | undefined): Response {
    const events = this.watch;
    return new Response(
      new ReadableStream({
        start: (c) => {
          c.enqueue(new TextEncoder().encode([...events.map((e) => sseEvent(e)), SSE_HEARTBEAT].join('')));
          this.watchers.push(c);
          init?.signal?.addEventListener('abort', () => {
            c.error(present(init.signal, 'init.signal').reason);
          });
        },
      }),
      SSE_OK,
    );
  }
}

/** A response whose body errors when the request's signal aborts, as fetch's does. */
function abortable(response: Response, signal: AbortSignal | undefined): Response {
  if (response.body === null || signal === undefined) return response;
  // Node's global fetch types leave `Response.body` unparameterised (`ReadableStream<any>`); every chunk this
  // reader ever sees in fact comes through as Uint8Array, so the cast below is accurate, not a type-level lie.
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
  aborted.catch(() => undefined);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await Promise.race([reader.read(), aborted]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

/** A file the fake daemon serves as an agent's returned file. */
function serveFile(d: FakeDaemon, name: string, content: Buffer, over: Partial<ReturnedFile> = {}): ReturnedFile {
  const file = {
    id: sha(name + String(content.length)).slice(0, 32),
    name,
    size: content.length,
    sha256: sha(content),
    ...over,
  };
  d.returned.push(file);
  d.served.set(
    file.id,
    () => new Response(content, { status: 200, headers: { 'content-length': String(content.length) } }),
  );
  return file;
}

async function setup(over: Partial<CliContext> = {}, lines?: readonly string[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'asha-cli-files-')));
  const home = join(base, 'asha-home');
  const userHome = join(base, 'user');
  const cwd = join(base, 'work');
  for (const d of [home, userHome, cwd]) await mkdir(d, { recursive: true });
  await writeFile(join(home, 'daemon.json'), JSON.stringify({ pid: 222, port: 4321, credential: CREDENTIAL }));
  const d = new FakeDaemon();
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => {
      err.push(t);
      d.order.push(`stderr ${t.trim()}`);
    },
    fetch: d.fetch.fetch,
    root: '/repo',
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('not expected')),
    createLogger: () => {
      throw new Error('not expected');
    },
    dependencies: () => {
      throw new Error('not expected');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: () => Promise.reject(new Error('no daemon is started here')),
    kill: () => undefined,
    isAlive: () => true,
    // Nothing here sets ASHA_EXIT_WITH_PID, the one thing this answers (--server's, idle-shutdown R6).
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    // The real clock, which these bounds have always read.
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    // No process holds any pid a test names: a stopping lookup finds no asha daemon (debt-paydown R15).
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 5_000,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    // A session's `/watch` and `/quit` are commands: no root folder here bears their names.
    ...(lines === undefined
      ? {}
      : { input: { lines: fromLines(lines), isTerminal: false }, pathExists: () => Promise.resolve(false) }),
    loginName: () => 'olga',
    cwd: () => cwd,
    homeDir: () => userHome,
    ...over,
  };
  return { ctx, d, out, err, cwd, userHome, home };
}

function fromLines(lines: readonly string[]): AsyncIterable<string> {
  let i = 0;
  let done = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (done || i >= lines.length) return Promise.resolve({ done: true as const, value: undefined });
        const index = i;
        i += 1;
        return Promise.resolve({ done: false as const, value: present(lines[index], `lines[${String(index)}]`) });
      },
      return: () => {
        done = true;
        return Promise.resolve({ done: true as const, value: undefined });
      },
    }),
  };
}

/** The space's refusal status, and the idle bound a silent space is given up after, in ms. */
const SPACE_REFUSED = 400;
const SPACE_IDLE_MS = 50;

describe('file= on a single message (R1, A1)', () => {
  it('repeats: two files attach in one upload, posted with the upload id; file=~/x expands to the home folder', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    await writeFile(join(t.userHome, 'x'), 'XX');
    expect(await runCli(['channel=lab', 'file=a.txt', 'file=~/x', 'message=two files'], t.ctx)).toBe(EXIT.ok);
    expect(t.d.uploads).toHaveLength(1);
    const upload = present(t.d.uploads[0], 't.d.uploads[0]');
    expect(upload.manifest).toEqual([
      { name: 'a.txt', size: 1, sha256: sha('A') },
      { name: 'x', size: 2, sha256: sha('XX') },
    ]);
    expect(upload.bytes.toString()).toBe('AXX');
    expect(upload.query).toBe('?channel=lab&user=olga');
    expect(t.d.conversations).toEqual([
      { user: 'olga', channel: 'lab', message: 'two files', attachments: 'u'.repeat(32) },
    ]);
    // Its addressee looked up first, before anything is uploaded (team-default-recipient R3, R5): no team online, so
    // to everyone.
    expect(t.d.order).toEqual([
      'GET /v1/telemetry',
      'POST /v1/channel/space',
      'POST /v1/channel/files',
      'POST /v1/conversations',
    ]);
  });

  it('file= with --interactive is a usage error: ✗ and USAGE, exit 2', async () => {
    const t = await setup();
    expect(await runCli(['--interactive', 'file=a.txt'], t.ctx)).toBe(EXIT.usage);
    expect(t.err.join('')).toBe(
      `✗ file= is for a single message: in --interactive, a path in a line attaches its file\n\n${USAGE}`,
    );
  });

  it('in a session, /quit is a command and /watch on <path> attaches nothing: commands are decided first', async () => {
    const t0 = await setup();
    await writeFile(join(t0.cwd, 'a.txt'), 'A');
    const t = await setup({ cwd: () => t0.cwd }, [`/watch on ${join(t0.cwd, 'a.txt')}`, '/quit', 'never read']);
    expect(await runCli(['--interactive', 'channel=lab'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(['unknown command /watch; type /quit to leave\n']);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([]);
  });

  it("a single command's message=/tmp/a.txt attaches nothing: the path rule is a line's", async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    expect(await runCli(['channel=lab', `message=${join(t.cwd, 'a.txt')}`], t.ctx)).toBe(EXIT.ok);
    expect(t.d.order).toEqual(['GET /v1/telemetry', 'POST /v1/conversations']);
    expect(t.d.conversations[0]).not.toHaveProperty('attachments');
  });

  it('a message whose addressee is ambiguous is refused before its file= is uploaded: exit 2, nothing sent (R5)', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    const agent = (handle: string, team: string, teamEntry: string, entry: boolean) => ({
      handle,
      recipe: handle.replace(/-\d+$/, ''),
      team,
      teamEntry,
      entry,
      model: 'm',
      deliveries: 0,
      modelCalls: 0,
      lastModelCallMs: null,
      modelCallsInFlight: 0,
      lastError: null,
    });
    t.d.agents = [agent('director-1', 'image_generation', 'director', true), agent('lead-1', 'duo', 'lead', true)];
    expect(await runCli(['channel=lab', 'file=a.txt', 'message=x'], t.ctx)).toBe(EXIT.usage);
    expect([t.err, t.d.order, t.d.conversations]).toEqual([
      [
        '✗ the message names no agent and channel lab has more than one it could mean: choose one of to=director-1, to=lead-1, to=everyone\n',
      ],
      [
        'GET /v1/telemetry',
        'stderr ✗ the message names no agent and channel lab has more than one it could mean: choose one of to=director-1, to=lead-1, to=everyone',
      ],
      [],
    ]);
  });
});

describe('what cannot attach (R2, R11; A2)', () => {
  async function refusals(t: Awaited<ReturnType<typeof setup>>) {
    const fifo = join(t.cwd, 'fifo');
    execFileSync('mkfifo', [fifo]);
    const socketPath = join(t.cwd, 's.sock');
    const server = createServer();
    await listenAt(server, socketPath);
    await mkdir(join(t.userHome, '.ssh'));
    await writeFile(join(t.userHome, '.ssh', 'id_ed25519'), 'secret');
    await writeFile(join(t.cwd, '.ENV'), 'secret');
    await mkdir(join(t.cwd, 'dir'));
    return {
      close: () => server.close(),
      paths: [
        ['./missing.txt', 'no such file'],
        ['./dir', 'a directory, not a file'],
        ['./fifo', 'not a regular file'],
        ['./s.sock', 'not a regular file'],
        ['~/.ssh/id_ed25519', 'on the credential deny list (a path component .ssh)'],
        ['./.ENV', 'on the credential deny list (a file named .env)'],
      ] as const,
    };
  }

  it('each file= refuses the whole message, ✗ <path>: <rule>, exit 1, nothing sent', async () => {
    const t = await setup();
    const r = await refusals(t);
    try {
      for (const [path, rule] of r.paths) {
        t.err.length = 0;
        expect(await runCli(['channel=lab', `file=${path}`, 'message=x'], t.ctx), path).toBe(EXIT.failed);
        expect(t.err, path).toEqual([`✗ ${path}: ${rule}\n`]);
      }
      expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([]);
    } finally {
      r.close();
    }
  });

  // src/cli/files.ts's own coverage (licence-agreement step 2's fixes): a file named twice, more files than a message
  // takes, a refusal after a file was opened, and an upload answer naming a file the CLI may not name.
  it('a file named twice by file= is attached once', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    expect(await runCli(['channel=lab', 'file=a.txt', 'file=./a.txt', 'message=twice'], t.ctx)).toBe(EXIT.ok);
    expect(t.d.uploads.map((u) => [u.manifest, u.bytes.toString()])).toEqual([
      [[{ name: 'a.txt', size: 1, sha256: sha('A') }], 'A'],
    ]);
    // Dropped without a word: one upload, and the message posted with it (the unit-test review's R2-ASR-001, R2-MCK-003).
    expect([t.err, t.d.order, t.d.conversations]).toEqual([
      [],
      ['GET /v1/telemetry', 'POST /v1/channel/space', 'POST /v1/channel/files', 'POST /v1/conversations'],
      [{ user: 'olga', channel: 'lab', message: 'twice', attachments: 'u'.repeat(32) }],
    ]);
  });

  it('eleven files by file=: ✗ naming the eleventh, more than 10 files, exit 1, nothing sent', async () => {
    const t = await setup();
    const names = Array.from({ length: 11 }, (_, i) => `f${String(i)}.txt`);
    for (const name of names) await writeFile(join(t.cwd, name), name);
    expect(await runCli(['channel=lab', ...names.map((n) => `file=${n}`), 'message=many'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(['✗ f10.txt: more than 10 files\n']);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([]);
  });

  it('a file= refused after another was read: ✗ naming it, exit 1, nothing sent', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    expect(await runCli(['channel=lab', 'file=a.txt', 'file=./missing.txt', 'message=x'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(['✗ ./missing.txt: no such file\n']);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([]);
  });

  it('an upload answered with a path outside its upload folder fails the message, nothing posted', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    const answered = { name: 'a.txt', size: 1, sha256: sha('A'), path: '/channel/elsewhere/a.txt' };
    t.d.uploadAnswer = () => json(200, { upload: 'u'.repeat(32), files: [answered] });
    const failure = await runCli(['channel=lab', 'file=a.txt', 'message=x'], t.ctx).catch((e: unknown) => e);
    expect(failure).toStrictEqual(
      new Error(`the daemon answered an upload with a file it may not name: ${JSON.stringify(answered)}`),
    );
    expect([t.err, t.d.order, t.d.conversations]).toEqual([
      [],
      ['GET /v1/telemetry', 'POST /v1/channel/space', 'POST /v1/channel/files'],
      [],
    ]);
  });

  it('the same paths as words of an interactive line: ⚠ not attached each, the line posted as typed with no attachment', async () => {
    const t0 = await setup();
    const r = await refusals(t0);
    // A missing path or a folder is a word like any other in a line (rule 7): no warning for those two.
    const named = r.paths.filter(([p]) => !['./missing.txt', './dir'].includes(p));
    const line = `look at ./missing.txt ./dir ${named.map(([p]) => p).join(' ')} please`;
    const run = await setup({ cwd: () => t0.cwd, homeDir: () => t0.userHome }, [line]);
    try {
      expect(await runCli(['--interactive', 'channel=lab'], run.ctx)).toBe(EXIT.ok);
      expect(run.err).toEqual(named.map(([p, rule]) => `⚠ not attached ${p}: ${rule}\n`));
      expect(run.d.conversations).toEqual([{ user: 'olga', channel: 'lab', message: line }]);
      expect(run.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([
        'GET /v1/telemetry',
        'POST /v1/conversations',
      ]);
    } finally {
      r.close();
    }
  });

  it("a file that would take the space past 1,000 entries by space_ready's usage: file= refused; a line's word not attached, the line posted", async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    t.d.space = [{ type: 'space_ready', channel: 'lab', bytes: 0, entries: 999, cloudAgents: [] }];
    expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(["✗ ./a.txt: channel lab's file space would hold more than 1,000 entries\n"]);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual(['GET /v1/telemetry', 'POST /v1/channel/space']);

    const i = await setup({ cwd: () => t.cwd }, ['see ./a.txt']);
    i.d.space = t.d.space;
    expect(await runCli(['--interactive', 'channel=lab'], i.ctx)).toBe(EXIT.ok);
    expect(i.err).toEqual(["⚠ not attached ./a.txt: channel lab's file space would hold more than 1,000 entries\n"]);
    expect(i.d.conversations).toEqual([{ user: 'olga', channel: 'lab', message: 'see ./a.txt' }]);
  });

  // docs/plans/film-crew.md R32: space_ready's bounds are the space's own ceilings, which an allowance raises.
  it('checks a file against the bounds space_ready reports, not the defaults: admitted into a space an allowance raised, and refused past the raised figure, naming it', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    const bounds = { bytes: 3_523_400_000, entries: 3_828, fileBytes: 25_000_000, returnMs: 20_000 };
    // 999 entries and 256,000,000 bytes: past both defaults with one more file, inside the raised bounds.
    t.d.space = [{ type: 'space_ready', channel: 'lab', bytes: 256_000_000, entries: 999, cloudAgents: [], bounds }];
    expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], t.ctx)).toBe(EXIT.ok);
    expect(t.err).toEqual([]);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual([
      'GET /v1/telemetry',
      'POST /v1/channel/space',
      'POST /v1/channel/files',
      'POST /v1/conversations',
    ]);

    const entries = await setup({ cwd: () => t.cwd });
    entries.d.space = [{ type: 'space_ready', channel: 'lab', bytes: 0, entries: 3_827, cloudAgents: [], bounds }];
    expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], entries.ctx)).toBe(EXIT.failed);
    expect(entries.err).toEqual(["✗ ./a.txt: channel lab's file space would hold more than 3,828 entries\n"]);

    const bytes = await setup({ cwd: () => t.cwd });
    bytes.d.space = [
      { type: 'space_ready', channel: 'lab', bytes: 3_523_400_000, entries: 0, cloudAgents: [], bounds },
    ];
    expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], bytes.ctx)).toBe(EXIT.failed);
    expect(bytes.err).toEqual(["✗ ./a.txt: channel lab's file space would hold more than 3,523,400,000 bytes\n"]);
  });

  it.each([
    [413, 'space_entries', 'the space would hold 1001 entries, over its bound of 1000'],
    [429, 'too_many_uploads', 'channel lab holds 100 uploads no message has used'],
  ])(
    'the daemon answering the upload %i: ✗ upload to channel lab: <status> <rule>; nothing posted; a session reads on',
    async (status, reason, error) => {
      const t = await setup();
      await writeFile(join(t.cwd, 'a.txt'), 'A');
      t.d.uploadAnswer = () => json(status, { error, reason });
      expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], t.ctx)).toBe(EXIT.failed);
      expect(t.err).toEqual([`✗ upload to channel lab: ${String(status)} ${reason}: ${error}\n`]);
      expect(t.d.conversations).toEqual([]);

      const i = await setup({ cwd: () => t.cwd }, ['see ./a.txt', 'and then hello']);
      i.d.uploadAnswer = t.d.uploadAnswer;
      expect(await runCli(['--interactive', 'channel=lab'], i.ctx)).toBe(EXIT.failed);
      expect(i.err).toEqual([`✗ upload to channel lab: ${String(status)} ${reason}: ${error}\n`]);
      expect(i.d.conversations).toEqual([{ user: 'olga', channel: 'lab', message: 'and then hello' }]);
    },
  );

  it('the upload carries its bound, grown by its bytes at half a megabyte a second (2026-12-07): no answer within it, ✗ upload to channel lab: no answer in <bound>, exit 1, nothing posted', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    const asked = Promise.withResolvers<undefined>();
    const ctx: CliContext = {
      ...t.ctx,
      timing: { ...t.ctx.timing, uploadAnswerMs: 100 },
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        // The fake daemon never answers the upload: only the CLI's own bound ends it, by aborting the request.
        if (requestUrl(input).includes('/v1/channel/files') && init?.method === 'POST') {
          asked.resolve(undefined);
          return new Promise<Response>((_, reject) =>
            init.signal?.addEventListener('abort', () => {
              reject(present(init.signal, 'init.signal').reason as Error);
            }),
          );
        }
        return t.d.fetch.fetch(input, init);
      },
    };
    // The bound is AbortSignal.timeout's (src/shared/abort.ts), which fake timers do not move: the upload's — the one
    // asked for 101 ms — is a signal the test fires once the upload is waiting, never waited out (the unit-test
    // review's R2-LAT-002). Every other bound is the real one, and none is reached.
    const bound = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeouts = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === 101 ? bound.signal : realTimeout(ms)));
    // The bounds the real CLI runs with (completion review, finding 7: this asserted the test's own context): the
    // constants, and the context this process's CLI is given passing them — read from the context cliContext builds
    // (src/cli/process-context.ts; until 2026-11-05 main.ts held it, ran on import, and its source text was read).
    const { UPLOAD_ANSWER_MS, DOWNLOAD_IDLE_MS } = await import('../../src/cli/files.js');
    expect([UPLOAD_ANSWER_MS, DOWNLOAD_IDLE_MS]).toEqual([260_000, 30_000]);
    const built = await mkdtemp(join(tmpdir(), 'asha-cli-built-'));
    await writeFile(join(built, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    await mkdir(join(built, 'dist'));
    await writeFile(join(built, 'dist', 'main.js'), 'export {};\n');
    const { timing } = cliContext(
      process,
      { self: join(built, 'dist', 'main.js'), root: built },
      { spawn, execFile, isatty },
    );
    expect([timing.uploadAnswerMs, timing.downloadIdleMs]).toEqual([260_000, 30_000]);
    try {
      const running = runCli(['channel=lab', 'file=./a.txt', 'message=x'], ctx);
      await asked.promise;
      // 100 ms, and a.txt's one byte at half a megabyte a second: a millisecond more.
      expect([timeouts.mock.calls.filter(([ms]) => ms === 101), t.err]).toEqual([[[101]], []]);
      bound.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      expect(await running).toBe(EXIT.failed);
    } finally {
      timeouts.mockRestore();
    }
    expect(t.err).toEqual(['✗ upload to channel lab: no answer in 0.101 s\n']);
    expect(t.d.conversations).toEqual([]);
  });

  it('the file space refused, closed before ready, or silent past the idle bound: its line, exit 1, nothing uploaded or posted', async () => {
    /**
     * Each space request whole: its URL, method, headers and body — the channel the message is for (the unit-test
     * review of step 3, R1-MCK-007), sent with the daemon's credential (round 2's R2-MCK-004).
     */
    const spaceRequests: unknown[] = [];
    const silent = (init: RequestInit | undefined) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => {
          reject(present(init.signal, 'init.signal').reason as Error);
        }),
      );
    const answers: ((init: RequestInit | undefined) => Promise<Response>)[] = [
      () => Promise.resolve(json(SPACE_REFUSED, { error: 'bad' })),
      () => Promise.resolve(sse([{ type: 'phase', phase: 'space', detail: 'measuring' }])),
    ];
    /** A message with a file, its space answered by `answer`; `asked` settles once the space is asked for. */
    const start = async (answer: (init: RequestInit | undefined) => Promise<Response>) => {
      const t = await setup();
      await writeFile(join(t.cwd, 'a.txt'), 'A');
      const asked = Promise.withResolvers<undefined>();
      const ctx: CliContext = {
        ...t.ctx,
        timing: { ...t.ctx.timing, streamIdleMs: SPACE_IDLE_MS },
        fetch: (input, init) => {
          if (!requestUrl(input).endsWith('/v1/channel/space')) return t.d.fetch.fetch(input, init);
          const sent = present(init, 'init');
          spaceRequests.push([requestUrl(input), sent.method, sent.headers, JSON.parse(sent.body as string)]);
          asked.resolve(undefined);
          return answer(init);
        },
      };
      return { t, asked: asked.promise, running: runCli(['channel=lab', 'file=a.txt', 'message=x'], ctx) };
    };
    const outcomes: unknown[] = [];
    for (const answer of answers) {
      const { t, running } = await start(answer);
      // The order holds each request but the space's, and each stderr line: nothing uploaded, nothing posted.
      outcomes.push([await running, t.err, t.d.order]);
    }
    // The silent space: its idle bound moved on a fake clock, not waited out (R1-LAT-001). It is armed before the space
    // is asked for, so the clock is faked first; nothing ends one millisecond short of the bound.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { t, asked, running } = await start(silent);
      let code: number | undefined;
      void running.then((exit) => (code = exit));
      await asked;
      await vi.advanceTimersByTimeAsync(SPACE_IDLE_MS - 1);
      const before = [code, [...t.err]];
      await vi.advanceTimersByTimeAsync(1);
      outcomes.push([await running, t.err, t.d.order, before]);
    } finally {
      vi.useRealTimers();
    }
    const spaceRequest = [
      'http://127.0.0.1:4321/v1/channel/space',
      'POST',
      { 'content-type': 'application/json', authorization: `Bearer ${CREDENTIAL}` },
      { channel: 'lab' },
    ];
    expect([outcomes, spaceRequests]).toEqual([
      [
        [
          EXIT.failed,
          ['✗ the daemon refused the file space of channel lab: HTTP 400: {"error":"bad"}\n'],
          ['GET /v1/telemetry', 'stderr ✗ the daemon refused the file space of channel lab: HTTP 400: {"error":"bad"}'],
        ],
        [
          EXIT.failed,
          ["✗ the daemon closed the file space's stream before it was ready; see its log\n"],
          ['GET /v1/telemetry', "stderr ✗ the daemon closed the file space's stream before it was ready; see its log"],
        ],
        [
          EXIT.failed,
          ['✗ no word from the daemon for 50 ms; see its log\n'],
          ['GET /v1/telemetry', 'stderr ✗ no word from the daemon for 50 ms; see its log'],
          [undefined, []],
        ],
      ],
      [spaceRequest, spaceRequest, spaceRequest],
    ]);
  });

  it('the file space interrupted by Ctrl-C ends the session, saying nothing; a space that fails outright is thrown', async () => {
    // The space's own abort (idleAbort's outer signal, src/cli/idle-abort.ts): Ctrl-C while the space is asked for.
    const t0 = await setup();
    await writeFile(join(t0.cwd, 'a.txt'), 'A');
    const asked = Promise.withResolvers<undefined>();
    let interrupt: (() => void) | undefined;
    const i = await setup({ cwd: () => t0.cwd }, ['see ./a.txt', 'never read']);
    const interrupted: CliContext = {
      ...i.ctx,
      interrupt: () => new Promise<void>((resolve) => (interrupt = resolve)),
      fetch: (input, init) => {
        if (!requestUrl(input).endsWith('/v1/channel/space')) return i.d.fetch.fetch(input, init);
        asked.resolve(undefined);
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => {
            reject(present(init.signal, 'init.signal').reason as Error);
          }),
        );
      },
    };
    const running = runCli(['--interactive', 'channel=lab'], interrupted);
    await asked.promise;
    present(interrupt, 'the session listening for Ctrl-C')();
    const session = [await running, i.err, i.d.conversations];
    // Neither an interrupt nor the space's silence: the fetch's own failure, thrown.
    const failing: CliContext = {
      ...t0.ctx,
      fetch: (input, init) =>
        requestUrl(input).endsWith('/v1/channel/space')
          ? Promise.reject(new TypeError('fetch failed'))
          : t0.d.fetch.fetch(input, init),
    };
    const thrown = await runCli(['channel=lab', 'file=./a.txt', 'message=x'], failing).then(
      (code) => code,
      (error: unknown) => error,
    );
    expect([session, thrown, t0.err, t0.d.conversations]).toEqual([
      [EXIT.interrupted, [], []],
      new TypeError('fetch failed'),
      [],
      [],
    ]);
  });

  it("a file of 20,000,000 bytes is uploaded with the CLI's added memory below 20,000,000 bytes", async () => {
    const t = await setup();
    t.d.sampleMemory = true;
    await writeFile(join(t.cwd, 'big.bin'), Buffer.alloc(20_000_000, 7));
    collect();
    const before = process.memoryUsage().arrayBuffers;
    expect(await runCli(['channel=lab', 'file=./big.bin', 'message=x'], t.ctx)).toBe(EXIT.ok);
    expect(present(t.d.uploads[0], 't.d.uploads[0]').manifest).toEqual([
      { name: 'big.bin', size: 20_000_000, sha256: sha(Buffer.alloc(20_000_000, 7)) },
    ]);
    const peak = Math.max(...t.d.memory) - before;
    expect(t.d.memory.length).toBeGreaterThan(10);
    expect(peak).toBeLessThan(20_000_000);
  });
});

describe('the attached line and the cloud warning (R7, R8; A5, A10)', () => {
  it('the attached line only with --verbose; the line sent exactly as typed, with the file attached (A10)', async () => {
    for (const verbose of [true, false]) {
      const t0 = await setup();
      await writeFile(join(t0.cwd, 'fixture.txt'), 'fixture');
      const line = `${join(t0.cwd, 'fixture.txt')} what is this?`;
      const t = await setup({ cwd: () => t0.cwd }, [line]);
      expect(await runCli(['--interactive', 'channel=lab', ...(verbose ? ['--verbose'] : [])], t.ctx)).toBe(EXIT.ok);
      expect(t.d.conversations).toEqual([{ user: 'olga', channel: 'lab', message: line, attachments: 'u'.repeat(32) }]);
      const attached = t.err.filter((l) => l.startsWith('attached '));
      expect(attached).toEqual(
        verbose
          ? [`attached ${join(t0.cwd, 'fixture.txt')} as /channel/upload-0123456789abcdef/fixture.txt (7 bytes)\n`]
          : [],
      );
      if (!verbose) expect(t.err).toEqual([]);
    }
  });

  it('⚠ for each cloud-granted agent space_ready names, before the upload request', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    t.d.space = [
      { type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: ['cloudy-1', 'web-researcher'] },
    ];
    expect(await runCli(['channel=lab', 'recipe=web-researcher', 'file=./a.txt', 'message=x'], t.ctx)).toBe(EXIT.ok);
    // recipe= names the addressee, so nothing is looked up (team-default-recipient R3).
    expect(t.d.order).toEqual([
      'POST /v1/channel/space',
      'stderr ⚠ cloudy-1 is cloud-granted: files on channel lab may leave this machine',
      'stderr ⚠ web-researcher is cloud-granted: files on channel lab may leave this machine',
      'POST /v1/channel/files',
      'POST /v1/conversations',
    ]);
    expect(t.d.spaceRequests).toEqual([{ channel: 'lab', recipe: 'web-researcher' }]);
  });

  it('a launch streaming launched with exposesFiles prints the warning; without it, nothing', async () => {
    const t = await setup();
    t.d.launch = [
      {
        type: 'launched',
        agent: { handle: 'cloudy-1', channel: 'lab', recipe: 'cloudy', image: 'x' },
        exposesFiles: true,
      },
    ];
    expect(await runCli(['--launch', 'recipe=cloudy', 'channel=lab'], t.ctx)).toBe(EXIT.ok);
    expect(t.err).toEqual(['⚠ cloudy-1 is cloud-granted: files on channel lab may leave this machine\n']);
    const u = await setup();
    u.d.launch = [{ type: 'launched', agent: { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'x' } }];
    expect(await runCli(['--launch', 'recipe=hello-world', 'channel=lab'], u.ctx)).toBe(EXIT.ok);
    expect(u.err).toEqual([]);
  });

  it('the space route ending in error: ✗, nothing uploaded, nothing posted', async () => {
    const t = await setup();
    await writeFile(join(t.cwd, 'a.txt'), 'A');
    t.d.space = [{ type: 'error', reason: 'bad_request', detail: 'no agent on channel lab to read the file' }];
    expect(await runCli(['channel=lab', 'file=./a.txt', 'message=x'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(['✗ bad_request: no agent on channel lab to read the file\n']);
    expect(t.d.order.filter((o) => !o.startsWith('stderr'))).toEqual(['GET /v1/telemetry', 'POST /v1/channel/space']);
  });
});

describe('returned files saved (R12a, R13; A6)', () => {
  const mode = async (p: string) => ((await stat(p)).mode & 0o777).toString(8);

  it('saved as asha-files/<channel>/<name>, 0644, byte-identical, its file: line after the reply; a second is -2; a link at the name is never written through', async () => {
    const t = await setup();
    const content = Buffer.from('the result\n');
    serveFile(t.d, 'out.txt', content);
    expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.ok);
    expect(t.out).toEqual(['Here you are.\n', `file: asha-files/lab/out.txt (11 bytes, sha256 ${sha(content)})\n`]);
    const saved = join(t.cwd, 'asha-files', 'lab', 'out.txt');
    expect(await readFile(saved)).toEqual(content);
    expect(await mode(saved)).toBe('644');
    expect(await readdir(join(t.cwd, 'asha-files', 'lab'))).toEqual(['out.txt']);

    t.out.length = 0;
    expect(await runCli(['channel=lab', 'message=again'], t.ctx)).toBe(EXIT.ok);
    expect(t.out.at(-1)).toBe(`file: asha-files/lab/out-2.txt (11 bytes, sha256 ${sha(content)})\n`);

    // A link already at the next name: the file is saved as -3, and the link's target is untouched.
    const target = join(t.userHome, 'target.txt');
    await writeFile(target, 'keep me');
    await symlink(target, join(t.cwd, 'asha-files', 'lab', 'out-3.txt'));
    t.out.length = 0;
    expect(await runCli(['channel=lab', 'message=third'], t.ctx)).toBe(EXIT.ok);
    expect(t.out.at(-1)).toBe(`file: asha-files/lab/out-4.txt (11 bytes, sha256 ${sha(content)})\n`);
    expect(await readFile(target, 'utf8')).toBe('keep me');
    expect((await readdir(join(t.cwd, 'asha-files', 'lab'))).sort(byCodeUnit)).toEqual([
      'out-2.txt',
      'out-3.txt',
      'out-4.txt',
      'out.txt',
    ]);
  });

  it('a returned name of 255 bytes saves, and so does a second of that name, trimmed to fit its -2 (completion review, findings 3 and 12)', async () => {
    const t = await setup();
    const long = `${'n'.repeat(251)}.txt`;
    const content = Buffer.from('long\n');
    serveFile(t.d, long, content);
    expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.ok);
    expect(t.err).toEqual([]);
    expect(await readFile(join(t.cwd, 'asha-files', 'lab', long))).toEqual(content);
    t.out.length = 0;
    expect(await runCli(['channel=lab', 'message=again'], t.ctx)).toBe(EXIT.ok);
    const second = `${'n'.repeat(249)}-2.txt`;
    expect(Buffer.byteLength(second)).toBe(255);
    expect(t.out.at(-1)).toBe(`file: asha-files/lab/${second} (5 bytes, sha256 ${sha(content)})\n`);
    expect((await readdir(join(t.cwd, 'asha-files', 'lab'))).sort(byCodeUnit)).toEqual([second, long].sort(byCodeUnit));
  });

  it('a save folder that is a link, and a name the daemon sends as ../x or .x: refused, nothing written', async () => {
    const t = await setup();
    await symlink(t.userHome, join(t.cwd, 'asha-files'));
    serveFile(t.d, 'out.txt', Buffer.from('x'));
    expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual([
      `✗ file out.txt: ${join(t.cwd, 'asha-files')} exists and is not a folder (a link or a file): files are never saved through it\n`,
    ]);
    expect(await readdir(t.userHome)).toEqual([]);

    for (const name of ['../x', '.x']) {
      const u = await setup();
      serveFile(u.d, name, Buffer.from('x'));
      expect(await runCli(['channel=lab', 'message=go'], u.ctx)).toBe(EXIT.failed);
      expect(u.err[0]).toMatch(new RegExp(`^✗ file ${name.replace('.', '\\.')}: `));
      await expect(lstat(join(u.cwd, 'asha-files'))).rejects.toThrow('ENOENT');
    }
  });

  it('a download that ends short, and one that stalls past its bound: ✗, exit 1, no partial file left', async () => {
    const t = await setup();
    const file = serveFile(t.d, 'out.txt', Buffer.from('0123456789'));
    // Five bytes, then the connection is cut (a stream errored in the same pull drops what it queued: two pulls).
    let pulls = 0;
    t.d.served.set(
      file.id,
      () =>
        new Response(
          new ReadableStream({
            pull: (c) => {
              if (pulls++ === 0) c.enqueue(new TextEncoder().encode('01234'));
              else c.error(new TypeError('terminated'));
            },
          }),
          { status: 200 },
        ),
    );
    expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual(['✗ file out.txt: the download was cut short after 5 of 10 bytes (terminated)\n']);
    expect(await readdir(join(t.cwd, 'asha-files', 'lab'))).toEqual([]);

    // The stall: three bytes, then nothing. Its idle bound moved on a fake clock, not waited out (the unit-test review's
    // R2-LAT-002). The body is pulled only when the CLI reads (highWaterMark 0), so its second pull — `stalled` — comes
    // after the CLI took the three bytes and re-armed its bound; nothing ends one millisecond short of it.
    const s = await setup();
    const stalledFile = serveFile(s.d, 'out.txt', Buffer.from('0123456789'));
    const stalled = Promise.withResolvers<undefined>();
    let stallPulls = 0;
    const stallCtx: CliContext = {
      ...s.ctx,
      timing: { ...s.ctx.timing, downloadIdleMs: 100 },
      fetch: (input, init) => {
        if (!requestUrl(input).endsWith(`/v1/channel/files/${stalledFile.id}`)) return s.d.fetch.fetch(input, init);
        const body = new ReadableStream<Uint8Array>(
          {
            pull: (c) => {
              stallPulls += 1;
              if (stallPulls === 1) {
                c.enqueue(new TextEncoder().encode('012'));
                return;
              }
              stalled.resolve(undefined);
              return new Promise<void>((resolve) =>
                init?.signal?.addEventListener('abort', () => {
                  c.error(present(init.signal, 'init.signal').reason);
                  resolve();
                }),
              );
            },
          },
          { highWaterMark: 0 },
        );
        return Promise.resolve(new Response(body, { status: 200 }));
      },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let code: number | undefined;
      const running = runCli(['channel=lab', 'message=go'], stallCtx);
      void running.then((exit) => (code = exit));
      await stalled.promise;
      await vi.advanceTimersByTimeAsync(99);
      const before = [code, [...s.err]];
      await vi.advanceTimersByTimeAsync(1);
      expect([await running, before, stallPulls]).toEqual([EXIT.failed, [undefined, []], 2]);
    } finally {
      vi.useRealTimers();
    }
    expect(s.err).toEqual(['✗ file out.txt: no bytes for 0.1 s\n']);
    expect(await readdir(join(s.cwd, 'asha-files', 'lab'))).toEqual([]);
  });

  it.each([
    [
      'answered HTTP 500',
      (d: FakeDaemon, file: ReturnedFile) => {
        d.served.set(file.id, () => json(500, { error: 'gone' }));
      },
      {},
      'the daemon answered HTTP 500: {"error":"gone"}',
    ],
    ['more bytes than the reply named', () => undefined, { size: 4 }, 'more than its 4 bytes arrived'],
    ['fewer bytes, the stream ending whole', () => undefined, { size: 12 }, '10 bytes arrived, not 12'],
    [
      'named by an id that is not one',
      () => undefined,
      { id: 'not-an-id' },
      'the daemon named it by an id that is not one',
    ],
  ] as const)(
    'a download %s: ✗ file out.txt: <rule>, exit 1, no file saved',
    async (_l, serve, over: Partial<ReturnedFile>, rule) => {
      const t = await setup();
      const file = serveFile(t.d, 'out.txt', Buffer.from('0123456789'), over);
      serve(t.d, file);
      expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.failed);
      expect(t.err).toEqual([`✗ file out.txt: ${rule}\n`]);
      expect(
        await readdir(join(t.cwd, 'asha-files', 'lab')).catch((e: unknown) => (e as { code: string }).code),
      ).toEqual(over.id === undefined ? [] : 'ENOENT');
      // The message posted, then its file asked for — never one named by an id that is not one (R2-MCK-003).
      expect([t.d.conversations, t.d.order]).toEqual([
        [{ user: 'olga', channel: 'lab', message: 'go' }],
        [
          'GET /v1/telemetry',
          'POST /v1/conversations',
          ...(over.id === undefined ? [`GET /v1/channel/files/${file.id}`] : []),
          `stderr ✗ file out.txt: ${rule}`,
        ],
      ]);
    },
  );

  it('a save folder that cannot be made — the working folder gone — fails with its mkdir error, nothing saved', async () => {
    const t = await setup();
    const gone = join(t.cwd, 'gone');
    serveFile(t.d, 'out.txt', Buffer.from('0123456789'));
    const failure = await runCli(['channel=lab', 'message=go'], { ...t.ctx, cwd: () => gone }).catch((e: unknown) => e);
    // fs.mkdir's own error, rethrown as it is (the unit-test review's R2-ASR-003): its class, message and errno fields.
    expect([failure instanceof Error, failure]).toStrictEqual([
      true,
      Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${join(gone, 'asha-files')}'`), {
        errno: -2,
        code: 'ENOENT',
        syscall: 'mkdir',
        path: join(gone, 'asha-files'),
      }),
    ]);
    expect([t.out, t.err, t.d.order, t.d.conversations, await readdir(t.cwd)]).toEqual([
      ['Here you are.\n'],
      [],
      ['GET /v1/telemetry', 'POST /v1/conversations'],
      [{ user: 'olga', channel: 'lab', message: 'go' }],
      [],
    ]);
  });

  it("bytes that differ from the reply's sha256: ✗ naming both, no file saved", async () => {
    const t = await setup();
    serveFile(t.d, 'out.txt', Buffer.from('0123456789'), { sha256: 'f'.repeat(64) });
    expect(await runCli(['channel=lab', 'message=go'], t.ctx)).toBe(EXIT.failed);
    expect(t.err).toEqual([
      `✗ file out.txt: its sha256 is ${sha('0123456789')}, not the ${'f'.repeat(64)} the reply named\n`,
    ]);
    expect(await readdir(join(t.cwd, 'asha-files', 'lab'))).toEqual([]);
  });

  it("a session with /watch on saves its own conversation's file, printing file: after the view has printed the reply", async () => {
    const t = await setup({}, ['/watch on', 'go']);
    t.d.watch = [{ type: 'watching', channel: 'lab', agents: ['hewo-1'] }];
    const file = serveFile(t.d, 'out.txt', Buffer.from('abc'));
    expect(await runCli(['--interactive', 'channel=lab'], t.ctx)).toBe(EXIT.ok);
    expect(t.out.join('')).toBe(
      `» reply from hewo-1:\n00:00:00Z [m1] output hewo-1 → olga: Here you are.\n  file out.txt (3 bytes, sha256 ${file.sha256})\nfile: asha-files/lab/out.txt (3 bytes, sha256 ${file.sha256})\n`,
    );
    expect(await readFile(join(t.cwd, 'asha-files', 'lab', 'out.txt'), 'utf8')).toBe('abc');
  });

  it("--watch prints each returned file's name, size and sha256, and saves nothing", async () => {
    // Ctrl-C once the stream's last event, m3, has printed — never on a clock (the unit-test review's R2-LAT-001): the
    // watch is interrupted on the event the test waits for, and a file line printed wrong or not at all still ends it.
    let interrupt: Parameters<CliContext['shutdownSignals']>[0] | undefined;
    const printed: string[] = [];
    const t = await setup({
      shutdownSignals: (handler) => {
        interrupt = handler;
        return () => undefined;
      },
      stdout: (text) => {
        printed.push(text);
        if (text.includes('[m3]')) present(interrupt, 'the watch subscribed to Ctrl-C')('SIGINT');
      },
    });
    const file: ReturnedFile = { id: 'a'.repeat(32), name: 'out.txt', size: 3, sha256: sha('abc') };
    t.d.watch = [
      { type: 'watching', channel: 'lab', agents: ['hewo-1'] },
      {
        type: 'message',
        message: msg({ id: 'm2', from: 'hewo-1', to: 'olga', kind: 'output', text: 'Here.', files: [file] }),
      },
      { type: 'message', message: msg({ id: 'm3', conversation: 'm3', text: 'Bye.' }) },
    ];
    expect(await runCli(['--watch', 'channel=lab'], t.ctx)).toBe(EXIT.ok);
    expect([printed.join(''), t.err, t.d.order]).toEqual([
      `00:00:00Z [m1] output hewo-1 → olga: Here.\n  file out.txt (3 bytes, sha256 ${sha('abc')})\n00:00:00Z [m3] input olga → all agents: Bye.\n`,
      [],
      ['GET /v1/channel'],
    ]);
    await expect(lstat(join(t.cwd, 'asha-files'))).rejects.toThrow('ENOENT');
  });
});
