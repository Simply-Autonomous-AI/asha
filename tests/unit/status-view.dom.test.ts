// The status view (src/portal/status-view.ts; docs/plans/archive/portal.md R8, R14), against a fake DOM
// (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): `--status`'s lines from
// `GET /v1/health` with the page's own port, cleared on each refresh, and a failure shown and reported; the stop asked
// to be confirmed first, then `POST /v1/stop`, the running daemon's lines cleared and its health polled every second —
// *stopping* while it answers, *stopped serving* once it cannot be reached, `--stop`'s still-running line once
// SERVER_STOP_MS has passed — and a stop that fails: a stopping daemon said so with the button kept disabled, any other
// failure shown, reported and the button enabled again.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PortalFailure } from '../../src/portal/client.js';
import { STOPPING_LINE } from '../../src/portal/messages.js';
import { StatusView } from '../../src/portal/status-view.js';
import { Routes, type HealthResponse } from '../../src/shared/protocol.js';
import { SERVER_STOP_MS } from '../../src/shared/timing.js';
import { FakeDaemonClient } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeElement, FakeWindow } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PID = 4242;
/** How often the view polls the daemon's health while it stops. */
const STOP_POLL_MS = 1_000;
/** When the stop was asked, by the page's clock. */
const ASKED_AT = 1_000;
const STOPPED_SERVING = 'stopped serving: the daemon is finishing its stop (its agents, containers and model servers)';

const HEALTH: HealthResponse = {
  ok: true,
  pid: PID,
  version: '1.2.3',
  build: 'b1',
  startedAt: '2026-11-05T10:00:00.000Z',
  agents: [{ handle: 'hewo-1', channel: 'lobby', recipe: 'hewo', image: 'asha/hewo:abc', cloud: [] }],
};
const RUNNING = `running: pid ${String(PID)}, port 7777, version 1.2.3, build b1, started 2026-11-05T10:00:00.000Z\n`;
const AGENT = '  hewo-1  channel=lobby recipe=hewo image=asha/hewo:abc\n';

/** The status view's page, as index.html gives it, the view made over it on port 7777. */
function page() {
  const win = new FakeWindow();
  Object.assign(win, { location: { port: '7777' } });
  const doc = win.document;
  const make = (tag: string, id: string): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    doc.body.append(node);
    return node;
  };
  const parts = {
    output: make('div', 'status-output'),
    confirm: make('div', 'stop-confirm'),
    stopState: make('p', 'stop-state'),
    stopButton: make('button', 'stop-button'),
    refresh: make('button', 'status-refresh'),
    no: make('button', 'stop-no'),
    yes: make('button', 'stop-yes'),
  };
  const client = new FakeDaemonClient();
  const view = new StatusView(win.asWindow(), client.asClient());
  /** The view's replies, errors and details, as text. */
  const lines = (): string[] => (parts.output.children[0]?.children ?? []).map((pre) => pre.textContent);
  return { win, client, view, lines, ...parts };
}

/** Clicks Stop, then Yes: the stop as the user confirms it. */
function confirmStop(p: ReturnType<typeof page>): void {
  p.stopButton.click();
  p.yes.click();
}

describe('the status lines (R8)', () => {
  it('the view’s block of lines is in #status-output, empty before any refresh', () => {
    const p = page();
    expect([p.output.children.map((c) => c.className), p.lines()]).toEqual([['lines'], ['', '', '']]);
  });

  it('refresh prints `--status`’s lines from GET /v1/health with the page’s port, and reports nothing', async () => {
    const p = page();
    p.client.answers.set(Routes.health, { body: HEALTH });
    await p.view.refresh();
    expect([p.lines(), p.client.json.mock.calls, p.client.report.mock.calls]).toEqual([
      [`${RUNNING}${AGENT}`, '', ''],
      [['GET', Routes.health]],
      [],
    ]);
  });

  it('a second refresh replaces the first one’s lines: its replies, and its errors', async () => {
    const p = page();
    p.client.answers.set(Routes.health, { body: HEALTH });
    await p.view.refresh();
    p.client.answers.set(Routes.health, { error: new PortalFailure('unauthorized', 'refused\n') });
    await p.view.refresh();
    const failed = p.lines();
    p.client.answers.set(Routes.health, { body: { ...HEALTH, agents: [] } });
    await p.view.refresh();
    expect([failed, p.lines()]).toEqual([
      ['', 'refused\n', 'refused\n'],
      [RUNNING, '', ''],
    ]);
  });

  it('a failure is shown on stderr and reported once, by its reason and detail', async () => {
    const p = page();
    p.client.answers.set(Routes.health, {
      error: new PortalFailure(
        'report',
        '✗ bad_status: /v1/health answered HTTP 500\n',
        'bad_status',
        '/v1/health 500',
      ),
    });
    await p.view.refresh();
    const line = '✗ bad_status: /v1/health answered HTTP 500\n';
    expect([p.lines(), p.client.report.mock.calls]).toEqual([['', line, line], [['bad_status', '/v1/health 500']]]);
  });

  it('the Refresh button runs the refresh', async () => {
    const p = page();
    p.client.answers.set(Routes.health, { body: HEALTH });
    p.refresh.click();
    await until(() => {
      expect(p.lines()).toEqual([`${RUNNING}${AGENT}`, '', '']);
    });
  });
});

describe('the stop (R14)', () => {
  it('Stop asks first: the confirmation shown, nothing sent; No hides it again', () => {
    const p = page();
    p.confirm.hidden = true;
    p.stopButton.click();
    const asked = p.confirm.hidden;
    p.no.click();
    expect([asked, p.confirm.hidden, p.client.json.mock.calls, p.stopButton.disabled]).toEqual([
      false,
      true,
      [],
      false,
    ]);
  });

  it('Yes: POST /v1/stop, the lines cleared, then stopping while it answers, and stopped serving once unreachable', async () => {
    const p = page();
    p.client.answers.set(Routes.health, { body: HEALTH });
    await p.view.refresh();
    p.client.answers.set(Routes.stop, { body: { pid: PID } });
    p.client.health.mockResolvedValueOnce('stopping').mockResolvedValueOnce('up').mockResolvedValueOnce('unreachable');
    confirmStop(p);
    expect([p.confirm.hidden, p.stopButton.disabled]).toEqual([true, true]);
    await until(() => {
      expect(p.win.timers.size).toBe(1);
    });
    expect([
      p.client.json.mock.calls.at(-1),
      [...p.win.timers.values()].map((t) => t.ms),
      p.stopState.textContent,
      p.lines(),
    ]).toEqual([['POST', Routes.stop, {}, [202]], [STOP_POLL_MS], `stopping (pid ${String(PID)})`, ['', '', '']]);
    const polls: string[] = [];
    for (let poll = 1; poll <= 3; poll += 1) {
      p.win.runTimers();
      await until(() => {
        expect(p.client.health).toHaveBeenCalledTimes(poll);
      });
      await until(() => {
        expect(p.win.timers.size === 1 || p.stopState.textContent === STOPPED_SERVING).toBe(true);
      });
      polls.push(p.stopState.textContent);
    }
    expect([polls, p.win.timers.size, p.lines(), p.client.report.mock.calls]).toEqual([
      [`stopping (pid ${String(PID)})`, `stopping (pid ${String(PID)})`, STOPPED_SERVING],
      0,
      ['', '', ''],
      [],
    ]);
  });

  it('a daemon still answering SERVER_STOP_MS after the stop was asked: `--stop`’s still-running line, the polls ended', async () => {
    const p = page();
    p.client.answers.set(Routes.stop, { body: { pid: PID } });
    p.client.health.mockResolvedValue('up');
    p.win.now = ASKED_AT;
    confirmStop(p);
    await until(() => {
      expect(p.win.timers.size).toBe(1);
    });
    p.win.now = ASKED_AT + SERVER_STOP_MS - 1;
    p.win.runTimers();
    await until(() => {
      expect([p.client.health.mock.calls.length, p.win.timers.size]).toEqual([1, 1]);
    });
    const before = p.stopState.textContent;
    p.win.now = ASKED_AT + SERVER_STOP_MS;
    p.win.runTimers();
    const still = `✗ daemon pid ${String(PID)} is still running ${String(SERVER_STOP_MS)} ms after the stop\n`;
    await until(() => {
      expect(p.lines()).toEqual(['', still, still]);
    });
    expect([before, p.stopState.textContent, p.win.timers.size, p.stopButton.disabled]).toEqual([
      `stopping (pid ${String(PID)})`,
      '',
      0,
      true,
    ]);
  });

  it('a stop refused because the daemon is already stopping: said, not reported, the button kept disabled', async () => {
    const p = page();
    p.stopState.textContent = 'earlier';
    p.client.answers.set(Routes.stop, { error: new PortalFailure('stopping', STOPPING_LINE) });
    confirmStop(p);
    await until(() => {
      expect(p.stopState.textContent).toBe('stopping');
    });
    expect([p.lines(), p.stopButton.disabled, p.client.report.mock.calls, p.client.health.mock.calls]).toEqual([
      ['', STOPPING_LINE, STOPPING_LINE],
      true,
      [],
      [],
    ]);
  });

  it('a stop that fails otherwise: shown and reported, the state emptied and the button enabled again', async () => {
    const p = page();
    p.stopState.textContent = 'earlier';
    const line = '✗ request_failed: /v1/stop could not be sent (TypeError)\n';
    p.client.answers.set(Routes.stop, {
      error: new PortalFailure('report', line, 'request_failed', '/v1/stop TypeError'),
    });
    confirmStop(p);
    await until(() => {
      expect(p.stopButton.disabled).toBe(false);
    });
    expect([p.lines(), p.stopState.textContent, p.client.report.mock.calls, p.client.health.mock.calls]).toEqual([
      ['', line, line],
      '',
      [['request_failed', '/v1/stop TypeError']],
      [],
    ]);
  });
});
