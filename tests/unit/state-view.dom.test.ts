// The state view (src/portal/state-view.ts; docs/plans/archive/portal.md R8; agent-persistence R5, R16), against a fake DOM
// (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): `--list-state`'s lines and a
// failure shown and reported; `--reset-state` from the form — a reset of one agent run at once; a reset of everything
// or of a channel, and an erase without `name=`, first listing what goes (narrowed as the CLI narrows it) and waiting
// for `reset` to be typed, nothing matching said instead; each answer of the reset (removed, 409 refused, 400 refused
// and reported) and of the erase stream (each identity's outcome, 409, 400, closed early, an error event, a failure).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PortalFailure } from '../../src/portal/client.js';
import { StateView } from '../../src/portal/state-view.js';
import { Routes, type StateListResponse } from '../../src/shared/protocol.js';
import { FakeDaemonClient, streamOf, streamThrows } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeDocument, FakeElement, FakeEvent } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SAVED = '2026-11-05T10:00:00.000Z';
/** What the daemon holds: an agent's memory and board on channel lobby, a team member's on lobby, a pending record. */
const LISTED: StateListResponse = {
  assets: [
    {
      kind: 'agent',
      identity: 'lobby/-/hewo',
      asset: 'memory',
      bytes: 10,
      savedAt: SAVED,
      full: false,
      tainted: false,
    },
    {
      kind: 'agent',
      identity: 'lobby/crew/lead',
      asset: 'memory',
      bytes: 20,
      savedAt: SAVED,
      full: true,
      tainted: false,
    },
    { kind: 'channel', identity: 'lobby', asset: 'board', bytes: 5, savedAt: SAVED, full: false, tainted: true },
    { kind: 'channel', identity: 'other', asset: 'board', bytes: 7, savedAt: SAVED, full: false, tainted: false },
  ],
  pending: [{ identity: 'lobby/-/hewo', bytes: 3, savedAt: SAVED }],
  totalBytes: 45,
};
const LISTED_LINES = [
  `agent lobby/-/hewo memory 10 ${SAVED}`,
  `agent lobby/crew/lead memory 20 ${SAVED} full`,
  `channel lobby board 5 ${SAVED} tainted`,
  `channel other board 7 ${SAVED}`,
  `agent lobby/-/hewo pending 3 ${SAVED}`,
  'total 45 in 5 assets',
];
const lines = (texts: readonly string[]): string => texts.map((t) => `${t}\n`).join('');

/** The state view's page, as index.html gives it, the view made over it. */
function page() {
  const doc = new FakeDocument();
  const make = (tag: string, id: string, type?: string): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    if (type !== undefined) node.setAttribute('type', type);
    return node;
  };
  const parts = {
    stateOutput: make('div', 'state-output'),
    resetOutput: make('div', 'reset-output'),
    confirm: make('div', 'reset-confirm'),
    typed: make('input', 'reset-typed'),
    go: make('button', 'reset-go'),
    refresh: make('button', 'state-refresh'),
    form: make('form', 'reset-form'),
    all: make('input', 'reset-all', 'checkbox'),
    user: make('input', 'reset-user'),
    name: make('input', 'reset-name'),
    team: make('input', 'reset-team'),
    channel: make('input', 'reset-channel'),
  };
  parts.form.append(parts.all, parts.channel, parts.name, parts.team, parts.user);
  parts.confirm.append(parts.typed, parts.go);
  doc.body.append(parts.stateOutput, parts.resetOutput, parts.confirm, parts.refresh, parts.form);
  const client = new FakeDaemonClient();
  const view = new StateView(doc.asDocument(), client.asClient());
  const texts = (output: FakeElement): string[] => (output.children[0]?.children ?? []).map((pre) => pre.textContent);
  return {
    doc,
    client,
    view,
    ...parts,
    /** The list's replies, errors and details. */
    listed: () => texts(parts.stateOutput),
    /** The reset's replies, errors and details. */
    reset: () => texts(parts.resetOutput),
    /** Submits the form, as Enter or its button does; whether its default was prevented. */
    submit: () => parts.form.dispatch(new FakeEvent('submit')).defaultPrevented,
    /** Types into the confirmation box. */
    type: (text: string) => {
      parts.typed.value = text;
      parts.typed.dispatch(new FakeEvent('input'));
    },
  };
}

/** The client's report, stream, download and upload calls: [] each where only json is asked. */
function otherCalls(client: FakeDaemonClient): unknown[] {
  return [client.report.mock.calls, client.streamCalls, client.download.mock.calls, client.upload.mock.calls];
}

describe('--list-state (R5)', () => {
  it('refresh prints a line per asset, per pending record, then the total, from GET /v1/state', async () => {
    const p = page();
    p.client.answers.set(Routes.state, { body: LISTED });
    await p.view.refresh();
    expect([p.listed(), p.client.json.mock.calls, otherCalls(p.client)]).toEqual([
      [lines(LISTED_LINES), '', ''],
      [['GET', Routes.state]],
      [[], [], [], []],
    ]);
  });

  it('nothing saved: the one line `nothing saved`; a second refresh replaces the first’s lines', async () => {
    const p = page();
    p.client.answers.set(Routes.state, { body: LISTED });
    await p.view.refresh();
    p.client.answers.set(Routes.state, { body: { assets: [], pending: [], totalBytes: 0 } });
    await p.view.refresh();
    expect(p.listed()).toEqual(['nothing saved\n', '', '']);
  });

  it('a failure is shown on stderr and reported once', async () => {
    const p = page();
    const line = '✗ bad_status: /v1/state answered HTTP 500\n';
    p.client.answers.set(Routes.state, { error: new PortalFailure('report', line, 'bad_status', '/v1/state 500') });
    await p.view.refresh();
    expect([p.listed(), p.client.report.mock.calls]).toEqual([['', line, line], [['bad_status', '/v1/state 500']]]);
  });

  it('the Refresh button runs the refresh', async () => {
    const p = page();
    p.client.answers.set(Routes.state, { body: LISTED });
    p.refresh.click();
    await until(() => {
      expect(p.listed()).toEqual([lines(LISTED_LINES), '', '']);
    });
  });
});

describe('--reset-state of one agent (name=): run at once, as the CLI runs it', () => {
  it('POSTs the trimmed selector, prints each removal, and asks for nothing; the submit’s default prevented', async () => {
    const p = page();
    p.channel.value = ' lobby ';
    p.name.value = ' lead ';
    p.team.value = ' crew ';
    p.client.answers.set(Routes.stateReset, {
      body: { removed: [{ kind: 'agent', identity: 'lobby/crew/lead', asset: 'memory', bytes: 20 }] },
    });
    const prevented = p.submit();
    await until(() => {
      expect(p.reset()).toEqual(['removed agent lobby/crew/lead memory (20 bytes)\n', '', '']);
    });
    expect([prevented, p.client.json.mock.calls, p.confirm.hidden, otherCalls(p.client)]).toEqual([
      true,
      [['POST', Routes.stateReset, { channel: 'lobby', name: 'lead', team: 'crew' }, [200, 400, 409]]],
      true,
      [[], [], [], []],
    ]);
  });

  it('a 409 refusal: its ✗ line, never reported', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.name.value = 'hewo';
    p.client.json.mockResolvedValueOnce({ status: 409, body: { error: 'hewo-1 is online', reason: 'online' } });
    p.submit();
    await until(() => {
      expect(p.reset()).toEqual(['', '✗ hewo-1 is online\n', '✗ hewo-1 is online\n']);
    });
    expect(p.client.report.mock.calls).toEqual([]);
  });

  it('a 409 nothing_matches: the nothing-matches line for the selector as typed', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.name.value = 'hewo';
    p.client.json.mockResolvedValueOnce({ status: 409, body: { error: 'x', reason: 'nothing_matches' } });
    p.submit();
    const line = '✗ nothing saved matches channel=lobby name=hewo\n';
    await until(() => {
      expect(p.reset()).toEqual(['', line, line]);
    });
  });

  it('a 400: the daemon’s refusal line with its body, reported as bad_status', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.name.value = 'hewo';
    p.client.json.mockResolvedValueOnce({ status: 400, body: { error: 'bad channel' } });
    p.submit();
    const line = '✗ the daemon refused the reset: HTTP 400: {"error":"bad channel"}\n';
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['bad_status', '/v1/state/reset 400']]);
    });
    expect(p.reset()).toEqual(['', line, line]);
  });

  it('a request that fails: shown and reported', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.name.value = 'hewo';
    const line = '✗ request_failed: /v1/state/reset could not be sent (TypeError)\n';
    p.client.answers.set(Routes.stateReset, {
      error: new PortalFailure('report', line, 'request_failed', '/v1/state/reset TypeError'),
    });
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['request_failed', '/v1/state/reset TypeError']]);
    });
    expect(p.reset()).toEqual(['', line, line]);
  });
});

describe('--reset-state of everything or a channel: what goes listed, then `reset` asked for', () => {
  /** Submits the form and waits for the confirmation to be shown. */
  const asked = async (p: ReturnType<typeof page>): Promise<void> => {
    p.client.answers.set(Routes.state, { body: LISTED });
    p.submit();
    await until(() => {
      expect(p.confirm.hidden).toBe(false);
    });
  };

  it('all: every asset listed, the box emptied and focused, Go disabled until `reset` is typed, nothing sent yet', async () => {
    const p = page();
    p.all.checked = true;
    p.channel.value = 'ignored';
    p.typed.value = 'left over';
    await asked(p);
    const before = [p.typed.value, p.go.disabled, p.doc.activeElement === p.typed];
    p.type('rese');
    const partial = p.go.disabled;
    p.type('  reset ');
    expect([before, partial, p.go.disabled, p.reset(), p.client.json.mock.calls]).toEqual([
      ['', true, true],
      true,
      false,
      [lines(LISTED_LINES), '', ''],
      [['GET', Routes.state]],
    ]);
  });

  it('Go with `reset` typed: POSTs the selector asked for, the confirmation hidden, the removals printed', async () => {
    const p = page();
    p.all.checked = true;
    await asked(p);
    p.type('reset');
    p.client.answers.set(Routes.stateReset, {
      body: { removed: [{ kind: 'channel', identity: 'lobby', asset: 'board', bytes: 5 }] },
    });
    p.go.click();
    await until(() => {
      expect(p.reset()[0]).toBe(`${lines(LISTED_LINES)}removed channel lobby board (5 bytes)\n`);
    });
    expect([p.confirm.hidden, p.client.json.mock.calls.at(-1)]).toEqual([
      true,
      ['POST', Routes.stateReset, { all: true }, [200, 400, 409]],
    ]);
  });

  it('Go once the box no longer says `reset` (enabled by hand): nothing sent', async () => {
    const p = page();
    p.all.checked = true;
    await asked(p);
    p.typed.value = 'nope';
    p.go.disabled = false;
    p.go.click();
    await Promise.resolve();
    expect(p.client.json.mock.calls).toEqual([['GET', Routes.state]]);
  });

  it('Go with nothing asked for (enabled by hand): nothing sent', async () => {
    const p = page();
    p.typed.value = 'reset';
    p.go.click();
    await Promise.resolve();
    expect(p.client.json.mock.calls).toEqual([]);
  });

  it('a channel (no name=): only that channel’s assets and pending records listed', async () => {
    const p = page();
    p.channel.value = 'lobby';
    await asked(p);
    expect(p.reset()[0]).toBe(
      lines([
        `agent lobby/-/hewo memory 10 ${SAVED}`,
        `agent lobby/crew/lead memory 20 ${SAVED} full`,
        `channel lobby board 5 ${SAVED} tainted`,
        `agent lobby/-/hewo pending 3 ${SAVED}`,
        'total 38 in 4 assets',
      ]),
    );
  });

  it('a channel holding a pending record alone: it is listed and asked for, not said to match nothing', async () => {
    const p = page();
    p.channel.value = 'solo';
    p.client.answers.set(Routes.state, {
      body: { assets: [], pending: [{ identity: 'solo/-/hewo', bytes: 3, savedAt: SAVED }], totalBytes: 3 },
    });
    p.submit();
    await until(() => {
      expect(p.confirm.hidden).toBe(false);
    });
    expect(p.reset()).toEqual([lines([`agent solo/-/hewo pending 3 ${SAVED}`, 'total 3 in 1 assets']), '', '']);
  });

  it('nothing saved matches: the nothing-matches line, no confirmation, nothing sent', async () => {
    const p = page();
    p.channel.value = 'empty';
    p.team.value = 'crew';
    p.client.answers.set(Routes.state, { body: LISTED });
    p.submit();
    const line = '✗ nothing saved matches channel=empty team=crew\n';
    await until(() => {
      expect(p.reset()).toEqual(['', line, line]);
    });
    expect([p.confirm.hidden, p.client.json.mock.calls]).toEqual([true, [['GET', Routes.state]]]);
  });

  it('a second submit hides the first’s confirmation and clears its lines before listing again', async () => {
    const p = page();
    p.all.checked = true;
    await asked(p);
    p.client.answers.set(Routes.state, { body: { assets: [], pending: [], totalBytes: 0 } });
    p.submit();
    await until(() => {
      expect(p.reset()).toEqual(['', '✗ nothing saved matches all\n', '✗ nothing saved matches all\n']);
    });
    expect(p.confirm.hidden).toBe(true);
  });

  it('the listing fails: shown and reported, no confirmation', async () => {
    const p = page();
    p.all.checked = true;
    const line = '✗ timeout: /v1/state did not answer in 3000 ms\n';
    p.client.answers.set(Routes.state, { error: new PortalFailure('report', line, 'timeout', '/v1/state') });
    p.confirm.hidden = true;
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['timeout', '/v1/state']]);
    });
    expect([p.reset(), p.confirm.hidden]).toEqual([['', line, line], true]);
  });
});

describe('--reset-state with user= (R16): the erase, streamed', () => {
  /** An erase of user `ann` from agent lobby/-/hewo, its stream scripted. */
  const erase = (p: ReturnType<typeof page>): void => {
    p.channel.value = 'lobby';
    p.name.value = 'hewo';
    p.user.value = ' ann ';
  };

  it('each identity’s outcome as the CLI prints it, ending at erase_done; nothing reported', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(
      streamOf([
        { type: 'erased', identity: 'lobby/-/hewo', files: 2, bytes: 30, pendingMessages: 0 },
        { type: 'erase_done' },
        { type: 'erased', identity: 'never', files: 1, bytes: 1, pendingMessages: 0 },
      ]),
    );
    p.submit();
    await until(() => {
      expect(p.reset()[0]).toBe('erased user ann from agent lobby/-/hewo memory (2 files, 30 bytes)\n');
    });
    await Promise.resolve();
    expect([
      p.client.streamCalls.map((c) => [c.path, c.init, c.signal, c.answers]),
      p.client.json.mock.calls,
      p.client.report.mock.calls,
    ]).toEqual([
      [
        [
          Routes.stateReset,
          { method: 'POST', body: { channel: 'lobby', name: 'hewo', user: 'ann' } },
          undefined,
          [400, 409],
        ],
      ],
      [],
      [],
    ]);
  });

  it('an error event: its line, and a stream_error report naming its reason', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(streamOf([{ type: 'error', reason: 'internal', detail: 'it broke' }]));
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['stream_error', '/v1/state/reset internal']]);
    });
    expect(p.reset()[1]).toBe('✗ internal: it broke\n');
  });

  it('a stream that ends before erase_done: the closed line, and a stream_cut report', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(streamOf([], 'ended'));
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['stream_cut', '/v1/state/reset']]);
    });
    const closed = '✗ the daemon closed the erase before it finished; see its log\n';
    expect(p.reset()).toEqual(['', closed, closed]);
  });

  it('a 409 refusal answered before the stream: its ✗ line, never reported', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(
      streamOf([], { status: 409, text: JSON.stringify({ error: 'x', reason: 'nothing_matches' }) }),
    );
    p.submit();
    const line = '✗ nothing saved matches channel=lobby name=hewo\n';
    await until(() => {
      expect(p.reset()).toEqual(['', line, line]);
    });
    expect(p.client.report.mock.calls).toEqual([]);
  });

  it('a 400 answered before the stream: the daemon’s refusal line with its text, reported as bad_status', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(streamOf([], { status: 400, text: '{"error":"bad user"}' }));
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['bad_status', '/v1/state/reset 400']]);
    });
    const line = '✗ the daemon refused the erase: HTTP 400: {"error":"bad user"}\n';
    expect(p.reset()).toEqual(['', line, line]);
  });

  it('a stream that throws: shown and reported as the page’s exception, by its name', async () => {
    const p = page();
    erase(p);
    p.client.streams.push(streamThrows(new RangeError('boom')));
    p.submit();
    await until(() => {
      expect(p.client.report.mock.calls).toEqual([['exception', 'RangeError']]);
    });
    expect(p.reset()[1]).toBe('✗ exception: RangeError: boom\n');
  });

  it('an erase of a channel whose only match is a kept workspace streams at once, no confirmation, and says it was kept (R197)', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.user.value = 'ann';
    const kept = {
      kind: 'agent',
      identity: 'lobby/-/tally',
      asset: 'workspace',
      bytes: 40,
      savedAt: SAVED,
      full: false,
      tainted: false,
    } as const;
    p.client.answers.set(Routes.state, { body: { assets: [kept], pending: [], totalBytes: 40 } });
    p.client.streams.push(
      streamOf([
        { type: 'kept', kind: 'agent', identity: 'lobby/-/tally', asset: 'workspace' },
        { type: 'erase_done' },
      ]),
    );
    p.submit();
    await until(() => {
      expect(p.client.streamCalls.map((c) => c.init)).toEqual([
        { method: 'POST', body: { channel: 'lobby', user: 'ann' } },
      ]);
    });
    await until(() => {
      expect(p.reset()).toEqual([
        'kept agent lobby/-/tally workspace: shared by every user of the channel, not erased\n',
        '',
        '',
      ]);
    });
    expect(p.confirm.hidden).toBe(true);
    expect(p.reset().join('')).not.toContain('erased user');
  });

  it('an erase of a channel whose erasable workspace is all that is saved lists it, then streams once `reset` is typed (R197)', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.user.value = 'ann';
    const workspace = {
      kind: 'agent',
      identity: 'lobby/-/roomy',
      asset: 'workspace',
      bytes: 40,
      savedAt: SAVED,
      full: false,
      tainted: false,
      erasable: true,
    } as const;
    p.client.answers.set(Routes.state, { body: { assets: [workspace], pending: [], totalBytes: 40 } });
    p.submit();
    await until(() => {
      expect(p.confirm.hidden).toBe(false);
    });
    expect(p.reset()[0]).toBe(lines([`agent lobby/-/roomy workspace 40 ${SAVED}`, 'total 40 in 1 assets']));
    p.client.streams.push(
      streamOf([
        { type: 'erased', identity: 'lobby/-/roomy', asset: 'workspace', files: 2, bytes: 30, pendingMessages: 0 },
        { type: 'erase_done' },
      ]),
    );
    p.type('reset');
    p.go.click();
    await until(() => {
      expect(p.reset()[0]).toContain('erased user ann from agent lobby/-/roomy workspace (2 files, 30 bytes)\n');
    });
    expect(p.client.streamCalls.map((c) => c.init)).toEqual([
      { method: 'POST', body: { channel: 'lobby', user: 'ann' } },
    ]);
  });

  it('an erase of a channel (no name=) lists the user’s memory alone first, then streams once `reset` is typed', async () => {
    const p = page();
    p.channel.value = 'lobby';
    p.user.value = 'ann';
    p.client.answers.set(Routes.state, { body: LISTED });
    p.submit();
    await until(() => {
      expect(p.confirm.hidden).toBe(false);
    });
    const listed = p.reset()[0];
    p.client.streams.push(streamOf([{ type: 'erase_done' }]));
    p.type('reset');
    p.go.click();
    await until(() => {
      expect(p.client.streamCalls.map((c) => c.init)).toEqual([
        { method: 'POST', body: { channel: 'lobby', user: 'ann' } },
      ]);
    });
    expect(listed).toBe(
      lines([
        `agent lobby/-/hewo memory 10 ${SAVED}`,
        `agent lobby/crew/lead memory 20 ${SAVED} full`,
        'total 30 in 2 assets',
      ]),
    );
  });
});
