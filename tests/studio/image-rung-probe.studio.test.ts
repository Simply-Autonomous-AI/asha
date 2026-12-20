// Which edit rungs move a centred thing (docs/plans/archive/image-generation.md R48 (b), A72; .qa/investigations/2026-12-07-
// ufo-placement.md): the UFO request of 2026-12-07 put to the real image_generation team once on each edit rung of the
// pack's manifest — the message naming the rung, which R14 makes the build's target — and once as a redraw of b18 with
// the placement written in (a redo-generate, on b18's own rung and seed). Each on a channel of its own, b18's picture and
// record (evals/image-correction/fixtures/, the job's own) put at its root first; only the first picture is the probe's,
// so the channel is stopped as soon as b19's preview is written, before any correction. Then, on one more channel holding
// every probe picture, the real critic looks at each beside b18 with the director's own consult and its marks are read
// by the director's judgementOf. results.json — per rung: the pipeline its record names, its seconds, the critic's
// verdict and marks — and a sheet of the pictures, labelled, under evals/image-correction/results/<commit>-probe/,
// written to a run-unique folder and promoted (PRINCIPLES §13). Nothing here is asserted but that each probe ran: what
// moved is read from the record and the sheet, and recorded in the plan (A72) and in RUNG_NOTES. Run on the studio,
// under its GPU lock: npm run eval:studio -- image-rung-probe

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { ANALYSIS, MESSAGE } from '../../evals/image-critic/requests.js';
import { judgementOf, lookAsk } from '../../images/image-generation-director/src/protocol.js';
import { REPO, agentSuite, type AgentSuite } from '../agents/support.js';
import { channelFile, channelRoot, putChannelFile } from '../agents/image-generation-support.js';
import { writeSheet } from './sheet.js';

const PACK = 'image_generation';
const FIXTURES = join(REPO, 'evals', 'image-correction', 'fixtures');
/** The probe's build: the next after b18 on a channel holding only b18. */
const N = 19;
const B = `b${String(N)}`;
/** The redraw: b18 drawn again with the placement written in (R29's redo-generate: b18's caption, rung and seed). */
const REDRAW =
  'Draw b18 again, but with the UFO small and far away at the left side of the picture and the Space Needle at the right side, dirty and not perfectly focused.';
/** One probe's bound: the analyst's and the writer's turns at 300,000, one command at 1,800,000, and the margin. */
const TURNS_MS = 600_000;
const COMMAND_MS = 1_800_000;
const MARGIN_MS = 4_445_000;
const PROBE_MS = TURNS_MS + COMMAND_MS + MARGIN_MS;
/** How often the channel is listed while a probe draws. */
const POLL_MS = 5_000;
const LAUNCH_MS = 600_000;
const STOP_MS = 2_250_000;
const SETUP_MS = 4_300_000;
const CRITIC_MS = 360_000;
const JSON_INDENT = 2;
/** The analyst's items the critic marks by number: the consult carries ANALYSIS, so its items. The probe records the
 * marks only and scores no expectation, so it reads them with judgementOf, not the eval's criticScore. */
const ITEMS = ANALYSIS.items;
if (ITEMS === undefined)
  throw new Error('evals/image-correction/score.ts: ANALYSIS has no items for the critic to mark');
const SHEET_COLUMNS = 3;

interface Manifest {
  readonly commands: readonly {
    readonly name: string;
    readonly ladder?: { readonly rungs: readonly { readonly value: string }[] };
  }[];
}
const EDITS = await (async () => {
  const manifest = JSON.parse(await readFile(join(REPO, 'modules', PACK, 'module.json'), 'utf8')) as Manifest;
  const rungs = manifest.commands.find((c) => c.name === 'edit')?.ladder?.rungs;
  if (rungs === undefined) throw new Error(`modules/${PACK}/module.json: edit has no ladder`);
  return rungs.map((r) => r.value);
})();

/** One probe: its id, its channel and the message. */
interface Probe {
  readonly id: string;
  readonly channel: string;
  readonly message: string;
}
/** What a probe's first picture was made with, from its record. */
interface Made {
  readonly pipeline: string;
  readonly seconds: number;
}
/** The critic's look at it. */
interface Looked {
  readonly verdict: string;
  readonly met: readonly number[];
  readonly unmet: readonly number[];
  readonly answer: string;
}
const PROBES: readonly Probe[] = [
  ...EDITS.map((rung, i) => ({
    id: `edit-${rung}`,
    channel: `probe-${String(i + 1)}`,
    message: `${MESSAGE} (pipeline ${rung})`,
  })),
  { id: 'redraw-hidream-i1-full', channel: 'probe-redraw', message: REDRAW },
];
const LOOK_CHANNEL = 'probe-look';

let suite: AgentSuite;
let work: string;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
const made = new Map<string, Made>();
const looked = new Map<string, Looked>();

beforeAll(async () => {
  suite = await agentSuite('image-rung-probe', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-rung-probe-'));
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** Launches the team on `channel` and puts b18's picture, preview and record at its root. */
async function ready(channel: string): Promise<void> {
  const launch = await suite.asha(['--launch', `team=${PACK}`, `channel=${channel}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
  await Promise.all(
    ['b18.png', 'b18.json', 'b18-preview.png'].map((name) =>
      putChannelFile(suite, join(FIXTURES, name), name, channel),
    ),
  );
}

/** Waits until `name` is at the channel's root, listing it every POLL_MS, at most `boundMs`. */
async function written(channel: string, name: string, until: number): Promise<void> {
  if ((await channelRoot(suite, channel)).includes(name)) return;
  if (Date.now() >= until) throw new Error(`${channel}: ${name} was not written by ${new Date(until).toISOString()}`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await written(channel, name, until);
}

describe('the UFO request on every edit rung, and as a redraw (image-generation R48 (b), A72)', () => {
  PROBES.forEach((probe) => {
    it(
      `${probe.id}: b19 drawn, its preview and record kept`,
      async (context: TestContext) => {
        suite.begin(context, {
          id: probe.id,
          title: `${probe.id}: ${probe.message}`,
          agents: ['director-1', 'artist-1', 'analyst-1', 'writer-1'],
          expectation: 'The team draws b19 for the request; the channel is stopped once its preview is written.',
        });
        await ready(probe.channel);
        const sent = suite.asha(
          [`channel=${probe.channel}`, 'to=director-1', 'user=alice', `message=${probe.message}`],
          PROBE_MS,
        );
        await written(probe.channel, `${B}.json`, Date.now() + PROBE_MS);
        const [png, preview, record] = await Promise.all(
          [`${B}.png`, `${B}-preview.png`, `${B}.json`].map((name) => channelFile(suite, name, probe.channel)),
        );
        const stopped = await suite.asha(['--stop', `channel=${probe.channel}`], STOP_MS);
        expect(stopped.code, stopped.stderr).toBe(0);
        await sent;
        const own = JSON.parse(String(record)) as { pipeline: string; duration_s: number; command: string };
        made.set(probe.id, { pipeline: own.pipeline, seconds: own.duration_s });
        await writeFile(join(work, `${probe.id}.png`), png ?? Buffer.alloc(0));
        await writeFile(join(work, `${probe.id}-preview.png`), preview ?? Buffer.alloc(0));
        expect(own.command, `${probe.id}: b19's command`).toBe(probe.id.startsWith('edit-') ? 'edit' : 'generate');
      },
      PROBE_MS + STOP_MS + LAUNCH_MS,
    );
  });

  it(
    'the critic looks at each probe beside b18; results.json and the sheet written',
    async (context: TestContext) => {
      suite.begin(context, {
        id: 'probe-look',
        title: 'probe-look: the critic on every probe',
        agents: ['critic-1'],
        expectation: 'The critic marks each probe picture against the five items.',
      });
      await ready(LOOK_CHANNEL);
      /** The critic's look at probe i, as the director consults it for a build p<i>: its preview, and b18's beside an
       * edit. One at a time: the critic answers one consult at a time. */
      const look = async (probe: Probe, i: number): Promise<void> => {
        const name = `p${String(i + 1)}`;
        await putChannelFile(suite, join(work, `${probe.id}-preview.png`), `${name}-preview.png`, LOOK_CHANNEL);
        const edited = probe.id.startsWith('edit-') ? '/channel/b18.png' : undefined;
        const rungs = `edit=${made.get(probe.id)?.pipeline ?? 'none'} s=0 quality=none`;
        const consult = lookAsk(i + 1, MESSAGE, rungs, ANALYSIS, edited).replace(
          `/channel/b${String(i + 1)}-preview.png`,
          `/channel/${name}-preview.png`,
        );
        const asked = await suite.send(
          context,
          [`channel=${LOOK_CHANNEL}`, 'to=critic-1', 'user=alice', `message=${consult}`],
          CRITIC_MS,
          { cwd: work },
        );
        expect(asked.code, asked.stderr).toBe(0);
        const answer = asked.stdout.trim();
        const judged = judgementOf(answer, ITEMS);
        looked.set(probe.id, { verdict: judged.verdict.kind, met: judged.met, unmet: judged.unmet, answer });
      };
      await PROBES.reduce(async (before, probe, i) => {
        await before;
        await look(probe, i);
      }, Promise.resolve());
      const final = join(REPO, 'evals', 'image-correction', 'results', `${commit}-probe`);
      const staging = `${final}.partial-${String(process.pid)}`;
      await mkdir(staging, { recursive: true });
      await writeSheet({
        out: join(staging, 'sheet.png'),
        dir: staging,
        previews: await Promise.all(PROBES.map((p) => readFile(join(work, `${p.id}-preview.png`)))),
        labels: PROBES.map(
          (p) =>
            `${p.id} - ${looked.get(p.id)?.verdict ?? 'none'} - not met: ${(looked.get(p.id)?.unmet ?? []).join(',')}`,
        ),
        columns: SHEET_COLUMNS,
      });
      await writeFile(
        join(staging, 'results.json'),
        `${JSON.stringify({ commit, dirty, message: MESSAGE, probes: PROBES.map((p) => ({ ...p, ...made.get(p.id), ...looked.get(p.id) })) }, null, JSON_INDENT)}\n`,
      );
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
      expect(PROBES.filter((p) => !looked.has(p.id)).map((p) => p.id)).toEqual([]);
    },
    CRITIC_MS * (PROBES.length + 1) + LAUNCH_MS,
  );
});
