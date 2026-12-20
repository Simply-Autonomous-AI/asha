// The portal's Applications view in the pinned headless browsers, each in Chromium and in Firefox, at desktop width and
// at 390 px (docs/plans/chat.md R36, step 17, A17), against the real daemon on a tree of three fixture applications:
// two ready, and one whose team is not installed. What it shows that the unit tests' fake page cannot: the list as the
// browser lays it out (nothing scrolls sideways at 390 px, a keyboard reaches each button by Tab, each has a name a
// screen reader says, the live region is rendered while it is empty); each application opened in a new tab by the
// browser itself, with no opener, no referrer, none of the portal's session storage and an address that holds a code
// of its own and nothing else, and that code nowhere in the portal's page afterwards; for a tab that did not open, the
// "Didn't open?" button, which asks for a fresh code and shows a link the person's own click opens, that goes when it is
// followed and after 50 s, and is not followed when its code is old by the page's clock though its timer did not run; one
// application whose state cannot be read, which keeps its row and its Open button; and the list read again when the
// person comes back to the tab.
//
// No result of a run is stated here, since one goes stale with the file: the file's count is the Testing page's, and a
// test written where no browser runs (the button, the link's end, the state not known, the Tab key, the rendered live
// region, the referrer) has every selector, wait and expectation read, never observed, until it runs on the studio Mac.
// The fixture shell (tests/helpers/apps-root.ts REPORTING_SHELL_JS) stands in for the real one, which trades the code
// and clears the address: it reports what the browser gave the new tab before any such work, which is the point.

import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { isOpeningCode } from '../../src/shared/opening-code.js';
import { putFixtureApps, type FixtureApp } from '../helpers/apps-root.js';
import { BROWSERS, launchBrowser } from '../helpers/browser.js';
import { portalHarness, type PortalHarness, type PortalPage } from '../helpers/portal-harness.js';

/** The portal's other browser tests' desktop window, and the phone's: 390 px wide, where nothing may scroll sideways. */
const DESKTOP_WIDTH = 1280;
const DESKTOP_HEIGHT = 800;
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;
const DESKTOP = { width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT };
const PHONE = { width: PHONE_WIDTH, height: PHONE_HEIGHT };
const SIZES = [
  ['desktop', DESKTOP],
  ['phone', PHONE],
] as const;
const TEST_TIMEOUT_MS = 60_000;
const WAIT_MS = 5_000;
/** Further than the page treats a code as fresh (50 s), and short of the daemon's 60 s: old to the page alone. */
const PAST_FRESH_MS = 55_000;

/** A summary with no space in it, nearly as long as a manifest may make one: it must wrap, not push the page sideways. */
const UNBROKEN_WORD = 'unbroken';
const UNBROKEN_TIMES = 18;
const UNBROKEN = UNBROKEN_WORD.repeat(UNBROKEN_TIMES);
const APPS: readonly FixtureApp[] = [
  { slug: 'notes', title: 'Notes', summary: 'Keep notes with a team of agents.', installed: true },
  { slug: 'sketch', title: 'Sketchpad', summary: UNBROKEN, installed: true },
  { slug: 'ghost', title: 'Ghost', summary: 'Its team is gone.', installed: false },
];
const OPEN_ROUTE = 'POST /v1/apps/open';
/** Codes asked for: two applications chosen, or a tab and then the link for it; and a link asked for again. */
const TWO_CODES = 2;
const THREE_CODES = 3;

/** What the fixture shell reports of the tab an application was opened in. */
interface TabReport {
  readonly opener: 'none' | 'present';
  readonly storage: string[];
  readonly hash: string;
  readonly path: string;
  readonly referrer: string;
}

/** The names the page holds in a page-side scope, which this file (typed for Node) has no DOM types for. */
interface PageSide {
  readonly document: {
    readonly documentElement: { readonly scrollWidth: number; readonly clientWidth: number };
    readonly activeElement: { getAttribute(name: string): string | null } | null;
    dispatchEvent(event: unknown): boolean;
    getElementById(id: string): unknown;
  };
  getComputedStyle(node: unknown): { readonly display: string };
  readonly sessionStorage: { readonly length: number; key(index: number): string | null };
  readonly Event: new (type: string) => unknown;
}

/** Whether the page's document is no wider than its window: the page's one sideways scroll test. */
const fits = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const { documentElement } = (globalThis as unknown as PageSide).document;
    return documentElement.scrollWidth <= documentElement.clientWidth;
  });

/** The `display` the browser computed for the element `id`: `none` when it is not rendered, which an empty live region must be. */
const displayOf = (page: Page, id: string): Promise<string> =>
  page.evaluate((target) => {
    const side = globalThis as unknown as PageSide;
    return side.getComputedStyle(side.document.getElementById(target)).display;
  }, id);

/** The `data-focus` key of the control that has keyboard focus: which button or link the person is on. */
const focusedControl = (page: Page): Promise<string | null> =>
  page.evaluate(() => (globalThis as unknown as PageSide).document.activeElement?.getAttribute('data-focus') ?? null);

/** The keys of the session storage the portal's own tab holds. */
const storageKeys = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const side = globalThis as unknown as PageSide;
    return Array.from({ length: side.sessionStorage.length }, (_each, at) => side.sessionStorage.key(at) ?? '');
  });

/** What the fixture shell wrote into the new tab: waits for it, as the tab loads. */
async function reportOf(tab: Page): Promise<TabReport> {
  await tab.waitForLoadState();
  await expect.poll(() => tab.locator('#app').textContent(), { timeout: WAIT_MS }).not.toBe('');
  return JSON.parse(present(await tab.locator('#app').textContent(), 'the tab’s report')) as TabReport;
}

/** The opening code in an address's fragment, which holds it alone. */
function codeOf(hash: string): string {
  const fields = new URLSearchParams(hash.slice(1));
  expect([...fields.keys()]).toEqual(['o']);
  const code = present(fields.get('o'), 'the fragment’s code');
  expect(isOpeningCode(code)).toBe(true);
  return code;
}

/** How many opening codes the portal has asked for. */
const asked = (p: PortalPage): number => p.requests.filter((each) => each === OPEN_ROUTE).length;

/** The entry of an application in the list. */
const entryOf = (page: Page, slug: string) => page.locator(`#apps-list > li[data-app="${slug}"]`);

/** Shows the Applications view, and waits until it lists every fixture application. */
async function showApps(page: Page, count = APPS.length): Promise<void> {
  await page.locator('#tab-apps').click();
  await expect.poll(() => page.locator('#apps-list > li').count(), { timeout: WAIT_MS }).toBe(count);
}

/** Chooses an application with its button, and gives the new tab the browser opened. */
async function choose(p: PortalPage, slug: string): Promise<Page> {
  const [tab] = await Promise.all([p.context.waitForEvent('page'), entryOf(p.page, slug).locator('.app-open').click()]);
  return tab;
}

/** An init script that stands in for a popup blocker: `window.open` answers null and opens nothing. */
const BLOCK_OPEN = 'window.open = () => null;';

BROWSERS.forEach((name) => {
  SIZES.forEach(([size, viewport]) => {
    describe(`the portal's Applications view in ${name} at ${size} width`, { timeout: TEST_TIMEOUT_MS }, () => {
      let browser: Browser;
      let h: PortalHarness;
      /** The page this test opened: none if `open` itself threw, which `afterEach` must not read as one. */
      let opened: PortalPage | undefined;
      let p: PortalPage;
      beforeAll(async () => {
        browser = await launchBrowser(name);
      });
      afterAll(async () => {
        await browser.close();
      });
      beforeEach(async () => {
        opened = undefined;
        h = await portalHarness({ prepare: (root) => putFixtureApps(root, APPS) });
      });
      afterEach(async () => {
        // The daemon is closed whether or not a page was opened, and whether or not closing the page failed.
        try {
          await opened?.context.close();
        } finally {
          await h.close();
        }
      });

      /** Opens the portal as alice at this size, and keeps it for `afterEach`. */
      async function openPortal(
        more: { readonly clock?: boolean; readonly before?: (page: Page) => Promise<void> } = {},
      ): Promise<PortalPage> {
        opened = await h.open(browser, 'alice', { viewport, commandLine: false, ...more });
        p = opened;
        return p;
      }

      it('lists each application with its title, its line and its team, says why one cannot be opened, and asks for no code', async () => {
        await openPortal();
        await showApps(p.page);
        expect([
          await entryOf(p.page, 'notes').locator('.app-title').textContent(),
          await entryOf(p.page, 'notes').locator('.app-summary').textContent(),
          await entryOf(p.page, 'notes').locator('.app-team').textContent(),
          await entryOf(p.page, 'sketch').locator('.app-title').textContent(),
          await entryOf(p.page, 'sketch').locator('.app-summary').textContent(),
          await entryOf(p.page, 'ghost').locator('.app-problem').textContent(),
          await entryOf(p.page, 'ghost').locator('.app-open').count(),
          asked(p),
        ]).toEqual([
          'Notes',
          'Keep notes with a team of agents.',
          'Team not running.',
          'Sketchpad',
          UNBROKEN,
          'Cannot be opened: its team, ghost_team, is not installed.',
          0,
          0,
        ]);
        expect(p.errors).toEqual([]);
        expect(p.violations).toEqual([]);
      });

      it('has no sideways scroll, with the list drawn, with the button under an application and with the link that takes its place', async () => {
        await openPortal({
          before: async (page) => {
            await page.addInitScript({ content: BLOCK_OPEN });
          },
        });
        await showApps(p.page);
        expect(await fits(p.page)).toBe(true);
        await entryOf(p.page, 'sketch').locator('.app-open').click();
        await entryOf(p.page, 'sketch').locator('.app-again').waitFor();
        expect(await fits(p.page)).toBe(true);
        await entryOf(p.page, 'sketch').locator('.app-again').click();
        await entryOf(p.page, 'sketch').locator('.app-link').waitFor();
        expect(await fits(p.page)).toBe(true);
      });

      it('names the list, its status and each button, as a screen reader says them, and renders the status while it is empty', async () => {
        await openPortal();
        await showApps(p.page);
        expect([
          await p.page.getByRole('list', { name: 'Applications' }).count(),
          await p.page.getByRole('button', { name: 'Open Notes in a new tab' }).count(),
          await p.page.getByRole('button', { name: 'Open Sketchpad in a new tab' }).count(),
          await p.page.getByRole('button', { name: 'Open Ghost in a new tab' }).count(),
        ]).toEqual([1, 1, 1, 0]);
        expect(await p.page.locator('#apps-status').getAttribute('aria-live')).toBe('polite');
        // Empty (a reading that found nothing to say), and still rendered: a region that is not may lose its first line.
        expect([await p.page.locator('#apps-status').textContent(), await displayOf(p.page, 'apps-status')]).toEqual([
          '',
          'block',
        ]);
      });

      it('opens each application in a new tab with no opener, no referrer, none of the portal’s storage, and a code of its own and nothing else in its address', async () => {
        await openPortal();
        // The portal's own tab holds its credential: so the new tab's holding none is the browser's doing.
        expect(await storageKeys(p.page)).toContain('asha.credential');
        await showApps(p.page);
        expect(asked(p)).toBe(0);
        const notes = await choose(p, 'notes');
        const first = await reportOf(notes);
        expect(asked(p)).toBe(1);
        const sketch = await choose(p, 'sketch');
        const second = await reportOf(sketch);
        expect(asked(p)).toBe(TWO_CODES);
        expect([
          first.opener,
          first.storage,
          first.path,
          first.referrer,
          second.opener,
          second.storage,
          second.path,
          second.referrer,
        ]).toEqual(['none', [], '/apps/notes/', '', 'none', [], '/apps/sketch/', '']);
        const [one, two] = [codeOf(first.hash), codeOf(second.hash)];
        expect(one).not.toBe(two);
        // Nothing of the portal's key in either address.
        expect([notes.url().includes(h.credential), sketch.url().includes(h.credential)]).toEqual([false, false]);
        // And a code handed to a tab is nowhere in the portal's page afterwards: no link, no address, no attribute.
        const portalHtml = await p.page.content();
        expect([
          portalHtml.includes(one),
          portalHtml.includes(two),
          await p.page.locator('#apps-list a').count(),
        ]).toEqual([false, false, 0]);
      });

      it('opens an application chosen by the keyboard alone: Tab from Refresh reaches its button, Enter opens it', async () => {
        await openPortal();
        await showApps(p.page);
        await p.page.locator('#apps-refresh').focus();
        await p.page.keyboard.press('Tab');
        expect(await focusedControl(p.page)).toBe('open:notes');
        const [tab] = await Promise.all([p.context.waitForEvent('page'), p.page.keyboard.press('Enter')]);
        expect((await reportOf(tab)).path).toBe('/apps/notes/');
      });

      describe('when the tab did not open', () => {
        /** Chooses Notes in a page whose `window.open` opens nothing, and waits for the button it leaves. */
        async function blocked(clock = false): Promise<void> {
          await openPortal({
            clock,
            before: async (page) => {
              await page.addInitScript({ content: BLOCK_OPEN });
            },
          });
          await showApps(p.page);
          await entryOf(p.page, 'notes').locator('.app-open').click();
          await entryOf(p.page, 'notes').locator('.app-again').waitFor();
        }

        it('leaves only a small button, no link and no code, and says only that it opened the tab', async () => {
          await blocked();
          const entry = entryOf(p.page, 'notes');
          expect([
            await p.page.locator('#apps-status').textContent(),
            await entry.locator('.app-again').textContent(),
            await entry.locator('a').count(),
            asked(p),
          ]).toEqual(['Asked your browser to open Notes in a new tab.', "Didn't open?", 0, 1]);
          expect(await p.page.getByRole('button', { name: "Didn't open? Get a link to open Notes" }).count()).toBe(1);
          // The code handed to window.open is not in the page at all: no address with a fragment is left in it.
          expect(await p.page.content()).not.toContain('/apps/notes/#o=');
        });

        it('“Didn’t open?” asks for a fresh code and shows a link the person’s own click opens: same page, new tab, no opener, no storage, no referrer', async () => {
          await blocked();
          const entry = entryOf(p.page, 'notes');
          await entry.locator('.app-again').click();
          const link = entry.locator('.app-link');
          await link.waitFor();
          expect([await link.getAttribute('target'), await link.getAttribute('rel'), asked(p)]).toEqual([
            '_blank',
            'noopener noreferrer',
            TWO_CODES,
          ]);
          const code = codeOf(new URL(present(await link.getAttribute('href'), 'the link’s address')).hash);
          const [tab] = await Promise.all([p.context.waitForEvent('page'), link.click()]);
          const report = await reportOf(tab);
          expect([report.opener, report.storage, report.referrer, report.path, codeOf(report.hash), asked(p)]).toEqual([
            'none',
            [],
            '',
            '/apps/notes/',
            code,
            TWO_CODES,
          ]);
          // The link goes when it is followed: nothing is left of the code in the page.
          await expect.poll(() => entry.locator('.app-link').count(), { timeout: WAIT_MS }).toBe(0);
          expect([await entry.locator('a').count(), (await p.page.content()).includes(code)]).toEqual([0, false]);
        });

        it('takes the link away after 50 seconds if it was not followed, and the button is back', async () => {
          await blocked(true);
          const entry = entryOf(p.page, 'notes');
          await entry.locator('.app-again').click();
          await entry.locator('.app-link').waitFor();
          await p.page.clock.fastForward(PAST_FRESH_MS);
          await expect.poll(() => entry.locator('.app-link').count(), { timeout: WAIT_MS }).toBe(0);
          expect([await entry.locator('.app-again').count(), await entry.locator('a').count()]).toEqual([1, 0]);
        });

        it('does not follow a link whose code is old by the page’s clock though its timer did not run: it asks for another', async () => {
          await blocked(true);
          const entry = entryOf(p.page, 'notes');
          await entry.locator('.app-again').click();
          const link = entry.locator('.app-link');
          await link.waitFor();
          const old = codeOf(new URL(present(await link.getAttribute('href'), 'the link’s address')).hash);
          // The Mac slept: the clock moves on and no timer runs.
          const now = await p.page.evaluate(() => Date.now());
          await p.page.clock.setSystemTime(now + PAST_FRESH_MS);
          await link.click();
          await expect.poll(() => asked(p), { timeout: WAIT_MS }).toBe(THREE_CODES);
          await expect
            .poll(async () => entry.locator('.app-link').getAttribute('href'), { timeout: WAIT_MS })
            .not.toContain(old);
          // No tab opened for the old code.
          expect(p.context.pages()).toHaveLength(1);
          const fresh = codeOf(
            new URL(present(await entry.locator('.app-link').getAttribute('href'), 'the link’s address')).hash,
          );
          const [tab] = await Promise.all([p.context.waitForEvent('page'), entry.locator('.app-link').click()]);
          expect(codeOf((await reportOf(tab)).hash)).toBe(fresh);
        });
      });

      it('keeps the row and the Open button of an application whose state cannot be read, and says its state is not known', async () => {
        await openPortal({
          before: async (page) => {
            await page.route('**/v1/apps/run?app=sketch', async (route) => {
              await route.fulfill({ status: 500, json: { error: 'the run could not be read' } });
            });
          },
        });
        await showApps(p.page);
        expect([
          await entryOf(p.page, 'notes').locator('.app-team').textContent(),
          await entryOf(p.page, 'sketch').locator('.app-team').textContent(),
          await entryOf(p.page, 'sketch').locator('.app-open').count(),
          await entryOf(p.page, 'ghost').locator('.app-problem').count(),
        ]).toEqual(['Team not running.', 'Team state not known.', 1, 1]);
        expect(await p.page.locator('#apps-status').textContent()).toContain(
          'Could not read the team state of 1 of 2 applications',
        );
        // Opening needs no run: it opens.
        const tab = await choose(p, 'sketch');
        expect((await reportOf(tab)).path).toBe('/apps/sketch/');
      });

      it('reads the list again when the person comes back to the tab', async () => {
        let hidden = false;
        await openPortal({
          before: async (page) => {
            await page.route('**/v1/apps', async (route) => {
              const real = await route.fetch();
              const body = (await real.json()) as { apps: { slug: string }[] };
              await route.fulfill({
                response: real,
                json: hidden ? { ...body, apps: body.apps.filter((each) => each.slug !== 'notes') } : body,
              });
            });
          },
        });
        await showApps(p.page);
        hidden = true;
        // The person leaves the tab and comes back: the page is told so, as a browser tells it.
        await p.page.evaluate(() => {
          const side = globalThis as unknown as PageSide;
          Object.defineProperty(side.document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          side.document.dispatchEvent(new side.Event('visibilitychange'));
          Object.defineProperty(side.document, 'visibilityState', { configurable: true, get: () => 'visible' });
          side.document.dispatchEvent(new side.Event('visibilitychange'));
        });
        await expect.poll(() => p.page.locator('#apps-list > li').count(), { timeout: WAIT_MS }).toBe(APPS.length - 1);
        expect(await entryOf(p.page, 'notes').count()).toBe(0);
      });
    });
  });
});
