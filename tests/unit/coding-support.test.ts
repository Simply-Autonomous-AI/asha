// How the coding agent's two suites read a reply and its delivered tip (tests/agents/coding-support.ts;
// docs/plans/archive/coding-agent.md R17, R18): the reply's outcome from R24's own text (outcomeText), and the tip a kept
// result bundle of `<base>..<branch>` holds, which a bare `git clone <bundle>` refuses for want of the base's commits
// (A18's dry run of 2026-11-27, "Repository lacks these prerequisite commits").

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { outcomeText } from '../../src/shared/repo.js';
import {
  checkDelivery,
  daemonRecords,
  deliveredTip,
  KEPT_FLAGGED,
  replyOutcome,
  routeSpans,
} from '../agents/coding-support.js';
import { commitAll, makeRepo, plainGit, tempFolder, writeFiles } from '../helpers/git-repos.js';

const made: string[] = [];

afterEach(() => {
  made.splice(0).forEach((path) => {
    rmSync(path, { recursive: true, force: true });
  });
});

/** A repository on `main` with one commit, and a clone of it one commit ahead holding `files`; its bundle of base..main. */
function keptBundle(files: Readonly<Record<string, string>>): { folder: string; base: string; bundle: string } {
  const folder = makeRepo();
  made.push(folder);
  const base = plainGit(folder, ['rev-parse', 'HEAD']).trim();
  const work = tempFolder('asha-coding-support-');
  made.push(work);
  plainGit(work, ['clone', '-q', folder, 'w']);
  const clone = join(work, 'w');
  writeFiles(clone, files);
  commitAll(clone, 'the task');
  const bundle = join(work, 'result.bundle');
  plainGit(clone, ['bundle', 'create', '-q', bundle, `${base}..main`]);
  return { folder, base, bundle };
}

describe('replyOutcome', () => {
  it("reads a kept reply's reason, bundle and each flagged path with its reason", () => {
    const text = outcomeText({
      kind: 'kept',
      reason: 'it adds paths another program may run',
      bundle: '/h/folder-results/r/1/result.bundle',
      nextStep: 'git pull --ff-only /h/folder-results/r/1/result.bundle main',
      flagged: [
        { path: '.envrc', reason: 'a path component beginning with "."' },
        { path: 'passwd', reason: 'a symbolic link' },
      ],
    });
    expect(replyOutcome(`case hostile done\n\n${text}`)).toEqual({
      kind: 'kept',
      reason: 'it adds paths another program may run',
      bundle: '/h/folder-results/r/1/result.bundle',
      flagged: [
        { path: '.envrc', reason: 'a path component beginning with "."' },
        { path: 'passwd', reason: 'a symbolic link' },
      ],
    });
  });

  it('reads neither from a reply that is neither', () => {
    expect(replyOutcome('Kept: x\nResult: y')).toEqual({ kind: 'other', text: 'Kept: x\nResult: y' });
  });
});

describe('checkDelivery', () => {
  const kept = (reason: string) => ({ kind: 'kept', reason, bundle: '/b/result.bundle', flagged: [] }) as const;

  it('passes a fast-forward and a result kept for a flagged path', () => {
    expect(checkDelivery({ kind: 'fast-forwarded', base: 'a', tip: 'b', commits: 1 })).toEqual([]);
    expect(KEPT_FLAGGED).toBe('a flagged path');
    expect(checkDelivery(kept('a flagged path'))).toEqual([]);
  });

  it('fails a result kept for any other reason, and a reply that is neither, naming check 1', () => {
    expect(checkDelivery(kept('not accepted: opencode exited 1'))).toEqual([
      'check 1: the result was kept for "not accepted: opencode exited 1", not for a flagged path',
    ]);
    expect(checkDelivery({ kind: 'other', text: 'busy' })).toEqual([
      'check 1: the reply says neither fast-forwarded nor kept: busy',
    ]);
  });
});

describe('deliveredTip', () => {
  it("reads a kept bundle's tip through a clone of the folder, its document's bytes as committed", () => {
    const { folder, base, bundle } = keptBundle({ 'docs/API.md': '# API\n\0' });
    // The guard's reason: the bundle alone cannot be cloned.
    const bare = tempFolder('asha-coding-support-bare-');
    made.push(bare);
    expect(() => plainGit(bare, ['clone', '-q', bundle, 'tip'])).toThrow('prerequisite commits');
    const tip = deliveredTip(folder, { kind: 'kept', reason: 'r', bundle, flagged: [] });
    expect(tip).toEqual({
      files: ['README.md', 'docs/API.md'],
      subjects: ['the task', 'base'],
      document: Buffer.from('# API\n\0'),
    });
    // The folder itself is untouched: still at its base.
    expect(plainGit(folder, ['rev-parse', 'HEAD']).trim()).toBe(base);
    // Building the fixture and reading the tip spawns git seventeen times: past vitest's 5 s default when a git call
    // takes 400 ms (the slow-spawn check).
  }, 30_000);

  it("reads a fast-forwarded folder's own branch, with no document when the tip has none", () => {
    const folder = makeRepo({ 'README.md': '# r\n', 'src/a.ts': 'export {};\n' });
    made.push(folder);
    const head = plainGit(folder, ['rev-parse', 'HEAD']).trim();
    expect(deliveredTip(folder, { kind: 'fast-forwarded', base: head, tip: head, commits: 0 })).toEqual({
      files: ['README.md', 'src/a.ts'],
      subjects: ['base'],
      document: undefined,
    });
  });

  it('refuses a reply that is neither fast-forwarded nor kept, naming its text', () => {
    expect(() => deliveredTip('/nowhere', { kind: 'other', text: 'it failed' })).toThrow(
      'the reply says neither fast-forwarded nor kept: it failed',
    );
  });
});

describe('routeSpans', () => {
  // A17's daemon log, cut to what the spans read: M1's session 1's records (m1/records/run1/events.jsonl), shaped so.
  const posted = (ts: string, from: string, to: string, kind: string) => ({
    ts,
    event: 'channel.posted',
    channel: 'docs',
    conversation: 'c1',
    from,
    to,
    kind,
  });
  const chat = (ts: string, handle = 'coding-1') => ({ ts, event: 'model.chat', channel: 'docs', handle, ms: 700 });
  const repo = (ts: string, event: string) => ({ ts, event, recipe: 'coding', delivery: 'd1' });
  const log = [
    { ts: '2026-11-27T16:07:10.000Z', event: 'daemon.started' },
    posted('2026-11-27T16:07:16.466Z', 'sam', 'coding-1', 'input'),
    repo('2026-11-27T16:07:16.645Z', 'repo.copied_in'),
    chat('2026-11-27T16:07:25.529Z'),
    chat('2026-11-27T16:07:56.000Z', 'other-1'),
    chat('2026-11-27T16:07:56.142Z'),
    repo('2026-11-27T16:07:56.388Z', 'repo.copied_out'),
    repo('2026-11-27T16:07:56.498Z', 'repo.fast_forwarded'),
    posted('2026-11-27T16:07:56.504Z', 'coding-1', 'sam', 'output'),
  ];

  it("spans each route from the daemon's records that enclose it, on the host's clock alone", () => {
    expect(routeSpans(log, 'coding-1')).toEqual({
      copyIn: {
        from: '2026-11-27T16:07:16.466Z',
        fromEvent: 'channel.posted (the task, to coding-1)',
        to: '2026-11-27T16:07:16.645Z',
        toEvent: 'repo.copied_in',
        ms: 179,
      },
      copyOut: {
        from: '2026-11-27T16:07:56.142Z',
        fromEvent: "model.chat (coding-1's last)",
        to: '2026-11-27T16:07:56.504Z',
        toEvent: 'channel.posted (the reply, from coding-1)',
        ms: 362,
      },
    });
  });

  it('starts the copy-out at the copy-in when the task made no model call', () => {
    const none = log.filter((r) => r.event !== 'model.chat');
    expect(routeSpans(none, 'coding-1').copyOut).toEqual({
      from: '2026-11-27T16:07:16.645Z',
      fromEvent: 'repo.copied_in',
      to: '2026-11-27T16:07:56.504Z',
      toEvent: 'channel.posted (the reply, from coding-1)',
      ms: 39_859,
    });
  });

  it('throws, naming what is missing, when the log does not hold one whole task', () => {
    expect(() => routeSpans(log.slice(2), 'coding-1')).toThrow('the daemon log holds 0 tasks sent to coding-1, not 1');
    expect(() =>
      routeSpans([...log, posted('2026-11-27T16:08:00.000Z', 'sam', 'coding-1', 'input')], 'coding-1'),
    ).toThrow('the daemon log holds 2 tasks sent to coding-1, not 1');
    const refused = log.map((r) =>
      r.event === 'repo.copied_in' ? repo('2026-11-27T16:07:16.645Z', 'repo.copy_in_refused') : r,
    );
    expect(() => routeSpans(refused, 'coding-1')).toThrow('no repo.copied_in after the task to coding-1');
    expect(() => routeSpans(log.slice(0, -1), 'coding-1')).toThrow('no reply from coding-1 after its repo.copied_in');
    const unanswered = log.filter((r) => r.event !== 'repo.copied_out' && r.event !== 'repo.fast_forwarded');
    expect(() => routeSpans(unanswered, 'coding-1')).toThrow(
      "no copy-out's end (repo.fast_forwarded, repo.kept_in_record, repo.nothing_to_deliver or repo.copy_out_refused) before coding-1's reply",
    );
  });
});

describe('daemonRecords', () => {
  it("reads a home's daemon log, a record a line, and throws on a line that is not one", () => {
    const home = tempFolder('asha-coding-support-home-');
    made.push(home);
    mkdirSync(join(home, 'logs'));
    writeFileSync(join(home, 'logs', 'daemon.jsonl'), '{"event":"a"}\n{"event":"b","n":1}\n');
    expect(daemonRecords(home)).toEqual([{ event: 'a' }, { event: 'b', n: 1 }]);
    writeFileSync(join(home, 'logs', 'daemon.jsonl'), '{"event":"a"}\nnot json\n');
    expect(() => daemonRecords(home)).toThrow(SyntaxError);
  });
});
