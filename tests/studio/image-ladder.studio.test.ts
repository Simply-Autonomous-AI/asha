// The image-generation ladders, run for real on the studio (docs/plans/archive/image-generation.md R19, A14): the real
// image_generation team, every rung of both ladders in the pack's manifest once, each through the team — one message that
// names the rung's id, which R14 makes the build's target — and each build asserted by assertBuild
// (tests/agents/image-generation-support.ts) — the analyst reading each generate's message as a new picture and each
// edit's as an edit of the input it names (image-generation R28), the reply's first line saying so — then: the build ran on exactly the named rung, and its own record (b<n>.json,
// whether or not the critic's edit followed) names that pipeline and the sha256 of b<n>.png. The generate rungs draw
// one fixed subject; the edit rungs edit one input, an image this team's own generate made in the same run — the
// generate default rung's b<n>.png, named in each edit's message (R13) — never drawn. While the builds run, the pack's
// server process (its pid from the daemon log's watch line) is sampled with macOS `footprint` every two seconds; a
// rung's peak is the largest phys_footprint sampled within its command's call (R11: RSS leaves out Metal's buffers).
// Then the owner's material, written to a run-unique folder and promoted on success (PRINCIPLES §13):
// evals/image-ladder/results/<commit>/generate-sheet.png and edit-sheet.png — each rung's own preview labelled with its
// id, steps and time — edit-input.png, and results.json (per rung: seconds, the server's peak, the size). The owner
// judges the sheets through the decision queue. Run on the studio, under its GPU lock:
// npm run eval:studio -- image-ladder

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { WATCH_PID_LINE } from '../../src/daemon/process/launcher.js';
import { present } from '../../src/shared/assert-present.js';
import { REPO, agentSuite, type AgentSuite } from '../agents/support.js';
import { daemonLog } from '../agents/team-support.js';
import { assertBuild, channelFile, expectShapedSize, type Build } from '../agents/image-generation-support.js';
import { writeSheet } from './sheet.js';

const run = promisify(execFile);

const PACK = 'image_generation';
/** The one subject every generate rung draws (D2's first scenario's). */
const SUBJECT = 'a ceramic coffee mug with a blue glaze on a wooden table';
/** The one edit every edit rung makes, of the input named in its message. */
const EDIT = 'make the glaze red';
/** One build's bound (image-generation R37 (g) as amended 2026-12-07, the critic's by R48 (j)): the analyst's 300,000, the
 * writer's twelve turns at 300,000 (six, each perhaps asked again: docs/plans/archive/image-team-decides.md R12) and the critic's
 * six at 900,000 (the first and one per correction, up to five), the artist's six commands at
 * 1,800,000 and the 4,445,000 margin; a minute's reads follow. */
const BUILD_MS = 24_545_000;
const READS_MS = 60_000;
const CASE_MS = BUILD_MS + READS_MS;
/** The sheets' and results' bound: Pillow on a few dozen previews. */
const SHEETS_MS = 120_000;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
/** How often the server's footprint is sampled, each sample's bound, and the sheets' columns. */
const SAMPLE_MS = 2000;
const FOOTPRINT_MS = 10_000;
const COLUMNS = 3;
/** One GiB, for results.json's readable figure beside the bytes, rounded to tenths; results.json's indent. */
const GIB = 1_073_741_824;
const TENTHS = 10;
const JSON_INDENT = 2;
/** `footprint -f bytes --noCategories`'s total line, once trimmed: "phys_footprint: 2425288 B" (and not its
 * "phys_footprint_peak: …", the process's whole life's). */
const PHYS_FOOTPRINT = 'phys_footprint: ';
const BYTES = ' B';

/** The phys_footprint `footprint` printed, in bytes, or undefined when it printed none. */
function physFootprint(stdout: string): number | undefined {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(PHYS_FOOTPRINT) && l.endsWith(BYTES));
  const bytes = line?.slice(PHYS_FOOTPRINT.length, -BYTES.length);
  return bytes === undefined || !/^\d{1,20}$/.test(bytes) ? undefined : Number(bytes);
}

/** One rung of a command's ladder in the pack's manifest: its id and steps. */
interface Rung {
  readonly value: string;
  readonly steps: number;
}
interface Manifest {
  readonly commands: readonly {
    readonly name: string;
    readonly ladder?: { readonly default: string; readonly rungs: readonly Rung[] };
  }[];
}

/** Both ladders, read from the manifest the daemon installs: every rung, in rank order. */
const ladders = await (async () => {
  const manifest = JSON.parse(await readFile(join(REPO, 'modules', PACK, 'module.json'), 'utf8')) as Manifest;
  const of = (name: string) => {
    const ladder = manifest.commands.find((c) => c.name === name)?.ladder;
    if (ladder === undefined) throw new Error(`modules/${PACK}/module.json: ${name} has no ladder`);
    return ladder;
  };
  return { generate: of('generate'), edit: of('edit') };
})();
const GENERATE = ladders.generate.rungs;
const EDITS = ladders.edit.rungs;
/** The edit input: the generate default rung's own image, made by this run (its build number is its rank). */
const INPUT_N = GENERATE.findIndex((r) => r.value === ladders.generate.default) + 1;
const INPUT = `/channel/b${String(INPUT_N)}.png`;

/** One sample of the server's phys_footprint, and when it was asked for. */
interface Sample {
  readonly at: number;
  readonly bytes: number;
}

/**
 * Samples the pack's server's phys_footprint every SAMPLE_MS while the suite runs. The pid is the last watch line the
 * daemon logged for the pack's environment (src/daemon/python/server.ts relays it as module.stderr); a sample that
 * fails — the server stopped for idleness or ended — drops the pid, read again next time, and is kept as `lastError`
 * for the assertion that finds a call with no sample.
 */
class FootprintSampler {
  readonly samples: Sample[] = [];
  lastError = 'none';
  private pid: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The sample in flight: one at a time, and the stop waits for it. */
  private inFlight: Promise<void> | undefined;

  constructor(private readonly home: string) {}

  start(): void {
    this.timer = setInterval(() => {
      if (this.inFlight !== undefined) return;
      this.inFlight = this.sample().finally(() => {
        this.inFlight = undefined;
      });
    }, SAMPLE_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.inFlight;
  }

  /** One sample; never rejects: a failure is kept as `lastError`. */
  private async sample(): Promise<void> {
    this.pid ??= this.serverPid();
    if (this.pid === undefined) return;
    const at = Date.now();
    try {
      const { stdout } = await run('footprint', ['-p', String(this.pid), '-f', 'bytes', '--noCategories'], {
        timeout: FOOTPRINT_MS,
        killSignal: 'SIGKILL',
      });
      const bytes = physFootprint(stdout);
      if (bytes === undefined) throw new Error(`footprint -p ${String(this.pid)} named no phys_footprint: ${stdout}`);
      this.samples.push({ at, bytes });
    } catch (error) {
      this.lastError = `${new Date(at).toISOString()} pid ${String(this.pid)}: ${(error as Error).message}`;
      this.pid = undefined;
    }
  }

  private serverPid(): number | undefined {
    const watched = daemonLog(this.home)
      .filter((r) => r['event'] === 'module.stderr' && r['module'] === PACK)
      .map((r) => WATCH_PID_LINE.exec(String(r['line']))?.[1])
      .filter((pid) => pid !== undefined)
      .at(-1);
    return watched === undefined ? undefined : Number(watched);
  }

  /** The largest sample taken within [from, to], ms since the epoch. */
  peakWithin(from: number, to: number, what: string): number {
    const within = this.samples.filter((s) => s.at >= from && s.at <= to).map((s) => s.bytes);
    expect(
      within.length,
      `${what}: the server's footprint sampled in its call (last failure: ${this.lastError})`,
    ).toBeGreaterThan(0);
    return Math.max(...within);
  }
}

/** One rung's outcome, for the sheet and results.json. */
interface Result {
  readonly command: 'generate' | 'edit';
  readonly pipeline: string;
  readonly n: number;
  readonly steps: number;
  /** The command's own time, its record's duration_s. */
  readonly seconds: number;
  /** The build's wall time: the writer, the command, the critic and any edit of its. */
  readonly build_ms: number;
  readonly server_peak_footprint_bytes: number;
  readonly server_peak_footprint_gib: number;
  readonly size: { readonly width: number; readonly height: number };
  readonly image_sha256: string;
  readonly critic_edited: boolean;
  readonly preview: string;
}

let suite: AgentSuite;
let sampler: FootprintSampler;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
const results: Result[] = [];
const previews = new Map<string, Buffer>();

beforeAll(async () => {
  suite = await agentSuite('image-ladder', 'main');
  sampler = new FootprintSampler(suite.home);
  work = await mkdtemp(join(tmpdir(), 'asha-image-ladder-'));
  // No install first: the launch waits for the daemon's start to install the pack in this home (host-pack-auto-install
  // R3; A13), the venv and models found in the warm shared cache.
  const launch = await suite.asha(['--launch', `team=${PACK}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  sampler.start();
}, SETUP_MS);

afterAll(async () => {
  await sampler.stop();
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/**
 * Build n on `rung`, named in its message: assertBuild's records, then the build ran on exactly that rung, and its
 * own record — the returned one, or b<n>.json after the critic's edit — names it and b<n>.png's sha256 (and an edit's,
 * the input as its source); its peak footprint is the largest sampled in the build's own command's call.
 */
async function rungBuild(context: TestContext, command: 'generate' | 'edit', rung: Rung, n: number): Promise<void> {
  const id = `ladder-${command}-${rung.value}`;
  const message =
    command === 'generate'
      ? `${SUBJECT} (pipeline ${rung.value})`
      : `In b${String(INPUT_N)}.png, ${EDIT} (pipeline ${rung.value})`;
  const since = new Date().toISOString();
  const build: Build = await assertBuild({
    suite,
    context,
    id,
    n,
    args: ['to=director-1', 'user=alice', `message=${message}`],
    message,
    timeoutMs: BUILD_MS,
    work,
    pack: PACK,
    reading: command === 'edit' ? { case: 'edit-build', image: INPUT } : { case: 'new' },
  });
  expectShapedSize(build, id);
  expect(build.rung, `${id}: the build ran on the rung its message named`).toBe(rung.value);
  const b = `b${String(n)}`;
  const own = build.edited
    ? (JSON.parse((await channelFile(suite, `${b}.json`)).toString('utf8')) as Record<string, unknown>)
    : build.record;
  const png = await channelFile(suite, `${b}.png`);
  const sha256 = createHash('sha256').update(png).digest('hex');
  expect(
    [own['command'], own['pipeline'], own['image_sha256'], own['source']],
    `${id}: ${b}'s own record names its rung and its image`,
  ).toEqual([command, rung.value, sha256, command === 'edit' ? INPUT : undefined]);
  // The build's own command's call: the first of its command by the artist in the daemon log since the send (an
  // edit build's critic edit, if any, comes after it).
  const call = daemonLog(suite.home, since).find(
    (r) => r['event'] === 'plugin.call' && r['command'] === command && r['agent'] === 'artist-1',
  );
  expect(call, `${id}: the daemon logged the ${command} call`).toBeDefined();
  const ended = Date.parse(String(call?.['ts']));
  const peak = sampler.peakWithin(ended - Number(call?.['durationMs']), ended, id);
  const sampled = own['sampled'] as { readonly width: number; readonly height: number };
  const preview = `${b}-preview.png`;
  previews.set(preview, await channelFile(suite, preview));
  results.push({
    command,
    pipeline: rung.value,
    n,
    steps: Number(own['steps']),
    seconds: Number(own['duration_s']),
    build_ms: build.ms,
    server_peak_footprint_bytes: peak,
    server_peak_footprint_gib: Math.round((peak / GIB) * TENTHS) / TENTHS,
    size: { width: sampled.width, height: sampled.height },
    image_sha256: sha256,
    critic_edited: build.edited,
    preview,
  });
}

describe('the generate ladder: every rung once, on one subject (image-generation R19)', () => {
  GENERATE.forEach((rung, i) => {
    it(
      `${rung.value}: one build named for it runs on it, its record naming it and its image`,
      async (context) => {
        suite.begin(context, {
          id: `ladder-generate-${rung.value}`,
          title: `ladder-generate-${rung.value}: ${SUBJECT}`,
          agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'],
          expectation: `The director aims at ${rung.value}, the message naming it, and runs generate on it as b${String(i + 1)}; the critic looks once; the record names the rung and the image.`,
        });
        await rungBuild(context, 'generate', rung, i + 1);
      },
      CASE_MS,
    );
  });
});

describe('the edit ladder: every rung once, on one input this run generated (image-generation R19)', () => {
  EDITS.forEach((rung, i) => {
    const n = GENERATE.length + i + 1;
    it(
      `${rung.value}: one edit of ${INPUT} named for it runs on it, its record naming it, its image and its source`,
      async (context) => {
        suite.begin(context, {
          id: `ladder-edit-${rung.value}`,
          title: `ladder-edit-${rung.value}: ${EDIT}`,
          agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'],
          expectation: `The director finds b${String(INPUT_N)}.png in the listing, aims at ${rung.value}, the message naming it, and runs edit of ${INPUT} on it as b${String(n)}; the critic looks once; the record names the rung, the image and the source.`,
        });
        await rungBuild(context, 'edit', rung, n);
      },
      CASE_MS,
    );
  });

  it(
    'writes both sheets, the input and results.json under evals/image-ladder/results/<commit>/, promoted on success',
    async () => {
      expect(
        results.map((r) => `${r.command} ${r.pipeline}`),
        'every rung of both ladders built',
      ).toEqual([...GENERATE.map((r) => `generate ${r.value}`), ...EDITS.map((r) => `edit ${r.value}`)]);
      const final = join(REPO, 'evals', 'image-ladder', 'results', commit);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      const input = await channelFile(suite, `b${String(INPUT_N)}.png`);
      await writeFile(join(staging, 'edit-input.png'), input);
      await Promise.all(
        (['generate', 'edit'] as const).map((command) => {
          const rows = results.filter((r) => r.command === command);
          return writeSheet({
            out: join(staging, `${command}-sheet.png`),
            dir: staging,
            previews: rows.map((r) => present(previews.get(r.preview), `${r.preview}, read after its build`)),
            labels: rows.map((r) => `${r.pipeline} - ${String(r.steps)} steps - ${String(r.seconds)} s`),
            columns: COLUMNS,
          });
        }),
      );
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify(
          {
            commit,
            dirty,
            subject: SUBJECT,
            edit: EDIT,
            edit_input: {
              image: INPUT,
              pipeline: ladders.generate.default,
              sha256: createHash('sha256').update(input).digest('hex'),
            },
            rungs: results,
          },
          null,
          JSON_INDENT,
        )}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
    },
    SHEETS_MS,
  );
});
