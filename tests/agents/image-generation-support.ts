// What every Image Generation suite asserts of one build (docs/plans/archive/text-to-image.md R7, R9, R10; image-generation R13,
// R15, R17, R18, R23, R27–R32): the gate's fixture suite (tests/agents/image-generation-fixture.test.ts), its workflow
// suite and the studio's evals (tests/studio/d02-image-generation.studio.test.ts, image-generation, image-ladder,
// image-upload and workflow-image-generation) send one message and check the machinery's records and the files the
// user receives — never the models' prose: the analyst's one consult first, carrying the message, its attachments, the
// channel's history (its earlier builds' records read from the channel before the send, each with its request) and its
// uploaded images; the analyst's answer read as the case the scenario expects, with its IMAGE or BASE; the writer's one
// consult carrying the analyst's lines (and an edit's image, a redo's seed, rung and earlier caption or instruction);
// one generate per new or redo-generate build, none for an edit, by the director; the user's edit reading exactly its
// image; at most one critic's edit, named b<n>e; the critic's one consult naming exactly the build's preview and
// carrying the analyst's lines, and its one look_at — each consult's text compared with the director's own in the unit
// suite; no call refused insufficient_resources (the director chooses by `fits`); the reply's two files; the record's
// fields, its seed (a redo's base's), its request, case and base, the rung's models and steps, and the image's own
// sha256; the reply's first line saying how the request was read, exactly, and its third naming the rung the build ran
// on. A redo on another model (R32) — the analyst's MODEL: other — also asserts no writer consulted when nothing
// changes, the base's caption and shape (or instruction and source) and seed kept, a rung of the ladder that is not the
// base's, the critic's `instead=` token and the reply's switch line, its second. A case that knows its offer also
// asserts the critic's consult line and the reply's every line.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expect, type TestContext } from 'vitest';

import {
  analysisOf,
  captionHeader,
  correctedEdit,
  correctedRedo,
  commandText,
  lookOf,
  qualityOf,
  seenOf,
  shapedCaption,
  verdictOf,
  type Analysis,
  type Quality,
} from '../../images/image-generation-director/src/protocol.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { OfferedLadder } from '../../src/shared/protocol.js';
import { REPO, agentLog, containerOf, parseTranscript, type AgentSuite } from './support.js';
import { daemonLog, internalText, pluginCalls, returnedInOrder } from './team-support.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';

const run = promisify(execFile);

/** A PNG's width and height: big-endian words at these offsets of its IHDR chunk (the signature, length and type first). */
const PNG_WIDTH_AT = 16;
const PNG_HEIGHT_AT = 20;
/** What a command's string argument admits (R5: `^[^-][\s\S]{0,1999}$`): its length bound. */
const TEXT_MAX = 2000;
/** How much of a failed send's stderr an assertion shows. */
const STDERR_TAIL = 400;
/** Each docker exec's bound, and the most bytes a channel file read returns (64 MiB). */
const DOCKER_MS = 30_000;
const FILE_MAX_BYTES = 64 * 1024 * 1024;

/** The two packs the suites launch: the real team and the gate's fixture variant. */
export type Pack = 'image_generation' | 'suite_image_generation';

/** One build's outcome, as the suites go on to check it: the files' name, the record and the image's bytes. */
export interface Build {
  /** `b<n>`, or `b<n>e` after the critic's edit. */
  readonly name: string;
  /** Whether the critic's edit ran. */
  readonly edited: boolean;
  /** The returned record: the build's command's, or the critic's edit's after one. */
  readonly record: Record<string, unknown>;
  readonly png: Buffer;
  /** The run's wall time, ms. */
  readonly ms: number;
  /** The critic's verdict word in its answer to the director: REVISE wins, as the director reads it; `none` without either. */
  readonly verdict: 'ACCEPT' | 'REVISE' | 'none';
  /** The channel the build ran on. */
  readonly channel: string;
  /** The shape the writer's answer named (`shapedCaption`), or undefined when it named none or the build is an edit. */
  readonly shape: string | undefined;
  /** The image a user's edit edited (R13), or undefined for a generate. */
  readonly image: string | undefined;
  /** How the analyst read the request (R28), its lines as the director carried them on. */
  readonly analysis: readonly string[];
  /** The rung the build's command ran on: the reply's second line names it (R15, R18). */
  readonly rung: string;
  /** The reply's text, line by line, as the CLI printed it before the files' lines. */
  readonly reply: readonly string[];
}

/**
 * A build's size: the png exactly the size its record says it sampled, and — for a generate the critic did not edit —
 * the shape the writer named (square, wider or taller). Each rung samples its own sizes (image-generation R10), so no
 * size is pinned here; the shape is the writer's judgment (R7, amended 2026-11-04): d02-b's writer called a sailboat
 * on calm water landscape, and a square pin went red on a correct build (the studio, 2026-11-04, at af7b8357).
 */
/** The shape of a picture by the sign of its width less its height. */
const SHAPE_BY_SIGN: Readonly<Record<string, string>> = { '1': 'landscape', '0': 'square', '-1': 'portrait' };

export function expectShapedSize(build: Build, id: string): void {
  const sampled = build.record['sampled'] as { readonly width: number; readonly height: number } | undefined;
  expect(
    [build.png.readUInt32BE(PNG_WIDTH_AT), build.png.readUInt32BE(PNG_HEIGHT_AT)],
    `${id}: the image is its sampled size`,
  ).toEqual([sampled?.width, sampled?.height]);
  if (build.edited || build.image !== undefined || build.shape === undefined) return;
  expect(['square', 'portrait', 'landscape'], `${id}: the writer named a shape`).toContain(build.shape);
  const [width, height] = [sampled?.width ?? 0, sampled?.height ?? 0];
  const shape = SHAPE_BY_SIGN[String(Math.sign(width - height))];
  expect(shape, `${id}: the ${build.shape} shape, ${String(width)}x${String(height)}`).toBe(build.shape);
}

/** The ladders as an agent of this launch is offered them (image-generation R4), when a case knows its budget. */
export interface OfferedLadders {
  readonly generate: OfferedLadder;
  readonly edit: OfferedLadder;
}

/** One rung of a pack's manifest, the fields the record and the offer carry. */
interface ManifestRung {
  readonly value: string;
  readonly peakGiB: number;
  readonly benchmarkSeconds: number;
  readonly steps: number;
  readonly summary: string;
  readonly models: readonly string[];
}

interface ManifestCommand {
  readonly name: string;
  readonly ladder: { readonly argument: string; readonly default: string; readonly rungs: readonly ManifestRung[] };
}

/** A pack's command's ladder, read from its manifest. */
function manifestLadder(pack: Pack, command: string): ManifestCommand['ladder'] {
  const manifest = JSON.parse(readFileSync(join(REPO, 'modules', pack, 'module.json'), 'utf8')) as {
    commands: ManifestCommand[];
  };
  const found = manifest.commands.find((c) => c.name === command);
  if (found === undefined) throw new Error(`modules/${pack}/module.json has no command ${command}`);
  return found.ladder;
}

/**
 * Both ladders of `pack` as the launch offers them on a budget of `budgetGiB` — a `container` environment's is its
 * `limits.memoryGiB` (R4) — each rung fitting when its peak is within it (the suite pack loads no catalogue model, so
 * none is missing, R6). No rung carries a time on this host (R26): each suite's home is new, and the launch reads the
 * times before any call.
 */
export function offeredLadders(pack: Pack, budgetGiB: number): OfferedLadders {
  const offered = (command: string): OfferedLadder => {
    const ladder = manifestLadder(pack, command);
    return {
      argument: ladder.argument,
      default: ladder.default,
      budgetGiB,
      rungs: ladder.rungs.map((r) => ({
        value: r.value,
        peakGiB: r.peakGiB,
        benchmarkSeconds: r.benchmarkSeconds,
        steps: r.steps,
        summary: r.summary,
        fits: r.peakGiB <= budgetGiB,
      })),
    };
  };
  return { generate: offered('generate'), edit: offered('edit') };
}

/** What a record of `command` on `pipeline` must say it loaded and sampled (R10): the rung's models, each with its
 * catalogue entry's revision, in the rung's order, and the rung's steps. */
function rungRecord(pack: Pack, command: string, pipeline: unknown): { models: unknown; steps: unknown } {
  const rung = manifestLadder(pack, command).rungs.find((r) => r.value === pipeline);
  if (rung === undefined) return { models: `(no ${command} rung ${String(pipeline)})`, steps: undefined };
  const revision = (id: string): string =>
    (
      JSON.parse(readFileSync(join(REPO, 'modules', pack, 'catalogue', `${id}.json`), 'utf8')) as {
        revision: string;
      }
    ).revision;
  return { models: rung.models.map((id) => ({ id, revision: revision(id) })), steps: rung.steps };
}

/** The record's keys, in the engine's order (modules/image_generation/python/images/engine.py `run`, R10); the fixture's are
 * the same (modules/suite_image_generation/checks/fixture.py). */
const RECORD_KEYS = {
  generate: ['command', 'pipeline', 'models', 'prompt', 'aspect', 'seed', 'steps', 'guidance', 'sampled'],
  edit: ['command', 'pipeline', 'models', 'instruction', 'source', 'seed', 'steps', 'guidance', 'sampled'],
};
/** Then the request, the case and a redo's base, which every build of the director's carries (image-generation R29). */
const recordKeys = (command: unknown, redo: boolean): string[] => [
  ...(command === 'edit' ? RECORD_KEYS.edit : RECORD_KEYS.generate),
  'duration_s',
  'image_sha256',
  'request',
  'case',
  ...(redo ? ['base'] : []),
];

/** What a case knows of its offer (R17): the ladders, the writer quality words it admits, and the rungs it expects. */
export interface Expectation {
  readonly ladders: OfferedLadders;
  /** The writer's quality words this case admits (R12): `none` for no quality line. The rungs follow from them. */
  readonly qualities: readonly (Quality | 'none')[];
  /** The rung the build's command runs on. */
  readonly used: string;
  /** The rung a critic's edit runs on. */
  readonly critic: string;
  /** The rung aimed at, when another ran because it does not fit (R14). */
  readonly asked?: string;
  /** A redo on another model's base's rung (R32), which the build did not run on. */
  readonly instead?: string;
  /** Each command's seconds, as its last line gives them. */
  readonly seconds: string;
}

export interface BuildProps {
  readonly suite: AgentSuite;
  readonly context: TestContext;
  /** The scenario id, named in every assertion. */
  readonly id: string;
  /** The build number the director must take: the channel's next. */
  readonly n: number;
  /** The command's words after ./asha: the page's own, or the suite's. */
  readonly args: readonly string[];
  /** The user's message the args carry. */
  readonly message: string;
  readonly timeoutMs: number;
  /** The folder the CLI saves returned files under (its cwd). */
  readonly work: string;
  /** The pack the team is: its manifest's ladders give each record's models and steps. */
  readonly pack: Pack;
  /** How the analyst must read the message (R28): its case and IMAGE or BASE; CHANGE is the model's words. */
  readonly reading: Reading;
  /** The images the send attaches, each by pattern: an upload's folder is the daemon's own `upload-<16 hex>`. */
  readonly attached?: readonly RegExp[];
  /** The case's offer and rungs, when it knows them: the critic's consult line and the reply asserted exactly. */
  readonly expect?: Expectation;
  /**
   * The channel the build ran on, read from the run's stdout: a workflow's run makes its own (docs/plans/archive/workflows.md
   * R3), new to the daemon, so its critic has looked at nothing before. Absent: the suite's channel.
   */
  readonly channelOf?: (stdout: string) => string;
}

/** The critic's REVISE: matches "REVISE: add steam"; rejects "REVISED". Tester:
 * https://regex101.com/?regex=%5CbREVISE%3A&testString=REVISE%3A%20add%20steam%0AREVISED */
const REVISE_WORD = /\bREVISE:/;
/** The critic's ACCEPT, capitals only: matches "ok. ACCEPT"; rejects "ACCEPTED" and "accept". Tester:
 * https://regex101.com/?regex=%5CbACCEPT%5Cb&testString=ok.%20ACCEPT%0AACCEPTED%0Aaccept */
const ACCEPT_WORD = /\bACCEPT\b/;

/** The critic's verdict word, as the director reads it: a `REVISE:` wins, then a capital `ACCEPT`; `none` without either. */
function verdictWord(answer: string): Build['verdict'] {
  if (REVISE_WORD.test(answer)) return 'REVISE';
  return ACCEPT_WORD.test(answer) ? 'ACCEPT' : 'none';
}

/** The critic's look_at calls on record so far on `channel`: its log is not cut at a time, so a build counts the difference. */
const lookAts = (suite: AgentSuite, channel: string): number =>
  agentLog(suite.home, channel, 'critic-1').filter((r) => r['event'] === 'tool.called' && r['tool'] === 'look_at')
    .length;

/**
 * How a scenario expects the analyst to read its message (image-generation R28): the case, and an edit's image (an
 * upload's by pattern, its folder the daemon's) or a redo's base build; a redo-edit's `on` the image its base edited.
 */
export type Reading =
  | { readonly case: 'new' }
  | { readonly case: 'edit-build'; readonly image: string }
  | { readonly case: 'edit-upload'; readonly image: RegExp }
  | { readonly case: 'redo-generate'; readonly base: string; readonly other?: AnotherModel }
  | { readonly case: 'redo-edit'; readonly base: string; readonly on: string; readonly other?: AnotherModel };

/** A redo on another model, as a scenario expects it (image-generation R32): `MODEL: other` and its CHANGE as the
 * director takes it, exactly: `none`, so the director keeps the base's caption (or instruction) and consults no writer,
 * or what a word on the model fills it with (R36), so the writer is consulted. */
interface AnotherModel {
  readonly change: 'none' | 'a better, higher-quality picture';
}

/** The analyst's reading as the director carries it on: its case, its IMAGE as a `/channel` path, its BASE a build,
 * and a redo's `MODEL: other` (R32). */
export interface Read {
  readonly case: Reading['case'];
  readonly image?: string;
  readonly base?: string;
  readonly change?: string;
  readonly model?: 'other';
}

/**
 * The director's consult texts as every suite expects them, written out here rather than taken from the director's
 * code; tests/unit/image-generation-director.test.ts compares them with analystAsk, writerAsk, lookAsk and readAsLine,
 * so a change to the director that these do not follow fails the unit suite, not only this suite (the code review of
 * text-to-image step 4, R2-RELIABILITY-001: the writer's consult lost its build number and only the agent suite, not
 * run, would have said).
 *
 * The analyst's (R27, as amended after the A26 run of 2026-11-05): `classify`, the channel's history and its uploaded
 * images — each a header and a line per item, or ` none` — then each of the message's attachments on its own
 * `Attached to this message:` line, saying in words that the user sent it with the request (or the header with
 * ` none`), and the message, last, so the attachment sits next to the request.
 */
export function analystConsult(props: {
  readonly attached: readonly string[];
  readonly history: readonly string[];
  readonly uploads: readonly string[];
  readonly message: string;
}): string {
  const block = (header: string, items: readonly string[]): string[] =>
    items.length === 0 ? [`${header} none`] : [header, ...items];
  const sent = (path: string): string =>
    `${ATTACHED} ${path}${ATTACHED_SAID(IMAGE_FILE.test(path) ? 'image' : 'file')}`;
  return [
    'classify',
    ...block("History, the channel's builds, newest first:", [
      ...props.history,
      // R35: the oldest listed, from two builds on.
      ...(props.history.length < 2
        ? []
        : [`The first build, the oldest listed: ${props.history.at(-1)?.split(':')[0] ?? ''}`]),
    ]),
    ...block('Uploaded images in this channel:', props.uploads),
    ...(props.attached.length === 0 ? [`${ATTACHED} none`] : props.attached.map(sent)),
    `Classify this request: ${props.message}`,
  ].join('\n');
}

/** The analyst's consult's attachment line's header, and what follows an attachment's path on it. */
const ATTACHED = 'Attached to this message:';
const ATTACHED_SAID = (what: 'image' | 'file'): string => ` — the user sent this ${what} with the request below`;

/** The analyst's lines (R28) as the director carries them on: CASE, then IMAGE or BASE, then CHANGE, then a redo's
 * `MODEL: other` (R32). */
function analystLines(read: Read): string[] {
  if (read.case === 'new') return ['CASE: new'];
  const param = read.image === undefined ? `BASE: ${read.base ?? ''}` : `IMAGE: ${read.image}`;
  return [
    `CASE: ${read.case}`,
    param,
    `CHANGE: ${read.change ?? ''}`,
    ...(read.model === 'other' ? ['MODEL: other'] : []),
  ];
}

/** The writer's consult (R29), its parts. */
export interface WriterAsk {
  readonly step: 'caption' | 'instruct';
  /** A redo's base's seed and, when its ladder holds it, its rung; on another model, the rung its base ran on (R32). */
  readonly seed?: number;
  readonly pipeline?: string;
  readonly from?: string;
  /** The image an instruction edits. */
  readonly image?: string;
  readonly lines: readonly string[];
  /** A redo's earlier caption and shape, or instruction. */
  readonly earlier: readonly string[];
  readonly message: string;
}

/** The writer's consult (R29): its step and a redo's notes; an instruction's image; the analyst's lines after their
 * header; a redo's earlier lines; then the message. */
export function writerConsult(ask: WriterAsk): string {
  const notes = [
    ...(ask.seed === undefined ? [] : [`seed=${String(ask.seed)}`]),
    ...(ask.pipeline === undefined ? [] : [`pipeline=${ask.pipeline}`]),
    ...(ask.from === undefined ? [] : [`from=${ask.from}`]),
  ];
  return [
    [ask.step, ...notes].join(' '),
    ...(ask.image === undefined ? [] : [`Image: ${ask.image}`]),
    'The analyst read the request as:',
    ...ask.lines,
    ...ask.earlier,
    `${ask.step === 'caption' ? 'Write the caption for this request: ' : 'Write the edit instruction for this request: '}${ask.message}`,
  ].join('\n');
}

/** White space, any run of it: matches "\n\n  " in "a\n\n  b"; rejects "ab". Tester:
 * https://regex101.com/?regex=%5Cs%2B&testString=a%0A%0A%20%20b%0Aab&flags=g */
const SPACES = /\s+/g;
/** A field of a record as the history line carries it: its white space runs made one space, trimmed. */
const flat = (value: unknown): string => String(value).replace(SPACES, ' ').trim();
/** The most records the analyst's consult carries (R23). */
const HISTORY_MAX = 8;

/** A build's image at the channel root: matches "/channel/b2.png" and "/channel/b2e.png"; rejects "/channel/x/b2.png".
 * Tester: https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2F(b%5Cd%2Be%3F)%5C.png%24&testString=%2Fchannel%2Fb2.png%0A%2Fchannel%2Fb2e.png%0A%2Fchannel%2Fx%2Fb2.png */
const BUILD_PNG = /^\/channel\/(b\d+e?)\.png$/;

/**
 * A build's record as its history line (R23, R27 as amended after the A26 run), written out: builds by name, never a
 * path, and how each was made in words — `b<n>: drawn from scratch — caption: <prompt>`, `b<n>: made by editing <b<k>
 * or the uploaded image <file>> — instruction: <instruction>`, each then ` — the user asked: <request>` when the
 * record holds one; a critic's correction `b<n>e: the critic's correction of b<n>, made by editing … — instruction: …
 * — this is the picture the user was shown for b<n>`. `name` is the record's file.
 */
export function historyLineOf(name: string, record: Record<string, unknown>): string {
  const build = name.slice(0, -'.json'.length);
  const request = record['request'];
  const asked = typeof request === 'string' && flat(request) !== '' ? ` — the user asked: ${flat(request)}` : '';
  if (record['command'] === 'generate')
    return `${build}: drawn from scratch — caption: ${flat(record['prompt'])}${asked}`;
  const source = flat(record['source']);
  const from = BUILD_PNG.exec(source)?.[1] ?? `the uploaded image ${fileOf(source)}`;
  const made = `made by editing ${from} — instruction: ${flat(record['instruction'])}`;
  if (!build.endsWith('e')) return `${build}: ${made}${asked}`;
  const own = build.slice(0, -1);
  return `${build}: the critic's correction of ${own}, ${made} — this is the picture the user was shown for ${own}`;
}

/** A build's record at the channel root: matches "b10.json" and "b2e.json"; rejects "b1-preview.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)(e%3F)%5C.json%24&testString=b10.json%0Ab2e.json%0Ab1-preview.json */
const RECORD_NAME = /^b(\d+)(e?)\.json$/;

/** A build's record at the channel root, parsed, read from inside the director's container. */
async function channelRecord(suite: AgentSuite, name: string): Promise<Record<string, unknown>> {
  return JSON.parse((await channelFile(suite, name)).toString('utf8')) as Record<string, unknown>;
}

/** The history the director's analyst consult must carry (R23, R27): the channel root's newest eight records, by
 * number, a critic's edit's before its build's. */
async function channelHistory(suite: AgentSuite): Promise<string[]> {
  const records = (await channelRoot(suite))
    .map((name) => ({ name, head: RECORD_NAME.exec(name) }))
    .flatMap(({ name, head }) => (head === null ? [] : [{ name, n: Number(head[1]), e: head[2] === 'e' ? 1 : 0 }]))
    .sort((a, b) => b.n - a.n || b.e - a.e)
    .slice(0, HISTORY_MAX);
  return Promise.all(records.map(async ({ name }) => historyLineOf(name, await channelRecord(suite, name))));
}

/** An image an edit reads, PNG or JPEG by extension, any case: matches "a.PNG" and "b.jpeg"; rejects "c.gif". Tester:
 * https://regex101.com/?regex=%5C.(%3F%3Apng%7Cjpe%3Fg)%24&testString=a.PNG%0Ab.jpeg%0Ac.gif&flags=i */
const IMAGE_FILE = /\.(?:png|jpe?g)$/i;
/** An upload's file, in its own folder at the channel root (agent-files R9): matches
 * "/channel/upload-0123456789abcdef/mug.png"; rejects "/channel/upload-x/mug.png" and "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2F%5B%5E%2F%5D%2B%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0A%2Fchannel%2Fupload-x%2Fmug.png%0A%2Fchannel%2Fb1.png */
const UPLOADED_FILE = /^\/channel\/upload-[0-9a-f]{16}\/[^/]+$/;

/** The channel's uploaded images (R27), each `upload-<16 hex>/` folder's PNG and JPEG files, in the director's order:
 * the folders by name, then each folder's files by name — the same as the paths' code-unit order. */
async function channelUploads(suite: AgentSuite): Promise<string[]> {
  const container = containerOf(suite.home, suite.channel, 'director-1');
  const { stdout } = await run(
    'docker',
    ['exec', container, 'find', '/channel', '-mindepth', '2', '-maxdepth', '2', '-type', 'f'],
    {
      env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
      timeout: DOCKER_MS,
      killSignal: 'SIGKILL',
    },
  );
  return stdout
    .split('\n')
    .filter((l) => UPLOADED_FILE.test(l) && IMAGE_FILE.test(l))
    .sort(byCodeUnit);
}

/** The critic's consult (R13, R30): the step, build and rungs; the preview and the message; the analyst's lines; and
 * for an edit's build the image it edited. */
export const criticConsult = (
  b: string,
  message: string,
  rungs: string,
  lines: readonly string[],
  edited?: string,
): string =>
  [
    `look ${b} ${rungs}`,
    `Call look_at once with exactly /channel/${b}-preview.png and nothing else. The user asked for: ${message}`,
    'The analyst read the request as:',
    ...lines,
    ...(edited === undefined ? [] : [`Edited image: ${edited}`]),
  ].join('\n');

/** A path's last segment. */
const fileOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** An image as the reply names it (R31): an upload's as `your upload <file>`, a build's by its file. */
const imageWords = (path: string): string => (UPLOADED_FILE.test(path) ? `your upload ${fileOf(path)}` : fileOf(path));
/** A CHANGE as the reply says it: `with no change` for none, else `with a change: <it>`, its full stops cut. */
function changeWords(change: string): string {
  if (change.toLowerCase() === 'none') return 'with no change';
  const units = Array.from({ length: change.length }, (_, i) => change.charAt(i));
  return `with a change: ${change.slice(0, units.findLastIndex((c) => c !== '.') + 1)}`;
}

/** The reply's first line (R31), written out: the case in words and its parameters; `edited` a redo-edit's image; a
 * redo on another model says so (R32). */
export function readAs(read: Read, edited?: string): string {
  if (read.case === 'new') return 'Read as: a new picture.';
  if (read.case === 'edit-build' || read.case === 'edit-upload')
    return `Read as: an edit of ${imageWords(read.image ?? '')}.`;
  const change = changeWords(read.change ?? '');
  const again = read.model === 'other' ? 'again on another model' : 'again';
  if (read.case === 'redo-generate') return `Read as: ${read.base ?? ''} drawn ${again} ${change}.`;
  return `Read as: the edit ${read.base ?? ''} made ${again} ${change}, on ${imageWords(edited ?? '')}.`;
}

/** The reply's line for a redo run on another model (R32), written out: the rung it ran on, its base's, and what was
 * kept — the caption (a redo-generate's) or the instruction (a redo-edit's) and the seed when nothing else changed. */
export function switchedLine(read: Read, used: string, instead: string): string {
  const generated = read.case !== 'redo-edit';
  const kept = (read.change ?? '').toLowerCase() === 'none';
  const same = generated ? 'same caption and seed.' : 'same instruction and seed.';
  return `${generated ? 'Drawn' : 'Edited'} again on ${used} instead of ${instead}, ${kept ? same : 'same seed, with the change.'}`;
}

/** What the reply says (R15), written out here; the unit suite compares it with the director's reply. */
export interface ReplyProps {
  /** How the request was read (R31), the reply's first line. */
  readonly readAs: string;
  /** The ladder of the command the user asked for. */
  readonly ladder: OfferedLadder;
  readonly first: string;
  readonly used: string;
  readonly seconds: string;
  readonly edited?: { readonly used: string; readonly seconds: string; readonly instruction: string };
  /** The rung aimed at, when it is over the budget and another ran. */
  readonly asked?: string;
  /** The writer gave no quality line. */
  readonly noQuality: boolean;
  /** A redo on another model's line (R32), right after the first. */
  readonly switched?: string;
}

/** Whether a rung can run here, as the reply says it (R15): over the budget, or within it with its models not on this
 * machine (R6). */
function availability(rung: OfferedLadder['rungs'][number], budgetGiB: number): string {
  if (rung.fits) return 'available';
  if (rung.peakGiB > budgetGiB) return `needs ${String(rung.peakGiB)} GiB, this machine has ${String(budgetGiB)} GiB`;
  return 'its models are not downloaded on this machine';
}

/** A rung's time as the reply says it (R26): this host's beside the studio's benchmark, or that it has not run here. */
function timeWords(rung: OfferedLadder['rungs'][number]): string {
  const benchmark = `${String(rung.benchmarkSeconds)} s on the M3 Ultra studio benchmark`;
  if (rung.hostSeconds === undefined) return `not yet run here (${benchmark})`;
  const runs = rung.hostRuns === 1 ? '1 run' : `${String(rung.hostRuns)} runs`;
  return `about ${String(rung.hostSeconds)} s here (${runs}; ${benchmark})`;
}

/** The reply's lines (R15) for a build no call of which was refused, the rung aimed at over the budget if another ran. */
export function expectedReply(props: ReplyProps): string[] {
  const { ladder } = props;
  const rung = (value: string) => {
    const found = ladder.rungs.find((r) => r.value === value);
    if (found === undefined) throw new Error(`the ladder has no rung ${value}`);
    return found;
  };
  const used = rung(props.used);
  const budget = String(ladder.budgetGiB);
  const asked = props.asked === undefined ? undefined : rung(props.asked);
  const others = ladder.rungs
    .filter((r) => r.value !== used.value)
    .map((r) => {
      const here = availability(r, ladder.budgetGiB);
      return `- ${r.value}: ${String(r.steps)} steps, about ${String(r.peakGiB)} GiB, ${timeWords(r)} — ${here}`;
    });
  return [
    props.readAs,
    ...(props.switched === undefined ? [] : [props.switched]),
    props.first,
    `Made with ${used.value} (${String(used.steps)} steps) in ${props.seconds} s; it holds about ${String(used.peakGiB)} GiB of memory.`,
    ...(props.edited === undefined
      ? []
      : [`Then edited with ${props.edited.used} in ${props.edited.seconds} s: ${props.edited.instruction}`]),
    ...(asked === undefined
      ? []
      : [
          `${asked.value} was asked for, but it needs ${String(asked.peakGiB)} GiB and this machine has ${budget} GiB for it.`,
        ]),
    ...(props.noQuality ? ['The writer gave no quality line, so the default was used.'] : []),
    ...(others.length === 0
      ? []
      : ['Also here, faster to better:', ...others, 'Say "higher quality" or "faster", or name one, to use another.']),
  ];
}

/** The reply's first line, as the director makes it from the critic's answer (R15) when no edit failed. */
function firstLine(answer: string): string {
  const seen = seenOf(answer);
  const verdict = verdictOf(answer);
  if (verdict.kind === 'revise') return seen ?? 'The critic asked for an edit.';
  if (verdict.kind === 'accept') return seen ?? 'The critic accepted the image.';
  return `${seen ?? 'The critic looked at the image'} — the critic gave no verdict, so the image stands as drawn.`;
}

/** The reply's lines in the run's stdout: from the line that is its first to the first `file:` line after it. */
function replyOf(stdout: string, first: string, id: string): string[] {
  const lines = stdout.split('\n');
  const start = lines.indexOf(first);
  expect(start, `${id}: the reply opens with ${first}\n${stdout}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l.startsWith('file: '));
  return end === -1 ? lines.slice(start) : lines.slice(start, end);
}

/** The reply's second line (R15): the rung, its steps, the seconds and the peak. Matches "Made with fixture-default (4
 * steps) in 0 s; it holds about 0.5 GiB of memory."; rejects "Made with x in 0 s". Tester:
 * https://regex101.com/?regex=%5EMade%20with%20(%5CS%2B)%20%5C(%5Cd%2B%20steps%5C)%20in%20%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F%20s%3B%20it%20holds%20about%20%5Cd%2B(%3F%3A%5C.%5Cd)%3F%20GiB%20of%20memory%5C.%24&testString=Made%20with%20fixture-default%20(4%20steps)%20in%200%20s%3B%20it%20holds%20about%200.5%20GiB%20of%20memory.%0AMade%20with%20x%20in%200%20s */
const MADE = /^Made with (\S+) \(\d+ steps\) in \d+(?:\.\d+)? s; it holds about \d+(?:\.\d)? GiB of memory\.$/;
/** The critic's edit's line: its rung. Matches "Then edited with fixture-default in 0 s: make it red"; rejects
 * "Then edited in 0 s". Tester:
 * https://regex101.com/?regex=%5EThen%20edited%20with%20(%5CS%2B)%20in%20&testString=Then%20edited%20with%20fixture-default%20in%200%20s%3A%20make%20it%20red%0AThen%20edited%20in%200%20s */
const EDITED_WITH = /^Then edited with (\S+) in /;

/**
 * The rungs the director's critic consult names after `look <b> ` on its first line (docs/plans/image-generation.md
 * R13: `generate=<id> edit=<id> …`), or '' when the line is not `look <b> ` and tokens; the director's own reading,
 * lookOf, must accept them as its own, naming the same build.
 */
function consultRungs(text: string, b: string): string {
  const line = text.split('\n')[0] ?? '';
  const prefix = `look ${b} `;
  if (!line.startsWith(prefix)) return '';
  expect(lookOf([{ text }]).n, `the critic's consult names ${b}`).toBe(Number(b.slice(1)));
  return line.slice(prefix.length);
}

/** Whether a case's build runs generate (new and redo-generate) or the user's edit (the rest), R29. */
const generates = (kase: Reading['case']): boolean => kase === 'new' || kase === 'redo-generate';

/** The module calls of one build: the generate (a generate's alone), the user's edit, the critic's at most one. */
function expectCalls(
  log: ReturnType<typeof daemonLog>,
  props: BuildProps,
): { readonly edits: ReturnType<typeof pluginCalls>; readonly criticEdited: boolean } {
  const { id } = props;
  const generate = generates(props.reading.case);
  const edits = pluginCalls(log, 'edit');
  const userEdits = generate ? 0 : 1;
  expect(
    pluginCalls(log, 'generate').map((c) => [c.agent, c.exitCode]),
    `${id}: ${generate ? 'one generate, by the artist (R37)' : 'no generate for an edit'}`,
  ).toEqual(generate ? [['artist-1', 0]] : []);
  expect(edits.length, `${id}: the user's edit and at most one critic's edit`).toBeGreaterThanOrEqual(userEdits);
  expect(edits.length, `${id}: at most one critic's edit`).toBeLessThanOrEqual(userEdits + 1);
  expect(
    edits.map((e) => [e.agent, e.exitCode]),
    `${id}: every edit is the artist's (R37)`,
  ).toEqual(edits.map(() => ['artist-1', 0]));
  // The artist chooses by `fits` (R14): no call of the build names a rung the launch cannot hold (R5).
  expect(
    log.filter((r) => r['event'] === 'module.insufficient_resources'),
    `${id}: no call refused insufficient_resources`,
  ).toEqual([]);
  return { edits, criticEdited: edits.length > userEdits };
}

/** A redo's base, read from the channel before the send (R29): its record's seed, rung, and earlier specification. */
interface Base {
  readonly seed: number;
  readonly pipeline: string;
  readonly record: Record<string, unknown>;
}

/** The record's own fields: its keys, image, seed, request, case and base, rung's models and steps, and what it was
 * drawn from. */
function expectRecord(
  props: BuildProps,
  record: Record<string, unknown>,
  png: Buffer,
  from: { readonly source?: string; readonly shape?: string; readonly seed: number },
): void {
  const { id, reading } = props;
  const base = 'base' in reading ? reading.base : undefined;
  expect(Object.keys(record), `${id}: the record's fields, the engine's`).toEqual(
    recordKeys(record['command'], base !== undefined),
  );
  expect(record['image_sha256'], `${id}: the record names its image`).toBe(
    createHash('sha256').update(png).digest('hex'),
  );
  expect(record['seed'], `${id}: the seed is the build number, or a redo's base's`).toBe(from.seed);
  expect(
    [record['request'], record['case'], record['base']],
    `${id}: the record's request, case and base (R29)`,
  ).toEqual([commandText(flat(props.message)), reading.case, base]);
  expect(
    { models: record['models'], steps: record['steps'] },
    `${id}: the record names its rung's models and steps`,
  ).toEqual(rungRecord(props.pack, String(record['command']), record['pipeline']));
  if (from.source !== undefined) {
    expect([record['command'], record['source']], `${id}: the edit's record and its source`).toEqual([
      'edit',
      from.source,
    ]);
    const instruction = record['instruction'];
    expect(typeof instruction === 'string' && instruction !== '', `${id}: the edit's instruction`).toBe(true);
    return;
  }
  // The shape is the writer's judgment (R7, amended 2026-11-04): the record's aspect is the shape its answer named,
  // never a value pinned here, so a writer that calls a sailboat landscape is not a red gate.
  expect([record['command'], record['aspect']], `${id}: the generate's record, the writer's shape`).toEqual([
    'generate',
    from.shape ?? '(the writer named no shape)',
  ]);
  // The writer's caption, as generate received it: present, no leading dash, within the command's bound.
  const prompt = String(record['prompt']);
  expect(
    prompt.length > 0 && prompt.length <= TEXT_MAX && !prompt.startsWith('-'),
    `${id}: the caption ${prompt}`,
  ).toBe(true);
}

/** The writer's quality as the director reads it (R12): its word, or `none` for no line. */
function writerQuality(answer: string, edit: boolean): Quality | 'none' {
  const read = edit ? qualityOf(answer) : captionHeader(answer);
  return read === undefined || !read.stated ? 'none' : read.quality;
}

/** A case that knows its offer: the critic's consult line and the reply, every line (R13, R15, R17, R31, R32). */
function expectOffered(
  props: BuildProps,
  e: Expectation,
  seen: {
    lookConsult: string;
    writerAnswer: string;
    criticAnswer: string;
    criticEdited: boolean;
    reply: string[];
    readAs: string;
    /** No writer was consulted (R32): the director's quality is the default. */
    kept: boolean;
    switched?: string;
  },
): void {
  const { id, n } = props;
  const isEdit = !generates(props.reading.case);
  const quality = seen.kept ? 'default' : writerQuality(seen.writerAnswer, isEdit);
  expect(e.qualities, `${id}: the writer's quality line ${quality}`).toContain(quality);
  expect(lookOf([{ text: seen.lookConsult }]), `${id}: the critic's consult line`).toEqual({
    n,
    ...(isEdit ? {} : { generate: e.used }),
    edit: isEdit ? e.used : e.critic,
    seconds: e.seconds,
    quality,
    ...(e.asked === undefined ? {} : { asked: e.asked }),
    ...(e.instead === undefined ? {} : { instead: e.instead }),
    refused: [],
  });
  const revise = verdictOf(seen.criticAnswer);
  const edited =
    seen.criticEdited && revise.kind === 'revise'
      ? { used: isEdit ? e.used : e.critic, seconds: e.seconds, instruction: revise.instruction }
      : undefined;
  expect(seen.reply, `${id}: the reply's lines`).toEqual(
    expectedReply({
      readAs: seen.readAs,
      ladder: isEdit ? e.ladders.edit : e.ladders.generate,
      first: firstLine(seen.criticAnswer),
      used: e.used,
      seconds: e.seconds,
      ...(edited === undefined ? {} : { edited }),
      ...(e.asked === undefined ? {} : { asked: e.asked }),
      noQuality: quality === 'none',
      ...(seen.switched === undefined ? {} : { switched: seen.switched }),
    }),
  );
}

/** The analyst's consult's attachments: the path on each of its `Attached to this message:` lines, the words after it
 * taken off — none for the header's ` none`. */
function attachedOf(ask: string): string[] {
  const said = [ATTACHED_SAID('image'), ATTACHED_SAID('file')];
  return ask
    .split('\n')
    .filter((l) => l.startsWith(`${ATTACHED} `) && l !== `${ATTACHED} none`)
    .map((l) => {
      const path = l.slice(ATTACHED.length + 1);
      const end = said.find((s) => path.endsWith(s)) ?? '';
      return path.slice(0, path.length - end.length);
    });
}

/** A build's image or an upload as the analyst may write it, as the director checks it: a `/channel` path. */
function canonicalImage(value: string): string {
  const path = value.startsWith('/channel/') ? value : `/channel/${value}`;
  return UPLOADED_FILE.test(path) || path.endsWith('.png') ? path : `${path}.png`;
}

/** A build as the analyst may write it for BASE, as the director checks it: `b<n>` or `b<n>e`. */
function canonicalBase(value: string): string {
  const name = value.startsWith('/channel/') ? value.slice('/channel/'.length) : value;
  return name.replace(/\.(?:png|json)$/, '');
}

/** A redo's reading. */
type RedoAnalysis = Extract<Analysis, { readonly base: string }>;

/**
 * A redo's reading as the director takes it (R28, as amended after the A26 run of 2026-11-05): its two corrections,
 * by the director's own correctedRedo, from the channel's records of the base and, for a `b<n>e`, of `b<n>` — each
 * read when the channel root holds it. A workflow's channel is new, with no earlier build to redo.
 */
async function takenRedo(props: BuildProps, analysis: RedoAnalysis): Promise<RedoAnalysis> {
  if (props.channelOf !== undefined) return analysis;
  const root = new Set(await channelRoot(props.suite));
  const own = analysis.base.endsWith('e') ? analysis.base.slice(0, -1) : analysis.base;
  const names = [...new Set([analysis.base, own])].filter((name) => root.has(`${name}.json`));
  const read = await Promise.all(
    names.map(async (name) => [name, (await channelRecord(props.suite, `${name}.json`))['command']] as const),
  );
  const commands = new Map(
    read.flatMap(([name, command]) => (command === 'generate' || command === 'edit' ? [[name, command] as const] : [])),
  );
  return correctedRedo(analysis, props.message, commands).analysis;
}

/** An edit's reading. */
type EditAnalysis = Extract<Analysis, { readonly image: string }>;

/**
 * An edit's reading as the director takes it (R28, as amended after the third A26 run of 2026-11-05): its two
 * corrections, by the director's own correctedEdit, from its image and the channel root's files. A workflow's channel
 * is new, with no earlier build: its root holds none the correction reads.
 */
async function takenEdit(props: BuildProps, analysis: EditAnalysis): Promise<EditAnalysis> {
  const root = props.channelOf === undefined ? await channelRoot(props.suite) : [];
  return correctedEdit(analysis, new Set(root)).analysis;
}

/** The analyst's reading as the director takes it: a redo's and an edit's corrected, a new picture's as read. */
async function takenAnalysis(props: BuildProps, analysis: Analysis): Promise<Analysis> {
  if ('base' in analysis) return takenRedo(props, { ...analysis, base: canonicalBase(analysis.base) });
  if ('image' in analysis) return takenEdit(props, analysis);
  return analysis;
}

/**
 * The analyst's consult and its answer (R27, R28): the consult its text exactly, from what was attached, the history
 * and the uploads read before the send; the answer read by the director's own parser and, for a redo or an edit,
 * corrected from the channel as the director corrects it — the case the scenario expects, with its IMAGE or BASE; returned as the
 * director carries it on.
 */
async function expectAnalysis(
  props: BuildProps,
  seen: {
    readonly ask: string;
    readonly answer: string;
    readonly past: readonly string[];
    readonly uploads: readonly string[];
  },
): Promise<Read> {
  const { id, message, reading } = props;
  const attached = attachedOf(seen.ask);
  const patterns = props.attached ?? [];
  expect(attached.length, `${id}: the analyst's consult names each attachment`).toBe(patterns.length);
  patterns.forEach((pattern, i) => {
    expect(attached[i], `${id}: attachment ${String(i + 1)}`).toMatch(pattern);
  });
  const uploads = [...seen.uploads, ...attached.filter((a) => IMAGE_FILE.test(a))].sort(byCodeUnit);
  expect(seen.ask, `${id}: the analyst had the message, its attachments, the history and the uploads`).toBe(
    analystConsult({ attached, history: seen.past, uploads, message }),
  );
  const parsed = analysisOf(seen.answer);
  if (!parsed.ok) throw new Error(`${id}: the analyst's answer does not parse: ${parsed.why}\n${seen.answer}`);
  const analysis = await takenAnalysis(props, parsed.analysis);
  expect(analysis.case, `${id}: the director took the message as ${reading.case}: ${seen.answer}`).toBe(reading.case);
  if ('image' in analysis) {
    const image = canonicalImage(analysis.image);
    if (reading.case === 'edit-build') expect(image, `${id}: the analyst's IMAGE`).toBe(reading.image);
    if (reading.case === 'edit-upload') expect(image, `${id}: the analyst's IMAGE`).toMatch(reading.image);
    return { case: analysis.case, image, change: analysis.change };
  }
  if ('base' in analysis) return redoRead(props, analysis, seen.answer);
  return { case: 'new' };
}

/** A redo's reading as the director took it: its BASE the scenario's, and its MODEL line — `other` with no other
 * change for a redo on another model (R32), none for any other redo. */
function redoRead(props: BuildProps, analysis: RedoAnalysis, answer: string): Read {
  const { id, reading } = props;
  if ('base' in reading) expect(analysis.base, `${id}: the BASE the director took`).toBe(reading.base);
  const other = 'other' in reading ? reading.other : undefined;
  expect(
    { model: analysis.model ?? 'none', ...(other === undefined ? {} : { change: analysis.change.toLowerCase() }) },
    `${id}: the analyst's MODEL line: ${answer}`,
  ).toEqual(other === undefined ? { model: 'none' } : { model: 'other', change: other.change });
  return {
    case: analysis.case,
    base: analysis.base,
    change: analysis.change,
    ...(analysis.model === undefined ? {} : { model: analysis.model }),
  };
}

/** The writer's consult the director must send for a reading (R29): a redo's notes and earlier lines from its base. */
function expectedWriterAsk(props: BuildProps, read: Read, base: Base | undefined): WriterAsk {
  const lines = analystLines(read);
  const { message, reading } = props;
  const step = generates(reading.case) ? 'caption' : 'instruct';
  const command = step === 'caption' ? 'generate' : 'edit';
  const onLadder =
    base !== undefined && manifestLadder(props.pack, command).rungs.some((r) => r.value === base.pipeline);
  const notes =
    base === undefined
      ? {}
      : {
          seed: base.seed,
          ...(onLadder ? { pipeline: base.pipeline } : {}),
          ...(read.model === 'other' ? { from: base.pipeline } : {}),
        };
  const image = reading.case === 'redo-edit' ? reading.on : read.image;
  return {
    step,
    ...notes,
    ...(image === undefined ? {} : { image }),
    lines,
    earlier: earlierLines(reading, base),
    message,
  };
}

/** A redo's earlier lines in the writer's consult (R29): its base's caption and shape, or its instruction. */
function earlierLines(reading: Reading, base: Base | undefined): string[] {
  if (base === undefined) return [];
  if (reading.case === 'redo-generate')
    return [`Earlier caption: ${flat(base.record['prompt'])}`, `Earlier shape: ${flat(base.record['aspect'])}`];
  return [`Earlier instruction: ${flat(base.record['instruction'])}`];
}

/** What a build's assertions read from the channel before the send: the critic's look_at count, the history and the
 * uploads the analyst's consult must carry (R23, R27), and a redo's base (R29) — a workflow's channel is new, with
 * none. */
async function beforeSend(
  props: BuildProps,
): Promise<{ looked: number; past: string[]; uploads: string[]; base: Base | undefined }> {
  const { suite, reading } = props;
  if (props.channelOf !== undefined) return { looked: 0, past: [], uploads: [], base: undefined };
  const record = 'base' in reading ? await channelRecord(suite, `${reading.base}.json`) : undefined;
  return {
    looked: lookAts(suite, suite.channel),
    past: await channelHistory(suite),
    uploads: await channelUploads(suite),
    base:
      record === undefined ? undefined : { seed: Number(record['seed']), pipeline: String(record['pipeline']), record },
  };
}

/**
 * A redo on another model's own record and consult line (R32): the build ran on a rung of its command's ladder that is
 * not its base's, which the critic's consult names as `instead`; on its base's seed; and with no change, on its base's
 * caption and shape (a redo-generate) or instruction and source (a redo-edit) exactly. Returns the reply's switch line
 * as the director must write it.
 */
function expectSwitched(
  props: BuildProps,
  read: Read,
  base: Base,
  seen: { readonly own: Record<string, unknown>; readonly look: ReturnType<typeof lookOf>; readonly kept: boolean },
): string {
  const { id } = props;
  const { own, look } = seen;
  const command = generates(props.reading.case) ? 'generate' : 'edit';
  const rungs = manifestLadder(props.pack, command).rungs.map((r) => r.value);
  const ran = String(own['pipeline']);
  expect(
    { onLadder: rungs.includes(ran), another: ran !== base.pipeline, instead: look.instead, consult: look[command] },
    `${id}: ${ran}, a rung of ${command}'s ladder other than ${base.pipeline}, b${String(props.n)}'s own record's`,
  ).toEqual({ onLadder: true, another: true, instead: base.pipeline, consult: ran });
  const job = command === 'generate' ? ['prompt', 'aspect'] : ['instruction', 'source'];
  const fields = (r: Record<string, unknown>, keys: readonly string[]) => keys.map((k) => r[k]);
  const what = seen.kept ? `the base's seed and ${job.join(' and ')}, exactly` : "the base's seed";
  expect(fields(own, ['seed', ...(seen.kept ? job : [])]), `${id}: ${what}`).toEqual([
    base.seed,
    ...(seen.kept ? fields(base.record, job) : []),
  ]);
  return switchedLine(read, ran, base.pipeline);
}

/** The writer's one consult, exactly `expected`, or none when `expected` is undefined (R32: a kept job). */
function expectWriter(id: string, text: string | undefined, expected: string | undefined): void {
  if (expected === undefined) expect(text, `${id}: no writer consult — the base's job is kept (R32)`).toBeUndefined();
  else expect(text ?? '', `${id}: the writer had the analyst's reading`).toBe(expected);
}

/**
 * The reply (R15, R31, R32): its first line says how the request was read, exactly; a redo on another model's second
 * says the switch, its own record — b<n>.json, the critic's edit's after one — checked by expectSwitched; then the
 * critic's line, and the Made with line naming the rung the build's command ran on, the one the critic's consult
 * carries; the returned record names it, or — after the critic's edit — the rung the edit's line names. A case that
 * knows its offer asserts every line (expectOffered).
 */
async function expectReply(
  props: BuildProps,
  seen: {
    readonly stdout: string;
    readonly read: Read;
    readonly image: string | undefined;
    readonly base: Base | undefined;
    readonly kept: boolean;
    readonly lookConsult: string;
    readonly writerAnswer: string;
    readonly criticAnswer: string;
    readonly criticEdited: boolean;
    readonly record: Record<string, unknown>;
  },
): Promise<{ readonly reply: string[]; readonly rung: string | undefined }> {
  const { id } = props;
  const { read, base, criticEdited, record } = seen;
  const first = readAs(read, seen.image);
  const reply = replyOf(seen.stdout, first, id);
  const look = lookOf([{ text: seen.lookConsult }]);
  const rung = seen.image === undefined ? look.generate : look.edit;
  // Read only for a redo on another model: a workflow's build runs on a channel of its own, which channelRecord does
  // not read.
  const switchedOf = async (on: Base): Promise<string> =>
    expectSwitched(props, read, on, {
      own: criticEdited ? await channelRecord(props.suite, `b${String(props.n)}.json`) : record,
      look,
      kept: seen.kept,
    });
  const switched = read.model === 'other' && base !== undefined ? await switchedOf(base) : undefined;
  if (switched !== undefined) expect(reply[1], `${id}: the reply's second line says the switch`).toBe(switched);
  const at = switched === undefined ? 1 : 2;
  expect(reply[at], `${id}: the critic's line`).toBe(firstLine(seen.criticAnswer));
  expect(
    MADE.exec(reply[at + 1] ?? '')?.[1],
    `${id}: the reply's Made with line names the build's rung: ${reply.join('\n')}`,
  ).toBe(rung);
  expect(record['pipeline'], `${id}: the returned record's rung`).toBe(
    criticEdited ? EDITED_WITH.exec(reply[at + 2] ?? '')?.[1] : rung,
  );
  if (props.expect !== undefined)
    expectOffered(props, props.expect, {
      lookConsult: seen.lookConsult,
      writerAnswer: seen.writerAnswer,
      criticAnswer: seen.criticAnswer,
      criticEdited,
      reply,
      readAs: first,
      kept: seen.kept,
      ...(switched === undefined ? {} : { switched }),
    });
  return { reply, rung };
}

/** One message, one build: every record R7, R13 and R27–R31 name, the reply's two files read back, and its lines. */
export async function assertBuild(props: BuildProps): Promise<Build> {
  const { suite, id, n, message } = props;
  const b = `b${String(n)}`;
  const { looked, past, uploads, base } = await beforeSend(props);
  const started = Date.now();
  const sent = await suite.send(props.context, [...props.args], props.timeoutMs, { cwd: props.work });
  const ms = Date.now() - started;
  expect(sent.code, `${id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
  const channel = props.channelOf?.(sent.stdout) ?? suite.channel;
  const { edits, criticEdited } = expectCalls(daemonLog(suite.home, sent.startedAt), props);
  const transcript = parseTranscript(sent.stderr, channel);
  const read = await expectAnalysis(props, {
    ask: internalText(transcript, 'director-1', 'analyst-1') ?? '',
    answer: internalText(transcript, 'analyst-1', 'director-1') ?? '',
    past,
    uploads,
  });
  const writerAsk = expectedWriterAsk(props, read, base);
  const image = writerAsk.image;
  // A redo on another model with no change keeps its base's caption or instruction: no writer is consulted (R32).
  const kept = read.model === 'other' && (read.change ?? '').toLowerCase() === 'none';
  expectWriter(id, internalText(transcript, 'director-1', 'writer-1'), kept ? undefined : writerConsult(writerAsk));
  // The director only directs (R37): its first ask of the artist opens with the build's command; the critic's verdict
  // goes back to the artist as `finish <b>`, and the artist's answers open `drew <b>` and `kept|edited|unedited <b>`.
  const texts = (from: string, to: string): string[] =>
    transcript.flatMap((e) => (e.type === 'internal' && e.from === from && e.to === to ? [e.text] : []));
  expect(
    [
      texts('director-1', 'artist-1').map((t) => t.split(' ')[0]),
      texts('artist-1', 'director-1').map((t) => t.split(/[ \n]/)[0]),
    ],
    `${id}: the director asks the artist to draw, then to finish`,
  ).toEqual([
    [generates(read.case) ? 'generate' : 'edit', 'finish'],
    ['drew', criticEdited ? 'edited' : 'kept'],
  ]);
  if (image !== undefined) expect(edits[0]?.pathsIn, `${id}: the user's edit reads ${image}`).toEqual([image]);
  if (criticEdited)
    expect(edits.at(-1)?.pathsIn, `${id}: the critic's edit reads ${b}.png`).toEqual([`/channel/${b}.png`]);
  const lines = analystLines(read);
  const lookConsult = internalText(transcript, 'director-1', 'critic-1') ?? '';
  expect(lookConsult, `${id}: the critic looks at ${b}'s preview alone, with the analyst's reading`).toBe(
    criticConsult(b, message, consultRungs(lookConsult, b), lines, image),
  );
  expect(lookAts(suite, channel) - looked, `${id}: the critic's turn ran one look_at`).toBe(1);
  const writerAnswer = internalText(transcript, 'writer-1', 'director-1') ?? '';
  const keptShape = kept ? String(base?.record['aspect']) : undefined;
  const shape = image === undefined ? (keptShape ?? shapedCaption(writerAnswer)?.aspect) : undefined;
  const name = criticEdited ? `${b}e` : b;
  // Every picture the build drew, in order, each with its record; the draft before the critic's edit (applications R109).
  expect(returnedInOrder(sent.stdout, channel), `${id}: the reply's files, the draft before an edit`).toEqual(
    criticEdited ? [`${b}.png`, `${b}.json`, `${name}.png`, `${name}.json`] : [`${name}.png`, `${name}.json`],
  );
  const dir = join(props.work, 'asha-files', channel);
  const png = await readFile(join(dir, `${name}.png`));
  const record = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8')) as Record<string, unknown>;
  const seed = criticEdited || base === undefined ? n : base.seed;
  expectRecord(
    props,
    record,
    png,
    criticEdited
      ? { source: `/channel/${b}.png`, seed }
      : { ...(image === undefined ? {} : { source: image }), shape, seed },
  );
  const criticAnswer = internalText(transcript, 'critic-1', 'director-1') ?? '';
  const verdict = verdictWord(criticAnswer);
  // An edit runs exactly when the critic's verdict is REVISE with an instruction (R7): a REVISE with none stands.
  if (verdict !== 'REVISE') expect(criticEdited, `${id}: no critic's edit without a REVISE`).toBe(false);
  const { reply, rung } = await expectReply(props, {
    stdout: sent.stdout,
    read,
    image,
    base,
    kept,
    lookConsult,
    writerAnswer,
    criticAnswer,
    criticEdited,
    record,
  });
  return {
    name,
    edited: criticEdited,
    record,
    png,
    ms,
    verdict,
    channel,
    shape,
    image,
    analysis: lines,
    rung: rung ?? '(the critic consult names no rung)',
    reply,
  };
}

/** The channel root's file names, from inside the director's container (every member mounts the space at /channel). */
export async function channelRoot(suite: AgentSuite): Promise<string[]> {
  const container = containerOf(suite.home, suite.channel, 'director-1');
  const { stdout } = await run('docker', ['exec', container, 'find', '/channel', '-maxdepth', '1', '-type', 'f'], {
    env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
    timeout: DOCKER_MS,
    killSignal: 'SIGKILL',
  });
  return stdout
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.slice('/channel/'.length))
    .sort(byCodeUnit);
}

/** One file at the channel root, its bytes, from inside the director's container: what the reply does not return
 * (a build's preview, its first record after an edit). */
export async function channelFile(suite: AgentSuite, name: string): Promise<Buffer> {
  const container = containerOf(suite.home, suite.channel, 'director-1');
  const { stdout } = await run('docker', ['exec', container, 'cat', `/channel/${name}`], {
    env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
    timeout: DOCKER_MS,
    killSignal: 'SIGKILL',
    encoding: 'buffer',
    maxBuffer: FILE_MAX_BYTES,
  });
  return stdout;
}

/** The files the commands of builds 1..k write at the channel root — each build's three, its critic's edit's three too. */
export function commandFiles(builds: readonly Build[]): string[] {
  return builds
    .flatMap((build, i) => {
      const b = `b${String(i + 1)}`;
      const own = [`${b}.png`, `${b}-preview.png`, `${b}.json`];
      return build.edited ? [...own, `${b}e.png`, `${b}e-preview.png`, `${b}e.json`] : own;
    })
    .sort(byCodeUnit);
}
