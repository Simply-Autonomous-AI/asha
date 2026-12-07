// The Running view on the apps' fake DOM (docs/plans/low-text-round.md R1 (f) to (i), R2; A3): the timeline as the
// one progress picture, a bar a step pressed for the drawer and kept in place through a redraw, and the headline's one
// title and one time. The view is made with the page's own context parts (sender.ts, dom.ts) and fed the reducer's
// model of the studio's run (tests/fixtures/apps/studio-run.ts) or the page tests' generation, cut where each case
// says. No jsdom: tests/fixtures/apps/app-dom.ts.

import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent, RunState } from '../../src/app-kit/contract.js';
import { whenPill, type PageContext, type View } from '../../modules/app_image_generation/src/dom.js';
import { createRun, type RunView } from '../../modules/app_image_generation/src/run.js';
import { clockWords, senderWords } from '../../modules/app_image_generation/src/sender.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppElement, AppWindow, asFake } from '../fixtures/apps/app-dom.js';
import { USER } from '../fixtures/apps/generation.js';
import { ARTIST_GENERATION, ARTIST_RUN_UP, ARTIST_UNTIL_MID_GENERATE } from '../fixtures/apps/generation-artist.js';
import { STUDIO_CHAT, STUDIO_LOCAL, STUDIO_RUN, STUDIO_RUNG, STUDIO_USER } from '../fixtures/apps/studio-run.js';

/** The analyst's answer in the studio run, and the request's title. */
const ANALYST_ANSWER = 'efeeeac7647a94dd';
const STUDIO_TITLE = 'a lighthouse at dusk';

interface Rig {
  readonly win: AppWindow;
  readonly view: AppElement;
  readonly run: RunView;
  /** Every view the page was sent to, in order. */
  readonly went: View[];
  /** Folds these events and draws the view from the model. */
  readonly feed: (events: readonly RunEvent[]) => ActivityModel;
}

/** The view on a page of `user`'s whose own requests were sent from it (`here`), read in UTC. */
function rig(state: RunState, user: string, here = true): Rig {
  const win = new AppWindow();
  const doc = win.document.asDocument();
  const went: View[] = [];
  const unused = (): never => {
    throw new Error('the Running view asks the page for nothing but a picture, a time and a view');
  };
  const sender: PageContext['sender'] = (request) => senderWords(request, user, here, 0);
  const ctx: PageContext = {
    doc,
    can: () => true,
    picture: () => doc.createElement('div'),
    download: unused,
    said: unused,
    zoom: unused,
    go: (view) => {
      went.push(view);
    },
    sender,
    clock: (request) => {
      const words = clockWords(request.at, 0);
      return words === '' ? null : whenPill(doc, request.at, words, sender(request));
    },
    who: unused,
    edit: unused,
    share: unused,
  };
  const run = createRun(ctx);
  const view = asFake(run.element);
  win.document.body.append(view);
  let model = initialModel(state, user);
  run.update(model);
  return {
    win,
    view,
    run,
    went,
    feed: (events) => {
      model = reduceAll(model, events);
      run.update(model);
      return model;
    },
  };
}

/** The studio run's events up to and including the first that `last` picks, and those after it. */
function cut(last: (event: RunEvent) => boolean): readonly [readonly RunEvent[], readonly RunEvent[]] {
  const at = STUDIO_LOCAL.findIndex(last);
  if (at === -1) throw new Error('no such event in the studio run');
  return [STUDIO_LOCAL.slice(0, at + 1), STUDIO_LOCAL.slice(at + 1)];
}
const message =
  (id: string) =>
  (event: RunEvent): boolean =>
    event.type === 'message' && event.id === id;

const bars = (view: AppElement): AppElement[] => view.byClass('step-bar');
const barNames = (view: AppElement): readonly (string | null)[] => bars(view).map((b) => b.getAttribute('aria-label'));
const one = (found: AppElement | undefined, what: string): AppElement => {
  if (found === undefined) throw new Error(`no ${what}`);
  return found;
};
const drawer = (view: AppElement): AppElement => one(view.byClass('drawer')[0], 'drawer');
/** An element's children as tag and class. */
const kids = (node: AppElement): readonly (readonly [string, string])[] =>
  node.children.map((child) => [child.tagName, child.className]);

/** Ten events that belong to no step of the request: what a page hears after, or beside, a run. */
const LATER: readonly RunEvent[] = [
  { type: 'agent_joined', agent: 'critic-2' },
  { type: 'model_start', handle: 'critic-2', call: 'late-1', model: STUDIO_CHAT },
  { type: 'model_done', handle: 'critic-2', call: 'late-1', outcome: 'ok', model: STUDIO_CHAT },
  { type: 'agent_joined', agent: 'writer-2' },
  { type: 'model_start', handle: 'writer-2', call: 'late-2', model: STUDIO_CHAT },
  { type: 'model_done', handle: 'writer-2', call: 'late-2', outcome: 'ok', model: STUDIO_CHAT },
  { type: 'agent_joined', agent: 'analyst-2' },
  { type: 'model_start', handle: 'analyst-2', call: 'late-3', model: STUDIO_CHAT },
  { type: 'model_done', handle: 'analyst-2', call: 'late-3', outcome: 'ok', model: STUDIO_CHAT },
  { type: 'error', reason: 'refused', detail: 'late' },
];
const TEN = 10;
/** The team's members, a lane each. */
const MEMBERS = 5;

describe('the Running view: the timeline is the one progress picture (low-text-round R1, A3)', () => {
  it('holds the headline, the timeline, the drawer and the screen reader’s list, and no board', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    feed(STUDIO_LOCAL);
    expect(kids(view)).toEqual([
      ['DIV', 'headline'],
      ['DIV', 'sheet timeline'],
      ['DIV', 'drawer sheet'],
      ['DIV', 'sheet asha-sr'],
    ]);
    const gone = ['board', 'col', 'col-meter', 'cards', 'unit', 'u-top', 'u-by', 'u-bar', 'lane-bar', 'req-by'];
    expect(gone.filter((name) => view.byClass(name).length > 0)).toEqual([]);
    // The one splitter left is the drawer's own, between its messages and its outputs.
    expect(view.byClass('asha-split').map((s) => s.parentNode)).toEqual([view.byClass('drawer-body')[0]]);
    expect(view.byTag('h3')).toEqual([]);
  });

  it('names the timeline "Who worked when" for a screen reader alone: a region, not a stop of the Tab key', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    feed(STUDIO_LOCAL);
    const sheet = one(view.byClass('timeline')[0], 'timeline');
    expect(kids(sheet)).toEqual([
      ['H2', 'asha-sr'],
      ['DIV', 'lanes'],
    ]);
    const heading = one(sheet.byTag('h2')[0], 'heading');
    const lanes = one(sheet.byClass('lanes')[0], 'lanes');
    expect([heading.textContent, heading.getAttribute('id')]).toEqual(['Who worked when', 'asha-lanes-title']);
    expect([lanes.getAttribute('role'), lanes.getAttribute('aria-labelledby'), lanes.getAttribute('tabindex')]).toEqual(
      ['region', 'asha-lanes-title', null],
    );
  });

  it('hides the timeline with nothing asked, and shows it with a lane a member once something is', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    const sheet = one(view.byClass('timeline')[0], 'timeline');
    expect([sheet.hidden, view.byClass('lane').length]).toEqual([true, 0]);
    feed(STUDIO_LOCAL.slice(0, 1));
    expect(sheet.hidden).toBe(false);
    // A lane: the member's colour dot and its name, then its track; no bar before a consult.
    expect(view.byClass('lane').map((lane) => kids(lane))).toEqual(
      Array.from({ length: MEMBERS }, () => [
        ['SPAN', 'lane-name'],
        ['DIV', 'lane-track'],
      ]),
    );
    expect(
      view
        .byClass('lane-name')
        .map((name) => [kids(name), name.textContent, name.byClass('agent-dot')[0]?.style.getPropertyValue('--c')]),
    ).toEqual(
      [
        ['analyst', '#a678ff'],
        ['writer', '#ff5fa2'],
        ['artist', '#22d3ee'],
        ['critic', '#3ddc97'],
        ['director', '#4c8dff'],
      ].map(([member, colour]) => [
        [
          ['I', 'agent-dot'],
          ['B', ''],
        ],
        member,
        colour,
      ]),
    );
    expect(bars(view)).toEqual([]);
  });

  it('draws a bar a step that began: a button with its icon, its state, its place and its name', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    const [toAnswer, afterAnswer] = cut(message(ANALYST_ANSWER));
    feed(toAnswer);
    expect(barNames(view)).toEqual([`Read, done, ${STUDIO_CHAT}`]);
    const [toDraw, afterDraw] = cut((e) => e.type === 'tool_progress');
    feed(afterAnswer.slice(0, toDraw.length - toAnswer.length));
    expect(barNames(view)).toEqual([
      `Read, done, ${STUDIO_CHAT}`,
      `Write, done, ${STUDIO_CHAT}`,
      `Draw, running, ${STUDIO_RUNG}`,
    ]);
    // Mid-draw, by this page's count of events: the artist asked at 10 of 12, its command at step 1 of 8.
    expect(
      bars(view).map((bar) => [
        bar.tagName,
        bar.getAttribute('type'),
        bar.getAttribute('data-state'),
        bar.style.getPropertyValue('--c'),
        bar.style.getPropertyValue('--l'),
        bar.style.getPropertyValue('--w'),
        bar.style.getPropertyValue('--p'),
        bar.getAttribute('aria-pressed'),
        bar.textContent,
      ]),
    ).toEqual([
      ['BUTTON', 'button', 'done', '#a678ff', '9.09%', '27.27%', '', 'false', ''],
      ['BUTTON', 'button', 'done', '#ff5fa2', '45.45%', '27.27%', '', 'false', ''],
      ['BUTTON', 'button', 'working', '#22d3ee', '81.82%', '18.18%', '13%', 'false', ''],
    ]);
    feed(afterDraw);
    expect(barNames(view)).toEqual([
      `Read, done, ${STUDIO_CHAT}`,
      `Write, done, ${STUDIO_CHAT}`,
      `Draw, done, ${STUDIO_RUNG}`,
      'Draw, done',
      `Review, done, ${STUDIO_CHAT}`,
      'Reply, done',
    ]);
    // Each is named by its tooltip too, holds one icon of its stage that is never read out, and lies in its lane.
    expect(bars(view).map((bar) => bar.getAttribute('title'))).toEqual(barNames(view));
    expect(
      bars(view).map((bar) => [
        kids(bar),
        bar.children[0]?.getAttribute('aria-hidden'),
        (bar.parentNode as AppElement).className,
      ]),
    ).toEqual(
      ['read', 'write', 'draw', 'draw', 'look', 'reply'].map((id) => [
        [['I', `step-ico step-${id}`]],
        'true',
        'lane-track',
      ]),
    );
    // The first Draw bar is done: its fill is gone with its work.
    expect(bars(view).map((bar) => bar.style.getPropertyValue('--p'))).toEqual(['', '', '', '', '', '']);
    expect(
      view.byClass('lane-track').map((track) => track.children.map((bar) => bar.getAttribute('aria-label'))),
    ).toEqual([
      [`Read, done, ${STUDIO_CHAT}`],
      [`Write, done, ${STUDIO_CHAT}`],
      [`Draw, done, ${STUDIO_RUNG}`, 'Draw, done'],
      [`Review, done, ${STUDIO_CHAT}`],
      ['Reply, done'],
    ]);
  });

  it('a bar pressed opens the drawer on its step, alone pressed; pressed again, or Close, closes it', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    feed(STUDIO_LOCAL);
    const [, , build, finish] = bars(view);
    const pressed = (): readonly (string | null)[] => bars(view).map((bar) => bar.getAttribute('aria-pressed'));
    expect([drawer(view).hidden, pressed()]).toEqual([true, ['false', 'false', 'false', 'false', 'false', 'false']]);
    one(build, 'build bar').click();
    // The artist's other bar, its finish, is not pressed: a bar is pressed by its own key.
    expect(pressed()).toEqual(['false', 'false', 'true', 'false', 'false', 'false']);
    expect([drawer(view).hidden, drawer(view).byTag('h2')[0]?.textContent]).toEqual([false, `Draw: ${STUDIO_TITLE}`]);
    // The drawer is as it was: the step's messages in full, then the artist's command.
    expect(
      drawer(view)
        .byClass('msg')
        .map((m) => m.textContent),
    ).toEqual([
      'director to artistgenerate',
      'artist to directordrew b5',
      'director to artistfinish b5',
      'artist to directorkept b5',
      `artist ran generate name=b5 pipeline=${STUDIO_RUNG}.`,
    ]);
    one(finish, 'finish bar').click();
    expect(pressed()).toEqual(['false', 'false', 'false', 'true', 'false', 'false']);
    expect(drawer(view).hidden).toBe(false);
    one(finish, 'finish bar').click();
    expect([drawer(view).hidden, pressed()]).toEqual([true, ['false', 'false', 'false', 'false', 'false', 'false']]);
    one(bars(view).at(-1), 'reply bar').click();
    expect([drawer(view).hidden, drawer(view).byTag('h2')[0]?.textContent]).toEqual([false, `Reply: ${STUDIO_TITLE}`]);
    const close = one(
      drawer(view)
        .byTag('button')
        .find((b) => b.textContent === 'Close'),
      'Close',
    );
    close.click();
    expect([drawer(view).hidden, pressed()]).toEqual([true, ['false', 'false', 'false', 'false', 'false', 'false']]);
  });

  it('Escape on the pressed bar, Escape inside the drawer and Close each close it and give the keyboard back to its bar (R15)', () => {
    const { win, view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    feed(STUDIO_LOCAL);
    const [read, , build] = bars(view);
    const pressed = (): readonly (string | null)[] => bars(view).map((bar) => bar.getAttribute('aria-pressed'));
    const closed = [true, ['false', 'false', 'false', 'false', 'false', 'false']];
    const close = one(
      drawer(view)
        .byTag('button')
        .find((b) => b.textContent === 'Close'),
      'Close',
    );
    // Escape on a bar that opened nothing leaves the drawer as it is.
    one(build, 'build bar').click();
    one(read, 'read bar').dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect([drawer(view).hidden, pressed()]).toEqual([false, ['false', 'false', 'true', 'false', 'false', 'false']]);
    // Another key on the pressed bar leaves it open too.
    one(build, 'build bar').dispatch(new FakeEvent('keydown', { key: 'Enter' }));
    expect(drawer(view).hidden).toBe(false);
    one(build, 'build bar').dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect([drawer(view).hidden, pressed()]).toEqual(closed);
    expect(win.document.activeElement).toBe(build);
    // Escape inside the drawer: its focus was on Close, and goes back to the bar that opened it.
    one(read, 'read bar').click();
    close.focus();
    drawer(view).dispatch(new FakeEvent('keydown', { key: 'Tab' }));
    expect(drawer(view).hidden).toBe(false);
    drawer(view).dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect([drawer(view).hidden, pressed()]).toEqual(closed);
    expect(win.document.activeElement).toBe(read);
    // Close, pressed, does the same.
    one(build, 'build bar').click();
    close.focus();
    close.click();
    expect([drawer(view).hidden, pressed()]).toEqual(closed);
    expect(win.document.activeElement).toBe(build);
    // Escape inside a closed drawer moves no focus.
    close.focus();
    drawer(view).dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect(win.document.activeElement).toBe(close);
  });

  it('keeps a bar in place through ten further events: the focused bar is the same element, still focused, not moved', () => {
    const { win, view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    const [toDraw] = cut((e) => e.type === 'tool_progress');
    feed(toDraw);
    const before = bars(view);
    const draw = one(before[2], 'draw bar');
    const rows = view.byClass('lane');
    draw.click();
    draw.focus();
    // A bar put in its track again would lose the keyboard in a browser, and start its pulse again: none is.
    const tracks = view.byClass('lane-track');
    const placed = tracks.flatMap((track) => [vi.spyOn(track, 'append'), vi.spyOn(track, 'insertBefore')]);
    expect(LATER).toHaveLength(TEN);
    feed(LATER);
    expect(bars(view).map((bar, n) => bar === before[n])).toEqual([true, true, true]);
    expect(view.byClass('lane').map((row, n) => row === rows[n])).toEqual([true, true, true, true, true]);
    expect(win.document.activeElement).toBe(draw);
    expect(placed.map((spy) => spy.mock.calls.length)).toEqual(Array.from({ length: placed.length }, () => 0));
    // It is the same bar, still pressed, grown by the events that arrived: asked at 10 of now 22, from 1.
    expect([
      draw.getAttribute('aria-pressed'),
      draw.getAttribute('data-state'),
      draw.style.getPropertyValue('--l'),
      draw.style.getPropertyValue('--w'),
    ]).toEqual(['true', 'working', '42.86%', '57.14%']);
    expect(drawer(view).hidden).toBe(false);
  });

  it('a new request takes the old one’s bars away and closes the drawer its bar opened', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    feed(STUDIO_LOCAL);
    one(bars(view)[0], 'read bar').click();
    expect(drawer(view).hidden).toBe(false);
    const [request, consult] = STUDIO_LOCAL;
    if (request === undefined || consult === undefined) throw new Error('the studio run has no request and consult');
    const again = [request, consult].map((e) =>
      e.type === 'message' ? { ...e, id: `${e.id}-2`, conversation: 'second', text: 'a red kite' } : e,
    );
    feed(again);
    expect(barNames(view)).toEqual(['Read, running']);
    expect(bars(view).map((bar) => bar.getAttribute('aria-pressed'))).toEqual(['false']);
    expect(drawer(view).hidden).toBe(true);
    // The new request's bar opens the new request's step.
    one(bars(view)[0], 'read bar').click();
    expect(drawer(view).byTag('h2')[0]?.textContent).toBe('Read: a red kite');
    expect(
      drawer(view)
        .byClass('msg')
        .map((m) => m.textContent),
    ).toEqual(['director to analysta red kite']);
  });

  it('a stopped request’s unanswered step is failed, named stopped', () => {
    const { view, feed } = rig(STUDIO_RUN, STUDIO_USER);
    const [toWriter] = cut((e) => e.type === 'model_start' && e.call === 'span-writer');
    feed([...toWriter, { type: 'agent_left', agent: 'writer-1', detail: 'stopped' }]);
    expect(bars(view).map((bar) => [bar.getAttribute('data-state'), bar.getAttribute('aria-label')])).toEqual([
      ['done', `Read, done, ${STUDIO_CHAT}`],
      ['failed', `Write, stopped, ${STUDIO_CHAT}`],
    ]);
  });
});

describe('the Running view’s headline: one title, one time (low-text-round R2, A3)', () => {
  const headline = (view: AppElement): AppElement => one(view.byClass('headline')[0], 'headline');
  const see = (view: AppElement): AppElement =>
    one(
      view.byTag('button').find((b) => b.textContent === 'See the result'),
      'See the result',
    );

  it('holds the title, the state, the bar of steps, the time, the button and the prompt, in that order', () => {
    const { view, feed } = rig(ARTIST_RUN_UP, USER);
    feed(ARTIST_UNTIL_MID_GENERATE);
    expect(kids(headline(view))).toEqual([
      ['H1', ''],
      ['SPAN', 'job'],
      ['DIV', 'prog'],
      ['TIME', 'pill req-when'],
      ['BUTTON', 'btn'],
      ['PRE', 'req-text'],
    ]);
    const pill = one(view.byTag('time')[0], 'time pill');
    const name = 'Sent by you, from this page · Dec 3, 3:00 PM';
    expect([
      pill.textContent,
      pill.getAttribute('datetime'),
      pill.getAttribute('role'),
      pill.getAttribute('aria-label'),
      pill.getAttribute('title'),
    ]).toEqual(['3:00 PM', '2026-12-03T15:00:00.000Z', 'img', name, name]);
    expect(view.byClass('job')[0]?.getAttribute('role')).toBe('status');
    // No sentence says who sent it: the words are the pill's name alone.
    expect(headline(view).textContent).toBe('a blue mugrunning3:00 PMSee the resulta blue mug');
  });

  it('keeps the one pill through a redraw, and draws another when the newest request is another', () => {
    const { view, feed } = rig(ARTIST_RUN_UP, USER);
    feed(ARTIST_UNTIL_MID_GENERATE);
    const pill = view.byTag('time')[0];
    feed(ARTIST_GENERATION.slice(ARTIST_UNTIL_MID_GENERATE.length));
    expect(view.byTag('time')).toEqual([pill]);
    const again = ARTIST_UNTIL_MID_GENERATE.slice(0, 1).map((e) =>
      e.type === 'message' ? { ...e, id: 'm-0100', conversation: 'm-0100', at: '2026-12-03T23:59:00.000Z' } : e,
    );
    feed(again);
    expect(view.byTag('time').map((t) => [t.textContent, t.getAttribute('datetime'), t === pill])).toEqual([
      ['11:59 PM', '2026-12-03T23:59:00.000Z', false],
    ]);
  });

  it('names the pill by who sent it: another page’s request says so', () => {
    const { view, feed } = rig(ARTIST_RUN_UP, USER, false);
    feed(ARTIST_UNTIL_MID_GENERATE);
    expect(view.byTag('time')[0]?.getAttribute('aria-label')).toBe(
      'Sent as you, from another page or an earlier visit · Dec 3, 3:00 PM',
    );
  });

  it('shows no pill with nothing asked, nor for a time that cannot be read', () => {
    const { view, feed } = rig(ARTIST_RUN_UP, USER);
    expect([view.byTag('time').length, headline(view).textContent]).toEqual([0, 'RunningwaitingSee the result']);
    feed(ARTIST_UNTIL_MID_GENERATE.slice(0, 1).map((e) => (e.type === 'message' ? { ...e, at: 'yesterday' } : e)));
    expect(view.byTag('time')).toEqual([]);
    expect(kids(headline(view))).toEqual([
      ['H1', ''],
      ['SPAN', 'job'],
      ['DIV', 'prog'],
      ['BUTTON', 'btn'],
      ['PRE', 'req-text'],
    ]);
  });

  it('hides "See the result" until a request is done, never disables it, and it goes to Results', () => {
    const { view, went, feed } = rig(ARTIST_RUN_UP, USER);
    expect([see(view).hidden, see(view).disabled]).toEqual([true, false]);
    feed(ARTIST_UNTIL_MID_GENERATE);
    expect([see(view).hidden, see(view).disabled]).toEqual([true, false]);
    feed(ARTIST_GENERATION.slice(ARTIST_UNTIL_MID_GENERATE.length));
    expect([see(view).hidden, see(view).disabled]).toEqual([false, false]);
    see(view).click();
    expect(went).toEqual(['result']);
  });
});

describe('the Running view’s rules in the stylesheet (low-text-round R1, R14, R15; A3)', () => {
  const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
  /** The declarations of the rule whose selector is exactly `selector`. */
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    if (at === -1) throw new Error(`no rule ${selector}`);
    return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at)).trim();
  };
  const running = css.slice(css.indexOf('/* region: running '), css.indexOf('/* region: results '));

  it('holds no rule of the board that is gone, and still the plan’s own', () => {
    const gone = [
      '.col-meter',
      '.u-bar',
      '.u-by',
      '.lane-bar',
      '.unit.working',
      '.unit.failed',
      '.unit.skipped',
      '.unit.waiting',
      '.board:not(.plan)',
      '.col > h3',
    ];
    expect(gone.filter((selector) => css.includes(selector))).toEqual([]);
    expect(rule('.asha-app .board.plan')).toBe(
      'display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 12px 8px;',
    );
    const kept = ['.asha-app .board', '.asha-app .unit', '.asha-app .unit .u-top', '.asha-app .unit.todo'];
    expect(kept.filter((selector) => rule(selector) === '')).toEqual([]);
    expect(rule('.asha-app .col > .col-head')).toContain('white-space: nowrap;');
  });

  it('places a bar in its lane by the page’s own properties, 44 px tall, the track as wide as its lane and the narrowest bar inside it', () => {
    // The walkthrough of 2026-12-07: a track stopped 22 px short of its lane, so the lanes ended short of the card.
    // The track now spans its lane, and a bar begins no later than 22 px (its least width) before the track's end.
    expect(rule('.asha-app .lane-track')).toBe(
      'position: relative; height: 44px; border-left: 1px solid var(--hair); background: linear-gradient(var(--hair), var(--hair)) 0 50% / 100% 1px no-repeat;',
    );
    expect(running.includes('margin-right')).toBe(false);
    expect(rule('.asha-app .step-bar')).toBe('min-width: 22px; height: 44px;');
    expect(rule('.asha-app .lane-track > .step-bar')).toBe(
      'position: absolute; top: 0; left: min(var(--l), calc(100% - 22px)); width: var(--w); display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px; background: var(--c); cursor: pointer;',
    );
    // A phone's lanes fit: a narrower name, a track that gives way.
    expect(rule('.asha-app .lane')).toBe(
      'display: grid; grid-template-columns: 110px minmax(0, 1fr); align-items: center; gap: 0 8px; font-size: 13px;',
    );
    expect(running).toContain(
      '@container asha (max-width: 860px) {\n  .asha-app .lane { grid-template-columns: 84px minmax(0, 1fr); }\n}',
    );
  });

  it('keeps Stop in the bar’s row on a phone: closer marks, narrower tabs, every target still 44 px', () => {
    // The walkthrough of 2026-12-07 at 390 px: the dot, the pill, three tabs and Stop were 26 px wider than the bar.
    expect(css).toContain(
      [
        '@container asha (max-width: 420px) {',
        '  .asha-app .bar { column-gap: 6px; }',
        '  .asha-app .bar > .pill { padding: 1px 8px; }',
        '  .asha-app .tabs { gap: 0; margin-left: -4px; }',
        '  .asha-app .tab { justify-content: center; min-width: 44px; padding: 0 7px; }',
        '  .asha-app .btn.quiet.bar-stop { min-width: 44px; padding: 0 6px; }',
        '}',
      ].join('\n'),
    );
    // After the page-width rule it narrows further, and before the round's marks.
    const at = css.indexOf('@container asha (max-width: 420px) {');
    expect(css.indexOf('@media (max-width: 640px) {')).toBeLessThan(at);
    expect(at).toBeLessThan(css.indexOf('/* region: running '));
    expect(rule('.asha-app .bar-stop')).toBe('margin-left: auto;');
    expect(rule('.asha-app .tab')).toContain('min-height: 44px;');
  });

  it('says each state without motion too, shows the keyboard’s focus, and marks the bar pressed', () => {
    expect(rule('.asha-app .step-bar[data-state="working"]')).toBe(
      'background: linear-gradient(color-mix(in srgb, var(--paper) 45%, var(--c)), color-mix(in srgb, var(--paper) 45%, var(--c))) 0 0 / var(--p, 0%) 100% no-repeat, var(--c);',
    );
    expect(rule('.asha-app .step-bar[data-state="failed"]')).toBe(
      'background: repeating-linear-gradient(45deg, var(--bad) 0 6px, var(--bad-wash) 6px 10px);',
    );
    // Pressed is the focus colour's outline; the keyboard's focus adds a ring inside it, so both show on one bar.
    expect(rule('.asha-app .step-bar[aria-pressed="true"]')).toBe(
      'outline: 3px solid var(--amber); outline-offset: 2px;',
    );
    expect(rule('.asha-app .step-bar:focus-visible')).toBe(
      'outline: 3px solid var(--amber); outline-offset: 2px; box-shadow: 0 0 0 2px var(--ink);',
    );
  });

  it('moves a working bar’s right edge alone, by a keyframes named asha-…, and nothing else in the region', () => {
    expect(rule('.asha-app .step-bar[data-state="working"]::after')).toBe(
      'content: ""; position: absolute; top: 0; right: 0; width: 6px; height: 100%; border-radius: 0 6px 6px 0; background: var(--ink); animation: asha-edge 1.2s ease-in-out infinite;',
    );
    // One animation and one keyframes in the region: each text splits it in two.
    expect(running.split('animation: ')).toHaveLength(2);
    expect(running.split('animation: asha-edge 1.2s ease-in-out infinite;')).toHaveLength(2);
    expect(running.split('@keyframes ')).toHaveLength(2);
    expect(running.split('@keyframes asha-edge { 50% { opacity: 0.2; } }')).toHaveLength(2);
    expect(running.includes('transition')).toBe(false);
    // The region stands before the reduced-motion block, which stops every animation of the page.
    expect(css.indexOf('@keyframes asha-edge')).toBeLessThan(css.indexOf('@media (prefers-reduced-motion: reduce) {'));
  });
});
