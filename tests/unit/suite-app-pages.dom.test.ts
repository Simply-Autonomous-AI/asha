// The pages of the two test-only applications (tests/fixtures/apps/counter, tests/fixtures/apps/notes; docs/plans/chat.md,
// step 12, R37) mounted on a host that answers from a script, on the apps' fake DOM (tests/fixtures/apps/app-dom.ts). The
// browser test of step 12b reads these pages in a real browser; what is held here is what it would otherwise find by
// chance: a refusal stays on the page until the person's next action succeeds, and a refresh that follows a refused call, or
// a change the stream tells, does not clear it. Chat's page is written from these (R37), so the pattern must be right in
// them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiStreamEvent, ApplicationHost, Done } from '../../src/app-kit/contract.js';
import { AppElement, AppWindow, asHtml } from '../fixtures/apps/app-dom.js';
import { mount as mountCounter } from '../fixtures/apps/counter/src/app.js';
import { mount as mountNotes } from '../fixtures/apps/notes/src/app.js';

type Answer = Done<{ readonly status: number; readonly body: unknown }>;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

/** The application's own answer, whatever its status: a success of the call, as the host's contract has it. */
const answered = (status: number, body: unknown): Answer => ({ ok: true, status, body });
const ok = (body: unknown): Answer => answered(200, body);
/** The application refusing, in its own words. */
const refused = (status: number, code: string, message: string): Answer =>
  answered(status, { code, message, retryable: false });
/** The host refusing a call of the server's, with its failure. */
const failed = (code: string, message: string): Answer => ({
  ok: false,
  reason: 'refused',
  detail: `${code} detail`,
  failure: { code, message, retryable: false },
});

/** A host that answers the page's API calls from `respond`, records them, and lets a test tell the page of a change. */
class ScriptedHost {
  readonly calls: Call[] = [];
  readonly told: ((event: ApiStreamEvent) => void)[] = [];
  respond: (call: Call) => Answer = () => ok({});

  readonly host = {
    contract: { major: 1, minor: 5 },
    capabilities: [],
    place: 'local',
    user: 'ann',
    attachMaxBytes: Infinity,
    run: () => Promise.resolve({ ok: true, run: { up: true, prompts: [] } }),
    watch: () => () => undefined,
    say: () => Promise.resolve({ ok: true }),
    api: {
      request: (method: string, path: string, options: Omit<Call, 'method' | 'path'> = {}): Promise<Answer> => {
        const call: Call = { method, path, ...options };
        this.calls.push(call);
        return Promise.resolve(this.respond(call));
      },
      stream: (_path: string, _options: object, onEvent: (event: ApiStreamEvent) => void): (() => void) => {
        this.told.push(onEvent);
        return () => undefined;
      },
    },
  } as unknown as ApplicationHost;

  /** The calls so far, as `METHOD /path`, with a query as `?tag=x`. */
  seen(): string[] {
    return this.calls.map((call) => {
      const query = call.query === undefined ? '' : `?${new URLSearchParams(call.query).toString()}`;
      return `${call.method} ${call.path}${query}`;
    });
  }

  /** The application tells the page of a change. */
  tell(event: unknown): void {
    for (const listener of this.told) listener({ at: '1', event });
  }
}

/** Lets every settled promise run its continuation. */
const TURNS = 20;
const settle = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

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

interface Page {
  readonly root: AppElement;
  readonly scripted: ScriptedHost;
}

async function open(mount: typeof mountCounter, respond: (call: Call) => Answer): Promise<Page> {
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const scripted = new ScriptedHost();
  scripted.respond = respond;
  unmount = mount(asHtml(root), scripted.host);
  await settle();
  return { root, scripted };
}

const buttonLabelled = (root: AppElement, label: string): AppElement => {
  const found = root.byTag('button').find((b) => b.getAttribute('aria-label') === label || b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};

/** The field a label names, by the `for` the label carries and the `id` the field was given. */
const fieldLabelled = (root: AppElement, label: string): AppElement => {
  const text = root.byTag('label').find((l) => l.textContent === label);
  if (text === undefined) throw new Error(`no label "${label}"`);
  const target: unknown = Reflect.get(text, 'htmlFor');
  const found = root
    .byTag('input')
    .concat(root.byTag('textarea'))
    .find((d) => Reflect.get(d, 'id') === target);
  if (found === undefined) throw new Error(`no field labelled "${label}"`);
  return found;
};

const problemOf = (root: AppElement): string => {
  const found = root.descendants().find((d) => d.getAttribute('role') === 'alert');
  if (found === undefined) throw new Error('no alert region');
  return found.textContent;
};

const click = async (button: AppElement): Promise<void> => {
  button.click();
  await settle();
};

describe("Counter's page", () => {
  const counters = [{ id: 'c1', name: 'alpha', count: 0 }];
  /** The application: it refuses a counter made while `refuseCreate` stands, and answers every other call. */
  const application =
    (state: { refuseCreate: boolean; failChange: boolean }) =>
    (call: Call): Answer => {
      if (call.method === 'GET') return ok({ counters });
      if (call.method === 'POST')
        return state.refuseCreate ? refused(409, 'name_taken', 'a counter has that name') : ok(counters[0]);
      return state.failChange ? failed('agent_left', 'the agent left') : ok(counters[0]);
    };

  it('keeps a refusal on the page through the refresh that follows it and through a change the stream tells, until the next action succeeds', async () => {
    const state = { refuseCreate: true, failChange: true };
    const { root, scripted } = await open(mountCounter, application(state));
    expect(problemOf(root)).toBe('');

    // A refused create: the page reads the list again, and the list's answer does not take the refusal away.
    fieldLabelled(root, 'New counter name').value = 'alpha';
    await click(buttonLabelled(root, 'Create counter'));
    expect(scripted.seen().slice(-2)).toEqual(['POST /counters', 'GET /counters']);
    expect(problemOf(root)).toBe('name_taken: a counter has that name');

    // A change the stream tells is a refresh of the list, and takes nothing away.
    const before = scripted.calls.length;
    scripted.tell({ kind: 'changed', id: 'c1', name: 'alpha', count: 1 });
    await settle();
    expect(scripted.seen().slice(before)).toEqual(['GET /counters']);
    expect(problemOf(root)).toBe('name_taken: a counter has that name');

    // A call the host refused: its failure replaces the one shown, and stays through the refresh as well.
    await click(buttonLabelled(root, 'Add 1 to alpha'));
    expect(problemOf(root)).toBe('agent_left: the agent left');

    // The next action that succeeds takes it away.
    state.refuseCreate = false;
    state.failChange = false;
    await click(buttonLabelled(root, 'Subtract 1 from alpha'));
    expect(problemOf(root)).toBe('');
  });

  it('does not clear a refusal at the start of the next action, but when that action succeeds', async () => {
    const state = { refuseCreate: true, failChange: false };
    const { root, scripted } = await open(mountCounter, application(state));
    fieldLabelled(root, 'New counter name').value = 'alpha';
    await click(buttonLabelled(root, 'Create counter'));
    expect(problemOf(root)).toBe('name_taken: a counter has that name');
    // The next action is held in its call: until it is answered, the refusal is still the page's.
    const held = Promise.withResolvers<Answer>();
    (scripted.host.api as unknown as { request: () => Promise<Answer> }).request = () => held.promise;
    buttonLabelled(root, 'Add 1 to alpha').click();
    await settle();
    expect(problemOf(root)).toBe('name_taken: a counter has that name');
    held.resolve(ok(counters[0]));
    await settle();
    expect(problemOf(root)).toBe('');
  });
});

describe("Notes' page", () => {
  const notes = [{ key: 'alpha', text: 'first', revision: 1 }];
  const application =
    (state: { refuseSave: boolean; refuseRemove: boolean; listed?: readonly object[] }) =>
    (call: Call): Answer => {
      if (call.method === 'GET' && call.path === '/tags') return ok({ tags: [] });
      if (call.method === 'GET' && call.path === '/notes') return ok({ notes: state.listed ?? notes });
      if (call.method === 'GET') return ok(notes[0]);
      if (call.method === 'POST')
        return state.refuseSave
          ? refused(409, 'stale_revision', 'the note changed')
          : ok({ note: notes[0], created: false });
      return state.refuseRemove ? refused(404, 'unknown_note', 'no such note') : ok({ removed: true });
    };

  it('keeps a refusal on the page through the refresh that follows it and through a change the stream tells, until the next action succeeds', async () => {
    const state = { refuseSave: true, refuseRemove: true };
    const { root, scripted } = await open(mountNotes, application(state));
    expect(problemOf(root)).toBe('');

    fieldLabelled(root, 'Note key').value = 'alpha';
    fieldLabelled(root, 'Note text').value = 'second';
    await click(buttonLabelled(root, 'Save note'));
    expect(scripted.seen().slice(-3)).toEqual(['POST /notes/alpha', 'GET /notes', 'GET /tags']);
    expect(problemOf(root)).toBe('stale_revision: the note changed');

    const before = scripted.calls.length;
    scripted.tell({ op: 'saved', key: 'beta' });
    await settle();
    expect(scripted.seen().slice(before)).toEqual(['GET /notes', 'GET /tags']);
    expect(problemOf(root)).toBe('stale_revision: the note changed');

    await click(buttonLabelled(root, 'Remove alpha'));
    expect(problemOf(root)).toBe('unknown_note: no such note');

    state.refuseSave = false;
    state.refuseRemove = false;
    await click(buttonLabelled(root, 'Save note'));
    expect(problemOf(root)).toBe('');
  });

  it('clears the refusal when a note is opened or the filter is applied and the call succeeds, and keeps it when it does not', async () => {
    const state = { refuseSave: true, refuseRemove: true };
    const { root } = await open(mountNotes, application(state));
    fieldLabelled(root, 'Note key').value = 'alpha';
    await click(buttonLabelled(root, 'Save note'));
    expect(problemOf(root)).toBe('stale_revision: the note changed');
    await click(buttonLabelled(root, 'Open alpha'));
    expect(problemOf(root)).toBe('');
    await click(buttonLabelled(root, 'Remove alpha'));
    expect(problemOf(root)).toBe('unknown_note: no such note');
    await click(buttonLabelled(root, 'Apply filter'));
    expect(problemOf(root)).toBe('');
  });

  it('names a note in a path by its key made safe for a path, so that a key never reaches another route', async () => {
    const odd = 'a/b?c#d e';
    const state = { refuseSave: false, refuseRemove: false, listed: [{ key: odd, text: 'odd', revision: 1 }] };
    const { root, scripted } = await open(mountNotes, application(state));
    await click(buttonLabelled(root, `Open ${odd}`));
    await click(buttonLabelled(root, `Remove ${odd}`));
    fieldLabelled(root, 'Note key').value = odd;
    await click(buttonLabelled(root, 'Save note'));
    const safe = encodeURIComponent(odd);
    expect(
      scripted
        .seen()
        .filter((line) => !line.startsWith('GET /notes?') && line !== 'GET /notes' && line !== 'GET /tags'),
    ).toEqual([`GET /notes/${safe}`, `DELETE /notes/${safe}`, `POST /notes/${safe}`]);
  });
});
