// The Image Generation page on a channel whose history still arrives (docs/plans/archive/applications.md, Version 1, R65 and
// R72 as amended 2026-12-11; found 2026-12-11 by the website's stage suite): a person opens the page, sends within a
// few seconds, and their answer comes while older messages still do, as the website's relay sends them (a live event
// ahead of every waiting message of the history). In every order of arrival each view must show the newest request, not
// the last to arrive. The fake DOM of tests/fixtures/apps/app-dom.ts; the fixture generation as the history.

import { describe, expect, it } from 'vitest';

import type { ApplicationHost, MessageEvent, RunEvent } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { mountImageGeneration } from '../../modules/app_image_generation/src/app.js';
import { AppWindow, asHtml, type AppElement } from '../fixtures/apps/app-dom.js';
import { B1E_PNG, GENERATION, REPLY_TEXT, RUN_UP, USER, asHistory } from '../fixtures/apps/generation.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

const HISTORY = asHistory(GENERATION);

/** A live message of the person's new request, an hour after the history's. */
const live = (id: string, from: string, to: string, at: number, more: Partial<MessageEvent> = {}): MessageEvent => ({
  type: 'message',
  id,
  from,
  to,
  kind: 'internal',
  text: id,
  at: new Date(Date.UTC(2026, 11, 3, 16, 0, at)).toISOString(),
  conversation: 'm-0101',
  user: USER,
  asks: false,
  files: [],
  history: false,
  ...more,
});
const ASKED = live('m-0101', USER, 'director-1', 0, { kind: 'input', text: 'a red cup' });
const STEP = live('m-0102', 'director-1', 'writer-1', 1);
const REPLY = live('m-0108', 'director-1', USER, 9, { kind: 'output', text: REPLY_TEXT, files: [B1E_PNG] });

interface Page {
  readonly win: AppWindow;
  readonly root: AppElement;
  readonly emit: (events: readonly RunEvent[]) => void;
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function open(): Promise<Page> {
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const listeners: ((event: RunEvent) => void)[] = [];
  const ok = (): Promise<{ readonly ok: true }> => Promise.resolve({ ok: true });
  const host: ApplicationHost = {
    contract: { major: 1, minor: 3 },
    capabilities: CAPABILITIES,
    place: 'website',
    attachMaxBytes: Infinity,
    user: USER,
    run: () => Promise.resolve({ ok: true, run: RUN_UP }),
    launch: () => Promise.resolve({ ok: true, run: RUN_UP }),
    agree: ok,
    watch: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
    say: ok,
    stop: ok,
    attach: () => Promise.resolve({ ok: false, reason: 'refused', detail: 'not here' }),
    show: () => Promise.resolve('shown'),
  };
  mount(asHtml(root), host);
  await settle();
  return {
    win,
    root,
    emit: (events) => {
      events.forEach((event) => {
        listeners.forEach((listener) => {
          listener(event);
        });
      });
    },
  };
}

const view = (root: AppElement, name: string): AppElement => {
  const found = root.byTag('section').find((s) => s.getAttribute('data-view') === name);
  if (found === undefined) throw new Error(`no view ${name}`);
  return found;
};
/** A view's past images, in order, by each tile's name. */
const past = (root: AppElement, name: string): readonly (string | undefined)[] =>
  view(root, name)
    .byClass('hist')
    .map((tile) => tile.byTag('img')[0]?.getAttribute('alt') ?? undefined);
/** What Results shows: its title, the prompt, the picture, and the earlier ones. */
const results = (root: AppElement): readonly unknown[] => {
  const result = view(root, 'result');
  return [
    result.hidden,
    result.byTag('h1')[0]?.textContent,
    result.byClass('req-text').map((line) => line.textContent),
    result.byClass('res')[0]?.byTag('img')[0]?.getAttribute('alt'),
    past(root, 'result'),
  ];
};
const RED_CUP = [false, 'a red cup', ['', 'a red cup'], 'b1e.png', ['b1.png']];

describe('a request sent while the history still arrives', () => {
  it('Results shows the person’s own answer, and New its picture first, however many older messages come after it', async () => {
    const shown: unknown[] = [];
    for (let before = 0; before <= HISTORY.length; before += 1)
      for (let between = 0; before + between <= HISTORY.length; between += 1) {
        const page = await open();
        page.emit(HISTORY.slice(0, before));
        page.emit([ASKED]);
        page.emit(HISTORY.slice(before, before + between));
        page.emit([REPLY]);
        expect([page.win.location.hash, results(page.root)[1]]).toEqual(['#result', 'a red cup']);
        page.emit(HISTORY.slice(before + between));
        await settle();
        expect(page.win.location.hash).toBe('#result');
        shown.push(results(page.root));
        page.win.go('#home');
        expect(past(page.root, 'home')).toEqual(['b1e.png', 'b1.png']);
      }
    expect(shown).toEqual(Array.from({ length: 45 }, () => RED_CUP));
  });

  it('Running shows the person’s own request and its steps while the rest of the history comes', async () => {
    for (let before = 0; before <= HISTORY.length; before += 1) {
      const page = await open();
      page.emit([...HISTORY.slice(0, before), ASKED, STEP]);
      expect(page.win.location.hash).toBe('#run');
      HISTORY.slice(before).forEach((message) => {
        page.emit([message]);
        const run = view(page.root, 'run');
        expect([
          page.win.location.hash,
          run.byTag('h1')[0]?.textContent,
          run.byClass('job')[0]?.textContent,
          run.byClass('step-bar').map((bar) => bar.getAttribute('aria-label')),
          run
            .byTag('li')
            .map((row) => row.textContent.split(',')[0])
            .slice(0, 2),
        ]).toEqual([
          '#run',
          'a red cup',
          'running',
          ['Write, running'],
          ['director Waiting for the team', 'analyst Idle'],
        ]);
      });
    }
  });

  it('after a reconnect, the replayed history beside new events leaves the newest request on Results', async () => {
    const page = await open();
    page.emit([...HISTORY, { type: 'gap' }, ASKED, ...HISTORY.slice(0, 4), REPLY, ...HISTORY.slice(4)]);
    await settle();
    expect(results(page.root)).toEqual(RED_CUP);
    // A request the gap hid whole, replayed after a newer one was sent and answered live, is an earlier picture.
    const hidden = await open();
    hidden.emit([{ type: 'gap' }, ASKED, REPLY, ...HISTORY]);
    await settle();
    expect(results(hidden.root)).toEqual(RED_CUP);
  });
});
