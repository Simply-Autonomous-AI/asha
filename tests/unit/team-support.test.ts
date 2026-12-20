// The generic suite helpers (tests/agents/team-support.ts; docs/plans/archive/nonneural-3d-modeler-removal.md R3), unit-tested
// on fixtures that each break one claim: the file bound R21 gives a suite file, the daemon-log and plugin-call
// readers, the returned-files reader and the transcript's internal-message reader. Moved from
// the D1 suites' helper test (at eb86a8c9) with their assertions unchanged.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FileBound, daemonLog, internalText, pluginCalls, returnedFiles } from '../agents/team-support.js';

function whole(error: unknown): { type: unknown; message: unknown; cause: unknown; fields: unknown } {
  const e = error as Error;
  return { type: e.constructor, message: e.message, cause: e.cause, fields: Object.fromEntries(Object.entries(e)) };
}

/** What `run` throws, as whole() reads it; 'returned' when it does not throw. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return whole(error);
  }
  return 'returned';
}

/** A plain Error with this message and nothing else, as whole() reads it: what present() throws. */
function plainError(message: string): ReturnType<typeof whole> {
  return { type: Error, message, cause: undefined, fields: {} };
}

describe('a suite file’s share of the page’s bound (R21)', () => {
  it('gives each command what is left, and throws once the bound is spent', () => {
    let now = 1_000;
    const bound = new FileBound(600_000, () => now);
    now = 101_000;
    expect([bound.elapsedMs(), bound.leftMs('d01-a')]).toEqual([100_000, 500_000]);
    now = 600_999;
    expect(bound.leftMs('d01-a build')).toBe(1);
    now = 601_000;
    expect(thrownBy(() => bound.leftMs('d01-a build'))).toEqual(
      plainError("d01-a build: the file's bound of 600000 ms is spent, 600000 ms since the launch (R21)"),
    );
  });
});

describe('the daemon-log and command readers the build assertions read', () => {
  it('pluginCalls keeps one command’s plugin.call records, as who called, the exit and the paths', () => {
    expect(
      pluginCalls(
        [
          {
            event: 'plugin.call',
            command: 'publish',
            agent: 'reviewer-1',
            exitCode: 1,
            pathsIn: ['/a'],
            pathsBack: ['/channel'],
          },
          { event: 'plugin.call', command: 'prepare', agent: 'preparer-1', exitCode: 0, pathsIn: [], pathsBack: [] },
          { event: 'plugin.call_failed', command: 'publish', agent: 'reviewer-1' },
        ],
        'publish',
      ),
    ).toEqual([{ agent: 'reviewer-1', exitCode: 1, pathsIn: ['/a'], pathsBack: ['/channel'] }]);
  });

  it('daemonLog reads the home’s daemon.jsonl in order, blank lines skipped, from `since` on when it is given', () => {
    const home = mkdtempSync(join(tmpdir(), 'asha-d01-log-'));
    try {
      mkdirSync(join(home, 'logs'));
      const records = [
        { ts: '2026-10-26T10:00:00.000Z', event: 'daemon.started' },
        { ts: '2026-10-26T10:00:05.000Z', event: 'model.chat', handle: 'designer-1' },
        { ts: '2026-10-26T10:00:05.001Z', event: 'plugin.call', command: 'spec_write' },
      ];
      writeFileSync(
        join(home, 'logs', 'daemon.jsonl'),
        `${JSON.stringify(records[0])}\n\n${JSON.stringify(records[1])}\n  \n${JSON.stringify(records[2])}\n\n`,
      );
      expect(daemonLog(home)).toEqual(records);
      // From the very millisecond on: the record at `since` kept, the one before it not.
      expect(daemonLog(home, '2026-10-26T10:00:05.000Z')).toEqual([records[1], records[2]]);
      expect(daemonLog(home, '2026-10-26T10:00:05.002Z')).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('returnedFiles', () => {
  it('names the files the CLI saved for this channel, from its file: lines alone, in code-unit order', () => {
    const stdout = [
      'the flower, accepted: fixture-good',
      'file: asha-files/d01lab/build-3.step (2048 bytes, sha256 ' + 'a'.repeat(64) + ')',
      'file: asha-files/d01lab/Build-3.3mf (1024 bytes, sha256 ' + 'b'.repeat(64) + ')',
      'file: asha-files/d01lab/build-3.3mf (1024 bytes, sha256 ' + 'c'.repeat(64) + ')',
      // Another channel's, a line that only mentions one, and one with no size: none of them this reply's.
      'file: asha-files/other/x.step (1 bytes, sha256 ' + 'd'.repeat(64) + ')',
      '  file: asha-files/d01lab/indented.step (1 bytes, sha256 ' + 'e'.repeat(64) + ')',
      'file: asha-files/d01lab/no-size.step',
      '',
    ].join('\n');
    expect(returnedFiles(stdout, 'd01lab')).toEqual(['Build-3.3mf', 'build-3.3mf', 'build-3.step']);
    expect(returnedFiles('no files\n', 'd01lab')).toEqual([]);
  });

  it('reads the CLI’s file lines for this channel only, its name matched as text', () => {
    const stdout = [
      'file: asha-files/d01.lab/b.step (10 bytes)',
      'file: asha-files/d01.lab/a.3mf (20 bytes)',
      'file: asha-files/d01Xlab/other.png (5 bytes)',
      'file: asha-files/d01.lab/ (no name)',
      'reply text',
    ].join('\n');
    expect(returnedFiles(stdout, 'd01.lab')).toEqual(['a.3mf', 'b.step']);
    expect(returnedFiles('', 'd01.lab')).toEqual([]);
  });
});

describe('the reviewer consult (R24)', () => {
  it('internalText finds the designer’s consult to the reviewer, and only that message', () => {
    const events = [
      { type: 'internal', from: 'designer-1', to: 'geometry-1', text: 'build /channel/build-1/spec.json' },
      {
        type: 'internal',
        from: 'designer-1',
        to: 'reviewer-1',
        text: 'review build-1 round 1\nThe user asked for: a butterfly',
      },
      { type: 'output', from: 'designer-1', to: 'alice', text: 'The build is certified' },
    ];
    expect(internalText(events, 'designer-1', 'reviewer-1')).toBe(
      'review build-1 round 1\nThe user asked for: a butterfly',
    );
    expect(internalText(events, 'designer-1', 'preparer-1')).toBeUndefined();
    expect(internalText(events, 'reviewer-1', 'designer-1')).toBeUndefined();
  });
});
