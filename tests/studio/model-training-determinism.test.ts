// A40's studio half (docs/plans/archive/model-training-team.md R37, probe P7; its place mt7a's, its path mt7i's): whether a
// measurement call's reply depends on its own request alone, read through the harness as the director reads a served
// set. The twin's case `served` is run through ./asha (tests/agents/model-training-twin-support.ts), so that the
// daemon holds a `quantise` job of the director's channel that sealed the base's quantised file — the twin's copy of
// the catalogue's Qwen3-8B-Q4_K_M.gguf until step 6's real `quantise` runs — and its ledger the base's three readings.
// Then, from the director's own container, under its own token (the member the pack's `runModels` grants R33's routes;
// the lead's reading, for the owner to overrule, in place of a test-only recipe or a twin case of its own), the test:
//
// 1. (the ledger half) finds each of the base's three readings of `select.0` after a `served` event of its own, with a
//    server of its own;
// 2. serves the base's file with R33's POST, finds its llama-server in `ps` and reads that engine's `--help` for every
//    argument of R37's list, as the daemon's `measurementArgs` holds it, and that server's arguments for each;
// 3. sends det-01 of the fixture set (model-training-determinism-set.jsonl, 20 tool-gate items), whose one right reply
//    is a call, and parses its reply by the base's profile with the pack's own scorer (`replies.parse_reply`): it
//    holds the profile's `toolCall.start` and parses as `tagged-json` calls (P7's first check);
// 4. collects the set in its order and in reverse from that one server: every item's answer the same, byte for byte;
// 5. removes the run model, serves it again and collects the set a third time: the count of items whose answer (its
//    server aside) differs from the first's is recorded with the two `server` numbers, which MUST differ.
//
// The calls go to /agent/v1/run-models and /agent/v1/model/chat exactly as the director's turns send them
// (collect.ts `requestOf`), the chat under the trace of the conversation the user's message started, as every call
// of a member is. Records: ~/asha-work/model-training/determinism-<UTC stamp>/ (the owner, 2026-11-27: one place,
// removed once its records are committed), and the suite's results file.
//
// The studio only, under the GPU lock: `npx vitest run --config vitest.studio.config.mts
// tests/studio/model-training-determinism.test.ts` — no gate step runs it (tests/unit/gate.test.ts). Every wait is
// bounded and nothing is retried.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseFrozenSet, requestOf, type FrozenItem } from '../../images/model-training-director/src/collect.js';
import { parseRunFacts } from '../../images/model-training-director/src/facts.js';
import type { LedgerEvent, ServedEvent } from '../../images/model-training-director/src/ledger.js';
import type { JobView } from '../../src/agent-sdk/jobs.js';
import type { ChatResponse } from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import {
  CLI_MS,
  DIRECTOR,
  LAUNCH_MS,
  ROSTER,
  SERVED_RUN_MS,
  twinSteps,
} from '../agents/model-training-twin-support.js';
import { docker } from '../agents/persistence-support.js';
import { agentSuite, containerOf, conversationLog, REPO, type AgentSuite } from '../agents/support.js';
import {
  baseReadings,
  differingItems,
  executableOf,
  measurementFlags,
  missingFromHelp,
  runModelFile,
  runModelProcess,
  utcStamp,
  type Collected,
} from '../helpers/model-training-determinism.js';
import { scorer } from '../helpers/model-training-scorer.js';

/** The twin's case, which its members read from the channel's name. */
const CHANNEL = 'served';
/** The supplied tool-gate set of the case, as its served events name it. */
const SET = 'select.0';
/** The item of the fixture set whose one right reply is a call (P7's first check). */
const CALL_ITEM = 'det-01';
/** R33's POST: the director's own bound on it (images/model-training-director/src/main.ts). */
const POST_MS = 900_000;
/** R33's DELETE: the director's own bound on it. */
const DELETE_MS = 60_000;
/**
 * One measurement call, its 4,096-token cap included: an estimate, no time of it yet observed on the studio (resized to
 * 2 to 3 times the slowest of the first run, the owner's 2026-11-18 rule).
 */
const CALL_MS = 300_000;
/** A job's status, a read of the daemon's own state. */
const STATUS_MS = 30_000;
/** `docker exec`'s own start and end around the call it makes. */
const EXEC_MARGIN_MS = 30_000;
/** `ps`, and the engine's `--help`. */
const PS_MS = 10_000;
const HELP_MS = 60_000;
/** The director's recipe's chatTimeoutMs (modules/suite_model_training/director.json), which its run-facts.md is read with. */
const DIRECTOR_CHAT_MS = 2_220_000;
/** An HTTP 200, the status every route here answers with on success. */
const OK = 200;

const SET_TEXT = readFileSync(join(import.meta.dirname, 'model-training-determinism-set.jsonl'), 'utf8');
const ITEMS: readonly FrozenItem[] = parseFrozenSet(SET_TEXT, 'tool-gate');
const FACTS = parseRunFacts(
  readFileSync(join(REPO, 'modules', 'suite_model_training', 'run-facts.md'), 'utf8'),
  DIRECTOR_CHAT_MS,
);
const RECORDS = join(homedir(), 'asha-work', 'model-training', `determinism-${utcStamp(new Date())}`);
/** A traceparent's span id: 8 random bytes, as hex. */
const SPAN_ID_BYTES = 8;

/**
 * One harness call from the director's container, by its own node and under its own token and address (ASHA_URL,
 * ASHA_AGENT_TOKEN): the method, the path, the JSON body or `-`, the bound in ms, and the traceparent or `-`. Node's
 * `http`, not `fetch`, whose 300 s cut would end a serve the director bounds at 900 s. Prints `{status, body}`.
 */
const CALL_SCRIPT = [
  "const http=require('http');const [method,path,body,ms,tp]=process.argv.slice(1);",
  "const headers={authorization:'Bearer '+process.env.ASHA_AGENT_TOKEN};",
  "if(body!=='-'){headers['content-type']='application/json';headers['content-length']=Buffer.byteLength(body);}",
  "if(tp!=='-')headers.traceparent=tp;",
  'const req=http.request(new URL(path,process.env.ASHA_URL),{method,headers,timeout:Number(ms)},(res)=>{',
  "let t='';res.setEncoding('utf8');res.on('data',(c)=>{t+=c;});",
  "res.on('end',()=>{process.stdout.write(JSON.stringify({status:res.statusCode,body:t}));});});",
  "req.on('timeout',()=>{req.destroy(new Error('no answer within '+ms+' ms'));});",
  "req.on('error',(e)=>{process.stderr.write(e.message);process.exit(2);});",
  "if(body!=='-')req.write(body);req.end();",
].join('');

let suite: AgentSuite;
const folders: string[] = [];
const twin = twinSteps(() => suite, folders);
/** What the steps found, each test the next one's input. */
const found: {
  events?: readonly LedgerEvent[];
  traceId?: string;
  held?: string;
  first?: { readonly model: string; readonly server: number; readonly answers: readonly Collected[] };
} = {};

beforeAll(async () => {
  suite = await agentSuite('model-training-determinism', CHANNEL);
  mkdirSync(RECORDS, { recursive: true });
});

afterAll(async () => {
  try {
    if (found.held !== undefined) await harness('DELETE', '/agent/v1/run-models', { model: found.held }, DELETE_MS);
    const stopped = await suite.asha(['--stop', `channel=${CHANNEL}`], CLI_MS);
    expect(stopped.code, stopped.stderr).toBe(0);
  } finally {
    await suite.finish();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  }
});

/** A harness call from the director's container; its answer's body as JSON, or a throw naming a status not 200. */
async function harness(method: string, path: string, body: unknown, timeoutMs: number, tp = '-'): Promise<unknown> {
  const container = containerOf(suite.home, CHANNEL, DIRECTOR);
  const text = body === undefined ? '-' : JSON.stringify(body);
  const out = await docker(
    ['exec', container, 'node', '-e', CALL_SCRIPT, method, path, text, String(timeoutMs), tp],
    timeoutMs + EXEC_MARGIN_MS,
  );
  const answered = JSON.parse(out) as { readonly status: number; readonly body: string };
  if (answered.status !== OK) throw new Error(`${method} ${path}: HTTP ${String(answered.status)}: ${answered.body}`);
  return JSON.parse(answered.body) as unknown;
}

/** R33's POST of the base's quantised file, as the director's `#served` makes it; held until its DELETE. */
async function serve(served: ServedEvent): Promise<{ readonly model: string; readonly server: number }> {
  const { job, path } = runModelFile(served.model);
  const view = (await harness('GET', `/agent/v1/jobs/${job}`, undefined, STATUS_MS)) as JobView;
  const file = view.outputs?.find((o) => o.path === path);
  if (file === undefined) throw new Error(`job ${job} sealed no ${path}: ${JSON.stringify(view.outputs)}`);
  const answer = (await harness(
    'POST',
    '/agent/v1/run-models',
    {
      job,
      path,
      sha256: file.sha256,
      size: file.size,
      base: FACTS.profile.servedAs,
      peakGiB: FACTS.servedPeakGiB,
      chatTemplateSha256: FACTS.profile.chatTemplateSha256,
    },
    POST_MS,
  )) as { readonly ok: boolean; readonly model?: string; readonly server?: number };
  if (!answer.ok || answer.model === undefined || answer.server === undefined)
    throw new Error(`the serve of ${served.model} was refused: ${JSON.stringify(answer)}`);
  found.held = answer.model;
  return { model: answer.model, server: answer.server };
}

async function remove(model: string): Promise<void> {
  expect(await harness('DELETE', '/agent/v1/run-models', { model }, DELETE_MS)).toEqual({ ok: true });
  found.held = undefined;
}

/** One measurement call for `item` on `model`, under the user's conversation's trace; an answer that is not ok throws. */
async function chat(item: FrozenItem, model: string): Promise<Collected> {
  const traceparent = `00-${present(found.traceId, 'the trace')}-${randomBytes(SPAN_ID_BYTES).toString('hex')}-01`;
  const answer = (await harness(
    'POST',
    '/agent/v1/model/chat',
    requestOf(item, model),
    CALL_MS,
    traceparent,
  )) as ChatResponse;
  if (!answer.ok) throw new Error(`${item.id} on ${model}: ${answer.reason}: ${answer.detail}`);
  return { id: item.id, answer };
}

/** The items sent one at a time in `order`, each answer checked to be the server's `server`. */
async function collect(order: readonly FrozenItem[], model: string, server: number): Promise<Collected[]> {
  const answers: Collected[] = [];
  // One call at a time, in order, as the director sends a chunk (R34): hence the loop.
  for (const item of order) {
    const one = await chat(item, model);
    expect(one.answer.ok && one.answer.measurement?.server, `${item.id}'s server`).toBe(server);
    answers.push(one);
  }
  return answers;
}

function present<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is missing: an earlier test of this file did not pass`);
  return value;
}

function record(name: string, value: unknown): void {
  writeFileSync(join(RECORDS, name), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

describe('A40 · a measurement call depends on its own request alone — the twin, served (studio)', () => {
  it(
    "the twin's served run: each of the base's three readings of select follows a served event of its own, with a server of its own",
    async (context) => {
      suite.begin(context, {
        id: 'ledger',
        title: `${CHANNEL}: --set-data-folder, --launch, then train the twin with a tool-gate set read through a run model`,
        agents: ROSTER,
        expectation:
          "The run ends release candidate, and each of the base's three readings of select.0 follows a served event of its own, with a server of its own.",
      });
      await twin.prepare(CHANNEL);
      await twin.launch(context, CHANNEL);
      const since = new Date().toISOString();
      const events = await twin.train(context, CHANNEL, SERVED_RUN_MS);
      expect(events.at(-1)).toMatchObject({ event: 'result', result: 'release candidate' });
      const readings = baseReadings(events, SET);
      found.events = events;
      found.traceId = traceIdFor(conversationLog(suite.home, CHANNEL, since).conversation);
      record('ledger.jsonl', `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
      suite.prove(context, [
        {
          claim: "each of the base's three readings follows a served event of its own, with a server of its own",
          evidence: readings.map((r) => `reading ${String(r.reading)}: server ${String(r.server)}`).join('; '),
        },
      ]);
    },
    LAUNCH_MS + SERVED_RUN_MS + 2 * CLI_MS,
  );

  it(
    "the base's file served again: its engine's --help holds every argument of R37's list, and its server was given each",
    async (context) => {
      suite.begin(context, {
        id: 'help',
        title: "R33's POST of the base's quantised file from the director's container; the engine's --help",
        agents: [DIRECTOR],
        expectation:
          "The serve answers a server; its llama-server's --help names each of R37's arguments, and its own arguments hold each.",
      });
      const events = present(found.events, "the run's ledger");
      const base = events.find((e): e is ServedEvent => e.event === 'served' && e.iteration === 0);
      const served = await serve(present(base, "the base's served event"));
      found.first = { ...served, answers: [] };
      const { job } = runModelFile(served.model);
      const ps = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: PS_MS });
      const listed = runModelProcess(ps, job);
      const lsof = execFileSync('lsof', ['-a', '-p', String(listed.pid), '-d', 'txt', '-Fn'], {
        encoding: 'utf8',
        timeout: PS_MS,
      });
      const process_ = { ...listed, binary: executableOf(lsof, listed.pid) };
      const flags = measurementFlags(readFileSync(join(REPO, 'src', 'daemon', 'model-server', 'index.ts'), 'utf8'));
      const help = execFileSync(process_.binary, ['--help'], { encoding: 'utf8', timeout: HELP_MS });
      const version = execFileSync(process_.binary, ['--version'], { encoding: 'utf8', timeout: HELP_MS });
      record('flags.txt', `${flags.join('\n')}\n`);
      record('help.txt', help);
      record('process.json', { ...process_, version, serve: served });
      expect(missingFromHelp(help, flags)).toEqual([]);
      expect(flags.filter((f) => !process_.args.includes(f))).toEqual([]);
      suite.prove(context, [
        {
          claim: `${process_.binary} --help names all ${String(flags.length)} of R37's arguments`,
          evidence: `server ${String(served.server)}, pid ${String(process_.pid)}; ${version.trim().split('\n').join(' ')}`,
        },
      ]);
    },
    POST_MS + EXEC_MARGIN_MS + STATUS_MS + 2 * PS_MS + 2 * HELP_MS,
  );

  it(
    "det-01, whose one right reply is a call: its reply holds the profile's start and parses as the profile's calls",
    async (context) => {
      suite.begin(context, {
        id: 'reply',
        title: `${CALL_ITEM} through /agent/v1/model/chat to the base's run model, parsed by the pack's scorer`,
        agents: [DIRECTOR],
        expectation: `The reply's text holds ${JSON.stringify(FACTS.profile.toolCall.start)} and replies.parse_reply reads it as calls.`,
      });
      const { model } = present(found.first, "the base's serve");
      const item = present(
        ITEMS.find((i) => i.id === CALL_ITEM),
        CALL_ITEM,
      );
      const { answer } = await chat(item, model);
      const text = answer.ok ? answer.text : '';
      const parsed = await scorer<{ form: string; calls: unknown[] }>('replies', 'parse_reply', [
        text,
        FACTS.profile.toolCall,
        FACTS.profile.stop,
      ]);
      record('reply.json', { item: CALL_ITEM, answer, parsed });
      expect(text).toContain(FACTS.profile.toolCall.start);
      expect(parsed).toMatchObject({ ok: true, value: { form: 'calls' } });
      suite.prove(context, [
        { claim: `${CALL_ITEM}'s reply is a call by the profile`, evidence: JSON.stringify(parsed) },
      ]);
    },
    CALL_MS + EXEC_MARGIN_MS,
  );

  it(
    'the set in its order and in reverse from one server: every answer the same, byte for byte',
    async (context) => {
      suite.begin(context, {
        id: 'order',
        title: `${String(ITEMS.length)} items collected in order, then in reverse, from the one server`,
        agents: [DIRECTOR],
        expectation: 'No item’s answer differs between the two collections, its server included.',
      });
      const { model, server } = present(found.first, "the base's serve");
      const first = await collect(ITEMS, model, server);
      const reversed = await collect(ITEMS.toReversed(), model, server);
      found.first = { model, server, answers: first };
      record('collections.json', { model, server, first, reversed });
      expect(differingItems(first, reversed)).toEqual([]);
      suite.prove(context, [
        {
          claim: 'a reply depends on nothing sent beside it or before it, on one server',
          evidence: `${String(ITEMS.length)} items, server ${String(server)}: 0 differ`,
        },
      ]);
    },
    2 * ITEMS.length * (CALL_MS + EXEC_MARGIN_MS),
  );

  it(
    'removed and served again: a third collection, its count of items differing from the first recorded with the two servers, which differ',
    async (context) => {
      suite.begin(context, {
        id: 'restart',
        title: "R33's DELETE, its POST again, and the set collected a third time on the new server",
        agents: [DIRECTOR],
        expectation:
          "The new server's number differs from the first's; the count of items whose answer, its server aside, differs from the first collection's is recorded.",
      });
      const first = present(found.first, 'the first collection');
      expect(first.answers).toHaveLength(ITEMS.length);
      await remove(first.model);
      const events = present(found.events, "the run's ledger");
      const base = events.find((e): e is ServedEvent => e.event === 'served' && e.iteration === 0);
      const again = await serve(present(base, "the base's served event"));
      const third = await collect(ITEMS, again.model, again.server);
      await remove(again.model);
      const differing = differingItems(first.answers, third, false);
      record('restart.json', { servers: [first.server, again.server], differing, third });
      record('summary.json', {
        items: ITEMS.length,
        servers: [first.server, again.server],
        orderDiffering: 0,
        restartDiffering: differing.length,
        restartDifferingItems: differing,
      });
      expect(again.server).not.toBe(first.server);
      suite.prove(context, [
        {
          claim: "the two starts' collections, compared item by item",
          evidence: `servers ${String(first.server)} and ${String(again.server)}: ${String(differing.length)} of ${String(ITEMS.length)} items differ ${JSON.stringify(differing)}`,
        },
      ]);
    },
    POST_MS + 2 * DELETE_MS + STATUS_MS + ITEMS.length * CALL_MS + (ITEMS.length + 4) * EXEC_MARGIN_MS,
  );
});
