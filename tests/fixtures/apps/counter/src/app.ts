// TEST-ONLY, never shipped: Counter's page (docs/plans/chat.md, step 12). It uses the page contract alone: the host it is
// mounted with, and nothing else of the harness. It is the pattern Chat's page is built after (R37), so each thing a page
// of this kind must do is done once and plainly here:
//
// - One `state` and one `render()` over it: every line of the page is drawn from the same state, so two lines cannot say
//   things that contradict each other, and a change is made by changing the state and drawing it.
// - A prompt that starts the team: while it waits the page says "Starting Counter…", lists the prompt and shows each step
//   of the start. The box is read-only and Send disabled until the daemon has taken the prompt (one press is one send), and
//   the box is emptied then only if it still holds what was sent. A start that fails leaves the text, with the reason, and
//   sending it again is the same send (the same key). A page opened after that finds the prompt in the box again, with its
//   reason, from `host.run()`'s `not_sent` entries.
// - A page opened while a prompt of the person's still waits for the team lists it too (`host.run()`'s `prompts`), and drops
//   it when the daemon no longer holds it.
// - The replies are the channel's outputs to the person, its history included, each shown once.
// - `up` says whether the team is running (R129): its changes are followed, and its counters read, once for each start (the
//   feed opens when `up` turns true and closes when it turns false), and a stopped team is asked nothing. The run is read
//   when the page opens, on each event of the channel that can change it (`agent_joined`, `agent_left`, `gap`, a live
//   message), when the tab is seen again, and after a prompt is answered.
// - Every refusal and every `error` is shown, and stays until the person's next action succeeds.
//
// The controls are named for a person and a browser test alike: "Prompt" and "Send prompt"; "New counter name" and
// "Create counter"; "Add 1 to <name>", "Subtract 1 from <name>" and "Delete <name>" on each counter. The only things it
// imports are types, which are erased, so the file stands alone as a bundle's entry.

import type {
  ApiFailure,
  ApiStreamEvent,
  ApplicationHost,
  Done,
  MessageEvent,
  Mount,
} from '../../../../../src/app-kit/contract.js';

/** One counter, as the API answers it. */
interface Counter {
  readonly id: string;
  readonly name: string;
  readonly count: number;
}

function isCounter(value: unknown): value is Counter {
  if (typeof value !== 'object' || value === null) return false;
  const counter = value as Partial<Record<keyof Counter, unknown>>;
  return typeof counter.id === 'string' && typeof counter.name === 'string' && typeof counter.count === 'number';
}

/** The counters in an answer to `GET /counters`, or none when the answer is anything else. */
function countersIn(body: unknown): readonly Counter[] {
  if (typeof body !== 'object' || body === null) return [];
  const listed = (body as { readonly counters?: unknown }).counters;
  return Array.isArray(listed) ? (listed as unknown[]).filter(isCounter) : [];
}

const PROMPT_ROWS = 3;
const NAME_MAX = 40;
const OK = 200;
const APP_CLASS = 'asha-app';
/** The daemon's bound on a request's text (`MAX_TEXT_CHARS` in src/daemon/server.ts): a longer prompt is refused, so the box stops there. */
const PROMPT_MAX = 100_000;

/** What the page says while a prompt waits for the team to start. */
export const STARTING = 'Starting Counter…';
/** What the page says in the place of the counters while the team that keeps them is stopped. */
export const STOPPED = 'The counters are kept by the team, which is stopped. Send a prompt to start it.';

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: readonly (Node | string)[]
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  Object.assign(made, properties);
  made.append(...children);
  return made;
}

/** `made`, named for a person who cannot see it (a list or a status): `label` is what a browser test finds it by. */
function named<T extends HTMLElement>(made: T, label: string, role?: string): T {
  made.setAttribute('aria-label', label);
  if (role !== undefined) made.setAttribute('role', role);
  return made;
}

function button(label: string, text: string, onClick: () => void): HTMLButtonElement {
  const made = named(element('button', { type: 'button', textContent: text }), label);
  made.addEventListener('click', onClick);
  return made;
}

/** What a refusal says, for a person: the application's own words when it gave a failure, else the host's detail. */
function refusalText(refusal: Exclude<Done<object>, { readonly ok: true }>): string {
  const failure: ApiFailure | undefined = 'failure' in refusal ? refusal.failure : undefined;
  return failure === undefined ? refusal.detail : `${failure.code}: ${failure.message}`;
}

function changeText(event: unknown): string {
  const change = event as {
    readonly kind?: unknown;
    readonly id?: unknown;
    readonly name?: unknown;
    readonly count?: unknown;
  };
  const name = typeof change.name === 'string' ? ` ${change.name}` : '';
  const count = typeof change.count === 'number' ? ` at ${String(change.count)}` : '';
  return `${String(change.kind)} ${String(change.id)}${name}${count}`;
}

/** A prompt: the key it is sent under, and its words. */
interface Prompt {
  readonly key: string;
  readonly text: string;
}

/** Everything the page shows, but the two fields' own text: {@link mount}'s `render()` draws the page from this and nothing else. */
interface State {
  /** Whether the team runs: unknown until the run is first read. */
  up: boolean | undefined;
  /** The prompts the daemon holds for the person, waiting for the team to start. */
  held: readonly Prompt[];
  /** The prompt being sent, or sent and not taken: sending the same words again is the same send. */
  attempt: Prompt | undefined;
  /** A `say` is open: the box and Send wait for its answer. */
  busy: boolean;
  steps: readonly string[];
  /** The replies by the channel's message ids, so a reply seen twice is listed once. */
  replies: ReadonlyMap<string, string>;
  counters: readonly Counter[];
  changes: readonly string[];
  /** The last refusal or error, in words; empty when there is none. */
  problem: string;
}

/** What each list was last drawn from, so that a list is drawn again only when what it shows changed (a control being pressed stays). */
const drawn = new WeakMap<HTMLElement, string>();

function fill<T>(list: HTMLElement, data: readonly T[], make: (item: T) => HTMLElement): void {
  const signature = JSON.stringify(data);
  if (drawn.get(list) === signature) return;
  drawn.set(list, signature);
  list.replaceChildren(...data.map(make));
}

const text = (content: string): HTMLElement => element('li', { textContent: content });

export const mount: Mount = (root: HTMLElement, host: ApplicationHost): (() => void) => {
  const api = host.api;
  const section = element('section', { className: 'counter-page' });
  const state: State = {
    up: undefined,
    held: [],
    attempt: undefined,
    busy: false,
    steps: [],
    replies: new Map(),
    counters: [],
    changes: [],
    problem: '',
  };

  const prompt = element('textarea', { id: 'counter-prompt', rows: PROMPT_ROWS, maxLength: PROMPT_MAX });
  const promptLabel = element('label', { htmlFor: 'counter-prompt', textContent: 'Prompt' });
  const send = element('button', { type: 'button', textContent: 'Send prompt' });
  const starting = named(element('p', { className: 'counter-starting' }), 'Start status', 'status');
  const waiting = named(element('ul', { className: 'counter-waiting' }), 'Waiting prompts');
  const steps = named(element('ol', { className: 'counter-steps' }), 'Start steps');
  const replies = named(element('ol', { className: 'counter-replies' }), 'Replies');

  const stopped = named(element('p', { className: 'counter-stopped' }), 'Counters status', 'status');
  const nameInput = element('input', { id: 'counter-new-name', type: 'text', maxLength: NAME_MAX });
  const nameLabel = element('label', { htmlFor: 'counter-new-name', textContent: 'New counter name' });
  const create = element('button', { type: 'button', textContent: 'Create counter' });
  const list = named(element('ul', { className: 'counter-list' }), 'Counters');
  const problem = element('p', { className: 'counter-problem' });
  problem.setAttribute('role', 'alert');
  const changes = named(element('ol', { className: 'counter-changes' }), 'Changes');

  section.append(
    element('h2', { textContent: 'Prompt' }),
    promptLabel,
    prompt,
    send,
    starting,
    waiting,
    steps,
    element('h2', { textContent: 'Replies' }),
    replies,
    element('h2', { textContent: 'Counters' }),
    stopped,
    nameLabel,
    nameInput,
    create,
    problem,
    list,
    element('h2', { textContent: 'Changes' }),
    changes,
  );
  // The stylesheet's every selector begins with this class, which `mount` puts on its element: without it no rule applies.
  root.classList.add(APP_CLASS);
  root.append(section);

  let closed = false;

  /** The one place the page is drawn: every line of it from `state`. */
  const render = (): void => {
    if (closed) return;
    // A prompt waits while the daemon holds it, and while this page sends it; one that was sent and not taken does not.
    const waits = [
      ...new Map(
        [...state.held, ...(state.busy && state.attempt ? [state.attempt] : [])].map((each) => [each.key, each]),
      ).values(),
    ];
    starting.textContent = waits.length === 0 ? '' : STARTING;
    stopped.textContent = state.up === false && waits.length === 0 ? STOPPED : '';
    prompt.readOnly = state.busy;
    send.disabled = state.busy;
    problem.textContent = state.problem;
    fill(waiting, waits, (each) => text(each.text));
    fill(steps, state.steps, text);
    fill(replies, [...state.replies.values()], text);
    fill(changes, state.changes, text);
    fill(list, state.counters, (counter) => {
      const item = element('li', { className: 'counter-item' });
      const path = `/counters/${encodeURIComponent(counter.id)}`;
      item.setAttribute('data-counter-id', counter.id);
      item.append(
        element('span', { className: 'counter-name', textContent: counter.name }),
        element('output', { className: 'counter-count', textContent: String(counter.count) }),
        button(`Add 1 to ${counter.name}`, '+1', () => {
          void changeThenRefresh('PATCH', path, { add: 1 });
        }),
        button(`Subtract 1 from ${counter.name}`, '-1', () => {
          void changeThenRefresh('PATCH', path, { add: -1 });
        }),
        button(`Delete ${counter.name}`, 'Delete', () => {
          void changeThenRefresh('DELETE', path);
        }),
      );
      return item;
    });
  };

  const show = (words: string): void => {
    state.problem = words;
    render();
  };

  /**
   * One call of the API: its answer, or the refusal shown and none. A call that succeeds takes nothing away: a refusal shown
   * stays until the person's next action succeeds ({@link act}), so a read that follows it (the list, again) does not hide it
   * before it can be read.
   */
  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown } | undefined> => {
    if (api === undefined) {
      show('this host has no api');
      return undefined;
    }
    const answer = await api.request(method, path, body === undefined ? {} : { body });
    if (!answer.ok) {
      show(refusalText(answer));
      return undefined;
    }
    if (answer.status !== OK) {
      const failure = answer.body as { readonly code?: unknown; readonly message?: unknown };
      show(`${String(failure.code)}: ${String(failure.message)}`);
      return undefined;
    }
    return answer;
  };

  /** One call the person made: as {@link call}, and the refusal shown before it is taken away when it succeeds. */
  const act = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown } | undefined> => {
    const answer = await call(method, path, body);
    if (answer !== undefined) show('');
    return answer;
  };

  const refresh = async (): Promise<void> => {
    const answer = await call('GET', '/counters');
    if (answer === undefined || closed) return;
    state.counters = countersIn(answer.body);
    render();
  };

  /** A change of one counter, then the list as the application keeps it now: a refusal is shown, and the list still read. */
  const changeThenRefresh = async (
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<boolean> => {
    const answer = await act(method, path, body);
    await refresh();
    return answer !== undefined;
  };

  create.addEventListener('click', () => {
    const name = nameInput.value;
    void (async () => {
      if (await changeThenRefresh('POST', '/counters', { name })) nameInput.value = '';
    })();
  });

  // The team's being up: its changes are followed, and its counters read, from the moment `up` turns true until it turns
  // false, once for each start. A stopped team answers every call `not_running` for good, so nothing is asked of it.
  let stopFeed: (() => void) | undefined;
  const openFeed = (): (() => void) =>
    api === undefined
      ? () => undefined
      : api.stream(
          '/changes',
          {},
          (event: ApiStreamEvent) => {
            if (closed) return;
            if (!('reset' in event)) state.changes = [...state.changes, changeText(event.event)];
            render();
            void refresh();
          },
          (failure) => {
            if (closed) return;
            // The end of the feed is final. `not_running` is the team having stopped: the run says what is true now.
            stopFeed = undefined;
            if (failure.code === 'not_running') {
              setUp(false);
              void readRun();
            } else show(`${failure.code}: ${failure.message}`);
          },
        );
  const setUp = (up: boolean): void => {
    if (state.up === up) return;
    state.up = up;
    if (up) {
      stopFeed = openFeed();
      void refresh();
    } else {
      stopFeed?.();
      stopFeed = undefined;
      state.counters = [];
    }
  };

  /** The first read of the run that is answered: what the daemon was not able to send is found again once. */
  let restored = false;
  /** Reads the run: the prompts the daemon holds and whether the team is up. Of two reads in flight the later is used. */
  let reads = 0;
  const readRun = async (): Promise<void> => {
    reads += 1;
    const mine = reads;
    const run = await host.run();
    if (closed || mine !== reads) return;
    if (!run.ok) {
      show(refusalText(run));
      return;
    }
    const prompts = run.run.prompts ?? [];
    state.held = prompts.filter((each) => each.state === 'held');
    // A prompt the daemon could not send comes back once, into a box that is empty, with its reason: the same text sent
    // again goes under the same key.
    const lost = prompts.filter((each) => each.state === 'not_sent').at(-1);
    if (!restored && lost !== undefined && prompt.value === '' && !state.busy && state.attempt === undefined) {
      state.attempt = { key: lost.key, text: lost.text };
      prompt.value = lost.text;
      state.problem = lost.detail ?? 'the prompt was not sent';
    }
    restored = true;
    setUp(run.run.up);
    render();
  };

  /** The prompt: sent with `start: true`, so a stopped team is started, and each step of the start is shown. */
  const sendPrompt = async (): Promise<void> => {
    const words = prompt.value;
    if (state.busy || words.trim() === '') return;
    const attempt =
      state.attempt?.text === words ? state.attempt : { key: `counter-prompt-${crypto.randomUUID()}`, text: words };
    state.attempt = attempt;
    state.busy = true;
    state.steps = [];
    render();
    try {
      const done = await host.say(words, undefined, {
        thread: 'counter',
        key: attempt.key,
        start: true,
        onStart: (step) => {
          state.steps = [...state.steps, `${step.member}: ${step.phase}`];
          render();
        },
      });
      if (done.ok) {
        state.attempt = undefined;
        // The person may have typed since: the box is emptied only if it holds what the daemon took.
        if (prompt.value === words) prompt.value = '';
        state.problem = '';
      } else state.problem = refusalText(done);
    } finally {
      state.busy = false;
      render();
    }
    await readRun();
  };

  send.addEventListener('click', () => {
    void sendPrompt();
  });

  // The channel: a message to the person is a reply, once; anything that can change the run reads it again.
  const stopWatching = host.watch((event) => {
    if (closed) return;
    if (event.type === 'error') show(`${event.reason}: ${event.detail}`);
    else if (event.type === 'message') {
      const message: MessageEvent = event;
      // A message of the channel's history says nothing new of the run.
      if (!message.history) void readRun();
      if (message.kind === 'output' && message.to === host.user) {
        state.replies = new Map(state.replies).set(message.id, message.text);
        render();
      }
    } else if (event.type === 'agent_joined' || event.type === 'agent_left' || event.type === 'gap') void readRun();
  });

  // A tab that was hidden may have missed what the channel said while it was: the run is read when it is seen again.
  const seen = (): void => {
    if (!document.hidden) void readRun();
  };
  document.addEventListener('visibilitychange', seen);

  void readRun();

  return (): void => {
    closed = true;
    document.removeEventListener('visibilitychange', seen);
    stopWatching();
    stopFeed?.();
    root.classList.toggle(APP_CLASS, false);
    section.remove();
  };
};
