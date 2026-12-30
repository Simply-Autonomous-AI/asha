// Chat's world (docs/plans/chat.md 6.8; part 3 tasks, T21; R172, R175): the real daemon on a tree of its own holding the
// real Chat application, its page built by the real bundler (tools/apps/bundle.mts) from modules/app_chat, its team and
// recipe as modules/chat has them, and its image; the agent a real `node` process (tests/helpers/child-process-runtime.ts)
// started by a small entry of the world's own that calls the image's `runChat({ workspace })`, so that it can be killed at
// any moment as a container is. The model is a loopback server of the world's own speaking llama.cpp's stream
// (tests/helpers/llama-stream.ts), named for the recipe's model, or for every rung of the ladder it names (a ladder of the
// repository's own shape, its rungs' catalogue entries, and a record of the world's own that its rungs have passed); or,
// for the studio's case with the real model alone (`ChatWorld.make(…, { realModels })`, T25), the daemon's own model server
// and model store as production composes them, which serve the rung the daemon chooses with the real llama-server from the
// weights already in `realModels` (no download: a missing file is the store's refusal). The search is the `tavily` module installed under its own
// id and tool names, each of its containers answered by the world in T1's forms, so that no name the loop reads differs
// (the brief's 8.2). Between the agent and the daemon stands a loopback relay of the world's own, which passes every
// request on and holds one a test names (the post of a reply, its acknowledgement): the stops of a message's last stages
// are then events the test waits for, never a time it sleeps. Nothing reaches beyond the loopback; nothing of the real home
// is read or written.
//
// The per-user erase container (`--reset-state … user=`) is the image's own erase mode run as a process over the saved
// `/workspace` the daemon restores into it, each file with the mode its tar entry gives, and copied back with each file's
// mode as it then is, as `docker cp` copies in and out (the brief's 8.3, R197).
//
// `close()` leaves nothing behind: the daemon stopped, every child gone, every server closed and every folder removed.

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { sentNote } from '../../images/chat/src/answer.js';
import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { containerTimeZone, hostResolvedTimeZone } from '../../src/daemon/agents/time-zone.js';
import { productionDependencies, type DaemonDependencies, type RunningDaemon } from '../../src/daemon/compose.js';
import type { OneShotRun, OneShotSpec } from '../../src/daemon/container-runtime/index.js';
import { Definitions, ladderRungModels } from '../../src/daemon/definitions/index.js';
import { entryIdentity } from '../../src/daemon/definitions/ladders.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import type { PortalFolders } from '../../src/daemon/portal/index.js';
import { JsonLinesLogger, type Logger } from '../../src/daemon/log.js';
import { present } from '../../src/shared/assert-present.js';
import { sha256Hex, writeEvalRecord } from '../../src/shared/eval-record.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths, type HarnessPaths } from '../../src/shared/paths.js';
import { AGENT_CHAT_TIMEOUT_MS, type StateListResponse } from '../../src/shared/protocol.js';
import { TAR_BLOCK, headerFor, tarDirectory } from '../../src/shared/tar-write.js';
import { bundleApps, type BundleRecord } from '../../tools/apps/bundle.mjs';
import type { BuiltAgents } from './agent-process-build.js';
import { Frames, isRecord, until, type Answer, type AppKey } from './apps-world.js';
import { startDaemon } from './agreed-daemon.js';
import { ChildProcessRuntime } from './child-process-runtime.js';
import {
  FAKE_VM,
  FakeAttached,
  FakeModelServer,
  FakeStore,
  NO_DATASET_HOST,
  REAL_PROCESSES,
  REAL_STATE,
  TEST_LIFETIME,
  fixtureRoot,
} from './daemon-fakes.js';
import { ManualSchedule, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger } from './fakes.js';
import { llamaChunks, sseText, type StreamScript } from './llama-stream.js';
import { installedModule, storeSecrets } from './modules.js';
import { portalStub } from './portal-folders.js';
import type { PutApp } from './test-apps.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const run = promisify(execFile);
/** The most the page's compile may take: a few seconds on an idle machine. */
const PAGE_COMPILE_MS = 120_000;
/** The image, its team, its member and its application, as modules/chat and modules/app_chat name them. */
const CHAT_IMAGE = 'chat';
const CHAT_TEAM = 'chat';
const APP_MODULE = 'app_chat';
/** The recipe of Chat in the repository, by its parts. */
const RECIPE_PATH = ['modules', CHAT_TEAM, 'chat.json'] as const;
/**
 * The version line the world's ladder record names: older than any machine's. The daemon reads the `llama-server --version` of
 * the host the test runs on (0.5.0 on a Mac, 0.7.0 on the studio), and a rung that passed with a newer one than the machine's is
 * refused (R7); with an older, the machine's is said to be newer and the launch goes on.
 */
const WORLD_LLAMA_SERVER = 'version: 0.1.0 (build 1, commit 0)';
/** The memory the world's ladder record says it ran on. */
const WORLD_MEMORY_GIB = 128;
/** A git commit's length in hex. */
const COMMIT_LENGTH = 40;
/** The search module the recipe grants (`tavily/search`, `tavily/extract`), installed under its own id. */
const SEARCH_MODULE = 'tavily';
const SEARCH_SECRET = 'TAVILY_API_KEY';
/** The search's budget in US dollars, under the cap its manifest's approval names: a conversation, a day, a month. */
const SEARCH_BUDGET = ['conversation=1', 'day=5', 'month=20'] as const;
/** The daemon's heartbeat and chat bound in a test, as the other integration tests give them. */
const HEARTBEAT_MS = 1_000;
const CHAT_TIMEOUT_MS = 5_000;
const HTTP_OK = 200;
const BAD_GATEWAY = 502;
/** How long a probe of a closed port waits for its refusal. */
const PROBE_MS = 2_000;
/** The size of a credential, in bytes, as the daemon makes its own. */
const CREDENTIAL_BYTES = 32;
/** A tar header's mode field: 8 bytes of octal at 100. */
const MODE_AT = 100;
const MODE_LENGTH = 8;
const NAME_LENGTH = 100;
const SIZE_AT = 124;
const SIZE_LENGTH = 12;
const TYPE_AT = 156;
const PREFIX_AT = 345;
const PREFIX_LENGTH = 155;
const EXECUTABLE_BITS = 0o111;
/** A tar ends with two empty blocks. */
const END_BLOCKS = 2;

// ---------------------------------------------------------------------------------------------------------------------
// The scripted model

/** One message of a model request, as the daemon's gateway sends it on. */
interface ModelTurnSent {
  readonly role: string;
  readonly content: string | null;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly { readonly function: { readonly name: string; readonly arguments: string } }[];
}

/** A model request the scripted model was sent. */
export interface ModelRequest {
  readonly messages: readonly ModelTurnSent[];
  readonly tools?: readonly { readonly function: { readonly name: string } }[];
}

/** One tool call a scripted answer asks for. */
export interface ScriptedCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/**
 * What the scripted model does with one request: answers it whole (its words, its calls), or holds it: the stream is
 * opened, `first` (when given) is sent as its first words, and nothing more comes until the world closes.
 */
export type ModelPlan =
  | { readonly content?: string; readonly calls?: readonly ScriptedCall[] }
  | { readonly hold: { readonly first?: string } };

/** How many chunks a held stream sends when it has first words: the opening one and those words. */
const OPENING_AND_FIRST = 2;
/** The usage every scripted answer ends with. */
const SCRIPTED_USAGE = { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } };

/** The stream of a whole scripted answer: its words as one fragment, each call's arguments in two. */
function scriptOf(plan: { readonly content?: string; readonly calls?: readonly ScriptedCall[] }): StreamScript {
  return {
    content: plan.content === undefined || plan.content === '' ? [] : [plan.content],
    toolCalls: (plan.calls ?? []).map((call) => {
      const text = JSON.stringify(call.arguments);
      const half = Math.ceil(text.length / 2);
      return { id: call.id, name: call.name, fragments: [text.slice(0, half), text.slice(half)] };
    }),
    usage: SCRIPTED_USAGE,
  };
}

/** When each request reached the scripted model: the loop's note on it names a minute at or before this one. */
const receivedAt = new WeakMap<ModelRequest, number>();
/** The zone the daemon gives an agent (src/daemon/agents/time-zone.ts), computed as the daemon computes it: the note names it. */
export const AGENT_ZONE = containerTimeZone(hostResolvedTimeZone()).zone;
/**
 * The zone a test's browser sends with a message (chat-vera R3: the page sends `Intl`'s zone, and a test browser has the
 * host's): a message sent from the page carries it, and the note is then said in it, as the person's.
 */
export const PAGE_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const MINUTE_MS = 60_000;
/** How many minutes before its request a message may have been sent: a start that holds it, a slow page. */
const NOTE_WINDOW_MINUTES = 15;

/**
 * The person's words in `content`, their newest turn as the loop sent it at `came` (ms): the loop puts a note after them
 * (images/chat/src/answer.ts, `sentNote`: when they were sent, by the server's clock in its zone, or in the person's zone when
 * the message carries one), so the note is held to be exactly the one `sentNote` writes in the agents' zone, or in the
 * browser's as the person's (`PAGE_ZONE`), for a minute of the window before `came`, and is taken off; a turn without it, or
 * with any other words, throws.
 */
export function withoutSentNote(content: string, came: number): string {
  const minute = Math.floor(came / MINUTE_MS) * MINUTE_MS;
  for (let back = 0; back <= NOTE_WINDOW_MINUTES; back += 1) {
    const at = new Date(minute - back * MINUTE_MS);
    // The server's note when the message carries no zone; the person's, in the browser's zone, when the page sent one.
    for (const written of [sentNote(at, AGENT_ZONE), sentNote(at, AGENT_ZONE, PAGE_ZONE)]) {
      const note = `\n\n${written}`;
      if (content.endsWith(note)) return content.slice(0, content.length - note.length);
    }
  }
  throw new Error(
    `the person's newest turn does not end with the loop's note of when it was sent (${AGENT_ZONE}, or the person's ` +
      `${PAGE_ZONE}, within ` +
      `${String(NOTE_WINDOW_MINUTES)} minutes before the request): ${JSON.stringify(content.slice(-160))}`,
  );
}

/** The words of the last turn the person wrote in a request, as they wrote them: the loop's note checked and taken off. */
export function lastUserText(request: ModelRequest): string {
  const turn = request.messages.findLast((each) => each.role === 'user');
  const content = present(turn?.content ?? undefined, 'a user turn in the model request');
  return withoutSentNote(content, present(receivedAt.get(request), 'when the request reached the scripted model'));
}

/** The scripted model's answer when a test gives none: one sentence that quotes what the person last wrote. */
const echoTurn = (request: ModelRequest): ModelPlan => ({ content: `You wrote: ${lastUserText(request)}` });

/** A loopback model server speaking llama.cpp's stream (`llamaChunks`), its every request kept and each answered by `plan`. */
export class ScriptedModel {
  readonly requests: ModelRequest[] = [];
  /** How many held streams have sent what they send before they hang. */
  heldOpen = 0;
  /** Decides each request's answer; `index` counts from 0 across the world. */
  plan: (request: ModelRequest, index: number) => ModelPlan = echoTurn;
  private readonly server: Server;
  private readonly holds: ServerResponse[] = [];

  private constructor() {
    this.server = createServer((req, res) => {
      this.serve(req, res);
    });
  }

  static async start(): Promise<ScriptedModel> {
    const model = new ScriptedModel();
    await new Promise<void>((done) => model.server.listen(0, '127.0.0.1', done));
    return model;
  }

  get url(): string {
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  private serve(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      // The daemon's prompt store asks llama-server's own routes, which no case scripts: answered as modules.test.ts does.
      if (req.url === '/tokenize' || req.url === '/completion') {
        res.writeHead(HTTP_OK, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url === '/tokenize' ? { tokens: [1] } : { content: ' x' }));
        return;
      }
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest;
      const index = this.requests.length;
      receivedAt.set(request, Date.now());
      this.requests.push(request);
      let plan: ModelPlan;
      try {
        plan = this.plan(request, index);
      } catch (error) {
        // A script that cannot answer is the test's mistake: the agent is told 500, and the test's wait names it.
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error) }));
        return;
      }
      res.writeHead(HTTP_OK, { 'content-type': 'text/event-stream' });
      if ('hold' in plan) {
        this.holds.push(res);
        const first = plan.hold.first;
        // The opening chunk and the first words, without the end: the stream stays open, as a model's mid-answer is.
        const opening = llamaChunks({ content: first === undefined ? [] : [first], done: false });
        res.write(sseText(opening.slice(0, first === undefined ? 1 : OPENING_AND_FIRST)), () => {
          this.heldOpen += 1;
        });
        return;
      }
      res.end(sseText(llamaChunks(scriptOf(plan))));
    });
  }

  /** Writes `text` on the `n`-th held stream (from 0) as more of the answer's words, and keeps the stream open. */
  emit(n: number, text: string): void {
    const res = present(this.holds[n], `held stream ${String(n)}`);
    // The one chunk that carries the words: the opening chunk before it and the end after it are not sent.
    res.write(sseText(llamaChunks({ content: [text], done: false }).slice(1, 2)));
  }

  /**
   * Ends the `n`-th held stream (from 0) with `plan`'s words and calls, as the rest of the model's answer: the chunks
   * after the opening one.
   */
  release(n: number, plan: { readonly content?: string; readonly calls?: readonly ScriptedCall[] }): void {
    const res = present(this.holds[n], `held stream ${String(n)}`);
    res.end(sseText(llamaChunks(scriptOf(plan)).slice(1)));
  }
  /** Waits until the model has been sent `count` requests. */
  async sent(count: number, what = `${String(count)} model requests`): Promise<void> {
    await until(what, () => (this.requests.length >= count ? true : undefined));
  }

  async close(): Promise<void> {
    this.holds.forEach((res) => res.destroy());
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The scripted search

/** One call the search module was given: its tool (`search`, `extract`) and arguments. */
interface SearchCall {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** A search's result in T1's form: `{query, results: [{title, url, content}]}`. */
export function searchResult(query: string, urls: readonly string[]): unknown {
  return {
    query,
    results: urls.map((url, n) => ({ title: `Result ${String(n + 1)} for ${query}`, url, content: `About ${query}.` })),
  };
}

/** A read's result in T1's form: `{pages: [{url, text}], failed: []}`. */
export function extractResult(urls: readonly string[], text: (url: string) => string): unknown {
  return { pages: urls.map((url) => ({ url, text: text(url) })), failed: [] };
}

/**
 * The search module's containers, answered by the world: each call is kept and answered by `answer` (its result, or
 * `'hold'`: answered only when the case calls `release`), in the module's framing (FakeAttached).
 */
class ScriptedSearch {
  readonly calls: SearchCall[] = [];
  answer: (call: SearchCall) => unknown = (call) =>
    call.tool === 'search'
      ? searchResult(String(call.arguments['query']), ['https://one.example/a'])
      : extractResult(call.arguments['urls'] as string[], (url) => `The page at ${url}.`);
  /** What answers each call `answer` held, in the order held: a held call is in progress until the case lets it go. */
  private readonly holds: ((result: unknown) => void)[] = [];

  /** Waits until the search has held `count` calls (from 0), so that a case answers a call the agent has reached. */
  async held(count: number, what = `${String(count)} held search calls`): Promise<void> {
    await until(what, () => (this.holds.length >= count ? true : undefined));
  }

  /** Answers the `n`-th held call (from 0) with `result`, as the module would have: a held call left so stops no team. */
  release(n: number, result: unknown): void {
    present(this.holds[n], `held search call ${String(n)}`)(result);
  }

  /** Answers `container`'s request lines when it is one of the search module's. */
  attach(container: FakeAttached): void {
    if (container.spec.labels['asha.module'] !== SEARCH_MODULE) return;
    container.onLine = (line) => {
      const request = JSON.parse(line) as Record<string, unknown>;
      const call: SearchCall = {
        tool: String(request['tool']),
        arguments: (request['arguments'] ?? {}) as Record<string, unknown>,
      };
      this.calls.push(call);
      const result = this.answer(call);
      if (result === 'hold') {
        this.holds.push((later) => {
          container.respond({ id: request['id'], ok: true, result: later });
        });
        return;
      }
      queueMicrotask(() => {
        container.respond({ id: request['id'], ok: true, result });
      });
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The relay between the agent and the daemon

/** A request of the agent to the daemon, as the relay saw it. */
export interface Relayed {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/**
 * Passes each request of the agent on to the daemon and its answer back, streamed both ways; a request `hold` names is
 * kept and never passed on (the agent that made it is killed by the test), and is answered nothing.
 */
export class AgentRelay {
  readonly seen: Relayed[] = [];
  readonly held: Relayed[] = [];
  /** Each request passed on, with the status the daemon answered it with. */
  readonly answered: { readonly request: Relayed; readonly status: number }[] = [];
  /** Whether to keep a request instead of passing it on. */
  hold: (request: Relayed) => boolean = () => false;
  /** The daemon's address, set at each start. */
  target = '';
  private readonly server: Server;
  private readonly waiting = new Map<Relayed, () => void>();

  private constructor() {
    this.server = createServer((req, res) => {
      this.take(req, res);
    });
  }

  static async start(): Promise<AgentRelay> {
    const relay = new AgentRelay();
    await new Promise<void>((done) => relay.server.listen(0, '127.0.0.1', done));
    return relay;
  }

  get url(): string {
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  private take(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const seen: Relayed = { method: req.method ?? 'GET', path: req.url ?? '/', body: body.toString('utf8') };
      this.seen.push(seen);
      if (!this.hold(seen)) {
        this.pass(req, res, body, seen);
        return;
      }
      this.held.push(seen);
      this.waiting.set(seen, () => {
        this.pass(req, res, body, seen);
      });
    });
  }

  private pass(req: IncomingMessage, res: ServerResponse, body: Buffer, seen: Relayed): void {
    const target = new URL(this.target);
    const upstream = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host },
      },
      (answer) => {
        this.answered.push({ request: seen, status: answer.statusCode ?? 0 });
        res.writeHead(answer.statusCode ?? BAD_GATEWAY, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.destroy();
    });
    res.on('close', () => {
      upstream.destroy();
    });
    upstream.end(body);
  }

  /** Passes a held request on after all, as if it had only been slow. */
  release(request: Relayed): void {
    const pass = present(this.waiting.get(request), 'a held request');
    this.waiting.delete(request);
    pass();
  }

  /** Passes on every request still held, and holds none from now on: a test that is ending lets what it left waiting go. */
  releaseAll(): void {
    this.hold = () => false;
    [...this.waiting.keys()].forEach((request) => {
      this.release(request);
    });
  }

  /** Waits for a request that `matches` to be held, the `from`-th held (from 0) or a later one. */
  async holding(what: string, matches: (request: Relayed) => boolean, from = 0): Promise<Relayed> {
    return until(`the relay to hold ${what}`, () => this.held.slice(from).find(matches));
  }

  /** Waits for the daemon's answer to a request that `matches`, its `n`-th (from 0): its status. */
  async answerOf(what: string, matches: (request: Relayed) => boolean, n = 0): Promise<number> {
    return until(
      `the daemon to answer ${what}`,
      () => this.answered.filter((each) => matches(each.request))[n]?.status,
    );
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tars as the per-user erase container copies them

/** One file of a tar, by its path under the tar's root: its bytes and whether its mode is executable. */
export interface TarFileEntry {
  readonly path: string;
  readonly bytes: Buffer;
  readonly executable: boolean;
}

function field(header: Buffer, at: number, length: number): string {
  const text = header.subarray(at, at + length).toString('utf8');
  const nul = text.indexOf('\0');
  return nul === -1 ? text : text.slice(0, nul);
}

/** The plain files of a ustar archive (directories skipped), each with its mode's executable bit. */
export function tarFiles(archive: Buffer): TarFileEntry[] {
  const files: TarFileEntry[] = [];
  for (let at = 0; at + TAR_BLOCK <= archive.length;) {
    const header = archive.subarray(at, at + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const prefix = field(header, PREFIX_AT, PREFIX_LENGTH);
    const name = (prefix === '' ? '' : `${prefix}/`) + field(header, 0, NAME_LENGTH);
    const size = Number.parseInt(field(header, SIZE_AT, SIZE_LENGTH).trim() || '0', 8);
    const mode = Number.parseInt(field(header, MODE_AT, MODE_LENGTH).trim() || '0', 8);
    const type = field(header, TYPE_AT, 1);
    if (type === '0' || type === '')
      files.push({
        path: name,
        bytes: Buffer.from(archive.subarray(at + TAR_BLOCK, at + TAR_BLOCK + size)),
        executable: (mode & EXECUTABLE_BITS) !== 0,
      });
    else if (type !== '5')
      throw new Error(`tarFiles: ${name} is of type ${type}, which a saved /workspace has none of`);
    at += TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return files;
}

/** Extracts a tar's files into `folder`, each file with the mode its entry gives (0755 or 0644), as `docker cp` in does. */
function extractWithModes(archive: Buffer, folder: string): void {
  for (const file of tarFiles(archive)) {
    const target = join(folder, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.bytes);
    chmodSync(target, file.executable ? 0o755 : 0o644);
  }
}

/** `root` of `folder` as `docker cp <c>:/<root> -` gives it: each file with its mode as it is now. */
function tarWithModes(root: string, folder: string): Buffer {
  const parts: Buffer[] = [tarDirectory(root, 1)];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).toSorted(byCodeUnit)) {
      const path = join(dir, entry);
      const name = `${root}/${relative(folder, path)}`;
      const stat = statSync(path);
      if (stat.isDirectory()) {
        parts.push(tarDirectory(name, 1));
        walk(path);
        continue;
      }
      const bytes = readFileSync(path);
      const kind = (stat.mode & EXECUTABLE_BITS) === 0 ? 'file' : 'executable';
      parts.push(present(headerFor(name, kind, bytes.length, 1), `a tar header for ${name}`));
      parts.push(bytes, Buffer.alloc((TAR_BLOCK - (bytes.length % TAR_BLOCK)) % TAR_BLOCK));
    }
  };
  walk(folder);
  parts.push(Buffer.alloc(END_BLOCKS * TAR_BLOCK));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------------------------------
// The tree

/**
 * The apps project's output for Chat's page, as `tsc -p tsconfig.apps.json` writes it to dist/apps-build (the step before
 * the bundler in `npm run build`), compiled into `buildDir`: the kit, the shell and modules/app_chat/src, and what they
 * import. Fails with tsc's own words when the page does not compile.
 */
async function compilePage(buildDir: string, scratch: string): Promise<void> {
  const project = join(scratch, 'tsconfig.apps.json');
  await writeFile(
    project,
    JSON.stringify({
      extends: join(ROOT, 'tsconfig.apps.json'),
      compilerOptions: { outDir: buildDir, rootDir: ROOT, noEmit: false },
      include: [
        join(ROOT, 'src', 'app-kit', '**', '*.ts'),
        join(ROOT, 'src', 'app-shell', '**', '*.ts'),
        join(ROOT, 'modules', APP_MODULE, 'src', '**', '*.ts'),
      ],
    }),
  );
  await run(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', project], {
    cwd: ROOT,
    timeout: PAGE_COMPILE_MS,
    killSignal: 'SIGKILL',
  });
}

/**
 * Puts Chat in `root`, a daemon fixture tree: the application's module folder as the tree has it, its bundle built by the
 * real bundler into the tree's own dist/apps, the team and recipe of modules/chat in the pack's place (teams/chat), the
 * image's Dockerfile and manifest with the stand-in the daemon stages, and the recipe's model in the catalogue.
 */
async function putChat(
  root: string,
  scratch: string,
): Promise<{ readonly put: PutApp; readonly bundle: BundleRecord }> {
  await cp(join(ROOT, 'modules', APP_MODULE), join(root, 'modules', APP_MODULE), { recursive: true });
  const buildDir = join(root, 'dist', 'apps-build');
  await compilePage(buildDir, scratch);
  const bundles = bundleApps({ root, buildDir, outDir: join(root, 'dist', 'apps') });
  const bundle = present(bundles[0], "Chat's bundle");
  if (bundles.length !== 1) throw new Error(`the tree bundled ${String(bundles.length)} applications, not Chat alone`);
  for (const name of ['team.json', 'chat.json'])
    await cp(join(ROOT, 'modules', CHAT_TEAM, name), join(root, 'teams', CHAT_TEAM, name));
  for (const name of ['Dockerfile', 'image.json'])
    await cp(join(ROOT, 'images', CHAT_IMAGE, name), join(root, 'images', CHAT_IMAGE, name));
  await mkdir(join(root, 'dist', 'images', CHAT_IMAGE, 'src'), { recursive: true });
  await writeFile(join(root, 'dist', 'images', CHAT_IMAGE, 'src', 'main.js'), '// agent\n');
  for (const model of await modelsOfRecipe(ROOT)) {
    await cp(join(ROOT, 'catalogue', `${model}.json`), join(root, 'catalogue', `${model}.json`));
  }
  await putLadder(root);
  const manifest = JSON.parse(await readFile(join(ROOT, 'modules', APP_MODULE, 'module.json'), 'utf8')) as {
    application: { slug: string; api: { member: string } };
  };
  return {
    put: {
      slug: manifest.application.slug,
      id: APP_MODULE,
      team: CHAT_TEAM,
      member: manifest.application.api.member,
      image: CHAT_IMAGE,
    },
    bundle,
  };
}

/** What a recipe says of its model: one model, or the id of the ladder that gives it. */
interface RecipeModel {
  readonly model?: string;
  readonly modelLadder?: string;
}

/** The models the recipe of Chat runs in the tree `root`: the one it names, or every rung of the ladder it names (R2). */
async function modelsOfRecipe(root: string): Promise<readonly string[]> {
  const recipe = JSON.parse(await readFile(join(root, ...RECIPE_PATH), 'utf8')) as RecipeModel;
  if (recipe.model !== undefined) return [recipe.model];
  if (recipe.modelLadder === undefined) throw new Error('the recipe of Chat names neither a model nor a model ladder');
  return ladderRungModels([root], recipe.modelLadder);
}

/**
 * The ladder the fixture recipe names (R2), when it names one: the repository's own file of that id, with its rungs' entries
 * in the fixture's catalogue, its eval a folder of the world's own with one case, and each rung's record written by the shared
 * writer over that eval, every case passed; a rung the source's ladder holds as a candidate (`passed: null`) stays one, so the
 * world's ladder qualifies exactly the rungs the repository's does. `source` is the tree it is read from (the repository's
 * own; a test's fixture). The repository's real ladder holds Chat to the comparison's bars and binds its
 * record to the files of `evals/chat`; the world proves none of that (the tests of the pack and of the comparison do), it needs
 * a ladder the daemon's own load accepts, so that the daemon chooses a rung as it does for a person.
 */
export async function putLadder(root: string, source = ROOT): Promise<void> {
  const recipe = JSON.parse(await readFile(join(source, ...RECIPE_PATH), 'utf8')) as RecipeModel;
  if (recipe.modelLadder === undefined) return;
  const real = JSON.parse(await readFile(join(source, 'ladders', `${recipe.modelLadder}.json`), 'utf8')) as {
    readonly id: string;
    readonly description: string;
    readonly eval: string;
    readonly minContextSize: number;
    readonly rungs: readonly { readonly model: string; readonly passed: unknown }[];
  };
  await mkdir(join(root, real.eval), { recursive: true });
  await writeFile(
    join(root, real.eval, 'eval.json'),
    JSON.stringify({ recipes: [`teams/${CHAT_TEAM}/chat.json`], cases: 1, repeats: 1 }),
  );
  const definitions = new Definitions(root);
  const rungs = await Promise.all(
    real.rungs.map(async ({ model, passed }) => {
      if (passed === null) return { model, passed: null };
      const entry = await definitions.chatModel(model);
      const written = await writeEvalRecord({
        root,
        evalPath: real.eval,
        entry: await entryIdentity({ file: join(root, 'catalogue', `${model}.json`), entry }),
        llamaServer: WORLD_LLAMA_SERVER,
        machine: { memoryGiB: WORLD_MEMORY_GIB, colimaGiB: 0 },
        tree: { commit: 'a'.repeat(COMMIT_LENGTH), dirty: false },
        allowDirty: false,
        ranAt: new Date(),
        runs: [{ case: 'world', repeat: 1, passed: true, ms: 1 }],
      });
      return { model, passed: { file: relative(root, written.file), sha256: sha256Hex(await readFile(written.file)) } };
    }),
  );
  await mkdir(join(root, 'ladders'), { recursive: true });
  await writeFile(
    join(root, 'ladders', `${real.id}.json`),
    JSON.stringify({
      id: real.id,
      description: real.description,
      eval: real.eval,
      evalRuns: 1,
      minContextSize: real.minContextSize,
      rungs,
    }),
  );
}

/** The search module as installed: the tree's own manifest of `tavily`, its files a stand-in the world's containers never run. */
async function installSearch(home: string, setUp: boolean): Promise<void> {
  const manifest = JSON.parse(await readFile(join(ROOT, 'modules', SEARCH_MODULE, 'module.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  await installedModule(home, manifest, {
    'index.mjs': '// answered by tests/helpers/chat-world.ts\n',
    'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}\n',
  });
  // A world whose web search is not set up (docs/plans/chat.md, "Capabilities") has the module and no key: the page sets it.
  if (setUp) await storeSecrets(home, SEARCH_MODULE, [SEARCH_SECRET]);
}

/** The entry a container of Chat runs: the image's runChat over the container's folder, its temp folder and the relay. */
function entryText(
  run: string,
  options: { readonly workspace: string; readonly temp: string; readonly relay?: string },
) {
  return [
    '// Written by tests/helpers/chat-world.ts: Chat as one call over this folder (R172, R175).',
    `process.env.TMPDIR = ${JSON.stringify(options.temp)};`,
    ...(options.relay === undefined ? [] : [`process.env.ASHA_URL = ${JSON.stringify(options.relay)};`]),
    `const { runChat } = await import(${JSON.stringify(pathToFileURL(run).href)});`,
    `await runChat({ workspace: ${JSON.stringify(options.workspace)} });`,
    '',
  ].join('\n');
}

/** Every file under `dir` that holds `needle`, by its path. */
export async function filesHolding(dir: string, needle: string | Buffer): Promise<string[]> {
  const found: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      // A folder removed while the walk ran (a generation replaced) holds nothing any more.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) {
          let bytes: Buffer;
          try {
            bytes = await readFile(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
          if (bytes.includes(needle)) found.push(path);
        }
      }),
    );
  };
  await walk(dir);
  return found.toSorted(byCodeUnit);
}

// ---------------------------------------------------------------------------------------------------------------------
// The world

/** Chat's world: its daemon not yet started by `make`. */
export class ChatWorld {
  readonly home: string;
  readonly root: string;
  readonly paths: HarnessPaths;
  readonly runtime: ChildProcessRuntime;
  readonly model: ScriptedModel;
  readonly search = new ScriptedSearch();
  readonly relay: AgentRelay;
  /** The application's facts, as AppsWorld's `app()` gives a fixture's. */
  readonly chat: PutApp;
  /** What the bundler wrote for the page. */
  readonly bundle: BundleRecord;
  readonly logger = new RecordingLogger();
  timers = new ManualSchedule();
  /** The relay's credential of the cloud (not AgentRelay): the one that may state another person than this Mac's login. */
  readonly cloud = randomBytes(CREDENTIAL_BYTES).toString('hex');
  /** Every folder an erase container was run in, searched as the agent's folders are. */
  readonly eraseFolders: string[] = [];
  private daemon: RunningDaemon | undefined;
  private control = '';
  private lastPort: number | undefined;
  private readonly open = new Set<Frames>();
  private searchEnabled = false;
  private readonly scratch: string;
  /** The folders of the page's own stylesheet and logo: the repository's, for a browser; a stub, for a test that loads no page. */
  private readonly portal: PortalFolders | undefined;
  /** The compiled image's run.js, which every entry imports. */
  private readonly runFile: string;
  /** The models folder of the real model server and store, for the studio's case with the real model; undefined, the scripted model. */
  private readonly realModels: string | undefined;
  /** Whether the search is set up at the start, a key stored and the module enabled, as every case but web search's has it. */
  private readonly searchSetUp: boolean;

  private constructor(parts: {
    readonly home: string;
    readonly root: string;
    readonly scratch: string;
    readonly runFile: string;
    readonly runtime: ChildProcessRuntime;
    readonly model: ScriptedModel;
    readonly relay: AgentRelay;
    readonly chat: PutApp;
    readonly bundle: BundleRecord;
    readonly portal: PortalFolders | undefined;
    readonly realModels: string | undefined;
    readonly searchSetUp: boolean;
  }) {
    this.home = parts.home;
    this.realModels = parts.realModels;
    this.searchSetUp = parts.searchSetUp;
    this.portal = parts.portal;
    this.root = parts.root;
    this.scratch = parts.scratch;
    this.runFile = parts.runFile;
    this.paths = harnessPaths({
      ASHA_HOME: parts.home,
      ...(parts.realModels === undefined ? {} : { ASHA_MODELS_DIR: parts.realModels }),
    });
    this.runtime = parts.runtime;
    this.model = parts.model;
    this.relay = parts.relay;
    this.chat = parts.chat;
    this.bundle = parts.bundle;
    const attached = this.runtime.onAttached;
    this.runtime.onAttached = (container) => {
      attached(container);
      this.search.attach(container);
    };
    this.runtime.onOneShot = (spec, memory, workspace) => this.eraseContainer(spec, memory, workspace);
    // The real reclaim, at a daemon's start and clean stop, removes the home's networks, the search's egress bridge among
    // them; the fake's removes nothing, so the next start's egress would be refused as taken. Here it removes them too.
    const reclaim = this.runtime.reclaim.bind(this.runtime);
    this.runtime.reclaim = () => {
      this.runtime.networks.clear();
      return reclaim();
    };
  }

  /**
   * A world holding Chat, its daemon not yet started; `agents` holds the image `chat` built (buildAgents). `portal` is the
   * folders of the page's own stylesheet and logo (`builtPortal()`): a browser test gives them, and a test that loads no
   * page leaves a stub. `realModels`, given on the studio alone, is a models folder already holding the weights of the recipe's
   * model: the daemon then serves it with its real model server and store (and gives the agent the bound of a real model
   * call), and the scripted model is never asked.
   */
  static async make(
    agents: BuiltAgents,
    portal?: PortalFolders,
    options: { readonly realModels?: string; readonly searchSetUp?: boolean } = {},
  ): Promise<ChatWorld> {
    const root = await fixtureRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-chat-world-'));
    const scratch = await mkdtemp(join(tmpdir(), 'asha-chat-scratch-'));
    const started: { model?: ScriptedModel; relay?: AgentRelay } = {};
    try {
      const { put, bundle } = await putChat(root, scratch);
      await installSearch(home, options.searchSetUp ?? true);
      started.model = await ScriptedModel.start();
      started.relay = await AgentRelay.start();
      const relay = started.relay;
      const run = join(dirname(agents.main(CHAT_IMAGE)), 'run.js');
      const runtime = await ChildProcessRuntime.make(agents, {
        entry: ({ folder, workspace }) => {
          const temp = join(folder, 'tmp');
          mkdirSync(temp, { recursive: true });
          const file = join(folder, 'entry.mjs');
          writeFileSync(file, entryText(run, { workspace, temp, relay: relay.url }));
          return file;
        },
      });
      return new ChatWorld({
        home,
        root,
        scratch,
        runFile: run,
        runtime,
        model: started.model,
        relay,
        chat: put,
        bundle,
        portal,
        realModels: options.realModels,
        searchSetUp: options.searchSetUp ?? true,
      });
    } catch (error) {
      await started.model?.close();
      await started.relay?.close();
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
      throw error;
    }
  }

  get port(): number {
    return present(this.daemon, 'a started daemon').port;
  }

  get base(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  /** The channel the application's team runs on. */
  get channel(): string {
    return `app-${this.chat.slug}`;
  }

  /**
   * Starts the daemon on the world's home and tree, its model the scripted one (or the real one, `realModels`), and waits
   * for its boot work to settle.
   */
  async start(): Promise<void> {
    if (this.daemon !== undefined) throw new Error('ChatWorld: the daemon is started already');
    this.timers = new ManualSchedule();
    const logger = this.fileLogger();
    const modelServer = new FakeModelServer('http://127.0.0.1:1');
    const recipe = JSON.parse(await readFile(join(this.root, 'teams', CHAT_TEAM, 'chat.json'), 'utf8')) as RecipeModel;
    // Every model the recipe may run, a rung of its ladder too, is the scripted one: the daemon chooses which it serves.
    const rungs =
      recipe.model === undefined
        ? await ladderRungModels([this.root], present(recipe.modelLadder, 'a ladder'))
        : [recipe.model];
    for (const model of rungs) modelServer.urlFor[model] = this.model.url;
    await mkdir(this.paths.logsDir, { recursive: true });
    this.daemon = await startDaemon({
      paths: this.paths,
      root: this.root,
      version: '0.0.0-test',
      build: 'test-build-1',
      pid: process.pid,
      logger,
      dependencies: {
        ...REAL_PROCESSES,
        datasetHost: NO_DATASET_HOST,
        runtime: this.runtime,
        ...this.models(modelServer, logger),
        ...REAL_STATE,
        ...FAKE_VM,
        fetch: globalThis.fetch,
        relayCredential: this.cloud,
      },
      heartbeatMs: HEARTBEAT_MS,
      chatTimeoutMs: this.realModels === undefined ? CHAT_TIMEOUT_MS : AGENT_CHAT_TIMEOUT_MS,
      schedule: this.timers.schedule,
      lifetime: TEST_LIFETIME,
      portal: this.portal ?? (await portalStub()),
    });
    this.lastPort = this.daemon.port;
    this.relay.target = this.base;
    await this.daemon.bootEnsured;
    this.control = (JSON.parse(await readFile(this.paths.daemonFile, 'utf8')) as { credential: string }).credential;
    if (this.searchEnabled || !this.searchSetUp) return;
    // The search is metered: a person enables it with a budget once, as `asha --enable-module` does, and it stays so.
    const enabled = await this.cli(['--enable-module', `id=${SEARCH_MODULE}`, ...SEARCH_BUDGET]);
    if (enabled.code !== EXIT.ok) throw new Error(`--enable-module id=${SEARCH_MODULE} failed: ${enabled.err}`);
    this.searchEnabled = true;
  }

  /**
   * The model server and store the daemon is given: the scripted model's `scripted` and a store that holds nothing, or, with
   * `realModels`, production's own (LlamaCppServer and the model store on the world's paths, its models folder
   * `realModels`), whose orphan sweep names this home's key file alone.
   */
  private models(
    scripted: FakeModelServer,
    logger: Logger,
  ): Pick<DaemonDependencies, 'modelServer' | 'store' | 'engineStore' | 'serveEngines'> {
    if (this.realModels === undefined) return { modelServer: scripted, store: new FakeStore() };
    const real = productionDependencies(this.paths, logger);
    return {
      modelServer: real.modelServer,
      store: real.store,
      ...(real.engineStore === undefined ? {} : { engineStore: real.engineStore }),
      ...(real.serveEngines === undefined ? {} : { serveEngines: real.serveEngines }),
    };
  }

  /** The daemon's log, kept and written to logs/daemon.jsonl under the home as the real daemon writes it. */
  private fileLogger(): Logger {
    const file = new JsonLinesLogger({
      file: join(this.paths.logsDir, 'daemon.jsonl'),
      echo: () => undefined,
      clock: () => new Date(),
    });
    return {
      info: (event, fields) => {
        this.logger.info(event, fields);
        file.info(event, fields);
      },
      warn: (event, fields) => {
        this.logger.warn(event, fields);
        file.warn(event, fields);
      },
      error: (event, fields) => {
        this.logger.error(event, fields);
        file.error(event, fields);
      },
    };
  }

  /** The daemon's stop, as `asha --stop` ends it: every team drained, then the server. */
  async stop(): Promise<void> {
    const daemon = present(this.daemon, 'a started daemon');
    await Promise.all([...this.open].map((frames) => frames.close()));
    this.open.clear();
    await daemon.stop();
    this.daemon = undefined;
  }

  /** Stops the daemon and starts a new one on the same home, tree and runtime. */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Leaves nothing behind; throws, naming what was left, after removing all it can. */
  async close(): Promise<void> {
    const left: string[] = [];
    // A case that failed while the relay held a request (a reply's save, a post, an ack) lets it go first: else the daemon's
    // stop would wait out its ack deadline for an agent waiting on the relay, and the failure would cost a minute.
    this.relay.releaseAll();
    try {
      if (this.daemon !== undefined) await this.stop();
    } catch (error) {
      left.push(`the daemon did not stop: ${String(error)}`);
    }
    await Promise.all([...this.open].map((frames) => frames.close()));
    const alive = this.runtime.names.filter((name) => this.runtime.alive(name));
    if (alive.length > 0) left.push(`processes alive: ${alive.join(', ')}`);
    await this.runtime.remove();
    await this.model.close();
    await this.relay.close();
    await removeStagedTree(this.home);
    for (const dir of [this.root, this.home, this.scratch]) await rm(dir, { recursive: true, force: true });
    if (this.lastPort !== undefined && (await accepts(this.lastPort)))
      left.push(`port ${String(this.lastPort)} still accepts`);
    if (left.length > 0) throw new Error(`ChatWorld left behind: ${left.join('; ')}`);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The agent

  /** The name of the container the daemon started last. */
  container(): string {
    return present(this.runtime.names.at(-1), 'a started container');
  }

  /** The running agent's `/workspace`, its folder of people's files. */
  workspace(): string {
    return present(this.runtime.runs.get(this.container()), 'the running container').workspace;
  }

  /** Kills the running agent outright, as a crash: no drain, no last checkpoint. */
  async kill(): Promise<void> {
    await this.runtime.signal(this.container(), 'SIGKILL');
  }

  /** The JSON lines the agent started last has written to its log file so far. */
  async agentLog(): Promise<Record<string, unknown>[]> {
    const name = this.container();
    const file = present(this.runtime.starts.find((spec) => spec.name === name)?.logFile, "the agent's log file");
    return (await readFile(file, 'utf8'))
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  /** Every folder the agent's processes had: each container's own (its /workspace, its temp folder) and each erase's. */
  agentFolders(): string[] {
    return [...new Set([...this.runtime.everStarted.map((run) => run.folder), ...this.eraseFolders])];
  }

  /** Every file under the home and the agent's folders that holds `needle`. */
  async everywhere(needle: string): Promise<string[]> {
    const found = await Promise.all([this.home, ...this.agentFolders()].map((dir) => filesHolding(dir, needle)));
    return found.flat().toSorted(byCodeUnit);
  }

  /** The per-user erase container: the image's own erase mode run over the saved /workspace, as `docker cp` copies it. */
  private async eraseContainer(
    spec: OneShotSpec,
    memory: Buffer,
    workspace: Buffer,
  ): Promise<{ readonly run: OneShotRun; readonly memoryAfter: Buffer; readonly workspaceAfter: Buffer }> {
    const folder = await mkdtemp(join(this.scratch, 'erase-'));
    this.eraseFolders.push(folder);
    const root = join(folder, 'workspace');
    await mkdir(root, { recursive: true });
    extractWithModes(workspace, folder);
    const entry = join(folder, 'entry.mjs');
    await writeFile(entry, entryText(this.runFile, { workspace: root, temp: folder }));
    const outcome = await new Promise<OneShotRun>((done, fail) => {
      const child = spawn(process.execPath, [entry, ...spec.args], { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.resume();
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done({ kind: 'timeout' });
      }, spec.timeoutMs);
      child.once('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out);
        done({
          kind: 'exited',
          code: code ?? 1,
          stdout: stdout.subarray(0, spec.maxStdoutBytes).toString('utf8'),
          overflow: stdout.length > spec.maxStdoutBytes,
        });
      });
    });
    return { run: outcome, memoryAfter: memory, workspaceAfter: tarWithModes('workspace', root) };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The daemon, as a page and a person speak to it

  /** Waits until the daemon lists no unsaved delivery of Chat's agent (`GET /v1/state`, `pending`). See AppsWorld.settled. */
  async settled(): Promise<void> {
    const identity = `${this.channel}/`;
    await until('the daemon to hold no unsaved delivery of Chat', async () => {
      const listed = (await (await this.controlFetch('/v1/state')).json()) as StateListResponse;
      return listed.pending.some((entry) => entry.identity.startsWith(identity)) ? undefined : true;
    });
  }

  /** The daemon's state listing (`GET /v1/state`). */
  async stateList(): Promise<StateListResponse> {
    return (await (await this.controlFetch('/v1/state')).json()) as StateListResponse;
  }

  /** A request with the control credential. */
  controlFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.control}`, ...(init.headers as Record<string, string> | undefined) },
    });
  }

  /** An application key for `user` (this Mac's login when none is given), got as a page's shell gets it. */
  async keyOf(user?: string): Promise<AppKey> {
    const asker = user === undefined ? this.control : this.cloud;
    const opened = await fetch(`${this.base}/v1/apps/open`, {
      method: 'POST',
      headers: { authorization: `Bearer ${asker}`, 'content-type': 'application/json' },
      body: JSON.stringify(user === undefined ? { app: this.chat.slug } : { app: this.chat.slug, user }),
    });
    const code = ((await opened.json()) as { code?: string }).code;
    if (opened.status !== HTTP_OK || code === undefined)
      throw new Error(`POST /v1/apps/open answered ${String(opened.status)}`);
    const traded = await fetch(`${this.base}/v1/apps/key`, {
      method: 'POST',
      headers: { authorization: `Bearer ${code}` },
    });
    const key = (await traded.json()) as { key?: string; user?: string };
    if (traded.status !== HTTP_OK || key.key === undefined || key.user === undefined)
      throw new Error(`POST /v1/apps/key answered ${String(traded.status)}`);
    return { secret: key.key, user: key.user };
  }

  /** One call of Chat's API, as the page's `host.api.request` makes it. */
  async call(
    key: AppKey,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { readonly query?: Readonly<Record<string, string>>; readonly body?: unknown } = {},
  ): Promise<Answer> {
    const query = options.query === undefined ? '' : `?${new URLSearchParams(options.query).toString()}`;
    const response = await fetch(`${this.base}/v1/apps/${this.chat.slug}/api${path}${query}`, {
      method,
      headers: {
        authorization: `Bearer ${key.secret}`,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
      daemons: response.headers.get('asha-failure') === '1',
      headers: response.headers,
    };
  }

  /** One stream of the API (`/updates`), opened as the page's `host.api.stream` opens it. */
  async stream(key: AppKey, path: string, after?: string): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/apps/${this.chat.slug}/api${path}`, {
      headers: { authorization: `Bearer ${key.secret}`, ...(after === undefined ? {} : { 'last-event-id': after }) },
      signal: abort.signal,
    });
    return this.track(Frames.open(response, abort));
  }

  /** A prompt sent as the page's `say` sends it: the conversation's stream. */
  async say(
    key: AppKey,
    options: {
      readonly message: string;
      readonly key: string;
      readonly thread?: string;
      readonly start?: true;
      /** Sent as given, whatever it is: a case of the daemon's check sends what no page would (chat-vera R3). */
      readonly timeZone?: unknown;
    },
  ): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/conversations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: this.channel,
        user: key.user,
        message: options.message,
        key: options.key,
        ...(options.thread === undefined ? {} : { thread: options.thread }),
        ...(options.start === undefined ? {} : { start: true }),
        ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
      }),
      signal: abort.signal,
    });
    return this.track(Frames.open(response, abort));
  }

  /** `POST /v1/apps/run`: the team started (or found up), the stream read to its end. */
  async run(key: AppKey): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/apps/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ app: this.chat.slug }),
      signal: abort.signal,
    });
    const frames = this.track(Frames.open(response, abort));
    await frames.end('the run stream to end');
    return frames;
  }

  /** `POST /v1/channel/stop` for Chat's channel: the stop read to its end. */
  async stopTeam(key: AppKey): Promise<Frames> {
    const abort = new AbortController();
    const response = await fetch(`${this.base}/v1/channel/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: this.channel, source: 'cli' }),
      signal: abort.signal,
    });
    const frames = this.track(Frames.open(response, abort));
    await frames.end('the stop stream to end');
    return frames;
  }

  /** `GET /v1/apps/run?app=`: the run as the key's person sees it. */
  async runState(key: AppKey): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const response = await fetch(`${this.base}/v1/apps/run?app=${this.chat.slug}`, {
      headers: { authorization: `Bearer ${key.secret}` },
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  /** Waits until Chat's team is not up, as the daemon's run state tells it. */
  async untilDown(key: AppKey): Promise<void> {
    await until('the team to be down', async () => {
      const run = (await this.runState(key)).body['run'];
      return isRecord(run) && run['up'] === false ? true : undefined;
    });
  }

  /** The CLI against this daemon, as a person runs `asha <argv>`: its exit code and what it printed. */
  async cli(argv: readonly string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      env: { ASHA_HOME: this.home },
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      fetch: globalThis.fetch,
      root: this.root,
      version: '0.0.0-test',
      build: 'test-build-1',
      pid: process.pid,
      startDaemon,
      createLogger: () => this.logger,
      dependencies: () => {
        throw new Error('not used');
      },
      shutdownSignals: () => () => undefined,
      exitWhenHeld: () => undefined,
      spawnServer: () => Promise.reject(new Error('the daemon is already running')),
      kill: () => undefined,
      isAlive: () => true,
      processRunning: () => {
        throw new Error('processRunning not expected');
      },
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      processCommand: () => Promise.resolve(null),
      timing: {
        serverStartMs: 1_000,
        serverStopMs: 1_000,
        streamIdleMs: 30_000,
        pollMs: 10,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
      ...NOT_INTERACTIVE,
      ...NO_PORTAL,
      loginName: () => 'olga',
      cwd: () => this.home,
      homeDir: () => this.home,
    };
    const code = await runCli(argv, ctx);
    return { code, out: out.join(''), err: err.join('') };
  }

  private track(frames: Frames): Frames {
    this.open.add(frames);
    return frames;
  }
}

/** EXIT, re-exported for a test's CLI assertions. */
export { EXIT };

/** Whether something accepts a connection on the loopback's `port`. */
async function accepts(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${String(port)}/`, { signal: AbortSignal.timeout(PROBE_MS) });
    return true;
  } catch {
    return false;
  }
}
