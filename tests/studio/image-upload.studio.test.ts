// An edit of an uploaded image, on the real team, on the studio (docs/plans/archive/image-generation.md R13, R19, A14): the
// real image_generation team first draws one fixed subject on its generate default rung (build 1) — so the upload is an
// image this team's own generate made, never drawn — and that b1.png, read from the channel, is sent back with
// `./asha … file=<it>` and a message naming no image (build 2). assertBuild (tests/agents/image-generation-support.ts)
// holds the edit to the attachment: the analyst's consult naming it as attached and its reading edit-upload of exactly
// that path (image-generation R27, R28), the reply's first line `Read as: an edit of your upload mug.png.`; no generate, one user edit reading exactly the upload's
// /channel/upload-<16 hex>/<name> path, the writer's instruct consult naming it. Then: the bytes at that path are the
// file sent, and build 2's own record (b2.json, whether or not the critic's edit followed) names the edit command, the
// rung the reply named, its image's sha256 and the upload's path as its `source`. Run on the studio, under its GPU
// lock: npm run eval:studio -- image-upload

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { agentSuite, type AgentSuite } from '../agents/support.js';
import {
  assertBuild,
  channelFile,
  channelRoot,
  commandFiles,
  expectShapedSize,
  type Build,
} from '../agents/image-generation-support.js';

const PACK = 'image_generation';
/** Build 1's subject (D2's first scenario's), and build 2's edit of it. */
const SUBJECT = 'a ceramic coffee mug with a blue glaze on a wooden table';
const EDIT = 'make the glaze red';
/** The name the upload is sent under. */
const UPLOAD_NAME = 'mug.png';
/** An upload's path in the channel (src/shared/files.ts): a folder of its own, then the file's name. Matches
 * "/channel/upload-0123456789abcdef/mug.png"; rejects "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2Fmug%5C.png%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0A%2Fchannel%2Fb1.png */
const UPLOADED = /^\/channel\/upload-[0-9a-f]{16}\/mug\.png$/;
/** One build's bound (image-generation R37 (g) as amended 2026-12-07, the critic's by R48 (j)): the analyst's 300,000, the
 * writer's twelve turns at 300,000 (six, each perhaps asked again: docs/plans/archive/image-team-decides.md R12) and the critic's
 * six at 900,000 (the first and one per correction, up to five), the artist's six commands at
 * 1,800,000 and the 4,445,000 margin; a minute's reads follow. */
const BUILD_MS = 24_545_000;
const READS_MS = 60_000;
const CASE_MS = BUILD_MS + READS_MS;
/** The launch's bound, and the setup's: the launch waits for the host pack's install in this home. */
const LAUNCH_MS = 600_000;
const SETUP_MS = 4_300_000;
const AGENTS = ['director-1', 'artist-1', 'analyst-1', 'writer-1', 'critic-1'];
/** The builds: the generate that makes the input, then the edit of its upload. */
const INPUT_N = 1;
const EDIT_N = 2;

let suite: AgentSuite;
let work: string;
/** Build 1's own image, written to a file the CLI uploads. */
let upload: string;
const builds: Build[] = [];

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

beforeAll(async () => {
  suite = await agentSuite('image-upload', 'main');
  work = await mkdtemp(join(tmpdir(), 'asha-image-upload-'));
  upload = join(work, UPLOAD_NAME);
  // No install first: the launch waits for the daemon's start to install the pack in this home (host-pack-auto-install
  // R3; A13), the venv and models found in the warm shared cache.
  const launch = await suite.asha(['--launch', `team=${PACK}`], LAUNCH_MS);
  expect(launch.code, `${launch.stdout}\n${launch.stderr}`).toBe(0);
}, SETUP_MS);

afterAll(async () => {
  await suite.finish();
  await rm(work, { recursive: true, force: true });
});

describe('an edit of an uploaded image this team made, on the real team (image-generation R13, R19)', () => {
  it(
    'upload-a: the input — one generate of the subject on the default rung, b1.png kept for the upload',
    async (context) => {
      suite.begin(context, {
        id: 'upload-a',
        title: `upload-a: ${SUBJECT}`,
        agents: AGENTS,
        expectation:
          'The analyst reads a new picture, the director takes b1, the writer writes the caption, the default generate rung draws it, the critic looks once; b1.png, the generate’s own image, is read from the channel for the upload.',
      });
      const build = await assertBuild({
        suite,
        context,
        id: 'upload-a',
        n: INPUT_N,
        args: ['to=director-1', 'user=alice', `message=${SUBJECT}`],
        message: SUBJECT,
        timeoutMs: BUILD_MS,
        work,
        pack: PACK,
        reading: { case: 'new' },
      });
      expectShapedSize(build, 'upload-a');
      builds.push(build);
      await writeFile(upload, await channelFile(suite, 'b1.png'));
    },
    CASE_MS,
  );

  it(
    'upload-b: ./asha … file=mug.png "make the glaze red" — one edit of the upload’s own path as b2, its record’s source that path',
    async (context) => {
      suite.begin(context, {
        id: 'upload-b',
        title: 'upload-b: an edit of an uploaded PNG the team made',
        agents: AGENTS,
        expectation:
          './asha … file=mug.png uploads b1.png to /channel/upload-<16 hex>/mug.png; the analyst reads an edit of that upload; the director edits that path as b2 on the default edit rung, no generate; the critic looks once; b2.json names the upload as its source.',
      });
      const build = await assertBuild({
        suite,
        context,
        id: 'upload-b',
        n: EDIT_N,
        args: ['to=director-1', 'user=alice', `file=${upload}`, `message=${EDIT}`],
        message: EDIT,
        timeoutMs: BUILD_MS,
        work,
        pack: PACK,
        reading: { case: 'edit-upload', image: UPLOADED },
        attached: [UPLOADED],
      });
      expectShapedSize(build, 'upload-b');
      builds.push(build);
      const image = build.image ?? '(no image edited)';
      expect(
        sha256(await channelFile(suite, image.slice('/channel/'.length))),
        'upload-b: the channel holds the file sent',
      ).toBe(sha256(await channelFile(suite, 'b1.png')));
      const own = build.edited
        ? (JSON.parse((await channelFile(suite, 'b2.json')).toString('utf8')) as Record<string, unknown>)
        : build.record;
      expect(
        [own['command'], own['pipeline'], own['image_sha256'], own['source']],
        "upload-b: b2's own record names its rung, its image and the upload as its source",
      ).toEqual(['edit', build.rung, sha256(await channelFile(suite, 'b2.png')), image]);
      // The upload sits in its own folder, never at the root: the root holds the two builds' command-written files.
      expect(await channelRoot(suite), 'upload-b: the channel root holds only the commands’ files').toEqual(
        commandFiles(builds),
      );
    },
    CASE_MS,
  );
});
