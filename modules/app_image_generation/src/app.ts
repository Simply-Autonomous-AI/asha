// The Image Generation application's page (docs/plans/applications.md, Version 1, "The page", R70 to R73, R85, R86): an
// app bar of one row that cannot wrap (the owner, 2026-12-07) with the name (for a screen reader alone on the website,
// low-text-round R13), New, Running — shown only while a request is at work, with a turning mark (image-generation R43
// (d)) — and Results, and Stop; the team's state as a one-word pill (image-generation R38 (b)) is in the composer's
// first row since 2026-12-07; then two
// columns, the black stage band over three views, `#home`, `#run` and `#result`, on the left, and on the New view the
// composer on the right, "The plan", closed, in it above the field (image-generation R44 (d)). It reads and changes the run only through the host it is mounted with
// (src/app-kit/contract.ts), the same object on the server's own page and on the website: nothing here fetches,
// stores, opens a socket or sets an address. `mount` returns the cleanup that stops the stage, the watch and every
// listener, and leaves no timer.

import { initialModel, reduce, withRun, type ActivityModel } from '../../../src/app-kit/activity.js';
import type {
  AgreementOffer,
  ApplicationHost,
  Capability,
  Done,
  FileRef,
  LaunchStep,
  Mount,
  RunEvent,
} from '../../../src/app-kit/contract.js';
import { splitter } from '../../../src/app-kit/split.js';
import { browserEnv, createStage } from '../../../src/app-kit/stage.js';
import { button, el, scrollRegion, show, statePill, type PageContext, type View } from './dom.js';
import { COMPOSER, SENTENCES, createHome, noLaunchWords, type StartRequest } from './home.js';
import { pageMarks, saverOf } from './marks.js';
import { createResult } from './result.js';
import { createRun } from './run.js';
import { createViewer } from './viewer.js';

const VIEWS: readonly { readonly view: View; readonly label: string }[] = [
  { view: 'home', label: 'New' },
  { view: 'run', label: 'Running' },
  { view: 'result', label: 'Results' },
];

/** The sentences a missing capability or a refusal shows, each naming why (R70). */
export const WHY = {
  noWatch: 'This page may not watch this server’s team, so it cannot show the team at work.',
  noLaunch: SENTENCES.offLocal,
  noView: 'Pictures are not shown here: this page may not view the team’s files.',
  agreeThere:
    'Open this application on the server once (asha --app image-generation) and agree there, or at the server’s terminal start the team once: asha --launch team=image_generation.',
  /** The agreement's closing sentence (licence-agreement R2): the portal's dialog and the terminal end with it too. */
  closing:
    'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.',
  partly: 'Part of the team is running from an earlier start. Stop it, then start again.',
  gone: 'This file is no longer on the server.',
  waiting: 'The picture is on its way.',
} as const;

/**
 * What a host may say of a picture that waits (R91), within contract 1.0: it sets WAIT_ATTRIBUTE on the image it was
 * handed to a sentence (how much has arrived, or why it cannot come) and dispatches WAIT_EVENT on it at each change;
 * the page shows the sentence under the picture's place until the image loads. A host that sets nothing leaves the
 * page's own words.
 */
export const WAIT_ATTRIBUTE = 'data-asha-wait';
export const WAIT_EVENT = 'asha-wait';

/** The pill's word for the team's state, one each (image-generation R38 (b)); the word is also its `data-state`. */
const PILL = {
  connecting: 'connecting',
  online: 'online',
  working: 'working',
  offline: 'offline',
} as const;

/** Stop's whole text (R43 (c); the owner, 2026-12-06: "The Stop button should just say Stop"). */
const STOP = 'Stop';

/** Whether a request is at work: what shows the Running tab and turns the pill to `working`. */
const unanswered = (request: ActivityModel['requests'][number]): boolean =>
  request.state === 'working' || request.state === 'waiting';
const atWork = (model: ActivityModel | null): boolean => model?.requests.some(unanswered) === true;

/**
 * The model with each request at work stopped, one no member had taken up too: the team is down, so none of them can
 * be answered. The same model when none is at work. A reply that comes all the same still makes its request done.
 */
const stopped = (model: ActivityModel): ActivityModel =>
  atWork(model)
    ? { ...model, requests: model.requests.map((r) => (unanswered(r) ? { ...r, state: 'failed' } : r)) }
    : model;

const isView = (hash: string): hash is `#${View}` => VIEWS.some((v) => `#${v.view}` === hash);

export const mount: Mount = (element: HTMLElement, host: ApplicationHost) => {
  const doc = element.ownerDocument;
  const owner = doc.defaultView;
  if (owner === null) throw new Error('the application was mounted in a document with no window');
  const win: Window & typeof globalThis = owner;
  let alive = true;
  /** Read after each await: the page may have been unmounted while it waited. */
  const live = (): boolean => alive;
  let model: ActivityModel | null = null;
  let unwatch: (() => void) | null = null;
  /** What the server said when it refused the page's read of the run; null when it has not. */
  let refused: string | null = null;
  /** The reads of the run a member's joining or leaving asked for, and those begun: one read at a time (R43 (i)). */
  let rereading = false;
  let rereadsAsked = 0;
  let rereadsDone = 0;
  /**
   * True from a `gap` until a read of the run, begun after it, that the server answered: that read is the server's word
   * on what the gap hid. A read that failed leaves it true, and the page reads again when the session next speaks.
   */
  let lost = false;
  /**
   * True from such a read that said the team is down until one says it is up: what a replayed history tells in between
   * is of the team that was stopped, so no step in it puts a request back to work.
   */
  let stoppedAway = false;
  /**
   * The requests at work when a `gap` came, each until it ends: what the page was showing as running when its session
   * was lost. One that ends in what the resumed session tells (the replayed history, the run read again) moves the page
   * to Results, as a live reply does (the owner, 2026-12-07: "the website reconnects by itself and updates state").
   */
  const away = new Set<string>();
  /** True once the person chose the view shown (a tab, Edit, the back button) and until the page
   * next moves by itself: a request that ended while the device was away does not take them from it. */
  let chose = false;
  /** The hash the page last set, so a hash change that is not it is the person's (the back button, a link). */
  let set: string | null = null;
  /** True while a start is under way. */
  let starting = false;
  const can = (capability: Capability): boolean => host.capabilities.includes(capability);

  const pictures = new Map<string, HTMLElement>();
  /** The observers of lazy pictures not yet in view, each let go when its picture is asked for or the page unmounts. */
  const waitingToBeSeen = new Set<{ disconnect: () => void }>();
  const picture = (slot: string, file: FileRef, lazy = false): HTMLElement => {
    const key = `${slot}\n${file.sha256}`;
    const made = pictures.get(key);
    if (made !== undefined) return made;
    const frame = el(doc, 'div', 'pic');
    if (!can('files.view')) frame.append(el(doc, 'p', 'notice', WHY.noView));
    else {
      const image = el(doc, 'img');
      image.setAttribute('alt', file.name);
      frame.append(image);
      if (lazy) whenSeen(frame, image, file);
      else void showPicture(image, file, frame);
    }
    pictures.set(key, frame);
    return frame;
  };

  /** R111: a lazy picture is asked of the host only once its place comes into view, then never watched again. */
  function whenSeen(frame: HTMLElement, image: HTMLImageElement, file: FileRef): void {
    frame.classList.toggle('lazy', true);
    const seen = new win.IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || !waitingToBeSeen.has(seen)) return;
      waitingToBeSeen.delete(seen);
      seen.disconnect();
      frame.classList.toggle('lazy', false);
      void showPicture(image, file, frame);
    });
    waitingToBeSeen.add(seen);
    seen.observe(frame);
  }

  async function showPicture(image: HTMLImageElement, file: FileRef, frame: HTMLElement): Promise<void> {
    const shown = await host.show(image, file);
    if (!live()) return;
    if (shown === 'gone') frame.replaceChildren(el(doc, 'p', 'notice', WHY.gone));
    else if (shown === 'waiting') awaitPicture(image, frame);
  }

  /** A picture that waits says so, in the host's words when it gives some, until the image loads (R91). */
  function awaitPicture(image: HTMLImageElement, frame: HTMLElement): void {
    const line = el(doc, 'p', 'notice pic-wait');
    line.setAttribute('role', 'status');
    const say = (): void => {
      line.textContent = image.getAttribute(WAIT_ATTRIBUTE) ?? WHY.waiting;
    };
    say();
    frame.append(line);
    const loaded = (): void => {
      image.removeEventListener(WAIT_EVENT, say);
      image.removeEventListener('load', loaded);
      line.remove();
    };
    image.addEventListener(WAIT_EVENT, say);
    image.addEventListener('load', loaded);
  }

  const move = (view: View): void => {
    set = `#${view}`;
    win.location.hash = set;
    showView();
  };
  /** The page's own move: for a request sent, answered or ended. */
  const go = (view: View): void => {
    chose = false;
    move(view);
  };
  /** The person's move. */
  const pick = (view: View): void => {
    chose = true;
    move(view);
  };
  /** The texts this page has sent and not yet seen come back, and the conversations it sent since it was opened. */
  const sending: string[] = [];
  const sentHere = new Set<string>();
  /** Of those texts, the ones sent with an upload, and the conversations they became. */
  const sendingUploads: string[] = [];
  const uploadsHere = new Set<string>();
  /** Edit, the viewer's and a view's: the picture becomes the composer's source, on the New view. */
  const edit: PageContext['edit'] = (image) => {
    pick('home');
    home.edit(image);
  };
  const viewer = createViewer({ doc, root: element, picture, save: saverOf(host, can), edit, live });
  // Who sent a request and when, a file's Download and the line its failure is said on, and Share (marks.ts).
  const marks = pageMarks({ doc, host, can, live, sentHere, share: viewer.share });
  const ctx: PageContext = { doc, can, picture, zoom: viewer.pressable, go, edit, ...marks };

  // The app bar.
  element.classList.add('asha-app');
  const bar = el(doc, 'header', 'bar');
  const brand = el(doc, 'span', 'brand');
  // The name: on the website the console's top bar and sidebar already show it, so there it is for a screen reader
  // alone (low-text-round R13); on the server's own page it is shown.
  const brandName = el(doc, 'b', host.place === 'website' ? 'brand-name asha-sr' : 'brand-name', 'Image Generation');
  // No mark beside it (the owner, 2026-12-07): the row holds the name, the views and Stop, and nothing else.
  brand.append(brandName);
  const nav = el(doc, 'nav', 'tabs');
  nav.setAttribute('aria-label', 'Views');
  const tabs = VIEWS.map((v) => {
    const tab = button(doc, 'tab', v.label, () => {
      pick(v.view);
    });
    if (v.view === 'run') {
      // The Running tab's mark turns while it shows; under reduced motion it is a still ring.
      const mark = el(doc, 'i', 'tab-spin');
      mark.setAttribute('aria-hidden', 'true');
      tab.prepend(mark);
      show(tab, false);
    }
    nav.append(tab);
    return { view: v.view, tab };
  });
  const tabOf = (view: View): HTMLButtonElement => {
    const found = tabs.find((t) => t.view === view);
    if (found === undefined) throw new Error(`no tab for the ${view} view`);
    return found.tab;
  };
  const runTab = tabOf('run');
  const resultTab = tabOf('result');
  // The team's state in one word; a status, so a screen reader hears each change. It stands in the composer's first
  // row, beside New image and Edit an image, and not in the bar (the owner, 2026-12-07).
  // Its word is a part of its own, so the stylesheet can fold it away where the row is too narrow for it and leave
  // the pill's dot; it is still the status's text.
  const state = el(doc, 'span', 'pill');
  state.setAttribute('role', 'status');
  const stateWord = el(doc, 'span', 'pill-word');
  state.append(stateWord);
  // The composer, and the pill in it, is the New view's alone: on Running and Results the same word is a status for a
  // screen reader, so one there still hears the team go offline (the short review of 2026-12-07, M1). It is empty on
  // the New view, where the pill itself is heard, so the word is never said twice.
  const stateHeard = el(doc, 'span', 'asha-sr');
  stateHeard.setAttribute('role', 'status');
  // Stop: a square and the word. The word is always the button's text, so its name; where the row has no room for it
  // the stylesheet folds it out of sight and the square alone shows (the owner, 2026-12-07: the bar is one row).
  const stop = button(doc, 'btn quiet bar-stop', '', () => {
    void stopTeam();
  });
  const stopMark = el(doc, 'i', 'stop-mark');
  stopMark.setAttribute('aria-hidden', 'true');
  stop.append(stopMark, el(doc, 'span', 'stop-word', STOP));
  // Why the pill reads offline when the server refused: its own words, in full, on a line of its own under the bar.
  // It is the bar's next sibling and not its child, so the bar is one row that holds nothing able to take a second.
  const barSaid = el(doc, 'p', 'notice bar-said');
  barSaid.setAttribute('role', 'alert');
  show(barSaid, false);
  bar.append(brand, nav, stop);

  // The stage band, above every view as in the mock, and the views.
  const band = el(doc, 'div', 'band');
  const stageHost = el(doc, 'div');
  band.append(stageHost);
  const bandNote = el(doc, 'p', 'notice band-note');
  band.append(bandNote);
  const stage = createStage(stageHost, browserEnv(win));
  const home = createHome(ctx, { start: (request) => void start(request), host, state });
  const run = createRun(ctx);
  const result = createResult(ctx, {
    retry: (text) => void retry(text),
    busy: () => starting,
    uploaded: (conversation) => uploadsHere.has(conversation),
  });
  const views: Readonly<Record<View, HTMLElement>> = { home: home.element, run: run.element, result: result.element };
  // A div, not a main: the shell's page mounts into its own <main id="app">, and the website's console has its own.
  const main = el(doc, 'div', 'views');
  main.append(home.element, run.element, result.element);
  // Two columns (R85): the stage and the views on the left, the composer on the right with a splitter between. The
  // composer comes first in the document, so the keyboard reaches it first and a narrow page shows it first, above
  // the stage; the stylesheet places it on the right.
  const left = el(doc, 'div', 'main');
  left.append(band, main);
  const cols = el(doc, 'div', 'cols');
  const split = splitter(doc, {
    orientation: 'vertical',
    label: 'Resize the composer',
    value: COMPOSER.width,
    min: COMPOSER.min,
    max: COMPOSER.max,
    reversed: true,
    onChange: (value) => {
      cols.style.setProperty('--side', `${String(value)}px`);
    },
  });
  cols.append(home.side, split.element, left);
  element.replaceChildren(bar, barSaid, stateHeard, cols);

  function current(): View {
    const hash = win.location.hash;
    return isView(hash) ? (hash.slice(1) as View) : 'home';
  }

  function showView(): void {
    const view = current();
    Object.entries(views).forEach(([name, node]) => {
      show(node, name === view);
    });
    // The composer is the New view's: the other two have the page's whole width.
    show(home.side, view === 'home');
    show(split.element, view === 'home');
    cols.classList.toggle('solo', view !== 'home');
    tabs.forEach(({ view: name, tab }) => {
      tab.setAttribute('aria-current', name === view ? 'page' : 'false');
    });
    draw();
  }

  /** Draws the shown view and the bar from the model. */
  function draw(): void {
    const word = pillWord();
    stateWord.textContent = word;
    state.setAttribute('data-state', word);
    // Whichever of the two controls below is focused now, kept so a hidden one hands focus on (short review L1).
    const focused = [stop, runTab].find((control) => control === doc.activeElement) ?? null;
    // Stop is there whenever there is a team up to stop, and not while it is down or offline (R47 (c), as amended
    // after the short review's M1: an idle team that is up stays stoppable from the app).
    show(stop, model?.run.up === true);
    // The Running tab is there only while a request is at work (R43 (d)).
    show(runTab, atWork(model));
    const view = current();
    stateHeard.textContent = view === 'home' ? '' : word;
    // A focused control that went away hands focus to the composer's field on the New view, else to the Results tab.
    if (focused?.hidden === true) {
      if (view === 'home') home.focus();
      else resultTab.focus();
    }
    // Only the shown view is drawn, so a picture is shown when its view is, and once (R72).
    if (view === 'home') home.update(model);
    if (model === null) return;
    if (view === 'run') run.update(model);
    if (view === 'result') result.update(model);
  }

  /** The pill's word: offline once the server refused or with the team down, connecting until the run is read. */
  function pillWord(): (typeof PILL)[keyof typeof PILL] {
    if (refused !== null) return PILL.offline;
    if (model === null) return PILL.connecting;
    if (!model.run.up) return PILL.offline;
    return atWork(model) ? PILL.working : PILL.online;
  }

  function onEvent(event: RunEvent): void {
    if (!live() || model === null) return;
    noteSent(event);
    const before = model;
    model = reduce(model, event);
    if (stoppedAway && event.type === 'message' && event.history) model = stopped(model);
    // A member joined or left: the team may have been started or stopped from another page, so the run is read again.
    if (event.type === 'agent_joined' || event.type === 'agent_left') void reread();
    resume(before, event);
    if (model === before) return;
    stage.update(model);
    const back = returned();
    if (event.type === 'message' && !event.history) {
      const request = model.requests.find((r) => r.conversation === event.conversation);
      if (request?.state === 'done' && request.reply?.id === event.id) {
        go('result');
        return;
      }
      if (request !== undefined && request.state !== 'done' && event.id === event.conversation) {
        go('run');
        return;
      }
    }
    if (!ended(before, back)) draw();
  }

  /**
   * The session was lost and resumed (`gap`): what was at work is followed to its end, and the run is the server's
   * again. And when the read after a gap failed and the session speaks again, the read is made again; once for a burst
   * of events, as `lost` is false while a read is out.
   */
  function resume(before: ActivityModel, event: RunEvent): void {
    if (event.type === 'gap') {
      before.requests.filter(unanswered).forEach((request) => away.add(request.conversation));
      lost = true;
    }
    if (lost) void reread();
  }

  /** Whether a request at work when a `gap` came has ended since the last asking; each is then followed no more. */
  function returned(): boolean {
    const over = (model?.requests ?? []).filter(
      (r) => away.has(r.conversation) && (r.state === 'done' || r.state === 'failed'),
    );
    over.forEach((r) => away.delete(r.conversation));
    return over.length > 0;
  }

  /**
   * Shows Results, and says so, when the model's change from `before` calls for it. The last request at work ended
   * with no live reply (it failed, the team was stopped, or its reply is in a replayed history): the Running tab goes,
   * and the Running view with it (R43 (d)). Or `back`: a request the page showed as running when its session was lost
   * has ended, with its picture or stopped, and the person has not chosen a view since.
   */
  function ended(before: ActivityModel, back: boolean): boolean {
    const tabGone = atWork(before) && !atWork(model) && current() === 'run';
    if (!tabGone && (!back || chose)) return false;
    go('result');
    return true;
  }

  /** A conversation's first message, live, from this page's user and in words this page just sent: this page's own. */
  function noteSent(event: RunEvent): void {
    if (event.type !== 'message' || event.history || event.from !== host.user || event.id !== event.conversation)
      return;
    const at = sending.indexOf(event.text);
    if (at === -1) return;
    sending.splice(at, 1);
    sentHere.add(event.conversation);
    const withUpload = sendingUploads.indexOf(event.text);
    if (withUpload === -1) return;
    sendingUploads.splice(withUpload, 1);
    uploadsHere.add(event.conversation);
  }

  /** The run's state and the watch, once at mount (R72). */
  async function begin(): Promise<void> {
    const got = await host.run();
    if (!live()) return;
    if (!got.ok) {
      refused = got.detail;
      barSaid.textContent = `The server refused: ${got.detail}`;
      show(barSaid, true);
      draw();
      return;
    }
    model = initialModel(got.run, host.user);
    stage.update(model);
    if (!can('channels.watch')) bandNote.textContent = WHY.noWatch;
    else unwatch = host.watch(onEvent);
    show(bandNote, !can('channels.watch'));
    if (got.run.up && atWork(model)) go('run');
    // Opened on the Running view with nothing at work: its tab is not there, so the page shows what there is.
    else if (current() === 'run' && !atWork(model)) go(model.requests.length > 0 ? 'result' : 'home');
    else showView();
  }

  async function stopTeam(): Promise<void> {
    const got = await host.stop();
    if (!live()) return;
    if (!got.ok) home.notice(`The team did not stop: ${got.detail}`);
    await refresh();
  }

  /** Reads the run again, one read at a time: a burst of members joining is one read now and one after it. */
  async function reread(): Promise<void> {
    rereadsAsked += 1;
    if (rereading) return;
    rereading = true;
    try {
      while (rereadsDone < rereadsAsked && live()) {
        rereadsDone = rereadsAsked;
        await refresh();
      }
    } finally {
      rereading = false;
    }
  }

  async function refresh(): Promise<void> {
    // A read begun now is after every gap so far.
    const resumed = lost;
    lost = false;
    const got = await host.run();
    if (!live() || model === null) return;
    if (!got.ok) {
      // Said, never dropped; and a gap's read that failed is still owed.
      if (resumed) lost = true;
      barSaid.textContent = `The team’s state was not read: ${got.detail}`;
      show(barSaid, true);
      return;
    }
    barSaid.textContent = '';
    show(barSaid, false);
    const before = model;
    model = withRun(model, got.run);
    // The team went down while the session was lost: its members' leaving was not heard, so it is said here.
    stoppedAway = !got.run.up && (resumed || stoppedAway);
    if (stoppedAway) model = stopped(model);
    stage.update(model);
    if (!ended(before, returned())) draw();
  }

  /** The licences' and notices' text, and Agree where the host may take it. */
  function licences(offer: AgreementOffer, request: StartRequest): readonly Node[] {
    const box = el(doc, 'div', 'licences');
    const boxTitle = el(doc, 'h2', 'asha-sr', 'The licences and notices');
    scrollRegion(box, boxTitle, 'asha-licences-title');
    box.append(boxTitle);
    // A licence's models fold under its title; a notice is open, read without a click, as the portal's dialog shows it
    // in full (licence-agreement R5; its completion review's M1: the image pack's notice says it screens nothing).
    box.append(
      ...[...offer.licences, ...offer.notices].map((part, i) => {
        const block = el(doc, 'details');
        if (i >= offer.licences.length) block.setAttribute('open', '');
        block.append(el(doc, 'summary', '', part.title), el(doc, 'pre', '', part.text));
        return block;
      }),
      el(doc, 'p', '', WHY.closing),
    );
    if (!can('licences.agree')) return [box, el(doc, 'p', '', WHY.agreeThere)];
    const agree = button(doc, 'btn go', 'Agree', () => {
      void agreeThenStart(offer, request);
    });
    return [box, agree];
  }

  async function agreeThenStart(offer: AgreementOffer, request: StartRequest): Promise<void> {
    const got = await host.agree(offer);
    if (!live()) return;
    if (!got.ok) {
      home.notice(`The agreement was refused: ${got.detail}`);
      return;
    }
    await start(request);
  }

  /** Launches the team if it is not up, showing who is expected and each phase; true once it is up. */
  async function launched(request: StartRequest): Promise<boolean> {
    if (model?.run.up === true) return true;
    if (!can('run.launch')) {
      home.notice(noLaunchWords(host.place));
      return false;
    }
    // The team starting is a pill that turns (R43 (a)), and under it each member's phase as it comes.
    const starts = statePill(doc, 'running', 'starting');
    const steps = el(doc, 'ul', 'phases');
    home.notice(starts, steps);
    const got = await host.launch((step: LaunchStep) => {
      if (live()) steps.append(el(doc, 'li', '', `${step.member}: ${step.phase}`));
    });
    if (!live()) return false;
    if (got.ok) {
      if (model !== null) model = withRun(model, got.run);
      return true;
    }
    if (got.reason === 'licences') home.notice(...licences(got.offer, request));
    else if (got.reason === 'partly-up') {
      const stopFirst = button(doc, 'btn', STOP, () => {
        void stopTeam();
      });
      home.notice(el(doc, 'p', '', WHY.partly), stopFirst);
    } else home.notice(`The team did not start: ${got.detail}`);
    return false;
  }

  /**
   * Sends a request, launching the team first when it is down; `then` is the view to show once it is sent. A request
   * from the Results view shows the New view while the team starts or when it is refused, where those notices are.
   */
  async function start(request: StartRequest, then: View | null = null): Promise<void> {
    starting = true;
    home.busy(true);
    try {
      if (!(await launched(request)) || !live()) return;
      sending.push(request.text);
      if (request.attached !== undefined) sendingUploads.push(request.text);
      const got =
        request.attached === undefined ? await host.say(request.text) : await host.say(request.text, request.attached);
      // Refused: nothing of it will come back.
      if (!got.ok) for (const texts of [sending, sendingUploads]) forget(texts, request.text);
      if (!live()) return;
      answered(request, got);
      if (then !== null) go(got.ok ? then : 'home');
      else draw();
    } finally {
      starting = false;
      if (live()) {
        home.busy(false);
        draw();
      }
    }
  }

  /** What the composer says once the server answered `request`; a taken upload is spent, and so is uploaded again. */
  function answered(request: StartRequest, got: Done<object>): void {
    if (!got.ok) {
      home.notice(`The request was refused: ${got.detail}`);
      return;
    }
    home.notice();
    // An upload is good for one message: the composer uploads its file again for the next (review CR-M1).
    if (request.attached !== undefined) home.sent(request.attached);
  }

  /** Takes one `text` out of `texts`, if it holds one. */
  function forget(texts: string[], text: string): void {
    const at = texts.indexOf(text);
    if (at !== -1) texts.splice(at, 1);
  }

  /** A "Try another" request from the Results view: the team's own words, then #run (the lead, 2026-12-04). */
  async function retry(text: string): Promise<void> {
    if (model?.run.up !== true) go('home');
    await start({ text }, 'run');
  }

  /** A hash the page did not set is the person's: the back button, or a link. */
  const onHash = (): void => {
    if (win.location.hash !== set) chose = true;
    showView();
  };
  win.addEventListener('hashchange', onHash);
  showView();
  void begin();

  return () => {
    alive = false;
    win.removeEventListener('hashchange', onHash);
    unwatch?.();
    unwatch = null;
    stage.destroy();
    viewer.destroy();
    home.destroy();
    waitingToBeSeen.forEach((seen) => {
      seen.disconnect();
    });
    waitingToBeSeen.clear();
    element.replaceChildren();
    element.classList.toggle('asha-app', false);
  };
};
