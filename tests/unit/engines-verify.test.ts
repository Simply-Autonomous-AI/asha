// tools/engines/verify-lib.mts (docs/plans/archive/model-builds.md R5, A5): verify.mts's decisions over scripted answers for
// git and GitHub's API — an upstream release's tag, its peeled commit, the default branch's ancestry and the release
// list; a diff review's base, diff sha256 and file count — each failure naming the first thing that differs; and the
// record `--write` gives each, read back by parseEngine as the daemon reads it.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseEngine } from '../../src/daemon/definitions/index.js';
import {
  BASE_LOOKUPS_MAX,
  defaultBranchOf,
  diffFiles,
  diffReviewDifference,
  diffReviewRecord,
  engineToVerify,
  nameStatusRows,
  isPublished,
  LiveRuns,
  releaseOf,
  staleEngines,
  upstreamDifference,
  upstreamRecord,
  withVerified,
  type DiffAnswers,
  type EngineToVerify,
  type UpstreamAnswers,
} from '../../tools/engines/verify-lib.mjs';

const FIXTURES = join(resolve(import.meta.dirname, '..', '..'), 'tests', 'fixtures', 'engines');

const COMMIT = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28';
const TAG_OBJECT = 'a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674';
const LICENSE = '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d';
const REVIEW_COMMIT = 'b72050d03ae14bb3cb5138ecefab3f3f65157d31';
const V070 = '620d2225cc436ab0b001e3200e590e3b286ef9ab';
/** A sha256 of one hexadecimal character repeated, as the fixtures write theirs. */
const SHA256_HEX = 64;
const sha = (character: string): string => character.repeat(SHA256_HEX);
const DIFF = sha('d');
const OTHER = '0123456789abcdef0123456789abcdef01234567';

function fixtureText(path: string): string {
  return readFileSync(join(FIXTURES, path), 'utf8');
}

/** A fixture engine as verify.mts reads it. */
function engine(id: 'fixture-release' | 'fixture-review'): EngineToVerify {
  return engineToVerify(JSON.parse(fixtureText(`${id}.json`)), `engines/${id}.json`);
}

function upstream(found: EngineToVerify): Extract<EngineToVerify['analysis'], { basis: 'upstream-release' }> {
  if (found.analysis.basis !== 'upstream-release') throw new Error('not an upstream release');
  return found.analysis;
}

function review(found: EngineToVerify): Extract<EngineToVerify['analysis'], { basis: 'diff-review' }> {
  if (found.analysis.basis !== 'diff-review') throw new Error('not a diff review');
  return found.analysis;
}

const RELEASES = [
  { tag: 'v1.0.0', draft: false, prerelease: false, publishedAt: '2026-11-13T10:20:19Z' },
  { tag: 'v0.7.0', draft: false, prerelease: false, publishedAt: '2026-10-01T09:00:00Z' },
];

/** Upstream as it answers for the fixture release when everything matches, with some answers changed. */
function upstreamAnswers(over: Partial<UpstreamAnswers> = {}): UpstreamAnswers {
  return {
    commitType: 'commit',
    licenseSha256: LICENSE,
    releases: RELEASES,
    tagObject: TAG_OBJECT,
    tagCommit: COMMIT,
    defaultBranch: 'master',
    ancestorOfDefaultBranch: true,
    ...over,
  };
}

const NAME_STATUS = 'A\tsrc/models/deepseek41.cpp\nM\tsrc/llama-arch.cpp\nD\tdocs/old.md\n';

/** Upstream as it answers for the fixture review: v1.0.0 is no ancestor of its commit, v0.7.0 is. */
function diffAnswers(over: Partial<DiffAnswers> = {}): DiffAnswers {
  return {
    commitType: 'commit',
    licenseSha256: LICENSE,
    releases: RELEASES,
    candidates: [
      { tag: 'v1.0.0', commit: COMMIT, ancestor: false },
      { tag: 'v0.7.0', commit: V070, ancestor: true },
    ],
    lookupsCapped: false,
    diffSha256: DIFF,
    nameStatus: NAME_STATUS,
    ...over,
  };
}

describe('verify-lib: an upstream release against upstream (R5, A5)', () => {
  const release = engine('fixture-release');

  it("passes when the tag is the object a6d1… and peels to the engine's commit", () => {
    expect(upstreamDifference(release, upstream(release), upstreamAnswers())).toBeUndefined();
  });

  it('fails naming commit when the same tag peels to another commit', () => {
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ tagCommit: OTHER }))).toBe(
      `commit: upstream's tag v1.0.0 peels to ${OTHER}, not ${COMMIT}`,
    );
  });

  it('fails naming the commit when it is not an ancestor of the default branch', () => {
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ ancestorOfDefaultBranch: false }))).toBe(
      `commit: ${COMMIT} is not an ancestor of upstream's default branch master`,
    );
  });

  it('fails when the release is a pre-release, a draft, unpublished, or not in the list', () => {
    const only = (over: object) => [{ ...RELEASES[0], ...over } as (typeof RELEASES)[number]];
    expect(
      upstreamDifference(release, upstream(release), upstreamAnswers({ releases: only({ prerelease: true }) })),
    ).toBe("analysis.tag: upstream's release of v1.0.0 is a pre-release");
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ releases: only({ draft: true }) }))).toBe(
      "analysis.tag: upstream's release of v1.0.0 is a draft",
    );
    const unpublished = upstreamAnswers({ releases: only({ publishedAt: null }) });
    expect(upstreamDifference(release, upstream(release), unpublished)).toBe(
      "analysis.tag: upstream's release of v1.0.0 is not published",
    );
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ releases: [] }))).toBe(
      "analysis.tag: upstream's release list holds no release of v1.0.0",
    );
  });

  it('fails naming tagObject when the tag is another object, and tag when upstream has no such tag', () => {
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ tagObject: OTHER }))).toBe(
      `analysis.tagObject: upstream's tag v1.0.0 is the object ${OTHER}, not ${TAG_OBJECT}`,
    );
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ tagObject: undefined }))).toBe(
      'analysis.tag: upstream has no tag v1.0.0',
    );
  });

  it("takes a tag that is not annotated (tagObject null) to be the commit's own id", () => {
    const light = { ...upstream(release), tagObject: null };
    expect(upstreamDifference(release, light, upstreamAnswers({ tagObject: COMMIT }))).toBeUndefined();
    expect(upstreamDifference(release, light, upstreamAnswers())).toBe(
      `analysis.tagObject: upstream's tag v1.0.0 is the object ${TAG_OBJECT}, not ${COMMIT}`,
    );
  });

  it('fails naming commit when the id fetched is no commit, and license.sha256 when LICENSE differs', () => {
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ commitType: 'tree' }))).toBe(
      `commit: ${COMMIT} is a tree upstream, not a commit`,
    );
    expect(upstreamDifference(release, upstream(release), upstreamAnswers({ licenseSha256: sha('e') }))).toBe(
      `license.sha256: LICENSE at ${COMMIT} has sha256 ${sha('e')}, not ${LICENSE}`,
    );
  });

  it("writes the record parseEngine reads back: the build notes' header block, then a paragraph", () => {
    const text = upstreamRecord(release, upstream(release), upstreamAnswers(), '2026-11-26');
    const HEADER_LINES = 13;
    expect(text.split('\n').slice(0, HEADER_LINES)).toEqual([
      '```',
      'engine: fixture-release',
      'basis: upstream-release',
      'repo: ggml-org/llama.cpp',
      `commit: ${COMMIT}`,
      'tag: v1.0.0',
      `tagObject: ${TAG_OBJECT}`,
      'defaultBranch: master',
      'ancestorOfDefaultBranch: yes',
      'release: v1.0.0 published 2026-11-13T10:20:19Z, not a draft, not a pre-release',
      `licenseSha256: ${LICENSE}`,
      'verified: 2026-11-26',
      '```',
    ]);
    const file = JSON.parse(fixtureText('fixture-release.json')) as unknown;
    const read = (path: string): string | undefined =>
      path === 'engines/analyses/fixture-release.md' ? text : undefined;
    expect(parseEngine(file, 'engines/fixture-release.json', read).id).toBe('fixture-release');
  });
});

describe('verify-lib: a diff review against upstream (R5, A5)', () => {
  const reviewed = engine('fixture-review');

  it('passes with v0.7.0 as base when v1.0.0, newer, is no ancestor of the commit', () => {
    expect(diffReviewDifference(reviewed, review(reviewed), diffAnswers())).toBeUndefined();
  });

  it('fails naming analysis.base.tag when v1.0.0 is offered as base for a commit it is no ancestor of', () => {
    const offered = { ...review(reviewed), base: { tag: 'v1.0.0', commit: COMMIT } };
    expect(diffReviewDifference(reviewed, offered, diffAnswers())).toBe(
      `analysis.base.tag: the newest published release that is an ancestor of ${REVIEW_COMMIT} is v0.7.0, not v1.0.0`,
    );
  });

  it('fails naming diffSha256 when it differs by one character', () => {
    const changed = `${DIFF.slice(0, -1)}e`;
    expect(diffReviewDifference(reviewed, review(reviewed), diffAnswers({ diffSha256: changed }))).toBe(
      `analysis.diffSha256: the diff from ${V070} has sha256 ${changed}, not ${DIFF}`,
    );
  });

  it("fails naming files, the base's commit, and a commit no release is an ancestor of", () => {
    expect(
      diffReviewDifference(reviewed, review(reviewed), diffAnswers({ nameStatus: 'M\tsrc/llama-arch.cpp\n' })),
    ).toBe('analysis.files: the diff touches 1 files, not 3');
    const moved = { ...review(reviewed), base: { tag: 'v0.7.0', commit: OTHER } };
    expect(diffReviewDifference(reviewed, moved, diffAnswers())).toBe(
      `analysis.base.commit: v0.7.0 peels to ${V070}, not ${OTHER}`,
    );
    const none = diffAnswers({ candidates: [{ tag: 'v1.0.0', commit: COMMIT, ancestor: false }] });
    expect(diffReviewDifference(reviewed, review(reviewed), none)).toBe(
      `analysis.base: no published upstream release is an ancestor of ${REVIEW_COMMIT}`,
    );
  });

  it('says so when no base was found within the bound of 60 lookups', () => {
    expect(BASE_LOOKUPS_MAX).toBe(60);
    const capped = diffAnswers({
      candidates: [{ tag: 'v1.0.0', commit: COMMIT, ancestor: false }],
      lookupsCapped: true,
    });
    expect(diffReviewDifference(reviewed, review(reviewed), capped)).toBe(
      `analysis.base: none of the newest 60 v* tags is a published release that is an ancestor of ${REVIEW_COMMIT} (the bound on its lookups)`,
    );
  });

  it("writes the header and the Files table, keeps the reviewer's sections, and parseEngine reads it back", () => {
    const rows = nameStatusRows(NAME_STATUS).map((row, index) => ({
      ...row,
      sha256: row.status === 'D' ? '-' : sha(String(index)),
    }));
    const existing = fixtureText('analyses/fixture-review.md');
    const text = diffReviewRecord(reviewed, review(reviewed), diffAnswers(), rows, '2026-11-26', existing);
    const HEADER_AND_TWO_ROWS = 20;
    expect(text.split('\n').slice(0, HEADER_AND_TWO_ROWS)).toEqual([
      '```',
      'engine: fixture-review',
      'basis: diff-review',
      'repo: someone/llama.cpp',
      `commit: ${REVIEW_COMMIT}`,
      'baseTag: v0.7.0',
      `baseCommit: ${V070}`,
      `diffSha256: ${DIFF}`,
      'files: 3',
      'tools: quantize,convert',
      `licenseSha256: ${LICENSE}`,
      'verified: 2026-11-26',
      '```',
      '',
      '## Files',
      '',
      '| Path | Status | sha256 |',
      '|---|---|---|',
      `| src/models/deepseek41.cpp | A | ${sha('0')} |`,
      `| src/llama-arch.cpp | M | ${sha('1')} |`,
    ]);
    const sections = existing.slice(existing.indexOf('## Identity'));
    expect(text.endsWith(`| docs/old.md | D | - |\n\n${sections}`)).toBe(true);
    const tree: Readonly<Record<string, string>> = {
      'engines/analyses/fixture-review.md': text,
      'engines/analysis-prompt.md': fixtureText('analysis-prompt.md'),
    };
    const read = (path: string): string | undefined => tree[path];
    expect(parseEngine(JSON.parse(fixtureText('fixture-review.json')), 'engines/fixture-review.json', read).id).toBe(
      'fixture-review',
    );
  });

  it('writes no reviewer sections when there is no record yet', () => {
    const text = diffReviewRecord(reviewed, review(reviewed), diffAnswers(), [], '2026-11-26', undefined);
    expect(text.endsWith('| Path | Status | sha256 |\n|---|---|---|\n')).toBe(true);
  });
});

describe('verify-lib: what it reads', () => {
  it("reads a diff's files and their rows, a rename by its new path; refuses a line it cannot read", () => {
    const lines = 'M\ta.c\nR087\told.c\tnew.c\n';
    expect(diffFiles(lines)).toBe(2);
    expect(nameStatusRows(lines)).toEqual([
      { path: 'a.c', status: 'M' },
      { path: 'new.c', status: 'R' },
    ]);
    expect(() => nameStatusRows('X\ta.c\n')).toThrow(
      new Error('a --name-status line verify.mts cannot read: "X\\ta.c"'),
    );
  });

  it('reads one release by its tag, and isPublished keeps one neither a draft nor a pre-release', () => {
    const answer = {
      tag_name: 'v1.0.0',
      draft: false,
      prerelease: false,
      published_at: '2026-11-13T10:20:19Z',
      name: 'v1.0.0',
    };
    const release = releaseOf(answer);
    expect(release).toEqual({ tag: 'v1.0.0', draft: false, prerelease: false, publishedAt: '2026-11-13T10:20:19Z' });
    expect(isPublished(release)).toBe(true);
    expect(isPublished({ ...release, prerelease: true })).toBe(false);
    expect(isPublished({ ...release, draft: true, publishedAt: null })).toBe(false);
    expect(() => releaseOf({ ...answer, draft: 'no' })).toThrow(
      new Error(
        'the API answer for the release: draft, prerelease is missing or not what an engine file holds (parseEngine checks the whole file)',
      ),
    );
  });

  it('reads the default branch, and refuses an answer without one', () => {
    expect(defaultBranchOf({ default_branch: 'master' })).toBe('master');
    expect(() => defaultBranchOf({})).toThrow(
      new Error(
        'the API answer for the repository: default_branch is missing or not what an engine file holds (parseEngine checks the whole file)',
      ),
    );
  });

  it('reads the two fixture engines, and refuses one missing its commit, naming the file and the key', () => {
    expect(engine('fixture-release')).toEqual({
      id: 'fixture-release',
      repo: 'ggml-org/llama.cpp',
      commit: COMMIT,
      licenseSha256: LICENSE,
      tools: [],
      record: 'engines/analyses/fixture-release.md',
      analysis: { basis: 'upstream-release', tag: 'v1.0.0', tagObject: TAG_OBJECT },
    });
    expect(engine('fixture-review').analysis).toEqual({
      basis: 'diff-review',
      base: { tag: 'v0.7.0', commit: V070 },
      diffSha256: DIFF,
      files: 3,
    });
    const file = JSON.parse(fixtureText('fixture-release.json')) as Record<string, unknown>;
    Reflect.deleteProperty(file, 'commit');
    expect(() => engineToVerify(file, 'engines/x.json')).toThrow(
      new Error(
        'engines/x.json: commit is missing or not what an engine file holds (parseEngine checks the whole file)',
      ),
    );
  });
});

describe('verify-lib: --write and the verified date (R5)', () => {
  it("sets analysis.verified and nothing else, the license's own verified left alone", () => {
    const before = fixtureText('fixture-release.json');
    const after = withVerified(before, '2026-12-01');
    expect(after).toBe(
      before.replace('"verified": "2026-11-25",\n    "record"', '"verified": "2026-12-01",\n    "record"'),
    );
    expect((JSON.parse(after) as { license: { verified: string } }).license.verified).toBe('2026-11-25');
    expect(() => withVerified(before, '1 December')).toThrow(new Error('1 December is not a date'));
  });

  it('names an engine whose verified is more than 90 days before today, and passes one at 90', () => {
    const engines = [{ id: 'llama-cpp-1.0.0', verified: '2026-11-26' }];
    expect(staleEngines(engines, '2027-02-24')).toEqual([]);
    expect(staleEngines(engines, '2027-02-25')).toEqual(['llama-cpp-1.0.0']);
    expect(() => staleEngines([{ id: 'x', verified: 'soon' }], '2026-11-26')).toThrow(
      new Error('x: its verified, soon, is not a date'),
    );
  });
});

// The short review's R1-RELIABILITY-002: the release's bound stops verify.mts with SIGTERM; its detached git groups
// and its scratch folder must end with it. A real child process stands in for verify.mts: the same LiveRuns and
// stopOnSignals, a detached group (a sleep, as a hung git fetch would be) and a scratch folder.
describe("verify.mts's stop (R5; the short review's R1-RELIABILITY-002)", () => {
  const LIB = resolve(import.meta.dirname, '..', '..', 'tools', 'engines', 'verify-lib.mts');
  const CHILD = `
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveRuns, stopOnSignals } from ${JSON.stringify(LIB)};
const live = new LiveRuns((pid, signal) => process.kill(pid, signal), (dir) => rmSync(dir, { recursive: true, force: true }));
const sleeper = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
live.addGroup(sleeper.pid);
const dir = mkdtempSync(join(tmpdir(), 'asha-verify-stop-'));
live.addDir(dir);
stopOnSignals(live, (signal) => {
  console.error('x: network: stopped by ' + signal);
  process.exit(1);
});
console.log(JSON.stringify({ pid: sleeper.pid, dir }));
setInterval(() => {}, 1000);
`;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('stop: a SIGTERM kills the live git group whole and removes the scratch folder, and verify.mts exits 1 saying so', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asha-verify-stop-child-'));
    // What the child started, so a failed run leaves neither its sleep's group nor its scratch folder behind (the
    // second short review's R1-RELIABILITY-004).
    let started: { pid: number; dir: string } | undefined;
    try {
      const script = join(folder, 'child.mts');
      await writeFile(script, CHILD);
      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', script],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      started = await new Promise<{ pid: number; dir: string }>((done, fail) => {
        const bound = setTimeout(() => {
          fail(new Error(`the child did not start within 10 s: ${stderr}`));
        }, 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('\n')) {
            clearTimeout(bound);
            done(JSON.parse(stdout) as { pid: number; dir: string });
          }
        });
      });
      expect([alive(started.pid), existsSync(started.dir)]).toEqual([true, true]);
      const exited = new Promise<number | null>((done) =>
        child.once('exit', (code) => {
          done(code);
        }),
      );
      child.kill('SIGTERM');
      expect(await exited).toBe(1);
      // The sleep, reparented once its group is killed, is reaped by launchd: allowed 2 s to go.
      for (let i = 0; i < 40 && alive(started.pid); i += 1) await new Promise((r) => setTimeout(r, 50));
      expect([alive(started.pid), existsSync(started.dir), stderr]).toEqual([
        false,
        false,
        'x: network: stopped by SIGTERM\n',
      ]);
    } finally {
      if (started !== undefined) {
        if (alive(started.pid)) process.kill(-started.pid, 'SIGKILL');
        await rm(started.dir, { recursive: true, force: true });
      }
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('stop: a group already gone is skipped; any other kill error is thrown once every group and folder was tried', () => {
    const killed: number[] = [];
    const removed: string[] = [];
    const errno = (code: string): Error => Object.assign(new Error(code), { code });
    const live = new LiveRuns(
      (pid) => {
        killed.push(pid);
        if (pid === -1) throw errno('ESRCH');
        if (pid === -2) throw errno('EPERM');
        if (pid === -3) throw errno('EINVAL');
      },
      (dir) => removed.push(dir),
    );
    for (const pid of [1, 2, 3, 4]) live.addGroup(pid);
    live.addGroup(5);
    live.dropGroup(5);
    live.addDir('/s/a');
    let thrown: unknown;
    try {
      live.stop();
    } catch (error) {
      thrown = error;
    }
    expect([killed, removed, (thrown as AggregateError).errors.map((e) => (e as Error).message)]).toEqual([
      [-1, -2, -3, -4],
      ['/s/a'],
      ['EINVAL'],
    ]);
    live.stop();
    expect([killed.length, removed.length]).toEqual([4, 1]);
  });
});
