// The licence agreement in the page (src/portal/licences.ts; docs/plans/archive/licence-agreement.md R5, A5), against a fake DOM
// (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): the dialog — each licence by
// id with its models and their sources, a link only for an `https:` source, each notice's text in full, all set as
// text, R2's closing sentence, Agree and launch and Cancel — and the launch view's launch through it: Agree and launch
// posts R4 with `how: "portal"` and the refusal's agreement, then launches once more; a second refusal is the launch's
// failure; Cancel posts nothing and launches nothing; the refusal is never reported to /v1/portal/errors.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PortalFailure } from '../../src/portal/client.js';
import { LaunchView, launchAgents } from '../../src/portal/launch-view.js';
import { askAgreement, isHttpsUrl } from '../../src/portal/licences.js';
import { STOPPING_LINE } from '../../src/portal/messages.js';
import { Lines } from '../../src/portal/view.js';
import { present } from '../../src/shared/assert-present.js';
import { AGREEMENT_CLOSING, LICENCES_NOT_AGREED_LINE } from '../../src/shared/lines.js';
import type { AgreementOffer, LicencesNotAgreedEvent } from '../../src/shared/protocol.js';
import { FakeDaemonClient, streamOf } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeDocument, FakeElement, FakeEvent } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

/** A git revision's hex digits, and a sha256's. */
const REVISION_DIGITS = 40;
const SHA256_DIGITS = 64;
/** A revision of one repeated hex digit, and a sha256. */
const rev = (digit: string): string => digit.repeat(REVISION_DIGITS);
const hash = (digit: string): string => digit.repeat(SHA256_DIGITS);

const QWEN_SOURCE = `https://huggingface.co/Qwen/Qwen3-8B-GGUF/blob/${rev('a')}/LICENSE`;
const HIDREAM_SOURCE = `https://huggingface.co/HiDream-ai/HiDream-O1-Image/blob/${rev('b')}/README.md`;
/** A notice whose text looks like markup, over two lines: shown as it is written, never as markup. */
const NOTICE = 'This pack does not screen what it makes.\n<b>You</b> are responsible for what you make with it.';

/** Every outstanding item a first launch lists: two licences — one model's source not a link — and a notice. */
const OFFER: AgreementOffer = {
  licences: [
    {
      id: 'apache-2.0',
      models: [
        { id: 'qwen3-8b-q4_k_m', source: QWEN_SOURCE, fingerprint: hash('1') },
        { id: 'odd-model', source: 'javascript:alert(1)', fingerprint: hash('2') },
      ],
    },
    { id: 'mit', models: [{ id: 'hidream-o1-image', source: HIDREAM_SOURCE, fingerprint: rev('b') }] },
  ],
  notices: [{ pack: 'image_generation', text: NOTICE, fingerprint: hash('3') }],
  digest: hash('4'),
};

/** The one item a launch would use after a home that had agreed saw it changed (a fingerprint, or a model added). */
const ONE_CHANGED: AgreementOffer = {
  licences: [{ id: 'apache-2.0', models: [{ id: 'qwen3-8b-q4_k_m', source: QWEN_SOURCE, fingerprint: hash('5') }] }],
  notices: [],
  digest: hash('6'),
};

/** The launch stream's refusal (R3), carrying `agreement`. */
const refusal = (agreement: AgreementOffer = OFFER): LicencesNotAgreedEvent => ({
  type: 'error',
  reason: 'licences_not_agreed',
  detail: 'licences not agreed: apache-2.0 (qwen3-8b-q4_k_m): launch from the portal or a terminal to agree',
  agreement,
});

/** A recipe's launch that comes online: its handle on stdout, exit 0 at the stream's end. */
const launched = () =>
  streamOf([{ type: 'launched', agent: { handle: 'hewo-1', channel: 'main', recipe: 'hewo', image: 'i' } }], 'ended');

/** The repeat's refusal, a detail of its own: the line shown for a second refusal is that one's (R5). */
const refusedAgain = (): LicencesNotAgreedEvent => ({
  ...refusal(ONE_CHANGED),
  detail: 'licences not agreed: apache-2.0 (qwen3-8b-q4_k_m): changed since it was shown',
});

/** The launch's request, as the page posts it each time: its route, its init and the statuses it takes as answers. */
const LAUNCH = ['/v1/agents', { method: 'POST', body: { recipe: 'hewo', channel: 'main', followResent: true } }, [400]];

/** The agreement's post (R4) for `agreement`, as the page sends it. */
const agreed = (agreement: AgreementOffer) => ['POST', '/v1/licences', { how: 'portal', agreement }, [200, 409]];

/**
 * What a reader sees of the page's one dialog: open or not, how many times it was shown modal, what labels it, then
 * each part of it — every element by its tag, a licence's and a notice's heading and text, each item's data-model, and
 * each source by its tag, class and target (the unit-test review of licence-agreement step 3, round 2, R2-ASR-001).
 */
function dialogOf(
  doc: FakeDocument,
):
  | { readonly open: boolean; readonly modal: number; readonly labelled: unknown; readonly parts: readonly unknown[] }
  | undefined {
  const dialog = doc.body.children.find((c) => c.tagName === 'DIALOG');
  if (dialog === undefined) return undefined;
  const source = (s: FakeElement | undefined): unknown => {
    const node = present(s, 'a source');
    return node.tagName === 'A'
      ? [
          'a',
          node.className,
          node.getAttribute('href'),
          node.getAttribute('target'),
          node.getAttribute('rel'),
          node.textContent,
        ]
      : [node.tagName.toLowerCase(), node.className, node.textContent];
  };
  /** An element as its tag, its class and its text. */
  const shown = (e: FakeElement | undefined): unknown => {
    const node = present(e, 'an element');
    return [node.tagName.toLowerCase(), node.className, node.textContent];
  };
  const part = (c: FakeElement): unknown => {
    if (c.className === 'licence') {
      const list = present(c.children[1], 'its list');
      return [
        'licence',
        c.tagName.toLowerCase(),
        c.getAttribute('data-licence'),
        shown(c.children[0]),
        list.tagName.toLowerCase(),
        list.children.map((li) => [
          li.tagName.toLowerCase(),
          li.getAttribute('data-model'),
          shown(li.children[0]),
          source(li.children[1]),
        ]),
      ];
    }
    if (c.className === 'pack-notice')
      return [
        'notice',
        c.tagName.toLowerCase(),
        c.getAttribute('data-pack'),
        shown(c.children[0]),
        shown(c.children[1]),
      ];
    if (c.className === 'actions') return ['actions', c.children.map((b) => [b.textContent, b.className])];
    return [c.tagName.toLowerCase(), c.className, c.textContent];
  };
  return {
    open: dialog.getAttribute('open') !== null,
    modal: dialog.modalShows,
    labelled: [dialog.getAttribute('aria-labelledby'), dialog.children[0]?.getAttribute('id')],
    parts: dialog.children.map(part),
  };
}

/** The dialog's button that answers `answer` ('agree' or 'cancel'). */
function button(doc: FakeDocument, answer: 'agree' | 'cancel'): FakeElement {
  const dialog = present(
    doc.body.children.find((c) => c.tagName === 'DIALOG'),
    'the dialog',
  );
  return present(
    dialog.descendants().find((d) => d.getAttribute('data-answer') === answer),
    `the ${answer} button`,
  );
}

/** The dialog for OFFER, as a reader sees it. */
const OFFER_SHOWN = {
  open: true,
  modal: 1,
  labelled: ['licence-dialog-title', 'licence-dialog-title'],
  parts: [
    ['h2', '', 'Agree to these licences to launch'],
    [
      'licence',
      'section',
      'apache-2.0',
      ['h3', '', 'apache-2.0'],
      'ul',
      [
        [
          'li',
          'qwen3-8b-q4_k_m',
          ['span', 'model', 'qwen3-8b-q4_k_m'],
          ['a', 'source', QWEN_SOURCE, '_blank', 'noopener noreferrer', QWEN_SOURCE],
        ],
        ['li', 'odd-model', ['span', 'model', 'odd-model'], ['span', 'source', 'javascript:alert(1)']],
      ],
    ],
    [
      'licence',
      'section',
      'mit',
      ['h3', '', 'mit'],
      'ul',
      [
        [
          'li',
          'hidream-o1-image',
          ['span', 'model', 'hidream-o1-image'],
          ['a', 'source', HIDREAM_SOURCE, '_blank', 'noopener noreferrer', HIDREAM_SOURCE],
        ],
      ],
    ],
    [
      'notice',
      'section',
      'image_generation',
      ['h3', '', "The image_generation pack's notice"],
      ['p', 'notice-text', NOTICE],
    ],
    ['p', 'closing', AGREEMENT_CLOSING],
    [
      'actions',
      [
        ['Agree and launch', 'primary'],
        ['Cancel', ''],
      ],
    ],
  ],
};

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isHttpsUrl (R5): only an https: URL is a link', () => {
  it.each([
    [QWEN_SOURCE, true],
    ['https://example.org', true],
    ['http://example.org/LICENSE', false],
    ['javascript:alert(1)', false],
    ['data:text/html,<b>x</b>', false],
    ['//example.org/LICENSE', false],
    ['not a url', false],
    ['', false],
  ])('%j is %s', (text, expected) => {
    expect(isHttpsUrl(text)).toBe(expected);
  });
});

describe('the agreement dialog (R5)', () => {
  it('lists each licence with its models and sources, each notice in full as text, then R2’s sentence; modal', () => {
    const doc = new FakeDocument();
    void askAgreement(doc.asDocument(), OFFER);
    expect(dialogOf(doc)).toEqual(OFFER_SHOWN);
    // A notice that looks like markup is one text node: nothing of it became an element.
    const notice = present(
      doc.body.descendants().find((d) => d.className === 'notice-text'),
      'the notice',
    );
    expect([notice.children, notice.childNodes.length]).toEqual([[], 1]);
  });

  it('answers true for Agree and launch, false for Cancel and for a close by Escape; each removes the dialog', async () => {
    const answers: boolean[] = [];
    for (const how of ['agree', 'cancel', 'escape'] as const) {
      const doc = new FakeDocument();
      const answer = askAgreement(doc.asDocument(), ONE_CHANGED);
      if (how === 'escape') present(doc.body.children[0], 'the dialog').close();
      else button(doc, how).click();
      answers.push(await answer);
      expect(doc.body.children).toEqual([]);
    }
    expect(answers).toEqual([true, false, false]);
  });
});

describe('a launch refused for licences not agreed (R5)', () => {
  /** A launch of recipe hewo on main through launchAgents, its lines, the page and the client. */
  function launchPage() {
    const doc = new FakeDocument();
    const client = new FakeDaemonClient();
    client.answers.set('/v1/licences', { body: { agreements: [] } });
    const lines = new Lines(doc.asDocument(), 'lines');
    const launch = () => launchAgents(client.asClient(), doc.asDocument(), 'recipe', 'hewo', 'main', lines.out());
    // Every pre the launch writes: stdout's replies, stderr's errors, and the details view that stderr and the
    // launch's progress also write (the unit-test review of licence-agreement step 3, round 2, R2-ASR-002).
    const shown = () => [lines.replies.textContent, lines.errors.textContent, lines.details.textContent];
    return { doc, client, lines, launch, shown };
  }

  /** Waits for the agreement's dialog to open: the launch is refused and asks (no count of turns says when). */
  async function asked(doc: FakeDocument): Promise<void> {
    await until(() => {
      expect(dialogOf(doc)).toBeDefined();
    });
  }

  it('Agree and launch posts R4 with how "portal" and the refusal’s agreement, then launches once more: done', async () => {
    const { doc, client, launch, shown } = launchPage();
    client.streams.push(streamOf([refusal()]), launched());
    const running = launch();
    await asked(doc);
    const shownFirst = dialogOf(doc);
    const postedBefore = [...client.json.mock.calls];
    button(doc, 'agree').click();
    expect(await running).toBe('done');
    expect([
      shownFirst,
      postedBefore,
      client.json.mock.calls,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      shown(),
      client.report.mock.calls,
      dialogOf(doc),
    ]).toEqual([OFFER_SHOWN, [], [agreed(OFFER)], [LAUNCH, LAUNCH], ['hewo-1\n', '', ''], [], undefined]);
  });

  it('a second refusal is the launch’s failure, its own line shown and nothing reported; nothing asked again', async () => {
    const { doc, client, launch, shown } = launchPage();
    client.streams.push(streamOf([refusal()]), streamOf([refusedAgain()]));
    const running = launch();
    await asked(doc);
    button(doc, 'agree').click();
    expect(await running).toBe('failed');
    expect([
      client.json.mock.calls,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      shown(),
      client.report.mock.calls,
      dialogOf(doc),
    ]).toEqual([
      [agreed(OFFER)],
      [LAUNCH, LAUNCH],
      // The refusal's own line on stderr, so in the details view too; no progress line beside it.
      ['', `✗ licences_not_agreed: ${refusedAgain().detail}\n`, `✗ licences_not_agreed: ${refusedAgain().detail}\n`],
      [],
      undefined,
    ]);
  });

  it('Cancel posts nothing and launches nothing: declined, said as not started, nothing reported', async () => {
    const { doc, client, launch, shown } = launchPage();
    client.streams.push(streamOf([refusal()]));
    const running = launch();
    await asked(doc);
    button(doc, 'cancel').click();
    expect(await running).toBe('declined');
    expect([
      client.json.mock.calls,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      shown(),
      client.report.mock.calls,
      dialogOf(doc),
    ]).toEqual([[], [LAUNCH], ['', LICENCES_NOT_AGREED_LINE, LICENCES_NOT_AGREED_LINE], [], undefined]);
  });

  it('renders a one-item offer exactly: the dialog lists that item alone, and the yes posts that offer', async () => {
    const { doc, client, launch, shown } = launchPage();
    client.streams.push(streamOf([refusal(ONE_CHANGED)]), launched());
    const running = launch();
    await asked(doc);
    const shownFirst = dialogOf(doc);
    button(doc, 'agree').click();
    expect(await running).toBe('done');
    // The whole record, as the first Agree test's: the launch made twice, the same, its lines shown, nothing reported
    // (R5: the refusal MUST NOT be), and the dialog gone (the unit-test review of licence-agreement step 3, round 3,
    // R3-MCK-003).
    expect([
      shownFirst,
      client.json.mock.calls,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      shown(),
      client.report.mock.calls,
      dialogOf(doc),
    ]).toEqual([
      {
        open: true,
        modal: 1,
        labelled: ['licence-dialog-title', 'licence-dialog-title'],
        parts: [
          ['h2', '', 'Agree to these licences to launch'],
          [
            'licence',
            'section',
            'apache-2.0',
            ['h3', '', 'apache-2.0'],
            'ul',
            [
              [
                'li',
                'qwen3-8b-q4_k_m',
                ['span', 'model', 'qwen3-8b-q4_k_m'],
                ['a', 'source', QWEN_SOURCE, '_blank', 'noopener noreferrer', QWEN_SOURCE],
              ],
            ],
          ],
          ['p', 'closing', AGREEMENT_CLOSING],
          [
            'actions',
            [
              ['Agree and launch', 'primary'],
              ['Cancel', ''],
            ],
          ],
        ],
      },
      [agreed(ONE_CHANGED)],
      [LAUNCH, LAUNCH],
      ['hewo-1\n', '', ''],
      [],
      undefined,
    ]);
  });

  it('a post of the agreement that fails is shown and reported, and nothing launched again; a stopping daemon is not reported', async () => {
    const outcomes: unknown[] = [];
    for (const failure of [
      new PortalFailure('report', '✗ bad_status: /v1/licences answered HTTP 500\n', 'bad_status', '/v1/licences 500'),
      new PortalFailure('stopping', STOPPING_LINE),
    ]) {
      const { doc, client, launch, shown } = launchPage();
      client.answers.set('/v1/licences', { error: failure });
      client.streams.push(streamOf([refusal()]));
      const running = launch();
      await asked(doc);
      button(doc, 'agree').click();
      outcomes.push([
        await running,
        client.json.mock.calls,
        client.streamCalls.map((c) => [c.path, c.init, c.answers]),
        shown(),
        client.report.mock.calls,
      ]);
    }
    expect(outcomes).toEqual([
      [
        'failed',
        [agreed(OFFER)],
        [LAUNCH],
        ['', '✗ bad_status: /v1/licences answered HTTP 500\n', '✗ bad_status: /v1/licences answered HTTP 500\n'],
        [['bad_status', '/v1/licences 500']],
      ],
      ['stopping', [agreed(OFFER)], [LAUNCH], ['', STOPPING_LINE, STOPPING_LINE], []],
    ]);
  });

  it('from the launch view: the launch’s block ends failed on Cancel, saying nothing was launched, done after Agree and launch', async () => {
    const doc = new FakeDocument();
    const make = (tag: string, id: string): FakeElement => {
      const node = doc.createElement(tag);
      node.setAttribute('id', id);
      return node;
    };
    const name = make('select', 'launch-name');
    const option = doc.createElement('option');
    option.setAttribute('value', 'hewo');
    name.append(option);
    const channel = make('input', 'launch-channel');
    channel.value = 'main';
    const form = make('form', 'launch-form');
    form.append(
      make('select', 'launch-kind'),
      name,
      make('input', 'launch-other'),
      channel,
      make('button', 'launch-button'),
    );
    const log = make('div', 'launch-log');
    doc.body.append(
      form,
      make('label', 'launch-other-label'),
      make('input', 'launch-details'),
      make('p', 'launch-detail'),
      log,
      make('div', 'launch-list'),
    );
    const client = new FakeDaemonClient();
    client.answers.set('/v1/licences', { body: { agreements: [] } });
    // The view wires the form's submit as it is made.
    expect(new LaunchView(doc.asDocument(), client.asClient())).toBeInstanceOf(LaunchView);
    client.streams.push(streamOf([refusal()]), streamOf([refusal()]), launched());
    /** Each block, newest first: its state, its heading and its lines. */
    const blocks = () =>
      log.children.map((block) => [
        block.getAttribute('data-state'),
        block.children[0]?.textContent,
        present(block.children[1], 'its lines').children.map((pre) => pre.textContent),
      ]);
    const seen: unknown[] = [];
    for (const answer of ['cancel', 'agree'] as const) {
      form.dispatch(new FakeEvent('submit'));
      await asked(doc);
      button(doc, answer).click();
      await until(() => {
        expect(log.children[0]?.getAttribute('data-state')).not.toBe('sending');
      });
      seen.push(blocks());
    }
    const heading = '--launch recipe=hewo channel=main';
    const cancelled = ['failed', heading, ['', LICENCES_NOT_AGREED_LINE, LICENCES_NOT_AGREED_LINE]];
    expect([
      seen,
      client.json.mock.calls,
      client.streamCalls.map((c) => [c.path, c.init, c.answers]),
      client.report.mock.calls,
    ]).toEqual([
      [[cancelled], [['done', heading, ['hewo-1\n', '', '']], cancelled]],
      [agreed(OFFER)],
      [LAUNCH, LAUNCH, LAUNCH],
      [],
    ]);
  });
});
