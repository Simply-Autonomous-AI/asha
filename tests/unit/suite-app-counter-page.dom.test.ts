// Counter's page (tests/fixtures/apps/counter/src/app.ts; docs/plans/chat.md, step 12, R37, R128, R129) mounted on a host that
// answers from a script, on the apps' fake DOM (tests/fixtures/apps/app-dom.ts): what the page of step 12a lacked, each
// once, because Chat's page is written after this one. A team that is stopped is asked nothing and the page says why, and
// says it no longer while a start runs; a prompt is sent once however often Send is pressed, waits listed under "Starting
// Counter…" and the steps of the start with the box read-only, and leaves the box only once the daemon has taken it and
// only if the box still holds it; a start that fails leaves the text, with the reason, to be sent again under the same
// key, and a page opened later finds it again; a page opened while the daemon holds the person's prompt lists it; a reply
// is shown once, its history and its live message the same; the run is read when the page opens, on each event of the
// channel that can change it, when the tab is looked at again and after a prompt is answered, and the counters are read
// and the changes followed once for each start of the team, none while it is stopped; every refusal and every `error` is
// shown. A refusal that stays until the next action succeeds is held by tests/unit/suite-app-pages.dom.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CAPABILITIES,
  type ApiFailure,
  type ApplicationHost,
  type Done,
  type HeldPrompt,
  type LaunchStep,
  type MessageEvent,
  type RunEvent,
  type RunState,
  type SayOptions,
} from '../../src/app-kit/contract.js';
import { present } from '../../src/shared/assert-present.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppWindow, asHtml, type AppElement } from '../fixtures/apps/app-dom.js';
import { mount, STARTING, STOPPED } from '../fixtures/apps/counter/src/app.js';

const USER = 'ann';
const OK = 200;
const ENTRY_BYTES = 25_000_000;
const TURNS = 20;
/** The daemon's bound on a request's text (src/daemon/server.ts, MAX_TEXT_CHARS). */
const MAX_TEXT_CHARS = 100_000;

/** A `say` the page made, and the means to answer it. */
interface Said {
  readonly text: string;
  readonly options: SayOptions;
  answer(done: Done<object>): void;
}

/** What the host answers: the run, the counters, and whether `run()` is refused. */
interface Script {
  up: boolean;
  prompts: HeldPrompt[];
  counters: { id: string; name: string; count: number }[];
  /** `run()` is refused with this detail while it is set. */
  refuseRun?: string;
  /** The next this many calls of the API are refused `not_running`, as a team that is up whose agent does not serve yet does. */
  refuseCalls?: number;
}

let win: AppWindow;
let unmount: (() => void) | undefined;

beforeEach(() => {
  win = new AppWindow();
  vi.stubGlobal('document', win.document);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

/** The page mounted on a host that answers from `script` and records what the page asks of it. */
function mounted(script: Script) {
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const says: Said[] = [];
  const requests: string[] = [];
  /** Each stream the page opened, whether it closed it, and the means to end it as the host does when it stops for good. */
  const streams: { readonly path: string; closed: boolean; readonly end: (failure: ApiFailure) => void }[] = [];
  const log: string[] = [];
  let runs = 0;
  let listener: ((event: RunEvent) => void) | undefined;
  const run = (): RunState => ({
    app: 'counter',
    team: 'suite_counter',
    channel: 'app-counter',
    up: script.up,
    roster: [],
    tools: [],
    agents: [],
    prompts: script.prompts,
  });
  const host: ApplicationHost = {
    contract: { major: 1, minor: 5 },
    capabilities: CAPABILITIES,
    place: 'local',
    attachMaxBytes: ENTRY_BYTES,
    user: USER,
    run: () => {
      runs += 1;
      return Promise.resolve(
        script.refuseRun === undefined
          ? { ok: true, run: run() }
          : { ok: false, reason: 'refused', detail: script.refuseRun },
      );
    },
    launch: () => Promise.reject(new Error('the page launched the team itself')),
    agree: () => Promise.reject(new Error('the page agreed to licences')),
    watch: (each) => {
      listener = each;
      log.push('watch');
      return () => {
        log.push('unwatch');
      };
    },
    say: (text, _attached, options) =>
      new Promise((resolve) => {
        says.push({ text, options: present(options, 'the options of the say'), answer: resolve });
      }),
    stop: () => Promise.reject(new Error('the page stopped the team')),
    attach: () => Promise.reject(new Error('the page attached a file')),
    show: () => Promise.reject(new Error('the page showed an image')),
    api: {
      describe: () => Promise.reject(new Error('the page asked for the document')),
      request: (method, path) => {
        requests.push(`${method} ${path}`);
        if ((script.refuseCalls ?? 0) > 0) {
          script.refuseCalls = (script.refuseCalls ?? 0) - 1;
          return Promise.resolve({
            ok: false,
            reason: 'failed',
            detail: 'the application is not serving its API yet',
            failure: { code: 'not_running', message: 'the agent is not serving its API yet', retryable: true },
          });
        }
        return Promise.resolve({ ok: true, status: OK, body: { counters: script.counters } });
      },
      stream: (path, _options, _onEvent, onEnd) => {
        const opened = { path, closed: false, end: (failure: ApiFailure) => onEnd?.(failure) };
        streams.push(opened);
        return () => {
          opened.closed = true;
        };
      },
    },
  };
  unmount = mount(asHtml(root), host);
  return {
    root,
    says,
    requests,
    streams,
    log,
    /** How many times the page read the run. */
    runs: (): number => runs,
    /** An event of the channel, as the host's watch tells it. */
    fire: (event: RunEvent): void => {
      present(listener, 'the page watches')(event);
    },
  };
}

/** Lets every promise the page is waiting on settle. */
const settled = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

const labelled = (root: AppElement, label: string): AppElement =>
  present(
    root.descendants().find((each) => each.getAttribute('aria-label') === label),
    `the element named ${label}`,
  ) as AppElement;

/** The text of each item of the list called `label`, in order. */
const itemsOf = (root: AppElement, label: string): string[] =>
  labelled(root, label).children.map((item) => item.textContent);

const textOf = (root: AppElement, label: string): string => labelled(root, label).textContent;

/** The field with this `id`, a property the page sets and the fake DOM does not name. */
const field = (root: AppElement, id: string): AppElement =>
  present(
    root.descendants().find((each) => Reflect.get(each, 'id') === id),
    `the field ${id}`,
  ) as AppElement;

const buttonNamed = (root: AppElement, name: string): AppElement =>
  present(
    root.byTag('button').find((each) => each.textContent === name || each.getAttribute('aria-label') === name),
    `the button ${name}`,
  );

const sendButton = (root: AppElement): AppElement => buttonNamed(root, 'Send prompt');

const alertOf = (root: AppElement): string =>
  present(
    root.descendants().find((each) => each.getAttribute('role') === 'alert'),
    'the alert',
  ).textContent;

/** A message of the channel, an output to the person unless `fields` say otherwise. */
function message(fields: Partial<MessageEvent> & { readonly id: string }): MessageEvent {
  return {
    type: 'message',
    from: 'counter-1',
    to: USER,
    kind: 'output',
    text: 'a reply',
    at: '2026-12-16T12:00:00.000Z',
    conversation: 'm-0001',
    user: USER,
    asks: false,
    files: [],
    history: false,
    ...fields,
  };
}

const stopped = (overrides: Partial<Script> = {}): Script => ({ up: false, prompts: [], counters: [], ...overrides });
const failing = (detail: string): Done<object> => ({ ok: false, reason: 'failed', detail });

describe("Counter's page, on a scripted host", () => {
  it('asks nothing of a team that is stopped and says why, no longer while its start runs; the prompt waits under the starting words and its steps, and the counters and changes come once the team is up', async () => {
    const script = stopped();
    const page = mounted(script);
    await settled();
    expect([page.requests, page.streams]).toEqual([[], []]);
    expect(textOf(page.root, 'Counters status')).toBe(STOPPED);

    field(page.root, 'counter-prompt').value = 'count these words';
    sendButton(page.root).click();
    await settled();
    // The prompt waits where the person can see it, with the start's words, and the team is not said to be stopped.
    const sent = present(page.says[0], 'the page sent the prompt');
    expect([page.says.length, sent.text, sent.options.start, sent.options.thread]).toEqual([
      1,
      'count these words',
      true,
      'counter',
    ]);
    expect(sent.options.key).toMatch(/^counter-prompt-[0-9a-f-]{36}$/u);
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual(['count these words']);
    expect(textOf(page.root, 'Start status')).toBe(STARTING);
    expect(textOf(page.root, 'Counters status')).toBe('');
    // The box keeps its text and takes no more, and Send is not pressable, until the daemon has taken the prompt.
    expect(field(page.root, 'counter-prompt').value).toBe('count these words');
    expect(Reflect.get(field(page.root, 'counter-prompt'), 'readOnly')).toBe(true);
    expect(Reflect.get(sendButton(page.root), 'disabled')).toBe(true);
    // Each step of the start, as the host tells it.
    const step: LaunchStep = { member: 'counter', phase: 'image' };
    present(sent.options.onStart, 'the page names the start steps')(step);
    expect(itemsOf(page.root, 'Start steps')).toEqual(['counter: image']);
    expect([page.requests, page.streams]).toEqual([[], []]);

    // The team is up and the prompt taken: nothing waits, the box is empty and free, and the page now asks the team.
    script.up = true;
    sent.answer({ ok: true });
    await settled();
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
    expect(textOf(page.root, 'Start status')).toBe('');
    expect(field(page.root, 'counter-prompt').value).toBe('');
    expect(Reflect.get(field(page.root, 'counter-prompt'), 'readOnly')).toBe(false);
    expect(Reflect.get(sendButton(page.root), 'disabled')).toBe(false);
    expect(textOf(page.root, 'Counters status')).toBe('');
    expect([page.requests, page.streams.map((each) => each.path)]).toEqual([['GET /counters'], ['/changes']]);
  });

  it('sends one prompt when Send is pressed again while the first is open, and leaves what was typed meanwhile in the box', async () => {
    const page = mounted(stopped());
    await settled();
    const box = field(page.root, 'counter-prompt');
    box.value = 'count these words';
    sendButton(page.root).click();
    await settled();
    // A second press, by a click that reaches the page as a person's does not and a script's may.
    box.value = 'typed meanwhile';
    sendButton(page.root).dispatch(new FakeEvent('click'));
    await settled();
    expect(page.says.map((each) => each.text)).toEqual(['count these words']);
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual(['count these words']);

    present(page.says[0], 'the one send').answer({ ok: true });
    await settled();
    // The box is emptied only when it still holds what was taken.
    expect(box.value).toBe('typed meanwhile');
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
  });

  it('leaves the text and shows the reason when the start fails, frees the box, and sends it again under the same key, other words under a new one', async () => {
    const page = mounted(stopped());
    await settled();
    const text = field(page.root, 'counter-prompt');
    text.value = 'count these words';
    sendButton(page.root).click();
    await settled();
    present(page.says[0], 'the first send').answer(failing('the container runtime cannot start'));
    await settled();
    expect(alertOf(page.root)).toBe('the container runtime cannot start');
    expect(text.value).toBe('count these words');
    expect(Reflect.get(text, 'readOnly')).toBe(false);
    expect(Reflect.get(sendButton(page.root), 'disabled')).toBe(false);
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
    expect(textOf(page.root, 'Start status')).toBe('');
    expect(textOf(page.root, 'Counters status')).toBe(STOPPED);

    // Sent again with the same words: the same send, so the daemon's record of the failed one is that one and no other.
    sendButton(page.root).click();
    await settled();
    const again = present(page.says[1], 'the second send');
    expect(again.options.key).toBe(present(page.says[0], 'the first send').options.key);
    again.answer({ ok: true });
    await settled();
    expect([alertOf(page.root), text.value]).toEqual(['', '']);

    // Other words are another send.
    text.value = 'something else';
    sendButton(page.root).click();
    await settled();
    expect(present(page.says[2], 'the third send').options.key).not.toBe(again.options.key);
  });

  it('gives a prompt that was not sent back to a page opened later: the text in the box, the reason shown, the same key on sending it again, and not again once it is taken', async () => {
    const script = stopped({
      prompts: [
        { key: 'k0', text: 'an older one', state: 'not_sent', reason: 'failed', detail: 'it failed long ago' },
        { key: 'k1', text: 'count these words', state: 'not_sent', reason: 'failed', detail: 'the runtime is down' },
      ],
    });
    const page = mounted(script);
    await settled();
    const box = field(page.root, 'counter-prompt');
    expect([box.value, alertOf(page.root)]).toEqual(['count these words', 'the runtime is down']);
    // A prompt that was not sent is not a start in progress.
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
    expect(textOf(page.root, 'Counters status')).toBe(STOPPED);

    sendButton(page.root).click();
    await settled();
    expect(page.says.map((each) => [each.text, each.options.key])).toEqual([['count these words', 'k1']]);

    // The daemon takes it. The entry it still lists for an hour does not come back into the emptied box at a later read.
    present(page.says[0], 'the send').answer({ ok: true });
    await settled();
    page.fire(message({ id: 'm-9', kind: 'input', from: USER, to: 'counter-1', text: 'x' }));
    await settled();
    expect([box.value, alertOf(page.root)]).toEqual(['', '']);
  });

  it('lists a prompt the daemon holds when it is opened, and drops it when an event of the channel finds the daemon no longer holds it', async () => {
    const script = stopped({
      prompts: [{ key: 'k1', text: 'held words', state: 'held', thread: 'counter' }],
    });
    const page = mounted(script);
    await settled();
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual(['held words']);
    expect(textOf(page.root, 'Start status')).toBe(STARTING);
    expect(textOf(page.root, 'Counters status')).toBe('');
    expect(page.says).toEqual([]);

    // The daemon posts it once the team is up, and the channel says something: the page reads the daemon again.
    script.up = true;
    script.prompts = [];
    page.fire(message({ id: 'm-2', kind: 'input', from: USER, to: 'counter-1', text: 'held words' }));
    await settled();
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
    expect(textOf(page.root, 'Start status')).toBe('');
    expect([page.requests, page.streams.map((each) => each.path)]).toEqual([['GET /counters'], ['/changes']]);
    // The page never sent it again: it is the daemon's to post.
    expect(page.says).toEqual([]);
  });

  it("shows each reply to the person once, its history and its live message alike, and none that is another's or is not a reply", async () => {
    const page = mounted(stopped());
    await settled();
    page.fire(message({ id: 'm-1', text: 'first', history: true }));
    page.fire(message({ id: 'm-2', text: 'second' }));
    page.fire(message({ id: 'm-1', text: 'first', history: false }));
    page.fire(message({ id: 'm-3', text: 'for bob', to: 'bob' }));
    page.fire(message({ id: 'm-4', text: 'a question of mine', kind: 'input', from: USER, to: 'counter-1' }));
    await settled();
    expect(itemsOf(page.root, 'Replies')).toEqual(['first', 'second']);
  });

  it('follows a team that stops and starts under it: STOPPED and no counters while it is stopped, the changes and the counters again for each start, a read of the run for each event that can change it and none for a replayed message', async () => {
    const script = stopped({ up: true, counters: [{ id: 'c1', name: 'alpha', count: 2 }] });
    const page = mounted(script);
    await settled();
    expect(itemsOf(page.root, 'Counters')).toEqual(['alpha2+1-1Delete']);
    expect(page.streams.map((each) => each.closed)).toEqual([false]);
    expect(page.runs()).toBe(1);

    // A replayed message changes nothing about the run; a live one may.
    page.fire(message({ id: 'm-1', history: true }));
    await settled();
    expect(page.runs()).toBe(1);

    // The team stops: the stream is let go, the counters are gone from the page, and it says why.
    script.up = false;
    page.fire({ type: 'agent_left', agent: 'counter-1', detail: 'stopped' });
    await settled();
    expect(page.runs()).toBe(2);
    expect(page.streams.map((each) => each.closed)).toEqual([true]);
    expect(itemsOf(page.root, 'Counters')).toEqual([]);
    expect(textOf(page.root, 'Counters status')).toBe(STOPPED);

    // A read that finds it still stopped opens nothing; the team starts elsewhere and `agent_joined` is what says so.
    page.fire({ type: 'gap' });
    await settled();
    expect([page.runs(), page.streams.length]).toEqual([3, 1]);
    script.up = true;
    page.fire({ type: 'agent_joined', agent: 'counter-1' });
    await settled();
    expect(page.runs()).toBe(4);
    expect(page.streams.map((each) => [each.path, each.closed])).toEqual([
      ['/changes', true],
      ['/changes', false],
    ]);
    expect(itemsOf(page.root, 'Counters')).toEqual(['alpha2+1-1Delete']);
    expect(textOf(page.root, 'Counters status')).toBe('');
    expect(page.requests).toEqual(['GET /counters', 'GET /counters']);

    // A read that finds it up again opens no third stream.
    page.fire(message({ id: 'm-2' }));
    await settled();
    expect(page.streams).toHaveLength(2);
  });

  it('reads the run when the tab is looked at again and not when it is hidden, and lets go of that listener when it is unmounted', async () => {
    const script = stopped();
    const page = mounted(script);
    await settled();
    expect(page.runs()).toBe(1);
    expect(win.document.listening('visibilitychange')).toBe(1);

    win.document.setHidden(true);
    await settled();
    expect(page.runs()).toBe(1);
    // A prompt that failed from another tab, or a team that started, is seen at the latest when the tab is looked at.
    script.up = true;
    win.document.setHidden(false);
    await settled();
    expect(page.runs()).toBe(2);
    expect(page.streams.map((each) => each.path)).toEqual(['/changes']);

    unmount?.();
    unmount = undefined;
    expect(win.document.listening('visibilitychange')).toBe(0);
    expect(page.log).toEqual(['watch', 'unwatch']);
    expect(page.streams.map((each) => each.closed)).toEqual([true]);
    expect(page.root.children).toEqual([]);
  });

  it('shows every refusal and every error: a run that is refused, a send that fails with a run that is refused too, and the host telling the watch has ended', async () => {
    const script = stopped({ refuseRun: 'the daemon does not answer' });
    const page = mounted(script);
    await settled();
    expect(alertOf(page.root)).toBe('the daemon does not answer');
    // Nothing is known of the team, so nothing is said of it.
    expect(textOf(page.root, 'Counters status')).toBe('');

    field(page.root, 'counter-prompt').value = 'count these words';
    sendButton(page.root).click();
    await settled();
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual(['count these words']);
    present(page.says[0], 'the send').answer(failing('the daemon does not answer'));
    await settled();
    // The failure leaves nothing under "Starting", though the run that follows is refused as well.
    expect(itemsOf(page.root, 'Waiting prompts')).toEqual([]);
    expect(textOf(page.root, 'Start status')).toBe('');

    page.fire({ type: 'error', reason: 'unauthenticated', detail: 'open this application again' });
    await settled();
    expect(alertOf(page.root)).toBe('unauthenticated: open this application again');
  });

  it('reads the run when its feed ends because the team stopped, says nothing of it, and shows any other end of the feed in words', async () => {
    const script = stopped({ up: true });
    const page = mounted(script);
    await settled();
    const feed = present(page.streams[0], 'the feed');
    script.up = false;
    feed.end({ code: 'not_running', message: 'the team is stopped', retryable: false });
    await settled();
    // The feed ended on its own: it is not closed again, the run was read, and the page says why it has no counters.
    expect([feed.closed, page.runs(), alertOf(page.root), textOf(page.root, 'Counters status')]).toEqual([
      false,
      2,
      '',
      STOPPED,
    ]);

    // The team starts again, and a feed of its own is followed; this one ends for another reason, shown in words.
    script.up = true;
    page.fire({ type: 'agent_joined', agent: 'counter-1' });
    await settled();
    expect(page.streams).toHaveLength(2);
    present(page.streams[1], 'the second feed').end({
      code: 'unauthenticated',
      message: 'the key ended',
      retryable: false,
    });
    await settled();
    expect(alertOf(page.root)).toBe('unauthenticated: the key ended');
  });

  it('shows the refusal of a read of the counters in the words the host gave, once: a page has no timer to read again with', async () => {
    const page = mounted(stopped({ up: true, refuseCalls: 1 }));
    await settled();
    expect([page.requests, alertOf(page.root)]).toEqual([
      ['GET /counters'],
      'not_running: the agent is not serving its API yet',
    ]);
  });

  it('sends nothing for a blank box, bounds the box as the daemon bounds a text, and puts a counter in a path made safe', async () => {
    const script = stopped({ up: true, counters: [{ id: 'a/b c', name: 'odd', count: 0 }] });
    const page = mounted(script);
    await settled();
    const box = field(page.root, 'counter-prompt');
    expect(Reflect.get(box, 'maxLength')).toBe(MAX_TEXT_CHARS);
    box.value = '  \n ';
    sendButton(page.root).click();
    await settled();
    expect(page.says).toEqual([]);

    buttonNamed(page.root, 'Add 1 to odd').click();
    await settled();
    expect(page.requests).toContain('PATCH /counters/a%2Fb%20c');
  });

  it('lets go of what it holds when it is unmounted', async () => {
    const page = mounted(stopped({ up: true }));
    await settled();
    // The stylesheet's every selector begins with this class, which the page puts on its element and takes off again.
    expect(page.root.classList.contains('asha-app')).toBe(true);
    unmount?.();
    unmount = undefined;
    expect(page.log).toEqual(['watch', 'unwatch']);
    expect(page.streams.map((each) => each.closed)).toEqual([true]);
    expect([page.root.children, page.root.classList.contains('asha-app')]).toEqual([[], false]);
  });
});
