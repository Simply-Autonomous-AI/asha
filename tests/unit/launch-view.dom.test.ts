// The launch view (src/portal/launch-view.ts; docs/plans/archive/portal.md R8, docs/plans/archive/portal-scene-chat.md R14, R17),
// against a fake DOM (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): the
// catalogue read into the drop-down and the list, each entry's details, Choose selecting without launching, the
// `other…` box, the details checkbox, a double click's second click, and each way a launch ends — launched, refused
// with a status, closed early, an error event, a failed request, no name — with what each prints and reports. The
// licence agreement's path through the same launch is in licence-dialog.dom.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LaunchView, launchAgents } from '../../src/portal/launch-view.js';
import { OTHER } from '../../src/portal/catalog.js';
import { Lines } from '../../src/portal/view.js';
import { present } from '../../src/shared/assert-present.js';
import type { DefinitionsResponse } from '../../src/shared/protocol.js';
import { FakeDaemonClient, streamOf, streamThrows } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeDocument, FakeElement, FakeEvent } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A click event's detail: a double click's second click, a single click, a keyboard's submit. */
const DOUBLE_CLICK_SECOND = 2;
const SINGLE_CLICK = 1;
const KEYBOARD = 0;
/** The status a refused launch is answered with. */
const REFUSED = 400;

/** A catalogue of a team, a recipe and one of each that cannot launch. */
const CATALOG: DefinitionsResponse = {
  recipes: [
    { id: 'broken', problem: 'no model named nope' },
    { id: 'hewo', description: 'Says hello.', model: 'qwen3-8b', modelLadder: null },
  ],
  teams: [
    {
      id: 'crew',
      description: 'A crew.',
      members: [
        { name: 'lead', recipe: 'hewo', description: 'leads' },
        { name: 'helper', recipe: 'hewo', description: 'helps' },
      ],
    },
    { id: 'gone', problem: 'member lead names no recipe' },
  ],
};

/** The launch view's page, as index.html gives it, the view made over it and its catalogue scripted. */
function page() {
  const doc = new FakeDocument();
  const make = (tag: string, id: string, type?: string): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    if (type !== undefined) node.setAttribute('type', type);
    return node;
  };
  const kind = make('select', 'launch-kind');
  for (const value of ['recipe', 'team']) {
    const option = doc.createElement('option');
    option.setAttribute('value', value);
    kind.append(option);
  }
  const parts = {
    kind,
    name: make('select', 'launch-name'),
    other: make('input', 'launch-other'),
    otherLabel: make('label', 'launch-other-label'),
    channel: make('input', 'launch-channel'),
    button: make('button', 'launch-button'),
    form: make('form', 'launch-form'),
    details: make('input', 'launch-details', 'checkbox'),
    detail: make('p', 'launch-detail'),
    log: make('div', 'launch-log'),
    list: make('div', 'launch-list'),
  };
  parts.form.append(parts.kind, parts.name, parts.otherLabel, parts.other, parts.channel, parts.button);
  doc.body.append(parts.form, parts.details, parts.detail, parts.log, parts.list);
  const client = new FakeDaemonClient();
  client.answers.set('/v1/definitions', { body: CATALOG });
  const view = new LaunchView(doc.asDocument(), client.asClient());
  return { doc, client, view, ...parts };
}

/** A block of the log as a reader sees it: its state, its heading, and its replies, errors and details. */
function blockOf(block: FakeElement): unknown {
  const lines = present(block.children[1], 'its lines');
  return [
    block.getAttribute('data-state'),
    block.children[0]?.textContent,
    lines.children.map((pre) => pre.textContent),
  ];
}

/** Each card of the list: its kind and id, heading, text and whether it has a Choose button. */
function cardsOf(list: FakeElement): unknown[] {
  return list.children.map((card) => [
    card.getAttribute('data-kind'),
    card.getAttribute('data-id'),
    card.children.map((c) => [c.tagName.toLowerCase(), c.className, c.textContent]),
  ]);
}

/**
 * The client's other doubles' calls — report, the stream, download and upload — for a test in which only json is
 * asked: each expected [], so a stray report or request while filling is seen (the unit-test review of
 * licence-agreement step 3, round 2, R2-MCK-002; report is the one lenient double, resolving 'reported').
 */
function otherCalls(client: FakeDaemonClient): unknown[] {
  return [client.report.mock.calls, client.streamCalls, client.download.mock.calls, client.upload.mock.calls];
}

describe('the catalogue (portal-scene-chat R14)', () => {
  it('fills the drop-down with the recipes, a broken one disabled, then other…; the list teams first, each with its details', async () => {
    const p = page();
    await p.view.refresh();
    expect([
      p.name.options.map((o) => [o.value, o.textContent, o.disabled]),
      p.name.value,
      p.detail.textContent,
      p.otherLabel.hidden,
      cardsOf(p.list),
      p.client.json.mock.calls,
      otherCalls(p.client),
    ]).toEqual([
      [
        ['broken', 'broken — cannot launch: no model named nope', true],
        ['hewo', 'hewo — Says hello.', false],
        [OTHER, 'other…', false],
      ],
      'hewo',
      'Model qwen3-8b. Says hello.',
      true,
      [
        [
          'team',
          'crew',
          [
            ['h4', '', 'team crew'],
            ['p', '', 'A crew. Members: lead (hewo), helper (hewo).'],
            ['button', 'choose', 'Choose'],
          ],
        ],
        [
          'team',
          'gone',
          [
            ['h4', '', 'team gone'],
            ['p', 'problem', 'cannot launch: member lead names no recipe'],
          ],
        ],
        [
          'recipe',
          'broken',
          [
            ['h4', '', 'recipe broken'],
            ['p', 'problem', 'cannot launch: no model named nope'],
          ],
        ],
        [
          'recipe',
          'hewo',
          [
            ['h4', '', 'recipe hewo'],
            ['p', '', 'Model qwen3-8b. Says hello.'],
            ['button', 'choose', 'Choose'],
          ],
        ],
      ],
      [['GET', '/v1/definitions']],
      [[], [], [], []],
    ]);
  });

  it('a recipe that names a model ladder is detailed Model ladder <id>. (docs/plans/archive/model-ladder.md R12)', async () => {
    const p = page();
    p.client.answers.set('/v1/definitions', {
      body: { recipes: [{ id: 'coder', description: 'Codes.', model: null, modelLadder: 'coding' }], teams: [] },
    });
    await p.view.refresh();
    expect([p.name.value, p.detail.textContent]).toEqual(['coder', 'Model ladder coding. Codes.']);
  });

  it('a recipe that names no model is detailed No model. (stage-e2e G3)', async () => {
    const p = page();
    p.client.answers.set('/v1/definitions', {
      body: { recipes: [{ id: 'stage', description: 'Stubs.', model: null, modelLadder: null }], teams: [] },
    });
    await p.view.refresh();
    expect([p.name.value, p.detail.textContent]).toEqual(['stage', 'No model. Stubs.']);
  });

  it('a catalogue that cannot be read is shown in the list and reported', async () => {
    const p = page();
    p.client.answers.set('/v1/definitions', { error: new Error('boom') });
    await p.view.refresh();
    expect([
      p.list.children.map((c) => c.children.map((pre) => pre.textContent)),
      p.client.report.mock.calls,
      p.client.json.mock.calls,
    ]).toEqual([
      [['', '✗ exception: Error: boom\n', '✗ exception: Error: boom\n']],
      [['exception', 'Error']],
      [['GET', '/v1/definitions']],
    ]);
  });

  it('the kind refills the names, a team’s details shown; other… shows its text box and no details', async () => {
    const p = page();
    await p.view.refresh();
    p.kind.value = 'team';
    p.kind.dispatch(new FakeEvent('change'));
    const team = [p.name.options.map((o) => o.value), p.detail.textContent, p.otherLabel.hidden];
    p.name.value = OTHER;
    p.name.dispatch(new FakeEvent('change'));
    expect([team, [p.detail.textContent, p.otherLabel.hidden], p.client.json.mock.calls, otherCalls(p.client)]).toEqual(
      [
        [['crew', 'gone', OTHER], 'A crew. Members: lead (hewo), helper (hewo).', true],
        ['', false],
        [['GET', '/v1/definitions']],
        [[], [], [], []],
      ],
    );
  });

  it('Choose selects its entry, brings the form into view and focuses Name without scrolling it, launching nothing', async () => {
    const p = page();
    await p.view.refresh();
    const crew = present(p.list.children[0], 'the crew card');
    present(
      crew.children.find((c) => c.className === 'choose'),
      'its Choose',
    ).click();
    expect([
      p.kind.value,
      p.name.value,
      p.detail.textContent,
      p.form.scrolledIntoView,
      p.doc.activeElement === p.name,
      p.name.focusedWith,
      p.client.streamCalls.length,
      p.client.json.mock.calls,
      p.client.report.mock.calls,
    ]).toEqual([
      'team',
      'crew',
      'A crew. Members: lead (hewo), helper (hewo).',
      [{ block: 'nearest' }],
      true,
      { preventScroll: true },
      0,
      [['GET', '/v1/definitions']],
      [],
    ]);
  });

  it('the details checkbox shows or hides the log’s details', () => {
    const p = page();
    const shown: boolean[] = [];
    for (const checked of [true, false]) {
      p.details.checked = checked;
      p.details.dispatch(new FakeEvent('change'));
      shown.push(p.log.classList.contains('verbose'));
    }
    expect(shown).toEqual([true, false]);
  });

  it('a double click’s second click on Launch launches nothing; a single click and a keyboard’s submit go on', () => {
    const p = page();
    const prevented = [DOUBLE_CLICK_SECOND, SINGLE_CLICK, KEYBOARD].map(
      (detail) => p.button.dispatch(new FakeEvent('click', { detail })).defaultPrevented,
    );
    expect(prevented).toEqual([true, false, false]);
  });
});

describe('a launch from the form (portal R8)', () => {
  it('posts the kind, the chosen or typed name and the channel (main when blank); its block shows what it printed', async () => {
    const p = page();
    await p.view.refresh();
    p.client.streams.push(
      streamOf(
        [
          { type: 'phase', phase: 'image', detail: 'built' },
          { type: 'launched', agent: { handle: 'hewo-1', channel: 'main', recipe: 'hewo', image: 'i' } },
        ],
        'ended',
      ),
      streamOf(
        [{ type: 'launched', agent: { handle: 'mine-1', channel: 'lab', recipe: 'mine', image: 'i' } }],
        'ended',
      ),
      streamOf(
        [
          { type: 'member', name: 'lead', recipe: 'hewo' },
          { type: 'launched', agent: { handle: 'lead-1', channel: 'main', recipe: 'hewo', image: 'i' } },
          { type: 'team_launched', team: 'crew', agents: [] },
        ],
        'ended',
      ),
    );
    /** Submits the form and waits for its block (the newest, first) to end. */
    const submit = async (): Promise<void> => {
      p.form.dispatch(new FakeEvent('submit'));
      await until(() => {
        expect(p.log.children[0]?.getAttribute('data-state')).not.toBe('sending');
      });
    };
    p.channel.value = '  ';
    await submit();
    p.name.value = OTHER;
    p.other.value = ' mine ';
    p.channel.value = 'lab';
    await submit();
    // A team from the form (portal R8: --launch team= through the same route): the kind posts its own field.
    p.kind.value = 'team';
    p.kind.dispatch(new FakeEvent('change'));
    p.name.value = 'crew';
    p.channel.value = 'main';
    await submit();
    expect([
      p.client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      p.log.children.map(blockOf),
      p.client.report.mock.calls,
      p.client.json.mock.calls,
    ]).toEqual([
      [
        ['/v1/agents', { method: 'POST', body: { recipe: 'hewo', channel: 'main', followResent: true } }, [400]],
        ['/v1/agents', { method: 'POST', body: { recipe: 'mine', channel: 'lab', followResent: true } }, [400]],
        ['/v1/agents', { method: 'POST', body: { team: 'crew', channel: 'main', followResent: true } }, [400]],
      ],
      [
        ['done', '--launch team=crew channel=main', ['lead-1\n', '', '› member lead (recipe hewo)\n']],
        ['done', '--launch recipe=mine channel=lab', ['mine-1\n', '', '']],
        ['done', '--launch recipe=hewo channel=main', ['hewo-1\n', '', '› image: built\n']],
      ],
      [],
      [['GET', '/v1/definitions']],
    ]);
  });
});

describe('how a launch ends (launchAgents)', () => {
  /**
   * A launch of hewo on main with the client's next stream; its state, its lines, what was reported, and every other
   * double's calls: the stream's path, request and answered statuses, then json, download and upload (the unit-test
   * review of licence-agreement step 3, round 2, R2-MCK-003).
   */
  async function launchWith(client: FakeDaemonClient, name = 'hewo') {
    const doc = new FakeDocument();
    const lines = new Lines(doc.asDocument(), 'lines');
    const state = await launchAgents(client.asClient(), doc.asDocument(), 'recipe', name, 'main', lines.out());
    const root = lines.root as unknown as FakeElement;
    return [
      state,
      root.children.map((pre) => pre.textContent),
      client.report.mock.calls,
      [
        client.streamCalls.map((c) => [c.path, c.init, c.answers]),
        client.json.mock.calls,
        client.download.mock.calls,
        client.upload.mock.calls,
      ],
    ];
  }
  /** The one launch request, as launchWith shows it: POST /v1/agents for hewo on main, a 400 answered as data. */
  const LAUNCHED = [
    [['/v1/agents', { method: 'POST', body: { recipe: 'hewo', channel: 'main', followResent: true } }, [400]]],
    [],
    [],
    [],
  ];

  it('no name is the CLI’s usage line, nothing posted', async () => {
    const client = new FakeDaemonClient();
    expect(await launchWith(client, '')).toEqual([
      'failed',
      [
        '',
        '✗ --launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>\n',
        '✗ --launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>\n',
      ],
      [],
      [[], [], [], []],
    ]);
  });

  it('a 400 is the daemon’s refusal, printed and reported as a bad status', async () => {
    const client = new FakeDaemonClient();
    client.streams.push(() => Promise.resolve({ status: REFUSED, text: '{"error":"no recipe named hewo"}' }));
    expect(await launchWith(client)).toEqual([
      'failed',
      [
        '',
        '✗ the daemon refused the launch: HTTP 400: {"error":"no recipe named hewo"}\n',
        '✗ the daemon refused the launch: HTTP 400: {"error":"no recipe named hewo"}\n',
      ],
      [['bad_status', '/v1/agents 400']],
      LAUNCHED,
    ]);
  });

  it('a stream closed before anything launched fails, said and reported as a cut', async () => {
    const client = new FakeDaemonClient();
    client.streams.push(streamOf([], 'ended'));
    expect(await launchWith(client)).toEqual([
      'failed',
      [
        '',
        '✗ the daemon closed the launch before it finished; see its log\n',
        '✗ the daemon closed the launch before it finished; see its log\n',
      ],
      [['stream_cut', '/v1/agents']],
      LAUNCHED,
    ]);
  });

  it('an error event fails it, printed, and reported by its reason', async () => {
    const client = new FakeDaemonClient();
    client.streams.push(streamOf([{ type: 'error', reason: 'launch_failed', detail: 'no image' }], 'ended'));
    expect(await launchWith(client)).toEqual([
      'failed',
      ['', '✗ launch_failed: no image\n', '✗ launch_failed: no image\n'],
      [['stream_error', '/v1/agents launch_failed']],
      LAUNCHED,
    ]);
  });

  it('a request that fails is shown and reported as the page’s exception', async () => {
    const client = new FakeDaemonClient();
    client.streams.push(streamThrows(new TypeError('Failed to fetch')));
    expect(await launchWith(client)).toEqual([
      'failed',
      ['', '✗ exception: TypeError: Failed to fetch\n', '✗ exception: TypeError: Failed to fetch\n'],
      [['exception', 'TypeError']],
      LAUNCHED,
    ]);
  });
});
