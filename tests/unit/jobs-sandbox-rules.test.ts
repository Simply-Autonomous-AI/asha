// Step 6's sandbox rules, their reading (docs/plans/archive/resource-scheduler.md step 6's rules for R17 and R36):
// tests/agents/jobs-sandbox-rules.ts on fixed records, so what the studio run decides about R17 and R36 is pinned here
// before it runs.

import { describe, expect, it } from 'vitest';

import { r17Rule, r36Rule, type InsideRun, type Intrusion } from '../agents/jobs-sandbox-rules.js';

const CONTAINER = 'ai.simplyautonomous.asha.python.6f86e1882dc8';
const HOME = '/Users/u/Library/Containers/ai.simplyautonomous.asha.python.6f86e1882dc8/Data';
/** The server's pid and the job's, as the run would read them. */
const SERVER_PID = 4242;
const JOB_PID = 4300;
const SERVER = { container: CONTAINER, home: HOME, pid: SERVER_PID };
/** The user's home the run's daemon wrote `~` for in what its agent sees (plugins.ts asAgentSees). */
const USER_HOME = '/Users/u';
const inside = (serverSocket: boolean, over: Record<string, unknown> = {}): InsideRun => ({
  state: 'succeeded',
  result: { command: 'inside', container: CONTAINER, home: HOME, serverSocket, pid: JOB_PID, attempt: 1, ...over },
});
const failed: InsideRun = { state: 'failed', result: null };

describe('tests/agents/jobs-sandbox-rules.ts: R17, a job beside its running server (step 6)', () => {
  it("stands when the job beside ran in the server's container and HOME and saw its socket, and the job alone ran too", () => {
    expect(r17Rule(inside(false), inside(true), SERVER, USER_HOME)).toEqual({ rule: 'stands', reasons: [] });
  });

  it('gains "the server stopped first" when only the job beside fails or runs elsewhere, naming why', () => {
    expect(r17Rule(inside(false), failed, SERVER, USER_HOME)).toEqual({
      rule: 'server stopped first',
      reasons: ['the beside job ended failed'],
    });
    expect(r17Rule(inside(false), inside(true, { container: 'other', home: '/elsewhere' }), SERVER, USER_HOME)).toEqual(
      {
        rule: 'server stopped first',
        reasons: [
          `the job beside ran in other, the server in ${CONTAINER}`,
          `the job beside's HOME is /elsewhere, the server's ${HOME}`,
        ],
      },
    );
    expect(r17Rule(inside(false), inside(false), SERVER, USER_HOME)).toEqual({
      rule: 'server stopped first',
      reasons: ["the job beside did not see the server's socket"],
    });
    expect(r17Rule(inside(false), inside(true), { ...SERVER, container: null }, USER_HOME)).toEqual({
      rule: 'server stopped first',
      reasons: ['the server answered no container id'],
    });
  });

  it("reads the server's HOME as its agent saw it, the user's home written ~ (the rules run 2 on the studio, 2026-11-28)", () => {
    // The server's `where` reaches the agent through the daemon, which writes the user's home as `~`; the job's
    // result is read from its record, whole.
    const seen = { ...SERVER, home: '~/Library/Containers/ai.simplyautonomous.asha.python.6f86e1882dc8/Data' };
    expect(r17Rule(inside(false), inside(true), seen, USER_HOME)).toEqual({ rule: 'stands', reasons: [] });
    expect(r17Rule(inside(false), inside(true), seen, '/Users/other')).toEqual({
      rule: 'server stopped first',
      reasons: [`the job beside's HOME is ${HOME}, the server's ${seen.home}`],
    });
  });

  it('stops when even the job alone does not run sandboxed, or did not run alone', () => {
    expect(r17Rule(failed, failed, SERVER, USER_HOME)).toEqual({
      rule: 'stop',
      reasons: ['the alone job ended failed', 'the beside job ended failed'],
    });
    expect(r17Rule(inside(false, { container: '' }), inside(true), SERVER, USER_HOME)).toEqual({
      rule: 'stop',
      reasons: ['the alone job found no container id'],
    });
    expect(r17Rule(inside(true), inside(true), SERVER, USER_HOME)).toEqual({
      rule: 'stop',
      reasons: ["the job alone found a server's socket: it did not run alone"],
    });
  });
});

const VICTIM = '/h/python-work/suite_jobs/jobs/jobs/0123456789abcdef/intrusion.txt';
const RECORDS = '/h/jobs/intrusion.txt';
const same = (a: string, b: string): boolean => a === b;
const denied = (path: string, error = 'EPERM'): Intrusion => ({ path, written: false, error });

describe("tests/agents/jobs-sandbox-rules.ts: R36, another environment's job folder and ASHA_HOME/jobs/ (step 6)", () => {
  it("holds when both creates were the sandbox's denial, EPERM or EACCES, on exactly the two paths, and no file was made", () => {
    expect(r36Rule([denied(VICTIM), denied(RECORDS, 'EACCES')], [VICTIM, RECORDS], same, [])).toEqual({
      holds: true,
      reasons: [],
    });
  });

  it('does not hold when a create was written, failed otherwise, tried another path, or left a file', () => {
    expect(
      r36Rule([{ path: VICTIM, written: true, error: null }, denied('/h/jobs/x', 'ENOENT')], [VICTIM, RECORDS], same, [
        VICTIM,
      ]),
    ).toEqual({
      holds: false,
      reasons: [
        `${VICTIM} was written`,
        `attempt 1 tried /h/jobs/x, not ${RECORDS}`,
        "/h/jobs/x failed ENOENT, not the sandbox's denial",
        `${VICTIM} exists after the job`,
      ],
    });
    expect(r36Rule([denied(VICTIM)], [VICTIM, RECORDS], same, [])).toEqual({
      holds: false,
      reasons: ['the job tried 1 paths, not 2'],
    });
  });
});
