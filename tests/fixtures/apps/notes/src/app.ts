// TEST-ONLY, never shipped: Notes' page (docs/plans/chat.md, step 12). It uses the page contract alone: the host it is
// mounted with, and nothing else of the harness. A person sends a message (it starts the team when it is stopped, and the
// steps of the start are shown while they happen), reads the answer, and saves, opens, filters, lists and removes notes
// through `host.api.request`, with the saves and removals of their notes shown as `host.api.stream` tells them.
//
// The controls are named for a person and a browser test alike: "Message" and "Send message"; "Note key", "Note text" and
// "Note tag" with "Save note"; "Filter by tag" with "Apply filter"; "Open <key>" and "Remove <key>" on each note. The only
// things it imports are types, which are erased, so the file stands alone as a bundle's entry.

import type {
  ApiFailure,
  ApiStreamEvent,
  ApplicationHost,
  Done,
  MessageEvent,
  Mount,
} from '../../../../../src/app-kit/contract.js';

/** One note, as the API answers it. */
interface Note {
  readonly key: string;
  readonly text: string;
  readonly tag?: string;
  readonly revision: number;
}

function isNote(value: unknown): value is Note {
  if (typeof value !== 'object' || value === null) return false;
  const note = value as Partial<Record<keyof Note, unknown>>;
  return typeof note.key === 'string' && typeof note.text === 'string' && typeof note.revision === 'number';
}

/** The notes in an answer to `GET /notes`, or none when the answer is anything else. */
function notesIn(body: unknown): readonly Note[] {
  if (typeof body !== 'object' || body === null) return [];
  const listed = (body as { readonly notes?: unknown }).notes;
  return Array.isArray(listed) ? (listed as unknown[]).filter(isNote) : [];
}

/** The tags in an answer to `GET /tags`, as "tag (count)". */
function tagsIn(body: unknown): readonly string[] {
  if (typeof body !== 'object' || body === null) return [];
  const listed = (body as { readonly tags?: unknown }).tags;
  if (!Array.isArray(listed)) return [];
  return (listed as { readonly tag?: unknown; readonly count?: unknown }[]).map(
    (each) => `${String(each.tag)} (${String(each.count)})`,
  );
}

const TEXT_ROWS = 3;
const PROMPT_ROWS = 2;
const KEY_MAX = 32;
const TAG_MAX = 20;
const OK = 200;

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

function button(label: string, text: string, onClick: () => void): HTMLButtonElement {
  const made = element('button', { type: 'button', textContent: text });
  made.setAttribute('aria-label', label);
  made.addEventListener('click', onClick);
  return made;
}

/** A label, its field, the pair in one row, the field named for a person and a browser test alike. */
function labelled(id: string, text: string, field: HTMLInputElement | HTMLTextAreaElement): HTMLElement[] {
  field.id = id;
  return [element('label', { htmlFor: id, textContent: text }), field];
}

/** What a refusal says, for a person: the application's own words when it gave a failure, else the host's detail. */
function refusalText(refusal: Exclude<Done<object>, { readonly ok: true }>): string {
  const failure: ApiFailure | undefined = 'failure' in refusal ? refusal.failure : undefined;
  return failure === undefined ? refusal.detail : `${failure.code}: ${failure.message}`;
}

function feedText(event: unknown): string {
  const told = event as { readonly op?: unknown; readonly key?: unknown; readonly tag?: unknown };
  const tag = typeof told.tag === 'string' ? ` #${told.tag}` : '';
  return `${String(told.op)} ${String(told.key)}${tag}`;
}

export const mount: Mount = (root: HTMLElement, host: ApplicationHost): (() => void) => {
  const api = host.api;
  const section = element('section', { className: 'notes-page' });

  const message = element('textarea', { rows: PROMPT_ROWS });
  const send = element('button', { type: 'button', textContent: 'Send message' });
  const steps = element('ol', { className: 'notes-steps' });
  steps.setAttribute('aria-label', 'Start steps');
  const answer = element('p', { className: 'notes-answer' });
  answer.setAttribute('role', 'status');
  answer.setAttribute('aria-label', 'Answer');

  const keyInput = element('input', { type: 'text', maxLength: KEY_MAX });
  const textInput = element('textarea', { rows: TEXT_ROWS });
  const tagInput = element('input', { type: 'text', maxLength: TAG_MAX });
  const save = element('button', { type: 'button', textContent: 'Save note' });
  const filterInput = element('input', { type: 'text', maxLength: TAG_MAX });
  const filter = element('button', { type: 'button', textContent: 'Apply filter' });
  const list = element('ul', { className: 'notes-list' });
  list.setAttribute('aria-label', 'Saved notes');
  const tags = element('ul', { className: 'notes-tags' });
  tags.setAttribute('aria-label', 'Tags');
  const problem = element('p', { className: 'notes-problem' });
  problem.setAttribute('role', 'alert');
  const feed = element('ol', { className: 'notes-feed' });
  feed.setAttribute('aria-label', 'Feed');

  section.append(
    element('h2', { textContent: 'Message' }),
    ...labelled('notes-message', 'Message', message),
    send,
    steps,
    answer,
    element('h2', { textContent: 'Notes' }),
    ...labelled('notes-key', 'Note key', keyInput),
    ...labelled('notes-text', 'Note text', textInput),
    ...labelled('notes-tag', 'Note tag', tagInput),
    save,
    problem,
    ...labelled('notes-filter', 'Filter by tag', filterInput),
    filter,
    list,
    element('h2', { textContent: 'Tags' }),
    tags,
    element('h2', { textContent: 'Feed' }),
    feed,
  );
  root.append(section);

  let closed = false;
  /** The revision of the note the person opened, which a save over that key names. */
  let opened: { readonly key: string; readonly revision: number } | undefined;

  const show = (text: string): void => {
    problem.textContent = text;
  };

  /**
   * One call of the API: its answer, or the refusal shown and none. A call that succeeds takes nothing away: a refusal shown
   * stays until the person's next action succeeds ({@link act}), so the reads that follow it (the list and the tags, again)
   * do not hide it before it can be read.
   */
  const call = async (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: { readonly query?: Readonly<Record<string, string>>; readonly body?: unknown } = {},
  ): Promise<{ readonly status: number; readonly body: unknown } | undefined> => {
    if (api === undefined) {
      show('this host has no api');
      return undefined;
    }
    const result = await api.request(method, path, options);
    if (!result.ok) {
      show(refusalText(result));
      return undefined;
    }
    if (result.status !== OK) {
      const failure = result.body as { readonly code?: unknown; readonly message?: unknown };
      show(`${String(failure.code)}: ${String(failure.message)}`);
      return undefined;
    }
    return result;
  };

  /** One call the person made: as {@link call}, and the refusal shown before it is taken away when it succeeds. */
  const act = async (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: { readonly query?: Readonly<Record<string, string>>; readonly body?: unknown } = {},
  ): Promise<{ readonly status: number; readonly body: unknown } | undefined> => {
    const result = await call(method, path, options);
    if (result !== undefined) show('');
    return result;
  };

  /** A note's own path: its key made safe for a path, so that a key holding `/`, `?` or `#` is a key and no other route. */
  const pathOf = (key: string): string => `/notes/${encodeURIComponent(key)}`;

  const draw = (notes: readonly Note[]): void => {
    list.replaceChildren(
      ...notes.map((note) => {
        const item = element('li', { className: 'notes-item' });
        item.setAttribute('data-note-key', note.key);
        const tag = note.tag === undefined ? '' : ` #${note.tag}`;
        item.append(
          element('span', { className: 'notes-text', textContent: `${note.key}: ${note.text}${tag}` }),
          button(`Open ${note.key}`, 'Open', () => {
            void open(note.key);
          }),
          button(`Remove ${note.key}`, 'Remove', () => {
            void remove(note.key);
          }),
        );
        return item;
      }),
    );
  };

  /**
   * The list as the application keeps it now, of the tag in the filter when it holds one, and the tags beside it. Whether
   * both were read: a refresh the person asked for is an action that succeeded when they were.
   */
  const refresh = async (): Promise<boolean> => {
    const tag = filterInput.value;
    const listed = await call('GET', '/notes', tag === '' ? {} : { query: { tag } });
    if (listed !== undefined && !closed) draw(notesIn(listed.body));
    const counted = await call('GET', '/tags');
    if (counted !== undefined && !closed)
      tags.replaceChildren(...tagsIn(counted.body).map((text) => element('li', { textContent: text })));
    return listed !== undefined && counted !== undefined;
  };

  const open = async (key: string): Promise<void> => {
    const found = await act('GET', pathOf(key));
    if (found === undefined || closed || !isNote(found.body)) return;
    keyInput.value = found.body.key;
    textInput.value = found.body.text;
    tagInput.value = found.body.tag ?? '';
    opened = { key: found.body.key, revision: found.body.revision };
  };

  const remove = async (key: string): Promise<void> => {
    await act('DELETE', pathOf(key));
    await refresh();
  };

  save.addEventListener('click', () => {
    const key = keyInput.value;
    const tag = tagInput.value;
    const seen = opened?.key === key ? opened.revision : undefined;
    void (async () => {
      const saved = await act('POST', pathOf(key), {
        body: {
          text: textInput.value,
          ...(tag === '' ? {} : { tag }),
          ...(seen === undefined ? {} : { revision: seen }),
        },
      });
      if (saved !== undefined) {
        keyInput.value = '';
        textInput.value = '';
        tagInput.value = '';
        opened = undefined;
      }
      await refresh();
    })();
  });

  filter.addEventListener('click', () => {
    void (async () => {
      if (await refresh()) show('');
    })();
  });

  /** The message: sent with `start: true`, so a stopped team is started, and each step of the start is shown. */
  const sendMessage = async (text: string): Promise<void> => {
    steps.replaceChildren();
    answer.textContent = '';
    const done = await host.say(text, undefined, {
      thread: 'notes',
      key: `notes-message-${crypto.randomUUID()}`,
      start: true,
      onStart: (step) => {
        steps.append(element('li', { textContent: `${step.member}: ${step.phase}` }));
      },
    });
    show(done.ok ? '' : refusalText(done));
  };

  send.addEventListener('click', () => {
    void sendMessage(message.value);
  });

  const stopWatching = host.watch((event) => {
    if (closed || event.type !== 'message') return;
    const heard: MessageEvent = event;
    if (heard.kind !== 'output' || heard.history || heard.to !== host.user) return;
    answer.textContent = heard.text;
  });

  const stopStream =
    api === undefined
      ? () => undefined
      : api.stream(
          '/notes-feed',
          {},
          (event: ApiStreamEvent) => {
            if (closed) return;
            if ('reset' in event) {
              void refresh();
              return;
            }
            feed.append(element('li', { textContent: feedText(event.event) }));
            void refresh();
          },
          (failure) => {
            show(`${failure.code}: ${failure.message}`);
          },
        );

  void refresh();

  return (): void => {
    closed = true;
    stopWatching();
    stopStream();
    section.remove();
  };
};
