// The watch view (src/portal/watch-view.ts; docs/plans/archive/portal.md R5, R9, R10; portal-scene-chat R5a, R7–R9, R15–R17;
// portal-demo-stop R5, R6; 3d-modeler R18), against a fake DOM and window (tests/helpers/fake-dom.ts), a recording canvas
// (tests/helpers/fake-canvas.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): the command-line view
// restored from the tab; a watch opened, its events in the thread, the lines and the To choice, and how it ends —
// stopped, closed by the daemon, an error event, a failure, the daemon stopping; the telemetry asked every 1,000 ms, its
// table and team lines, its failure ending it; the scene's frames, still or animated, and a resize; the message box;
// the demos listed, Run demo's launch and scenarios with each way it stops, and Stop demo's lines; and the thread's
// returned files fetched and saved through the client.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentColours } from '../../src/portal/agent-colour.js';
import { PortalFailure } from '../../src/portal/client.js';
import { STOPPING_LINE } from '../../src/portal/messages.js';
import { WatchView } from '../../src/portal/watch-view.js';
import { present } from '../../src/shared/assert-present.js';
import { WATCH_CLOSED } from '../../src/shared/lines.js';
import type {
  AgentTelemetry,
  ConversationEvent,
  ConversationMessage,
  Demo,
  DemosResponse,
  TelemetryResponse,
  UploadResponse,
} from '../../src/shared/protocol.js';
import { recordingContext } from '../helpers/fake-canvas.js';
import { FakeDaemonClient, LiveStream, streamOf, streamThrows } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeCanvasElement, FakeElement, FakeEvent, FakeWindow } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

const AT = '2026-10-26T12:34:56.789Z';

/** portal.css's scene colours, each its own name. */
const TOKENS = Object.fromEntries(
  [
    '--scene-floor',
    '--agent-0',
    '--agent-1',
    '--agent-2',
    '--agent-3',
    '--agent-4',
    '--agent-5',
    '--agent-6',
    '--agent-7',
    '--agent-8',
    '--agent-9',
    '--agent-10',
    '--agent-11',
    '--scene-visor',
    '--scene-eyes',
    '--scene-tread',
    '--scene-signal',
    '--scene-shadow',
    '--scene-amber',
    '--ink',
    '--scene-card',
    '--scene-failure',
  ].map((name) => [name, name.slice(2)]),
);

const NO_USER = 'This page has no user ID: type one in the send view (asha --portal user=<id> opens a page with one).';

/** A turn of the event loop: every promise the view chained on the fakes' answers has settled. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A launch's refusal for licences not agreed (licence-agreement R3), naming one licence of one model. */
const REFUSAL = {
  type: 'error',
  reason: 'licences_not_agreed',
  detail: 'licences not agreed: apache-2.0 (hewo-model): launch from the portal or a terminal to agree',
  agreement: {
    licences: [
      { id: 'apache-2.0', models: [{ id: 'hewo-model', source: 'https://example.org/LICENSE', fingerprint: 'f' }] },
    ],
    notices: [],
    digest: 'd',
  },
} as const;

/** The repeat's refusal, a detail of its own: the line a second refusal shows is that one's (licence-agreement R5). */
const REFUSED_AGAIN = {
  ...REFUSAL,
  detail: 'licences not agreed: apache-2.0 (hewo-model): changed since it was shown',
} as const;

/** The agreement dialog open over the page (licence-agreement R5), if one is. */
const dialogOf = (win: FakeWindow): FakeElement | undefined =>
  win.document.body.children.find((c) => c.tagName === 'DIALOG');

/** Waits for the agreement dialog to open (licence-agreement R5), then presses its button for `answer`. */
async function answerDialog(win: FakeWindow, answer: 'agree' | 'cancel'): Promise<void> {
  await until(() => {
    expect(dialogOf(win)).toBeDefined();
  });
  present(
    present(dialogOf(win), 'the agreement dialog')
      .descendants()
      .find((d) => d.getAttribute('data-answer') === answer),
    `its ${answer} button`,
  ).click();
}

/** Waits for the view to open `live`: a watch it asks for when its run gets there, not after a count of turns. */
async function opened(live: LiveStream): Promise<void> {
  await until(() => {
    expect(live.call).toBeDefined();
  });
}

/** A message of a conversation: bot-1's reply to ann on `channel`, unless `fields` say otherwise. */
const message = (fields: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  channel: 'main',
  from: 'bot-1',
  to: 'ann',
  kind: 'output',
  text: 'hi',
  at: AT,
  conversation: 'c-1',
  user: 'ann',
  ...fields,
});

/** A conversation that settles with a reply: exit 0, conversation `id`. */
const settles = (id: string, channel = 'main'): ConversationEvent[] => [
  {
    type: 'posted',
    message: message({ from: 'ann', to: null, kind: 'input', conversation: id, channel }),
    working: ['bot-1'],
  },
  { type: 'message', message: message({ conversation: id, channel }), working: [] },
];

/** The launch of a team of one, as the daemon streams it. */
const launch = (channel: string) =>
  streamOf(
    [
      { type: 'member', name: 'lead', recipe: 'hewo' },
      { type: 'launched', agent: { handle: 'lead-1', channel, recipe: 'hewo', image: 'i' } },
      { type: 'team_launched', team: 'relay', agents: [] },
    ],
    'ended',
  );

/** One agent's telemetry: idle, no team, unless `fields` say otherwise. */
const agent = (handle: string, fields: Partial<AgentTelemetry> = {}): AgentTelemetry => ({
  handle,
  recipe: 'solo',
  team: null,
  teamEntry: null,
  entry: false,
  model: 'm',
  deliveries: 0,
  modelCalls: 0,
  lastModelCallMs: null,
  modelCallsInFlight: 0,
  lastError: null,
  ...fields,
});

/** The watch view's page as portal/index.html has it, its window, client and view. */
function watchPage(props: { readonly user?: string; readonly stored?: string; readonly reduced?: boolean } = {}) {
  const win = new FakeWindow(TOKENS);
  win.media.matches = props.reduced ?? false;
  if (props.stored !== undefined) win.sessionStorage.items.set('asha.portal.watch-cli', props.stored);
  const doc = win.document;
  const { ctx, calls } = recordingContext();
  doc.canvasContext = () => ctx;
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const make = (tag: string, id: string, attributes: Readonly<Record<string, string>> = {}): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  };
  const option = (value: string): FakeElement => {
    const node = doc.createElement('option');
    node.setAttribute('value', value);
    return node;
  };
  const channel = make('input', 'watch-channel');
  channel.value = 'main';
  const watchButton = make('button', 'watch-button');
  watchButton.textContent = 'Watch';
  const watchForm = make('form', 'watch-form');
  watchForm.append(
    channel,
    watchButton,
    make('input', 'watch-cli', { type: 'checkbox' }),
    make('input', 'watch-details', { type: 'checkbox', disabled: '' }),
  );
  const demoSelect = make('select', 'demo-select');
  demoSelect.append(option(''));
  const demoForm = make('form', 'demo-form');
  demoForm.append(
    demoSelect,
    make('button', 'demo-run', { disabled: '' }),
    make('button', 'demo-stop', { hidden: '', type: 'button' }),
  );
  const workflowSelect = make('select', 'workflow-select');
  workflowSelect.append(option(''));
  const workflowForm = make('form', 'workflow-form');
  workflowForm.append(workflowSelect, make('button', 'workflow-run', { disabled: '' }));
  const scene = make('canvas', 'scene');
  if (!(scene instanceof FakeCanvasElement)) throw new Error('the document made no canvas');
  scene.rect = { width: 600, height: 400 };
  const composeTo = make('select', 'compose-to');
  composeTo.append(option(''));
  const composeForm = make('form', 'compose-form', { hidden: '' });
  composeForm.append(
    composeTo,
    make('textarea', 'compose-text'),
    make('input', 'compose-files', { type: 'file' }),
    make('button', 'compose-attach', { type: 'button' }),
    make('div', 'compose-picked', { hidden: '' }),
    make('p', 'compose-as'),
  );
  const thread = make('div', 'watch-thread');
  const output = make('div', 'watch-output', { hidden: '' });
  doc.body.append(
    watchForm,
    demoForm,
    workflowForm,
    make('p', 'watch-state'),
    make('div', 'watch-teams'),
    scene,
    thread,
    output,
    composeForm,
    make('tbody', 'telemetry-rows'),
  );
  const client = new FakeDaemonClient();
  const colours = new AgentColours();
  const view = new WatchView(win.asWindow(), client.asClient(), props.user, colours);
  const field = (id: string): FakeElement => present(doc.getElementById(id), id);
  /** Submits the watch form with `name` in its channel box. */
  const submitWatch = async (name?: string): Promise<FakeEvent> => {
    if (name !== undefined) channel.value = name;
    const event = watchForm.dispatch(new FakeEvent('submit'));
    await flush();
    return event;
  };
  /** Telemetry answered empty for `on`, a live watch stream queued, and the watch opened. */
  const watch = async (on = 'main', agents: readonly string[] = []): Promise<LiveStream> => {
    if (!client.answers.has(`/v1/telemetry?channel=${on}`))
      client.answers.set(`/v1/telemetry?channel=${on}`, { body: { channel: on, agents: [] } });
    const live = new LiveStream();
    client.streams.push(live.script);
    await submitWatch(on);
    live.emit({ type: 'watching', channel: on, agents });
    await flush();
    return live;
  };
  /** The thread's entries but its writing lines, each as its class and its text. */
  const entries = (): string[] =>
    thread.children
      .filter((c) => !['tool-lines', 'writing-lines'].includes(c.className))
      .map((c) => `${c.className}|${c.textContent}`);
  const linesRoot = present(output.children[0], 'lines');
  const lines = (): string[] => linesRoot.children.map((c) => c.textContent);
  return {
    win,
    doc,
    client,
    view,
    field,
    scene,
    thread,
    output,
    linesRoot,
    lines,
    entries,
    watch,
    submitWatch,
    colours,
    calls,
  };
}

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the watch view’s controls (portal R5; portal-scene-chat R9, R15)', () => {
  it('says whom the box posts as, restores the command-line view from the tab, and Show details follows it', () => {
    const { win, field, output, thread, linesRoot } = watchPage({ user: 'ann', stored: '1' });
    const details = field('watch-details');
    const before = [field('compose-as').textContent, output.hidden, thread.hidden, details.disabled];
    details.checked = true;
    details.dispatch(new FakeEvent('change'));
    const verbose = linesRoot.className;
    const cli = field('watch-cli');
    cli.checked = false;
    cli.dispatch(new FakeEvent('change'));
    expect([before, verbose, [output.hidden, thread.hidden, details.disabled], win.mediaQueries]).toEqual([
      ['as ann', false, true, false],
      'lines watch-lines verbose',
      [true, false, true],
      ['(prefers-reduced-motion: reduce)'],
    ]);
  });

  it('says the page has no user without one, and starts in the chat', () => {
    const { field, output, thread } = watchPage();
    expect([field('compose-as').textContent, output.hidden, thread.hidden, field('watch-details').disabled]).toEqual([
      NO_USER,
      true,
      false,
      true,
    ]);
  });
});

describe("each agent's colour, one for its bubbles and its robot (portal-agent-activity R2)", () => {
  it('seeds the roster in its members’ code-unit order and each joiner after: the director and the analyst apart, a bubble and its robot alike', async () => {
    const { calls, colours, scene, thread, watch, win } = watchPage();
    // A scene with room for all six robots, none of them in the badge.
    scene.rect = { width: 1_600, height: 900 };
    // Animated, so nothing is drawn until a frame runs: the bubbles below, in another order, see each member first.
    const live = await watch('main', ['analyst-1', 'critic-1', 'director-1', 'writer-1']);
    live.emit({ type: 'agent_joined', agent: 'zed-1' });
    live.emit({ type: 'agent_joined', agent: 'bee-1' });
    for (const from of ['writer-1', 'director-1', 'bee-1', 'analyst-1', 'director-2', 'zed-1'])
      live.emit({ type: 'message', message: message({ from, to: null, kind: 'output', text: from }) });
    await flush();
    calls.length = 0;
    win.runFrames(100);
    const bubbles = thread.children
      .filter((c) => c.className.startsWith('chat-msg'))
      .map((c) => [c.getAttribute('data-from'), c.getAttribute('data-colour')]);
    // Each robot's shell: the last agent colour its antenna was stroked in before its handle's label.
    const shells = ['analyst-1', 'critic-1', 'director-1', 'writer-1', 'zed-1', 'bee-1'].map((handle) => {
      const label = calls.findIndex((c) => c[0] === 'fillText' && c[1] === handle);
      if (label < 0) return [handle, 'not drawn'];
      const stroke = calls
        .slice(0, label)
        .findLast((c) => c[0] === '=' && c[1] === 'strokeStyle' && String(c[2]).startsWith('agent-'));
      return [handle, stroke?.[2]];
    });
    live.end('aborted');
    expect([bubbles, shells, colours.of('main', 'writer-2')]).toEqual([
      [
        ['writer-1', '3'],
        ['director-1', '2'],
        ['bee-1', '5'],
        ['analyst-1', '0'],
        ['director-2', '2'],
        ['zed-1', '4'],
      ],
      [
        ['analyst-1', 'agent-0'],
        ['critic-1', 'agent-1'],
        ['director-1', 'agent-2'],
        ['writer-1', 'agent-3'],
        ['zed-1', 'agent-4'],
        ['bee-1', 'agent-5'],
      ],
      // The page's one allocator: the Send view, given it too, reads the same index for a member on this channel.
      3,
    ]);
  });
});

describe('a watch (portal R5, R9)', () => {
  it("opens GET /v1/channel for the channel named (main when blank), fills the To choice, prints --watch's lines, and stops", async () => {
    const { client, view, field, lines, entries, scene, win, submitWatch } = watchPage({ user: 'ann' });
    client.answers.set('/v1/telemetry?channel=main', { body: { channel: 'main', agents: [] } });
    const live = new LiveStream();
    client.streams.push(live.script);
    const closed = view.open();
    const submit = await submitWatch('  ');
    const opened = [
      closed,
      view.open(),
      field('watch-channel').value,
      field('watch-button').textContent,
      field('watch-state').textContent,
      field('compose-form').hidden,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
    ];
    win.now = 250;
    live.emit({ type: 'watching', channel: 'main', agents: ['a-1'] });
    live.emit({ type: 'agent_joined', agent: 'b-1' });
    const to = field('compose-to');
    // The user's pick, as the browser reports it: kept over the team's entry (team-default-recipient R7).
    to.value = 'b-1';
    to.dispatch(new FakeEvent('change'));
    live.emit({ type: 'message', message: message({ from: 'b-1', to: null, kind: 'output', text: 'hello all' }) });
    live.emit({ type: 'agent_left', agent: 'a-1', detail: 'stopped' });
    const watching = [to.options.map((o) => o.value), to.value, scene.getAttribute('data-event-at'), entries()];
    const stop = await submitWatch();
    await flush();
    expect([submit.defaultPrevented, stop.defaultPrevented, opened, watching]).toEqual([
      true,
      true,
      [
        false,
        true,
        'main',
        'Stop watching',
        'Watching channel main.',
        false,
        [['/v1/channel?name=main', { method: 'GET' }, []]],
      ],
      [
        ['', 'b-1'],
        'b-1',
        '250',
        ['note|b-1 joined', 'chat-msg from-agent kind-output|b-1 → everyone12:34:56Zhello all', 'note|a-1 left'],
      ],
    ]);
    expect([
      view.open(),
      field('watch-state').textContent,
      field('watch-button').textContent,
      field('compose-form').hidden,
      lines(),
      client.json.mock.calls,
      client.report.mock.calls,
    ]).toEqual([
      false,
      'Stopped watching channel main.',
      'Watch',
      true,
      [
        '+ b-1 joined the channel\n12:34:56Z [c-1] output b-1 → all agents: hello all\n- a-1 left the channel: stopped\n',
        '',
        '› watching channel "main" (agents: a-1); Stop watching to end it\n',
      ],
      [['GET', '/v1/telemetry?channel=main']],
      [],
    ]);
  });

  it('refuses a channel name that is not one, opening nothing', async () => {
    const { client, lines, entries, submitWatch, field } = watchPage();
    await submitWatch('no spaces');
    const refusal = '✗ "no spaces" is not a channel name (/^[a-z][a-z0-9-]{0,31}$/)';
    expect([lines()[1], entries(), client.streamCalls, field('watch-button').textContent]).toEqual([
      `${refusal}\n`,
      [`note failure|${refusal}`],
      [],
      'Watch',
    ]);
  });

  it('says a watch the daemon closed, and reports it as stream_cut', async () => {
    const { client, entries, field, watch } = watchPage();
    const live = await watch();
    live.end('ended');
    await flush();
    expect([field('watch-state').textContent, entries(), client.report.mock.calls]).toEqual([
      'The watch of channel main ended; see the chat or its command-line view.',
      [`note failure|${WATCH_CLOSED.trimEnd()}`],
      [['stream_cut', '/v1/channel']],
    ]);
  });

  it("ends on the daemon's error event, its line on stderr, reported as stream_error with its reason", async () => {
    const { client, lines, field, watch } = watchPage();
    const live = await watch();
    expect(live.emit({ type: 'error', reason: 'slow_reader', detail: 'the watcher fell behind' })).toBe(true);
    await flush();
    expect([field('watch-state').textContent, lines()[1], client.report.mock.calls]).toEqual([
      'The watch of channel main ended; see the chat or its command-line view.',
      '✗ slow_reader: the watcher fell behind\n',
      [['stream_error', '/v1/channel slow_reader']],
    ]);
  });

  it('shows a watch that fails as a failure note, reported; the daemon stopping is said and not reported', async () => {
    const { client, entries, field, submitWatch } = watchPage();
    client.answers.set('/v1/telemetry?channel=main', { body: { channel: 'main', agents: [] } });
    client.streams.push(
      streamThrows(
        new PortalFailure(
          'report',
          '✗ request_failed: /v1/channel could not be sent (TypeError)\n',
          'request_failed',
          '/v1/channel TypeError',
        ),
      ),
      streamThrows(new PortalFailure('stopping', STOPPING_LINE)),
    );
    await submitWatch('main');
    await flush();
    const failed = [field('watch-state').textContent, entries()];
    await submitWatch('main');
    await flush();
    expect([failed, field('watch-state').textContent, entries(), client.report.mock.calls]).toEqual([
      [
        'The watch of channel main failed; see the chat or its command-line view.',
        ['note failure|✗ request_failed: /v1/channel could not be sent (TypeError)'],
      ],
      'The daemon is stopping.',
      [`note failure|${STOPPING_LINE.trimEnd()}`],
      [['request_failed', '/v1/channel TypeError']],
    ]);
  });
});

describe("the To choice's default: the one team's entry member (team-default-recipient R7, A6)", () => {
  /** A member of team `team`, whose entry is `teamEntry`; it is that entry when its member name (`<name>-<n>`) is. */
  const member = (handle: string, team: string, teamEntry: string): AgentTelemetry =>
    agent(handle, { team, teamEntry, entry: handle.replace(/-\d+$/, '') === teamEntry });

  it('is the entry member once the telemetry names the one team, the options unchanged', async () => {
    const { client, field, win, watch } = watchPage({ user: 'alice' });
    client.answers.set('/v1/telemetry?channel=main', {
      body: {
        channel: 'main',
        agents: [member('prompt-analyst-1', 'video', 'generator'), member('generator-1', 'video', 'generator')],
      },
    });
    const to = field('compose-to');
    const live = await watch('main', ['prompt-analyst-1', 'generator-1']);
    win.runTimers();
    await flush();
    const filled = [to.options.map((o) => o.value), to.value];
    live.end('aborted');
    await flush();
    expect(filled).toEqual([['', 'prompt-analyst-1', 'generator-1'], 'generator-1']);
  });

  it("leaves the options' elements in place on a telemetry answer that changes nothing (the short code review's R1-DESIGN-001)", async () => {
    const { client, field, win, watch } = watchPage({ user: 'alice' });
    const team = { channel: 'main', agents: [member('lead-1', 'crew', 'lead'), member('helper-1', 'crew', 'lead')] };
    client.answers.set('/v1/telemetry?channel=main', { body: team });
    const to = field('compose-to');
    const live = await watch('main', ['lead-1', 'helper-1']);
    win.runTimers();
    await flush();
    const first = [...to.options];
    win.runTimers();
    await flush();
    const second = [...to.options];
    live.end('aborted');
    await flush();
    expect([second.length, second.every((option, i) => option === first[i]), to.value]).toEqual([3, true, 'lead-1']);
  });

  it("keeps the user's pick, everyone too, over the entry; a new watch fills the entry again", async () => {
    const { client, field, win, watch } = watchPage({ user: 'alice' });
    const team = { channel: 'main', agents: [member('lead-1', 'crew', 'lead'), member('helper-1', 'crew', 'lead')] };
    client.answers.set('/v1/telemetry?channel=main', { body: team });
    const to = field('compose-to');
    const first = await watch('main', ['lead-1', 'helper-1']);
    win.runTimers();
    await flush();
    const before = to.value;
    to.value = '';
    to.dispatch(new FakeEvent('change'));
    win.runTimers();
    await flush();
    const picked = to.value;
    first.end('aborted');
    await flush();
    const second = await watch('main', ['lead-1', 'helper-1']);
    win.runTimers();
    await flush();
    const again = to.value;
    second.end('aborted');
    await flush();
    expect([before, picked, again]).toEqual(['lead-1', '', 'lead-1']);
  });

  it.each([
    ['two teams', [member('lead-1', 'crew', 'lead'), member('director-1', 'images', 'director')]],
    ['a team and an agent launched alone', [member('lead-1', 'crew', 'lead'), agent('hewo-1')]],
    ['a team whose entry is everyone', [member('greeter-1', 'self-select', 'everyone')]],
    ['a team whose entry member is not online', [member('helper-1', 'crew', 'lead')]],
    ['agents launched alone', [agent('hewo-1'), agent('hewo-2')]],
  ])('is everyone with %s', async (_, agents) => {
    const { client, field, win, watch } = watchPage({ user: 'alice' });
    client.answers.set('/v1/telemetry?channel=main', { body: { channel: 'main', agents } });
    const to = field('compose-to');
    const live = await watch(
      'main',
      agents.map((a) => a.handle),
    );
    win.runTimers();
    await flush();
    const value = to.value;
    live.end('aborted');
    await flush();
    expect(value).toBe('');
  });
});

describe('the telemetry (portal R10; portal-scene-chat R7, R9)', () => {
  it('fills the table and the team lines in join order, lights a lamp as writing, and asks again every 1,000 ms', async () => {
    const { client, win, field, scene, thread, watch } = watchPage({ reduced: true });
    win.now = 1_000;
    const answer: TelemetryResponse = {
      channel: 'main',
      agents: [
        agent('a-1', {
          recipe: 'hewo',
          team: 'crew',
          model: 'm1',
          deliveries: 3,
          modelCalls: 5,
          lastModelCallMs: 120,
          modelCallsInFlight: 1,
          lastError: { span: 'asha.chat', reason: 'timeout', at: '2026-10-26T12:00:01.000Z' },
        }),
        agent('b-1'),
        agent('d-0', { team: 'crew' }),
        agent('c-1'),
      ],
    };
    client.answers.set('/v1/telemetry?channel=main', { body: answer });
    const live = await watch('main', ['b-1', 'a-1']);
    const firstAsk = [scene.getAttribute('data-frames'), thread.children.map((c) => c.textContent)];
    win.runTimers();
    await flush();
    const rows = field('telemetry-rows').children.map((tr) => [
      tr.getAttribute('data-handle'),
      ...tr.children.map((td) => td.textContent),
    ]);
    const teams = field('watch-teams').children.map((p) => [
      p.getAttribute('data-kind'),
      p.getAttribute('data-id'),
      p.textContent,
    ]);
    const writing = thread.children.filter((c) => c.className === 'writing-lines').map((c) => c.textContent);
    const timers = [...win.timers.values()].map((t) => t.ms);
    const frames = scene.getAttribute('data-frames');
    live.end('aborted');
    await flush();
    expect([firstAsk, rows, teams, writing, timers, frames, client.json.mock.calls, win.timers.size]).toEqual([
      // The thread's tool lines and writing lines, both empty.
      ['2', ['', '']],
      [
        ['a-1', 'a-1', 'hewo', 'crew', 'm1', '3', '5', '120 ms', '1', 'asha.chat timeout at 12:00:01Z'],
        ['b-1', 'b-1', 'solo', '—', 'm', '0', '0', '—', '0', '—'],
        ['d-0', 'd-0', 'solo', 'crew', 'm', '0', '0', '—', '0', '—'],
        ['c-1', 'c-1', 'solo', '—', 'm', '0', '0', '—', '0', '—'],
      ],
      [
        ['recipe', 'solo', 'recipe solo: b-1'],
        ['team', 'crew', 'team crew: a-1, d-0'],
        ['recipe', 'solo', 'recipe solo: c-1'],
      ],
      ['a-1 is writing…'],
      [1_000],
      '3',
      [
        ['GET', '/v1/telemetry?channel=main'],
        ['GET', '/v1/telemetry?channel=main'],
      ],
      0,
    ]);
  });

  it('holds the same abort listeners however many times it has asked telemetry: one for its wait, never one per ask', async () => {
    const { client, win, watch } = watchPage({ reduced: true });
    client.answers.set('/v1/telemetry?channel=main', { body: { channel: 'main', agents: [] } });
    const waiting = new Set<unknown>();
    const added = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const live = await watch();
    const counts: number[] = [];
    for (let poll = 0; poll < 5; poll += 1) {
      win.runTimers();
      await flush();
      for (const [type, listener] of added.mock.calls) if (type === 'abort') waiting.add(listener);
      for (const [type, listener] of removed.mock.calls) if (type === 'abort') waiting.delete(listener);
      added.mockClear();
      removed.mockClear();
      counts.push(waiting.size);
    }
    live.end('aborted');
    await flush();
    expect([counts, client.json.mock.calls.length, win.timers.size]).toEqual([[2, 2, 2, 2, 2], 6, 0]);
  });

  it('says no agent is online in one row spanning the table', async () => {
    const { field, watch } = watchPage();
    await watch();
    const row = present(field('telemetry-rows').children[0], 'row');
    expect([
      field('telemetry-rows').children.length,
      row.children.map((td) => [td.getAttribute('colspan'), td.className, td.textContent]),
    ]).toEqual([1, [['9', 'muted', 'No agent is online on channel main.']]]);
  });

  it('shows a telemetry failure, reported, and says the telemetry is no longer updated: no more asks', async () => {
    const { client, win, lines, entries, watch } = watchPage();
    client.answers.set('/v1/telemetry?channel=main', {
      error: new PortalFailure(
        'report',
        '✗ timeout: /v1/telemetry did not answer in time\n',
        'timeout',
        '/v1/telemetry',
      ),
    });
    await watch();
    expect([lines()[1], entries(), client.report.mock.calls, win.timers.size, client.json.mock.calls.length]).toEqual([
      '✗ timeout: /v1/telemetry did not answer in time\n✗ telemetry is no longer updated for this watch\n',
      [
        'note failure|✗ timeout: /v1/telemetry did not answer in time',
        'note failure|✗ telemetry is no longer updated for this watch',
      ],
      [['timeout', '/v1/telemetry']],
      0,
      1,
    ]);
  });

  it('drops an answer or a failure that arrives after the watch stopped', async () => {
    const { client, field, entries, submitWatch } = watchPage();
    const answers: { resolve: (body: unknown) => void; reject: (error: Error) => void }[] = [];
    client.json.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({
            resolve: (body) => {
              resolve({ status: 200, body });
            },
            reject,
          });
        }),
    );
    for (const settle of [
      (a: (typeof answers)[number]) => {
        a.resolve({ channel: 'main', agents: [agent('a-1')] });
      },
      (a: (typeof answers)[number]) => {
        a.reject(new Error('cut'));
      },
    ]) {
      const live = new LiveStream();
      client.streams.push(live.script);
      await submitWatch('main');
      await submitWatch();
      settle(present(answers.at(-1), 'answer'));
      await flush();
    }
    expect([
      field('telemetry-rows').children.length,
      entries(),
      client.report.mock.calls,
      field('watch-state').textContent,
    ]).toEqual([0, [], [], 'Stopped watching channel main.']);
  });
});

describe('the scene (portal-scene-chat R5a, R9)', () => {
  it('animates one frame per display refresh, and a new watch ends the old loop', async () => {
    const { win, scene, watch, submitWatch } = watchPage();
    await watch();
    const first = [...win.frames.keys()];
    win.runFrames(100);
    win.runFrames(130);
    const drawn = scene.getAttribute('data-frames');
    await submitWatch();
    const pending = [...win.frames.keys()];
    await watch();
    expect([
      first.length,
      drawn,
      pending.length,
      win.frames.size,
      [...win.frames.keys()].some((id) => pending.includes(id)),
    ]).toEqual([1, '2', 1, 1, false]);
  });

  it('draws a still frame for each event with reduced motion, and follows the setting as it changes', async () => {
    const { win, scene, watch } = watchPage({ reduced: true });
    const live = await watch();
    const still = [win.frames.size, scene.getAttribute('data-frames')];
    live.emit({ type: 'agent_joined', agent: 'a-1' });
    const afterEvent = scene.getAttribute('data-frames');
    win.media.change(false);
    const animated = win.frames.size;
    win.media.change(true);
    expect([still, afterEvent, animated, win.frames.size, scene.getAttribute('data-frames')]).toEqual([
      [0, '2'],
      '3',
      1,
      0,
      '4',
    ]);
  });

  it('sizes the scene to its box on a resize — drawing it when still — and does nothing before a watch', async () => {
    const { win, scene, watch } = watchPage({ reduced: true });
    win.dispatch('resize');
    const before = [scene.width, scene.getAttribute('data-frames')];
    await watch();
    const opened = [scene.width, scene.height, scene.getAttribute('data-frames')];
    scene.rect = { width: 320, height: 210 };
    win.devicePixelRatio = 2;
    win.dispatch('resize');
    const still = [scene.width, scene.height, scene.getAttribute('data-frames')];
    win.media.change(false);
    win.dispatch('resize');
    expect([before, opened, still, scene.getAttribute('data-frames')]).toEqual([
      [0, null],
      [600, 400, '2'],
      [640, 420, '3'],
      '3',
    ]);
  });

  it('skips a resize while the scene has no box (the view hidden), and sizes it again when the view is shown (R3-DESIGN-001)', async () => {
    const { win, client, scene, view, watch } = watchPage({ reduced: true });
    client.answers.set('/v1/demos', { body: { demos: [] } });
    client.answers.set('/v1/workflows', { body: { shipped: true, workflows: [] } });
    await watch();
    const opened = [scene.width, scene.height, scene.getAttribute('data-frames')];
    scene.rect = { width: 0, height: 0 };
    win.dispatch('resize');
    const hidden = [scene.width, scene.height, scene.getAttribute('data-frames')];
    scene.rect = { width: 300, height: 200 };
    await view.shown();
    expect([opened, hidden, [scene.width, scene.height, scene.getAttribute('data-frames')]]).toEqual([
      [600, 400, '2'],
      [600, 400, '2'],
      [300, 200, '3'],
    ]);
  });

  it('when shown before any watch, only reads the demos and the workflows again (workflows R4)', async () => {
    const { client, scene, view } = watchPage({ reduced: true });
    client.answers.set('/v1/demos', { body: { demos: [] } });
    client.answers.set('/v1/workflows', { body: { shipped: true, workflows: [] } });
    await view.shown();
    expect([scene.width, scene.getAttribute('data-frames'), client.json.mock.calls]).toEqual([
      0,
      null,
      [
        ['GET', '/v1/demos'],
        ['GET', '/v1/workflows'],
      ],
    ]);
  });
});

describe('the message box (portal-scene-chat R15)', () => {
  it('posts its text to the watched channel as the user, to the agent chosen, on Return; its ✗ and ⚠ lines are notes', async () => {
    const { client, field, entries, watch } = watchPage({ user: 'ann' });
    await watch('lab', ['bot-1']);
    field('compose-to').value = 'bot-1';
    const text = field('compose-text');
    text.value = 'Hello';
    client.streams.push(streamOf(settles('c-5', 'lab')), streamOf([], { status: 400, text: 'bad' }));
    const enter = text.dispatch(new FakeEvent('keydown', { key: 'Enter' }));
    await flush();
    text.value = 'again';
    field('compose-to').value = '';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      enter.defaultPrevented,
      text.value,
      client.streamCalls.slice(1).map((c) => [c.path, c.init.body]),
      entries().filter((e) => e.startsWith('note')),
      client.report.mock.calls,
    ]).toEqual([
      true,
      '',
      [
        ['/v1/conversations', { user: 'ann', channel: 'lab', to: 'bot-1', message: 'Hello' }],
        ['/v1/conversations', { user: 'ann', channel: 'lab', message: 'again' }],
      ],
      ['note failure|✗ the daemon rejected the message: HTTP 400: bad'],
      [['bad_status', '/v1/conversations 400']],
    ]);
  });

  it('leaves Shift+Return, a composing input method and any other key to the box, and posts nothing blank or unwatched', async () => {
    const { client, field, watch } = watchPage({ user: 'ann' });
    const text = field('compose-text');
    text.value = 'Hello';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await watch();
    const keys = [
      new FakeEvent('keydown', { key: 'Enter', shiftKey: true }),
      new FakeEvent('keydown', { key: 'Enter', isComposing: true }),
      new FakeEvent('keydown', { key: 'a' }),
    ].map((e) => text.dispatch(e).defaultPrevented);
    text.value = '   ';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([keys, client.streamCalls.length]).toEqual([[false, false, false], 1]);
  });

  it('says the page has no user, posting nothing', async () => {
    const { client, field, entries, watch } = watchPage();
    await watch();
    field('compose-text').value = 'Hello';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([entries(), client.streamCalls.length, field('compose-text').value]).toEqual([
      [`note failure|${NO_USER}`],
      1,
      'Hello',
    ]);
  });

  it('grows its one-line text field to its text, on typing, a resize and the tab shown (the owner, 2026-11-06)', async () => {
    const { client, field, view, watch, win } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: { demos: [] } });
    client.answers.set('/v1/workflows', { body: { shipped: true, workflows: [] } });
    const text = field('compose-text');
    // The box has to be shown for the field to have a box to measure (R1-DESIGN-001): the watch opens it.
    await watch('lab');
    text.style.heights.length = 0;
    text.scrollHeight = 60;
    text.dispatch(new FakeEvent('input'));
    text.scrollHeight = 88;
    win.dispatch('resize');
    text.scrollHeight = 44;
    await view.shown();
    expect(text.style.heights).toEqual(['auto', '60px', 'auto', '88px', 'auto', '44px']);
  });

  it('never sizes its field while the box is hidden, and sizes a kept draft when the next watch opens (R1-DESIGN-001)', async () => {
    const { field, submitWatch, watch, win } = watchPage({ user: 'ann' });
    const text = field('compose-text');
    text.value = 'line one\nline two';
    text.scrollHeight = 54;
    // No watch yet: the box is hidden and has no box to measure, so a resize writes nothing.
    win.dispatch('resize');
    const beforeWatch = [...text.style.heights];
    await watch('lab');
    const opened = [...text.style.heights];
    // Stopped, the box is hidden again: its draft is kept, and a resize measures nothing.
    await submitWatch();
    text.scrollHeight = 0;
    win.dispatch('resize');
    const stopped = [...text.style.heights];
    // The next watch sizes the kept draft to its text again, now that it has a box.
    text.scrollHeight = 54;
    await watch('lab');
    expect([beforeWatch, opened, stopped, [...text.style.heights]]).toEqual([
      [],
      ['auto', '54px'],
      ['auto', '54px'],
      ['auto', '54px', 'auto', '54px'],
    ]);
  });

  it('sizes its text field back to one line when its message is sent (the owner, 2026-11-06)', async () => {
    const { client, field, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    const text = field('compose-text');
    // The watch's opening sized the field once; this case is the send's own sizing.
    text.style.heights.length = 0;
    text.value = 'Hello';
    // The one line the browser measures once the box is emptied: 7 + 20 + 7 px, the stylesheet's minimum.
    text.scrollHeight = 34;
    client.streams.push(streamOf(settles('c-5', 'lab')));
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([text.style.heights, text.value]).toEqual([['auto', '34px'], '']);
  });
});

describe("the message box's files (docs/plans/archive/image-generation.md R20, A15)", () => {
  const CAT = '/channel/upload-0123456789abcdef/cat.png';
  const NOTES = '/channel/upload-0123456789abcdef/notes.txt';
  /** The sha256 of each file's bytes, `png` and `notes`, as the page hashes them for the upload's manifest. */
  const SHA_OF_PNG = '8f8cbb7dcf46e0bc7d53265749a6c17d116093a6ba95e442764060c76fd4a86c';
  const SHA_OF_NOTES = 'ab5aa97074c454a0632057e704220d9a6678fbf773a0a5806fc09b8173b07309';
  const ANSWER: UploadResponse = {
    upload: 'u-1',
    files: [
      { name: 'cat.png', size: 3, sha256: SHA_OF_PNG },
      { name: 'notes.txt', size: 5, sha256: SHA_OF_NOTES },
    ],
  };
  /** A drag event carrying `dataTransfer`, as a browser's dragover and drop do. */
  const drag = (type: string, dataTransfer: object): FakeEvent => Object.assign(new FakeEvent(type), { dataTransfer });

  it('opens the file picker from the paperclip inside the field (the owner, 2026-11-06)', () => {
    const { field } = watchPage({ user: 'ann' });
    const clicked: string[] = [];
    field('compose-files').addEventListener('click', () => clicked.push('files'));
    field('compose-attach').click();
    expect(clicked).toEqual(['files']);
  });

  it.each(['picked', 'dropped'] as const)(
    'sends files %s on the box as the Send view sends them — the space, the upload, then the conversation with attachments — and draws the image in its bubble from the page’s own bytes',
    async (how) => {
      const { client, field, thread, watch } = watchPage({ user: 'ann' });
      const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/cat');
      vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      const live = await watch('lab', ['bot-1']);
      const files = [new File(['png'], 'cat.png'), new File(['notes'], 'notes.txt')];
      let streamsAtUpload: number | undefined;
      client.upload.mockImplementationOnce(() => {
        streamsAtUpload = client.streamCalls.length;
        return Promise.resolve({ ok: true, answer: ANSWER });
      });
      client.streams.push(
        streamOf([{ type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: [] }]),
        streamOf(settles('c-7', 'lab')),
      );
      if (how === 'picked') {
        field('compose-files').files = files;
        field('compose-files').dispatch(new FakeEvent('change'));
      } else field('compose-form').dispatch(drag('drop', { files }));
      // The box shows the image before Send, from the same bytes.
      expect(field('compose-picked').hidden).toBe(false);
      field('compose-text').value = 'Make it night';
      field('compose-form').dispatch(new FakeEvent('submit'));
      await until(() => {
        expect(client.streamCalls).toHaveLength(3);
      });
      // The input as the watch stream carries it: its attachments at the paths the upload gave them.
      live.emit({
        type: 'message',
        message: message({
          id: 'in-1',
          channel: 'lab',
          conversation: 'c-7',
          from: 'ann',
          to: null,
          kind: 'input',
          text: 'Make it night',
          attachments: [
            { path: CAT, size: 3, sha256: SHA_OF_PNG },
            { path: NOTES, size: 5, sha256: SHA_OF_NOTES },
          ],
        }),
      });
      await flush();
      const bubble = present(
        thread.children.find((c) => c.className === 'chat-msg from-user'),
        "ann's bubble",
      );
      expect([
        client.streamCalls.slice(1).map((c) => [c.path, c.init.body, c.answers]),
        streamsAtUpload,
        client.upload.mock.calls,
        field('compose-files').files,
        field('compose-text').value,
        field('compose-picked').hidden,
        bubble.children.map((c) => [c.tagName, c.className, c.textContent]),
        bubble
          .descendants()
          .filter((d) => d.tagName === 'IMG')
          .map((i) => [i.getAttribute('alt'), i.getAttribute('src')]),
        created.mock.calls.map(([b]) => [(b as Blob).type, (b as Blob).size]),
        client.download.mock.calls,
      ]).toEqual([
        [
          ['/v1/channel/space', { channel: 'lab' }, [400]],
          [
            '/v1/conversations',
            { user: 'ann', channel: 'lab', message: 'Make it night', attachments: 'u-1' },
            [400, 409],
          ],
        ],
        // The upload came after the watch and the space, and before the conversation.
        2,
        [
          [
            'lab',
            'ann',
            `${JSON.stringify([
              { name: 'cat.png', size: 3, sha256: SHA_OF_PNG },
              { name: 'notes.txt', size: 5, sha256: SHA_OF_NOTES },
            ])}\n`,
            files,
          ],
        ],
        [],
        '',
        true,
        [
          ['HEADER', '', 'ann → everyone12:34:56Z'],
          ['P', 'text', 'Make it night'],
          ['P', 'file-line attachment', 'cat.png (3 bytes)'],
          ['P', 'file-line attachment', 'notes.txt (5 bytes)'],
          ['A', 'preview-link', ''],
        ],
        [['cat.png', 'blob:portal/cat']],
        // From the page's own bytes, typed by the name: no route fetched them back — the box's thumbnail before Send,
        // then the bubble's.
        [
          ['image/png', 3],
          ['image/png', 3],
        ],
        [],
      ]);
    },
  );

  it('takes a drag of files on the box and leaves any other drag to the browser; an empty drop changes nothing', () => {
    const { field } = watchPage({ user: 'ann' });
    const form = field('compose-form');
    const files = [new File(['png'], 'cat.png')];
    const prevented = [
      form.dispatch(drag('dragover', { types: ['Files'] })),
      form.dispatch(drag('dragover', { types: ['text/plain'] })),
      form.dispatch(drag('drop', { files: [] })),
    ].map((e) => e.defaultPrevented);
    const before = field('compose-files').files;
    const drop = form.dispatch(drag('drop', { files }));
    expect([prevented, before, drop.defaultPrevented, field('compose-files').files]).toEqual([
      [true, false, false],
      null,
      true,
      files,
    ]);
  });

  it("refuses a file by the Send view's rules before any request: a denied name is a failure note, nothing uploaded or posted", async () => {
    const { client, field, entries, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    field('compose-files').files = [new File(['x'], 'ok.txt'), new File(['machine x'], '.netrc')];
    field('compose-text').value = 'Read these';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      entries().filter((e) => e.startsWith('note')),
      client.streamCalls.map((c) => c.path),
      client.upload.mock.calls,
      client.report.mock.calls,
    ]).toEqual([
      ['note failure|✗ .netrc: on the credential deny list (a file named .netrc)'],
      ['/v1/channel?name=lab'],
      [],
      [],
    ]);
  });

  it('shows the picked files before Send — an image by its thumbnail, each by name and size — and Clear drops them', async () => {
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/picked');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { field, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    const picked = field('compose-picked');
    expect(picked.hidden).toBe(true);
    field('compose-files').files = [new File(['png'], 'cat.PNG'), new File(['x'], 'notes.txt')];
    field('compose-files').dispatch(new FakeEvent('change'));
    const img = (i: FakeElement): string => ['img', i.getAttribute('src'), i.getAttribute('alt'), '| '].join(' ');
    const shown = (): string[] =>
      picked.children.map((c) =>
        c.tagName === 'BUTTON' ? `button ${c.textContent}` : c.children.map(img).join('') + c.textContent,
      );
    expect([picked.hidden, shown()]).toEqual([
      false,
      ['img blob:portal/picked cat.PNG | cat.PNG (3 bytes)', 'notes.txt (1 bytes)', 'button Clear'],
    ]);
    // The thumbnail is the picked bytes, typed by the name; the text file has none.
    expect(created.mock.calls.map(([blob]) => (blob as Blob).type)).toEqual(['image/png']);
    present(
      picked.children.find((c) => c.tagName === 'BUTTON'),
      'the Clear button',
    ).click();
    expect([picked.hidden, picked.children, field('compose-files').value, revoked.mock.calls]).toEqual([
      true,
      [],
      '',
      [['blob:portal/picked']],
    ]);
  });

  it('shows a picked video in its own player before Send, typed by its extension (video-generation R20)', async () => {
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/picked-video');
    const { field, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    const picked = field('compose-picked');
    field('compose-files').files = [
      new File(['mp4'], 'walk.MP4'),
      new File(['webm'], 'loop.webm'),
      new File(['x'], 'notes.txt'),
    ];
    field('compose-files').dispatch(new FakeEvent('change'));
    const first = present(picked.children[0], 'the MP4’s span');
    expect([picked.hidden, picked.children.map((c) => c.tagName), first.textContent]).toEqual([
      false,
      ['SPAN', 'SPAN', 'SPAN', 'BUTTON'],
      'walk.MP4 (3 bytes)',
    ]);
    expect(
      first.children.map((c) => [
        c.tagName,
        c.className,
        c.getAttribute('src'),
        c.getAttribute('controls'),
        c.getAttribute('preload'),
      ]),
    ).toEqual([['VIDEO', 'picked video', 'blob:portal/picked-video', '', 'metadata']]);
    // Each is typed by its name, so the player opens it; the text file makes no URL.
    expect(created.mock.calls.map(([blob]) => (blob as Blob).type)).toEqual(['video/mp4', 'video/webm']);
  });

  it('a file picked with no text sends nothing and says to type a message, the file kept; text alone stays silent', async () => {
    const { client, field, entries, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    const picked = [new File(['png'], 'cat.png')];
    field('compose-files').files = picked;
    field('compose-text').value = '  ';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      entries().filter((e) => e.startsWith('note')),
      client.streamCalls.map((c) => c.path),
      client.upload.mock.calls,
      field('compose-files').files,
    ]).toEqual([
      ['note failure|Type a message to send with the file, such as what to change in an image: the file is kept.'],
      ['/v1/channel?name=lab'],
      [],
      picked,
    ]);
    field('compose-files').files = [];
    field('compose-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect(entries().filter((e) => e.startsWith('note'))).toHaveLength(1);
  });

  it("says an upload's refusal as a failure note, as the CLI prints it, and posts no message", async () => {
    const { client, field, entries, watch } = watchPage({ user: 'ann' });
    await watch('lab');
    let uploaded!: () => void;
    const called = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    client.upload.mockImplementationOnce(() => {
      uploaded();
      return Promise.resolve({ ok: false, line: '✗ upload to channel lab: 400 sha256_mismatch: cat.png\n' });
    });
    client.streams.push(streamOf([{ type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: [] }]));
    field('compose-files').files = [new File(['png'], 'cat.png')];
    field('compose-text').value = 'Edit it';
    field('compose-form').dispatch(new FakeEvent('submit'));
    await called;
    await flush();
    expect([
      entries().filter((e) => e.startsWith('note')),
      client.streamCalls.map((c) => c.path),
      client.report.mock.calls,
    ]).toEqual([
      ['note failure|✗ upload to channel lab: 400 sha256_mismatch: cat.png'],
      ['/v1/channel?name=lab', '/v1/channel/space'],
      [],
    ]);
  });
});

describe('the pattern demos (portal-scene-chat R16, R17; portal-demo-stop R5, R6)', () => {
  const runnable = (fields: Partial<Demo> = {}): Demo =>
    ({
      pattern: 'p01-relay',
      title: 'Relay',
      page: 'docs/patterns/p01.md',
      team: 'relay',
      boundMs: 120_000,
      channel: 'p01-1',
      runnable: true,
      scenarios: [
        {
          id: 's1',
          steps: [
            { channel: 'p01-1', message: 'first' },
            { channel: 'p01-1', conversation: '@previous', message: 'second' },
          ],
        },
      ],
      ...fields,
    }) as Demo;
  const demos: DemosResponse = {
    shipped: true,
    demos: [
      runnable(),
      {
        pattern: 'p02-x',
        title: 'X',
        page: 'p',
        team: 't',
        boundMs: 1,
        channel: 'p02-1',
        runnable: false,
        reason: 'needs a cloud model',
        scenarios: [],
      },
      { pattern: 'p03-bad', page: 'p', problem: 'no asha-run block' },
    ],
  };

  it('lists each demo, one that cannot run disabled with why; Run demo is enabled for a choice, kept when listed again', async () => {
    const { client, view, field } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: demos });
    await view.refreshDemos();
    const select = field('demo-select');
    const options = select.options.map((o) => [o.value, o.textContent, o.disabled]);
    const none = field('demo-run').disabled;
    select.value = 'p01-relay';
    select.dispatch(new FakeEvent('change'));
    const chosen = field('demo-run').disabled;
    client.answers.set('/v1/demos', { body: { shipped: false, demos: [runnable()] } });
    await view.refreshDemos();
    expect([
      options,
      none,
      chosen,
      select.value,
      select.options[0]?.textContent,
      field('demo-run').disabled,
      field('demo-run').title,
    ]).toEqual([
      [
        ['', 'choose a pattern demo', false],
        ['p01-relay', 'p01-relay · Relay', false],
        ['p02-x', 'p02-x · X — needs a cloud model', true],
        ['p03-bad', 'p03-bad — cannot run: no asha-run block', true],
      ],
      true,
      false,
      'p01-relay',
      'the pattern demos come with a checkout of asha (docs/patterns/)',
      false,
      '',
    ]);
  });

  it('keeps Run demo disabled without a user, saying why; a list that cannot be read is said, reported', async () => {
    const { client, view, field, entries } = watchPage();
    client.answers.set('/v1/demos', { body: demos });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    field('demo-select').dispatch(new FakeEvent('change'));
    const noUser = [field('demo-run').disabled, field('demo-run').title];
    field('demo-form').dispatch(new FakeEvent('submit'));
    client.answers.set('/v1/demos', { error: new SyntaxError('Unexpected end of JSON input') });
    await view.refreshDemos();
    expect([
      noUser,
      field('demo-select').options.map((o) => o.textContent),
      entries(),
      client.report.mock.calls,
      client.json.mock.calls.length,
    ]).toEqual([
      [true, NO_USER],
      ['the demos could not be read'],
      ['note failure|✗ exception: SyntaxError: Unexpected end of JSON input'],
      [['exception', 'SyntaxError']],
      2,
    ]);
  });

  it('runs a demo: the open watch stopped, its channel watched, its team launched, each step sent with @previous filled, Stop demo offered', async () => {
    const { client, view, win, field, entries, watch } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: demos });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    await view.refreshDemos();
    await watch('main');
    const live = new LiveStream();
    const first = settles('c-1', 'p01-1');
    client.streams.push(
      live.script,
      launch('p01-1'),
      (call, onEvent) => {
        win.now += 1_500;
        return streamOf(first)(call, onEvent);
      },
      streamOf(settles('c-2', 'p01-1')),
    );
    field('demo-select').value = 'p01-relay';
    const submit = field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    const during = [field('demo-run').disabled, field('demo-stop').hidden, field('watch-state').textContent];
    live.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
    await flush();
    await flush();
    expect([submit.defaultPrevented, during, client.streamCalls.map((c) => [c.path, c.init.body])]).toEqual([
      true,
      [true, true, 'Watching channel p01-1.'],
      [
        ['/v1/channel?name=main', undefined],
        ['/v1/channel?name=p01-1', undefined],
        ['/v1/agents', { team: 'relay', channel: 'p01-1', followResent: true }],
        ['/v1/conversations', { channel: 'p01-1', message: 'first', user: 'ann' }],
        ['/v1/conversations', { channel: 'p01-1', conversation: 'c-1', message: 'second', user: 'ann' }],
      ],
    ]);
    expect([entries(), field('demo-run').disabled, field('demo-stop').hidden]).toEqual([
      [
        'note|demo p01-relay on channel p01-1',
        'note|s1',
        'note|s1: exit 0, 0 in 1.5 s (bound 120 s)',
        'note|its agents stay online on channel p01-1; Stop demo ends them',
      ],
      false,
      false,
    ]);
  });

  it('says a demo that cannot run from the page — not runnable, or no longer listed — and runs nothing', async () => {
    const { client, view, field, entries } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: demos });
    await view.refreshDemos();
    const select = field('demo-select');
    for (const pattern of ['p02-x', 'p09-gone']) {
      if (!select.options.some((o) => o.value === pattern)) {
        const gone = select.ownerDocument.createElement('option');
        gone.setAttribute('value', pattern);
        select.append(gone);
      }
      select.value = pattern;
      field('demo-form').dispatch(new FakeEvent('submit'));
      await flush();
    }
    expect([entries(), client.streamCalls]).toEqual([
      [
        'note failure|✗ p02-x cannot run from this page: needs a cloud model',
        'note failure|✗ p09-gone cannot run from this page',
      ],
      [],
    ]);
  });

  it('stops at a launch that fails, at a step with no conversation to answer, at a step that did not settle, and at the daemon stopping', async () => {
    const { client, view, field, entries, submitWatch } = watchPage({ user: 'ann' });
    const scenario = (id: string, steps: Demo['scenarios'][number]['steps']) => ({ id, steps });
    const demo = runnable({
      scenarios: [
        scenario('no-previous', [{ channel: 'p01-1', conversation: '@previous', message: 'x' }]),
        scenario('unsettled', [{ channel: 'p01-1', message: 'y' }]),
        scenario('stopping', [{ channel: 'p01-1', message: 'z' }]),
        scenario('never', [{ channel: 'p01-1', message: 'w' }]),
      ],
    });
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [demo] } });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    const run = async (...scripts: Parameters<typeof client.streams.push>): Promise<string[]> => {
      const live = new LiveStream();
      client.streams.push(live.script, ...scripts);
      field('demo-form').dispatch(new FakeEvent('submit'));
      await flush();
      live.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
      await flush();
      await flush();
      const said = entries();
      await submitWatch();
      return said;
    };
    const failedLaunch = await run(streamOf([{ type: 'error', reason: 'launch_failed', detail: 'no image' }]));
    const stopped = await run(
      launch('p01-1'),
      streamOf([], 'ended'),
      streamThrows(new PortalFailure('stopping', STOPPING_LINE)),
    );
    expect([failedLaunch, stopped, client.report.mock.calls]).toEqual([
      [
        'note|demo p01-relay on channel p01-1',
        'note failure|✗ launch_failed: no image',
        'note failure|✗ demo p01-relay: the launch of team relay failed',
      ],
      [
        'note|demo p01-relay on channel p01-1',
        'note|no-previous',
        'note failure|no-previous: stopped: its previous step began no conversation to answer in 0.0 s (bound 120 s)',
        'note|unsettled',
        'note failure|✗ the daemon closed the conversation before it settled; see its log',
        'note failure|unsettled: stopped: a step did not settle (its line above says why) in 0.0 s (bound 120 s)',
        'note|stopping',
        'note failure|✗ demo p01-relay: the daemon is stopping',
      ],
      [
        ['stream_error', '/v1/agents launch_failed'],
        ['stream_cut', '/v1/conversations'],
      ],
    ]);
  });

  it('a launch refused for licences not agreed asks in the dialog (licence-agreement R5): Cancel shows the demo not started, nothing more called or reported; Agree and launch launches once more and runs it', async () => {
    const { client, view, win, field, entries, submitWatch } = watchPage({ user: 'ann' });
    const demo = runnable({ scenarios: [{ id: 's1', steps: [{ channel: 'p01-1', message: 'first' }] }] });
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [demo] } });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    client.answers.set('/v1/licences', { body: { agreements: [] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    const run = async (answer: 'agree' | 'cancel', ...scripts: Parameters<typeof client.streams.push>) => {
      const live = new LiveStream();
      client.streams.push(live.script, streamOf([REFUSAL]), ...scripts);
      field('demo-form').dispatch(new FakeEvent('submit'));
      await opened(live);
      live.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
      await answerDialog(win, answer);
      // The run is over when Run demo is offered again.
      await until(() => {
        expect(field('demo-run').disabled).toBe(false);
      });
      const said = [entries(), field('demo-stop').hidden];
      await submitWatch();
      return said;
    };
    const cancelled = await run('cancel');
    // Each call whole: its route, its request and the statuses it takes as answers (the unit-test review of
    // licence-agreement step 3, round 2, R2-MCK-006).
    const callsOf = () => client.streamCalls.map((c) => [c.path, c.init, c.answers]);
    const cancelledCalls = callsOf();
    const cancelledJson = [...client.json.mock.calls];
    const agreed = await run('agree', launch('p01-1'), streamOf(settles('c-1', 'p01-1')));
    const read = [
      ['GET', '/v1/demos'],
      ['GET', '/v1/telemetry?channel=p01-1'],
    ];
    const watched = ['/v1/channel?name=p01-1', { method: 'GET' }, []];
    const launched = [
      '/v1/agents',
      { method: 'POST', body: { team: 'relay', channel: 'p01-1', followResent: true } },
      [400],
    ];
    expect([cancelled, cancelledCalls, cancelledJson, agreed, client.report.mock.calls]).toEqual([
      [['note|demo p01-relay on channel p01-1', 'note failure|✗ licences not agreed: nothing was launched.'], true],
      [watched, launched],
      [['GET', '/v1/demos'], ...read],
      [
        [
          'note|demo p01-relay on channel p01-1',
          'note|s1',
          'note|s1: exit 0 in 0.0 s (bound 120 s)',
          'note|its agents stay online on channel p01-1; Stop demo ends them',
        ],
        false,
      ],
      [],
    ]);
    expect([callsOf().slice(cancelledCalls.length), client.json.mock.calls.slice(cancelledJson.length)]).toEqual([
      [
        watched,
        launched,
        launched,
        [
          '/v1/conversations',
          { method: 'POST', body: { channel: 'p01-1', message: 'first', user: 'ann' } },
          [400, 409],
        ],
      ],
      [...read, ['POST', '/v1/licences', { how: 'portal', agreement: REFUSAL.agreement }, [200, 409]]],
    ]);
  });

  it('ends a demo whose watch did not open, and shows a demo list that cannot be read when Run demo reads it again', async () => {
    const { client, view, field, entries } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [runnable({ channel: 'Not A Channel' })] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    const closed = entries();
    client.answers.set('/v1/demos', {
      error: new PortalFailure('report', '✗ bad_status: /v1/demos answered HTTP 500\n', 'bad_status', '/v1/demos 500'),
    });
    field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      closed,
      entries().slice(1),
      client.streamCalls,
      client.report.mock.calls,
      field('demo-run').disabled,
    ]).toEqual([
      ['note failure|✗ "Not A Channel" is not a channel name (/^[a-z][a-z0-9-]{0,31}$/)'],
      ['note failure|✗ bad_status: /v1/demos answered HTTP 500'],
      [],
      [['bad_status', '/v1/demos 500']],
      false,
    ]);
  });

  it("stops the demo's channel: POST /v1/channel/stop, its lines in the thread and the command-line view, Stop demo then hidden", async () => {
    const { client, view, field, entries, lines } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [runnable({ scenarios: [] })] } });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    const live = new LiveStream();
    client.streams.push(live.script, launch('p01-1'));
    field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    live.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
    await flush();
    await flush();
    const offered = field('demo-stop').hidden;
    // A workflow chosen: Run workflow and Run demo are both refused while the stop is under way (workflows R4; the
    // completion review's finding 3), and both offered again once it has ended.
    client.answers.set('/v1/workflows', {
      body: {
        shipped: true,
        workflows: [{ name: 'mug', title: 'A mug', team: 'relay', to: 'lead-1', prompt: 'a mug', end: 'stop' }],
      },
    });
    await view.refreshWorkflows();
    field('workflow-select').value = 'mug';
    field('workflow-select').dispatch(new FakeEvent('change'));
    const chosen = field('workflow-run').disabled;
    const before = entries().length;
    client.streams.push(
      streamOf([
        { type: 'stopping', channel: 'p01-1', handles: ['lead-1'] },
        { type: 'agent_stopped', handle: 'lead-1' },
        { type: 'model_server_stopped', model: 'm1' },
        { type: 'stopped', channel: 'p01-1', handles: ['lead-1'], modelServers: ['m1'] },
      ]),
    );
    field('demo-stop').click();
    const stopping = [field('demo-stop').disabled, field('workflow-run').disabled, field('demo-run').disabled];
    field('demo-stop').click();
    await flush();
    expect([
      offered,
      chosen,
      stopping,
      [field('workflow-run').disabled, field('demo-run').disabled],
      client.streamCalls.at(-1),
      entries().slice(before),
      lines()[0],
      lines()[2],
      field('demo-stop').hidden,
      field('demo-stop').disabled,
    ]).toEqual([
      false,
      false,
      [true, true, true],
      [false, false],
      {
        path: '/v1/channel/stop',
        init: { method: 'POST', body: { channel: 'p01-1', source: 'portal' } },
        signal: undefined,
        answers: [404],
      },
      ['note|stopped lead-1', 'note|stopped the model server for m1'],
      'stopped lead-1\nstopped the model server for m1\n',
      '› watching channel "p01-1" (agents: lead-1); Stop watching to end it\n› stopping lead-1 on channel p01-1\n',
      true,
      false,
    ]);
  });

  it('keeps Stop demo after a stop that failed, cut or threw (each reported), and says a channel with no agent left as a plain note', async () => {
    const { client, view, field, entries } = watchPage({ user: 'ann' });
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [runnable({ scenarios: [] })] } });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    const live = new LiveStream();
    client.streams.push(live.script, launch('p01-1'));
    field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    live.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
    await flush();
    await flush();
    const before = entries().length;
    client.streams.push(
      streamOf([{ type: 'error', reason: 'channel_stop_failed', detail: 'docker refused' }]),
      streamOf([{ type: 'stopping', channel: 'p01-1', handles: [] }], 'ended'),
      streamThrows(
        new PortalFailure(
          'report',
          '✗ timeout: /v1/channel/stop did not answer in time\n',
          'timeout',
          '/v1/channel/stop',
        ),
      ),
      streamOf([], { status: 404, text: '{"error":"no agent"}' }),
    );
    const hidden: boolean[] = [];
    for (let i = 0; i < 4; i += 1) {
      field('demo-stop').click();
      await flush();
      hidden.push(field('demo-stop').hidden);
    }
    expect([hidden, entries().slice(before), client.report.mock.calls]).toEqual([
      [false, false, false, true],
      [
        'note failure|✗ docker refused',
        'note failure|✗ the daemon closed the stop of channel p01-1 before it was done',
        'note failure|✗ timeout: /v1/channel/stop did not answer in time',
        'note|✗ no agent is on channel "p01-1"',
      ],
      [
        ['stream_error', '/v1/channel/stop channel_stop_failed'],
        ['stream_cut', '/v1/channel/stop'],
        ['timeout', '/v1/channel/stop'],
      ],
    ]);
  });
});

describe("a tool call's live line on the page's clock (docs/plans/archive/portal-agent-activity.md R6)", () => {
  it('shows the line from the watch stream, rewrites its elapsed time on the window’s timer, and notes its end', async () => {
    const { win, thread, entries, watch, lines } = watchPage();
    const live = await watch('main', ['director-1']);
    const ids = {
      handle: 'director-1',
      conversation: 'c0123456789',
      call: '0123456789abcdef',
      module: 'image_generation',
      tool: 'generate',
    };
    win.now = 1_000;
    live.emit({ type: 'tool_start', ...ids, summary: 'aspect square', at: '2026-11-05T10:01:02.000Z' });
    await flush();
    const toolLines = () =>
      present(
        thread.children.find((c) => c.className === 'tool-lines'),
        'the tool lines',
      ).children.map((c) => c.textContent);
    const first = toolLines();
    win.now = 3_500;
    win.runTimers();
    await flush();
    const ticked = toolLines();
    live.emit({
      type: 'tool_done',
      ...ids,
      at: '2026-11-05T10:01:04.500Z',
      durationMs: 2_500,
      outcome: 'ok',
    });
    await flush();
    expect([first, ticked, toolLines(), entries(), lines()[0]]).toEqual([
      ['director-1 → generate (aspect square) · 0:00 elapsed'],
      ['director-1 → generate (aspect square) · 0:02 elapsed'],
      [],
      ['note tool|director-1 → generate (aspect square) · done in 2.5 s'],
      // The command-line view prints --watch's lines for both.
      '10:01:02Z [c0123456] tool director-1 → generate (aspect square)\n10:01:04Z [c0123456] tool director-1 → generate done in 2.5 s\n',
    ]);
  });
});

describe("the thread's returned files (3d-modeler R18)", () => {
  const image = { id: 'f1', name: 'shot.png', size: 3, sha256: 'ab' };

  it('fetches an image through the client and shows it from an object URL, revoked when the thread clears; a refusal or failure is said and reported', async () => {
    const { client, watch, thread, entries, lines } = watchPage();
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/1');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const blob = new Blob(['png']);
    client.download
      .mockResolvedValueOnce({ ok: true, blob })
      .mockResolvedValueOnce({
        ok: false,
        rule: '2 bytes arrived, not 3',
        report: { reason: 'stream_cut', detail: '/v1/channel/files TypeError' },
      })
      .mockResolvedValueOnce({ ok: false, rule: 'its sha256 is cd, not the ab the reply named' })
      .mockRejectedValueOnce(new PortalFailure('stopping', STOPPING_LINE));
    const live = await watch();
    for (const id of ['m1', 'm2', 'm3', 'm4']) live.emit({ type: 'message', message: message({ id, files: [image] }) });
    await flush();
    const shown = thread
      .descendants()
      .filter((d) => d.tagName === 'IMG')
      .map((d) => d.getAttribute('src'));
    expect([shown, entries().filter((e) => e.startsWith('note')), client.report.mock.calls, lines()[1]]).toEqual([
      ['blob:portal/1'],
      [
        'note failure|✗ preview shot.png: 2 bytes arrived, not 3',
        'note failure|✗ preview shot.png: its sha256 is cd, not the ab the reply named',
        `note failure|${STOPPING_LINE.trimEnd()}`,
      ],
      [['stream_cut', '/v1/channel/files TypeError']],
      `✗ preview shot.png: 2 bytes arrived, not 3\n✗ preview shot.png: its sha256 is cd, not the ab the reply named\n${STOPPING_LINE}`,
    ]);
    // The object URL is of the bytes typed by the name, so the preview's link opens the image (portal-agent-activity R1).
    const made = created.mock.calls.map(([b]) => [(b as Blob).type, (b as Blob).size]);
    expect(made).toEqual([['image/png', 3]]);
    const kept = revoked.mock.calls.length;
    live.end('aborted');
    await flush();
    await watch();
    expect([kept, revoked.mock.calls]).toEqual([0, [['blob:portal/1']]]);
  });

  it('says and reports nothing of a preview whose download ends after the thread was cleared for a new watch (R1-RELIABILITY-004)', async () => {
    const { client, watch, entries, lines } = watchPage();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/3');
    const settle: ((outcome: 'refused' | 'thrown') => void)[] = [];
    client.download.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle.push((outcome) => {
            if (outcome === 'refused')
              resolve({ ok: false, rule: 'too short', report: { reason: 'stream_cut', detail: '/v1/channel/files' } });
            else reject(new PortalFailure('stopping', STOPPING_LINE));
          });
        }),
    );
    const live = await watch();
    for (const id of ['m1', 'm2']) live.emit({ type: 'message', message: message({ id, files: [image] }) });
    await flush();
    expect(settle).toHaveLength(2);
    live.end('aborted');
    await flush();
    await watch();
    present(settle[0], 'the first download')('refused');
    present(settle[1], 'the second download')('thrown');
    await flush();
    expect([
      entries().filter((e) => e.includes('preview') || e.includes(STOPPING_LINE.trimEnd())),
      client.report.mock.calls,
      lines().join('').includes('preview'),
    ]).toEqual([[], [], false]);
  });

  it('saves a file through the browser from its Download button, a refused save said in the thread', async () => {
    const { client, watch, thread, entries } = watchPage();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/2');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const live = await watch();
    live.emit({ type: 'message', message: message({ files: [{ id: 'f2', name: 'out.txt', size: 5, sha256: 'ab' }] }) });
    const button = present(
      thread.descendants().find((d) => d.tagName === 'BUTTON'),
      'Download',
    );
    client.download
      .mockResolvedValueOnce({ ok: true, blob: new Blob(['hello']) })
      .mockResolvedValueOnce({ ok: false, rule: 'too big' });
    button.click();
    await flush();
    button.click();
    await flush();
    expect([
      client.download.mock.calls.length,
      revoked.mock.calls,
      entries().filter((e) => e.startsWith('note')),
    ]).toEqual([2, [['blob:portal/2']], ['note failure|✗ file out.txt: too big']]);
    live.end('aborted');
    await flush();
  });
});

describe('the workflows (docs/plans/archive/workflows.md R4; A4)', () => {
  const MUG = { name: 'mug', title: 'A mug', team: 'relay', to: 'lead-1', prompt: 'a blue mug', end: 'stop' };
  const CHANNEL = 'mug-abcd0123';
  const listing = (workflows: unknown[], shipped = true) => ({ body: { shipped, workflows } });
  const stopped = (channel: string) =>
    streamOf([
      { type: 'stopping', channel, handles: ['lead-1'] },
      { type: 'agent_stopped', handle: 'lead-1' },
      { type: 'stopped', channel, handles: ['lead-1'], modelServers: [] },
    ]);

  it('lists each workflow, a problem disabled; the first option says when none ship or the list cannot be read', async () => {
    const { client, view, field, entries } = watchPage({ user: 'ann' });
    client.answers.set('/v1/workflows', listing([MUG, { name: 'broken', problem: 'it holds no workflow.json' }]));
    await view.refreshWorkflows();
    const select = field('workflow-select');
    const shipped = select.options.map((o) => [o.value, o.textContent, o.disabled]);
    const none = field('workflow-run').disabled;
    select.value = 'mug';
    select.dispatch(new FakeEvent('change'));
    const chosen = field('workflow-run').disabled;
    client.answers.set('/v1/workflows', listing([], false));
    await view.refreshWorkflows();
    const unshipped = select.options.map((o) => o.textContent);
    client.answers.set('/v1/workflows', { error: new SyntaxError('Unexpected end of JSON input') });
    await view.refreshWorkflows();
    expect([
      shipped,
      none,
      chosen,
      unshipped,
      select.options.map((o) => o.textContent),
      entries(),
      client.report.mock.calls,
      client.json.mock.calls,
    ]).toEqual([
      [
        ['', 'choose a workflow', false],
        ['mug', 'A mug (mug)', false],
        ['broken', 'broken: it holds no workflow.json', true],
      ],
      true,
      false,
      ['the workflows come with a checkout of asha (workflows/)'],
      ['the workflows could not be read'],
      ['note failure|✗ exception: SyntaxError: Unexpected end of JSON input'],
      // The listing that failed is reported (workflows R4: "the failure in the thread, reported").
      [['exception', 'SyntaxError']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
      ],
    ]);
  });

  // The studio's wf-t2i-a of 2026-11-05: a workflow whose team's host pack is still being installed is runnable, as the
  // CLI runs it — its launch waits for the install (host-pack-auto-install R6, R3).
  it('its pack being installed: listed with the note and selectable; Run workflow says the wait, launches and sends the prompt', async () => {
    const installing = 'team relay: its pack relay is being installed: …';
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([{ ...MUG, installing }]));
    await page.view.refreshWorkflows();
    const select = page.field('workflow-select');
    const listed = select.options.map((o) => [o.value, o.textContent, o.disabled]);
    await run(page, launch(CHANNEL), streamOf(settles('c-1', CHANNEL)), stopped(CHANNEL));
    expect([listed, page.entries(), page.client.streamCalls.map((c) => [c.path, c.init.body])]).toEqual([
      [
        ['', 'choose a workflow', false],
        ['mug', `A mug (mug) — ${installing}`, false],
      ],
      [
        `note|workflow mug: team relay on channel ${CHANNEL}`,
        `note|workflow mug: ${installing}; its launch waits for the install`,
        'note|workflow mug: exit 0',
        'note|stopped lead-1',
      ],
      [
        [`/v1/channel?name=${CHANNEL}`, undefined],
        ['/v1/agents', { team: 'relay', channel: CHANNEL, followResent: true }],
        ['/v1/conversations', { channel: CHANNEL, to: 'lead-1', user: 'ann', message: 'a blue mug' }],
        ['/v1/channel/stop', { channel: CHANNEL, source: 'portal' }],
      ],
    ]);
  });

  it('keeps Run workflow disabled without a user, saying why', async () => {
    const { client, view, field } = watchPage();
    client.answers.set('/v1/workflows', listing([MUG]));
    await view.refreshWorkflows();
    field('workflow-select').value = 'mug';
    field('workflow-select').dispatch(new FakeEvent('change'));
    field('workflow-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([field('workflow-run').disabled, field('workflow-run').title, client.streamCalls]).toEqual([
      true,
      NO_USER,
      [],
    ]);
  });

  /** Runs `mug` from the page: its channel watched, the scripted streams answering the launch and after. */
  async function run(page: ReturnType<typeof watchPage>, ...scripts: Parameters<FakeDaemonClient['streams']['push']>) {
    const { client, field } = page;
    client.answers.set(`/v1/telemetry?channel=${CHANNEL}`, { body: { channel: CHANNEL, agents: [] } });
    const live = new LiveStream();
    client.streams.push(live.script, ...scripts);
    field('workflow-select').value = 'mug';
    const submit = field('workflow-form').dispatch(new FakeEvent('submit'));
    await opened(live);
    const during = [field('workflow-run').disabled, field('demo-run').disabled];
    live.emit({ type: 'watching', channel: CHANNEL, agents: ['lead-1'] });
    // Until the run is over (Run workflow offered again) or waits on the agreement's dialog.
    await until(() => {
      expect(!field('workflow-run').disabled || dialogOf(page.win) !== undefined).toBe(true);
    });
    return { submit, during, live };
  }

  // R1-DESIGN-002 (the code review of text-to-image step 4): the stop removes the channel's files, and the thread
  // fetched a reply's files only when asked, so Download after the stop answered 404.
  it('under "stop", a reply’s files are fetched before the stop, and its preview and Download read them after it', async () => {
    const page = watchPage({ user: 'ann' });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/kept');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const png = { id: 'f-png', name: 'b1.png', size: 3, sha256: 'aa' };
    const record = { id: 'f-json', name: 'b1.json', size: 2, sha256: 'bb' };
    const fetched: [string, number][] = [];
    page.client.download.mockImplementation((file) => {
      fetched.push([file.id, page.client.streamCalls.length]);
      return Promise.resolve({ ok: true, blob: new Blob([file.id]) });
    });
    const reply = message({ conversation: 'c-1', channel: CHANNEL, files: [png, record] });
    const [posted] = settles('c-1', CHANNEL);
    const { live } = await run(
      page,
      launch(CHANNEL),
      streamOf([present(posted, 'posted'), { type: 'message', message: reply, working: [] }]),
      stopped(CHANNEL),
    );
    // The stop has run: the watch now shows the reply, and the page is asked for its files.
    live.emit({ type: 'message', message: reply });
    await flush();
    const buttons = page.thread.descendants().filter((d) => d.tagName === 'BUTTON');
    for (const button of buttons) button.click();
    await flush();
    expect([
      fetched,
      page.client.streamCalls.map((c) => c.path),
      page.thread
        .descendants()
        .filter((d) => d.tagName === 'IMG')
        .map((d) => d.getAttribute('src')),
      buttons.map((b) => b.textContent),
      page.entries().filter((e) => e.startsWith('note failure')),
    ]).toEqual([
      // Each fetched once, while the conversation was the last stream asked: before the stop.
      [
        ['f-png', 3],
        ['f-json', 3],
      ],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations', '/v1/channel/stop'],
      ['blob:portal/kept'],
      ['Download b1.png', 'Download b1.json'],
      [],
    ]);
    live.end('aborted');
    await flush();
  });

  // R2-DESIGN-003 (the code review of text-to-image step 4): a run refused before it began cleared the kept copies,
  // while the last run's thread and its Download buttons stayed, their files removed by that run's stop.
  it('a run refused before it begins keeps the last run’s copies: its Download still reads them', async () => {
    const page = watchPage({ user: 'ann' });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/kept');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const record = { id: 'f-json', name: 'b1.json', size: 2, sha256: 'bb' };
    let downloads = 0;
    page.client.download.mockImplementation((file) => {
      downloads += 1;
      return Promise.resolve({ ok: true, blob: new Blob([file.id]) });
    });
    const reply = message({ conversation: 'c-1', channel: CHANNEL, files: [record] });
    const [posted] = settles('c-1', CHANNEL);
    const { live } = await run(
      page,
      launch(CHANNEL),
      streamOf([present(posted, 'posted'), { type: 'message', message: reply, working: [] }]),
      stopped(CHANNEL),
    );
    live.emit({ type: 'message', message: reply });
    await flush();
    const fetchedBeforeTheStop = downloads;
    // The workflow is gone from the listing when Run is pressed again: nothing begins.
    page.client.answers.set('/v1/workflows', listing([]));
    page.field('workflow-select').value = 'mug';
    page.field('workflow-form').dispatch(new FakeEvent('submit'));
    await until(() => {
      expect(page.entries().at(-1)).toBe('note failure|✗ workflow mug is not listed, or cannot run');
    });
    const button = present(
      page.thread.descendants().find((d) => d.tagName === 'BUTTON'),
      'Download b1.json',
    );
    button.click();
    await flush();
    expect([
      fetchedBeforeTheStop,
      downloads,
      button.textContent,
      page.entries().filter((e) => e.startsWith('note failure')),
    ]).toEqual([1, 1, 'Download b1.json', ['note failure|✗ workflow mug is not listed, or cannot run']]);
    live.end('aborted');
    await flush();
  });

  it('runs a workflow under "stop": its own channel watched, the team launched, the prompt as the user, then the stop', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const { submit, during } = await run(page, launch(CHANNEL), streamOf(settles('c-1', CHANNEL)), stopped(CHANNEL));
    expect([submit.defaultPrevented, during, page.client.streamCalls.map((c) => [c.path, c.init.body])]).toEqual([
      true,
      [true, true],
      [
        [`/v1/channel?name=${CHANNEL}`, undefined],
        ['/v1/agents', { team: 'relay', channel: CHANNEL, followResent: true }],
        ['/v1/conversations', { channel: CHANNEL, to: 'lead-1', user: 'ann', message: 'a blue mug' }],
        ['/v1/channel/stop', { channel: CHANNEL, source: 'portal' }],
      ],
    ]);
    expect([
      page.entries(),
      page.client.json.mock.calls,
      page.field('workflow-run').disabled,
      page.field('demo-stop').hidden,
    ]).toEqual([
      [`note|workflow mug: team relay on channel ${CHANNEL}`, 'note|workflow mug: exit 0', 'note|stopped lead-1'],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
      false,
      true,
    ]);
  });

  it('under "stay": the stay line, no stop, and Stop demo offered for the run’s channel', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([{ ...MUG, end: 'stay' }]));
    await page.view.refreshWorkflows();
    await run(page, launch(CHANNEL), streamOf(settles('c-1', CHANNEL)));
    expect([page.entries(), page.client.streamCalls.map((c) => c.path), page.field('demo-stop').hidden]).toEqual([
      [
        `note|workflow mug: team relay on channel ${CHANNEL}`,
        'note|workflow mug: exit 0',
        `note|its agents stay online on channel ${CHANNEL}; asha --stop channel=${CHANNEL} ends them`,
      ],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations'],
      false,
    ]);
  });

  it('a reply that asks: the team stays to hear the answer', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const [posted, reply] = settles('c-1', CHANNEL);
    const asking = {
      ...present(reply, 'reply'),
      message: { ...(reply as { message: ConversationMessage }).message, asks: true },
    };
    await run(page, launch(CHANNEL), streamOf([present(posted, 'posted'), asking]));
    expect([page.entries().at(-1), page.client.streamCalls.map((c) => c.path)]).toEqual([
      `note|its agents stay online on channel ${CHANNEL} to hear your answer; asha --stop channel=${CHANNEL} ends them`,
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations'],
    ]);
  });

  it('a failed launch: no message, the stop sent for what it left', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    await run(page, streamOf([{ type: 'error', reason: 'agent_start', detail: 'no image' }]), stopped(CHANNEL));
    expect([
      page.entries(),
      page.client.streamCalls.map((c) => c.path),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
    ]).toEqual([
      [
        `note|workflow mug: team relay on channel ${CHANNEL}`,
        'note failure|✗ agent_start: no image',
        'note failure|✗ workflow mug: the launch of team relay failed',
        'note|stopped lead-1',
      ],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/channel/stop'],
      [['stream_error', '/v1/agents agent_start']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
    ]);
  });

  it('a launch refused for licences not agreed asks in the dialog (licence-agreement R5): Agree and launch posts the agreement and launches once more, then runs; a second refusal is the launch’s failure; Cancel shows it not started and sends no stop', async () => {
    const outcomes: unknown[] = [];
    for (const [answer, ...after] of [
      ['agree', launch(CHANNEL), streamOf(settles('c-1', CHANNEL)), stopped(CHANNEL)],
      // The repeat refused with a detail of its own, so the line shown is told from the first's (R2-SEM-005).
      ['agree', streamOf([REFUSED_AGAIN]), stopped(CHANNEL)],
      ['cancel'],
    ] as const) {
      const page = watchPage({ user: 'ann' });
      page.client.answers.set('/v1/workflows', listing([MUG]));
      page.client.answers.set('/v1/licences', { body: { agreements: [] } });
      await page.view.refreshWorkflows();
      await run(page, streamOf([REFUSAL]), ...after);
      await answerDialog(page.win, answer);
      await until(() => {
        expect(page.field('workflow-run').disabled).toBe(false);
      });
      outcomes.push([
        page.entries(),
        // Each call whole: its route, its request and the statuses it takes as answers (R2-MCK-006).
        page.client.streamCalls.map((c) => [c.path, c.init, c.answers]),
        page.client.json.mock.calls,
        page.client.report.mock.calls,
        page.field('demo-stop').hidden,
      ]);
    }
    const launched = [
      '/v1/agents',
      { method: 'POST', body: { team: 'relay', channel: CHANNEL, followResent: true } },
      [400],
    ];
    const watched = [`/v1/channel?name=${CHANNEL}`, { method: 'GET' }, []];
    const stop = ['/v1/channel/stop', { method: 'POST', body: { channel: CHANNEL, source: 'portal' } }, [404]];
    const read = [
      ['GET', '/v1/workflows'],
      ['GET', '/v1/workflows'],
      ['GET', `/v1/telemetry?channel=${CHANNEL}`],
    ];
    const posted = ['POST', '/v1/licences', { how: 'portal', agreement: REFUSAL.agreement }, [200, 409]];
    const began = `note|workflow mug: team relay on channel ${CHANNEL}`;
    expect(outcomes).toEqual([
      [
        [began, 'note|workflow mug: exit 0', 'note|stopped lead-1'],
        [
          watched,
          launched,
          launched,
          [
            '/v1/conversations',
            { method: 'POST', body: { channel: CHANNEL, to: 'lead-1', user: 'ann', message: 'a blue mug' } },
            [400, 409],
          ],
          stop,
        ],
        [...read, posted],
        [],
        true,
      ],
      [
        [
          began,
          `note failure|✗ licences_not_agreed: ${REFUSED_AGAIN.detail}`,
          'note failure|✗ workflow mug: the launch of team relay failed',
          'note|stopped lead-1',
        ],
        [watched, launched, launched, stop],
        [...read, posted],
        [],
        true,
      ],
      [[began, 'note failure|✗ licences not agreed: nothing was launched.'], [watched, launched], read, [], true],
    ]);
  });

  it('a workflow cancelled at the agreement after a demo leaves Stop demo the demo’s channel: watched again, it is offered and stops that channel (licence-agreement R5; portal-demo-stop R5)', async () => {
    // The unit-test review of licence-agreement step 3, round 2, R2-SEM-001: Cancel puts back the channel Stop demo had.
    const page = watchPage({ user: 'ann' });
    const { client, view, field } = page;
    const demo = {
      pattern: 'p01-relay',
      title: 'Relay',
      page: 'docs/patterns/p01.md',
      team: 'relay',
      boundMs: 120_000,
      channel: 'p01-1',
      runnable: true,
      scenarios: [],
    } as Demo;
    client.answers.set('/v1/demos', { body: { shipped: true, demos: [demo] } });
    client.answers.set('/v1/telemetry?channel=p01-1', { body: { channel: 'p01-1', agents: [] } });
    await view.refreshDemos();
    field('demo-select').value = 'p01-relay';
    const demoWatch = new LiveStream();
    client.streams.push(demoWatch.script, launch('p01-1'));
    field('demo-form').dispatch(new FakeEvent('submit'));
    await flush();
    demoWatch.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
    await flush();
    await flush();
    const afterDemo = field('demo-stop').hidden;
    client.answers.set('/v1/workflows', listing([MUG]));
    client.answers.set('/v1/licences', { body: { agreements: [] } });
    await view.refreshWorkflows();
    await run(page, streamOf([REFUSAL]));
    await answerDialog(page.win, 'cancel');
    await until(() => {
      expect(field('workflow-run').disabled).toBe(false);
    });
    // The workflow's own channel is the one watched now, so Stop demo is not offered on it.
    const afterCancel = field('demo-stop').hidden;
    // The demo's channel watched again, its agent still online: Stop on the open watch, then Watch on the demo's.
    await page.submitWatch();
    const again = new LiveStream();
    client.streams.push(again.script);
    await page.submitWatch('p01-1');
    await opened(again);
    again.emit({ type: 'watching', channel: 'p01-1', agents: ['lead-1'] });
    await until(() => {
      expect(field('watch-state').textContent).toContain('p01-1');
    });
    const watchedAgain = field('demo-stop').hidden;
    const before = client.streamCalls.length;
    client.streams.push(stopped('p01-1'));
    field('demo-stop').click();
    await until(() => {
      expect(field('demo-stop').hidden).toBe(true);
    });
    expect([
      afterDemo,
      afterCancel,
      watchedAgain,
      client.streamCalls.slice(before).map((c) => [c.path, c.init, c.answers]),
      client.report.mock.calls,
    ]).toEqual([
      false,
      true,
      false,
      [['/v1/channel/stop', { method: 'POST', body: { channel: 'p01-1', source: 'portal' } }, [404]]],
      [],
    ]);
  });

  it('a run from an open watch stops that watch first, then watches its own channel', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const main = await page.watch('main');
    await run(page, launch(CHANNEL), streamOf(settles('c-1', CHANNEL)), stopped(CHANNEL));
    expect([
      main.call?.signal?.aborted,
      page.client.streamCalls.map((c) => [c.path, c.signal?.aborted]),
      page.field('watch-state').textContent,
      page.entries(),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
    ]).toEqual([
      true,
      [
        ['/v1/channel?name=main', true],
        [`/v1/channel?name=${CHANNEL}`, false],
        ['/v1/agents', undefined],
        ['/v1/conversations', undefined],
        ['/v1/channel/stop', undefined],
      ],
      `Watching channel ${CHANNEL}.`,
      [`note|workflow mug: team relay on channel ${CHANNEL}`, 'note|workflow mug: exit 0', 'note|stopped lead-1'],
      [],
      // The old watch's telemetry asked once, then the run's channel's: the listing read again on Run between them.
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/telemetry?channel=main'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
    ]);
  });

  it('a run whose watch ends before it opens launches nothing and sends no stop', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    page.client.answers.set(`/v1/telemetry?channel=${CHANNEL}`, { body: { channel: CHANNEL, agents: [] } });
    await page.view.refreshWorkflows();
    // The watch's stream ends before its `watching` event: the daemon closed it.
    page.client.streams.push(streamOf([], 'ended'));
    page.field('workflow-select').value = 'mug';
    page.field('workflow-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      page.entries(),
      page.client.streamCalls.map((c) => c.path),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
      page.field('workflow-run').disabled,
      page.field('demo-stop').hidden,
    ]).toEqual([
      [`note failure|${WATCH_CLOSED.trimEnd()}`],
      [`/v1/channel?name=${CHANNEL}`],
      [['stream_cut', '/v1/channel']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
      false,
      true,
    ]);
  });

  it('the daemon stopping mid-run is said, and no stop is sent', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const { live } = await run(page, launch(CHANNEL), streamThrows(new PortalFailure('stopping', STOPPING_LINE)));
    expect([
      page.entries(),
      page.client.streamCalls.map((c) => c.path),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
      page.field('workflow-run').disabled,
    ]).toEqual([
      [`note|workflow mug: team relay on channel ${CHANNEL}`, 'note failure|✗ workflow mug: the daemon is stopping'],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations'],
      [],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
      false,
    ]);
    live.end('aborted');
    await flush();
  });

  it('a run that ends exit 1 is said as a failure, then the stop', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const [posted] = settles('c-1', CHANNEL);
    const failed = { type: 'error', reason: 'model_failed', detail: 'the model server is down' };
    await run(page, launch(CHANNEL), streamOf([present(posted, 'posted'), failed]), stopped(CHANNEL));
    expect([
      page.entries(),
      page.client.streamCalls.map((c) => c.path),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
    ]).toEqual([
      [
        `note|workflow mug: team relay on channel ${CHANNEL}`,
        'note failure|✗ model_failed: the model server is down',
        'note failure|workflow mug: exit 1',
        'note|stopped lead-1',
      ],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations', '/v1/channel/stop'],
      [['stream_error', '/v1/conversations model_failed']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
    ]);
  });

  it('a run whose conversation does not settle is said as a failure, then the stop', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const [posted] = settles('c-1', CHANNEL);
    await run(page, launch(CHANNEL), streamOf([present(posted, 'posted')], 'ended'), stopped(CHANNEL));
    expect([
      page.entries(),
      page.client.streamCalls.map((c) => c.path),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
    ]).toEqual([
      [
        `note|workflow mug: team relay on channel ${CHANNEL}`,
        'note failure|✗ the daemon closed the conversation before it settled; see its log',
        'note failure|workflow mug: did not settle',
        'note|stopped lead-1',
      ],
      [`/v1/channel?name=${CHANNEL}`, '/v1/agents', '/v1/conversations', '/v1/channel/stop'],
      [['stream_cut', '/v1/conversations']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
    ]);
  });

  it('a file returned twice is kept once; one whose fetch fails is said, reported, and fetched from the daemon on Download', async () => {
    const page = watchPage({ user: 'ann' });
    // A URL of its own for each save, so each revoke is matched to its save.
    const created = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:portal/first')
      .mockReturnValueOnce('blob:portal/second');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const model = { id: 'f-glb', name: 'b1.glb', size: 3, sha256: 'aa' };
    const record = { id: 'f-json', name: 'b1.json', size: 2, sha256: 'bb' };
    const fetched: [string, number][] = [];
    /** Each blob the daemon's fetch answered, in the order answered: a save is matched to one by identity. */
    const answered: Blob[] = [];
    page.client.download.mockImplementation((file) => {
      fetched.push([file.id, page.client.streamCalls.length]);
      // The first fetch of the model fails; every other fetch answers its bytes.
      if (file.id === 'f-glb' && fetched.filter(([id]) => id === 'f-glb').length === 1)
        return Promise.reject(new Error('connection reset'));
      const blob = new Blob([file.id]);
      answered.push(blob);
      return Promise.resolve({ ok: true, blob });
    });
    const [posted] = settles('c-1', CHANNEL);
    const first = message({ id: 'm1', conversation: 'c-1', channel: CHANNEL, files: [record] });
    const reply = message({ id: 'm2', conversation: 'c-1', channel: CHANNEL, files: [model, record] });
    const { live } = await run(
      page,
      launch(CHANNEL),
      streamOf([
        present(posted, 'posted'),
        { type: 'message', message: first, working: ['lead-1'] },
        { type: 'message', message: reply, working: [] },
      ]),
      stopped(CHANNEL),
    );
    live.emit({ type: 'message', message: reply });
    await flush();
    const buttons = page.thread.descendants().filter((d) => d.tagName === 'BUTTON');
    for (const button of buttons) button.click();
    await flush();
    expect([
      fetched,
      page.client.download.mock.calls,
      // The saves in click order, each by the index of the answered blob it saved: the model's from its fetch after
      // the stop (answered second), the record's the copy kept before it (answered first).
      created.mock.calls.map(([blob]) => answered.indexOf(blob as Blob)),
      answered.length,
      revoked.mock.calls,
      buttons.map((b) => b.textContent),
      page.entries().filter((e) => e.startsWith('note failure')),
      page.client.report.mock.calls,
      page.client.json.mock.calls,
    ]).toEqual([
      // Before the stop (3 streams asked): the record once though returned twice, the model's fetch failing; after
      // it, the model's Download fetches from the daemon, the record's reads the kept copy.
      [
        ['f-json', 3],
        ['f-glb', 3],
        ['f-glb', 4],
      ],
      [[record], [model], [model]],
      [1, 0],
      2,
      [['blob:portal/first'], ['blob:portal/second']],
      ['Download b1.glb', 'Download b1.json'],
      ['note failure|✗ exception: Error: connection reset'],
      [['exception', 'Error']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
        ['GET', `/v1/telemetry?channel=${CHANNEL}`],
      ],
    ]);
    live.end('aborted');
    await flush();
  });

  it('a file the daemon refuses before the stop is kept as that refusal: its preview and Download after the stop say the rule and fetch nothing more', async () => {
    const page = watchPage({ user: 'ann' });
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/refused');
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    const shot = { id: 'f-png', name: 'shot.png', size: 3, sha256: 'ab' };
    const RULE = 'its sha256 is cd, not the ab the reply named';
    /** How many streams had been asked at each fetch: the channel's stop is the fourth. */
    const fetchedAt: number[] = [];
    page.client.download.mockImplementation(() => {
      fetchedAt.push(page.client.streamCalls.length);
      return Promise.resolve({ ok: false, rule: RULE });
    });
    const [posted] = settles('c-1', CHANNEL);
    const reply = message({ id: 'm2', conversation: 'c-1', channel: CHANNEL, files: [shot] });
    const { live } = await run(
      page,
      launch(CHANNEL),
      streamOf([present(posted, 'posted'), { type: 'message', message: reply, working: [] }]),
      stopped(CHANNEL),
    );
    const before = page.entries().filter((e) => e.startsWith('note failure'));
    // After the stop, the thread draws the reply: its preview reads the kept refusal, and so does its Download.
    live.emit({ type: 'message', message: reply });
    await flush();
    const buttons = page.thread.descendants().filter((d) => d.tagName === 'BUTTON');
    for (const button of buttons) button.click();
    await flush();
    expect([
      before,
      fetchedAt,
      page.client.download.mock.calls,
      created.mock.calls,
      buttons.map((b) => b.textContent),
      page.entries().filter((e) => e.startsWith('note failure')),
      page.client.report.mock.calls,
    ]).toEqual([
      [],
      [3],
      [[shot]],
      [],
      ['Download shot.png'],
      [`note failure|✗ preview shot.png: ${RULE}`, `note failure|✗ file shot.png: ${RULE}`],
      [],
    ]);
    live.end('aborted');
    await flush();
  });

  it('a listing that fails when Run is pressed is said and reported, shown as the drop-down’s one option, and runs nothing', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    page.client.answers.set('/v1/workflows', {
      error: new PortalFailure(
        'report',
        '✗ bad_status: /v1/workflows answered HTTP 500\n',
        'bad_status',
        '/v1/workflows 500',
      ),
    });
    page.field('workflow-select').value = 'mug';
    page.field('workflow-form').dispatch(new FakeEvent('submit'));
    await flush();
    expect([
      page.entries(),
      page.client.streamCalls,
      page.client.report.mock.calls,
      page.client.json.mock.calls,
      page.field('workflow-select').options.map((o) => o.textContent),
      page.field('workflow-run').disabled,
    ]).toEqual([
      ['note failure|✗ bad_status: /v1/workflows answered HTTP 500'],
      [],
      [['bad_status', '/v1/workflows 500']],
      [
        ['GET', '/v1/workflows'],
        ['GET', '/v1/workflows'],
      ],
      // As a failed read when the view is shown leaves it (workflows R4): the stale listing is not offered.
      ['the workflows could not be read'],
      true,
    ]);
  });

  it('a workflow no longer listed, or listed as a problem, runs nothing', async () => {
    const page = watchPage({ user: 'ann' });
    page.client.answers.set('/v1/workflows', listing([MUG]));
    await page.view.refreshWorkflows();
    page.client.answers.set('/v1/workflows', listing([{ name: 'mug', problem: 'team relay: gone' }]));
    page.field('workflow-select').value = 'mug';
    page.field('workflow-form').dispatch(new FakeEvent('submit'));
    await flush();
    await flush();
    expect([page.entries(), page.client.streamCalls]).toEqual([
      ['note failure|✗ workflow mug is not listed, or cannot run'],
      [],
    ]);
  });
});
