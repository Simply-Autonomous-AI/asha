// The send view (src/portal/send-view.ts; docs/plans/archive/portal.md R4, R8, R8a; portal-scene-chat R9, R10, R14; patterns-
// phase-3 R15, R21, R27), against a fake DOM and window (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/
// fake-daemon-client.ts): the form's user and command-line view restored, the recipe drop-down filled or its failure a
// failed block, each message's body as the CLI sends it and its block — who it went to, its exchange (your message, the
// replies, each ✗ and ⚠ line a note), its lines and its state — the refusals in the CLI's order and words with nothing
// sent, an ask's Answer button, a returned file's Download button, the files' checks, file space, bounds and upload, and
// the page following the newest exchange unless the user scrolled up or the session is hidden.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentColours } from '../../src/portal/agent-colour.js';
import { OTHER } from '../../src/portal/catalog.js';
import { PortalFailure } from '../../src/portal/client.js';
import { SendView } from '../../src/portal/send-view.js';
import { present } from '../../src/shared/assert-present.js';
import { CONVERSATION_CLOSED, SPACE_CLOSED } from '../../src/shared/lines.js';
import type { ConversationEvent, ConversationMessage, UploadResponse } from '../../src/shared/protocol.js';
import { FakeDaemonClient, streamOf, type StreamScript } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeElement, FakeEvent, FakeWindow } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

const AT = '2026-10-26T12:34:56.789Z';

/** A message of the conversation: a reply from bot-1 to ann on main, unless `fields` say otherwise. */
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

/** Ann's message posted, bot-1 working on it. */
const posted = (fields: Partial<ConversationMessage> = {}): ConversationEvent => ({
  type: 'posted',
  message: message({ from: 'ann', to: null, kind: 'input', text: 'Hello', ...fields }),
  working: ['bot-1'],
});

/** A reply, and nobody working after it: the conversation settles. */
const replied = (fields: Partial<ConversationMessage> = {}): ConversationEvent => ({
  type: 'message',
  message: message(fields),
  working: [],
});

/** A turn of the event loop: every promise the view chained on the fakes' answers has settled. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** An element as one line: its tag and classes, then each descendant's, a leaf's with its text. */
function shown(entry: FakeElement): string {
  const tag = (d: FakeElement): string =>
    [d.tagName.toLowerCase(), ...d.className.split(' ').filter((c) => c !== '')].join('.');
  return [entry, ...entry.descendants()]
    .map((d) => (d.children.length > 0 ? tag(d) : `${tag(d)}"${d.textContent}"`))
    .join(' ');
}

/** The send view's page: the form's fields as portal/index.html has them, its window, client and view. */
function sendPage(props: { readonly user?: string; readonly stored?: string } = {}) {
  const win = new FakeWindow();
  const doc = win.document;
  if (props.stored !== undefined) win.sessionStorage.items.set('asha.portal.send-cli', props.stored);
  const make = (tag: string, id: string, attributes: Readonly<Record<string, string>> = {}): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  };
  const recipe = make('select', 'send-recipe');
  const none = doc.createElement('option');
  none.setAttribute('value', '');
  recipe.append(none);
  const otherLabel = make('label', 'send-recipe-other-label', { hidden: '' });
  otherLabel.append(make('input', 'send-recipe-other'));
  const channel = make('input', 'send-channel');
  channel.value = 'main';
  const details = make('input', 'send-details', { type: 'checkbox', disabled: '' });
  const form = make('form', 'send-form');
  form.append(
    channel,
    recipe,
    ...['send-to', 'send-topic', 'send-conversation', 'send-user', 'send-posts', 'send-tokens'].map((id) =>
      make('input', id),
    ),
    otherLabel,
    make('textarea', 'send-text'),
    make('input', 'send-files', { type: 'file' }),
    make('input', 'send-cli', { type: 'checkbox' }),
    details,
  );
  const log = make('div', 'send-log', { class: 'session' });
  doc.body.append(form, log);
  const client = new FakeDaemonClient();
  const colours = new AgentColours();
  const view = new SendView(win.asWindow(), client.asClient(), props.user, colours);
  const field = (id: string): FakeElement => present(doc.getElementById(id), id);
  /** Fills the fields given (by id without `send-`), picks `files`, and submits the form. */
  const send = async (
    fields: Readonly<Record<string, string>>,
    files: readonly File[] = [],
  ): Promise<{ readonly event: FakeEvent }> => {
    for (const [id, value] of Object.entries(fields)) field(`send-${id}`).value = value;
    field('send-files').files = files;
    const event = form.dispatch(new FakeEvent('submit'));
    await flush();
    return { event };
  };
  /** Each block in the session, as a reader sees it. */
  const blocks = () =>
    log.children.map((article) => {
      const [header, text, exchange, lines, returned] = article.children;
      return {
        state: [article.getAttribute('data-state'), header?.children[0]?.textContent],
        who: header?.children[1]?.textContent,
        text: text?.textContent,
        exchange: present(exchange, 'exchange').children.map(shown),
        lines: present(lines, 'lines').children.map((c) => c.textContent),
        returned: present(returned, 'returned').children.map(shown),
      };
    });
  return { win, doc, client, view, form, log, field, send, blocks, details, otherLabel, recipe, colours };
}

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the send view’s form (portal R4; portal-scene-chat R9)', () => {
  it("fills the page's user, restores the command-line view from the tab, and Show details follows it", () => {
    const { field, log, details } = sendPage({ user: 'ann', stored: '1' });
    const before = [field('send-user').value, log.className, details.disabled];
    details.checked = true;
    details.dispatch(new FakeEvent('change'));
    const verbose = log.className;
    const cli = field('send-cli');
    cli.checked = false;
    cli.dispatch(new FakeEvent('change'));
    expect([before, verbose, log.className, details.disabled]).toEqual([
      ['ann', 'session cli', false],
      'session cli verbose',
      'session verbose',
      true,
    ]);
  });

  it('leaves the user empty without one, and starts in the chat with Show details disabled', () => {
    const { field, log, details } = sendPage();
    expect([field('send-user').value, log.className, details.disabled]).toEqual(['', 'session', true]);
  });
});

describe('the recipe drop-down (portal-scene-chat R14)', () => {
  it('is filled from GET /v1/definitions after none, a problem disabled, other… last; other… shows its name box, kept', async () => {
    const { client, view, recipe, otherLabel } = sendPage({ user: 'ann' });
    client.answers.set('/v1/definitions', {
      body: {
        recipes: [
          { id: 'hewo', description: 'says hello', model: 'm' },
          { id: 'broken', problem: 'recipe.json: no model' },
        ],
        teams: [],
      },
    });
    await view.refresh();
    const options = recipe.options.map((o) => [o.value, o.textContent, o.disabled]);
    const hiddenFirst = otherLabel.hidden;
    recipe.value = OTHER;
    recipe.dispatch(new FakeEvent('change'));
    const shownOnChange = otherLabel.hidden;
    await view.refresh();
    expect([options, hiddenFirst, shownOnChange, recipe.value, otherLabel.hidden, client.json.mock.calls]).toEqual([
      [
        ['', 'none — the agents already on the channel', false],
        ['hewo', 'hewo — says hello', false],
        ['broken', 'broken — cannot launch: recipe.json: no model', true],
        [OTHER, 'other…', false],
      ],
      true,
      false,
      OTHER,
      false,
      [
        ['GET', '/v1/definitions'],
        ['GET', '/v1/definitions'],
      ],
    ]);
  });

  it('that cannot be read is a failed block: its line a failure note and on stderr, reported once', async () => {
    const { client, view, log } = sendPage({ user: 'ann' });
    client.answers.set('/v1/definitions', {
      error: new PortalFailure(
        'report',
        '✗ bad_status: /v1/definitions answered HTTP 500\n',
        'bad_status',
        '/v1/definitions 500',
      ),
    });
    await view.refresh();
    const block = present(log.children[0], 'block');
    expect([
      log.children.length,
      block.getAttribute('data-state'),
      block.children.map(shown),
      client.report.mock.calls,
    ]).toEqual([
      1,
      'failed',
      [
        'div.exchange div.note.failure p"✗ bad_status: /v1/definitions answered HTTP 500"',
        'div.lines pre.replies"" pre.errors"✗ bad_status: /v1/definitions answered HTTP 500\n" pre.details"✗ bad_status: /v1/definitions answered HTTP 500\n"',
      ],
      [['bad_status', '/v1/definitions 500']],
    ]);
  });
});

describe('a message (portal R4, R10; patterns-phase-3 R15, R21, R27)', () => {
  it("sends the CLI's body, shows your message and the reply in its exchange and the CLI's lines, ends done, clears the box", async () => {
    const { client, view, recipe, field, send, blocks } = sendPage({ user: 'ann' });
    client.answers.set('/v1/definitions', {
      body: { recipes: [{ id: 'hewo', description: 'd', model: 'm' }], teams: [] },
    });
    await view.refresh();
    recipe.value = 'hewo';
    client.streams.push(streamOf([posted(), replied()]));
    const { event } = await send({ channel: '  ', text: 'Hello', posts: '5', conversation: '' });
    expect([event.defaultPrevented, client.streamCalls, blocks()]).toEqual([
      true,
      [
        {
          path: '/v1/conversations',
          init: {
            method: 'POST',
            body: { user: 'ann', channel: 'main', recipe: 'hewo', message: 'Hello', budget: { posts: 5 } },
          },
          signal: undefined,
          answers: [400, 409],
        },
      ],
      [
        {
          state: ['done', 'done'],
          who: 'ann → main (recipe hewo)',
          text: 'Hello',
          exchange: [
            'article.chat-msg.from-user header span.who"ann → main" p.text"Hello"',
            'article.chat-msg.from-agent.kind-output header span.who"bot-1 → ann" time"12:34:56Z" p.text"hi"',
          ],
          lines: ['hi\n', '', '› ann → main: Hello\n› output bot-1 → ann:\n'],
          returned: [],
        },
      ],
    ]);
    expect([
      field('send-text').value,
      field('send-files').files,
      field('send-user').value,
      client.report.mock.calls,
    ]).toEqual(['', [], 'ann', []]);
  });

  it("colours an agent's reply by its member, first seen first, and not the harness's own reply or your message (portal-agent-activity R2)", async () => {
    const { client, send, log } = sendPage({ user: 'ann' });
    client.streams.push(
      streamOf([
        posted(),
        // Each reply but the last with an agent still working, so the conversation settles only at the last.
        { type: 'message', message: message({ id: 'r1', from: 'director-2' }), working: ['critic-1'] },
        { type: 'message', message: message({ id: 'r2', from: 'critic-1' }), working: ['critic-1'] },
        replied({ id: 'r3', from: 'asha' }),
      ]),
    );
    await send({ channel: 'main', text: 'Hello', conversation: '' });
    const exchange = present(log.children[0]?.children[2], 'the exchange');
    expect(exchange.children.map((a) => [a.getAttribute('data-from'), a.getAttribute('data-colour')])).toEqual([
      [null, null],
      ['director-2', '0'],
      ['critic-1', '1'],
      ['asha', null],
    ]);
  });

  it("colours a reply by the page's colours for its channel, as the Watch view seeded them: the director and the analyst apart (R2)", async () => {
    const { client, send, log, colours } = sendPage({ user: 'ann' });
    // The Watch view's roster of the Image Generation team on main: analyst 0, critic 1, director 2, writer 3.
    colours.seed('main', ['director-1', 'analyst-1', 'writer-1', 'critic-1']);
    colours.seed('lab', ['zed-1']);
    client.streams.push(
      streamOf([
        posted(),
        { type: 'message', message: message({ id: 'r1', from: 'analyst-1' }), working: ['director-1'] },
        replied({ id: 'r2', from: 'director-1' }),
      ]),
      streamOf([posted({ channel: 'lab' }), replied({ id: 'r3', from: 'director-1', channel: 'lab' })]),
    );
    await send({ channel: 'main', text: 'Hello', conversation: '' });
    await send({ channel: 'lab', text: 'Hello', conversation: '' });
    const replies = log.children.map((block) =>
      present(block.children[2], 'the exchange')
        .children.slice(1)
        .map((a) => [a.getAttribute('data-from'), a.getAttribute('data-colour')]),
    );
    expect(replies).toEqual([
      [
        ['analyst-1', '0'],
        ['director-1', '2'],
      ],
      [['director-1', '1']],
    ]);
  });

  it('names where it went: one agent, a topic, or the conversation it answers, whose body holds only its four keys', async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    client.streams.push(
      streamOf([posted(), replied()]),
      streamOf([posted(), replied()]),
      streamOf([posted(), replied()]),
    );
    await send({ channel: 'lab', to: 'bot-1', text: 'a' });
    await send({ to: '', topic: 'news', tokens: '900', text: 'b' });
    await send({ topic: '', tokens: '', conversation: 'c-9', text: 'c' });
    expect([blocks().map((b) => b.who), client.streamCalls.map((c) => c.init.body)]).toEqual([
      ['ann → bot-1 on lab', 'ann → topic news on lab', 'ann → conversation c-9 on lab'],
      [
        { user: 'ann', channel: 'lab', to: 'bot-1', message: 'a' },
        { user: 'ann', channel: 'lab', topic: 'news', message: 'b', budget: { tokens: 900 } },
        { user: 'ann', channel: 'lab', conversation: 'c-9', message: 'c' },
      ],
    ]);
  });

  it("refuses in the CLI's order and words, sending nothing and keeping the form: conversation=, topic= with to=, budget, user, text", async () => {
    const { client, send, blocks, field } = sendPage();
    await send({ conversation: 'c-1', to: 'bot-1', topic: 'news', posts: '1', tokens: '2' }, [
      new File(['x'], 'a.txt'),
    ]);
    await send({ conversation: '' });
    await send({ to: '', topic: '', posts: '0', tokens: '' });
    await send({ posts: '' });
    await send({ user: 'ann' });
    expect([blocks().map((b) => [b.state, b.lines[1]]), client.streamCalls, field('send-text').value]).toEqual([
      [
        [
          ['failed', 'failed'],
          '✗ conversation= answers what an agent asked: it takes only channel=, user= and message=, not to=, topic=, file=, posts=, tokens=\n',
        ],
        [
          ['failed', 'failed'],
          '✗ topic= and to= cannot be given together: a message goes to a topic or to one agent\n',
        ],
        [['failed', 'failed'], '✗ posts= is a whole number from 1 to 32, not 0\n'],
        [
          ['failed', 'failed'],
          '✗ type a user ID: who you are on the channel (asha --portal fills in your login name)\n',
        ],
        [['failed', 'failed'], '✗ type a message\n'],
      ],
      [],
      '',
    ]);
    expect(blocks()[0]?.exchange[0]).toBe(
      'article.chat-msg.from-user header span.who" → conversation c-1 on main" p.text""',
    );
  });

  it("refuses a topic= that is not a topic name in the CLI's words, before any upload, sending and reporting nothing (R4-DESIGN-001)", async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    await send({ to: '', topic: 'Bad Topic!', text: 'hi' }, [new File(['x'], 'a.txt')]);
    expect([
      blocks().map((b) => [b.state, b.lines[1]]),
      client.streamCalls,
      client.json.mock.calls,
      client.upload.mock.calls,
      client.report.mock.calls,
    ]).toEqual([
      [[['failed', 'failed'], '✗ topic= must be a topic name (/^[a-z][a-z0-9-]{0,31}$/), not Bad Topic!\n']],
      [],
      [],
      [],
      [],
    ]);
  });

  it('names the recipe beside conversation= too, and an other… recipe by its typed name', async () => {
    const { client, view, recipe, send, blocks } = sendPage({ user: 'ann' });
    client.answers.set('/v1/definitions', { body: { recipes: [], teams: [] } });
    await view.refresh();
    recipe.value = OTHER;
    await send({ 'recipe-other': '  mine  ', conversation: 'c-1', text: 'x' });
    client.streams.push(streamOf([posted(), replied()]));
    await send({ conversation: '', text: 'y' });
    expect([blocks().map((b) => [b.who, b.lines[1]]), client.streamCalls.map((c) => c.init.body)]).toEqual([
      [
        [
          'ann → conversation c-1 on main',
          '✗ conversation= answers what an agent asked: it takes only channel=, user= and message=, not recipe=\n',
        ],
        ['ann → main (recipe mine)', ''],
      ],
      [{ user: 'ann', channel: 'main', recipe: 'mine', message: 'y' }],
    ]);
  });

  it("shows the daemon's refusal (HTTP 400) as a failure note and reports it as bad_status: failed", async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    client.streams.push(streamOf([], { status: 400, text: '{"error":"bad body"}' }));
    await send({ text: 'Hello' });
    expect([blocks()[0]?.state, blocks()[0]?.exchange.slice(1), client.report.mock.calls]).toEqual([
      ['failed', 'failed'],
      ['div.note.failure p"✗ the daemon rejected the message: HTTP 400: {"error":"bad body"}"'],
      [['bad_status', '/v1/conversations 400']],
    ]);
  });

  it('offers an ask’s Answer, which fills the channel, the user and the conversation and focuses the message box', async () => {
    const { client, doc, send, blocks, log, field } = sendPage({ user: 'ann' });
    const ask = message({ channel: 'lab', user: 'ann', conversation: 'c-7', asks: true, text: 'Which one?' });
    client.streams.push(streamOf([posted({ channel: 'lab' }), { type: 'message', message: ask, working: [] }]));
    await send({ channel: 'lab', text: 'Hello' });
    const waiting = '? bot-1 is waiting for your answer: asha channel=lab user=ann conversation=c-7 message="…"';
    const button = present(log.children[0]?.children[4]?.children[0], 'Answer');
    expect([blocks()[0]?.state, blocks()[0]?.exchange.slice(1), blocks()[0]?.returned]).toEqual([
      ['done', 'done'],
      [
        `article.chat-msg.from-agent.kind-output header span.who"bot-1 → ann" time"12:34:56Z" p.text"Which one?" p.waiting"${waiting}"`,
      ],
      ['button.answer"Answer"'],
    ]);
    field('send-channel').value = 'main';
    field('send-user').value = 'bob';
    button.click();
    expect([
      button.getAttribute('data-conversation'),
      field('send-channel').value,
      field('send-user').value,
      field('send-conversation').value,
      doc.activeElement === field('send-text'),
    ]).toEqual(['c-7', 'lab', 'ann', 'c-7', true]);
  });

  it("does not take a delta, a status or an agent's internal message for a reply", async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    client.streams.push(
      streamOf([
        posted(),
        { type: 'status', conversation: 'c-1', working: ['bot-1'] },
        { type: 'message', message: message({ kind: 'internal', to: 'bot-2' }), working: ['bot-1'] },
        replied(),
      ]),
    );
    await send({ text: 'Hello' });
    expect(blocks()[0]?.exchange.map((e) => e.split(' ')[0])).toEqual([
      'article.chat-msg.from-user',
      'article.chat-msg.from-agent.kind-output',
    ]);
  });

  it('notes a conversation cut short and reports it: failed', async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    client.streams.push(streamOf([posted()], 'ended'));
    await send({ text: 'Hello' });
    expect([blocks()[0]?.state, blocks()[0]?.exchange.slice(1), client.report.mock.calls]).toEqual([
      ['failed', 'failed'],
      [`div.note.failure p"${CONVERSATION_CLOSED.trimEnd()}"`],
      [['stream_cut', '/v1/conversations']],
    ]);
  });
});

describe('a returned file (portal R8)', () => {
  it('is its line with a Download button: downloading…, then saved through the browser; a failed save says nothing more', async () => {
    const { client, send, blocks, log } = sendPage({ user: 'ann' });
    const file = { id: 'f1', name: 'out.txt', size: 5, sha256: 'ab' };
    client.streams.push(streamOf([posted(), replied({ files: [file] })]));
    await send({ text: 'Hello' });
    const returned = blocks()[0]?.returned;
    const line = present(log.children[0]?.children[4]?.children[0], 'file line');
    const [button, status] = line.children;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/1');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    client.download.mockResolvedValueOnce({ ok: true, blob: new Blob(['hello']) });
    button?.click();
    const during = [button?.disabled, status?.textContent];
    await flush();
    const saved = [button?.disabled, status?.textContent];
    client.download.mockResolvedValueOnce({ ok: false, rule: '4 bytes arrived, not 5' });
    button?.click();
    await flush();
    expect([
      returned,
      line.getAttribute('data-channel'),
      during,
      saved,
      [button?.disabled, status?.textContent],
      client.download.mock.calls,
      blocks()[0]?.lines[1],
    ]).toEqual([
      ['p.file-line button.download"Download out.txt" span.muted""'],
      'main',
      [true, ' downloading…'],
      [false, ' saved through the browser (5 bytes, sha256 checked)'],
      [false, ''],
      [[file], [file]],
      '✗ file out.txt: 4 bytes arrived, not 5\n',
    ]);
    expect(line.textContent).toBe('  file out.txt (5 bytes, sha256 ab) Download out.txt');
  });
});

describe('a returned document in the send view (docs/plans/film-crew.md R26, A6)', () => {
  it('lists a .md with a Download button, as it lists a picture, and draws neither: the watch view is the one that draws', async () => {
    const { client, send, blocks, log } = sendPage({ user: 'ann' });
    const files = [
      { id: 'f1', name: 'script-v1.md', size: 9, sha256: 'ab' },
      { id: 'f2', name: 'still.png', size: 7, sha256: 'cd' },
    ];
    client.streams.push(streamOf([posted(), replied({ files })]));
    await send({ text: 'Hello' });
    expect(blocks()[0]?.returned).toEqual([
      'p.file-line button.download"Download script-v1.md" span.muted""',
      'p.file-line button.download"Download still.png" span.muted""',
    ]);
    const drawn = log.descendants().map((d) => d.tagName);
    expect(drawn.filter((t) => ['DETAILS', 'IMG', 'VIDEO', 'AUDIO'].includes(t))).toEqual([]);
  });
});

describe('files with a message (portal R8a)', () => {
  /** A file whose name and size are all a refusal before the space reads. */
  const sized = (name: string, size: number): File => ({ name, size }) as File;

  it('refuses a picked file by its name, the deny list, then the count — in that order, before any space opens; never by its size (2026-12-07)', async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    await send({ text: 'a' }, [sized('ok.txt', 1), sized('a/b', 1)]);
    await send({ text: 'b' }, [sized('.netrc', 1)]);
    await send(
      { text: 'd' },
      Array.from({ length: 11 }, (_, i) => sized(`f${String(i)}.txt`, 1)),
    );
    expect([blocks().map((b) => [b.who, b.state[0], b.lines[1]]), client.streamCalls]).toEqual([
      [
        [
          'ann → main, 2 files',
          'failed',
          '✗ a/b: the name is "." or "..", or holds "/", NUL or another control character\n',
        ],
        ['ann → main, 1 file', 'failed', '✗ .netrc: on the credential deny list (a file named .netrc)\n'],
        ['ann → main, 11 files', 'failed', '✗ f10.txt: more than 10 files\n'],
      ],
      [],
    ]);
    // A file of 200,000,001 bytes passes every rule of the page: the space is asked for it.
    await send({ text: 'c' }, [sized('big.bin', 200_000_001)]);
    expect(client.streamCalls.map((call) => call.path)).toEqual(['/v1/channel/space']);
  });

  it("opens the channel's space (with the recipe), warns of each cloud agent, uploads the manifest and files, and sends the upload's id", async () => {
    const { client, view, recipe, send, blocks } = sendPage({ user: 'ann' });
    client.answers.set('/v1/definitions', {
      body: { recipes: [{ id: 'hewo', description: 'd', model: 'm' }], teams: [] },
    });
    await view.refresh();
    recipe.value = 'hewo';
    const files = [new File(['hello'], 'a.txt'), new File(['world!'], 'b.txt')];
    const answer: UploadResponse = {
      upload: 'u-1',
      files: [
        { name: 'a.txt', path: '/channel/a.txt', size: 5, sha256: 'x' },
        { name: 'b.txt', path: '/channel/b.txt', size: 6, sha256: 'y' },
      ],
    };
    let uploaded!: () => void;
    const called = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    client.upload.mockImplementationOnce(() => {
      uploaded();
      return Promise.resolve({ ok: true, answer });
    });
    client.streams.push(
      streamOf([
        { type: 'phase', phase: 'image', detail: 'ready' },
        { type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: ['cloud-1'] },
      ]),
      streamOf([posted({ channel: 'lab' }), replied({ channel: 'lab' })]),
    );
    await send({ channel: 'lab', text: 'Hello' }, files);
    await called;
    await flush();
    const warning = '⚠ cloud-1 is cloud-granted: files on channel lab may leave this machine';
    expect([
      client.streamCalls.map((c) => [c.path, c.init.body, c.answers]),
      client.upload.mock.calls,
      blocks()[0]?.state,
      blocks()[0]?.who,
      blocks()[0]?.exchange[1],
      blocks()[0]?.lines[2],
    ]).toEqual([
      [
        ['/v1/channel/space', { channel: 'lab', recipe: 'hewo' }, [400]],
        [
          '/v1/conversations',
          { user: 'ann', channel: 'lab', recipe: 'hewo', message: 'Hello', attachments: 'u-1' },
          [400, 409],
        ],
      ],
      [
        [
          'lab',
          'ann',
          '[{"name":"a.txt","size":5,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"},{"name":"b.txt","size":6,"sha256":"711e9609339e92b03ddc0a211827dba421f38f9ed8b9d806e1ffdd8c15ffa03d"}]\n',
          files,
        ],
      ],
      ['done', 'done'],
      'ann → lab (recipe hewo), 2 files',
      `div.note.warning p"${warning}"`,
      `› image: ready\n${warning}\nattached a.txt as /channel/a.txt (5 bytes)\nattached b.txt as /channel/b.txt (6 bytes)\n› ann → lab: Hello\n› output bot-1 → ann:\n`,
    ]);
  });

  it("refuses the first file past the space's bound of entries, uploading nothing", async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    client.streams.push(streamOf([{ type: 'space_ready', channel: 'main', bytes: 0, entries: 998, cloudAgents: [] }]));
    await send({ text: 'Hello' }, [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
    expect([blocks()[0]?.state, blocks()[0]?.lines[1], client.upload.mock.calls, client.streamCalls.length]).toEqual([
      ['failed', 'failed'],
      "✗ b.txt: channel main's file space would hold more than 1,000 entries\n",
      [],
      1,
    ]);
  });

  // docs/plans/film-crew.md R32: space_ready's bounds are the space's own ceilings, which an allowance raises.
  it("refuses by the bounds space_ready reports: the file past a raised space's entries is named with that figure, and one inside them is not refused by the defaults", async () => {
    const bounds = { bytes: 3_523_400_000, entries: 3_828, fileBytes: 25_000_000, returnMs: 20_000 };
    const past = sendPage({ user: 'ann' });
    past.client.streams.push(
      streamOf([{ type: 'space_ready', channel: 'main', bytes: 0, entries: 3_826, cloudAgents: [], bounds }]),
    );
    await past.send({ text: 'Hello' }, [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
    expect([past.blocks()[0]?.state, past.blocks()[0]?.lines[1], past.client.upload.mock.calls]).toEqual([
      ['failed', 'failed'],
      "✗ b.txt: channel main's file space would hold more than 3,828 entries\n",
      [],
    ]);
    // 2,000 entries and 300,000,000 bytes held, past both defaults: the upload is made.
    const inside = sendPage({ user: 'ann' });
    inside.client.streams.push(
      streamOf([{ type: 'space_ready', channel: 'main', bytes: 300_000_000, entries: 2_000, cloudAgents: [], bounds }]),
    );
    // The upload's request is awaited, never the clock: it follows the file's sha256, which the page takes off-turn.
    let uploaded!: () => void;
    const called = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    inside.client.upload.mockImplementationOnce(() => {
      uploaded();
      return Promise.reject(new Error('this test scripts no answer to the upload'));
    });
    await inside.send({ text: 'Hello' }, [new File(['a'], 'a.txt')]);
    await called;
    // No bound refused it: the page went on to the upload.
    expect(inside.client.upload.mock.calls.map(([channel, user, manifest]) => [channel, user, manifest])).toEqual([
      [
        'main',
        'ann',
        '[{"name":"a.txt","size":1,"sha256":"ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb"}]\n',
      ],
    ]);
    expect(inside.blocks()[0]?.lines.filter((line) => line.includes('would hold more than'))).toEqual([]);
  });

  it("shows an upload's refusal, as the CLI prints it, and sends nothing", async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    let uploaded!: () => void;
    const called = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    client.upload.mockImplementationOnce(() => {
      uploaded();
      return Promise.resolve({ ok: false, line: '✗ the daemon refused the upload: no_space\n' });
    });
    client.streams.push(streamOf([{ type: 'space_ready', channel: 'main', bytes: 0, entries: 0, cloudAgents: [] }]));
    await send({ text: 'Hello' }, [new File(['a'], 'a.txt')]);
    await called;
    await flush();
    expect([blocks()[0]?.state, blocks()[0]?.lines[1], client.streamCalls.length, client.report.mock.calls]).toEqual([
      ['failed', 'failed'],
      '✗ the daemon refused the upload: no_space\n',
      1,
      [],
    ]);
  });

  it('fails the message when the space is refused, cut, or ends in an error, each reported; an abort reports nothing', async () => {
    const { client, send, blocks } = sendPage({ user: 'ann' });
    const one = [new File(['a'], 'a.txt')];
    const scripts: StreamScript[] = [
      streamOf([], { status: 400, text: 'bad' }),
      streamOf([{ type: 'phase', phase: 'image', detail: 'pulling' }], 'ended'),
      streamOf([{ type: 'error', reason: 'space_failed', detail: 'disk full' }]),
      streamOf([], 'aborted'),
    ];
    client.streams.push(...scripts);
    for (const text of ['a', 'b', 'c', 'd']) await send({ text }, one);
    expect([blocks().map((b) => [b.state[0], b.lines[1]]), client.report.mock.calls, client.upload.mock.calls]).toEqual(
      [
        [
          ['failed', '✗ the daemon refused the file space of channel main: HTTP 400: bad\n'],
          ['failed', SPACE_CLOSED],
          ['failed', '✗ space_failed: disk full\n'],
          ['failed', ''],
        ],
        [
          ['bad_status', '/v1/channel/space 400'],
          ['stream_cut', '/v1/channel/space'],
          ['stream_error', '/v1/channel/space space_failed'],
        ],
        [],
      ],
    );
  });
});

describe('a message whose launch is refused for licences not agreed (licence-agreement R5, A5)', () => {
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
  /** The repeat's refusal: a detail of its own, so the line shown is the second refusal's, not the first's. */
  const REFUSED_AGAIN = { ...REFUSAL, detail: 'licences not agreed: mit (other-model): changed since it was shown' };
  const POSTED = [['POST', '/v1/licences', { how: 'portal', agreement: REFUSAL.agreement }, [200, 409]]];
  const ANSWER: UploadResponse = {
    upload: 'u-1',
    files: [{ name: 'a.txt', path: '/channel/a.txt', size: 1, sha256: 'x' }],
  };
  /** The sha256 of the file's one byte, `a`, as the page hashes it for the upload's manifest. */
  const SHA_OF_A = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';
  const YOU = 'article.chat-msg.from-user header span.who"ann → main" p.text"Hello"';
  const REPLY = 'article.chat-msg.from-agent.kind-output header span.who"bot-1 → ann" time"12:34:56Z" p.text"hi"';
  const NOT_AGREED = '✗ licences not agreed: nothing was launched.';
  /** The second refusal's line: the failure shown for it (R5). */
  const AGAIN = `✗ licences_not_agreed: ${REFUSED_AGAIN.detail}`;
  const failureNote = (line: string): string => `div.note.failure p"${line}"`;

  /**
   * Presses the agreement dialog's button for `answer`, then waits for the message's block to settle: the repeat runs
   * the file's hash off the microtask queue, so no count of event-loop turns bounds it (R1-RELIABILITY-001).
   */
  async function answerDialog(page: ReturnType<typeof sendPage>, answer: 'agree' | 'cancel'): Promise<void> {
    const dialog = present(
      page.win.document.body.children.find((c) => c.tagName === 'DIALOG'),
      'the agreement dialog',
    );
    present(
      dialog.descendants().find((d) => d.getAttribute('data-answer') === answer),
      `its ${answer} button`,
    ).click();
    await until(() => {
      expect(page.blocks()[0]?.state[0]).not.toBe('sending');
    });
  }

  it('asks at the conversation: Agree and launch posts the agreement and sends the message once more, done; a second refusal is its failure; nothing reported', async () => {
    const outcomes: unknown[] = [];
    for (const repeat of [streamOf([posted(), replied()]), streamOf([REFUSED_AGAIN])]) {
      const page = sendPage({ user: 'ann' });
      page.client.answers.set('/v1/definitions', {
        body: { recipes: [{ id: 'hewo', description: 'd', model: 'hewo-model' }], teams: [] },
      });
      await page.view.refresh();
      page.recipe.value = 'hewo';
      page.client.answers.set('/v1/licences', { body: { agreements: [] } });
      page.client.streams.push(streamOf([REFUSAL]), repeat);
      await page.send({ text: 'Hello' });
      await answerDialog(page, 'agree');
      outcomes.push([
        // Each call whole: its route, its request and the statuses it takes as answers (the unit-test review of
        // licence-agreement step 3, round 2, R2-MCK-006).
        page.client.streamCalls.map((c) => [c.path, c.init, c.answers]),
        page.client.json.mock.calls,
        page.blocks(),
        page.client.report.mock.calls,
      ]);
    }
    const conversation = [
      '/v1/conversations',
      { method: 'POST', body: { user: 'ann', channel: 'main', recipe: 'hewo', message: 'Hello' } },
      [400, 409],
    ];
    const block = (fields: object) => ({ who: 'ann → main (recipe hewo)', text: 'Hello', returned: [], ...fields });
    expect(outcomes).toEqual([
      [
        [conversation, conversation],
        [['GET', '/v1/definitions'], ...POSTED],
        [
          block({
            state: ['done', 'done'],
            exchange: [YOU, REPLY],
            lines: ['hi\n', '', '› ann → main: Hello\n› output bot-1 → ann:\n'],
          }),
        ],
        [],
      ],
      [
        [conversation, conversation],
        [['GET', '/v1/definitions'], ...POSTED],
        [
          block({
            state: ['failed', 'failed'],
            exchange: [YOU, failureNote(AGAIN)],
            lines: ['', `${AGAIN}\n`, `${AGAIN}\n`],
          }),
        ],
        [],
      ],
    ]);
  });

  it('with a file, asks at its space: Agree and launch makes the space ready, uploads the file and sends again; Cancel uploads nothing; a second refusal at the space is its failure', async () => {
    const ready = { type: 'space_ready', channel: 'main', bytes: 0, entries: 0, cloudAgents: [] } as const;
    const outcomes: unknown[] = [];
    const files = [new File(['a'], 'a.txt')];
    for (const [answer, ...repeat] of [
      ['agree', streamOf([ready]), streamOf([posted(), replied()])],
      ['cancel'],
      ['agree', streamOf([REFUSED_AGAIN])],
    ] as const) {
      // With its recipe, as R3 refuses a space only for one (the unit-test review's R2-SEM-003): the recipe is carried
      // in the space's body and the conversation's, on both attempts.
      const page = sendPage({ user: 'ann' });
      page.client.answers.set('/v1/definitions', {
        body: { recipes: [{ id: 'hewo', description: 'd', model: 'hewo-model' }], teams: [] },
      });
      await page.view.refresh();
      page.recipe.value = 'hewo';
      page.client.answers.set('/v1/licences', { body: { agreements: [] } });
      page.client.upload.mockResolvedValue({ ok: true, answer: ANSWER });
      page.client.streams.push(streamOf([REFUSAL]), ...repeat);
      await page.send({ text: 'Hello' }, files);
      await answerDialog(page, answer);
      outcomes.push([
        page.client.streamCalls.map((c) => [c.path, c.init, c.answers]),
        page.client.upload.mock.calls,
        page.client.json.mock.calls,
        page.blocks(),
        page.client.report.mock.calls,
      ]);
    }
    const space = ['/v1/channel/space', { method: 'POST', body: { channel: 'main', recipe: 'hewo' } }, [400]];
    const conversation = [
      '/v1/conversations',
      { method: 'POST', body: { user: 'ann', channel: 'main', recipe: 'hewo', message: 'Hello', attachments: 'u-1' } },
      [400, 409],
    ];
    const block = (fields: object) => ({
      who: 'ann → main (recipe hewo), 1 file',
      text: 'Hello',
      returned: [],
      ...fields,
    });
    const definitions = ['GET', '/v1/definitions'];
    expect(outcomes).toEqual([
      [
        [space, space, conversation],
        [['main', 'ann', `${JSON.stringify([{ name: 'a.txt', size: 1, sha256: SHA_OF_A }])}\n`, files]],
        [definitions, ...POSTED],
        [
          block({
            state: ['done', 'done'],
            exchange: [YOU, REPLY],
            lines: [
              'hi\n',
              '',
              'attached a.txt as /channel/a.txt (1 bytes)\n› ann → main: Hello\n› output bot-1 → ann:\n',
            ],
          }),
        ],
        [],
      ],
      [
        [space],
        [],
        [definitions],
        [
          block({
            state: ['failed', 'failed'],
            exchange: [YOU, failureNote(NOT_AGREED)],
            lines: ['', `${NOT_AGREED}\n`, `${NOT_AGREED}\n`],
          }),
        ],
        [],
      ],
      [
        [space, space],
        [],
        [definitions, ...POSTED],
        [
          block({
            state: ['failed', 'failed'],
            exchange: [YOU, failureNote(AGAIN)],
            lines: ['', `${AGAIN}\n`, `${AGAIN}\n`],
          }),
        ],
        [],
      ],
    ]);
  });
});

describe('the page follows the newest exchange (portal-scene-chat R10)', () => {
  it('scrolls the page to its end when it was there, not when the user scrolled up or the session is hidden', async () => {
    const { client, doc, send, log } = sendPage();
    const page = doc.documentElement;
    Object.assign(page, { scrollHeight: 1_000, clientHeight: 400, scrollTop: 560 });
    await send({ text: 'a' });
    const followed = page.scrollTop;
    page.scrollTop = 559;
    await send({});
    const scrolledUp = page.scrollTop;
    page.scrollTop = 1_600;
    page.scrollHeight = 2_000;
    log.hidden = true;
    await send({});
    expect([followed, scrolledUp, page.scrollTop, client.streamCalls]).toEqual([1_000, 559, 1_600, []]);
  });

  it("scrolls the browser's scrolling element, or the root when it has none", async () => {
    const { doc, send } = sendPage();
    const scroller = doc.createElement('div');
    Object.assign(scroller, { scrollHeight: 300, clientHeight: 100, scrollTop: 200 });
    doc.scrollingElement = scroller;
    Object.assign(doc.documentElement, { scrollHeight: 900, clientHeight: 100, scrollTop: 0 });
    await send({});
    const viaScroller = [scroller.scrollTop, doc.documentElement.scrollTop];
    doc.scrollingElement = null;
    doc.documentElement.scrollTop = 800;
    await send({});
    expect([viaScroller, doc.documentElement.scrollTop]).toEqual([[300, 0], 900]);
  });
});
