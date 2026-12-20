// Counter's page in the pinned headless browsers, over a real daemon with the real agent SDK in a child process
// (docs/plans/chat.md, step 12b; R37, R40, R128, R129; design 6.8): the first browser test of any application's local page,
// and the pattern Chat's own is written from. What is real: the daemon; the shell it serves, compiled from this tree
// (tests/helpers/apps-browser.ts); the member, a `node` process running the image's compiled agent
// (tests/helpers/child-process-runtime.ts); the address a person opens, which is `asha --app counter` itself run against
// the daemon, its forwarding file opened by the browser. What is not: the container runtime and the model server are the
// fakes the other integration tests use, and Counter's reply to a message is its own code, so no model runs.
//
// Each case runs in Chromium and in Firefox, at the desktop's size (1280x800) and the phone's (390x844), over a daemon of
// its own. What a person sees is what is asserted, by role and name: the page's own words, never a class or an id. Every
// wait is on a condition, bounded; none is a sleep. What no page may do is asserted in every state a case reaches, in both
// browsers, and not only at its end: scroll sideways (its `scrollWidth` against its width), ask for an address that is not
// the daemon's (any page of the context), be given an answer of 400 or more that the case did not provoke (the statuses
// the browser reports, the same in both), or put an error in the console. One gap: the guard on requests reads the
// context's, which in Chromium include a popup's and a worker's, and in Firefox include neither, so a request of a popup
// or of a worker is caught in Chromium only; in Firefox the guard covers the page and its own frames.

import { pathToFileURL } from 'node:url';

import type { Browser, Locator, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { buildAgents, type BuiltAgents } from '../helpers/agent-process-build.js';
import {
  DESKTOP,
  PHONE,
  compileShell,
  followFile,
  newPage,
  openingAddress,
  putShell,
  sidewaysScroll,
  type CompiledShell,
  type OpenedPage,
  type OpeningAddress,
  type Viewport,
} from '../helpers/apps-browser.js';
import { AppsWorld, isRecord, until, within, type AppKey } from '../helpers/apps-world.js';
import { BROWSERS, launchBrowser } from '../helpers/browser.js';
import { builtPortal } from '../helpers/portal-folders.js';
import { slugOfTestApp } from '../helpers/test-apps.js';

/** Counter's slug, the segment its page is at and `asha --app` takes: not the folder's name (R248). */
const SLUG = slugOfTestApp('counter');
/** The longest any wait of a case takes before it fails, naming what it waited for. */
const WAIT_MS = 30_000;
/** What an event the page was already told of takes to show: the page has the answer, it only has to draw it. */
const SHORT_MS = 5_000;
/** A case starts a daemon, a member and a browser page, and a change waits for its checkpoint: far inside this. */
const CASE_MS = 90_000;
/** A case that stops a team, starts it from a second tab and follows it takes a second start and a stop more. */
const LONG_CASE_MS = 150_000;
/** Compiling the shell and the image's agent takes seconds; the bound is for a Mac that is busy. */
const SETUP_MS = 120_000;
/** One word of this many characters, which no line of a phone's width holds. */
const LONG_WORD = 200;

let agents: BuiltAgents | undefined;
let shell: CompiledShell | undefined;

beforeAll(async () => {
  const [built, compiled] = await Promise.allSettled([buildAgents(['suite-app-counter']), compileShell()]);
  agents = built.status === 'fulfilled' ? built.value : undefined;
  shell = compiled.status === 'fulfilled' ? compiled.value : undefined;
  // Whichever half was made is kept for `afterAll` to remove; the one that failed is the setup's failure.
  if (built.status === 'rejected') throw built.reason;
  if (compiled.status === 'rejected') throw compiled.reason;
}, SETUP_MS);

afterAll(async () => {
  await agents?.remove();
  await shell?.remove();
});

/** What Counter's own code answers the person's `n`-th message `text`, when the person has `held` counters. */
function replyTo(n: number, text: string, held: number): string {
  const words = text.split(/\s+/u).filter((word) => word !== '').length;
  return `Message ${String(n)}: ${String(words)} words, ${String(text.length)} characters; ${String(held)} counters.`;
}

/** What the page says while the team that keeps its counters is stopped, and while a prompt waits for the team. */
const STOPPED = 'The counters are kept by the team, which is stopped. Send a prompt to start it.';
const STARTING = 'Starting Counter…';

/** The page's words that the case reads, found as a person finds them: by role and name. */
function regions(page: Page) {
  return {
    prompt: page.getByRole('textbox', { name: 'Prompt' }),
    send: page.getByRole('button', { name: 'Send prompt' }),
    starting: page.getByRole('status', { name: 'Start status' }),
    waiting: page.getByRole('list', { name: 'Waiting prompts' }).getByRole('listitem'),
    steps: page.getByRole('list', { name: 'Start steps' }).getByRole('listitem'),
    replies: page.getByRole('list', { name: 'Replies' }).getByRole('listitem'),
    stopped: page.getByRole('status', { name: 'Counters status' }),
    newName: page.getByRole('textbox', { name: 'New counter name' }),
    create: page.getByRole('button', { name: 'Create counter' }),
    problem: page.getByRole('alert'),
    counters: page.getByRole('list', { name: 'Counters' }).getByRole('listitem'),
    changes: page.getByRole('list', { name: 'Changes' }).getByRole('listitem'),
  };
}

/** One counter's line by its name, and the controls and the count in it. */
function counterRow(page: Page, name: string): { readonly count: Locator; readonly line: Locator } {
  const line = regions(page).counters.filter({ has: page.getByText(name, { exact: true }) });
  return { line, count: line.getByRole('status') };
}

/** Waits until the texts of `items` are exactly `expected`, in order. */
async function expectTexts(items: Locator, expected: readonly string[], ms = WAIT_MS): Promise<void> {
  await expect.poll(() => items.allInnerTexts(), { timeout: ms }).toEqual(expected);
}

/** Waits until `locator`'s text is exactly `expected`. */
async function expectText(locator: Locator, expected: string, ms = WAIT_MS): Promise<void> {
  await expect.poll(() => locator.innerText(), { timeout: ms }).toBe(expected);
}

/** The answers of 400 or more a case provokes on purpose: exactly these, or at most so many of each (a race decides). */
type Provoked = { readonly exactly: readonly number[] } | { readonly atMost: Readonly<Record<number, number>> };

const NONE: Provoked = { exactly: [] };

/** Statuses in ascending order. */
const byStatus = (a: number, b: number): number => a - b;

/** How many of each status a case may provoke. */
function allowance(provoked: Provoked): Map<number, number> {
  const counts = new Map<number, number>();
  if ('atMost' in provoked) {
    for (const [status, count] of Object.entries(provoked.atMost)) counts.set(Number(status), count);
  } else {
    for (const status of provoked.exactly) counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return counts;
}

/**
 * The console's errors that are not the browser's own line for an answer the case provoked on purpose: Chromium logs
 * "Failed to load resource: the server responded with a status of 409" for each answer of that status a page's call is
 * given, Firefox logs none. The answers themselves are asserted by their statuses, the same in both.
 */
function unexplainedErrors(errors: readonly string[], provoked: Provoked): string[] {
  const left = allowance(provoked);
  return errors.filter((line) => {
    const status = /^Failed to load resource: the server responded with a status of (\d+) /u.exec(line)?.[1];
    const allowed = status === undefined ? 0 : (left.get(Number(status)) ?? 0);
    if (allowed === 0) return true;
    left.set(Number(status), allowed - 1);
    return false;
  });
}

/** The page does not scroll sideways now: its widest content against the width it is shown in. */
async function expectFits(page: Page): Promise<void> {
  const { scrollWidth, width } = await sidewaysScroll(page);
  expect(
    scrollWidth,
    `the page scrolls sideways: it is ${String(scrollWidth)} wide in ${String(width)}`,
  ).toBeLessThanOrEqual(width);
}

for (const name of BROWSERS) {
  for (const viewport of [DESKTOP, PHONE]) {
    describeCases(name, viewport);
  }
}

/** One case's daemon, its page and what the page met. */
interface Visit {
  readonly world: AppsWorld;
  readonly opened: OpenedPage;
  readonly address: OpeningAddress;
  /** The daemon's address when the page was opened: the only one the page may ask for, though the daemon be restarted. */
  readonly origin: string;
  /** An application key of the same person, for what happens outside the page. */
  readonly outside: AppKey;
}

function describeCases(name: (typeof BROWSERS)[number], viewport: Viewport): void {
  describe(
    `Counter's page in ${name} at ${viewport.name} (${String(viewport.width)}x${String(viewport.height)})`,
    {
      timeout: CASE_MS,
    },
    () => {
      let browser: Browser | undefined;
      let world: AppsWorld | undefined;
      const pages: OpenedPage[] = [];

      beforeAll(async () => {
        browser = await launchBrowser(name);
      });
      afterAll(async () => {
        await browser?.close();
      });
      afterEach(async () => {
        const closing = world;
        world = undefined;
        try {
          await Promise.all(pages.splice(0).map((each) => each.context.close()));
        } finally {
          await closing?.close();
        }
      });

      /** A page of its own in this browser, at this size, bounded. */
      async function pageOf(): Promise<OpenedPage> {
        const opened = await newPage(present(browser, 'the launched browser'), viewport);
        opened.page.setDefaultTimeout(WAIT_MS);
        pages.push(opened);
        return opened;
      }

      /** A daemon holding Counter, started (or not) as the case needs, and the page opened as `asha --app counter` opens it. */
      async function visit(options: { readonly up: boolean }): Promise<Visit> {
        const made = await AppsWorld.make(present(agents, 'the built agents'), ['counter'], builtPortal());
        world = made;
        await putShell(made, present(shell, 'the compiled shell'));
        await made.start();
        const outside = await made.keyOf('counter');
        if (options.up) await made.run('counter', outside);
        const origin = made.base;
        const address = await openingAddress(made, SLUG);
        const opened = await pageOf();
        await followFile(opened, address);
        await regions(opened.page).create.waitFor();
        return { world: made, opened, address, origin, outside };
      }

      /**
       * What no page may do, as far as the case has gone: scroll sideways, ask for an address that is not the daemon's
       * (the forwarding file `asha --app` wrote, which Chromium lists among a page's requests and Firefox does not, is the
       * browser's own load before the page and the one other address there may be), be given an answer of 400 or more that
       * the case did not provoke, or write an error in the console.
       */
      async function expectWellBehaved(
        visited: Visit,
        provoked: Provoked = NONE,
        opened: OpenedPage = visited.opened,
      ): Promise<void> {
        await expectFits(opened.page);
        const forwarding = pathToFileURL(visited.address.file).href;
        expect(opened.requests.filter((url) => !url.startsWith(`${visited.origin}/`) && url !== forwarding)).toEqual(
          [],
        );
        if ('exactly' in provoked)
          expect([...opened.statuses].sort(byStatus)).toEqual([...provoked.exactly].sort(byStatus));
        else {
          const left = allowance(provoked);
          expect(opened.statuses.filter((status) => (left.get(status) ?? 0) === 0)).toEqual([]);
          for (const status of opened.statuses) left.set(status, (left.get(status) ?? 0) - 1);
          expect([...left.values()].filter((count) => count < 0)).toEqual([]);
        }
        expect(unexplainedErrors(opened.errors, provoked)).toEqual([]);
      }

      /**
       * Runs `body` while a start is held at the container runtime, so that what the page says while it starts can be read,
       * then lets the start go and waits for it to end, whatever became of `body`. A start that does not end in time fails
       * the case when `body` did not; when `body` failed, its failure is the case's and is thrown as it is, and the start's
       * own failure is written to stderr after it, so that a reader finds the cause first and loses nothing.
       *
       * `body` is given `held()`, which resolves once the start has reached the hold. The page lists a prompt as waiting
       * from the press of Send, before its request has reached the daemon, so nothing the page shows says the daemon holds
       * it; the start reaching the container runtime does, since the daemon holds a prompt before it begins its start.
       */
      async function whileStarting(visited: Visit, body: (held: () => Promise<void>) => Promise<void>): Promise<void> {
        const { reached, released } = holdingStart(visited);
        try {
          await body(() => within(reached, 'the start to reach the container runtime'));
        } catch (failure) {
          await released().catch((ending: unknown) => {
            process.stderr.write(
              `the held start did not end either: ${ending instanceof Error ? ending.message : String(ending)}\n`,
            );
          });
          throw failure;
        }
        await released();
      }

      /**
       * A start held at the container runtime until it is released: `reached` resolves when a start arrives at the hold, and
       * `released` lets it go and waits for it to end.
       */
      function holdingStart(visited: Visit): {
        readonly reached: Promise<void>;
        readonly released: () => Promise<void>;
      } {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let arrive: () => void = () => undefined;
        const reached = new Promise<void>((resolve) => {
          arrive = resolve;
        });
        visited.world.runtime.onEnsureReady = () => {
          arrive();
          return gate;
        };
        const released = async (): Promise<void> => {
          release();
          visited.world.runtime.onEnsureReady = () => Promise.resolve(undefined);
          // The start ends before the case does, whatever became of it: its staging writes into the world's folders, which
          // the teardown removes (the daemon's stop does not wait for a launch still staging).
          await until('the start to end', async () => {
            const prompts = (await visited.world.runState('counter', visited.outside)).body['prompts'];
            return Array.isArray(prompts) && !prompts.some((each) => isRecord(each) && each['state'] === 'held')
              ? true
              : undefined;
          });
        };
        return { reached, released };
      }

      it('opens by the one-time address `asha --app` gives, leaves no code in the address bar, and refuses that address again in words', async () => {
        const visited = await visit({ up: true });
        const { page } = visited.opened;
        const code = present(/#o=([0-9a-f]{64})$/u.exec(visited.address.address)?.[1], 'the code in the address');
        // What the command printed is the page's address and nothing of the code; the code is in the file it wrote.
        expect(visited.address.printed).toBe(`app: ${visited.origin}/apps/${SLUG}/\n`);
        expect(page.url()).toBe(`${visited.origin}/apps/${SLUG}/`);
        await page.getByRole('heading', { name: 'Counter' }).first().waitFor();
        // The browser was sent to the address with the code, and the page took the code out of it at once: no address the
        // page is taken to afterwards, and no request it makes, holds it.
        expect(visited.opened.navigations.filter((url) => url.includes(code))).toEqual([visited.address.address]);
        expect(visited.opened.navigations.at(-1)).toBe(`${visited.origin}/apps/${SLUG}/`);
        expect(visited.opened.requests.filter((url) => url.includes(code))).toEqual([]);

        // The same address in another tab, which holds nothing of the first: the code was spent.
        const second = await pageOf();
        await second.page.goto(visited.address.address);
        await second.page.getByText(`Open this application again with asha --app ${SLUG}.`).waitFor();
        expect(second.page.url()).toBe(`${visited.origin}/apps/${SLUG}/`);
        expect(await regions(second.page).create.count()).toBe(0);
        await expectWellBehaved(visited, { exactly: [401] }, second);
        // And the first tab goes on as it was: it holds its own key.
        await regions(page).newName.fill('alpha');
        await regions(page).create.click();
        await counterRow(page, 'alpha').count.waitFor();
        await expectWellBehaved(visited);
      });

      it("creates, changes and deletes counters by the page's own controls, shows a refusal in the application's words, and shows a change made outside the page without a reload", async () => {
        const visited = await visit({ up: true });
        const { page } = visited.opened;
        const here = regions(page);
        const loads = visited.opened.navigations.length;

        await here.newName.fill('alpha');
        await here.create.click();
        await expectText(counterRow(page, 'alpha').count, '0');
        expect(await here.newName.inputValue()).toBe('');
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Add 1 to alpha' }).click();
        await expectText(counterRow(page, 'alpha').count, '1');
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Add 1 to alpha' }).click();
        await expectText(counterRow(page, 'alpha').count, '2');
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Subtract 1 from alpha' }).click();
        await expectText(counterRow(page, 'alpha').count, '1');
        // Each change the person made is told back by the application's stream, in order.
        await expectTexts(here.changes, [
          'created c1 alpha at 0',
          'changed c1 alpha at 1',
          'changed c1 alpha at 2',
          'changed c1 alpha at 1',
        ]);
        await expectFits(page);

        // A name that is taken: the application's own refusal, in its words, which stays on the page.
        await here.newName.fill('alpha');
        await here.create.click();
        await expectText(here.problem, 'name_taken: a counter of that name exists');
        expect(await here.newName.inputValue()).toBe('alpha');
        await expectFits(page);
        // A refusal stays until the person's next action: the page read its counters again after it, and a counter made
        // outside the page, with another key of the same person and told by the stream, is shown beside the words.
        const outside = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown) =>
          visited.world.call('counter', visited.outside, method, path, { body });
        expect((await outside('POST', '/counters', { name: 'beta' })).status).toBe(200);
        await expectText(counterRow(page, 'beta').count, '0');
        await expectText(here.problem, 'name_taken: a counter of that name exists');
        await here.newName.fill('');

        // Below zero is refused the same way, and the count stays.
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Subtract 1 from alpha' }).click();
        await expectText(counterRow(page, 'alpha').count, '0');
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Subtract 1 from alpha' }).click();
        await expectText(here.problem, 'below_zero: a counter cannot count below zero');
        await expectText(counterRow(page, 'alpha').count, '0');
        await expectFits(page);

        // More outside the page: told by the stream, shown with nothing reloaded, and the refusal stays through it all.
        expect((await outside('PATCH', '/counters/c2', { add: 7 })).status).toBe(200);
        await expectText(counterRow(page, 'beta').count, '7');
        expect((await outside('PATCH', '/counters/c1', { name: 'alpha-2' })).status).toBe(200);
        await counterRow(page, 'alpha-2').count.waitFor();
        await expectText(here.problem, 'below_zero: a counter cannot count below zero');
        await expectTexts(here.changes.filter({ hasText: 'beta' }), ['created c2 beta at 0', 'changed c2 beta at 7']);

        // Deleted by the page's own control.
        await counterRow(page, 'beta').line.getByRole('button', { name: 'Delete beta' }).click();
        await expect.poll(() => counterRow(page, 'beta').line.count(), { timeout: WAIT_MS }).toBe(0);
        expect((await outside('DELETE', '/counters/c1', undefined)).status).toBe(200);
        await expect.poll(() => here.counters.count(), { timeout: WAIT_MS }).toBe(0);
        expect(visited.opened.navigations).toHaveLength(loads);
        await expectWellBehaved(visited, { exactly: [409, 409] });
      });

      it("starts a stopped team with a prompt pressed twice: says so while it starts, sends one prompt, then shows the reply, and the stream and the counters are the page's own once it is up", async () => {
        const visited = await visit({ up: false });
        const { page } = visited.opened;
        const here = regions(page);
        // One word that no line holds: the box, the waiting list and every line after it must wrap it.
        const text = 'w'.repeat(LONG_WORD);
        // The team is stopped: the page says why it has no counters, and asks nothing of it.
        await expectText(here.stopped, STOPPED);
        await expectFits(page);

        await whileStarting(visited, async (held) => {
          await here.prompt.fill(text);
          await here.send.click();
          await expectText(here.starting, STARTING);
          await expectTexts(here.waiting, [text]);
          // The team is on its way, not stopped, and the box takes no more and Send is not pressable meanwhile.
          await expectText(here.stopped, '', SHORT_MS);
          expect(await here.prompt.isEditable()).toBe(false);
          expect(await here.send.isDisabled()).toBe(true);
          // A second press changes nothing: the one prompt is still the only one listed and the only one the daemon holds.
          await here.send.click({ force: true });
          await expectTexts(here.waiting, [text]);
          expect(await here.replies.count()).toBe(0);
          await expectFits(page);
          // The daemon holds the prompt as the page says: nothing is posted before the team is up. The page said so from the
          // press, before its request reached the daemon; the start at the hold is the daemon's word that it took it.
          await held();
          const run = await visited.world.runState('counter', visited.outside);
          expect(run.body['prompts']).toMatchObject([{ text, state: 'held' }]);
        });

        await expectTexts(here.replies, [replyTo(1, text, 0)]);
        // The page was told the start ended, and says so at once.
        await expectText(here.starting, '', SHORT_MS);
        await expectTexts(here.waiting, [], SHORT_MS);
        await expectText(here.stopped, '', SHORT_MS);
        // The steps of the start were shown as they came, and the text is gone from the box: it was sent.
        expect(await here.steps.allInnerTexts()).toEqual(['counter: container_runtime', 'counter: image']);
        expect(await here.prompt.inputValue()).toBe('');
        expect(await here.prompt.isEditable()).toBe(true);
        expect(await here.send.isDisabled()).toBe(false);
        await expectFits(page);
        // The team is up, so the page has its counters and follows their changes, and nothing was reloaded: a counter made
        // here appears in the list and in the changes, and one made outside the page reaches both.
        await here.newName.fill('alpha');
        await here.create.click();
        await expectText(counterRow(page, 'alpha').count, '0');
        await expectTexts(here.changes, ['created c1 alpha at 0']);
        const outside = async (path: string, body: unknown) =>
          visited.world.call('counter', visited.outside, 'PATCH', path, { body });
        expect((await outside('/counters/c1', { add: 7 })).status).toBe(200);
        await expectText(counterRow(page, 'alpha').count, '7');
        await expectTexts(here.changes, ['created c1 alpha at 0', 'changed c1 alpha at 7']);
        // The member heard the prompt once: this one is its second message, and the replies are those two.
        await here.prompt.fill('and now this');
        await here.send.click();
        await expectTexts(here.replies, [replyTo(1, text, 0), replyTo(2, 'and now this', 1)]);
        await expectWellBehaved(visited);
      });

      it('a reload in the middle of the start shows the waiting prompt again, and the one reply comes in the end, once', async () => {
        const visited = await visit({ up: false });
        const { page } = visited.opened;
        const here = regions(page);
        const text = 'count these words please';
        await whileStarting(visited, async () => {
          await here.prompt.fill(text);
          await here.send.click();
          await expectText(here.starting, STARTING);
          // Reloaded once the daemon holds the prompt: what a person sees is the daemon's, not the page's memory of it.
          await until('the daemon to hold the prompt', async () => {
            const prompts = (await visited.world.runState('counter', visited.outside)).body['prompts'];
            return Array.isArray(prompts) && prompts.length === 1 ? true : undefined;
          });
          await page.reload();
          const again = regions(page);
          await again.create.waitFor();
          await expectText(again.starting, STARTING);
          await expectTexts(again.waiting, [text]);
          // A start is on its way: the page does not say the team is stopped, nor take the prompt for one that was not sent.
          await expectText(again.stopped, '', SHORT_MS);
          expect(await again.prompt.inputValue()).toBe('');
          expect(await again.replies.count()).toBe(0);
          await expectFits(page);
        });
        const after = regions(page);
        await expectTexts(after.replies, [replyTo(1, text, 0)]);
        await expectText(after.starting, '', SHORT_MS);
        await expectTexts(after.waiting, [], SHORT_MS);
        await expectText(after.stopped, '', SHORT_MS);
        // Sent once: the next message is the member's second, and the page holds those two and no more.
        await after.prompt.fill('and now this');
        await after.send.click();
        await expectTexts(after.replies, [replyTo(1, text, 0), replyTo(2, 'and now this', 0)]);
        await expectWellBehaved(visited);
      });

      it('a start that fails leaves the text to send again, with the reason, a reload finds both, and trying again works', async () => {
        const visited = await visit({ up: false });
        const { page } = visited.opened;
        const here = regions(page);
        const text = 'count these words please';
        visited.world.runtime.readyError = new Error('the container runtime cannot start');
        await here.prompt.fill(text);
        await here.send.click();
        await expectText(here.problem, 'the container runtime cannot start');
        // The text is still in the box, which is free again; nothing waits and nothing was answered.
        expect(await here.prompt.inputValue()).toBe(text);
        expect(await here.prompt.isEditable()).toBe(true);
        expect(await here.send.isDisabled()).toBe(false);
        await expectText(here.starting, '', SHORT_MS);
        expect(await here.replies.count()).toBe(0);
        await expectText(here.stopped, STOPPED);
        await expectFits(page);

        // A page opened later finds the prompt that was not sent where the person left it, with the reason.
        await page.reload();
        const again = regions(page);
        await again.create.waitFor();
        await expectText(again.problem, 'the container runtime cannot start');
        expect(await again.prompt.inputValue()).toBe(text);
        await expectText(again.starting, '', SHORT_MS);
        await expectTexts(again.waiting, [], SHORT_MS);
        await expectText(again.stopped, STOPPED);
        await expectFits(page);

        // Trying again, with the runtime well: the same text, sent again, starts the team and is answered once.
        visited.world.runtime.readyError = undefined;
        await again.send.click();
        await expectTexts(again.replies, [replyTo(1, text, 0)]);
        await expectText(again.problem, '');
        expect(await again.prompt.inputValue()).toBe('');
        await expectText(again.starting, '', SHORT_MS);
        // The failed send is the same send, before the reload and after it: the daemon has no prompt left that was not sent.
        const run = await visited.world.runState('counter', visited.outside);
        expect(run.body['prompts']).toEqual([]);
        await expectWellBehaved(visited);
      });

      it('a reload after it all shows the same state', async () => {
        const visited = await visit({ up: false });
        const { page } = visited.opened;
        const here = regions(page);
        const text = 'count these words please';
        await here.prompt.fill(text);
        await here.send.click();
        await expectTexts(here.replies, [replyTo(1, text, 0)]);
        await here.newName.fill('alpha');
        await here.create.click();
        await counterRow(page, 'alpha').count.waitFor();
        await counterRow(page, 'alpha').line.getByRole('button', { name: 'Add 1 to alpha' }).click();
        await expectText(counterRow(page, 'alpha').count, '1');
        const before = {
          counters: await here.counters.allInnerTexts(),
          replies: await here.replies.allInnerTexts(),
        };
        expect(before.counters).toHaveLength(1);

        await page.reload();
        const after = regions(page);
        await after.create.waitFor();
        await expectTexts(after.replies, before.replies);
        await expectTexts(after.counters, before.counters);
        // Nothing waits, nothing is said of a stopped team, nothing was sent again, and the box is empty.
        await expectText(after.starting, '', SHORT_MS);
        expect(await after.waiting.count()).toBe(0);
        await expectText(after.stopped, '', SHORT_MS);
        expect(await after.prompt.inputValue()).toBe('');
        expect(await after.replies.count()).toBe(1);
        await expectWellBehaved(visited);
      });

      it(
        'a running team stopped under an open page leaves no counters and says why, and started from a second tab its counters and changes come back to the first with no reload',
        { timeout: LONG_CASE_MS },
        async () => {
          const visited = await visit({ up: true });
          const { page } = visited.opened;
          const here = regions(page);
          await here.newName.fill('alpha');
          await here.create.click();
          await expectText(counterRow(page, 'alpha').count, '0');
          await expectTexts(here.changes, ['created c1 alpha at 0']);
          const loads = visited.opened.navigations.length;

          // The team is stopped, not by this page: it is told, and shows no counters that are no longer kept.
          await visited.world.stopTeam('counter', visited.outside);
          await expectText(here.stopped, STOPPED);
          await expect.poll(() => here.counters.count(), { timeout: WAIT_MS }).toBe(0);
          await expectFits(page);

          // A second tab of the same person starts it again with a prompt.
          const second = await pageOf();
          await followFile(second, await openingAddress(visited.world, SLUG));
          const there = regions(second.page);
          await there.create.waitFor();
          await expectText(there.stopped, STOPPED);
          const text = 'start it again';
          await there.prompt.fill(text);
          await there.send.click();
          await expectTexts(there.replies, [replyTo(1, text, 1)]);
          await expectFits(second.page);

          // The first tab was told of the start: the words are gone, its counters are back, and its replies hold the answer
          // to the other tab's prompt, the same person's.
          await expectText(here.stopped, '');
          await expectText(counterRow(page, 'alpha').count, '0');
          await expectTexts(here.replies, [replyTo(1, text, 1)]);
          // The stream is the first tab's own again: a change made outside the page reaches it.
          const outside = await visited.world.call('counter', visited.outside, 'PATCH', '/counters/c1', {
            body: { add: 3 },
          });
          expect(outside.status).toBe(200);
          await expectText(counterRow(page, 'alpha').count, '3');
          await expectTexts(here.changes, ['created c1 alpha at 0', 'changed c1 alpha at 3']);
          // Nothing reloaded, and the page holds no complaint of the stop that it was told of.
          expect(visited.opened.navigations).toHaveLength(loads);
          await expectText(here.problem, '');
          // The first tab's feed may ask again once after the agent left, while the team still reads as running, and be
          // answered 409 by the daemon, which tells it to try again; every other answer of 400 or more is a failure. The
          // second tab, which started the team, is answered none: the daemon makes its first calls wait for the document.
          await expectWellBehaved(visited, { atMost: { 409: 1 } });
          await expectWellBehaved(visited, NONE, second);
        },
      );

      /**
       * The daemon ends under an open page and takes its keys with it: it comes back at another address, and the address the
       * page holds refuses every connection. Nothing the page asks of it can be answered, and no message of the channel
       * says so. The page does not stay blank: it says in words that it cannot reach its daemon.
       */
      async function endsUnderOpenPage(up: boolean): Promise<void> {
        const visited = await visit({ up });
        const { page } = visited.opened;
        const here = regions(page);
        if (up) {
          await here.newName.fill('alpha');
          await here.create.click();
          await expectText(counterRow(page, 'alpha').count, '0');
        }
        await visited.world.restart();
        await expect.poll(() => here.problem.innerText(), { timeout: WAIT_MS }).not.toBe('');
        await expectFits(page);
        // Whatever was refused, nothing the page ran failed uncaught, and it asked for no address but the daemon's own.
        expect(visited.opened.uncaught).toEqual([]);
        const forwarding = pathToFileURL(visited.address.file).href;
        expect(
          visited.opened.requests.filter((url) => !url.startsWith(`${visited.origin}/`) && url !== forwarding),
        ).toEqual([]);
      }

      it('a daemon that ends under an open page whose team is stopped is answered in words and not with a blank page', async () => {
        await endsUnderOpenPage(false);
      });

      it('a daemon that ends under an open page whose team is running is answered in words and not with a blank page', async () => {
        await endsUnderOpenPage(true);
      });
    },
  );
}
