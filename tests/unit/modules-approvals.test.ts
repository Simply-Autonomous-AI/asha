// Approval requests and the audit (docs/plans/archive/extension-modules.md R12 (a), (b), (e), R14; A12, A14, A32):
// src/daemon/modules/approvals.ts and audit.ts, on an injected clock and an injected opening of the file.

import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  APPROVAL_TTL_MS,
  Approvals,
  AUDIT_FIELDS,
  AuditLog,
  MAX_EXPIRED_IDS,
  MAX_PENDING_APPROVALS,
  requestSha256,
  type AppendOpen,
} from '../../src/daemon/modules/index.js';
import { canonicalJson } from '../../src/shared/jcs.js';
import { createHash } from 'node:crypto';
import { present } from '../../src/shared/assert-present.js';
import { TestTimers } from '../helpers/modules.js';
import { NO_BOOT_ENSURE } from '../helpers/daemon-fakes.js';

const FIELDS = {
  agent: 'payer-1',
  channel: 'main',
  user: 'olga',
  module: 'ledger',
  tool: 'transfer',
  arguments: '{"amount_cents":1200,"to":"acct-1"}',
  conversation: 'c'.repeat(32),
  timeoutMs: 30_000,
};

function approvals(
  online: (token: string) => boolean = () => true,
  newId: () => string = (() => {
    let n = 0;
    return () => (n++).toString(16).padStart(16, '0');
  })(),
) {
  const timers = new TestTimers();
  const clock = { t: Date.parse('2026-10-01T12:00:00Z') };
  const a = new Approvals({ setTimer: timers.setTimer, now: () => clock.t, newId, online });
  return { a, timers, clock };
}

/** What `run` threw, by its message: the id guard throws a plain Error, a defect's report, never a refusal. */
function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('nothing was thrown');
}

/** Each timer `timers` was asked for, in order: its delay and whether it was cancelled (or fired). */
const timerStates = (timers: TestTimers) => timers.live.map((t) => [t.ms, t.cancelled]);

describe('requestSha256 (R12 (a))', () => {
  it('is the sha256 of the RFC 8785 form of {agent, conversation, module, tool, arguments}, the arguments as JSON', () => {
    const expected = createHash('sha256')
      .update(
        canonicalJson({
          agent: 'payer-1',
          conversation: FIELDS.conversation,
          module: 'ledger',
          tool: 'transfer',
          arguments: { to: 'acct-1', amount_cents: 1200 },
        }),
      )
      .digest('hex');
    expect(requestSha256(FIELDS)).toBe(expected);
    // Key order in the arguments' string does not change it; a value does.
    expect(requestSha256({ ...FIELDS, arguments: '{"to":"acct-1","amount_cents":1200}' })).toBe(expected);
    expect(requestSha256({ ...FIELDS, arguments: '{"amount_cents":1201,"to":"acct-1"}' })).not.toBe(expected);
    expect(requestSha256({ ...FIELDS, agent: 'payer-2' })).not.toBe(expected);
  });
});

describe('Approvals (R12)', () => {
  it('records a request with a 16-hex id, its sha256, and an expiry 10 minutes on; read gives it back with the token', () => {
    const { a } = approvals();
    const made = a.request(FIELDS, 'tok-1');
    expect(made).toEqual({
      ok: true,
      request: {
        ...FIELDS,
        id: '0000000000000000',
        sha256: requestSha256(FIELDS),
        at: '2026-10-01T12:00:00.000Z',
        expiresAt: '2026-10-01T12:10:00.000Z',
      },
    });
    expect(a.read('0000000000000000')).toEqual({
      ok: true,
      request: (made as { request: unknown }).request,
      token: 'tok-1',
    });
  });

  // docs/plans/archive/portal-demo-stop.md R2: a channel's stop drops its agents' requests and keeps another channel's.
  it('dropFor removes the requests of the given agents, at once and with their timers, and keeps the rest', () => {
    const { a, timers } = approvals();
    const stopped = a.request(FIELDS, 'token-of-stopped');
    const kept = a.request({ ...FIELDS, channel: 'other' }, 'token-of-other');
    if (!stopped.ok || !kept.ok) throw new Error('setup: a request was refused');

    expect(a.dropFor(new Set(['token-of-stopped']))).toBe(1);

    expect(a.read(stopped.request.id)).toEqual({ ok: false, reason: 'unknown' });
    expect(a.read(kept.request.id)).toEqual({ ok: true, request: kept.request, token: 'token-of-other' });
    expect(a.pendingCount).toBe(1);
    // The stopped request's expiry cancelled, the kept one's still live.
    expect(timerStates(timers)).toEqual([
      [APPROVAL_TTL_MS, true],
      [APPROVAL_TTL_MS, false],
    ]);
    expect(a.dropFor(new Set(['no-such-token']))).toBe(0);
  });

  it('refuses the 65th pending request, recording nothing: no id taken, no timer set', () => {
    const { a, timers } = approvals();
    for (let i = 0; i < MAX_PENDING_APPROVALS; i += 1) expect(a.request(FIELDS, 't').ok).toBe(true);
    expect(a.request(FIELDS, 't')).toEqual({ ok: false, full: true });
    expect(a.pendingCount).toBe(64);
    expect(timerStates(timers)).toEqual(Array.from({ length: 64 }, () => [APPROVAL_TTL_MS, false]));
    // The refused request drew no id: the next one made, once a place is free, has the 65th (0x40).
    a.take('0000000000000000');
    const next = a.request(FIELDS, 't');
    expect(next.ok && next.request.id).toBe('0000000000000040');
  });

  it('expires a request at 10 minutes, then knows it as expired for 10 more, then as unknown', () => {
    const { a, timers } = approvals();
    a.request(FIELDS, 't');
    expect(a.read('nope')).toEqual({ ok: false, reason: 'unknown' });
    expect(timers.fire(APPROVAL_TTL_MS)).toBe(1);
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'expired' });
    expect(timers.fire(APPROVAL_TTL_MS)).toBe(1);
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'unknown' });
    expect(timers.pending()).toBe(0);
  });

  it('keeps at most 64 expired ids: with 65 expired, the oldest is unknown and its forget-timer cancelled', () => {
    const { a, timers } = approvals();
    for (let i = 0; i <= MAX_EXPIRED_IDS; i += 1) {
      a.request(FIELDS, 't');
      // Expire each in turn, so the first is the oldest.
      const expiry = present(timers.live.at(-1), 'timers.live.at(-1)');
      expiry.cancelled = true;
      expiry.callback();
    }
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'unknown' });
    expect(a.read('0000000000000001')).toEqual({ ok: false, reason: 'expired' });
    expect(a.read(MAX_EXPIRED_IDS.toString(16).padStart(16, '0'))).toEqual({ ok: false, reason: 'expired' });
    // Per id, its expiry (fired) then its forget-timer: the first id's forget-timer cancelled by the eviction, so no
    // timer outlives its id; the other 64 still live.
    expect(timerStates(timers)).toEqual([
      [APPROVAL_TTL_MS, true],
      [APPROVAL_TTL_MS, true],
      ...Array.from({ length: 64 }, () => [
        [APPROVAL_TTL_MS, true],
        [APPROVAL_TTL_MS, false],
      ]).flat(),
    ]);
    expect(timers.pending()).toBe(64);
  });

  it("refuses an id whose agent has left as agent_gone, asking by the asking agent's own token, after unknown and expired", () => {
    const online = new Set(['tok-1', 'tok-2']);
    const asked: string[] = [];
    const { a, timers } = approvals((t) => {
      asked.push(t);
      return online.has(t);
    });
    const first = a.request(FIELDS, 'tok-1');
    a.request({ ...FIELDS, agent: 'payer-2' }, 'tok-2');
    if (!first.ok) throw new Error('setup: the request was refused');
    online.delete('tok-2');
    expect(a.read('0000000000000000')).toEqual({ ok: true, request: first.request, token: 'tok-1' });
    expect(a.read('0000000000000001')).toEqual({ ok: false, reason: 'agent_gone' });
    // An unknown id is refused before any agent is asked about.
    expect(a.read('ffffffffffffffff')).toEqual({ ok: false, reason: 'unknown' });
    online.delete('tok-1');
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'agent_gone' });
    // An expired id is refused as expired, its agent gone or not, before any agent is asked about.
    expect(timers.fire(APPROVAL_TTL_MS)).toBe(2);
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'expired' });
    expect(asked).toEqual(['tok-1', 'tok-2', 'tok-1']);
  });

  it('take removes the request at once, cancelling its expiry: a second read is unknown', () => {
    const { a, timers } = approvals();
    a.request(FIELDS, 't');
    a.take('0000000000000000');
    expect(a.read('0000000000000000')).toEqual({ ok: false, reason: 'unknown' });
    expect(timers.pending()).toBe(0);
    a.take('0000000000000000');
  });

  it('stop clears every timer: pending requests and remembered expired ids (A32)', () => {
    const { a, timers } = approvals();
    a.request(FIELDS, 't');
    a.request(FIELDS, 't');
    const timer = present(timers.live[0], 'timers.live[0]');
    timer.cancelled = true;
    timer.callback();
    expect(timers.pending()).toBe(2);
    a.stop();
    expect(timers.pending()).toBe(0);
    expect(a.pendingCount).toBe(0);
  });

  it('refuses an id that is not 16 lowercase hex characters (a defect in the id source), recording nothing', () => {
    const ids = [
      'ABC',
      '0123456789ABCDEF', // uppercase
      '0123456789abcde', // 15
      '0123456789abcdef0', // 17
      'x0123456789abcdef', // 16 hex after a non-hex: an unanchored pattern's
      '0123456789abcdefx', // and before one
      '0123456789abcdeg', // 16, one not hex
    ];
    expect(
      ids.map((id) => {
        const { a, timers } = approvals(
          () => true,
          () => id,
        );
        return [thrownMessage(() => a.request(FIELDS, 't')), a.pendingCount, timers.live.length];
      }),
    ).toEqual([
      ['approval id "ABC": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "0123456789ABCDEF": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "0123456789abcde": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "0123456789abcdef0": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "x0123456789abcdef": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "0123456789abcdefx": not 16 fresh lowercase hex characters', 0, 0],
      ['approval id "0123456789abcdeg": not 16 fresh lowercase hex characters', 0, 0],
    ]);
  });

  // A repeated id would overwrite the request held under it, and an approval of the id carry out another call than
  // the one first requested (R12 (a), (b)).
  it('refuses an id already pending, or remembered as expired, leaving what is held under it as it was', () => {
    const pendingIds = ['00000000000000a1', '00000000000000a1'];
    const pending = approvals(
      () => true,
      () => present(pendingIds.shift(), 'a pending id'),
    );
    const first = pending.a.request(FIELDS, 'tok-1');
    if (!first.ok) throw new Error('setup: the request was refused');
    expect(thrownMessage(() => pending.a.request({ ...FIELDS, tool: 'refund' }, 'tok-2'))).toBe(
      'approval id "00000000000000a1": not 16 fresh lowercase hex characters',
    );
    expect(pending.a.read('00000000000000a1')).toEqual({ ok: true, request: first.request, token: 'tok-1' });
    expect(pending.a.pendingCount).toBe(1);
    expect(timerStates(pending.timers)).toEqual([[APPROVAL_TTL_MS, false]]);

    const expiredIds = ['00000000000000b2', '00000000000000b2'];
    const expired = approvals(
      () => true,
      () => present(expiredIds.shift(), 'an expired id'),
    );
    expired.a.request(FIELDS, 'tok-1');
    expect(expired.timers.fire(APPROVAL_TTL_MS)).toBe(1);
    expect(thrownMessage(() => expired.a.request(FIELDS, 'tok-2'))).toBe(
      'approval id "00000000000000b2": not 16 fresh lowercase hex characters',
    );
    expect(expired.a.read('00000000000000b2')).toEqual({ ok: false, reason: 'expired' });
    expect(expired.a.pendingCount).toBe(0);
    // Its expiry (fired) and its forget-timer; nothing more.
    expect(timerStates(expired.timers)).toEqual([
      [APPROVAL_TTL_MS, true],
      [APPROVAL_TTL_MS, false],
    ]);
  });
});

describe('AuditLog (R14)', () => {
  const line = (outcome: string) => ({
    time: '2026-10-01T12:00:00.000Z',
    agent: 'payer-1',
    conversation: 'c'.repeat(32),
    module: 'ledger',
    tool: 'transfer',
    argumentsSha256: 'a'.repeat(64),
    approval: '0000000000000000',
    idempotencyKey: 'k'.repeat(32),
    outcome,
  });
  const C32 = 'c'.repeat(32);
  const A64 = 'a'.repeat(64);
  const K32 = 'k'.repeat(32);
  /** The file's text for `line(outcome)` with `approval`: R14's fields in R14's order, written out, and a newline. */
  const text = (outcome: string, approval = '0000000000000000') =>
    `{"time":"2026-10-01T12:00:00.000Z","agent":"payer-1","conversation":"${C32}","module":"ledger","tool":"transfer","argumentsSha256":"${A64}","approval":"${approval}","idempotencyKey":"${K32}","outcome":"${outcome}"}\n`;

  /**
   * An open that records, in one list, each opening and each call on the handle it gives — the real file's, so what
   * is written lands on disk. `failWrite` makes the next write reject with it, writing nothing.
   */
  function recordingOpen() {
    const ops: unknown[][] = [];
    const state: { failWrite?: Error; failOpen?: Error } = {};
    const open: AppendOpen = async (path, flags, mode) => {
      ops.push(['open', path, flags, mode]);
      if (state.failOpen !== undefined) {
        const failure = state.failOpen;
        delete state.failOpen;
        throw failure;
      }
      const real = await (await import('node:fs/promises')).open(path, flags, mode);
      return {
        write: async (data: string) => {
          ops.push(['write', data]);
          if (state.failWrite !== undefined) {
            const failure = state.failWrite;
            delete state.failWrite;
            throw failure;
          }
          return real.write(data);
        },
        sync: () => {
          ops.push(['sync']);
          return real.sync();
        },
        close: () => {
          ops.push(['close']);
          return real.close();
        },
      };
    };
    return { open, ops, state };
  }

  it("R14's fields, in R14's order", () => {
    expect(AUDIT_FIELDS).toEqual([
      'time',
      'agent',
      'conversation',
      'module',
      'tool',
      'argumentsSha256',
      'approval',
      'idempotencyKey',
      'outcome',
    ]);
  });

  it("opens the file only to append, 0600, and writes one synced line per call with exactly R14's keys in order", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-audit-'));
    const file = join(dir, 'audit', 'consequential.jsonl');
    const { open, ops } = recordingOpen();
    const audit = new AuditLog({ file, open });
    await audit.append(line('sending'));
    await audit.append(line('ok'));
    const first = await readFile(file, 'utf8');
    await audit.append({ ...line('sending'), approval: '0000000000000001' });
    await audit.append({ ...line('unknown_outcome'), approval: '0000000000000001' });
    const after = await readFile(file, 'utf8');
    expect(first).toBe(text('sending') + text('ok'));
    // The first two lines are byte-identical after the later calls: appended to, never rewritten.
    expect(after).toBe(
      text('sending') + text('ok') + text('sending', '0000000000000001') + text('unknown_outcome', '0000000000000001'),
    );
    // Each call: opened to append, 0600, its one line written, synced, then closed.
    const call = (data: string) => [['open', file, 'a', 0o600], ['write', data], ['sync'], ['close']];
    expect(ops).toEqual([
      ...call(text('sending')),
      ...call(text('ok')),
      ...call(text('sending', '0000000000000001')),
      ...call(text('unknown_outcome', '0000000000000001')),
    ]);
    expect((await (await import('node:fs/promises')).stat(file)).mode & 0o777).toBe(0o600);
  });

  it('writes one append at a time: two begun together are not interleaved, and land in the order they were called', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-audit-'));
    const file = join(dir, 'consequential.jsonl');
    const { open, ops } = recordingOpen();
    const audit = new AuditLog({ file, open });
    const sending = audit.append(line('sending'));
    const ok = audit.append(line('ok'));
    await Promise.all([sending, ok]);
    expect(ops).toEqual([
      ['open', file, 'a', 0o600],
      ['write', text('sending')],
      ['sync'],
      ['close'],
      ['open', file, 'a', 0o600],
      ['write', text('ok')],
      ['sync'],
      ['close'],
    ]);
    expect(await readFile(file, 'utf8')).toBe(text('sending') + text('ok'));
  });

  it("writes only R14's fields, whatever else the caller passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-audit-'));
    const file = join(dir, 'consequential.jsonl');
    const audit = new AuditLog({ file, open: (p, f, m) => import('node:fs/promises').then((fs) => fs.open(p, f, m)) });
    await audit.append({ ...line('ok'), arguments: '{"canary":"CANARY-ARG"}' } as never);
    expect(await readFile(file, 'utf8')).toBe(text('ok'));
  });

  it('passes a failed open or write to its caller, a write failing still closes the file, and the next append still runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-audit-'));
    const file = join(dir, 'consequential.jsonl');
    const { open, ops, state } = recordingOpen();
    const audit = new AuditLog({ file, open });
    const cannotOpen = new Error('too many open files');
    state.failOpen = cannotOpen;
    await expect(audit.append(line('sending'))).rejects.toBe(cannotOpen);
    const diskFull = new Error('disk full');
    state.failWrite = diskFull;
    await expect(audit.append(line('sending'))).rejects.toBe(diskFull);
    await audit.append(line('ok'));
    expect(ops).toEqual([
      ['open', file, 'a', 0o600],
      ['open', file, 'a', 0o600],
      ['write', text('sending')],
      ['close'],
      ['open', file, 'a', 0o600],
      ['write', text('ok')],
      ['sync'],
      ['close'],
    ]);
    expect(await readFile(file, 'utf8')).toBe(text('ok'));
  });
});

describe("settledWithin (the stop's wait for approved calls, R12 (e))", () => {
  it('resolves 0 at once with nothing to wait for, 0 when all settle (a rejection counts), and the count left at the bound', async () => {
    const { settledWithin } = await import('../../src/daemon/modules/index.js');
    const timers = new TestTimers();
    expect(await settledWithin([], 1_000, timers.setTimer)).toBe(0);
    expect(await settledWithin([Promise.resolve(1), Promise.reject(new Error('x'))], 1_000, timers.setTimer)).toBe(0);
    expect(timers.pending()).toBe(0);
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const waiting = settledWithin([Promise.resolve(), slow, new Promise(() => undefined)], 1_000, timers.setTimer);
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(timers.fire(1_000)).toBe(1);
    expect(await waiting).toBe(1);
  });
});

describe("the stop's order (R12 (e); the model servers beside the reclaim, A38 (d))", () => {
  it("starts the model servers' stop beside the reclaim, tells the module host just before the reclaim (the s2 review R1-DESIGN-052), waits for approved calls after the reclaim for APPROVED_SETTLE_MS, then the traces and the lock", async () => {
    const { stopDaemon, APPROVED_SETTLE_MS } = await import('../../src/daemon/compose.js');
    const { RecordingLogger } = await import('../helpers/fakes.js');
    const order: string[] = [];
    const logger = new RecordingLogger();
    await stopDaemon({
      bootEnsure: NO_BOOT_ENSURE,
      pythonServers: { stopAll: () => Promise.resolve() },
      jobs: { stopAll: () => Promise.resolve() },
      runModels: { releaseAll: () => undefined },
      scheduler: { stop: () => Promise.resolve() },
      logger,
      beginStopping: () => {
        order.push('stopping');
        return Promise.resolve();
      },
      supervisor: {
        stopAll: (reason) => {
          order.push(`agents: ${reason}`);
          return Promise.resolve();
        },
        approvedSettled: (ms) => {
          order.push(`approved ${String(ms)}`);
          return Promise.resolve();
        },
      },
      closeServer: () => {
        order.push('server');
        return Promise.resolve();
      },
      runtime: {
        reclaim: () => (
          order.push('reclaim'),
          Promise.resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 })
        ),
      },
      moduleHost: {
        reclaimBegins: () => {
          order.push('reclaim begins');
        },
      },
      modelServer: {
        stopAll: () => {
          order.push('model servers');
          return Promise.resolve();
        },
      },
      closeTraces: () => {
        order.push('traces');
      },
      release: () => {
        order.push('lock');
        return Promise.resolve();
      },
      removeDaemonFile: () => {
        order.push('daemon file');
        return Promise.resolve();
      },
    });
    expect(APPROVED_SETTLE_MS).toBe(1_000);
    // daemon.json removed last, after the lock (debt-paydown R14, A12).
    expect(order).toEqual([
      'stopping',
      'agents: daemon stopping',
      'server',
      'model servers',
      'reclaim begins',
      'reclaim',
      'approved 1000',
      'traces',
      'lock',
      'daemon file',
    ]);
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'info', event: 'daemon.stopped', fields: {} },
    ]);
  });

  it('ends at the later of the model servers (10 s) and the reclaim with the approved wait (1 s + 1 s), not their sum', async () => {
    const { stopDaemon } = await import('../../src/daemon/compose.js');
    const { RecordingLogger } = await import('../helpers/fakes.js');
    vi.useFakeTimers({ now: 0 });
    try {
      const done: [string, number][] = [];
      const logger = new RecordingLogger();
      const stopped = stopDaemon({
        bootEnsure: NO_BOOT_ENSURE,
        pythonServers: { stopAll: () => Promise.resolve() },
        jobs: { stopAll: () => Promise.resolve() },
        runModels: { releaseAll: () => undefined },
        scheduler: { stop: () => Promise.resolve() },
        logger,
        beginStopping: () => Promise.resolve(),
        removeDaemonFile: () => Promise.resolve(),
        supervisor: {
          stopAll: () => Promise.resolve(),
          approvedSettled: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                resolve();
              }, 1_000),
            ),
        },
        closeServer: () => Promise.resolve(),
        runtime: {
          reclaim: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 });
              }, 1_000),
            ),
        },
        moduleHost: { reclaimBegins: () => undefined },
        modelServer: {
          stopAll: () =>
            new Promise((resolve) =>
              setTimeout(() => {
                done.push(['model servers', Date.now()]);
                resolve();
              }, 10_000),
            ),
        },
        closeTraces: () => {
          done.push(['traces', Date.now()]);
        },
        release: () => {
          done.push(['lock', Date.now()]);
          return Promise.resolve();
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await stopped;
      expect(done).toEqual([
        ['model servers', 10_000],
        ['traces', 10_000],
        ['lock', 10_000],
      ]);
      expect(logger.entries).toEqual([
        { level: 'info', event: 'daemon.stopping', fields: {} },
        { level: 'info', event: 'daemon.stopped', fields: {} },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a model-server stop failing while the reclaim runs is no unhandled rejection: the reclaim and the approved wait finish, then the stop fails with it, the lock kept as before', async () => {
    const { stopDaemon } = await import('../../src/daemon/compose.js');
    const { RecordingLogger } = await import('../helpers/fakes.js');
    const order: string[] = [];
    const failure = new Error('llama-server would not stop');
    let reclaimed!: () => void;
    const logger = new RecordingLogger();
    const stopped = stopDaemon({
      bootEnsure: NO_BOOT_ENSURE,
      pythonServers: { stopAll: () => Promise.resolve() },
      jobs: { stopAll: () => Promise.resolve() },
      runModels: { releaseAll: () => undefined },
      scheduler: { stop: () => Promise.resolve() },
      logger,
      beginStopping: () => Promise.resolve(),
      removeDaemonFile: () => {
        order.push('daemon file');
        return Promise.resolve();
      },
      supervisor: {
        stopAll: () => Promise.resolve(),
        approvedSettled: () => {
          order.push('approved');
          return Promise.resolve();
        },
      },
      closeServer: () => Promise.resolve(),
      runtime: {
        reclaim: () =>
          new Promise((resolve) => {
            reclaimed = () => {
              order.push('reclaim');
              resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 });
            };
          }),
      },
      moduleHost: { reclaimBegins: () => undefined },
      modelServer: { stopAll: async () => Promise.reject(failure) },
      closeTraces: () => {
        order.push('traces');
      },
      release: () => {
        order.push('lock');
        return Promise.resolve();
      },
    });
    // The rejection is settled now, long before the reclaim ends.
    await new Promise((resolve) => setImmediate(resolve));
    reclaimed();
    await expect(stopped).rejects.toBe(failure);
    expect(order).toEqual(['reclaim', 'approved']);
    // Its failure logged, and no daemon.stopped.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.model_servers_stop_failed', fields: { error: failure } },
    ]);
  });

  // The stop's caller logs whatever it throws as daemon.stop_failed (compose.ts's requestStop), so the wait's own
  // failure, when thrown, is not logged here too; when the servers' failure is thrown in its place, it is logged here.
  it("a failing approved wait does not drop the model servers' failure: it is logged and thrown first, the wait's own failure logged; with the servers stopped, the wait's own failure is thrown; either way the traces, the lock and daemon.json are kept", async () => {
    const { stopDaemon } = await import('../../src/daemon/compose.js');
    const { RecordingLogger } = await import('../helpers/fakes.js');
    const servers = new Error('llama-server would not stop');
    const settle = new Error('the audit log could not be written');
    const run = (modelFails: boolean) => {
      const logger = new RecordingLogger();
      const after: string[] = [];
      const stopped = stopDaemon({
        bootEnsure: NO_BOOT_ENSURE,
        pythonServers: { stopAll: () => Promise.resolve() },
        jobs: { stopAll: () => Promise.resolve() },
        runModels: { releaseAll: () => undefined },
        scheduler: { stop: () => Promise.resolve() },
        logger,
        beginStopping: () => Promise.resolve(),
        removeDaemonFile: () => {
          after.push('daemon file');
          return Promise.resolve();
        },
        supervisor: { stopAll: () => Promise.resolve(), approvedSettled: async () => Promise.reject(settle) },
        closeServer: () => Promise.resolve(),
        runtime: {
          reclaim: () => Promise.resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 }),
        },
        moduleHost: { reclaimBegins: () => undefined },
        modelServer: { stopAll: async () => (modelFails ? Promise.reject(servers) : undefined) },
        closeTraces: () => {
          after.push('traces');
        },
        release: () => {
          after.push('lock');
          return Promise.resolve();
        },
      });
      return { logger, stopped, after };
    };
    const both = run(true);
    await expect(both.stopped).rejects.toBe(servers);
    expect(both.logger.entries).toEqual([
      { level: 'info', event: 'daemon.stopping', fields: {} },
      { level: 'error', event: 'daemon.model_servers_stop_failed', fields: { error: servers } },
      { level: 'error', event: 'daemon.approved_settle_failed', fields: { error: settle } },
    ]);
    expect(both.after).toEqual([]);
    const one = run(false);
    await expect(one.stopped).rejects.toBe(settle);
    expect(one.logger.entries).toEqual([{ level: 'info', event: 'daemon.stopping', fields: {} }]);
    expect(one.after).toEqual([]);
  });
});
