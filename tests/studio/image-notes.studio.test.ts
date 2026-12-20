// The team remembers, end to end, on the studio with the real models (docs/plans/archive/image-team-decides.md A15): the real
// image_generation team, in a home of its own, is sent the UFO picture b18 twice, by two users on two channels, the
// daemon stopped and started between them. The first asks for the UFO at the far left and a marigold sky; the second for
// the UFO alone. Each build is asserted whole (assertBuild, tests/agents/image-generation-support.ts). Then, after each:
// the server's notes are exactly what the builds' looks imply (R2); after the second, its first writer consult is, to the
// character, the director's own text with the Note lines R5 takes from the first build's rung-placement notes; and the
// first user's word, marigold, is in no consult of the second build and in no file of the team's notes.
//
// What the notes show goes to evals/image-choice/results/<commit>-notes/ (results.json and every picture's preview, for
// whoever runs this to look at), written to a run-unique folder and promoted (PRINCIPLES §13): its `measure` says, for
// each command, which models made a placement and which would start a job by R8, which decides the plan's step 9.
// Run once, on the studio, under its GPU lock: npm run eval:studio -- image-notes

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { laddersOf } from '../../evals/image-choice/score.js';
import { RESULTS_PATHS } from '../../evals/patterns/selection.js';
import { analysisOf, placementOf, writerAsk } from '../../images/image-generation-director/src/protocol.js';
import {
  buildsOf,
  kindsHeld,
  noteLines,
  notedRungRefusal,
  type ReadNote,
} from '../../images/image-generation-director/src/team-notes.js';
import { present } from '../../src/shared/assert-present.js';
import { assertBuild, channelFile, channelRoot, type Build } from '../agents/image-generation-support.js';
import { keepingSent, noteList, notesLeft, teamNotes, texts, type Sent } from '../agents/image-notes-support.js';
import { STOP_MS } from '../agents/suite-bounds.js';
import { REPO, agentSuite, daemonAddress, type AgentSuite } from '../agents/support.js';

const PACK = 'image_generation';
const PICTURE = join(REPO, 'evals', 'image-correction', 'fixtures', 'b18.png');
/** The name the picture is sent under: not a build's, which the director would read as one. */
const UPLOAD_NAME = 'ufo.png';
/** An upload's path in the channel (src/shared/files.ts). Matches "/channel/upload-0123456789abcdef/ufo.png"; rejects
 * "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2Fufo%5C.png%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fufo.png%0A%2Fchannel%2Fb1.png */
const UPLOADED = /^\/channel\/upload-[0-9a-f]{16}\/ufo\.png$/;
/** The word only the first user says. Matches "Marigold"; rejects "gold". Tester:
 * https://regex101.com/?regex=marigold&testString=Marigold%0Agold&flags=i */
const FIRST_USERS_WORD = /marigold/i;
const FIRST = {
  id: 'notes-a',
  channel: 'notes-a',
  user: 'alice',
  message: 'Move the UFO to the far left side of the picture and make the sky marigold.',
};
const SECOND = {
  id: 'notes-b',
  channel: 'notes-b',
  user: 'bob',
  message: 'Move the UFO to the far left side of the picture.',
};
/** One build's bound (image-team-decides R12), and a minute's reads. */
const BUILD_MS = 24_545_000;
const READS_MS = 60_000;
/** The launch's bound, and the setup's: the first launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const CASE_MS = STOP_MS + LAUNCH_MS + BUILD_MS + READS_MS;
const JSON_INDENT = 2;
const AGENTS = ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'];

const git = (args: readonly string[]): string => execFileSync('git', [...args], { cwd: REPO, encoding: 'utf8' }).trim();
const commit = git(['rev-parse', 'HEAD']);
const status = git([
  'status',
  '--porcelain',
  '--',
  '.',
  ...[...RESULTS_PATHS, 'evals/image-choice/results/'].map((p) => `:!${p}`),
]);

let suite: AgentSuite;
let sent: readonly Sent[];
let work: string;
let upload: string;
const builds: Build[] = [];
const previews = new Map<string, Buffer>();

async function launch(channel: string): Promise<void> {
  const run = await suite.asha(['--launch', `team=${PACK}`, `channel=${channel}`], LAUNCH_MS);
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
}

beforeAll(async () => {
  ({ suite, sent } = keepingSent(await agentSuite('image-notes', FIRST.channel)));
  work = await mkdtemp(join(tmpdir(), 'asha-image-notes-'));
  upload = join(work, UPLOAD_NAME);
  await copyFile(PICTURE, upload);
  await launch(FIRST.channel);
}, SETUP_MS);

/** The models' placements as step 9 needs them (the plan's step 8): per command, the counts, the models that made one,
 * and those R8's condition 5 would start a job on in place of the command's usual model. */
function measureOf(noted: readonly ReadNote[]): unknown {
  const { counts } = buildsOf(noted);
  const ladders = laddersOf(JSON.parse(readFileSync(join(REPO, 'modules', PACK, 'module.json'), 'utf8')));
  return Object.fromEntries(
    (['edit', 'generate'] as const).map((command) => {
      const placed = counts.filter((c) => c.command === command && c.kind === 'placement');
      const lines = noteLines(counts, [command], ['placement']);
      const usual = ladders[command].default;
      const steers = placed.filter((c) => c.rung !== usual && notedRungRefusal(usual, c.rung, lines) === undefined);
      const made = placed.filter((c) => c.made > 0).map((c) => c.rung);
      return [command, { usual, counts: placed, made, steers: steers.map((c) => c.rung) }];
    }),
  );
}

/** The server's notes and their measure; or why they cannot be read, as when a launch failed and no daemon answers: the
 * builds and their pictures are recorded all the same. */
async function noted(): Promise<Record<string, unknown>> {
  try {
    const notes = await teamNotes(daemonAddress(suite.home), PACK);
    return { measure: measureOf(notes), notes };
  } catch (error) {
    return { notesUnread: error instanceof Error ? error.message : String(error) };
  }
}

/** The run's record, whatever it showed: a red run is read from it too. */
async function record(): Promise<void> {
  if (sent.length === 0) return;
  const final = join(REPO, 'evals', 'image-choice', 'results', `${commit}-notes`);
  const staging = `${final}.partial-${String(process.pid)}`;
  await mkdir(staging, { recursive: true });
  const rows = builds.map((b) => ({
    channel: b.channel,
    headline: b.name,
    corrections: b.corrections,
    rung: b.rung,
    verdict: b.verdict,
    analysis: b.analysis,
    reply: b.reply,
    ms: b.ms,
  }));
  const run = {
    commit,
    dirty: status !== '',
    status,
    builds: rows,
    writer: sent.map((s) => ({ channel: s.channel, consults: texts(s, 'director-1', 'writer-1') })),
  };
  await Promise.all([...previews].map(([name, bytes]) => writeFile(join(staging, name), bytes)));
  await writeFile(
    join(staging, 'results.json'),
    `${JSON.stringify({ ...run, ...(await noted()) }, null, JSON_INDENT)}\n`,
  );
  await rm(final, { recursive: true, force: true });
  await rename(staging, final);
}

afterAll(async () => {
  try {
    await record();
  } finally {
    await suite.finish();
    await rm(work, { recursive: true, force: true });
  }
});

/** One user's build on their own new channel, asserted whole; its previews kept; then the server's notes exactly what
 * every build so far implies (R2), each the director's, for the whole server. */
async function built(context: Parameters<AgentSuite['begin']>[0], who: typeof FIRST): Promise<void> {
  suite.begin(context, {
    id: who.id,
    title: `${who.id}: ${who.message}`,
    agents: AGENTS,
    expectation: 'An edit of the upload, then the server’s notes exactly what the builds’ looks imply.',
  });
  try {
    builds.push(
      await assertBuild({
        suite,
        context,
        id: who.id,
        n: 1,
        args: [
          `channel=${who.channel}`,
          'to=director-1',
          `user=${who.user}`,
          `file=${upload}`,
          `message=${who.message}`,
        ],
        message: who.message,
        timeoutMs: BUILD_MS,
        work,
        pack: PACK,
        reading: { case: 'edit-upload', image: UPLOADED },
        attached: [UPLOADED],
        channelOf: () => who.channel,
      }),
    );
  } finally {
    // A red build's pictures are looked at too, and its channel is gone with the daemon.
    const made = (await channelRoot(suite, who.channel)).filter((name) => name.endsWith('-preview.png'));
    for (const name of made) previews.set(`${who.channel}-${name}`, await channelFile(suite, name, who.channel));
  }
  const notes = await teamNotes(daemonAddress(suite.home), PACK);
  expect(noteList(notes), `${who.id}: the server's notes`).toEqual(noteList(notesLeft(sent)));
  expect([...new Set(notes.map((n) => `${n.scope} ${n.author}`))]).toEqual(['server director']);
}

/** Every file under a folder, with its text. */
async function filesUnder(dir: string): Promise<{ readonly path: string; readonly text: string }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map(async (path) => ({ path, text: await readFile(path, 'utf8') })),
  );
}

describe('the team remembers what its models made and missed (image-team-decides A15)', () => {
  it(
    'notes-a: alice’s UFO to the far left and a marigold sky; the notes are what its looks imply',
    (context) => built(context, FIRST),
    CASE_MS,
  );

  it(
    'notes-b: after a restart, bob’s UFO to the far left; his writer is told what alice’s build showed, and none of her words',
    async (context) => {
      const [first] = sent;
      const before = notesLeft(first === undefined ? [] : [first]);
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      await launch(SECOND.channel);
      await built(context, SECOND);
      const run = present(sent.at(-1), 'notes-b, just sent');
      const build = present(builds.at(-1), 'notes-b, just built');
      const read = analysisOf(build.analysis.join('\n'));
      if (!read.ok) throw new Error(`notes-b: its analysis does not read: ${read.why}`);
      // R5: the kinds bob's reading holds — its placing item's, and `other` if the analyst listed anything more.
      const kinds = kindsHeld(
        (read.analysis.items ?? []).map((i) => (placementOf(i) === undefined ? 'other' : 'placement')),
      );
      const notes = noteLines(buildsOf(before).counts, ['edit'], kinds);
      expect(notes, 'notes-b: alice’s build left a placement note of an edit model').toContainEqual(
        expect.stringMatching(/^Note: edit \S+ placement: /),
      );
      const image = present(build.image, 'the upload bob edited');
      expect(texts(run, 'director-1', 'writer-1')[0], 'notes-b: the first writer consult').toBe(
        writerAsk({ analysis: read.analysis, image, notes, message: SECOND.message }),
      );
      const asked = ['analyst-1', 'writer-1', 'artist-1', 'critic-1'].flatMap((m) => texts(run, 'director-1', m));
      expect(asked.filter((text) => FIRST_USERS_WORD.test(text))).toEqual([]);
      // Alice's own consults do say it, so its absence above is seen, not assumed.
      expect(texts(present(first, 'notes-a'), 'director-1', 'writer-1')[0]).toMatch(FIRST_USERS_WORD);
      const files = await filesUnder(join(suite.home, 'state', 'teams'));
      expect(files.length, 'the team’s notes are files there').toBeGreaterThan(0);
      expect(files.filter((f) => FIRST_USERS_WORD.test(f.text)).map((f) => f.path)).toEqual([]);
    },
    CASE_MS,
  );
});
