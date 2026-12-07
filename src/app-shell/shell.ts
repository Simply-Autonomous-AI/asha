// The daemon's shell page's script (docs/plans/applications.md, Version 1, "The shell"): served at /apps/shell/ and
// loaded by the page the daemon serves at /apps/<slug>/. It takes the session as the portal does (the fragment
// `asha --app` opened, then this tab's sessionStorage), asks `GET /v1/apps`, refuses by R10's rule with a sentence
// naming the cause, then imports the bundle's entry from the page's own address and mounts it with a LocalHost.

import { CAPABILITIES, CONTRACT, type Capability, type Mount } from '../app-kit/contract.js';
import { DaemonClient, LEAVING_HOLD_MS, PageLeaving, PortalFailure } from '../portal/client.js';
import { takeSession } from '../portal/session.js';
import type { AppSummary, AppsResponse } from '../shared/protocol.js';
import { LocalHost } from './local-host.js';

/**
 * The application's slug from the page's path, `/apps/<slug>/` with R54's slug: "/apps/image-generation/" gives
 * "image-generation"; "/apps/image-generation/ui/app.js" and "/apps/Bad/" give undefined.
 */
const PAGE_PATH = /^\/apps\/([a-z][a-z0-9-]{0,27})\/$/;

export function slugOf(pathname: string): string | undefined {
  return PAGE_PATH.exec(pathname)?.[1];
}

/**
 * Why the shell will not mount `app` (R10), as a sentence; undefined when it may. A bundle of another major, or one
 * needing a minor this server lacks, asks for asha to be updated; one not ready says its state.
 */
export function refusalOf(answer: AppsResponse, slug: string): string | undefined {
  const app: AppSummary | undefined = answer.apps.find((a) => a.slug === slug);
  if (app === undefined) return `This server has no application ${slug}.`;
  if (app.state !== 'ready') return `${app.title} cannot open here: ${app.state}.`;
  if (app.contract.major !== CONTRACT.major || answer.contract.major !== CONTRACT.major)
    return `${app.title} needs contract ${String(app.contract.major)}, which this page cannot speak: update asha.`;
  if (app.contract.minMinor > answer.contract.minor)
    return `${app.title} needs a newer asha than this server: update asha.`;
  return undefined;
}

/** The capabilities of `GET /v1/apps` that contract 1.0 knows, in its order. */
export function capabilitiesOf(answer: AppsResponse): readonly Capability[] {
  return CAPABILITIES.filter((c) => answer.capabilities.includes(c));
}

/** Shows `sentence` in the page's one element, in place of the application. */
function say(element: HTMLElement, sentence: string): void {
  const p = element.ownerDocument.createElement('p');
  p.className = 'shell-refusal';
  p.textContent = sentence;
  element.replaceChildren(p);
}

/** Opens the application in `win`'s page: the session, the server's answer, then the bundle mounted or a sentence. */
export async function openApplication(win: Window): Promise<void> {
  const element = win.document.getElementById('app');
  if (element === null) throw new Error('the shell page has no #app element');
  const slug = slugOf(win.location.pathname);
  if (slug === undefined) {
    say(element, 'This address names no application.');
    return;
  }
  const session = takeSession(win);
  if (session?.user === undefined) {
    say(element, `Open this application with asha --app ${slug}.`);
    return;
  }
  const client = new DaemonClient({
    credential: session.credential,
    leaving: new PageLeaving({ win, holdMs: LEAVING_HOLD_MS }),
  });
  let answer: AppsResponse;
  try {
    answer = await client.getApps();
  } catch (error) {
    if (!(error instanceof PortalFailure)) throw error;
    if (error.kind === 'report' && error.reason !== undefined && error.detail !== undefined)
      await client.report(error.reason, error.detail);
    say(element, error.line.trim());
    return;
  }
  const refusal = refusalOf(answer, slug);
  if (refusal !== undefined) {
    say(element, refusal);
    return;
  }
  // The bundle's entry, as the daemon wrote it on the page from the manifest, from the page's own address, never the
  // script's.
  const entry = element.dataset['entry'];
  if (entry === undefined) throw new Error('the shell page names no entry on #app');
  const bundle = (await import(new URL(`ui/${entry}`, win.document.baseURI).href)) as { readonly mount: Mount };
  bundle.mount(
    element,
    new LocalHost({
      client,
      app: slug,
      user: session.user,
      capabilities: capabilitiesOf(answer),
      objectUrl: (blob) => URL.createObjectURL(blob),
      saveBlob: (blob, name) => {
        saveBlob(
          {
            document: win.document,
            createUrl: (each) => URL.createObjectURL(each),
            revokeUrl: (address) => {
              URL.revokeObjectURL(address);
            },
            setTimeout: (handler, ms) => win.setTimeout(handler, ms),
          },
          blob,
          name,
        );
      },
      setTimeout: (handler, ms) => win.setTimeout(handler, ms),
    }),
  );
}

/** How long a saved file's address is kept after its download began: the browser has read it by then. */
export const SAVE_REVOKE_MS = 60_000;

/**
 * Saves `blob` under `name` (applications Version 1.4, R112): a link to an address of the page's own, with `download`,
 * clicked and taken out again; the address is let go a minute later.
 */
/** What `saveBlob` uses of the page. */
export interface SavePage {
  readonly document: Document;
  readonly createUrl: (blob: Blob) => string;
  readonly revokeUrl: (address: string) => void;
  readonly setTimeout: (handler: () => void, ms: number) => unknown;
}

export function saveBlob(win: SavePage, blob: Blob, name: string): void {
  const address = win.createUrl(blob);
  const link = win.document.createElement('a');
  link.href = address;
  link.download = name;
  link.hidden = true;
  win.document.body.append(link);
  link.click();
  link.remove();
  win.setTimeout(() => {
    win.revokeUrl(address);
  }, SAVE_REVOKE_MS);
}

// The page's own entry: run once the module loads in the shell page (never under a test, which imports the functions).
if (typeof window !== 'undefined' && window.location.pathname.startsWith('/apps/')) void openApplication(window);
