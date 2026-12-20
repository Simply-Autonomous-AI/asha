// A test-only application's page in a pinned headless browser, over a real daemon (docs/plans/chat.md, step 12b; R37): the
// pattern the browser tests of Chat's own page are written from. Three things are real that the world of
// tests/helpers/apps-world.ts leaves out: the daemon's shell (`src/app-shell/`, compiled here with the apps' own
// TypeScript settings, so the page served is the tree under test and not whatever `npm run build` last wrote), the page's
// own stylesheet and logo (the repository's `portal/`), and the address a person's browser is given, which is the one
// `asha --app <slug>` writes — the CLI itself run against the world's daemon, its forwarding file opened by the browser.
//
// What a page does is recorded as the browser meets it: every console error and page error, every address it asked for,
// and (at the end) whether it scrolls sideways. A test reads them through `PageRecord`.

import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { Browser, BrowserContext, Page } from 'playwright-core';

import { runCli, type CliContext } from '../../src/cli/commands.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { present } from '../../src/shared/assert-present.js';
import { bundleApps } from '../../tools/apps/bundle.mjs';
import type { AppsWorld } from './apps-world.js';
import { NOT_INTERACTIVE, NO_PORTAL } from './fakes.js';

const run = promisify(execFile);

const ROOT = resolve(import.meta.dirname, '..', '..');
/** The most the compile of the shell may take: it takes a few seconds. */
const COMPILE_TIMEOUT_MS = 120_000;
/** The CLI's own bounds in a test: the daemon is there already, so a lookup answers at once. */
const CLI_BOUND_MS = 10_000;
/** How often the CLI polls for a daemon: it answers at once here. */
const CLI_POLL_MS = 10;
/** How long the browser has to follow the forwarding file to the daemon's page. */
const FOLLOW_MS = 15_000;

/** The shell of the apps' pages, compiled for this run, and what lists its modules. */
export interface CompiledShell {
  /** The folder holding `src/app-shell/shell.js` and every module it imports, as `dist/apps-build` would. */
  readonly buildDir: string;
  /** What `dist/apps/shell.json` holds for it, as the real bundler writes it. */
  readonly shellJson: string;
  remove(): Promise<void>;
}

/**
 * Compiles `src/app-shell/shell.ts` and everything it imports, with `tsconfig.apps.json`'s settings, into a folder of this
 * run's own; fails with tsc's own words when it does not compile. The list of the shell's modules is the real bundler's.
 */
export async function compileShell(): Promise<CompiledShell> {
  const folder = await mkdtemp(join(tmpdir(), 'asha-shell-'));
  try {
    const out = join(folder, 'out');
    const project = join(folder, 'tsconfig.json');
    await writeFile(
      project,
      JSON.stringify({
        extends: join(ROOT, 'tsconfig.apps.json'),
        compilerOptions: { outDir: out },
        include: [],
        files: [join(ROOT, 'src', 'app-shell', 'shell.ts')],
      }),
    );
    await run(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', project], {
      cwd: ROOT,
      timeout: COMPILE_TIMEOUT_MS,
    });
    // The bundler's own walk of the shell's imports, over a tree that holds no application.
    const none = join(folder, 'none');
    await mkdir(join(none, 'modules'), { recursive: true });
    bundleApps({ root: none, buildDir: out, outDir: join(folder, 'bundles') });
    return {
      buildDir: out,
      shellJson: await readFile(join(folder, 'bundles', 'shell.json'), 'utf8'),
      remove: () => rm(folder, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Puts the compiled shell in the world's tree in place of the stand-in `putTestApp` lays down, before the daemon starts:
 * the daemon reads its applications at its start.
 */
export async function putShell(world: AppsWorld, shell: CompiledShell): Promise<void> {
  await cp(join(shell.buildDir, 'src'), join(world.root, 'dist', 'apps-build', 'src'), {
    recursive: true,
    force: true,
  });
  await writeFile(join(world.root, 'dist', 'apps', 'shell.json'), shell.shellJson);
}

/** What `asha --app` needs of a world: the home its daemon runs on and the tree it was started over. */
interface OpenableWorld {
  readonly home: string;
  readonly root: string;
}

/** The context `asha --app` runs in over the world's home: nothing opened but the file it is told to open. */
function cliOver(world: OpenableWorld, written: string[], out: string[], err: string[]): CliContext {
  return {
    env: { ASHA_HOME: world.home },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch: globalThis.fetch,
    root: world.root,
    version: '0.0.0-test',
    build: 'test-build-1',
    pid: process.pid,
    startDaemon: () => Promise.reject(new Error('the daemon is running already; --app must not start one')),
    createLogger: () => {
      throw new Error('--app made a logger');
    },
    dependencies: () => {
      throw new Error('--app asked for the daemon dependencies');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => undefined,
    spawnServer: () => Promise.reject(new Error('the daemon is running already; --app must not spawn one')),
    kill: () => undefined,
    // The daemon is this test's own process.
    isAlive: () => true,
    processRunning: () => {
      throw new Error('--app asked whether a process runs');
    },
    now: () => Date.now(),
    sleep: () => Promise.resolve(undefined),
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: CLI_BOUND_MS,
      serverStopMs: CLI_BOUND_MS,
      streamIdleMs: CLI_BOUND_MS,
      pollMs: CLI_POLL_MS,
      uploadAnswerMs: CLI_BOUND_MS,
      downloadIdleMs: CLI_BOUND_MS,
    },
    ...NOT_INTERACTIVE,
    // No service installed, as every command that is not --install-service finds none; the portal opener is its own below.
    ...NO_PORTAL,
    portal: {
      writeFile: async (path, content) => {
        written.push(path);
        await writePrivateFile(path, content);
      },
      open: () => ({ exited: Promise.resolve(0), kill: () => undefined }),
    },
    loginName: () => {
      throw new Error('--app read the login name of an application that names its own user');
    },
    cwd: () => world.home,
    homeDir: () => world.home,
  };
}

/** What `asha --app <slug>` gave: the forwarding file it wrote for the browser, and the address that file sends it to. */
export interface OpeningAddress {
  readonly file: string;
  /** The page's address with the one-time opening code in its fragment, exactly as written in the file. */
  readonly address: string;
  /** What the command printed, on stdout. */
  readonly printed: string;
}

// The address a forwarding file sends the browser to: accepts `location.replace("http://127.0.0.1:5000/apps/x/#o=ab");`
// and captures the quoted string; rejects a file that never calls it.
// Tester: https://regex101.com/?flavor=javascript&regex=location%5C.replace%5C(%28%22%5B%5E%22%5D*%22%29%5C)&testString=location.replace(%22http%3A%2F%2F127.0.0.1%3A5000%2Fapps%2Fx%2F%23o%3Dab%22)%3B
const FORWARD = /location\.replace\(("[^"]*")\)/;

/**
 * Runs `asha --app <slug>` as a person would, against the world's daemon: the real command, the daemon's real routes, a
 * forwarding file written 0600 into the world's home. Fails, with what the command said, when it does not exit 0. Any
 * world that has a daemon on a home and a tree: an AppsWorld's, or Chat's (tests/helpers/chat-page.ts).
 */
export async function openingAddress(world: OpenableWorld, slug: string): Promise<OpeningAddress> {
  const written: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['--app', slug], cliOver(world, written, out, err));
  if (code !== 0) throw new Error(`asha --app ${slug} exited ${String(code)}: ${err.join('')}`);
  const file = present(written[0], 'the forwarding file `asha --app` wrote');
  const address = JSON.parse(
    present(FORWARD.exec(await readFile(file, 'utf8'))?.[1], 'the address in the file'),
  ) as string;
  return { file, address, printed: out.join('') };
}

/** A viewport the cases run at. */
export interface Viewport {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

const DESKTOP_WIDTH = 1280;
const DESKTOP_HEIGHT = 800;
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;
/** The first status of an answer that is a refusal or a failure. */
const HTTP_ERROR = 400;

export const DESKTOP: Viewport = { name: 'desktop', width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT };
export const PHONE: Viewport = { name: 'phone', width: PHONE_WIDTH, height: PHONE_HEIGHT };

/** What one page met, as the browser reports it. */
interface PageRecord {
  /** Every console error and every uncaught error of the page and of any window it opened, as its own words. */
  readonly errors: string[];
  /** Of those, the errors no code of the page caught. */
  readonly uncaught: string[];
  /** Every address the page asked for (and in Chromium, a window it opened or a worker; the forwarding file's own load included), in order. */
  readonly requests: string[];
  /** The status of every answer of 400 or more the page was given, in order: what the browser reports in both browsers. */
  readonly statuses: number[];
  /** Every address the page's own frame was taken to, in order: a reload is one more. */
  readonly navigations: string[];
}

/** A page opened as a person opens it, and what it met. */
export interface OpenedPage extends PageRecord {
  readonly context: BrowserContext;
  readonly page: Page;
}

/** A new browser context at `viewport` with its page, listening before anything loads. */
export async function newPage(browser: Browser, viewport: Viewport): Promise<OpenedPage> {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  const errors: string[] = [];
  const uncaught: string[] = [];
  const requests: string[] = [];
  const statuses: number[] = [];
  const navigations: string[] = [];
  // On the context, so that a window the page opens and a worker it starts are heard as the page itself is: in Chromium; Firefox
  // reports neither of them on the context, so there only the page's own requests are heard.
  context.on('request', (request) => requests.push(request.url()));
  context.on('response', (response) => {
    if (response.status() >= HTTP_ERROR) statuses.push(response.status());
  });
  const listening = (page: Page): void => {
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => {
      errors.push(`${error.name}: ${error.message}`);
      uncaught.push(`${error.name}: ${error.message}`);
    });
  };
  const page = await context.newPage();
  listening(page);
  context.on('page', (opened) => {
    if (opened !== page) listening(opened);
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  return { context, page, errors, uncaught, requests, statuses, navigations };
}

/** Opens the forwarding file in `opened`'s page, as `open <file>` does, and waits for it to land on the daemon's page. */
export async function followFile(opened: OpenedPage, address: OpeningAddress): Promise<void> {
  await opened.page.goto(pathToFileURL(address.file).href);
  await opened.page.waitForURL((url) => url.protocol === 'http:', { timeout: FOLLOW_MS });
}

/** Whether the page scrolls sideways: its widest content against the width it is shown in (`scrollWidth`, in pixels). */
export async function sidewaysScroll(page: Page): Promise<{ readonly scrollWidth: number; readonly width: number }> {
  // The document element and the body, read through locators: this file is type-checked for Node, without the DOM's names.
  const widest = await Promise.all(
    ['html', 'body'].map((tag) =>
      page.locator(tag).evaluate((node: { readonly scrollWidth: number }) => node.scrollWidth),
    ),
  );
  return {
    scrollWidth: Math.max(...widest),
    width: await page.locator('html').evaluate((node: { readonly clientWidth: number }) => node.clientWidth),
  };
}
