// Team notes in real containers across a daemon restart (docs/plans/archive/team-notes.md R19, A24): teams/suite-notes, two
// scripted members on the test-only image images/suite-files, whose note-write and note-read commands go through the
// real agent SDK's context.notes, the notes routes, the daemon's store and its files — no model call. A server note
// alice's conversation wrote on notes-a is read verbatim by bob on notes-b after `./asha --stop` and a new daemon;
// alice's user note stays with alice; `./asha --notes` lists both.

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { agentSuite, type AgentSuite } from './support.js';
import { STOP_MS, withStops } from './suite-bounds.js';

/** A launch builds the image and loads the fixture recipe's model the first time: the files suite's bound. */
const LAUNCH_MS = 900_000;
/** One scripted turn's bound as the suite waits on it; R19's own bound on each turn is TURN_EXPECTED_MS. */
const TURN_MS = 300_000;
/** Each turn under 5 s (A24): a scripted reply, no model call. */
const TURN_EXPECTED_MS = 5_000;
/** `./asha --notes` through the running daemon: a read of two small files. */
const LIST_MS = 60_000;

let suite: AgentSuite;

beforeAll(async () => {
  suite = await agentSuite('team-notes', 'notes-a');
});

afterAll(async () => {
  await suite.finish();
});

/** Launches suite-notes on `channel`: its handles, a-1 and b-1. */
async function launch(ctx: TestContext, channel: string): Promise<void> {
  const run = await suite.send(ctx, ['--launch', 'team=suite-notes', `channel=${channel}`], LAUNCH_MS);
  expect([run.code, run.stdout.trim().split('\n')], run.stderr).toEqual([0, ['a-1', 'b-1']]);
}

/** One command to `to` on `channel` as `user`: its one reply, timed. */
async function turn(ctx: TestContext, channel: string, user: string, to: string, text: string): Promise<string> {
  const started = Date.now();
  const run = await suite.send(ctx, [`channel=${channel}`, `to=${to}`, `user=${user}`, `message=${text}`], TURN_MS);
  const took = Date.now() - started;
  expect(run.code, run.stderr).toBe(0);
  expect(took, `${text}: ${String(took)} ms`).toBeLessThan(TURN_EXPECTED_MS);
  return run.stdout.trim();
}

describe('team notes across a daemon restart (team-notes R19)', () => {
  it(
    'A24: a server note written on notes-a is read verbatim by bob on notes-b after a restart; a user note stays with its user; asha --notes lists both',
    async (ctx) => {
      suite.begin(ctx, {
        id: 'restart',
        title: 'suite-notes: a fact and a preference written on notes-a, read across a daemon stop and start',
        agents: ['a-1', 'b-1'],
        expectation:
          "bob's read of fact on notes-b after the restart is exactly alice's text; bob's read of pref is []; alice's read of pref on notes-a is ['photoreal']; asha --notes prints two note lines and the total.",
      });
      // (1), (2): alice on notes-a writes a server fact and her own preference.
      await launch(ctx, 'notes-a');
      expect(
        await turn(ctx, 'notes-a', 'alice', 'a-1', 'note-write fact edit.rung-x outcome=missed miss=object-not-moved'),
      ).toMatch(/^wrote [0-9a-f]{16}$/);
      expect(await turn(ctx, 'notes-a', 'alice', 'a-1', 'note-write pref style photoreal')).toMatch(
        /^wrote [0-9a-f]{16}$/,
      );
      // (3), (4): the daemon stopped; a new one launches the team on notes-b, where bob reads.
      expect((await suite.asha(['--stop'], STOP_MS)).code).toBe(0);
      await launch(ctx, 'notes-b');
      expect(await turn(ctx, 'notes-b', 'bob', 'b-1', 'note-read fact')).toBe(
        JSON.stringify(['outcome=missed miss=object-not-moved']),
      );
      expect(await turn(ctx, 'notes-b', 'bob', 'b-1', 'note-read pref')).toBe('[]');
      // (5): the team on notes-a again, alice reads her own preference through b.
      await launch(ctx, 'notes-a');
      expect(await turn(ctx, 'notes-a', 'alice', 'b-1', 'note-read pref')).toBe(JSON.stringify(['photoreal']));
      // (6): the owner's listing.
      const listed = await suite.asha(['--notes', 'team=suite-notes'], LIST_MS);
      expect(listed.code, listed.stderr).toBe(0);
      const lines = listed.stdout.trim().split('\n');
      expect(lines).toEqual([
        expect.stringMatching(/^\S+ user notes-a\/alice pref style a "photoreal" \[\]$/),
        expect.stringMatching(/^\S+ server fact edit\.rung-x a "outcome=missed miss=object-not-moved" \[\]$/),
        expect.stringMatching(/^total 2 notes, \d+ bytes$/),
      ]);
    },
    withStops(1),
  );
});
