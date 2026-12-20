// D2 · The Image Generation team, on the studio (docs/plans/archive/text-to-image.md R9, R10, A10; image-generation R18, A13,
// A27): the demo page's run-command block run exactly as the page gives it, through ./asha on the real daemon, colima
// and the pinned models — the real team, its pipelines drawing and editing in the pack's sandboxed host server, every
// judgment a real model's. Not in the gate: the team's launch is refused on the 48 GiB reference Mac (R8), so the page
// has no demos.json entry and says "studio only" (tests/unit/pattern-coverage.test.ts). Six scenarios, one per case of
// the analyst's (image-generation R28) and the owner's "another model" (R32), each one build asserted by assertBuild
// (tests/agents/image-generation-support.ts) — the analyst's consult and its reading, the records and the files, never
// the models' prose: d02-a a new picture (b1); d02-f "try it with another model", b1's job run again on another real
// rung with its caption, shape and seed, no writer consulted (b2); d02-b an edit of the image b2's reply returned (b3);
// d02-c, the page's one command its block cannot carry (the portal cannot send a file), b1's image uploaded as mug.png
// and edited (b4); d02-d b1 drawn again with a change, on b1's seed (b5); d02-e b3's edit made again with a change, on
// the image b3 edited (b6). Each reply's first line, `Read as: …`, is asserted exactly, and d02-f's second, the switch. Then: each build's record names the pipeline the reply's third line names, an
// edit's its source; the image is the size its record sampled, a generate's the shape the writer chose. The team's
// chat models (image-generation R33, and the critic's 27B since R48 (j)): this home's llama-servers sampled by `ps`
// from the launch on, the results' d02-e proof holding their memory after the launch, after the last scenario and at
// the peak, against the catalogue's 19 and 41 GiB; the suite fails unless the launch holds exactly the two, on the
// instruct model's and the 27B's weights, and no sample holds another. Run:
// npm run eval:studio -- d02 (on the studio).

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { launchedTeam, readRunBlock } from '../../evals/patterns/run-block.js';
import { present } from '../../src/shared/assert-present.js';
import { FileBound } from '../agents/team-support.js';
import {
  REPO,
  agentSuite,
  homeModelServers,
  peakResident,
  type AgentSuite,
  type ModelServerMemory,
} from '../agents/support.js';
import {
  assertBuild,
  channelFile,
  channelRoot,
  commandFiles,
  expectShapedSize,
  type Build,
  type Reading,
} from '../agents/image-generation-support.js';

const block = readRunBlock('docs/patterns/d02-image-generation.md', REPO);
/** One build's most (image-generation R37 (g) as amended 2026-12-07, the critic's by R48 (j)): the analyst's 300,000, the
 * writer's twelve turns at 300,000 (six, each perhaps asked again: docs/plans/archive/image-team-decides.md R12) and the critic's
 * six at 900,000, the artist's six commands at 1,800,000 and the 4,445,000 margin; a minute's reads
 * follow. */
const DIRECTOR_MS = 24_545_000;
const READS_MS = 60_000;
const CASE_MS = DIRECTOR_MS + READS_MS;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
/** The page's message words: `message=` and the rest. Matches "message=In b1.png, x"; rejects "to=director-1". Tester:
 * https://regex101.com/?regex=%5Emessage%3D(.*)%24&testString=message%3DIn%20b1.png%2C%20x%0Ato%3Ddirector-1&flags=s */
const MESSAGE = /^message=(.*)$/s;
/** The page's block's scenarios, d02-f (R32) right after d02-a: d02-c is the test's own, between d02-b and d02-d (it
 * attaches a file). */
const PAGE_SCENARIOS = ['d02-a', 'd02-f', 'd02-b', 'd02-d', 'd02-e'];
/** d02-c (A27): the image the user was given for b1, uploaded under this name, and its message. */
const UPLOAD_NAME = 'mug.png';
const UPLOAD_MESSAGE = 'add steam rising from it';
/** An upload's path in the channel (src/shared/files.ts): a folder of its own, then the file's name. Matches
 * "/channel/upload-0123456789abcdef/mug.png"; rejects "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2Fmug%5C.png%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0A%2Fchannel%2Fb1.png */
const UPLOADED = /^\/channel\/upload-[0-9a-f]{16}\/mug\.png$/;
const AGENTS = ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'];
/** The team's two chat models' weights, sorted: the instruct model's, four members' (catalogue/qwen3-vl-8b-instruct-q4_k_m.json;
 * R33), and the 27B's, the critic's since R48 (j) (catalogue/qwen3.8-27b-q8_0.json). */
const TEAM_WEIGHTS = ['Qwen3.8-27B-Q8_0.gguf', 'Qwen3VL-8B-Instruct-Q4_K_M.gguf'];
/** How often this home's llama-servers are sampled through the run. */
const SAMPLE_MS = 5000;

let suite: AgentSuite;
let bound: FileBound;
let work: string;
const builds: Build[] = [];
/** This home's llama-servers: right after the launch, then every SAMPLE_MS. */
let afterLaunch: readonly ModelServerMemory[] = [];
const samples: (readonly ModelServerMemory[])[] = [];
let sampler: NodeJS.Timeout | undefined;

beforeAll(async () => {
  suite = await agentSuite('d02-image-generation', 'main');
  bound = new FileBound(block.boundMs, () => Date.now());
  work = await mkdtemp(join(tmpdir(), 'asha-d02-'));
  // No install first: the daemon the launch starts installs the pack in its home in its second stage — the venv and
  // models found in the warm shared cache (the global setup's check, host-pack-auto-install R11), this home's bundle
  // signed — and the launch, granting the pack's tools, waits for it (R3 there; A13). The launch is the page's own.
  expect(launchedTeam(block.launch), 'the page launches the real team').toBe('image_generation');
  const launch = await suite.asha([...block.launch], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  afterLaunch = homeModelServers(suite.home);
  samples.push(afterLaunch);
  sampler = setInterval(() => {
    samples.push(homeModelServers(suite.home));
  }, SAMPLE_MS);
}, SETUP_MS);

afterAll(async () => {
  clearInterval(sampler);
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** The page's own message for a scenario of its block, as its arguments and its words. */
function pageMessage(id: string): { readonly args: readonly string[]; readonly message: string } {
  const commands = present(block.scenarios.get(id), `the page's ${id} scenario`);
  expect(commands.length, `${id}: the page gives one message`).toBe(1);
  const args = present(commands[0], `${id}: the page's one message`);
  return { args, message: MESSAGE.exec(args.find((a) => a.startsWith('message=')) ?? '')?.[1] ?? '' };
}

/** The image the user was given for build n: `/channel/b<n>.png`, or `b<n>e.png` after the critic's edit. */
function given(n: number): string {
  const build = present(builds[n - 1], `build ${String(n)}, built before`);
  return `/channel/${build.name}.png`;
}

/**
 * One scenario's one message, a build of its own: assertBuild's analyst reading and records, then the build's own
 * record — the returned one, or b<n>.json at the channel root after the critic's edit — naming the rung the reply's
 * third line names, an edit's its source, and the image's size.
 */
async function scenarioBuild(
  context: TestContext,
  props: {
    readonly id: string;
    readonly n: number;
    readonly args: readonly string[];
    readonly message: string;
    readonly reading: Reading;
  },
): Promise<Build> {
  const { id, n, reading } = props;
  const build = await assertBuild({
    suite,
    context,
    id,
    n,
    args: props.args,
    message: props.message,
    timeoutMs: bound.leftMs(id),
    work,
    pack: 'image_generation',
    reading,
    ...(reading.case === 'edit-upload' ? { attached: [UPLOADED] } : {}),
  });
  const b = `b${String(n)}`;
  const own = build.edited
    ? (JSON.parse((await channelFile(suite, `${b}.json`)).toString('utf8')) as Record<string, unknown>)
    : build.record;
  const generates = reading.case === 'new' || reading.case === 'redo-generate';
  expect(
    [own['command'], own['pipeline'], own['source']],
    `${id}: ${b}'s record names the rung the reply's third line names (${build.reply[2] ?? ''})`,
  ).toEqual(generates ? ['generate', build.rung, undefined] : ['edit', build.rung, build.image]);
  expectShapedSize(build, id);
  builds.push(build);
  return build;
}

/** A scenario of the page's block, built. */
async function pageBuild(context: TestContext, id: string, n: number, reading: Reading): Promise<Build> {
  return scenarioBuild(context, { id, n, ...pageMessage(id), reading });
}

describe('D2 · the Image Generation team, on six scenarios, one per case of the analyst’s and another model (R9, R10; image-generation R18, A27, A29)', () => {
  it('the page’s block holds d02-a, d02-f, d02-b, d02-d and d02-e; d02-c is the test’s own, with its file', () => {
    expect([...block.scenarios.keys()]).toEqual(PAGE_SCENARIOS);
  });

  it(
    'd02-a: draw a blue ceramic mug — read as a new picture, b1',
    async (context) => {
      suite.begin(context, {
        id: 'd02-a',
        title: 'd02-a: a new picture, one message, two files',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: new; the director takes b1, the writer writes the caption, the default generate rung draws it, the vision critic looks at the preview and accepts it or asks for one edit; the image and its record return, the reply opening "Read as: a new picture." and naming the rung.',
      });
      await pageBuild(context, 'd02-a', 1, { case: 'new' });
    },
    CASE_MS,
  );

  it(
    'd02-f: try it with another model — read as b1 drawn again on another model, on another real rung with b1’s caption, shape and seed, b2',
    async (context) => {
      suite.begin(context, {
        id: 'd02-f',
        title: 'd02-f: b1 drawn again on another model, read as redo-generate with MODEL: other',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-generate with BASE b1, CHANGE: none and MODEL: other; the director consults no writer and generates b2 on the fitting generate rung nearest b1’s — not b1’s own — with b1’s caption, shape and seed; the critic looks once; the reply opens "Read as: b1 drawn again on another model with no change." then "Drawn again on <rung> instead of <b1’s rung>, same caption and seed."',
      });
      const b1 = JSON.parse((await channelFile(suite, 'b1.json')).toString('utf8')) as Record<string, unknown>;
      const build = await pageBuild(context, 'd02-f', 2, {
        case: 'redo-generate',
        base: 'b1',
        other: { change: 'none' },
      });
      expect(build.reply.slice(0, 2), 'd02-f: the reply’s first two lines').toEqual([
        'Read as: b1 drawn again on another model with no change.',
        `Drawn again on ${build.rung} instead of ${String(b1['pipeline'])}, same caption and seed.`,
      ]);
      expect(build.rung, 'd02-f: another rung than b1’s').not.toBe(b1['pipeline']);
    },
    CASE_MS,
  );

  it(
    'd02-b: make the glaze red — read as an edit of the image b2’s reply returned, b3',
    async (context) => {
      suite.begin(context, {
        id: 'd02-b',
        title: 'd02-b: an edit of b2, read as edit-build',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: edit-build with IMAGE the newest picture, the one b2’s reply returned (b2.png, or b2e.png after the critic’s edit); the writer writes the edit instruction, the default edit rung edits it as b3, the critic looks once; nothing of builds 1 and 2 overwritten.',
      });
      await pageBuild(context, 'd02-b', 3, { case: 'edit-build', image: given(2) });
    },
    CASE_MS,
  );

  it(
    'd02-c: mug.png uploaded with "add steam rising from it" — read as an edit of the upload, b4',
    async (context) => {
      suite.begin(context, {
        id: 'd02-c',
        title: 'd02-c: an edit of an upload, read as edit-upload',
        agents: AGENTS,
        expectation:
          'The image b1’s reply returned, saved as mug.png, is uploaded to /channel/upload-<16 hex>/mug.png; the analyst reads CASE: edit-upload with that IMAGE; the director edits it as b4, no generate; the reply opens "Read as: an edit of your upload mug.png."',
      });
      await writeFile(join(work, UPLOAD_NAME), await channelFile(suite, given(1).slice('/channel/'.length)));
      const build = await scenarioBuild(context, {
        id: 'd02-c',
        n: 4,
        args: ['to=director-1', 'user=alice', `file=${UPLOAD_NAME}`, `message=${UPLOAD_MESSAGE}`],
        message: UPLOAD_MESSAGE,
        reading: { case: 'edit-upload', image: UPLOADED },
      });
      expect(build.reply[0], 'd02-c: the reply names the upload by its name').toBe(
        'Read as: an edit of your upload mug.png.',
      );
    },
    CASE_MS,
  );

  it(
    'd02-d: draw the first mug again, on marble — read as b1 drawn again with a change, on b1’s seed, b5',
    async (context) => {
      suite.begin(context, {
        id: 'd02-d',
        title: 'd02-d: b1 drawn again with a change, read as redo-generate',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-generate with BASE b1; the writer gets b1’s caption and shape to keep, and the change; the director generates b5 on b1’s seed and rung; the record names case redo-generate and base b1; the reply opens "Read as: b1 drawn again with a change: …".',
      });
      await pageBuild(context, 'd02-d', 5, { case: 'redo-generate', base: 'b1' });
    },
    CASE_MS,
  );

  it(
    'd02-e: redo the red glaze edit, green — read as b3’s edit made again with a change, on the image b3 edited, b6; the root holds only the commands’ files',
    async (context) => {
      suite.begin(context, {
        id: 'd02-e',
        title: 'd02-e: b3’s edit made again with a change, read as redo-edit',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-edit with BASE b3; the writer gets b3’s instruction and the change; the director edits the image b3 edited as b6 on b3’s seed and rung; the record names case redo-edit and base b3; the reply opens "Read as: the edit b3 made again with a change: …, on b2.png." (or b2e.png).',
      });
      await pageBuild(context, 'd02-e', 6, { case: 'redo-edit', base: 'b3', on: given(2) });
      expect(await channelRoot(suite), 'the channel root holds only the commands’ files').toEqual(commandFiles(builds));
      // The team's memory (R33), in the results; a server the idle rule stopped is simply absent from a sample.
      const atEnd = homeModelServers(suite.home);
      samples.push(atEnd);
      const peak = peakResident(samples);
      suite.prove(context, [
        {
          claim: 'The team holds two chat models, 19 and 41 GiB in the catalogue (R33, R48 (j))',
          evidence: JSON.stringify({ peak }),
        },
        { claim: 'Its memory after the launch', evidence: JSON.stringify(afterLaunch) },
        { claim: 'Its memory after the last scenario', evidence: JSON.stringify(atEnd) },
      ]);
      expect(
        afterLaunch.map((s) => s.weights).sort((a, b) => a.localeCompare(b)),
        'the launch holds the two chat models',
      ).toEqual(TEAM_WEIGHTS);
      expect(
        peak.filter((s) => !TEAM_WEIGHTS.includes(s.weights)),
        'no sample holds another',
      ).toEqual([]);
    },
    CASE_MS,
  );
});
