// The Applications view (docs/plans/chat.md R36, step 17): the applications installed on this Mac, from `GET /v1/apps`,
// each with its title, its one line and whether its team runs (`GET /v1/apps/run`); one not ready says why and cannot be
// opened. Choosing one asks `POST /v1/apps/open` for a code then, not when the list is drawn, and opens the
// application's page in a new tab at an address that holds the code and nothing else: the page there trades the code
// for a key of its own (src/app-shell/app-session.ts), so no key of this page's goes to it.
//
// The one browser rule this relies on: a tab opened with no opener is a new top-level traversable with no opener to
// copy the session storage of, where this page's credential is (HTML Standard, "creating a new top-level traversable":
// the storage shed is cloned only `If opener is non-null`; and "window open steps": `noopener` and `noreferrer` give no
// opener). The same holds of a link with `rel="noopener"`, which a `target="_blank"` link has by default.
//
// What a page cannot know: `window.open` with no opener answers null whether the tab opened or the browser blocked it
// (the same steps), so a block cannot be told from a success. The view therefore leaves no code behind: after
// `window.open` it says only that it asked the browser to open the tab, and keeps nothing of the address, neither in the page nor in this
// object. Under the application it leaves a small button, "Didn't open?", which asks for a fresh code and shows a real
// link with it; the person's own click on that link opens it natively, which no blocker refuses. The link goes when it is
// followed and when its code is no longer fresh, so none that is spent or old is ever offered. A code works once and for
// 60 s (the daemon's), so a link older than that by this page's clock asks for a new code instead of opening a page
// that would be refused.
//
// The list is read when the view is shown, on Refresh, and when the person comes back to the tab while it is the one
// shown, so it is never a list from before they left; a few applications' runs at a time, and the one that cannot be
// read keeps its row. Nothing here names an application: each is what the daemon lists, and what it says, a manifest's
// own text, is shown as text only.

import type { AppSummary } from '../shared/protocol.js';
import {
  CODE_FRESH_MS,
  READ_AT_ONCE,
  appAddress,
  codeIsFresh,
  inBatches,
  notReadyLine,
  teamState,
  type TeamState,
} from './apps-model.js';
import { PortalFailure, type DaemonClient } from './client.js';
import { byId, el } from './dom.js';
import { showFailure } from './view.js';

/** What the view says when the daemon lists no application; while it reads; and of a team it could not read. */
const NONE_LINE = 'No applications are installed.';
const READING_LINE = 'Reading the applications…';
const UNKNOWN_TEAM_LINE = 'Team state not known.';

/** The words of the button under an application the page asked a tab for. */
const AGAIN_TEXT = "Didn't open?";

/**
 * The features of the tab an application is opened in: no opener, and no referrer. `noreferrer` implies `noopener`, and
 * the page names both so that neither is needed of the other. The string is tokenized and removed before the popup
 * check, so the tab is a normal one, not a popup window.
 */
const OPEN_FEATURES = 'noopener,noreferrer';

/** The button of a middle click, which a link answers with `auxclick`. */
const MIDDLE_BUTTON = 1;

/** No delay: a task that runs after the one that is running, so that the browser has finished what a click began. */
const NEXT_TASK_MS = 0;

/** One application as the last reading drew it: what the daemon listed, and what its team's run said. */
interface Row {
  readonly app: AppSummary;
  /** Why it cannot be opened, as the end of "Cannot be opened: …"; absent for one that can. */
  readonly problem?: string;
  /** Whether its team runs; absent for one that is not ready, whose run the daemon refuses, and for one not read. */
  readonly team?: TeamState;
  /** Its run could not be read, so its team's state is not known: it can be opened all the same. */
  readonly unread?: boolean;
}

/** What a choice of one tab or one link is for: the application's tab itself, or a link for a tab that did not open. */
type Asked = 'tab' | 'link';

/**
 * What the page knows of a choice of one application. Nothing here holds a code that was handed to `window.open`: a
 * code is kept only in `link`, which was never handed to it and is shown for the person to follow.
 */
type Opening =
  | { readonly phase: 'asking'; readonly asked: Asked }
  | { readonly phase: 'opened' }
  | {
      readonly phase: 'link';
      /** The address the link under the application holds. */
      readonly address: string;
      /** When the code was asked for (the clock's reading as the request was sent): its age counts from here. */
      readonly askedAt: number;
      /** The timer that takes the link away when its code is no longer fresh. */
      readonly timer: number;
    };

export class AppsView {
  private readonly panel: HTMLElement;
  private readonly status: HTMLElement;
  private readonly list: HTMLElement;
  private rows: readonly Row[] = [];
  private readonly openings = new Map<string, Opening>();
  /** Which reading is the latest: an answer from an earlier one is dropped, never drawn over a newer list. */
  private generation = 0;
  /** Which saying is the latest: a line that arrives for an earlier one is dropped, never written over a newer. */
  private said = 0;

  /**
   * `now` is the wall clock in milliseconds: a code's age is its page's own, and a Mac that slept leaves a timer behind
   * the daemon's 60 s. `user` is the page's, when `asha --portal` gave one: the user an application without an API is
   * opened for; with none, the daemon's own default (this Mac's login name), as `asha --app` leaves it.
   */
  constructor(
    private readonly win: Window,
    private readonly client: DaemonClient,
    private readonly user: string | undefined,
    private readonly now: () => number = () => Date.now(),
  ) {
    const doc = win.document;
    this.panel = byId(doc, 'view-apps', HTMLElement);
    this.status = byId(doc, 'apps-status', HTMLElement);
    this.list = byId(doc, 'apps-list', HTMLElement);
    byId(doc, 'apps-refresh', HTMLButtonElement).addEventListener('click', () => void this.refresh());
    // True again on the person's return, but only while this is the view they are looking at.
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible' && !this.panel.hidden) void this.refresh();
    });
  }

  /** Reads the list and each ready application's run again, and draws what they say: or why they cannot be read. */
  async refresh(): Promise<void> {
    this.generation += 1;
    const mine = this.generation;
    this.busy(true);
    this.say(READING_LINE);
    try {
      const listed = await this.client.getApps();
      const unread: unknown[] = [];
      const rows = await inBatches(
        listed.apps,
        READ_AT_ONCE,
        (app) => this.rowOf(app, unread),
        // A reading something newer has taken the place of asks for no more runs.
        () => mine !== this.generation,
      );
      if (mine !== this.generation) return;
      this.rows = rows;
      this.forgetOldOpenings();
      this.draw();
      this.busy(false);
      if (unread.length > 0) await this.failUnread(unread, rows.filter((row) => row.app.state === 'ready').length);
      else this.say(rows.length === 0 ? NONE_LINE : '');
    } catch (error) {
      if (mine !== this.generation) {
        // A newer reading owns the list and the status: this one's failure is reported, and shown to no one.
        await showFailure(this.client, error, () => undefined);
        return;
      }
      // Never a list that is no longer true (docs/plans/archive/portal.md R6): the failure is shown in its place.
      this.rows = [];
      this.draw();
      this.busy(false);
      await this.fail(error);
    }
  }

  /**
   * The row of one application: why it cannot be opened, or whether its team runs; or, for one whose run could not be
   * read, that its state is not known, the failure kept in `unread`. A refused key and a stopping daemon are not
   * this application's but every route's, and are thrown: they fail the whole list.
   */
  private async rowOf(app: AppSummary, unread: unknown[]): Promise<Row> {
    if (app.state !== 'ready') return { app, problem: notReadyLine(app.state) };
    try {
      const { body } = await this.client.getRun(app.slug);
      return 'run' in body ? { app, team: teamState(body.run) } : { app, problem: body.error };
    } catch (error) {
      if (error instanceof PortalFailure && error.kind !== 'report') throw error;
      unread.push(error);
      return { app, unread: true };
    }
  }

  /**
   * Drops a note for an application no longer listed or no longer one that can be opened (its row gives a problem: a code
   * for it would be refused), and takes away a link whose code is too old to be offered.
   */
  private forgetOldOpenings(): void {
    const openable = new Set(this.rows.filter((row) => row.problem === undefined).map((row) => row.app.slug));
    [...this.openings].forEach(([slug, opening]) => {
      if (!openable.has(slug)) this.setOpening(slug, undefined);
      else if (opening.phase === 'link' && !codeIsFresh(opening.askedAt, this.now()))
        this.setOpening(slug, { phase: 'opened' });
    });
  }

  /** Sets what the page knows of a choice, and ends the timer of the link it replaces, if it was one. */
  private setOpening(slug: string, opening: Opening | undefined): void {
    const old = this.openings.get(slug);
    if (old?.phase === 'link') this.win.clearTimeout(old.timer);
    if (opening === undefined) this.openings.delete(slug);
    else this.openings.set(slug, opening);
  }

  /**
   * Chooses an application: asks for a code now, and either opens its page in a new tab at an address that holds it, or,
   * for the person whose tab did not open, shows a link that holds it.
   */
  private async choose(app: AppSummary, asked: Asked): Promise<void> {
    const { slug, title } = app;
    if (this.openings.get(slug)?.phase === 'asking') return;
    // What is left if the code does not come: nothing for a tab; for a link, the button that asked for it.
    const instead: Opening | undefined = asked === 'tab' ? undefined : { phase: 'opened' };
    this.setOpening(slug, { phase: 'asking', asked });
    this.say(asked === 'tab' ? `Asking the daemon to open ${title}…` : `Asking the daemon for a link to ${title}…`);
    // Counted from the request, not the answer: a code is never older than this page thinks it is.
    const askedAt = this.now();
    try {
      // An application with an API is always opened for this Mac's account, and the daemon refuses a user named for it.
      const { code } = await this.client.openApp(slug, app.api === undefined ? this.user : undefined);
      if (!codeIsFresh(askedAt, this.now())) {
        this.setOpening(slug, instead);
        this.say(`The code for ${title} came too late to use: choose ${asked === 'tab' ? 'Open' : AGAIN_TEXT} again.`);
        this.draw();
        return;
      }
      const address = appAddress(this.win.location.origin, slug, code);
      if (asked === 'link') {
        this.showLink(app, address, askedAt);
        return;
      }
      this.setOpening(slug, { phase: 'opened' });
      this.say(`Asked your browser to open ${title} in a new tab.`);
      // Its answer is null whether the tab opened or was blocked, so it says nothing, and the address goes no further.
      this.win.open(address, '_blank', OPEN_FEATURES);
      this.draw();
    } catch (error) {
      this.setOpening(slug, instead);
      this.draw();
      await this.fail(error);
    }
  }

  /** Shows the link for `address` under the application, and takes it away when its code is no longer fresh. */
  private showLink(app: AppSummary, address: string, askedAt: number): void {
    const { slug, title } = app;
    // The button the person chose is replaced by the link, so keyboard focus goes to it, unless they went elsewhere.
    const place = this.focused() === `again:${slug}` ? `link:${slug}` : undefined;
    const said = this.say(`Choose the link under ${title}. It works once.`);
    const left = CODE_FRESH_MS - (this.now() - askedAt);
    const timer = this.win.setTimeout(() => {
      this.setOpening(slug, { phase: 'opened' });
      if (this.said === said) this.say('');
      this.draw();
    }, left);
    this.setOpening(slug, { phase: 'link', address, askedAt, timer });
    this.draw(place);
  }

  /** The link's click: followed by the browser while its code is fresh, and then gone; else a new code is asked for. */
  private followed(app: AppSummary, click: Event): void {
    const { slug, title } = app;
    const opening = this.openings.get(slug);
    if (opening?.phase === 'link' && codeIsFresh(opening.askedAt, this.now())) {
      // A click on a link is never a blocked tab, so the browser opens it itself; a code works once, so it is gone.
      this.setOpening(slug, undefined);
      this.say(`Asked your browser to open ${title} in a new tab.`);
      // Drawn again a task later: the browser follows the link first, and it is not taken out of the page under it.
      this.win.setTimeout(() => {
        this.draw();
      }, NEXT_TASK_MS);
      return;
    }
    click.preventDefault();
    void this.choose(app, 'link');
  }

  /** Says a line in the view's live region, in place of what it said; the number of the saying, for a line to come. */
  private say(text: string): number {
    this.said += 1;
    this.status.textContent = text;
    return this.said;
  }

  /** Adds a line to what the saying numbered `said` said, if nothing has been said since. */
  private append(said: number, line: string): void {
    if (said === this.said) this.status.textContent += line;
  }

  /** Marks the list and its live region busy while a reading is out, so that a screen reader waits for what it says. */
  private busy(on: boolean): void {
    [this.status, this.list].forEach((node) => {
      if (on) node.setAttribute('aria-busy', 'true');
      else node.removeAttribute('aria-busy');
    });
  }

  /** Shows a failure in the live region, and reports it as every view does. */
  private async fail(error: unknown): Promise<void> {
    const said = this.say('');
    await showFailure(this.client, error, (line) => {
      this.append(said, line);
    });
  }

  /**
   * Says how many of the applications whose runs were asked for (`asked`: the ready ones) could not be read, and shows and
   * reports the first failure.
   */
  private async failUnread(unread: readonly unknown[], asked: number): Promise<void> {
    const said = this.say(
      `Could not read the team state of ${String(unread.length)} of ${String(asked)} ${asked === 1 ? 'application' : 'applications'}:\n`,
    );
    await showFailure(this.client, unread[0], (line) => {
      this.append(said, line);
    });
  }

  /** The `data-focus` key of the control the person is on, if it is one of this view's. */
  private focused(): string | null {
    const active = this.win.document.activeElement;
    return active instanceof HTMLElement ? active.getAttribute('data-focus') : null;
  }

  /**
   * Draws the rows, and puts the person's place back on the control they were on, or on `place` if one is given; on the
   * application's Open button when that control is gone, as a link is once it is followed.
   */
  private draw(place: string | undefined = this.focused() ?? undefined): void {
    const controls = new Map<string, HTMLElement>();
    this.list.replaceChildren(...this.rows.map((row) => this.entry(row, controls)));
    if (place === undefined) return;
    const open = `open:${place.slice(place.indexOf(':') + 1)}`;
    (controls.get(place) ?? controls.get(open))?.focus();
  }

  /** One application's entry: its words, its team, why it cannot be opened or the button that opens it, and a note. */
  private entry(row: Row, controls: Map<string, HTMLElement>): HTMLElement {
    const { app } = row;
    const doc = this.win.document;
    const parts: HTMLElement[] = [
      el(doc, 'h3', { class: 'app-title' }, app.title),
      el(doc, 'p', { class: 'app-summary' }, app.summary),
    ];
    if (row.team !== undefined) parts.push(el(doc, 'p', { class: 'app-team muted' }, `Team ${row.team}.`));
    else if (row.unread === true) parts.push(el(doc, 'p', { class: 'app-team muted' }, UNKNOWN_TEAM_LINE));
    if (row.problem === undefined) parts.push(this.button(app, controls));
    else parts.push(el(doc, 'p', { class: 'app-problem problem' }, `Cannot be opened: ${row.problem}.`));
    const opening = this.openings.get(app.slug);
    if (opening?.phase === 'opened' || (opening?.phase === 'asking' && opening.asked === 'link'))
      parts.push(this.again(app, controls));
    else if (opening?.phase === 'link') parts.push(this.link(app, opening.address, controls));
    return el(doc, 'li', { class: 'app', 'data-app': app.slug }, ...parts);
  }

  /** The button that chooses an application, named for it so that a screen reader says which one. */
  private button(app: AppSummary, controls: Map<string, HTMLElement>): HTMLElement {
    const place = `open:${app.slug}`;
    const button = el(
      this.win.document,
      'button',
      { type: 'button', class: 'app-open', 'aria-label': `Open ${app.title} in a new tab`, 'data-focus': place },
      'Open',
    );
    button.addEventListener('click', () => void this.choose(app, 'tab'));
    controls.set(place, button);
    return button;
  }

  /** What is left under an application the page asked a tab for: the button for a person whose tab did not open. */
  private again(app: AppSummary, controls: Map<string, HTMLElement>): HTMLElement {
    const doc = this.win.document;
    const place = `again:${app.slug}`;
    const button = el(
      doc,
      'button',
      {
        type: 'button',
        class: 'app-again',
        'aria-label': `${AGAIN_TEXT} Get a link to open ${app.title}`,
        'data-focus': place,
      },
      AGAIN_TEXT,
    );
    button.addEventListener('click', () => void this.choose(app, 'link'));
    controls.set(place, button);
    return el(doc, 'p', { class: 'app-note muted' }, button);
  }

  /** The link a fresh code opens: a real link, which the browser follows itself when it is chosen. */
  private link(app: AppSummary, address: string, controls: Map<string, HTMLElement>): HTMLElement {
    const doc = this.win.document;
    const place = `link:${app.slug}`;
    const link = el(
      doc,
      'a',
      { class: 'app-link', href: address, target: '_blank', rel: 'noopener noreferrer', 'data-focus': place },
      `Open ${app.title}`,
    );
    link.addEventListener('click', (click) => {
      this.followed(app, click);
    });
    // The middle button opens the link natively too, and fires `auxclick`, not `click`: followed as a click is, so that a
    // code it spent is not left in the page. (A choice from the browser's own menu cannot be seen; the 50 s bounds it.)
    link.addEventListener('auxclick', (click) => {
      if (click.button === MIDDLE_BUTTON) this.followed(app, click);
    });
    controls.set(place, link);
    return el(doc, 'p', { class: 'app-note muted' }, link);
  }
}
