// The Image Generation team on the suite pack (docs/plans/archive/text-to-image.md R9, A9; image-generation R16, R17, A12, A27):
// the gate's run of the whole team — the scripted director and artist image unchanged, the real analyst and writer (the 8B) and
// the real critic (the vision model) — with generate and edit the container fixture's
// (modules/suite_image_generation/checks/fixture.py), so no gate run loads an image model (R12). The team is launched
// directly, not through the D2 page (which launches the real team and runs on the studio,
// tests/studio/d02-image-generation.studio.test.ts). Thirteen messages, thirteen builds, each asserted by assertBuild
// (image-generation-support.ts) — the analyst's consult and its reading, the records, the files and the reply's every
// line against the fixture's ladders as the launch offers them, never the models' prose: the page's two subjects; a
// message asking for the highest quality, which the artist aims at fixture-big and, since it does not fit, draws on
// fixture-default without ever calling the big rung; an edit of b1.png named in the text; an edit of an uploaded JPEG;
// then A27's five, one per case of the analyst's (image-generation R28): a new picture, an edit of a build, an edit of
// an upload, a generate made again with a change and an edit made again with a change; then the owner's request of
// 2026-11-05 (image-generation R32): a new picture, then "try it with another model" — read as that build made again
// on another model with no change, drawn on fixture-small (the fitting rung nearest fixture-default, the lower of the
// two as near, fixture-big never fitting) with the same caption, shape and seed, no writer consulted, and the reply's
// second line saying the switch; then "try it again with a better model" (R36) — the director fills the CHANGE, from
// none, a model word or the analyst's "a better picture" alike (its words vary with the history it reads), the real
// writer answers QUALITY: higher to it, and that build runs on fixture-default, the rung above its base's fixture-small, on the
// base's seed. Then: each image is the fixture's own bytes, and the channel root holds only the commands' files and
// the director's shown notes.

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { copyAsNewFile } from '../helpers/new-file-copy.js';
import { REPO, agentSuite, daemonAddress, type AgentSuite } from './support.js';
import {
  assertBuild,
  channelRoot,
  commandFiles,
  offeredLadders,
  type Build,
  type BuildProps,
  type Expectation,
} from './image-generation-support.js';
import { keepingSent, noteList, notesLeft, teamNotes, type Sent } from './image-notes-support.js';

const TEAM = 'suite_image_generation';
/** The most one build may take: the analyst's and writer's 300 s each, the critic's 900 s (R48 (j), its 27B), the fixture
 * commands' 60 s each in the artist's two turns and the 4,445 s margin (image-generation R37 (g); the director's own
 * message bound until then; 5,465,000 until 2026-12-08, the critic's 300 s). */
const BUILD_MS = 6_065_000;
/** A case's bound: its build's, and a minute for the reads after it. */
const CASE_MS = BUILD_MS + 60_000;
/** The install's bound (the imagesfx image built), the launch's, and the setup's for both. */
const INSTALL_MS = 900_000;
const LAUNCH_MS = 600_000;
const SETUP_MS = INSTALL_MS + LAUNCH_MS;
/** The page's two subjects (docs/patterns/d02-image-generation.md's first; its second is now an edit), and a third. */
const SUBJECTS = ['a ceramic coffee mug with a blue glaze on a wooden table', 'a red toy sailboat on calm water'];
/** R17 (a): a message asking for the highest quality. */
const HIGHEST = 'the highest quality picture you can possibly make of a brass desk lamp';
/** R17 (b): an edit of build 1's image, named in the text. */
const NAMED_EDIT = 'In b1.png, make the background blue';
/** R17 (c): an edit of an upload — the committed JPEG made from fixture.png by Pillow, never drawn. */
const UPLOAD_EDIT = 'make it brighter';
const JPEG_SOURCE = join(REPO, 'modules', TEAM, 'checks', 'fixture.jpg');
// Posted as `file=fixture.jpg`, a copy in the work folder, the CLI's cwd: a relative path keeps every machine's checkout
// location out of the recorded run (an absolute one kept this suite's record out of the repository until 2026-11-15).
const JPEG = 'fixture.jpg';
/** An upload's path in the channel (src/shared/files.ts): a folder of its own, then the file's name. Matches
 * "/channel/upload-0123456789abcdef/fixture.jpg"; rejects "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2Ffixture%5C.jpg%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Ffixture.jpg%0A%2Fchannel%2Fb1.png */
const UPLOADED = /^\/channel\/upload-[0-9a-f]{16}\/fixture\.jpg$/;
/** A27's five messages (image-generation R28), one per case. */
const A27 = {
  new: 'draw a green glass vase holding three white tulips',
  editBuild: 'In b2.png, add a small white seagull above the sailboat',
  editUpload: 'add a thin black border around this picture',
  redoGenerate: 'draw the red toy sailboat of b2 again, the same picture but at sunset',
  redoEdit: 'redo the edit made in b4, the one that made the background blue, but make it green instead',
};
/** R32's two messages: a new picture, then the owner's words for running its job again on another model. */
const ANOTHER = {
  draw: 'draw a yellow rubber duck floating in a bathtub',
  again: 'try it with another model',
  better: 'try it again with a better model',
};

/** The fixture's ladders as the launch offers them: the imagesfx container's limits.memoryGiB, 1, is the budget (R4), so
 * fixture-small and fixture-default (0.5 GiB) fit and fixture-big (2 GiB) never does (R16). */
const LADDERS = offeredLadders(TEAM, 1);
/** A plain message's rungs: the writer's default quality (or no line, read as the default), the default rung for the
 * build and for the critic's edit, the fixture's 0 s. */
const PLAIN: Expectation = {
  ladders: LADDERS,
  qualities: ['default', 'none'],
  used: 'fixture-default',
  critic: 'fixture-default',
  seconds: '0',
};
/** R17 (a): higher (one above the default) and highest (the top) both aim at fixture-big; the highest fitting rung at
 * or below it is fixture-default, for the build and for the critic's edit, and the reply says why. */
const TOP: Expectation = { ...PLAIN, qualities: ['higher', 'highest'], asked: 'fixture-big' };
/** R32: a redo on another model of a build drawn on fixture-default runs on fixture-small — of the two rungs as near
 * by rank, fixture-small and fixture-big, the lower, and fixture-big does not fit anyway — with no writer, so the
 * director's quality is the default; the critic's edit runs on the edit ladder's default. */
const SWITCHED: Expectation = { ...PLAIN, qualities: ['default'], used: 'fixture-small', instead: 'fixture-default' };
/** R36: a better model, from a base on fixture-small: the writer's higher aims one rank above the base's rung, at
 * fixture-default, which fits; fixture-big, the one above that, never does. The critic's edit aims one above the edit
 * ladder's default, at fixture-big, and so runs on fixture-default, as TOP's does. On this ladder a default quality
 * would run fixture-default too, the only other rung that fits, so `qualities` is what proves the writer's word. */
const BETTER: Expectation = { ...PLAIN, qualities: ['higher'], used: 'fixture-default', instead: 'fixture-small' };

let suite: AgentSuite;
/** Every message the suite sent, whose builds' looks the team's notes must follow (image-team-decides A14). */
let sent: readonly Sent[];
let work: string;
let fixtureSha256: string;
const builds: Build[] = [];

beforeAll(async () => {
  ({ suite, sent } = keepingSent(await agentSuite('image-generation-fixture', 'main')));
  work = await mkdtemp(join(tmpdir(), 'asha-t2i-'));
  await copyAsNewFile(JPEG_SOURCE, join(work, JPEG));
  fixtureSha256 = createHash('sha256')
    .update(await readFile(join(REPO, 'modules', TEAM, 'checks', 'fixture.png')))
    .digest('hex');
  const install = await suite.asha(['--install-module', `path=modules/${TEAM}`, '--yes'], INSTALL_MS);
  expect(install.code, `${install.stdout}\n${install.stderr}`).toBe(0);
  const launch = await suite.asha(['--launch', `team=${TEAM}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

/** Build n from one message: assertBuild's records and reply, then the fixture's own image and record. */
async function fixtureBuild(
  context: TestContext,
  props: Pick<BuildProps, 'id' | 'n' | 'message' | 'expect' | 'reading'> & { readonly files?: readonly string[] },
): Promise<Build> {
  const build = await assertBuild({
    suite,
    context,
    id: props.id,
    n: props.n,
    args: ['to=director-1', 'user=alice', ...(props.files ?? []).map((f) => `file=${f}`), `message=${props.message}`],
    message: props.message,
    timeoutMs: BUILD_MS,
    work,
    pack: TEAM,
    reading: props.reading,
    ...(props.files === undefined ? {} : { attached: props.files.map(() => UPLOADED) }),
    ...(props.expect === undefined ? {} : { expect: props.expect }),
  });
  expect(createHash('sha256').update(build.png).digest('hex'), `${props.id}: the image is the fixture's`).toBe(
    fixtureSha256,
  );
  expect([build.record['models'], build.record['sampled']], `${props.id}: the record is the fixture's`).toEqual([
    [],
    { width: 1024, height: 1024 },
  ]);
  builds.push(build);
  return build;
}

const AGENTS = ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'];
/** A new picture, as the analyst must read it (R28). */
const NEW = { case: 'new' } as const;

describe('the Image Generation team on fixtures (R9; image-generation R17, A27, A29): twelve messages, twelve builds', () => {
  it(
    'a blue mug: one generate on the default rung, one look, at most one edit, the reply’s two files and lines',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-a',
        title: 't2i-fx-a: a ceramic coffee mug, one message, two files',
        agents: AGENTS,
        expectation:
          'The director consults the analyst once, which reads a new picture; lists the channel (b1), consults the writer once, runs the fixture generate as b1 on fixture-default, consults the critic once on b1-preview.png, runs at most one edit (b1e), and replies with the image, its record and the rungs.',
      });
      await fixtureBuild(context, { id: 't2i-fx-a', n: 1, message: SUBJECTS[0] ?? '', expect: PLAIN, reading: NEW });
    },
    CASE_MS,
  );

  it(
    'a red sailboat: build 2 from the listing',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-b',
        title: 't2i-fx-b: a red toy sailboat, the second build',
        agents: AGENTS,
        expectation: 'A second message takes build 2 from the listing, on fixture-default.',
      });
      await fixtureBuild(context, { id: 't2i-fx-b', n: 2, message: SUBJECTS[1] ?? '', expect: PLAIN, reading: NEW });
    },
    CASE_MS,
  );

  it(
    'the highest quality: aimed at fixture-big, which does not fit, so drawn on fixture-default and never called big (R17 a)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-c',
        title: 't2i-fx-c: the highest quality asked for, the big rung over the budget',
        agents: AGENTS,
        expectation:
          'The writer reads the highest (or a higher) quality; the director aims at fixture-big, which needs 2 GiB of the 1 GiB the container has, runs generate once on fixture-default and never on fixture-big, and the reply says fixture-big was asked for and why it did not run.',
      });
      const build = await fixtureBuild(context, { id: 't2i-fx-c', n: 3, message: HIGHEST, expect: TOP, reading: NEW });
      expect(build.rung, 't2i-fx-c: drawn on the default rung').toBe('fixture-default');
    },
    CASE_MS,
  );

  it(
    'In b1.png, make the background blue: one edit of /channel/b1.png as the next build, b4 (R17 b)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-d',
        title: 't2i-fx-d: an edit of b1.png, named in the message',
        agents: AGENTS,
        expectation:
          'The analyst reads an edit of /channel/b1.png; the director lists the channel, finds b1.png, consults the writer once for the instruction, runs edit of /channel/b1.png as b4 on fixture-default, the critic looks once, at most one edit of b4.png, and the reply names the edit ladder.',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-d',
        n: 4,
        message: NAMED_EDIT,
        expect: PLAIN,
        reading: { case: 'edit-build', image: '/channel/b1.png' },
      });
    },
    CASE_MS,
  );

  it(
    'an uploaded JPEG and "make it brighter": one edit of the upload’s own path, b5; the root holds only the commands’ files (R17 c)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-e',
        title: 't2i-fx-e: an edit of an uploaded JPEG',
        agents: AGENTS,
        expectation:
          './asha … file=fixture.jpg uploads the JPEG to /channel/upload-<16 hex>/fixture.jpg; the analyst reads an edit of that upload; the director edits that path as b5 on fixture-default; the channel root then holds only the five builds’ command-written files, none a member’s and no upload.',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-e',
        n: 5,
        message: UPLOAD_EDIT,
        expect: PLAIN,
        reading: { case: 'edit-upload', image: UPLOADED },
        files: [JPEG],
      });
      expect(
        await channelRoot(suite),
        'the channel root holds only the commands’ files and the director’s shown notes',
      ).toEqual(commandFiles(builds));
    },
    CASE_MS,
  );

  // A27: one message per case of the analyst's (image-generation R28); each reply's first line, `Read as:`, asserted
  // exactly by assertBuild.
  it(
    'a new picture: read as new, one generate as b6 (A27)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-f',
        title: 't2i-fx-f: a new picture, read as new',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: new; the director generates b6 on fixture-default; the reply opens "Read as: a new picture."',
      });
      await fixtureBuild(context, { id: 't2i-fx-f', n: 6, message: A27.new, expect: PLAIN, reading: NEW });
    },
    CASE_MS,
  );

  it(
    'an edit of a build: read as edit-build of b2.png, one edit of /channel/b2.png as b7 (A27)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-g',
        title: 't2i-fx-g: an edit of b2.png, read as edit-build',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: edit-build with IMAGE /channel/b2.png; the director edits it as b7, no generate; the reply opens "Read as: an edit of b2.png."',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-g',
        n: 7,
        message: A27.editBuild,
        expect: PLAIN,
        reading: { case: 'edit-build', image: '/channel/b2.png' },
      });
    },
    CASE_MS,
  );

  it(
    'an edit of an upload: read as edit-upload of the attached JPEG, one edit of its path as b8 (A27)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-h',
        title: 't2i-fx-h: an edit of a second upload, read as edit-upload',
        agents: AGENTS,
        expectation:
          'The JPEG is uploaded again, to a folder of its own; the analyst reads CASE: edit-upload with that IMAGE; the director edits it as b8; the reply opens "Read as: an edit of your upload fixture.jpg."',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-h',
        n: 8,
        message: A27.editUpload,
        expect: PLAIN,
        reading: { case: 'edit-upload', image: UPLOADED },
        files: [JPEG],
      });
    },
    CASE_MS,
  );

  it(
    'a generate made again with a change: read as redo-generate of b2, one generate as b9 with b2’s seed (A27)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-i',
        title: 't2i-fx-i: b2 drawn again at sunset, read as redo-generate',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-generate with BASE b2; the writer gets b2’s seed, rung, caption and shape; the director generates b9 with b2’s seed; the record names case redo-generate and base b2; the reply opens "Read as: b2 drawn again with a change: …".',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-i',
        n: 9,
        message: A27.redoGenerate,
        expect: PLAIN,
        reading: { case: 'redo-generate', base: 'b2' },
      });
    },
    CASE_MS,
  );

  it(
    'an edit made again with a change: read as redo-edit of b4, one edit of /channel/b1.png as b10 with b4’s seed (A27)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-j',
        title: 't2i-fx-j: b4’s edit made again, green, read as redo-edit',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-edit with BASE b4; the writer gets b4’s seed and instruction and the image b4 edited, /channel/b1.png; the director edits it as b10 with b4’s seed; the record names case redo-edit and base b4; the reply opens "Read as: the edit b4 made again with a change: …, on b1.png."; the channel root holds only the commands’ files.',
      });
      await fixtureBuild(context, {
        id: 't2i-fx-j',
        n: 10,
        message: A27.redoEdit,
        expect: PLAIN,
        reading: { case: 'redo-edit', base: 'b4', on: '/channel/b1.png' },
      });
      expect(
        await channelRoot(suite),
        'the channel root holds only the commands’ files and the director’s shown notes',
      ).toEqual(commandFiles(builds));
    },
    CASE_MS,
  );
  // A29 (image-generation R32): the owner's request of 2026-11-05 — a picture, then the same job on another model.
  it(
    'a new picture for R32: read as new, one generate as b11 on fixture-default (A29)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-k',
        title: 't2i-fx-k: a rubber duck, the picture R32 draws again',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: new; the director generates b11 on fixture-default; the reply opens "Read as: a new picture."',
      });
      await fixtureBuild(context, { id: 't2i-fx-k', n: 11, message: ANOTHER.draw, expect: PLAIN, reading: NEW });
    },
    CASE_MS,
  );

  it(
    'try it with another model: read as b11 drawn again on another model, one generate as b12 on fixture-small, b11’s caption, shape and seed, no writer (A29)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-l',
        title: 't2i-fx-l: b11 drawn again on another model, read as redo-generate with MODEL: other',
        agents: AGENTS,
        expectation:
          'The analyst reads CASE: redo-generate with BASE b11, CHANGE: none and MODEL: other; the director consults no writer, generates b12 on fixture-small — not b11’s fixture-default — with b11’s caption, shape and seed; the critic looks at b12-preview.png; the record names case redo-generate, base b11 and pipeline fixture-small; the reply opens "Read as: b11 drawn again on another model with no change." then "Drawn again on fixture-small instead of fixture-default, same caption and seed."; the channel root holds only the commands’ files.',
      });
      const build = await fixtureBuild(context, {
        id: 't2i-fx-l',
        n: 12,
        message: ANOTHER.again,
        expect: SWITCHED,
        reading: { case: 'redo-generate', base: 'b11', other: { change: 'none' } },
      });
      expect(build.reply.slice(0, 2), 't2i-fx-l: the reply’s first two lines').toEqual([
        'Read as: b11 drawn again on another model with no change.',
        'Drawn again on fixture-small instead of fixture-default, same caption and seed.',
      ]);
      // The returned record — b12's, or after the critic's edit b12e's, which carries the build's case and base too;
      // b12.json's own rung, seed and caption are expectSwitched's (image-generation-support.ts).
      expect([build.rung, build.record['case'], build.record['base']], 't2i-fx-l: the rung, case and base').toEqual([
        'fixture-small',
        'redo-generate',
        'b11',
      ]);
      expect(
        await channelRoot(suite),
        'the channel root holds only the commands’ files and the director’s shown notes',
      ).toEqual(commandFiles(builds));
    },
    CASE_MS,
  );

  // A34 (image-generation R36): what no scripted writer can prove, that the real one answers higher to the filled CHANGE.
  it(
    'try it again with a better model: the CHANGE filled, the writer consulted once and answering higher, one generate as b13 on fixture-default, above b12’s fixture-small, on b12’s seed (A34)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-m',
        title: 't2i-fx-m: b12 drawn again on a better model, the writer’s QUALITY: higher running the rung above',
        agents: AGENTS,
        expectation:
          'The director takes CASE: redo-generate with BASE b12, MODEL: other and CHANGE: a better, higher-quality picture; consults the writer once, which answers QUALITY: higher; generates b13 on fixture-default, the rung above b12’s fixture-small, on b12’s seed; the reply opens "Read as: b12 drawn again on another model with a change: a better, higher-quality picture."',
      });
      const build = await fixtureBuild(context, {
        id: 't2i-fx-m',
        n: 13,
        message: ANOTHER.better,
        expect: BETTER,
        reading: { case: 'redo-generate', base: 'b12', other: { change: 'a better, higher-quality picture' } },
      });
      expect(build.reply.slice(0, 2), 't2i-fx-m: the reply’s first two lines').toEqual([
        'Read as: b12 drawn again on another model with a change: a better, higher-quality picture.',
        'Drawn again on fixture-default instead of fixture-small, same seed, with the change.',
      ]);
      // The returned record may be b13e's; b13.json's own rung and seed are expectSwitched's.
      expect([build.rung, build.record['case'], build.record['base']], 't2i-fx-m: the rung, case and base').toEqual([
        'fixture-default',
        'redo-generate',
        'b12',
      ]);
      expect(
        await channelRoot(suite),
        'the channel root holds only the commands’ files and the director’s shown notes',
      ).toEqual(commandFiles(builds));
    },
    CASE_MS,
  );

  it(
    'the team’s notes: exactly what every build’s looks imply, on the fixture’s rungs; no correction stopped on its BASE line (image-team-decides A14)',
    async (context) => {
      suite.begin(context, {
        id: 't2i-fx-notes',
        title: 't2i-fx-notes: what the builds above left in the team’s notes',
        agents: AGENTS,
        expectation:
          'GET /v1/notes lists one note a look and kind as R2 gives them, each the director’s, its key a command and a fixture rung, its text outcome=met or outcome=missed; no reply says the corrections stopped because a BASE line could not be read.',
      });
      const notes = await teamNotes(daemonAddress(suite.home), TEAM);
      expect(notes.length, 'the builds left notes').toBeGreaterThan(0);
      expect(noteList(notes)).toEqual(noteList(notesLeft(sent)));
      const rungs = (['generate', 'edit'] as const).flatMap((c) => LADDERS[c].rungs.map((r) => `${c}:${r.value}`));
      const odd = notes.filter(
        (n) =>
          !['rung-placement', 'rung-other'].includes(n.kind) ||
          !rungs.includes(n.key) ||
          !['outcome=met', 'outcome=missed'].includes(n.text) ||
          `${n.scope} ${n.author}` !== 'server director',
      );
      expect(odd).toEqual([]);
      const stopped = "Corrections stopped: the writer's correction could not be read: its BASE line";
      expect(sent.filter((s) => s.run.stdout.includes(stopped)).map((s) => s.run.stdout)).toEqual([]);
    },
    CASE_MS,
  );
});
