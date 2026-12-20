// The Image Generation page mounted on a scripted fixture host (docs/plans/archive/applications.md, Version 1, "The page", R70
// to R72; A50's page half). The host records every call; its watch replays the fixture generation
// (tests/fixtures/apps/generation.ts) when the test says. No jsdom: the apps' fake DOM (tests/fixtures/apps/app-dom.ts).

import { describe, expect, it } from 'vitest';

import type {
  AgreementOffer,
  ApplicationHost,
  Capability,
  Done,
  FileRef,
  Mount,
  RunEvent,
  RunState,
  Shown,
} from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { AGREEMENT_CLOSING } from '../../src/shared/lines.js';
import {
  MOVED_ATTRIBUTE,
  WAIT_ATTRIBUTE,
  WAIT_EVENT,
  OPEN_HERE_COMMAND,
  WHY,
  mount as realMount,
  mountImageGeneration,
} from '../../modules/app_image_generation/src/app.js';
import { NO_SAY } from '../../modules/app_image_generation/src/dom.js';
import { SENTENCES } from '../../modules/app_image_generation/src/home.js';
import { recordingContext } from '../helpers/fake-canvas.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppElement, AppWindow, asFake, asHtml } from '../fixtures/apps/app-dom.js';
import {
  AFTER_MID_GENERATE,
  B1E_JSON,
  B1E_PNG,
  B1_JSON,
  B1_PNG,
  CONVERSATION,
  GENERATION,
  REPLY_TEXT,
  RUN_DOWN,
  RUN_UP,
  UNTIL_MID_GENERATE,
  USER,
  asHistory,
} from '../fixtures/apps/generation.js';
import {
  ARTIST_AFTER_MID_GENERATE,
  ARTIST_GENERATION,
  ARTIST_RUN_UP,
  ARTIST_UNTIL_MID_GENERATE,
} from '../fixtures/apps/generation-artist.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

/** The contract's methods: no call outside these may reach the host. */
const METHODS = ['run', 'launch', 'agree', 'watch', 'say', 'stop', 'attach', 'show', 'save'] as const;
type Call = readonly [(typeof METHODS)[number] | 'unwatch', ...unknown[]];

interface Script {
  readonly capabilities?: readonly Capability[];
  readonly place?: ApplicationHost['place'];
  readonly run: RunState;
  /** The server refuses the page's read of the run, in these words. */
  readonly refuse?: string;
  /** What the watch replays at once: a history. */
  readonly history?: readonly RunEvent[];
  /** What the channel gives after a say. */
  readonly afterSay?: readonly RunEvent[];
  readonly launch?: Done<{ readonly run: RunState }>;
  /** What `show` answers; `shown` unless given. */
  readonly shown?: Shown;
  /** What `save` answers; `null` for a host of contract 1.0, which has no `save`. Ok unless given. */
  readonly save?: Done<object> | null;
  /** Who the host says the person is: the owner's user unless given (a shared person's is `c` and 31 hex characters). */
  readonly user?: string;
}

/** A host that answers from a script and records every call, in order. */
class FixtureHost {
  readonly log: Call[] = [];
  listener: ((event: RunEvent) => void) | null = null;
  /** Every image the page handed to `show`. */
  readonly images: HTMLImageElement[] = [];
  /** The uploads given and not yet named by a message, and how many were given in all. */
  readonly uploads = new Set<string>();
  given = 0;
  readonly host: ApplicationHost;

  constructor(script: Script) {
    const log = this.log;
    const ok = <T extends object>(value: T): Promise<Done<T>> => Promise.resolve({ ok: true, ...value });
    this.host = {
      contract: { major: 1, minor: 0 },
      capabilities: script.capabilities ?? CAPABILITIES,
      place: script.place ?? 'local',
      attachMaxBytes: 25_000_000,
      user: script.user ?? USER,
      run: () => {
        log.push(['run']);
        if (script.refuse !== undefined)
          return Promise.resolve({ ok: false, reason: 'refused', detail: script.refuse });
        return ok({ run: script.run });
      },
      launch: (progress) => {
        log.push(['launch']);
        progress?.({ member: 'director', phase: 'starting' });
        return Promise.resolve(script.launch ?? { ok: true, run: RUN_UP });
      },
      agree: (offer: AgreementOffer) => {
        log.push(['agree', offer]);
        return ok({});
      },
      watch: (listener) => {
        log.push(['watch']);
        this.listener = listener;
        (script.history ?? []).forEach(listener);
        return () => {
          log.push(['unwatch']);
          this.listener = null;
        };
      },
      say: (text, attached) => {
        log.push(attached === undefined ? ['say', text] : ['say', text, attached]);
        // As the daemon does (src/daemon/files/index.ts, claim and used): an upload is good for one message.
        if (attached !== undefined) {
          if (!this.uploads.delete(attached.upload))
            return Promise.resolve({
              ok: false,
              reason: 'refused',
              detail: `attachments ${attached.upload} is unknown, expired or already used`,
            });
        }
        this.emit(script.afterSay ?? []);
        return ok({});
      },
      stop: () => {
        log.push(['stop']);
        return ok({});
      },
      attach: (_file, name) => {
        log.push(['attach', name]);
        // A new id each upload, as the daemon gives: u-1, u-2 and on.
        this.given += 1;
        const upload = `u-${String(this.given)}`;
        this.uploads.add(upload);
        return ok({ attached: { upload, name } });
      },
      show: (image, file: FileRef) => {
        log.push(['show', file]);
        this.images.push(image);
        return Promise.resolve(script.shown ?? 'shown');
      },
      ...(script.save === null
        ? {}
        : {
            save: (file: FileRef) => {
              log.push(['save', file]);
              return Promise.resolve(script.save ?? { ok: true });
            },
          }),
    };
  }

  emit(events: readonly RunEvent[]): void {
    events.forEach((event) => this.listener?.(event));
  }

  names(): readonly string[] {
    return this.log.map((c) => c[0]);
  }
}

// A request's time is said as the reader's wall clock reads it (sender.ts): these cases read it in UTC, whatever zone
// the machine running them is in.
process.env['TZ'] = 'UTC';

/** A drop of these files, as the box's listener reads it. */
const dropEvent = (files: readonly File[]): FakeEvent =>
  Object.assign(new FakeEvent('drop'), { dataTransfer: { files } });

/** Lets every settled promise run its continuation. */
const TURNS = 10;
const settle = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

interface Page {
  readonly win: AppWindow;
  readonly root: AppElement;
  readonly fixture: FixtureHost;
  readonly unmount: () => void;
}

async function open(script: Script, mounted: Mount = mount): Promise<Page> {
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const fixture = new FixtureHost(script);
  const unmount = mounted(asHtml(root), fixture.host);
  await settle();
  return { win, root, fixture, unmount };
}

const buttonNamed = (root: AppElement, text: string): AppElement => {
  const found = root.byTag('button').find((b) => b.textContent === text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};
const view = (root: AppElement, name: string): AppElement => {
  const found = root.byTag('section').find((s) => s.getAttribute('data-view') === name);
  if (found === undefined) throw new Error(`no view ${name}`);
  return found;
};
const shownView = (root: AppElement): readonly string[] =>
  root
    .byTag('section')
    .filter((s) => !s.hidden)
    .map((s) => s.getAttribute('data-view') ?? '');
const prompt = (root: AppElement): AppElement => {
  const found = root.byTag('textarea')[0];
  if (found === undefined) throw new Error('no prompt');
  return found;
};
const start = async (root: AppElement, text: string): Promise<void> => {
  prompt(root).value = text;
  buttonNamed(root, 'Generate').click();
  await settle();
};
/** The Running view's timeline: each step's bar, in the lanes' order (low-text-round R1). */
const stepBars = (root: AppElement): AppElement[] => view(root, 'run').byClass('step-bar');
/** The timeline as each bar's name: its step, its state in a word, the models the server named for it. */
const barNames = (root: AppElement): readonly (string | null)[] =>
  stepBars(root).map((bar) => bar.getAttribute('aria-label'));
/** The name of the Running view's time pill: who sent the newest request, and when (low-text-round R2 (a)). */
const sentWhen = (root: AppElement): string | null =>
  view(root, 'run').byTag('time')[0]?.getAttribute('aria-label') ?? null;
/** Each past image's name and size: its opener's tooltip, since no caption is drawn under it (low-text-round R10). */
const captions = (root: AppElement): readonly string[] =>
  root.byClass('hist').map((f) => f.byClass('pic-zoom')[0]?.getAttribute('title') ?? '');
/** The pencil on a past image's tile on New (low-text-round R10): an icon button named `Edit <name>`. */
const editTile = (root: AppElement, name: string): AppElement => {
  const found = view(root, 'home')
    .byClass('hist-edit')
    .find((b) => b.getAttribute('aria-label') === `Edit ${name}`);
  if (found === undefined) throw new Error(`no pencil for ${name}`);
  return found;
};

describe('the page (A50)', () => {
  it('mounts: adds asha-app, reads the run, then watches; shows #home', async () => {
    const { root, fixture, win } = await open({ run: RUN_UP });
    expect(root.classList.contains('asha-app')).toBe(true);
    expect(fixture.names()).toEqual(['run', 'watch']);
    expect(shownView(root)).toEqual(['home']);
    expect(win.location.hash).toBe('');
  });

  it('Start with the run down calls launch, then say("a blue mug"), and shows #run', async () => {
    // The team as it is since image-generation R37: the artist draws, so Draw is in work on its generate.
    // Down, its roster the team's own five: a lane is a roster member, and a launch changes no roster.
    const { root, fixture, win } = await open({
      run: { ...ARTIST_RUN_UP, up: false, agents: [] },
      launch: { ok: true, run: ARTIST_RUN_UP },
      afterSay: ARTIST_UNTIL_MID_GENERATE,
    });
    await start(root, 'a blue mug');
    expect(fixture.log).toEqual([['run'], ['watch'], ['launch'], ['say', 'a blue mug']]);
    expect(win.location.hash).toBe('#run');
    expect(shownView(root)).toEqual(['run']);
    // A bar a step that began, named by its state in one word (low-text-round R1): Review and Reply, not begun, have
    // none. Who sent the request is the time pill's name, never a sentence on the page (R2).
    expect(barNames(root)).toEqual([
      'Read, done, qwen3-vl-8b-instruct-q4_k_m',
      'Write, done, qwen3-vl-8b-instruct-q4_k_m',
      'Draw, running, hidream-i1-fast',
    ]);
    expect(sentWhen(root)).toBe('Sent by you, from this page · Dec 3, 3:00 PM');
  });

  it('with run.launch absent says so on open, disables Start, and calls neither launch nor say (R70)', async () => {
    const { root, fixture } = await open({
      run: RUN_DOWN,
      capabilities: CAPABILITIES.filter((c) => c !== 'run.launch'),
    });
    const team = (): readonly unknown[] => {
      const line = root.byClass('cmp-team')[0];
      return [line?.textContent, line?.hidden, line?.className, line?.getAttribute('role')];
    };
    // Why Start is off and what turns it on; that the team is down is the pill's to say (R43 (a)).
    expect(team()).toEqual([
      'This page may not start the team. Open it on the server, whose page may: asha --app image-generation.',
      false,
      'cmp-team off',
      'status',
    ]);
    expect(WHY.noLaunch).toBe(
      'This page may not start the team. Open it on the server, whose page may: asha --app image-generation.',
    );
    expect(buttonNamed(root, 'Generate').disabled).toBe(true);
    expect(fixture.names()).toEqual(['run', 'watch']);
    // A press does nothing: the button is disabled, and the sentence above it has already said why.
    await start(root, 'a blue mug');
    expect(fixture.names()).toEqual(['run', 'watch']);
    expect(root.byClass('cmp-notice')[0]?.textContent).toBe('');
  });

  it('on the website, with run.launch absent, names the switch and the command on the server', async () => {
    const { root, fixture } = await open({
      run: RUN_DOWN,
      place: 'website',
      capabilities: CAPABILITIES.filter((c) => c !== 'run.launch'),
    });
    expect(root.byClass('cmp-team')[0]?.textContent).toBe(
      'Starting the team from the website is off. On the server run: asha --cloud apps on, or asha --cloud all on for every Cloud Connect feature (or start it there: asha --app image-generation).',
    );
    expect(buttonNamed(root, 'Generate').disabled).toBe(true);
    // The switch's command, with Copy (R282).
    const command = root.byClass('command').find((each) => !each.hidden);
    expect([command?.byTag('pre')[0]?.textContent, command?.byTag('button').map((b) => b.textContent)]).toEqual([
      'asha --cloud apps on',
      ['Copy'],
    ]);
    await start(root, 'a blue mug');
    expect(fixture.names()).toEqual(['run', 'watch']);
  });

  it('a start that fails for another reason says it, with Start the team, which starts it again (R282)', async () => {
    const { root, fixture } = await open(
      { run: RUN_DOWN, launch: { ok: false, reason: 'failed', detail: 'the image could not be built' } },
      realMount,
    );
    expect(root.byClass('cmp-notice')[0]?.textContent).toContain(
      'The team did not start: the image could not be built',
    );
    buttonNamed(root, 'Start the team').click();
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'launch']);
  });

  it('with the team down and run.launch stated, Start is on and no sentence says the team is down: the pill does (R43 (a))', async () => {
    const down = await open({ run: RUN_DOWN, afterSay: UNTIL_MID_GENERATE });
    const line = (root: AppElement): readonly unknown[] => {
      const team = root.byClass('cmp-team')[0];
      return [team?.textContent, team?.hidden, team?.className];
    };
    expect(line(down.root)).toEqual(['', true, 'cmp-team']);
    expect(down.root.byClass('pill')[0]?.textContent).toBe('offline');
    expect(buttonNamed(down.root, 'Generate').disabled).toBe(false);
    buttonNamed(down.root, 'Edit an image').click();
    expect(line(down.root)).toEqual(['', true, 'cmp-team']);
    buttonNamed(down.root, 'New image').click();
    await start(down.root, 'a blue mug');
    down.win.go('#home');
    expect(line(down.root)).toEqual(['', true, 'cmp-team']);
    const up = await open({ run: RUN_UP });
    expect(line(up.root)).toEqual(['', true, 'cmp-team']);
  });

  it('shows the licences and, with licences.agree, agrees then launches again', async () => {
    const offer: AgreementOffer = {
      licences: [{ title: 'Model licence', text: 'Apache-2.0' }],
      notices: [{ title: 'Notice', text: 'Made by a model.' }],
      token: 't-1',
    };
    const { root, fixture } = await open({
      run: RUN_DOWN,
      launch: { ok: false, reason: 'licences', detail: 'agree first', offer },
    });
    await start(root, 'a blue mug');
    expect(root.byTag('summary').map((s) => s.textContent)).toEqual(['The plan, 5 steps', 'Model licence', 'Notice']);
    // A notice is read without a click (the image pack's says it screens nothing: text-to-image R11, the owner's answer
    // text-to-image-content-policy-2 (c)), and R2's closing sentence ends the list, as the portal's dialog and the
    // terminal show them (licence-agreement R2, R5; its completion review's M1). A licence's models may stay folded.
    const notices = root.byClass('licences')[0];
    expect(notices === undefined ? '' : readText(notices)).toContain('NoticeMade by a model.');
    expect(notices === undefined ? '' : readText(notices)).not.toContain('Apache-2.0');
    expect(WHY.closing).toBe(AGREEMENT_CLOSING);
    expect(root.byClass('cmp-notice')[0]?.textContent).toContain(AGREEMENT_CLOSING);
    buttonNamed(root, 'Agree').click();
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'agree', 'launch']);
    expect(fixture.log[3]).toEqual(['agree', offer]);
  });

  it('without licences.agree, sends the person to the server to agree', async () => {
    const offer: AgreementOffer = { licences: [{ title: 'Model licence', text: 'x' }], notices: [], token: 't' };
    const { root } = await open({
      run: RUN_DOWN,
      capabilities: CAPABILITIES.filter((c) => c !== 'licences.agree'),
      launch: { ok: false, reason: 'licences', detail: 'agree first', offer },
    });
    await start(root, 'a blue mug');
    expect(root.byTag('button').some((b) => b.textContent === 'Agree')).toBe(false);
    expect(root.byClass('cmp-notice')[0]?.textContent).toContain(WHY.agreeThere);
    // The remedy is the application's own command, under the words with Copy: `asha --launch team=image_generation` would
    // bring a team up on `main`, not on the channel this page reads (the first-run review's I2).
    expect(WHY.agreeThere).toBe(
      'Open this application on the server once, with the command below, and agree there: its page shows the same licences and starts the team on the channel this page reads.',
    );
  });

  it("names no launch command in any of its sentences: the application's own command alone, whose page starts the team on its channel (the first-run review's I2)", () => {
    const sentences = [...Object.values(WHY), ...Object.values(SENTENCES)].join('\n');
    expect(sentences).not.toContain('--launch');
    // WHY.noLaunch is SENTENCES.offLocal; offWebsite names it too: one command, the application's own, wherever it is named.
    expect(new Set([...sentences.matchAll(/asha --app [a-z-]+/gu)].map((m) => m[0]))).toEqual(
      new Set(['asha --app image-generation']),
    );
    expect(OPEN_HERE_COMMAND).toBe('asha --app image-generation');
  });

  it('without licences.agree, gives the command that opens this application on the server, with Copy (R282)', async () => {
    const offer: AgreementOffer = { licences: [{ title: 'Model licence', text: 'x' }], notices: [], token: 't' };
    const { root } = await open({
      run: RUN_DOWN,
      capabilities: CAPABILITIES.filter((c) => c !== 'licences.agree'),
      launch: { ok: false, reason: 'licences', detail: 'agree first', offer },
    });
    await start(root, 'a blue mug');
    const command = root.byClass('cmp-notice')[0]?.byClass('command')[0];
    expect(command?.byTag('pre')[0]?.textContent).toBe(OPEN_HERE_COMMAND);
    expect(command?.byTag('button').map((b) => b.textContent)).toEqual(['Copy']);
    expect(OPEN_HERE_COMMAND).toBe('asha --app image-generation');
  });

  it('on partly-up offers Stop, which calls stop', async () => {
    const { root, fixture } = await open({
      run: RUN_DOWN,
      launch: { ok: false, reason: 'partly-up', detail: 'two of four' },
    });
    await start(root, 'a blue mug');
    const notice = root.byClass('cmp-notice')[0];
    expect(notice?.byTag('p')[0]?.textContent).toBe(WHY.partly);
    const stop = notice?.byTag('button')[0];
    expect(stop?.textContent).toBe('Stop');
    stop?.click();
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'stop', 'run']);
  });

  it('without channels.watch says why, and never watches', async () => {
    const { root, fixture } = await open({
      run: RUN_UP,
      capabilities: CAPABILITIES.filter((c) => c !== 'channels.watch'),
    });
    expect(fixture.names()).toEqual(['run']);
    const note = root.byClass('band-note')[0];
    expect([note?.textContent, note?.hidden]).toEqual([WHY.noWatch, false]);
  });

  it('the reply shows #result and calls show once, with b1.png', async () => {
    const { root, fixture, win } = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(root, 'a blue mug');
    fixture.emit(AFTER_MID_GENERATE);
    await settle();
    expect(win.location.hash).toBe('#result');
    expect(shownView(root)).toEqual(['result']);
    expect(fixture.log.filter((c) => c[0] === 'show')).toEqual([['show', B1_PNG]]);
    // Titled by the request's first words (R46); the picture is the result's own.
    expect([
      view(root, 'result').byTag('h1')[0]?.textContent,
      openers(root, 'result')[0]?.getAttribute('aria-label'),
    ]).toEqual(['a blue mug', 'Open b1.png']);
    // The result's own image is not listed again under it; with no other, "Past images" is not there at all.
    expect(pastOf(root)).toEqual([[], true, true]);
    expect(root.textContent.includes('Shown above')).toBe(false);
  });

  it('Edit of the past image b1.png with "make it red" says "In b1.png, make it red"', async () => {
    const { root, fixture } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    editTile(root, 'b1.png').click();
    prompt(root).value = 'make it red';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'say')).toEqual([['say', 'In b1.png, make it red']]);
  });

  it('without files.attach disables the attach button and the drop, with its sentence', async () => {
    const { root, fixture } = await open({
      run: RUN_UP,
      capabilities: CAPABILITIES.filter((c) => c !== 'files.attach'),
    });
    const attach = root.byClass('attach-btn')[0];
    expect([attach?.getAttribute('aria-label'), attach?.disabled]).toEqual(['Attach an image', true]);
    expect(root.byClass('attach-input')[0]?.disabled).toBe(true);
    const note = root.byTag('p').find((p) => p.textContent === SENTENCES.noUpload);
    expect(note?.hidden).toBe(false);
    const box = root.byClass('cmp-box')[0];
    box?.dispatch(dropEvent([new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'a.png')]));
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch']);
    expect(root.byClass('attach-card')[0]?.hidden).toBe(true);
  });

  it('rejoining from the history draws the timeline and past images the live page drew', async () => {
    const live = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(live.root, 'a blue mug');
    live.fixture.emit(AFTER_MID_GENERATE);
    await settle();
    const rejoined = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    live.win.go('#run');
    rejoined.win.go('#run');
    // The same steps, each done: the live page names the models the server's events named (the director's own call
    // was its generate, in this older team), a history names none, as it holds messages alone (R45).
    expect(barNames(live.root)).toEqual([
      'Read, done, qwen3-vl-8b-instruct-q4_k_m',
      'Write, done, qwen3-vl-8b-instruct-q4_k_m',
      'Review, done, qwen3-vl-8b-instruct-q4_k_m',
      'Reply, done, hidream-i1-fast',
    ]);
    expect(barNames(rejoined.root)).toEqual(['Read, done', 'Write, done', 'Review, done', 'Reply, done']);
    // Who sent the request (R89) is the time pill's name: the page that sent it says so; one that reads it from the
    // history cannot know where it was typed, and says that.
    expect(sentWhen(live.root)).toBe('Sent by you, from this page · Dec 3, 3:00 PM');
    expect(sentWhen(rejoined.root)).toBe('Sent as you, from another page or an earlier visit · Dec 3, 3:00 PM');
    // Results says it by the sender's button and the time pill, and shows no sentence of it (low-text-round R6).
    const by = (page: Page): readonly unknown[] => {
      const headline = view(page.root, 'result').byClass('headline')[0];
      return [
        headline?.byClass('sent')[0]?.getAttribute('aria-label'),
        headline?.byClass('req-when')[0]?.getAttribute('aria-label'),
        view(page.root, 'result').byClass('req-by').length,
      ];
    };
    // The Running view shows no sender sentence (low-text-round R2 (b)).
    expect(view(live.root, 'run').byClass('req-by')).toEqual([]);
    live.win.go('#result');
    rejoined.win.go('#result');
    expect(by(live)).toEqual(['Sent by you, from this page', 'Sent by you, from this page · Dec 3, 3:00 PM', 0]);
    expect(by(rejoined)).toEqual([
      'Sent as you, from another page or an earlier visit',
      'Sent as you, from another page or an earlier visit · Dec 3, 3:00 PM',
      0,
    ]);
    live.win.go('#home');
    rejoined.win.go('#home');
    expect(captions(view(rejoined.root, 'home'))).toEqual(captions(view(live.root, 'home')));
    expect(captions(view(live.root, 'home'))).toEqual(['b1.png, 1.4 MB']);
  });

  it('opens a step’s drawer, by its bar, with that step’s messages in full', async () => {
    const { root, win } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    win.go('#run');
    const read = stepBars(root)[0];
    read?.click();
    const drawer = root.byClass('drawer')[0];
    expect(drawer?.hidden).toBe(false);
    expect(drawer?.byClass('msg').map((m) => m.textContent)).toEqual([
      'director to analystclassifyThe message: a blue mug',
      'analyst to directorCASE: new',
    ]);
  });

  it('holds no <main> of its own: the views are a div, inside the shell’s or the console’s main (axe)', async () => {
    const { root } = await open({ run: RUN_UP });
    expect(root.byTag('main')).toEqual([]);
    expect(root.byClass('views').map((v) => v.tagName)).toEqual(['DIV']);
  });

  it('makes each region that scrolls focusable, a region, named by its heading (axe)', async () => {
    const { root } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    const regions = root
      .descendants()
      .filter((d) => d.getAttribute('role') === 'region' && d.getAttribute('tabindex') === '0');
    const named = regions.map((r) => {
      const id = r.getAttribute('aria-labelledby') ?? '';
      return [r.className, root.descendants().find((d) => d.getAttribute('id') === id)?.textContent];
    });
    // None on this page: the plan's steps are a list that never scrolls, where its board of columns did.
    expect(named).toEqual([]);
  });

  it('says a waiting picture is on its way, then what the host says of it, until the image loads (R91)', async () => {
    const { root, fixture, win } = await open({ run: RUN_UP, history: asHistory(GENERATION), shown: 'waiting' });
    win.go('#result');
    await settle();
    const waits = (): readonly (readonly unknown[])[] =>
      view(root, 'result')
        .byClass('pic-wait')
        .map((line) => [line.textContent, line.getAttribute('role')]);
    expect(waits()).toEqual([['The picture is on its way.', 'status']]);
    expect([WAIT_ATTRIBUTE, WAIT_EVENT]).toEqual(['data-asha-wait', 'asha-wait']);
    const image = asFake(fixture.images.at(-1) as unknown as HTMLElement);
    image.setAttribute('data-asha-wait', 'Receiving the picture: 40%');
    image.dispatch(new FakeEvent('asha-wait'));
    expect(waits()).toEqual([['Receiving the picture: 40%', 'status']]);
    image.dispatch(new FakeEvent('load'));
    expect(waits()).toEqual([]);
    // Loaded, the image is told nothing more.
    image.setAttribute('data-asha-wait', 'late');
    image.dispatch(new FakeEvent('asha-wait'));
    expect(waits()).toEqual([]);
  });

  it('puts the composer in the right column, first in the document, on the New view only (R85)', async () => {
    const { root, win } = await open({ run: RUN_UP });
    const cols = root.byClass('cols')[0];
    if (cols === undefined) throw new Error('no columns');
    const split = cols.children[1];
    if (split === undefined) throw new Error('no splitter');
    expect(cols.children.map((c) => [c.tagName, c.className])).toEqual([
      ['DIV', 'side sheet'],
      ['DIV', 'asha-split vertical'],
      ['DIV', 'main'],
    ]);
    expect(['role', 'aria-label'].map((a) => cols.children[0]?.getAttribute(a))).toEqual(['group', 'The request']);
    expect(root.byClass('side')[0]?.byTag('textarea')).toHaveLength(1);
    expect(cols.children[2]?.children.map((c) => c.className)).toEqual(['band', 'views']);
    expect(view(root, 'home').byTag('textarea')).toEqual([]);
    expect(root.children.map((c) => c.className)).toEqual(['bar', 'notice bar-said', 'asha-sr', 'cols']);
    const state = (): readonly unknown[] => [cols.children[0]?.hidden, split.hidden, cols.classList.contains('solo')];
    expect(state()).toEqual([false, false, false]);
    win.go('#run');
    expect(state()).toEqual([true, true, true]);
    win.go('#result');
    expect(state()).toEqual([true, true, true]);
    win.go('#home');
    expect(state()).toEqual([false, false, false]);
    // The splitter sizes the column after it: ArrowLeft widens the composer by 16 px, ArrowRight narrows it.
    expect(['aria-label', 'aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map((a) => split.getAttribute(a))).toEqual(
      ['Resize the composer', '400', '160', '960'],
    );
    split.dispatch(new FakeEvent('keydown', { key: 'ArrowLeft' }));
    expect([split.getAttribute('aria-valuenow'), cols.style.getPropertyValue('--side')]).toEqual(['416', '416px']);
    split.dispatch(new FakeEvent('keydown', { key: 'ArrowRight' }));
    split.dispatch(new FakeEvent('keydown', { key: 'ArrowRight' }));
    expect(cols.style.getPropertyValue('--side')).toBe('384px');
  });

  /** A numbered step's head as it is drawn: its badge's number, its dot's colour, its member's name, its words. */
  const headOf = (step: AppElement): readonly (string | undefined)[] => [
    step.byClass('made-n')[0]?.textContent,
    step.byClass('agent-dot')[0]?.style.getPropertyValue('--c'),
    step.byTag('b')[0]?.textContent,
    step.byTag('small')[0]?.textContent,
  ];
  /** The plan's steps, in order. */
  const planSteps = (root: AppElement): readonly (readonly (string | undefined)[])[] =>
    (root.byClass('plan-steps')[0]?.byClass('made-step') ?? []).map(headOf);

  it('numbers and colours the plan’s steps as "How it was made" does: the same badges, colours, order and names (the owner, 2026-12-07)', async () => {
    const { root, win } = await open({ run: ARTIST_RUN_UP, history: asHistory(ARTIST_GENERATION) });
    // The roster's order gives the director, the artist, the analyst, the writer and the critic the kit's five colours.
    expect(planSteps(root)).toEqual([
      ['1', '#a678ff', 'analyst', 'Read the message'],
      ['2', '#ff5fa2', 'writer', 'Write the caption'],
      ['3', '#22d3ee', 'artist', 'Draw the image'],
      ['4', '#3ddc97', 'critic', 'Review the image'],
      ['5', '#4c8dff', 'director', 'Reply with the image'],
    ]);
    win.go('#result');
    const made = view(root, 'result').byClass('made-step').map(headOf);
    // What occurred: the artist is consulted twice, to draw and then to keep the picture, so six steps.
    expect(made).toEqual([
      ['1', '#a678ff', 'analyst', 'Read'],
      ['2', '#ff5fa2', 'writer', 'Write'],
      ['3', '#22d3ee', 'artist', 'Draw'],
      ['4', '#3ddc97', 'critic', 'Review'],
      ['5', '#22d3ee', 'artist', 'Draw'],
      ['6', '#4c8dff', 'director', 'Reply'],
    ]);
    // Number, colour and name are one drawing's: the first four steps are equal step for step, and every member's
    // colour in the plan is its colour in How it was made.
    const same = (steps: readonly (readonly (string | undefined)[])[]): readonly unknown[] =>
      steps.map((step) => step.slice(0, -1));
    const FIRST = 4;
    expect(same(planSteps(root)).slice(0, FIRST)).toEqual(same(made).slice(0, FIRST));
    const colours = (steps: readonly (readonly (string | undefined)[])[]): Readonly<Record<string, string>> =>
      Object.fromEntries(steps.map((step) => [step[2] ?? '', step[1] ?? '']));
    expect(colours(planSteps(root))).toEqual(colours(made));
    expect(colours(made)).toEqual({
      analyst: '#a678ff',
      writer: '#ff5fa2',
      artist: '#22d3ee',
      critic: '#3ddc97',
      director: '#4c8dff',
    });
    // The same parts in the same order, each of the same element and class: `stepHead` draws both.
    const shape = (step: AppElement | undefined): readonly unknown[] =>
      (step?.byClass('made-n')[0]?.parentNode as AppElement | undefined)?.children.map((c) => [
        c.tagName,
        c.className,
      ]) ?? [];
    expect(shape(root.byClass('plan-steps')[0]?.byClass('made-step')[0])).toEqual([
      ['SPAN', 'made-n'],
      ['I', 'agent-dot'],
      ['B', ''],
      ['SMALL', ''],
    ]);
    expect(shape(view(root, 'result').byClass('made-step')[0])).toEqual(
      shape(root.byClass('plan-steps')[0]?.byClass('made-step')[0]),
    );
  });

  it('names the plan’s last step for the roster’s entry, whatever it is called, and director with no colour until the roster is read', async () => {
    // Every fixture's entry is called director; this one's is lead, so the name can only come from the roster.
    const run: RunState = {
      ...ARTIST_RUN_UP,
      roster: ARTIST_RUN_UP.roster.map((m) => (m.entry ? { ...m, member: 'lead' } : m)),
      agents: ARTIST_RUN_UP.agents.map((a) => (a.member === 'director' ? { handle: 'lead-1', member: 'lead' } : a)),
    };
    const win = new AppWindow();
    const early = win.document.createElement('div');
    win.document.body.append(early);
    mount(asHtml(early), new FixtureHost({ run }).host);
    // Before the server has answered: the five stages by their own names, no dot coloured, in the plan or its summary.
    expect(planSteps(early)).toEqual([
      ['1', '', 'analyst', 'Read the message'],
      ['2', '', 'writer', 'Write the caption'],
      ['3', '', 'artist', 'Draw the image'],
      ['4', '', 'critic', 'Review the image'],
      ['5', '', 'director', 'Reply with the image'],
    ]);
    expect(early.byClass('plan-dots')[0]?.children.map((dot) => dot.style.getPropertyValue('--c'))).toEqual([
      '',
      '',
      '',
      '',
      '',
    ]);
    await settle();
    expect(planSteps(early)).toEqual([
      ['1', '#a678ff', 'analyst', 'Read the message'],
      ['2', '#ff5fa2', 'writer', 'Write the caption'],
      ['3', '#22d3ee', 'artist', 'Draw the image'],
      ['4', '#3ddc97', 'critic', 'Review the image'],
      ['5', '#4c8dff', 'lead', 'Reply with the image'],
    ]);
  });

  it('shows "The plan" as a disclosure in the composer (R44 (d)), closed, with how the page works and the five steps in it (R86, R43 (b))', async () => {
    const { root } = await open({ run: RUN_UP });
    const plan = root.byClass('plan')[0];
    if (plan === undefined) throw new Error('no plan');
    expect([plan.tagName, plan.getAttribute('open'), root.byClass('cmp')[0]?.children.indexOf(plan)]).toEqual([
      'DETAILS',
      null,
      1,
    ]);
    expect(plan.children.map((c) => [c.tagName, c.className])).toEqual([
      ['SUMMARY', ''],
      ['P', 'notice'],
      ['P', 'notice'],
      ['OL', 'made plan-steps'],
    ]);
    expect(plan.children[0]?.textContent).toBe('The plan, 5 steps');
    expect(plan.children[1]?.textContent).toBe('Describe the image, then press Generate.');
    expect(plan.children[2]?.textContent).toBe('What the team does, in order. The critic may ask for one change.');
    // Each step is a step of "How it was made": a number, its member's dot and name, and what the member does. This
    // roster has no artist, so the third dot has no colour of its own.
    expect(planSteps(root)).toEqual([
      ['1', '#22d3ee', 'analyst', 'Read the message'],
      ['2', '#a678ff', 'writer', 'Write the caption'],
      ['3', '', 'artist', 'Draw the image'],
      ['4', '#ff5fa2', 'critic', 'Review the image'],
      ['5', '#4c8dff', 'director', 'Reply with the image'],
    ]);
    expect(plan.byTag('li').map((step) => step.children.map((c) => [c.tagName, c.className]))).toEqual(
      Array.from({ length: 5 }, () => [['DIV', 'made-head']]),
    );
    expect(plan.descendants().filter((d) => /^H[1-6]$/.test(d.tagName))).toEqual([]);
    expect(view(root, 'home').byClass('plan')).toEqual([]);
  });

  it('skips no heading level on any view, the drawer open (axe)', async () => {
    const { root, win } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    const levels = (name: string): readonly number[] =>
      view(root, name)
        .descendants()
        .filter((d) => /^H[1-6]$/.test(d.tagName))
        .map((d) => Number(d.tagName.slice(1)));
    const sequential = (list: readonly number[]): boolean =>
      list[0] === 1 && list.every((level, n) => n === 0 || level <= (list[n - 1] ?? 0) + 1);
    win.go('#run');
    stepBars(root)[0]?.click();
    win.go('#result');
    expect([levels('home'), levels('run'), levels('result')]).toEqual([
      [1, 2],
      // The title; the timeline's heading; the drawer's, with its outputs'; the team's list.
      [1, 2, 2, 3, 2],
      // The title; "How it was made"; "Past images". The card's own "Files" heading is withdrawn (low-text-round R7).
      [1, 2, 2],
    ]);
    expect(['home', 'run', 'result'].map((name) => sequential(levels(name)))).toEqual([true, true, true]);
  });

  it('calls the host only through the contract, and the cleanup leaves no watch, listener or frame', async () => {
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(page.root, 'a blue mug');
    buttonNamed(page.root, 'Stop').click();
    page.fixture.emit(AFTER_MID_GENERATE);
    await settle();
    page.unmount();
    expect(page.fixture.names().every((n) => (METHODS as readonly string[]).includes(n) || n === 'unwatch')).toBe(true);
    expect(page.fixture.names().at(-1)).toBe('unwatch');
    expect([
      page.win.listening('hashchange'),
      page.win.frames.size,
      page.win.document.listening('visibilitychange'),
    ]).toEqual([0, 0, 0]);
    expect([page.root.childNodes.length, page.root.classList.contains('asha-app')]).toEqual([0, false]);
    expect(asFake(asHtml(page.root)).listening('click')).toBe(0);
  });
});

describe('the owner’s first UX inputs (image-generation R38, 2026-12-06)', () => {
  /** The team's pill, in the composer's first row since 2026-12-07: its word, its state, its role and its class. */
  const pill = (root: AppElement): readonly unknown[] => {
    const found = root.byClass('cmp-top').flatMap((row) => row.byClass('pill'));
    if (found.length !== 1) throw new Error(`${String(found.length)} pills`);
    const [only] = found;
    return [only?.textContent, only?.getAttribute('data-state'), only?.getAttribute('role'), only?.tagName];
  };
  /** The line under the bar's first row: what the server said when it refused, and whether it shows. */
  const said = (root: AppElement): readonly unknown[] => {
    const line = root.byClass('bar-said')[0];
    return [line?.textContent, line?.hidden, line?.getAttribute('role')];
  };

  it('says the team’s state in one word, in a pill beside the name: connecting, online, working, offline', async () => {
    // Before the server has answered.
    const win = new AppWindow();
    const early = win.document.createElement('div');
    win.document.body.append(early);
    const unmount = mount(asHtml(early), new FixtureHost({ run: RUN_UP }).host);
    expect(pill(early)).toEqual(['connecting', 'connecting', 'status', 'SPAN']);
    await settle();
    expect(pill(early)).toEqual(['online', 'online', 'status', 'SPAN']);
    unmount();
    // A request at work, then its reply.
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    expect(pill(page.root)).toEqual(['online', 'online', 'status', 'SPAN']);
    await start(page.root, 'a blue mug');
    expect(pill(page.root)).toEqual(['working', 'working', 'status', 'SPAN']);
    page.fixture.emit(AFTER_MID_GENERATE);
    expect(pill(page.root)).toEqual(['online', 'online', 'status', 'SPAN']);
    // The team down.
    const down = await open({ run: RUN_DOWN });
    expect(pill(down.root)).toEqual(['offline', 'offline', 'status', 'SPAN']);
    expect(said(down.root)).toEqual(['', true, 'alert']);
  });

  it('keeps the bar to the name, the views and Stop last; the pill is in the composer (the owner, 2026-12-07)', async () => {
    const { root } = await open({ run: RUN_UP });
    const bar = root.byClass('bar')[0];
    expect(bar?.children.map((c) => [c.tagName, c.className])).toEqual([
      ['SPAN', 'brand'],
      ['NAV', 'tabs'],
      ['BUTTON', 'btn quiet bar-stop'],
    ]);
    expect(bar?.children[0]?.textContent).toBe('Image Generation');
  });

  it('a refusal reads offline in the pill and its reason in full under the bar, and stays through a change of view', async () => {
    const { root, win, fixture } = await open({ run: RUN_UP, refuse: 'no application of that name runs here' });
    expect(fixture.names()).toEqual(['run']);
    expect(pill(root)).toEqual(['offline', 'offline', 'status', 'SPAN']);
    expect(said(root)).toEqual(['The server refused: no application of that name runs here', false, 'alert']);
    win.go('#run');
    win.go('#home');
    expect(pill(root)).toEqual(['offline', 'offline', 'status', 'SPAN']);
    expect(said(root)).toEqual(['The server refused: no application of that name runs here', false, 'alert']);
  });

  it('holds none of the withdrawn sentences, on any view, in any state', async () => {
    const BANNED = [
      'The team is ready',
      'The team is working',
      'Reading the server',
      'Make an image',
      'Describe it in the box',
      'Look',
    ] as const;
    const pages = [
      await open({ run: RUN_UP }),
      await open({ run: RUN_DOWN }),
      await open({ run: RUN_UP, refuse: 'not now' }),
      await open({ run: RUN_UP, history: asHistory(GENERATION) }),
      await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE }),
    ];
    const last = pages.at(-1);
    if (last === undefined) throw new Error('no page');
    await start(last.root, 'a blue mug');
    const found = pages.flatMap((page) =>
      ['#home', '#run', '#result'].flatMap((hash) => {
        page.win.go(hash);
        view(page.root, 'run').byClass('unit')[0]?.click();
        const text = page.root.textContent;
        return BANNED.filter((words) => text.includes(words)).map((words) => `${hash}: ${words}`);
      }),
    );
    expect(found).toEqual([]);
    // The app bar never says the team's state at all: its words are the name and the buttons'.
    expect(pages.map((page) => page.root.byClass('bar')[0]?.textContent)).toEqual([
      'Image GenerationNewRunningResultsStop',
      'Image GenerationNewRunningResultsStop',
      'Image GenerationNewRunningResultsStop',
      'Image GenerationNewRunningResultsStop',
      'Image GenerationNewRunningResultsStop',
    ]);
  });

  it('keeps one h1 on the New view for a screen reader, then the past images (the hint of R38 (d) is in the plan since R43 (b))', async () => {
    const { root } = await open({ run: RUN_UP });
    const home = view(root, 'home');
    expect(home.children.map((c) => [c.tagName, c.className, c.textContent])).toEqual([
      ['H1', 'asha-sr', 'New image'],
      ['DIV', 'headline', 'Past images'],
      ['DIV', 'hist-grid', 'No images yet.'],
    ]);
  });

  it('names the fourth step Review on the Running view, in its bar and its drawer', async () => {
    const { root, win } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    win.go('#run');
    expect(barNames(root)).toEqual(['Read, done', 'Write, done', 'Review, done', 'Reply, done']);
    // The board, its columns' headings and their splitters went with low-text-round R1: the one splitter is the drawer's.
    const run = view(root, 'run');
    expect([run.byClass('board'), run.byTag('h3')]).toEqual([[], []]);
    expect(run.byClass('asha-split').map((s) => s.getAttribute('aria-label'))).toEqual(['Resize the messages']);
    stepBars(root)[2]?.click();
    expect(root.byClass('drawer')[0]?.byTag('h2')[0]?.textContent).toBe('Review: a blue mug');
  });
});

/** The fixture generation's history with the reply's text replaced. */
const withReply = (text: string): readonly RunEvent[] =>
  asHistory(GENERATION).map((e) => (e.type === 'message' && e.id === 'm-0008' ? { ...e, text } : e));

/** The fixture generation's history, then a second request and its reply with a picture of its own, b1e.png. */
const TWO_RESULTS: readonly RunEvent[] = [
  ...asHistory(GENERATION),
  ...asHistory(GENERATION).flatMap((e) => {
    if (e.type !== 'message') return [];
    if (e.id === CONVERSATION) return [{ ...e, id: 'm-0101', conversation: 'm-0101', text: 'a red cup' }];
    if (e.id === 'm-0008') return [{ ...e, id: 'm-0108', conversation: 'm-0101', files: [B1E_PNG] }];
    return [];
  }),
];
/** Results' past images: each tile's name and size (its opener's tooltip), and whether the heading and the grid are hidden. */
const pastOf = (root: AppElement): readonly unknown[] => {
  const result = view(root, 'result');
  const head = result.byTag('h2').find((h) => h.textContent === 'Past images')?.parentNode as AppElement | undefined;
  return [
    result.byClass('hist').map((f) => f.byClass('pic-zoom')[0]?.getAttribute('title')),
    head?.hidden,
    result.byClass('hist-grid')[0]?.hidden,
  ];
};

/** The page rejoined from a history, on #result. */
async function onResult(script: Partial<Script> = {}): Promise<Page> {
  const page = await open({ run: RUN_UP, history: asHistory(GENERATION), ...script });
  page.win.go('#result');
  return page;
}

const only = (root: AppElement, className: string): AppElement => {
  const found = view(root, 'result').byClass(className);
  if (found.length !== 1) throw new Error(`${String(found.length)} of .${className}`);
  return found[0] as AppElement;
};
/**
 * Results' controls that send a request for another (low-text-round R3, R4): Faster and Better in the row of actions,
 * then the model sheet's buttons, one a rung but the one that made the picture.
 */
const asks = (root: AppElement): readonly AppElement[] => {
  const result = view(root, 'result');
  return [...result.byClass('ask'), ...result.byClass('mc').filter((pill) => pill.tagName === 'BUTTON')];
};
/** The word a sighted person reads on one: `Faster`, `Better`, or a model's id. */
const askWord = (ask: AppElement): string =>
  ask.childNodes.find((child) => !(child instanceof AppElement))?.textContent ?? '';

describe('the result card, compact (the lead, 2026-12-04)', () => {
  it('shows the rung and its seconds as pills and the verdict as a badge, each named in full, and the reading as a tag', async () => {
    const { root } = await onResult();
    const said = 'Made with hidream-i1-fast, 16 steps, 89 seconds, about 33.4 GiB of memory';
    expect(
      ['model', 'clock'].map((pill) => {
        const node = only(root, pill);
        return [node.textContent, node.getAttribute('aria-label'), node.getAttribute('title')];
      }),
    ).toEqual([
      ['hidream-i1-fast', said, said],
      ['89 s', said, said],
    ]);
    const badge = only(root, 'res-verdict');
    const seen = 'The critic accepted it: a blue ceramic mug on a plain table, one handle.';
    expect([badge.className, badge.textContent, badge.getAttribute('aria-label'), badge.getAttribute('title')]).toEqual(
      ['res-verdict accept', 'Accepted', seen, seen],
    );
    // The reading is a tag on the picture, named by its whole line; its sentence is not shown (low-text-round R5).
    expect([only(root, 'tag').textContent, only(root, 'tag').getAttribute('aria-label')]).toEqual([
      'new',
      'Read as: a new picture.',
    ]);
    expect(['res-read', 'res-say', 'res-chip'].map((c) => view(root, 'result').byClass(c).length)).toEqual([0, 0, 0]);
  });

  it('offers Faster and Better, then each other rung in the model sheet, its details in its name', async () => {
    const { root } = await onResult();
    expect(['res-try', 'res-try-label', 'res-ask'].map((c) => view(root, 'result').byClass(c).length)).toEqual([
      0, 0, 0,
    ]);
    expect(asks(root).map(askWord)).toEqual([
      'Faster',
      'Better',
      'flux-2-klein-4b',
      'z-image-turbo',
      'z-image',
      'chroma1-hd',
      'qwen-image-2512',
      'hidream-o1',
      'hidream-i1-full',
    ]);
    const zImage = asks(root)[4];
    const detail =
      'z-image 3 min: 50 steps, about 30.2 GiB, not yet run here (160 s on the M3 Ultra studio benchmark) — available';
    expect([zImage?.getAttribute('aria-label'), zImage?.getAttribute('title'), zImage?.getAttribute('type')]).toEqual([
      detail,
      detail,
      'button',
    ]);
    expect(asks(root).map((a) => a.disabled)).toEqual(Array.from({ length: 9 }, () => false));
  });

  it('Faster sends the request again with its part added, once, and shows #run; a rung’s chip names the rung (R43 (f))', async () => {
    const first = await onResult();
    buttonNamed(view(first.root, 'result'), 'Faster').click();
    await settle();
    expect(first.fixture.log.filter((c) => c[0] === 'say')).toEqual([
      ['say', 'a blue mug (a quick picture, on a faster model)'],
    ]);
    expect([first.win.location.hash, shownView(first.root)]).toEqual(['#run', ['run']]);

    const second = await onResult();
    asks(second.root)
      .find((ask) => askWord(ask) === 'z-image')
      ?.click();
    await settle();
    expect(second.fixture.log.filter((c) => c[0] === 'say')).toEqual([['say', 'a blue mug (use the z-image model)']]);
  });

  it('with the team down, launches first, then sends the request again at higher quality', async () => {
    const { root, fixture, win } = await onResult({ run: RUN_DOWN });
    buttonNamed(view(root, 'result'), 'Better').click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'launch' || c[0] === 'say')).toEqual([
      ['launch'],
      ['say', 'a blue mug (a higher-quality picture, on a better model)'],
    ]);
    expect(win.location.hash).toBe('#run');
  });

  it('without channels.say the chips are off and say why; while a request works they are off beside a running pill', async () => {
    const { root, fixture } = await onResult({ capabilities: CAPABILITIES.filter((c) => c !== 'channels.say') });
    expect(asks(root).every((a) => a.disabled)).toBe(true);
    expect(
      view(root, 'result')
        .byClass('notice')
        .map((n) => n.textContent),
    ).toContain(NO_SAY);
    buttonNamed(view(root, 'result'), 'Faster').click();
    await settle();
    expect(fixture.names().filter((n) => n === 'say' || n === 'launch')).toEqual([]);

    const working = await onResult({
      history: [
        ...asHistory(GENERATION),
        ...asHistory(UNTIL_MID_GENERATE.slice(0, 1)).map((e) => ({ ...e, id: 'm-0100', conversation: 'm-0100' })),
      ],
    });
    expect(asks(working.root).every((a) => a.disabled)).toBe(true);
    expect(
      only(working.root, 'res-acts')
        .byClass('job')
        .map((p) => [p.textContent, p.getAttribute('data-state'), p.getAttribute('role')]),
    ).toEqual([['running', 'running', 'status']]);
    // With nothing at work the row holds no pill.
    expect(only((await onResult()).root, 'res-acts').byClass('job')).toEqual([]);
  });

  it('opens and closes the whole reply, shown exactly as given', async () => {
    const { root } = await onResult();
    const toggle = only(root, 'res-more');
    const panel = only(root, 'res-whole');
    expect([toggle.textContent, toggle.getAttribute('aria-controls'), panel.getAttribute('id')]).toEqual([
      'ⓘThe whole reply',
      'asha-reply-whole',
      'asha-reply-whole',
    ]);
    expect(toggle.byClass('res-glyph')[0]?.getAttribute('aria-hidden')).toBe('true');
    expect([toggle.getAttribute('aria-expanded'), panel.hidden]).toEqual(['false', true]);
    toggle.click();
    expect([toggle.getAttribute('aria-expanded'), panel.hidden, panel.textContent]).toEqual([
      'true',
      false,
      REPLY_TEXT,
    ]);
    toggle.click();
    expect([toggle.getAttribute('aria-expanded'), panel.hidden]).toEqual(['false', true]);
  });

  it('shows REVISE as Revised, named with the critic’s sentence', async () => {
    const { root } = await onResult({
      history: withReply('SEEN: two handles. REVISE: one handle.\nMade with z-image (50 steps) in 160 s.'),
    });
    const badge = only(root, 'res-verdict');
    expect([badge.className, badge.textContent, badge.getAttribute('aria-label')]).toEqual([
      'res-verdict revise',
      'Revised',
      'The critic asked for a change: two handles.',
    ]);
    expect(only(root, 'model').getAttribute('aria-label')).toBe('Made with z-image, 50 steps, 160 seconds');
  });

  it('falls back to the reply’s lines when no rung line names a listed rung', async () => {
    const { root } = await onResult({
      history: withReply('Read as: a new picture.\nMade with flux-9 (4 steps) in 3 s.'),
    });
    expect(
      only(root, 'res-say')
        .byTag('p')
        .map((p) => p.textContent),
    ).toEqual(['Read as: a new picture.', 'Made with flux-9 (4 steps) in 3 s.']);
    expect(
      ['pill', 'tag', 'res-verdict', 'ask', 'models', 'res-more'].map((c) => only(root, 'res').byClass(c).length),
    ).toEqual([0, 0, 0, 0, 0, 0]);
    // The files are chips (low-text-round R7): the picture's name, and "recipe" for its record.
    expect(
      view(root, 'result')
        .byClass('res-files')[0]
        ?.byClass('chip')
        .map((chip) => chip.textContent),
    ).toEqual(['b1.png', 'recipe']);
  });
});

/** The fixture generation's history with the critic's one edit: the draft and the edit, each with its record (R109). */
const EDITED: readonly RunEvent[] = asHistory(GENERATION).map((e) =>
  e.type === 'message' && e.id === 'm-0008' ? { ...e, files: [B1_PNG, B1_JSON, B1E_PNG, B1E_JSON] } : e,
);
/** The files `show` was asked for, each once however many places show it (the New view's grid shows the final too). */
const shows = (fixture: FixtureHost): readonly unknown[] => [
  ...new Set(fixture.log.filter((c) => c[0] === 'show').map((c) => (c[1] as FileRef).name)),
];
/** Results' Downloads, each an icon button named `Download` (low-text-round R3): the picture's own, then the strip's. */
const downloads = (root: AppElement): readonly AppElement[] =>
  view(root, 'result')
    .byClass('icon-btn')
    .filter((b) => b.getAttribute('aria-label') === 'Download');

describe('Results’ past images and the bar’s Stop (the walkthrough of 2026-12-06)', () => {
  it('lists the earlier pictures alone: the one shown above has no tile, no empty bar and no "Shown above"', async () => {
    const { root, fixture } = await onResult({ history: TWO_RESULTS });
    expect(view(root, 'result').byTag('h1')[0]?.textContent).toBe('a red cup');
    expect(pastOf(root)).toEqual([['b1.png, 1.4 MB'], false, false]);
    expect(root.textContent.includes('Shown above')).toBe(false);
    // The tile holds the earlier picture itself, the one the New view's grid read: Results reads its own alone.
    expect(
      view(root, 'result')
        .byClass('hist')[0]
        ?.byTag('img')
        .map((i) => i.getAttribute('alt')),
    ).toEqual(['b1.png']);
    expect(fixture.log.filter((c) => c[0] === 'show').map((c) => (c[1] as FileRef).name)).toEqual([
      'b1.png',
      'b1e.png',
      'b1e.png',
    ]);
  });

  it('with one picture ever made shows it once and no "Past images" at all; with none made, the heading and its line', async () => {
    const one = await onResult();
    expect(pastOf(one.root)).toEqual([[], true, true]);
    const none = await open({ run: RUN_UP });
    none.win.go('#result');
    expect(pastOf(none.root)).toEqual([[], false, false]);
    expect(view(none.root, 'result').byClass('hist-grid')[0]?.textContent).toBe('No images yet.');
  });

  it('lists an earlier picture of the same name as the one shown above: it is told apart by its reply, not its name', async () => {
    // The second reply's picture is named b1.png too, a picture of its own (short review L4).
    const sameName = TWO_RESULTS.map((e) =>
      e.type === 'message' && e.id === 'm-0108' ? { ...e, files: [{ ...B1E_PNG, name: 'b1.png' }] } : e,
    );
    const { root } = await onResult({ history: sameName });
    expect(pastOf(root)).toEqual([['b1.png, 1.4 MB'], false, false]);
    expect(
      view(root, 'result')
        .byClass('hist')[0]
        ?.byTag('img')
        .map((i) => i.getAttribute('alt')),
    ).toEqual(['b1.png']);
  });

  it('holds nothing in the hidden grid when no earlier picture is listed, not even its empty line (short review L5)', async () => {
    const { root } = await onResult();
    const grid = view(root, 'result').byClass('hist-grid')[0];
    expect([grid?.hidden, grid?.textContent, grid?.childNodes.length]).toEqual([true, '', 0]);
  });

  it('shows Stop whenever the team is up, at work or idle, and never while it is down or offline (R47 (c))', async () => {
    const stopOf = (root: AppElement): readonly unknown[] => {
      const stop = root.byClass('bar-stop')[0];
      return [stop?.hidden, stop?.disabled];
    };
    const bar = (root: AppElement): string => visibleText(root.byClass('bar')[0] as AppElement);
    // Offline, or the server refused: no Stop.
    const down = await open({ run: RUN_DOWN });
    expect([stopOf(down.root), bar(down.root)]).toEqual([[true, false], 'Image GenerationNewResults']);
    const refused = await open({ run: RUN_UP, refuse: 'not now' });
    expect(stopOf(refused.root)).toEqual([true, false]);
    // Up with everything done: Stop, so an idle team can still be stopped here (the short review's M1).
    const done = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    expect([stopOf(done.root), bar(done.root)]).toEqual([[false, false], 'Image GenerationNewResultsStop']);
    // Up with nothing asked, then a request at work, then its reply: Stop throughout, and it stops the team.
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    expect([stopOf(page.root), bar(page.root)]).toEqual([[false, false], 'Image GenerationNewResultsStop']);
    await start(page.root, 'a blue mug');
    expect([stopOf(page.root), bar(page.root)]).toEqual([[false, false], 'Image GenerationNewRunningResultsStop']);
    page.fixture.emit(AFTER_MID_GENERATE);
    await settle();
    expect([stopOf(page.root), bar(page.root)]).toEqual([[false, false], 'Image GenerationNewResultsStop']);
    buttonNamed(page.root, 'Stop').click();
    await settle();
    expect(page.fixture.names().slice(-2)).toEqual(['stop', 'run']);
    // A history whose last request never ended, on a team that is down: nothing to stop.
    const stale = await open({ run: RUN_DOWN, history: asHistory(UNTIL_MID_GENERATE) });
    expect(stopOf(stale.root)).toEqual([true, false]);
  });

  it('a reload mid-run on a team that is up opens on Running, working, with Stop (short review L9)', async () => {
    const { root, win } = await open({ run: RUN_UP, history: asHistory(UNTIL_MID_GENERATE) });
    expect([
      shownView(root),
      win.location.hash,
      root.byClass('pill')[0]?.textContent,
      runningTab(root).hidden,
      root.byClass('bar-stop')[0]?.hidden,
    ]).toEqual([['run'], '#run', 'working', false, false]);
  });

  it('hands focus on when the focused Running tab or Stop goes: to Results, or on the New view to the field (short review L1)', async () => {
    const tabNamed = (root: AppElement, name: string): AppElement | undefined =>
      root
        .byClass('tabs')[0]
        ?.byTag('button')
        .find((b) => b.textContent === name);
    // The Running tab is focused when the reply lands: it goes, Results shows, and Results' tab has the focus.
    const replied = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(replied.root, 'a blue mug');
    runningTab(replied.root).focus();
    replied.fixture.emit(AFTER_MID_GENERATE);
    await settle();
    expect([runningTab(replied.root).hidden, shownView(replied.root)]).toEqual([true, ['result']]);
    expect(replied.win.document.activeElement).toBe(tabNamed(replied.root, 'Results'));
    // Stop is focused on the New view when the team goes down: the composer's field has the focus.
    const script: { run: RunState } = { run: RUN_UP };
    const home = await open(script);
    buttonNamed(home.root, 'Stop').focus();
    script.run = RUN_DOWN;
    home.fixture.emit([{ type: 'agent_left', agent: 'director-1', detail: 'stopped' }]);
    await settle();
    expect(buttonNamed(home.root, 'Stop').hidden).toBe(true);
    expect(home.win.document.activeElement).toBe(prompt(home.root));
    // Stop is focused on Results when the team goes down: Results' tab has the focus.
    const onResults: { run: RunState; history: readonly RunEvent[] } = { run: RUN_UP, history: asHistory(GENERATION) };
    const results = await open(onResults);
    results.win.go('#result');
    buttonNamed(results.root, 'Stop').focus();
    onResults.run = RUN_DOWN;
    results.fixture.emit([{ type: 'agent_left', agent: 'director-1', detail: 'stopped' }]);
    await settle();
    expect([buttonNamed(results.root, 'Stop').hidden, shownView(results.root)]).toEqual([true, ['result']]);
    expect(results.win.document.activeElement).toBe(tabNamed(results.root, 'Results'));
  });
});

describe('the pictures along the way and a download (Version 1.4, R110 to R114)', () => {
  it('shows the final picture, the last, large with its Download; the draft in the strip, read only once in view', async () => {
    const { root, fixture, win } = await onResult({ history: EDITED });
    // Titled by the request's first words (R46); the picture is the result's own.
    expect([
      view(root, 'result').byTag('h1')[0]?.textContent,
      openers(root, 'result')[0]?.getAttribute('aria-label'),
    ]).toEqual(['a blue mug', 'Open b1e.png']);
    expect(shows(fixture)).toEqual(['b1e.png']);
    const strip = only(root, 'res-strip');
    // A picture along the way shows no name or size: both are its name (low-text-round R9).
    expect([
      strip.getAttribute('aria-label'),
      strip.byTag('figcaption'),
      strip.byClass('res-along').map((f) => f.getAttribute('aria-label')),
    ]).toEqual(['Along the way', [], ['b1.png, 1.4 MB']]);
    expect(downloads(root).map((b) => [b.textContent, b.getAttribute('aria-label')])).toEqual([
      ['', 'Download'],
      ['', 'Download'],
    ]);
    // The past images hold each reply's final picture alone, and never the one shown above: here, none.
    expect(pastOf(root)).toEqual([[], true, true]);
    win.intersect(true);
    await settle();
    expect(shows(fixture)).toEqual(['b1e.png', 'b1.png']);
    const asked = fixture.log.filter((c) => c[0] === 'show' && c[1] === B1_PNG).length;
    win.intersect(true);
    await settle();
    expect([asked, fixture.log.filter((c) => c[0] === 'show' && c[1] === B1_PNG).length]).toEqual([1, 1]);
  });

  it("saves through the host's save by the file, and says a refusal beside the button in the host's words", async () => {
    const { root, fixture } = await onResult({
      history: EDITED,
      save: { ok: false, reason: 'refused', detail: 'The server no longer has this picture' },
    });
    const [final, draft] = downloads(root);
    final?.click();
    expect(final?.disabled).toBe(true);
    await settle();
    draft?.click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'save')).toEqual([
      ['save', B1E_PNG],
      ['save', B1_PNG],
    ]);
    expect(final?.disabled).toBe(false);
    // Each picture's failure is said on its own line: the final's under the row of actions, the draft's under it in the
    // strip; the two records' lines, between them with the chips, have nothing to say.
    expect(
      view(root, 'result')
        .byClass('dl-said')
        .map((p) => [p.textContent, p.hidden]),
    ).toEqual([
      ['Not saved: The server no longer has this picture', false],
      ['', true],
      ['', true],
      ['Not saved: The server no longer has this picture', false],
    ]);
    // Saving reads nothing more for a picture: the draft is still not shown until it comes into view.
    expect(shows(fixture)).toEqual(['b1e.png']);
  });

  it('offers no Download on a host of contract 1.0, with no save, nor without files.view; a record’s is its chip', async () => {
    const old = await onResult({ history: EDITED, save: null });
    expect(downloads(old.root)).toEqual([]);
    const blind = await onResult({ history: EDITED, capabilities: CAPABILITIES.filter((c) => c !== 'files.view') });
    expect(downloads(blind.root)).toEqual([]);
    const page = await onResult({ history: EDITED });
    expect(downloads(page.root).map((b) => b.getAttribute('aria-label'))).not.toContain('Download b1e.json');
    expect(downloads(page.root)).toHaveLength(2);
  });
});

/** What a sighted person reads: the text of every element not hidden and not for a screen reader alone. */
const visibleText = (node: AppElement): string =>
  node.hidden || node.classList.contains('asha-sr')
    ? ''
    : node.childNodes.map((child) => (child instanceof AppElement ? visibleText(child) : child.textContent)).join('');

/** The Running tab. */
const runningTab = (root: AppElement): AppElement => {
  const tab = root.byClass('tabs')[0]?.children[1];
  if (tab === undefined) throw new Error('no Running tab');
  return asFake(asHtml(tab as AppElement));
};
/** The Running view's pill: its word, state, role and whether it shows. */
const jobPill = (root: AppElement): readonly unknown[] => {
  const pill = view(root, 'run').byClass('headline')[0]?.byClass('job')[0];
  return [pill?.textContent, pill?.getAttribute('data-state'), pill?.getAttribute('role'), pill?.hidden];
};
/** The Running view's progress bar: its ARIA values and name, and each segment's state and fill. */
const progress = (root: AppElement): readonly unknown[] => {
  const bar = view(root, 'run').byClass('prog')[0];
  return [
    bar?.hidden,
    ['role', 'aria-valuemin', 'aria-valuenow', 'aria-valuemax', 'aria-label'].map((a) => bar?.getAttribute(a)),
    bar?.children.map((s) => `${s.getAttribute('data-state') ?? ''} ${s.style.getPropertyValue('--p')}`),
  ];
};
const WRITER_GONE: RunEvent = { type: 'agent_left', agent: 'writer-1', detail: 'stopped' };

describe('the owner’s second UX inputs (image-generation R43, 2026-12-06)', () => {
  it('shows none of the withdrawn sentences or counts in words, on any view, in any state (R43 (a), (b), (g))', async () => {
    const BANNED = [
      'How it works',
      'Stop the team',
      'steps done',
      'Nothing running',
      'Nothing asked yet',
      'The team is not running',
      'The team is working',
      'Starting the team',
      'In work',
      'not reached',
      'No result yet',
      'appears here when it replies',
      'Made by image_generation',
    ] as const;
    // A count said in words: accepts "step 2 of 16", "1 of 1" and "Step 3"; rejects "16 steps" and "5 steps".
    // Tester: https://regex101.com/?regex=%5Cb%5Cd%2B%20of%20%5Cd%2B%5Cb%7C%5Cbstep%20%5Cd%2B&testString=step%202%20of%2016%0A1%20of%201%0A16%20steps&flags=i
    const COUNT = /\b\d+ of \d+\b|\bstep \d+/i;
    const down = await open({ run: RUN_DOWN, launch: { ok: false, reason: 'partly-up', detail: 'two of four' } });
    await start(down.root, 'a blue mug');
    const stopped = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(stopped.root, 'a blue mug');
    stopped.fixture.emit([WRITER_GONE]);
    const working = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(working.root, 'a blue mug');
    const pages = [
      await open({ run: RUN_UP }),
      await open({ run: RUN_DOWN }),
      down,
      await open({ run: RUN_UP, history: asHistory(GENERATION) }),
      await open({ run: ARTIST_RUN_UP, history: asHistory(ARTIST_GENERATION) }),
      stopped,
      working,
    ];
    const found = pages.flatMap((page, n) =>
      ['#home', '#run', '#result'].flatMap((hash) => {
        page.win.go(hash);
        view(page.root, 'run').byClass('unit')[2]?.click();
        const text = visibleText(page.root);
        return [
          ...BANNED.filter((words) => text.includes(words)),
          ...(COUNT.exec(text)?.[0] === undefined ? [] : [COUNT.exec(text)?.[0]]),
        ].map((words) => `${String(n)} ${hash}: ${String(words)}`);
      }),
    );
    expect(found).toEqual([]);
    // The kit's list, the stage as text, is still there for a screen reader, its step count with it.
    working.win.go('#run');
    expect(working.root.textContent).toContain('Running generate, step 2 of 16');
    expect(view(working.root, 'run').byClass('asha-activity')[0]?.parentNode?.className).toBe('sheet asha-sr');
  });

  it('names Stop exactly "Stop", in the bar and where a team partly up is to be stopped (R43 (c))', async () => {
    const { root } = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(root, 'a blue mug');
    const stop = root.byClass('bar-stop')[0];
    expect([stop?.textContent, stop?.tagName, stop?.hidden]).toEqual(['Stop', 'BUTTON', false]);
    expect(
      root
        .byTag('button')
        .filter((b) => b.textContent.includes('Stop'))
        .map((b) => b.textContent),
    ).toEqual(['Stop']);
  });

  it('has no "How it works": its sentence is in The plan, and the composer opens with the kinds (R43 (b))', async () => {
    const { root } = await open({ run: RUN_UP });
    expect(root.byClass('hint')).toEqual([]);
    expect(root.byTag('details').map((d) => d.className)).toEqual(['plan']);
    expect(root.byTag('summary').map((s) => s.textContent)).toEqual(['The plan, 5 steps']);
    expect(root.byClass('plan')[0]?.byTag('p')[0]?.textContent).toBe('Describe the image, then press Generate.');
    expect(root.byClass('cmp')[0]?.children[0]?.className).toBe('cmp-top');
    expect(root.byClass('cmp-top')[0]?.children[0]?.className).toBe('seg cmp-kinds');
  });

  it('shows the Running tab only while a request is at work, with a mark that turns, and Results when it ends (R43 (d))', async () => {
    const tabs = (root: AppElement): readonly string[] =>
      (root.byClass('tabs')[0]?.children ?? []).filter((t) => !t.hidden).map((t) => t.textContent);
    const { root, fixture, win } = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    expect(tabs(root)).toEqual(['New', 'Results']);
    expect([runningTab(root).textContent, runningTab(root).hidden]).toEqual(['Running', true]);
    await start(root, 'a blue mug');
    expect(tabs(root)).toEqual(['New', 'Running', 'Results']);
    const tab = runningTab(root);
    expect([tab.hidden, tab.getAttribute('aria-current'), win.location.hash]).toEqual([false, 'page', '#run']);
    expect(tab.children.map((c) => [c.tagName, c.className, c.getAttribute('aria-hidden')])).toEqual([
      ['I', 'tab-spin', 'true'],
    ]);
    // It stays while the person looks elsewhere.
    win.go('#home');
    expect(tabs(root)).toEqual(['New', 'Running', 'Results']);
    win.go('#run');
    fixture.emit(ARTIST_AFTER_MID_GENERATE);
    await settle();
    expect(tabs(root)).toEqual(['New', 'Results']);
    expect([win.location.hash, shownView(root)]).toEqual(['#result', ['result']]);
  });

  it('a request that ends with no reply takes the Running tab away and shows Results; a page opened on #run with nothing at work shows what there is', async () => {
    const { root, fixture, win } = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(root, 'a blue mug');
    expect([win.location.hash, runningTab(root).hidden]).toEqual(['#run', false]);
    fixture.emit([WRITER_GONE]);
    await settle();
    expect([win.location.hash, shownView(root), runningTab(root).hidden]).toEqual(['#result', ['result'], true]);
    // Results says which request stopped, in its words and one word of state; a page with none stopped shows no such row.
    const lastRow = (page: AppElement): readonly unknown[] => {
      const row = view(page, 'result').byClass('res-last')[0];
      const pill = row?.byClass('job')[0];
      return [
        row?.hidden,
        row?.getAttribute('role'),
        row?.byClass('req-text')[0]?.textContent,
        pill?.textContent,
        pill?.getAttribute('data-state'),
      ];
    };
    expect(lastRow(root)).toEqual([false, 'status', 'a blue mug', 'stopped', 'stopped']);
    expect(lastRow((await open({ run: RUN_UP, history: asHistory(GENERATION) })).root)).toEqual([
      true,
      'status',
      '',
      'stopped',
      'stopped',
    ]);
    // The Running view of a request that stopped says so in one word.
    win.go('#run');
    expect(jobPill(root)).toEqual(['stopped', 'stopped', 'status', false]);

    const opened = async (history: readonly RunEvent[]): Promise<string> => {
      const win2 = new AppWindow();
      win2.location.hash = '#run';
      const root2 = win2.document.createElement('div');
      win2.document.body.append(root2);
      mount(asHtml(root2), new FixtureHost({ run: RUN_UP, history }).host);
      await settle();
      return win2.location.hash;
    };
    expect(await opened([])).toBe('#home');
    expect(await opened(asHistory(GENERATION))).toBe('#result');
    expect(await opened(asHistory(UNTIL_MID_GENERATE.slice(0, 1)))).toBe('#run');
  });

  it('says a request’s state as a pill and draws its steps as a bar: none done, part done, all done (R43 (a), (g))', async () => {
    // Asked, nothing begun.
    const none = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE.slice(0, 1) });
    await start(none.root, 'a blue mug');
    expect(jobPill(none.root)).toEqual(['running', 'running', 'status', false]);
    expect(progress(none.root)).toEqual([
      false,
      ['progressbar', '0', '0', '5', '0 of 5 steps done, now Read'],
      ['waiting 0%', 'waiting 0%', 'waiting 0%', 'waiting 0%', 'waiting 0%'],
    ]);
    // Read and Write done, Draw at its step 2 of 16.
    const part = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(part.root, 'a blue mug');
    expect(jobPill(part.root)).toEqual(['running', 'running', 'status', false]);
    expect(progress(part.root)).toEqual([
      false,
      ['progressbar', '0', '2', '5', '2 of 5 steps done, now Draw'],
      ['done 100%', 'done 100%', 'working 13%', 'waiting 0%', 'waiting 0%'],
    ]);
    const segments = view(part.root, 'run').byClass('seg-step');
    expect(segments.map((s) => [s.getAttribute('aria-hidden'), s.getAttribute('title')])).toEqual([
      ['true', 'Read'],
      ['true', 'Write'],
      ['true', 'Draw'],
      ['true', 'Review'],
      ['true', 'Reply'],
    ]);
    // The Draw step's own bar on the timeline is filled as far as its command has come, step 2 of 16, with no words
    // (low-text-round R1 (e)); the cards' bar and the columns' meters went with the board.
    const fills = (root: AppElement): readonly (readonly [string | null, string])[] =>
      stepBars(root).map((bar) => [bar.getAttribute('data-state'), bar.style.getPropertyValue('--p')]);
    expect(fills(part.root)).toEqual([
      ['done', ''],
      ['done', ''],
      ['working', '13%'],
    ]);
    expect([view(part.root, 'run').byClass('u-bar'), view(part.root, 'run').byClass('col-meter')]).toEqual([[], []]);
    // All done: the same bar and pill, updated in place (no element is made again, so nothing restarts).
    part.fixture.emit(ARTIST_AFTER_MID_GENERATE);
    await settle();
    part.win.go('#run');
    expect(jobPill(part.root)).toEqual(['done', 'done', 'status', false]);
    expect(progress(part.root)).toEqual([
      false,
      ['progressbar', '0', '5', '5', '5 of 5 steps done'],
      ['done 100%', 'done 100%', 'done 100%', 'done 100%', 'done 100%'],
    ]);
    expect(view(part.root, 'run').byClass('seg-step')).toEqual(segments);
    expect(fills(part.root)).toEqual(Array.from({ length: 6 }, () => ['done', '']));
    // Nothing asked: no pill and no bar.
    const empty = await open({ run: RUN_UP });
    empty.win.go('#run');
    expect([jobPill(empty.root)[3], progress(empty.root)[0]]).toEqual([true, true]);
    expect(view(empty.root, 'run').byTag('h1')[0]?.textContent).toBe('Running');
  });

  it('keeps a step’s bar through every event, so its moving edge is not restarted (low-text-round R1 (h))', async () => {
    const { root, fixture } = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(root, 'a blue mug');
    const before = stepBars(root);
    expect(before).toHaveLength(3);
    // A piece of a model call changes no bar.
    fixture.emit([{ type: 'model_delta', handle: 'critic-1', call: 'c-other', part: 'x' }]);
    expect(stepBars(root).map((bar, n) => bar === before[n])).toEqual([true, true, true]);
    // The next step of the drawing fills Draw's bar where it is: the same element.
    fixture.emit([ARTIST_AFTER_MID_GENERATE[0] as RunEvent]);
    expect(stepBars(root).map((bar, n) => bar === before[n])).toEqual([true, true, true]);
    expect(before[2]?.style.getPropertyValue('--p')).toBe('100%');
  });

  it('says the same state with motion reduced: the words and states are the page’s, the motion the stylesheet’s', async () => {
    const win = new AppWindow();
    win.reducedMotion = true;
    const root = win.document.createElement('div');
    win.document.body.append(root);
    const fixture = new FixtureHost({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    mount(asHtml(root), fixture.host);
    await settle();
    await start(root, 'a blue mug');
    expect(jobPill(root)).toEqual(['running', 'running', 'status', false]);
    expect(runningTab(root).hidden).toBe(false);
    expect(progress(root)[2]).toEqual(['done 100%', 'done 100%', 'working 13%', 'waiting 0%', 'waiting 0%']);
    expect(stepBars(root).map((bar) => bar.getAttribute('data-state'))).toEqual(['done', 'done', 'working']);
    expect(barNames(root)).toEqual([
      'Read, done, qwen3-vl-8b-instruct-q4_k_m',
      'Write, done, qwen3-vl-8b-instruct-q4_k_m',
      'Draw, running, hidream-i1-fast',
    ]);
  });

  it('reads the run again when a member joins or leaves, so a team another page started or stopped is said here (R43 (i); found by A81)', async () => {
    // Found beside the website's page of the same server: the page that had not started the team said offline, with
    // Stop off, through a whole run of it.
    const script: { run: RunState } = { run: RUN_DOWN };
    const { root, fixture } = await open(script);
    const pill = (): string | undefined => root.byClass('pill')[0]?.textContent;
    expect(pill()).toBe('offline');
    expect(buttonNamed(root, 'Stop').hidden).toBe(true);
    expect(fixture.names()).toEqual(['run', 'watch']);
    // Another page starts the team: its members join in one burst, read once now and once more after it.
    script.run = RUN_UP;
    fixture.emit(RUN_UP.agents.map((a): RunEvent => ({ type: 'agent_joined', agent: a.handle })));
    await settle();
    expect(pill()).toBe('online');
    expect(buttonNamed(root, 'Stop').hidden).toBe(false);
    expect(fixture.names()).toEqual(['run', 'watch', 'run', 'run']);
    // That page's request is at work here too: the pill and the Running tab follow it.
    fixture.emit(UNTIL_MID_GENERATE.slice(0, 1));
    expect([pill(), runningTab(root).hidden, buttonNamed(root, 'Stop').hidden]).toEqual(['working', false, false]);
    // And stops the team.
    script.run = RUN_DOWN;
    fixture.emit([{ type: 'agent_left', agent: 'director-1', detail: 'stopped' }]);
    await settle();
    expect(pill()).toBe('offline');
    expect(buttonNamed(root, 'Stop').hidden).toBe(true);
    expect(fixture.names()).toEqual(['run', 'watch', 'run', 'run', 'run']);
  });
});

/** The buttons that open a picture, in a view. */
const openers = (root: AppElement, name: string): readonly AppElement[] => view(root, name).byClass('pic-zoom');
const dialogs = (root: AppElement): readonly AppElement[] => root.byTag('dialog');
/** The viewer's icon buttons that show: each one's name. */
const tools = (root: AppElement): readonly (string | null)[] =>
  (dialogs(root)[0]?.byClass('icon-btn') ?? []).filter((b) => !b.hidden).map((b) => b.getAttribute('aria-label'));
const tool = (root: AppElement, name: string): AppElement => {
  const found = dialogs(root)[0]
    ?.byClass('icon-btn')
    .find((b) => b.getAttribute('aria-label') === name);
  if (found === undefined) throw new Error(`no tool "${name}"`);
  return found;
};
/** A page with one past image, on the New view, whose browser can draw a canvas. */
async function withPast(script: Partial<Script> = {}): Promise<Page> {
  const page = await open({ run: RUN_UP, history: asHistory(GENERATION), ...script });
  page.win.document.canvasContext = () => recordingContext().ctx;
  return page;
}
/** The viewer's image, loaded at 1024 by 768. */
const loaded = (page: Page): AppElement => {
  const image = asFake(page.fixture.images.at(-1) as unknown as HTMLElement);
  Object.assign(image, { complete: true, naturalWidth: 1024, naturalHeight: 768 });
  return image;
};

describe('a picture full screen (image-generation R43 (e))', () => {
  it('a past image pressed opens a modal dialog with Save to device, Edit and Close, each an icon button with a name and a tooltip', async () => {
    const { root, win, fixture } = await withPast();
    const [opener] = openers(root, 'home');
    expect(
      openers(root, 'home').map((b) => [b.tagName, b.getAttribute('aria-label'), b.getAttribute('title')]),
    ).toEqual([['BUTTON', 'Open b1.png', 'b1.png, 1.4 MB']]);
    expect(dialogs(root)).toEqual([]);
    opener?.click();
    const [dialog] = dialogs(root);
    if (dialog === undefined) throw new Error('no dialog');
    expect([
      dialog.className,
      dialog.getAttribute('open'),
      dialog.modalShows,
      dialog.getAttribute('aria-label'),
    ]).toEqual(['viewer', '', 1, 'b1.png']);
    expect(dialog.parentNode).toBe(root);
    // Share is not shown: this browser has no share.
    expect(tools(root)).toEqual(['Save to device', 'Edit', 'Close']);
    expect(
      dialog
        .byClass('icon-btn')
        .map((b) => [
          b.tagName,
          b.getAttribute('type'),
          b.getAttribute('aria-label'),
          b.getAttribute('title'),
          b.textContent,
          b.children.map((c) => [c.className, c.getAttribute('aria-hidden')]),
        ]),
    ).toEqual([
      ['BUTTON', 'button', 'Save to device', 'Save to device', '', [['ico ico-save', 'true']]],
      ['BUTTON', 'button', 'Edit', 'Edit', '', [['ico ico-edit', 'true']]],
      ['BUTTON', 'button', 'Share', 'Share', '', [['ico ico-share', 'true']]],
      ['BUTTON', 'button', 'Close', 'Close', '', [['ico ico-close', 'true']]],
    ]);
    expect(dialog.byClass('viewer-tools')[0]?.getAttribute('role')).toBe('toolbar');
    expect(dialog.byClass('viewer-name')[0]?.textContent).toBe('b1.png');
    // The keyboard is in the dialog, on its first button; the picture is the host's, asked for once more, by its file.
    expect(win.document.activeElement).toBe(tool(root, 'Save to device'));
    expect(fixture.log.filter((c) => c[0] === 'show')).toEqual([
      ['show', B1_PNG],
      ['show', B1_PNG],
    ]);
    expect(dialog.byTag('img').map((i) => i.getAttribute('alt'))).toEqual(['b1.png']);
  });

  it('Escape closes it and gives focus back to the picture pressed; so do Close and the dialog’s own cancel', async () => {
    const { root, win } = await withPast();
    const [opener] = openers(root, 'home');
    const closedBy = (close: (dialog: AppElement) => void): readonly unknown[] => {
      win.document.activeElement = null;
      opener?.click();
      const [dialog] = dialogs(root);
      if (dialog === undefined) throw new Error('no dialog');
      close(dialog);
      return [dialogs(root).length, dialog.getAttribute('open'), win.document.activeElement];
    };
    expect(
      closedBy((dialog) => {
        dialog.dispatch(new FakeEvent('keydown', { key: 'Escape' }));
      }),
    ).toEqual([0, null, opener]);
    expect(
      closedBy(() => {
        tool(root, 'Close').click();
      }),
    ).toEqual([0, null, opener]);
    expect(
      closedBy((dialog) => {
        dialog.dispatch(new FakeEvent('cancel'));
      }),
    ).toEqual([0, null, opener]);
    // Another key closes nothing.
    opener?.click();
    dialogs(root)[0]?.dispatch(new FakeEvent('keydown', { key: 'Enter' }));
    expect(dialogs(root)).toHaveLength(1);
  });

  it('gives focus to the button now in the picture’s place when a redraw replaced the one pressed', async () => {
    // The result's own picture is kept through a redraw (low-text-round R3); an earlier one's tile is drawn again.
    const page = await onResult({ history: TWO_RESULTS });
    const [own, first] = openers(page.root, 'result');
    expect(first?.getAttribute('aria-label')).toBe('Open b1.png');
    first?.click();
    // An event of the run draws the Results view again while the viewer is open.
    page.fixture.emit([{ type: 'model_delta', handle: 'critic-1', call: 'c-late', part: 'x' }]);
    const [ownNow, now] = openers(page.root, 'result');
    expect(ownNow).toBe(own);
    expect([now === first, first?.isConnected, now?.isConnected]).toEqual([false, false, true]);
    dialogs(page.root)[0]?.dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect(page.win.document.activeElement).toBe(now);
  });

  it('opens from the result’s own picture and from an earlier one in the past images too', async () => {
    const { root } = await onResult({ history: TWO_RESULTS });
    expect(openers(root, 'result').map((b) => b.getAttribute('aria-label'))).toEqual(['Open b1e.png', 'Open b1.png']);
    openers(root, 'result')[1]?.click();
    expect(dialogs(root)[0]?.getAttribute('aria-label')).toBe('b1.png');
    // One viewer at a time.
    openers(root, 'result')[0]?.click();
    expect(dialogs(root)).toHaveLength(1);
  });

  it('a press on the dark around the picture closes it and gives focus back; a press on the picture does not (review UT-M3)', async () => {
    const { root, win } = await withPast();
    const [opener] = openers(root, 'home');
    opener?.click();
    const stage = dialogs(root)[0]?.byClass('viewer-pic')[0];
    const frame = stage?.byClass('pic')[0];
    if (stage === undefined || frame === undefined) throw new Error('no picture');
    const press = (target: AppElement): void => {
      stage.dispatch(Object.assign(new FakeEvent('click'), { target }));
    };
    win.document.activeElement = null;
    press(frame);
    expect([dialogs(root).length, win.document.activeElement]).toEqual([1, null]);
    press(stage);
    expect([dialogs(root).length, win.document.activeElement]).toEqual([0, opener]);
  });

  it('Save to device saves through the host’s save by the file, and says a refusal in the host’s words', async () => {
    const { root, fixture } = await withPast({ save: { ok: false, reason: 'refused', detail: 'The disk is full' } });
    openers(root, 'home')[0]?.click();
    const save = tool(root, 'Save to device');
    const said = (): readonly unknown[] => {
      const line = dialogs(root)[0]?.byClass('viewer-said')[0];
      return [line?.textContent, line?.hidden, line?.getAttribute('role')];
    };
    expect(said()).toEqual(['', true, 'status']);
    save.click();
    expect(save.disabled).toBe(true);
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'save')).toEqual([['save', B1_PNG]]);
    expect([save.disabled, said()]).toEqual([false, ['Not saved: The disk is full', false, 'status']]);
    // Saved: nothing is said.
    const fine = await withPast();
    openers(fine.root, 'home')[0]?.click();
    tool(fine.root, 'Save to device').click();
    await settle();
    expect(fine.fixture.log.filter((c) => c[0] === 'save')).toEqual([['save', B1_PNG]]);
    expect(dialogs(fine.root)[0]?.byClass('viewer-said')[0]?.hidden).toBe(true);
  });

  it('shows no Save on a host with no save (contract 1.0), and focus starts on Edit', async () => {
    const { root, win } = await withPast({ save: null });
    openers(root, 'home')[0]?.click();
    expect(tools(root)).toEqual(['Edit', 'Close']);
    expect(win.document.activeElement).toBe(tool(root, 'Edit'));
  });

  it('Edit closes it and makes the picture the composer’s source: the request sent names it', async () => {
    const { root, fixture, win } = await onResult();
    openers(root, 'result')[0]?.click();
    tool(root, 'Edit').click();
    expect([dialogs(root).length, win.location.hash, shownView(root)]).toEqual([0, '#home', ['home']]);
    expect(root.byClass('cmp-picked')[0]?.byClass('attach-name')[0]?.textContent).toBe('b1.png');
    expect(buttonNamed(root, 'Edit an image').getAttribute('aria-pressed')).toBe('true');
    expect(win.document.activeElement).toBe(prompt(root));
    prompt(root).value = 'make it red';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'say')).toEqual([['say', 'In b1.png, make it red']]);
  });

  it('shows Share only where the browser says it can share the picture’s file, and shares that file', async () => {
    const page = await withPast();
    const asked: (readonly File[])[] = [];
    const shared: { readonly files?: readonly File[]; readonly title?: string }[] = [];
    page.win.navigator = {
      canShare: (data) => {
        asked.push(data.files ?? []);
        return true;
      },
      share: (data) => {
        shared.push(data);
        return Promise.resolve();
      },
    };
    openers(page.root, 'home')[0]?.click();
    // The picture has not loaded: there is no file yet, so no Share.
    expect(tools(page.root)).toEqual(['Save to device', 'Edit', 'Close']);
    expect(asked).toEqual([]);
    loaded(page).dispatch(new FakeEvent('load'));
    await settle();
    expect(tools(page.root)).toEqual(['Save to device', 'Edit', 'Share', 'Close']);
    expect(asked.map((files) => files.map((f) => [f.name, f.type]))).toEqual([[['b1.png', 'image/png']]]);
    tool(page.root, 'Share').click();
    await settle();
    expect(shared.map((s) => [s.title, s.files?.map((f) => [f.name, f.type])])).toEqual([
      ['b1.png', [['b1.png', 'image/png']]],
    ]);
    // The file is the picture as the browser drew it, at its own size.
    expect(await shared[0]?.files?.[0]?.text()).toBe('1024x768');
    expect(page.fixture.names().filter((n) => n === 'save' || n === 'say')).toEqual([]);
  });

  it('shows no Share where canShare says no, where the browser has none, or where no canvas can be read', async () => {
    const refuses = await withPast();
    let shares = 0;
    refuses.win.navigator = {
      canShare: () => false,
      share: () => {
        shares += 1;
        return Promise.resolve();
      },
    };
    openers(refuses.root, 'home')[0]?.click();
    loaded(refuses).dispatch(new FakeEvent('load'));
    await settle();
    expect(tools(refuses.root)).toEqual(['Save to device', 'Edit', 'Close']);
    // Hidden, it does nothing else in Share's place: no save, no request, no share.
    tool(refuses.root, 'Share').dispatch(new FakeEvent('click'));
    await settle();
    expect([shares, refuses.fixture.names().filter((n) => n === 'save' || n === 'say')]).toEqual([0, []]);

    const none = await withPast();
    openers(none.root, 'home')[0]?.click();
    loaded(none).dispatch(new FakeEvent('load'));
    await settle();
    expect(tools(none.root)).toEqual(['Save to device', 'Edit', 'Close']);

    const blind = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    blind.win.navigator = { canShare: () => true, share: () => Promise.resolve() };
    openers(blind.root, 'home')[0]?.click();
    loaded(blind).dispatch(new FakeEvent('load'));
    await settle();
    expect(tools(blind.root)).toEqual(['Save to device', 'Edit', 'Close']);
  });

  it('says a share that failed, and says nothing when the person closed the share sheet', async () => {
    const page = await withPast();
    let fail: Error = Object.assign(new Error('The person closed it'), { name: 'AbortError' });
    page.win.navigator = { canShare: () => true, share: () => Promise.reject(fail) };
    openers(page.root, 'home')[0]?.click();
    loaded(page).dispatch(new FakeEvent('load'));
    await settle();
    const said = (): readonly unknown[] => {
      const line = dialogs(page.root)[0]?.byClass('viewer-said')[0];
      return [line?.textContent, line?.hidden];
    };
    tool(page.root, 'Share').click();
    await settle();
    expect(said()).toEqual(['', true]);
    fail = new Error('Sharing is not allowed here');
    tool(page.root, 'Share').click();
    await settle();
    expect(said()).toEqual(['Not shared: Sharing is not allowed here', false]);
  });

  it('unmounting with the viewer open closes it and leaves nothing', async () => {
    const page = await withPast();
    openers(page.root, 'home')[0]?.click();
    const [dialog] = dialogs(page.root);
    page.unmount();
    expect([dialog?.getAttribute('open'), dialog?.isConnected, page.root.childNodes.length]).toEqual([null, false, 0]);
  });
});

describe('Try another: what each chip sends (image-generation R43 (f))', () => {
  it('each chip sends the request as the person wrote it, with what the chip asks for added', async () => {
    const labels = asks((await onResult()).root).map(askWord);
    const sent: (readonly [string, unknown])[] = [];
    for (const [n, label] of labels.entries()) {
      const page = await onResult();
      asks(page.root)[n]?.click();
      await settle();
      const says = page.fixture.log.filter((c) => c[0] === 'say');
      expect(says).toHaveLength(1);
      sent.push([label, says[0]?.[1]]);
    }
    expect(sent).toEqual([
      ['Faster', 'a blue mug (a quick picture, on a faster model)'],
      ['Better', 'a blue mug (a higher-quality picture, on a better model)'],
      ['flux-2-klein-4b', 'a blue mug (use the flux-2-klein-4b model)'],
      ['z-image-turbo', 'a blue mug (use the z-image-turbo model)'],
      ['z-image', 'a blue mug (use the z-image model)'],
      ['chroma1-hd', 'a blue mug (use the chroma1-hd model)'],
      ['qwen-image-2512', 'a blue mug (use the qwen-image-2512 model)'],
      ['hidream-o1', 'a blue mug (use the hidream-o1 model)'],
      ['hidream-i1-full', 'a blue mug (use the hidream-i1-full model)'],
    ]);
    // No chip sends its own label as the request.
    expect(sent.filter(([label, text]) => text === label || text === label.toLowerCase())).toEqual([]);
  });

  it('offers no chip on a result whose picture came from an upload, which a chip could not send again (review CR-M2)', async () => {
    // The team's own reading says the source was an upload: on any page, from the history alone.
    const uploaded = asHistory(GENERATION).map((e) =>
      e.type === 'message' && e.id === 'm-0008'
        ? { ...e, text: e.text.replace('Read as: a new picture.', 'Read as: an edit of your upload mug.png.') }
        : e,
    );
    const read = await onResult({ history: uploaded });
    expect([asks(read.root), view(read.root, 'result').byClass('models')]).toEqual([[], []]);
    expect(only(read.root, 'model').textContent).toBe('hidream-i1-fast');
    // A request this page sent with an upload, whatever the reply reads: no chip either.
    const { root, fixture, win } = await open({ run: RUN_UP, afterSay: GENERATION });
    const input = root.byClass('attach-input')[0];
    if (input === undefined) throw new Error('no picker');
    input.files = [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'mug.png')];
    input.dispatch(new FakeEvent('change'));
    for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    prompt(root).value = 'a blue mug';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'say')).toEqual([
      ['say', 'a blue mug', { upload: 'u-1', name: 'mug.png' }],
    ]);
    win.go('#result');
    // Titled by the request's first words (R46); the picture is the result's own.
    expect([
      view(root, 'result').byTag('h1')[0]?.textContent,
      openers(root, 'result')[0]?.getAttribute('aria-label'),
    ]).toEqual(['a blue mug', 'Open b1.png']);
    expect([asks(root), view(root, 'result').byClass('models')]).toEqual([[], []]);
    // The same request sent as words alone keeps its chips.
    const words = await open({ run: RUN_UP, afterSay: GENERATION });
    await start(words.root, 'a blue mug');
    words.win.go('#result');
    expect(asks(words.root)).toHaveLength(9);
  });

  it('names Faster and Higher quality by what they do, and a chip pressed on a chip’s own result adds one part, not two', async () => {
    const { root } = await onResult();
    expect(
      asks(root)
        .slice(0, 2)
        .map((a) => [a.getAttribute('aria-label'), a.getAttribute('title')]),
    ).toEqual([
      ['The same request, quicker, on a faster model', 'The same request, quicker, on a faster model'],
      [
        'The same request, at higher quality, on a better model',
        'The same request, at higher quality, on a better model',
      ],
    ]);
    const again = await onResult({
      history: asHistory(GENERATION).map((e) =>
        e.type === 'message' && e.id === e.conversation ? { ...e, text: 'a blue mug (use the z-image model)' } : e,
      ),
    });
    asks(again.root).at(-1)?.click();
    await settle();
    expect(again.fixture.log.filter((c) => c[0] === 'say')).toEqual([
      ['say', 'a blue mug (use the hidream-i1-full model)'],
    ]);
  });
});

/** "How it was made": each step's summary, whether it is open, and its blocks' texts in order. */
const madeOf = (root: AppElement): readonly unknown[] =>
  view(root, 'result')
    .byClass('made-step')
    .map((step) => {
      const [details] = step.byTag('details');
      return [
        step.byTag('summary')[0]?.children.map((c) => c.textContent),
        details?.getAttribute('open'),
        step.byClass('made-k').map((k) => k.textContent),
        step.byClass('made-text').map((t) => t.textContent),
        step.byClass('made-model').map((m) => m.textContent),
        step.byTag('img').map((i) => i.getAttribute('alt')),
      ];
    });
const RUNGS = 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=89 quality=default';
const CHAT_MODEL = 'qwen3-vl-8b-instruct-q4_k_m';
const ARTIST_REPORT = REPLY_TEXT.slice(REPLY_TEXT.indexOf('Made with '));
/** The six steps of the artist's generation, as every page shows them but for `artist`, the models of its first. */
const MADE = (artist: readonly string[], chat: readonly string[] = [CHAT_MODEL]): readonly unknown[] => [
  [
    ['1', '', 'analyst', 'Read'],
    null,
    ['Input', 'Output'],
    ['classify\nThe message: a blue mug', 'CASE: new'],
    chat,
    [],
  ],
  [
    ['2', '', 'writer', 'Write'],
    null,
    ['Input', 'Output'],
    ['caption\nThe message: a blue mug', 'SHAPE: square\nQUALITY: default\nA blue ceramic mug on a table.'],
    chat,
    [],
  ],
  [
    ['3', '', 'artist', 'Draw'],
    null,
    ['Input', 'Output'],
    [
      'generate quality=default\nShape: square\nCaption: "A blue ceramic mug on a table."\nMessage: "a blue mug"\nThe analyst read the request as:\nCASE: new',
      `drew b1 ${RUNGS}`,
    ],
    artist,
    ['b1.png'],
  ],
  [
    ['4', '', 'critic', 'Review'],
    null,
    ['Input', 'Output'],
    [`look b1 ${RUNGS}\n/channel/b1-preview.png`, 'SEEN: a blue ceramic mug on a plain table, one handle.\nACCEPT'],
    chat,
    [],
  ],
  [
    ['5', '', 'artist', 'Draw'],
    null,
    ['Input', 'Output'],
    [`finish b1 ${RUNGS}\nVerdict: accept`, `kept b1\n${ARTIST_REPORT}`],
    // The finish runs no model call: none is named for it, as none is guessed (image-generation R45).
    [],
    ['b1.png'],
  ],
  [['6', '', 'director', 'Reply'], null, ['Input', 'Output'], ['a blue mug', REPLY_TEXT], [], []],
];

describe('How it was made: the numbered steps that occurred (image-generation R43 (h))', () => {
  it('on the server’s own page, live: six numbered steps in order, closed, each with its member’s input and output', async () => {
    const { root, fixture, win } = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_GENERATION });
    await start(root, 'a blue mug');
    await settle();
    expect(win.location.hash).toBe('#result');
    const card = view(root, 'result').byClass('made')[0];
    const sheet = view(root, 'result').byClass('sheet')[1];
    expect([card?.tagName, card?.parentNode === sheet, sheet?.byTag('h2')[0]?.textContent]).toEqual([
      'OL',
      true,
      'How it was made',
    ]);
    // The artist's first step ran the pack's generate on the rung hidream-i1-fast: its model here.
    expect(madeOf(root)).toEqual(MADE(['hidream-i1-fast', '16 steps']));
    // Each step is the browser's own disclosure, so the keyboard opens it; its member's dot is its colour.
    const [first] = view(root, 'result').byClass('made-step');
    expect(first?.children.map((c) => c.tagName)).toEqual(['DETAILS']);
    expect(first?.byTag('details')[0]?.children.map((c) => [c.tagName, c.className])).toEqual([
      ['SUMMARY', ''],
      ['DIV', 'made-io'],
      ['DIV', 'made-io'],
    ]);
    const dot = first?.byClass('agent-dot')[0];
    expect([dot?.getAttribute('aria-hidden'), dot?.style.getPropertyValue('--c') === '']).toEqual(['true', false]);
    // The artist's picture is small and read only once it is seen: nothing more was asked of the host for it yet.
    expect(fixture.log.filter((c) => c[0] === 'show')).toEqual([['show', B1_PNG]]);
    win.intersect(true);
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'show')).toHaveLength(3);
  });

  it('on the website, whose relay sends no piece of a member’s call: the same six steps, word for word', async () => {
    const frames = ARTIST_GENERATION.filter((e) => e.type !== 'model_delta');
    const { root } = await open({ run: ARTIST_RUN_UP, place: 'website', afterSay: frames });
    await start(root, 'a blue mug');
    await settle();
    expect(madeOf(root)).toEqual(MADE(['hidream-i1-fast', '16 steps']));
  });

  it('rejoined from the history, which holds messages alone: the same words, and no model, as no event names one', async () => {
    for (const place of ['local', 'website'] as const) {
      const page = await open({ run: ARTIST_RUN_UP, place, history: asHistory(ARTIST_GENERATION) });
      page.win.go('#result');
      expect(madeOf(page.root)).toEqual(MADE([], []));
    }
  });

  it('keeps a step open through a redraw, and says so briefly when an answer never reached the page', async () => {
    const page = await open({ run: ARTIST_RUN_UP, history: asHistory(ARTIST_GENERATION) });
    page.win.go('#result');
    const second = (): AppElement | undefined => view(page.root, 'result').byClass('made-step')[1]?.byTag('details')[0];
    const opened = second();
    opened?.setAttribute('open', '');
    opened?.dispatch(new FakeEvent('toggle'));
    page.fixture.emit([{ type: 'model_delta', handle: 'critic-1', call: 'c-late', part: 'x' }]);
    expect([second() === opened, second()?.getAttribute('open')]).toEqual([false, '']);
    expect(view(page.root, 'result').byClass('made-step')[0]?.byTag('details')[0]?.getAttribute('open')).toBeNull();
    // The critic's answer lost: its step says no output reached this page, and invents none.
    const lost = await open({
      run: ARTIST_RUN_UP,
      history: asHistory(ARTIST_GENERATION).filter((e) => e.type !== 'message' || e.id !== 'm-0009'),
    });
    lost.win.go('#result');
    expect((madeOf(lost.root)[3] as readonly unknown[])[3]).toEqual([
      `look b1 ${RUNGS}\n/channel/b1-preview.png`,
      'No output reached this page.',
    ]);
  });

  it('shows no card of steps and no sentence while nothing is made: a heading, three words and the ghost tiles', async () => {
    const { root, win } = await open({ run: RUN_UP });
    win.go('#result');
    const result = view(root, 'result');
    expect(result.byTag('h1')[0]?.textContent).toBe('Results');
    expect(visibleText(result)).toBe('ResultsNothing made yet.');
  });

  it('heads a result with the request’s title and its prompt as the person wrote it, no sentence around it (R46)', async () => {
    const { root } = await onResult();
    const headline = view(root, 'result').byClass('headline')[0];
    expect(headline?.children.map((c) => [c.tagName, c.className, c.textContent, c.hidden])).toEqual([
      ['H1', '', 'a blue mug', false],
      // Who sent it and when are a button and a pill (low-text-round R6): the words are their names.
      ['BUTTON', 'sent', 'U', false],
      ['SPAN', 'pop sent-said', '', true],
      ['TIME', 'pill req-when', '3:00 PM', false],
      ['PRE', 'req-text', 'a blue mug', false],
    ]);
  });
});

/** The quick edits, each pill's label and the whole instruction it sends (modules/app_image_generation/src/presets.ts). */
const QUICK_EDITS: readonly (readonly [string, string])[] = [
  [
    'Watercolor',
    'Transform this image into a highly detailed watercolor painting with soft flowing brushstrokes, delicate washes of colour, subtle blending of pigments, visible paper texture and gentle gradients. Keep the subject and the composition as they are.',
  ],
  [
    'Oil painting',
    'Transform this image into a classical oil painting with thick textured brushstrokes, rich deep colours, visible canvas texture, soft glowing light and painterly edges. Keep the subject and the composition as they are.',
  ],
  [
    'Pencil sketch',
    'Transform this image into a detailed graphite pencil sketch on white paper with fine line work, cross-hatched shading, soft smudged tones and no colour. Keep the subject and the composition as they are.',
  ],
  [
    'Cartoon',
    'Transform this image into a highly detailed vibrant cartoon illustration with bold outlines, vivid saturated colours, clean smooth lines, expressive features and simple dynamic shading. Keep the subject and the composition as they are.',
  ],
  [
    'Anime',
    'Transform this image into a Japanese anime illustration with clean line art, cel shading, large expressive eyes, vivid colours and a softly painted background. Keep the subject and the composition as they are.',
  ],
  [
    'Pixel art',
    'Transform this image into retro 16-bit pixel art with large crisp square pixels, a limited colour palette, hard edges and no smoothing. Keep the subject and the composition as they are.',
  ],
  [
    'Stained glass',
    'Transform this image into a stained glass artwork with vivid translucent colours, bold dark lead lines between intricate glass panels, rich jewel tones and light shining through the glass, in the style of a cathedral window. Keep the subject and the composition as they are.',
  ],
  [
    'Impressionist',
    'Transform this image into a French impressionist painting with visible textured brushstrokes, luminous pastel colours, dappled light and a dreamy atmosphere. Keep the subject and the composition as they are.',
  ],
  [
    'Remove background',
    'Remove the background of this image and replace it with a plain white background. Keep the main subject exactly as it is, with clean edges.',
  ],
  [
    'Make it night',
    'Change this image to night time: a dark sky with stars, cool moonlight, deep shadows and any lamps or windows glowing warmly. Change nothing else in the scene.',
  ],
  [
    'Add snow',
    'Add snow to this image: snow falling gently and a soft layer of fresh snow on the ground and on every surface, under cold winter light. Change nothing else in the scene.',
  ],
];

describe('the owner’s third UX inputs (image-generation R44, 2026-12-06)', () => {
  const composer = (root: AppElement): AppElement => {
    const found = root.byClass('cmp')[0];
    if (found === undefined) throw new Error('no composer');
    return found;
  };
  /** The composer's parts that show, in order, by class. */
  const parts = (root: AppElement): readonly string[] =>
    composer(root)
      .children.filter((c) => !c.hidden)
      .map((c) => c.className);
  const pills = (root: AppElement): readonly AppElement[] => root.byClass('edit-pill');
  const pill = (root: AppElement, label: string): AppElement => {
    const found = pills(root).find((p) => p.textContent === label);
    if (found === undefined) throw new Error(`no pill "${label}"`);
    return found;
  };
  const says = (fixture: FixtureHost): readonly Call[] => fixture.log.filter((c) => c[0] === 'say');
  const picked = (root: AppElement): AppElement => {
    const found = root.byClass('cmp-picked')[0];
    if (found === undefined) throw new Error('no chosen image');
    return found;
  };

  it('shows the chosen past image above the field, with its name, and its control clears it (R44 (a))', async () => {
    const { root, fixture, win } = await withPast();
    expect(picked(root).hidden).toBe(true);
    editTile(root, 'b1.png').click();
    const card = picked(root);
    expect(card.hidden).toBe(false);
    expect(card.byTag('img').map((i) => i.getAttribute('alt'))).toEqual(['b1.png']);
    expect(card.byClass('attach-name').map((n) => n.textContent)).toEqual(['b1.png']);
    // Above the field: the card comes before the box among the composer's parts, the pills after it.
    expect(parts(root).slice(0, 6)).toEqual(['cmp-top', 'plan', 'cmp-picked', 'cmp-words', 'cmp-box', 'cmp-pills']);
    // The picture is the host's, asked for by its file: once for the grid, once for the composer.
    expect(fixture.log.filter((c) => c[0] === 'show')).toEqual([
      ['show', B1_PNG],
      ['show', B1_PNG],
    ]);
    const clear = card.byTag('button');
    expect(clear.map((b) => [b.textContent, b.getAttribute('aria-label'), b.getAttribute('type')])).toEqual([
      ['×', 'Remove b1.png', 'button'],
    ]);
    clear[0]?.click();
    expect([picked(root).hidden, picked(root).byTag('img')]).toEqual([true, []]);
    expect(win.document.activeElement).toBe(buttonNamed(root, 'Edit an image'));
    expect(parts(root).slice(0, 6)).toEqual(['cmp-top', 'plan', 'cmp-source', 'cmp-words', 'cmp-box', 'cmp-pills']);
    // With nothing chosen, neither the button nor a pill sends anything: the page says what is missing.
    prompt(root).value = 'make it red';
    buttonNamed(root, 'Generate').click();
    pill(root, 'Watercolor').click();
    await settle();
    expect(says(fixture)).toEqual([]);
    expect(root.byClass('cmp-notice')[0]?.textContent).toBe(SENTENCES.noSource);
  });

  it('shows the picture chosen by the viewer’s Edit above the field, and no sentence of it (R44 (a))', async () => {
    const { root } = await withPast();
    openers(root, 'home')[0]?.click();
    tool(root, 'Edit').click();
    expect([
      picked(root).hidden,
      picked(root)
        .byTag('img')
        .map((i) => i.getAttribute('alt')),
    ]).toEqual([false, ['b1.png']]);
    expect(root.byClass('cmp-source')[0]?.hidden).toBe(true);
    expect(root.textContent).not.toContain('Editing b1.png');
  });

  it('offers the quick edits only in edit mode: a named group of buttons, each with its whole prompt as its tooltip (R44 (b))', async () => {
    const { root } = await withPast();
    const row = root.byClass('cmp-pills')[0];
    if (row === undefined) throw new Error('no pills');
    expect([row.hidden, row.getAttribute('role'), row.getAttribute('aria-label')]).toEqual([
      true,
      'group',
      'Quick edits',
    ]);
    buttonNamed(root, 'Edit an image').click();
    expect(row.hidden).toBe(false);
    expect(pills(root).map((p) => [p.textContent, p.getAttribute('title')])).toEqual(QUICK_EDITS);
    // Operable by keyboard: each a button of the browser's own, in the tab order, enabled.
    expect([
      ...new Set(
        pills(root).map((p) =>
          [p.tagName, p.getAttribute('type'), String(p.getAttribute('tabindex') === '-1'), String(p.disabled)].join(
            ' ',
          ),
        ),
      ),
    ]).toEqual(['BUTTON button false false']);
    expect(pills(root).every((p) => row.children.includes(p))).toBe(true);
    buttonNamed(root, 'New image').click();
    expect(row.hidden).toBe(true);
  });

  it('a pill pressed sends its whole prompt as an edit of the chosen past image, at once, the box untouched (R44 (b))', async () => {
    const sent = await QUICK_EDITS.reduce<Promise<readonly (readonly Call[])[]>>(async (before, [label]) => {
      const all = await before;
      const { root, fixture } = await withPast();
      editTile(root, 'b1.png').click();
      prompt(root).value = 'left as typed';
      pill(root, label).click();
      await settle();
      expect(prompt(root).value).toBe('left as typed');
      return [...all, says(fixture)];
    }, Promise.resolve([]));
    expect(sent[0]).toEqual([
      [
        'say',
        'In b1.png, transform this image into a highly detailed watercolor painting with soft flowing brushstrokes, delicate washes of colour, subtle blending of pigments, visible paper texture and gentle gradients. Keep the subject and the composition as they are.',
      ],
    ]);
    expect(sent).toEqual(
      QUICK_EDITS.map(([, text]) => [['say', `In b1.png, ${text.charAt(0).toLowerCase()}${text.slice(1)}`]]),
    );
  });

  it('a typed prompt still sends as typed, with the chosen image (R44 (b))', async () => {
    const { root, fixture } = await withPast();
    editTile(root, 'b1.png').click();
    prompt(root).value = 'give the mug a gold rim';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(says(fixture)).toEqual([['say', 'In b1.png, give the mug a gold rim']]);
  });

  /** Attaches `name` through the picker, and lets its checks and upload finish. */
  const attachFile = async (root: AppElement, name: string): Promise<void> => {
    const input = root.byClass('attach-input')[0];
    if (input === undefined) throw new Error('no picker');
    input.files = [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], name)];
    input.dispatch(new FakeEvent('change'));
    for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const uploadCard = (root: AppElement): AppElement => {
    const found = root.byClass('attach-card')[0];
    if (found === undefined) throw new Error('no upload card');
    return found;
  };
  /** A quick edit's whole prompt, by its label. */
  const promptOf = (label: string): string => {
    const found = QUICK_EDITS.find(([name]) => name === label);
    if (found === undefined) throw new Error(`no quick edit "${label}"`);
    return found[1];
  };
  const [watercolor, oil] = [promptOf('Watercolor'), promptOf('Oil painting')];

  it('a second quick edit of the same upload is sent with a fresh upload, the first being spent, on a server older than contract 1.4 (review CR-M1)', async () => {
    const { root, fixture } = await open({ run: RUN_UP });
    await attachFile(root, 'mug.png');
    pill(root, 'Watercolor').click();
    await settle();
    for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    // The card still offers the picture, and nothing is uploaded until the next edit is sent (2026-12-11).
    expect(fixture.log.filter((c) => c[0] === 'attach')).toEqual([['attach', 'mug.png']]);
    expect([
      uploadCard(root).hidden,
      uploadCard(root)
        .byClass('attach-name')
        .map((n) => n.textContent),
    ]).toEqual([false, ['mug.png']]);
    pill(root, 'Oil painting').click();
    await settle();
    expect(fixture.log.filter((c) => c[0] === 'attach' || c[0] === 'say')).toEqual([
      ['attach', 'mug.png'],
      ['say', watercolor, { upload: 'u-1', name: 'mug.png' }],
      ['attach', 'mug.png'],
      ['say', oil, { upload: 'u-2', name: 'mug.png' }],
    ]);
    expect(root.byClass('cmp-notice')[0]?.textContent).toBe('');
    // A typed edit after them goes with a third upload, made as it is sent.
    prompt(root).value = 'give the mug a gold rim';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(says(fixture).at(-1)).toEqual(['say', 'give the mug a gold rim', { upload: 'u-3', name: 'mug.png' }]);
    expect(root.byClass('cmp-notice')[0]?.textContent).toBe('');
    expect(root.byClass('attach-live')[0]?.textContent).toBe('Image attached: mug.png');
    // Removed while its request was on its way: the request goes, nothing is uploaded again, and no card comes back.
    const removed = await open({ run: RUN_UP });
    await attachFile(removed.root, 'mug.png');
    pill(removed.root, 'Watercolor').click();
    uploadCard(removed.root)
      .byTag('button')
      .find((b) => b.getAttribute('aria-label') === 'Remove mug.png')
      ?.click();
    await settle();
    for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect([
      says(removed.fixture),
      removed.fixture.log.filter((c) => c[0] === 'attach'),
      uploadCard(removed.root).hidden,
    ]).toEqual([[['say', watercolor, { upload: 'u-1', name: 'mug.png' }]], [['attach', 'mug.png']], true]);
  });

  it('keeps the upload but hides its card while a new image is chosen, and sends the words alone, as for a past image (review CR-L5)', async () => {
    const { root, fixture } = await open({ run: RUN_UP });
    await attachFile(root, 'mug.png');
    expect([buttonNamed(root, 'Edit an image').getAttribute('aria-pressed'), uploadCard(root).hidden]).toEqual([
      'true',
      false,
    ]);
    buttonNamed(root, 'New image').click();
    expect(uploadCard(root).hidden).toBe(true);
    await start(root, 'a red car');
    expect(says(fixture)).toEqual([['say', 'a red car']]);
    expect(uploadCard(root).hidden).toBe(true);
    // Back to editing: the same upload, unspent, is the image edited.
    buttonNamed(root, 'Edit an image').click();
    expect([
      uploadCard(root).hidden,
      uploadCard(root)
        .byClass('attach-name')
        .map((n) => n.textContent),
    ]).toEqual([false, ['mug.png']]);
    await start(root, 'make it red');
    expect(says(fixture).at(-1)).toEqual(['say', 'make it red', { upload: 'u-1', name: 'mug.png' }]);
    // A file attached while a new image is chosen makes the request an edit of it, its card shown.
    buttonNamed(root, 'New image').click();
    await attachFile(root, 'cup.png');
    expect([
      buttonNamed(root, 'Edit an image').getAttribute('aria-pressed'),
      uploadCard(root).hidden,
      uploadCard(root)
        .byClass('attach-name')
        .map((n) => n.textContent),
    ]).toEqual(['true', false, ['cup.png']]);
  });

  it('the pills are off where the page may not send, as the button is (R44 (b))', async () => {
    const { root } = await open({
      run: RUN_UP,
      history: asHistory(GENERATION),
      capabilities: CAPABILITIES.filter((c) => c !== 'channels.say'),
    });
    buttonNamed(root, 'Edit an image').click();
    expect([buttonNamed(root, 'Generate').disabled, ...new Set(pills(root).map((p) => p.disabled))]).toEqual([
      true,
      true,
    ]);
  });

  it('the button reads exactly Generate, new or editing, and the page says neither withdrawn name (R44 (c))', async () => {
    const { root } = await withPast();
    const go = (): readonly string[] => (root.byClass('cmp-box')[0]?.byClass('go') ?? []).map((b) => b.textContent);
    const states = [go()];
    buttonNamed(root, 'Edit an image').click();
    states.push(go());
    editTile(root, 'b1.png').click();
    states.push(go());
    buttonNamed(root, 'New image').click();
    states.push(go());
    expect(states).toEqual([['Generate'], ['Generate'], ['Generate'], ['Generate']]);
    expect(['Make the image', 'Edit the image'].filter((words) => root.textContent.includes(words))).toEqual([]);
    expect(root.byClass('plan')[0]?.byTag('p')[0]?.textContent).toBe('Describe the image, then press Generate.');
  });

  it('shows "The plan" only on the New view: in the composer, closed, right before the field (R44 (d))', async () => {
    const { root, win } = await open({ run: RUN_UP, history: asHistory(GENERATION) });
    expect(root.children.map((c) => c.className)).toEqual(['bar', 'notice bar-said', 'asha-sr', 'cols']);
    const plans = root.byClass('plan').filter((p) => p.tagName === 'DETAILS');
    expect(plans.map((p) => [p.getAttribute('open'), p.parentNode === composer(root)])).toEqual([[null, true]]);
    expect(parts(root).slice(0, 4)).toEqual(['cmp-top', 'plan', 'cmp-words', 'cmp-box']);
    /** Whether the plan shows: neither it nor anything it is in is hidden. */
    const shows = (): boolean => {
      const [plan] = plans;
      if (plan === undefined) throw new Error('no plan');
      return [plan, ...root.descendants().filter((d) => d.descendants().includes(plan))].every((d) => !d.hidden);
    };
    expect(shows()).toBe(true);
    win.go('#run');
    expect([shownView(root), shows()]).toEqual([['run'], false]);
    win.go('#result');
    expect([shownView(root), shows()]).toEqual([['result'], false]);
    win.go('#home');
    expect([shownView(root), shows()]).toEqual([['home'], true]);
  });

  it('shows no plan on the Running view while a request is at work (R44 (d))', async () => {
    const { root } = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    prompt(root).value = 'a blue mug';
    buttonNamed(root, 'Generate').click();
    await settle();
    expect(shownView(root)).toEqual(['run']);
    expect(
      view(root, 'run')
        .byTag('details')
        .filter((d) => d.classList.contains('plan')),
    ).toEqual([]);
    expect(root.byClass('side')[0]?.hidden).toBe(true);
    expect(root.byTag('details').filter((d) => d.classList.contains('plan') && d.parentNode === root)).toEqual([]);
  });
});

describe('a request titled by its first words, its prompt as written below (image-generation R46, A67)', () => {
  // The owner, 2026-12-06: "The Image Generation app shows the prompt provided by the user in large bold heading-like
  // text - this is weird. It should just show the prompt as preformatted text and give the job a shorter title, maybe
  // just the first few words of the prompt followed by '...'".
  const LONG =
    'A lighthouse on a rocky cliff at dusk,\n  warm light in its windows, waves breaking below and gulls overhead';
  const TITLE = 'A lighthouse on a rocky…';
  const withPrompt = (events: readonly RunEvent[]): readonly RunEvent[] =>
    events.map((e) => (e.type === 'message' && e.id === CONVERSATION ? { ...e, text: LONG } : e));
  /** Every heading's text in the page, hidden ones too: none may hold the whole prompt, or its words past the title's. */
  const headings = (root: AppElement): readonly string[] =>
    ['h1', 'h2', 'h3', 'h4'].flatMap((tag) => root.byTag(tag).map((h) => h.textContent));
  const promptOf = (root: AppElement, name: string): readonly unknown[] => {
    const head = view(root, name).byClass('headline')[0];
    const title = head?.byTag('h1')[0];
    const pre = head?.byTag('pre')[0];
    return [
      title?.textContent,
      pre?.className,
      pre?.textContent,
      pre?.hidden,
      title?.getAttribute('aria-describedby') === pre?.getAttribute('id') && pre?.getAttribute('id') !== null,
    ];
  };

  it('Running: the title, then the prompt whole and as written, which describes the title to a screen reader', async () => {
    const { root } = await open({ run: ARTIST_RUN_UP, afterSay: withPrompt(ARTIST_UNTIL_MID_GENERATE) });
    await start(root, LONG);
    expect(promptOf(root, 'run')).toEqual([TITLE, 'req-text', LONG, false, true]);
    expect(headings(root).filter((h) => h.includes('waves'))).toEqual([]);
    // The title is said once on the view (low-text-round R2): the board's cards, which each repeated it, are gone.
    expect(
      view(root, 'run')
        .descendants()
        .filter((d) => d.children.length === 0 && d.textContent === TITLE)
        .map((d) => d.tagName),
    ).toEqual(['H1']);
  });

  it('Results: the same title and prompt, and no heading holds the prompt', async () => {
    const { root, win } = await open({ run: ARTIST_RUN_UP, afterSay: withPrompt(ARTIST_GENERATION) });
    await start(root, LONG);
    win.go('#result');
    expect(promptOf(root, 'result')).toEqual([TITLE, 'req-text', LONG, false, true]);
    expect(headings(root).filter((h) => h.includes('waves'))).toEqual([]);
  });

  it('a short prompt is its own title, whole, with no …', async () => {
    const { root } = await onResult();
    expect(promptOf(root, 'result')).toEqual(['a blue mug', 'req-text', 'a blue mug', false, true]);
  });

  // Short review 2026-12-06 M5: the drawer's heading names the step and the request's title, never the whole prompt.
  it('heads a step’s drawer with its step and the request’s title', async () => {
    const { root } = await open({ run: ARTIST_RUN_UP, afterSay: withPrompt(ARTIST_UNTIL_MID_GENERATE) });
    await start(root, LONG);
    stepBars(root)[0]?.click();
    expect(root.byClass('drawer')[0]?.byTag('h2')[0]?.textContent).toBe(`Read: ${TITLE}`);
    expect(headings(root).filter((h) => h.includes('waves'))).toEqual([]);
  });

  // Short review 2026-12-06 L8: a prompt in a right-to-left script is laid out by its own first strong character.
  it('lays out the prompt by its own direction', async () => {
    const { root, win } = await open({ run: ARTIST_RUN_UP, afterSay: withPrompt(ARTIST_GENERATION) });
    await start(root, LONG);
    const dirs = (): readonly (string | null)[] =>
      ['run', 'result'].map(
        (name) => view(root, name).byClass('headline')[0]?.byTag('pre')[0]?.getAttribute('dir') ?? null,
      );
    expect(dirs()).toEqual(['auto', 'auto']);
    win.go('#result');
    expect(dirs()).toEqual(['auto', 'auto']);
  });

  // Short review 2026-12-06 L3, as the timeline has it since low-text-round R1 (f): a step whose calls' events name no
  // model is named by its step and state alone, with no empty model after them.
  it('names a step whose model call names no model by its step and state alone', async () => {
    const unnamed = ARTIST_UNTIL_MID_GENERATE.map((e) =>
      e.type === 'model_start' || e.type === 'model_done' ? { ...e, model: undefined } : e,
    );
    const { root } = await open({ run: ARTIST_RUN_UP, afterSay: unnamed });
    await start(root, 'a blue mug');
    expect(stepBars(root).map((b) => [b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent])).toEqual([
      ['Read, done', 'Read, done', ''],
      ['Write, done', 'Write, done', ''],
      ['Draw, running, hidream-i1-fast', 'Draw, running, hidream-i1-fast', ''],
    ]);
  });

  // Short review 2026-12-06 L1: a prompt of no words (white space alone) has no title; the h1 is never empty, and no
  // empty prompt is shown or describes it.
  it('a prompt of white space alone: Running keeps its own heading, Results the picture’s name, no prompt shown', async () => {
    const blank = (events: readonly RunEvent[]): readonly RunEvent[] =>
      events.map((e) => (e.type === 'message' && e.id === CONVERSATION ? { ...e, text: ' \n\t ' } : e));
    const { root, win } = await open({ run: ARTIST_RUN_UP, afterSay: blank(ARTIST_GENERATION) });
    await start(root, 'x');
    const shown = (name: string): readonly unknown[] => {
      const head = view(root, name).byClass('headline')[0];
      const title = head?.byTag('h1')[0];
      return [title?.textContent, head?.byTag('pre')[0]?.hidden, title?.getAttribute('aria-describedby') ?? null];
    };
    expect(shown('run')).toEqual(['Running', true, null]);
    stepBars(root)
      .find((bar) => bar.getAttribute('aria-label')?.startsWith('Review,') === true)
      ?.click();
    expect(root.byClass('drawer')[0]?.byTag('h2')[0]?.textContent).toBe('Review');
    win.go('#result');
    expect(shown('result')).toEqual(['b1.png', true, null]);
  });
});

/**
 * What a sighted person reads, as a browser's `innerText` gives it: `visibleText`, less what a closed `details` holds
 * but its `summary`, and less a `dialog` that is not open. The fake page hides neither; a browser shows neither
 * (low-text-round, what P2 left for P6).
 */
const readText = (node: AppElement): string => {
  if (node.hidden || node.classList.contains('asha-sr')) return '';
  const closed = node.getAttribute('open') === null;
  if (node.tagName === 'DIALOG' && closed) return '';
  return node.childNodes
    .filter(
      (child) => node.tagName !== 'DETAILS' || !closed || (child instanceof AppElement && child.tagName === 'SUMMARY'),
    )
    .map((child) => (child instanceof AppElement ? readText(child) : child.textContent))
    .join('');
};

describe('the low-text round’s withdrawn wording, page-wide (low-text-round R1 to R13, A1)', () => {
  /** Each sentence, heading and label the round withdrew from what a sighted person reads. */
  const BANNED = [
    'The board',
    'Who worked when',
    'Sent by you',
    'Sent as you',
    'Sent by an invited person',
    'Sent by user',
    'Try another',
    'Higher quality',
    'Files',
    'Read as:',
    ' steps · ',
    'Along the way',
    'Past images',
    'How it was made',
    'The team screens nothing it makes',
    'The plan: 5 steps',
    'They appear here as the team makes them',
    'Edit b1.png',
  ] as const;
  /** A history as another user's: each message's user replaced. */
  const sentBy = (user: string, events: readonly RunEvent[]): readonly RunEvent[] =>
    events.map((e) => (e.type === 'message' ? { ...e, user } : e));
  /** The cloud's id of an invited person: `c` and 31 hex. */
  const INVITED = `c${'0123456789abcdef'.repeat(2).slice(1)}`;

  it('shows none of it on New, Running mid-draw or Results, whoever sent the request; each is still said to a screen reader', async () => {
    const working = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_UNTIL_MID_GENERATE });
    await start(working.root, 'a blue mug');
    const pages: readonly (readonly [string, Page])[] = [
      ['nothing made', await open({ run: RUN_UP })],
      ['mid-draw, sent here', working],
      ['two replies', await open({ run: RUN_UP, history: TWO_RESULTS })],
      ['two replies, the artist on the roster', await open({ run: ARTIST_RUN_UP, history: TWO_RESULTS })],
      ['a draft and its edit', await open({ run: RUN_UP, history: EDITED })],
      ['an invited person’s', await open({ run: RUN_UP, history: sentBy(INVITED, TWO_RESULTS) })],
      ['another user’s', await open({ run: RUN_UP, history: sentBy('sam', TWO_RESULTS) })],
      ['mid-draw, from the history', await open({ run: RUN_UP, history: asHistory(UNTIL_MID_GENERATE) })],
    ];
    const found = pages.flatMap(([name, page]) =>
      ['#home', '#run', '#result'].flatMap((hash) => {
        page.win.go(hash);
        const text = readText(page.root);
        return BANNED.filter((words) => text.includes(words)).map((words) => `${name} ${hash}: ${words}`);
      }),
    );
    expect(found).toEqual([]);
    // The board's heading was for a screen reader alone: with the board gone (R1) no page holds it at all.
    expect(pages.filter(([, page]) => page.root.textContent.includes('The board')).map(([name]) => name)).toEqual([]);
    // The helper reads what is there: the same pages do show their title, their time and their controls' words.
    working.win.go('#run');
    expect(readText(view(working.root, 'run').byClass('headline')[0] as AppElement)).toBe(
      'a blue mugrunning3:00 PMa blue mug',
    );
    const [, , two] = pages;
    two?.[1].win.go('#result');
    const results = readText(view(two?.[1].root as AppElement, 'result'));
    expect(
      ['a red cup', 'Faster', 'Better', 'hidream-i1-fast', '89 s', 'b1e.png', 'The whole reply'].map((w) =>
        results.includes(w),
      ),
    ).toEqual(Array.from({ length: 7 }, () => true));
    // What was withdrawn from the eye is kept for a screen reader: as the outline's headings and as names.
    const whole = (page: Page | undefined, name: string): string => view(page?.root as AppElement, name).textContent;
    expect([
      whole(working, 'run').includes('Who worked when'),
      whole(two?.[1], 'result').includes('Past images'),
      whole(two?.[1], 'result').includes('How it was made'),
      sentWhen(working.root),
    ]).toEqual([true, true, true, 'Sent by you, from this page · Dec 3, 3:00 PM']);
  });

  it('skips what a closed details holds but its summary, and a dialog that is not open, as a browser’s innerText does', async () => {
    const { win } = await open({ run: RUN_UP });
    const make = (tag: string, text: string, ...children: AppElement[]): AppElement => {
      const node = win.document.createElement(tag);
      node.textContent = text;
      node.append(...children);
      return node;
    };
    const closed = make('details', '', make('summary', 'Step 1'), make('p', 'Read as: a new picture.'));
    const opened = make('details', '', make('summary', 'Step 2'), make('p', 'inside'));
    opened.setAttribute('open', '');
    const dialog = make('dialog', 'b1.png');
    const sr = make('h2', 'Past images');
    sr.className = 'asha-sr';
    const gone = make('p', 'gone');
    gone.hidden = true;
    const box = make('div', '', closed, opened, dialog, sr, gone, make('p', 'kept'));
    expect(readText(box)).toBe('Step 1Step 2insidekept');
    dialog.setAttribute('open', '');
    closed.setAttribute('open', '');
    expect(readText(box)).toBe('Step 1Read as: a new picture.Step 2insideb1.pngkept');
  });

  it('shows "See the result" on Running only once a request is done (R2 (c))', async () => {
    const headline = (root: AppElement): string => readText(view(root, 'run').byClass('headline')[0] as AppElement);
    const first = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    expect(headline(first.root)).toBe('Runningwaiting');
    await start(first.root, 'a blue mug');
    expect([shownView(first.root), headline(first.root)]).toEqual([['run'], 'a blue mugrunning3:00 PMa blue mug']);
    // An earlier request done and a newer one at work: Running is shown, and now offers the way to the result.
    const second = await open({
      run: RUN_UP,
      history: TWO_RESULTS.filter((e) => e.type !== 'message' || e.id !== 'm-0108'),
    });
    expect([shownView(second.root), headline(second.root)]).toEqual([
      ['run'],
      'a red cuprunning3:00 PMSee the resulta red cup',
    ]);
  });
});

describe('a session lost and resumed (the owner, 2026-12-07: "the website reconnects by itself and updates state")', () => {
  const GAP: RunEvent = { type: 'gap' };
  const tabNamed = (root: AppElement, name: string): AppElement => {
    const found = root.byClass('tab').find((t) => t.textContent === name);
    if (found === undefined) throw new Error(`no tab "${name}"`);
    return found;
  };
  /** Where the page is: its hash, the view shown, and whether the Running tab is hidden. */
  const where = (page: Page): readonly unknown[] => [
    page.win.location.hash,
    shownView(page.root),
    runningTab(page.root).hidden,
  ];
  /** The Results view's row for a request that stopped: hidden or not, its words, its pill's word. */
  const stoppedRow = (root: AppElement): readonly unknown[] => {
    const row = view(root, 'result').byClass('res-last')[0];
    return [row?.hidden, row?.byClass('req-text')[0]?.textContent, row?.byClass('job')[0]?.textContent];
  };
  /** A second request, as its sender's page hears it live, and the director's first step on it. */
  const second = (id: string, of: number): Extract<RunEvent, { type: 'message' }> => {
    const event = UNTIL_MID_GENERATE[of];
    if (event?.type !== 'message') throw new Error('not a message');
    return { ...event, id, conversation: 'm-0101' };
  };
  const SECOND_ASKED = second('m-0101', 0);
  const SECOND_STEP = second('m-0102', 1);
  /** A page whose host holds each read of the run until the test answers it. */
  const openHeld = (): { page: Page; answer: (run: RunState) => Promise<void>; asked: () => number } => {
    const win = new AppWindow();
    const root = win.document.createElement('div');
    win.document.body.append(root);
    const fixture = new FixtureHost({ run: RUN_UP });
    const waiting: ((run: RunState) => void)[] = [];
    let asked = 0;
    const host: ApplicationHost = {
      ...fixture.host,
      run: () => {
        asked += 1;
        return new Promise((resolve) => {
          waiting.push((run) => {
            resolve({ ok: true, run });
          });
        });
      },
    };
    const unmount = mount(asHtml(root), host);
    const answer = async (run: RunState): Promise<void> => {
      const next = waiting.shift();
      if (next === undefined) throw new Error('no read of the run is waiting');
      next(run);
      await settle();
    };
    return { page: { win, root, fixture, unmount }, answer, asked: () => asked };
  };
  /** A page as the website opens it: the run read, then the history, a request at work in it; on New, as opened. */
  const openedMidRun = async (script: { run: RunState }): Promise<Page> => {
    const page = await open(script);
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    await settle();
    expect(where(page)).toEqual(['', ['home'], false]);
    return page;
  };

  it('moves to Results, with the finished picture, when the request it showed as running ended in the replayed history', async () => {
    const page = await openedMidRun({ run: RUN_UP });
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], true]);
    expect(page.fixture.log.filter((c) => c[0] === 'show')).toEqual([['show', B1_PNG]]);
    expect([
      view(page.root, 'result').byTag('h1')[0]?.textContent,
      openers(page.root, 'result')[0]?.getAttribute('aria-label'),
      tabNamed(page.root, 'Results').getAttribute('aria-current'),
      stoppedRow(page.root),
    ]).toEqual(['a blue mug', 'Open b1.png', 'page', [true, '', 'stopped']]);
  });

  it('moves from Running too, a request this page sent, and the move is made once: New pressed after it stays New', async () => {
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(page.root, 'a blue mug');
    expect([where(page), page.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['#run', ['run'], false],
      '1 home>run request away=0 up=1',
    ]);
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect([where(page), page.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['#result', ['result'], true],
      '2 run>result tab-gone away=0 up=1',
    ]);
    // Followed no more: a second request, live, shows Running, and its next step leaves the page there.
    page.fixture.emit([SECOND_ASKED]);
    expect(where(page)).toEqual(['#run', ['run'], false]);
    page.fixture.emit([SECOND_STEP]);
    await settle();
    expect(where(page)).toEqual(['#run', ['run'], false]);
    tabNamed(page.root, 'New').click();
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(page)).toEqual(['#home', ['home'], false]);
  });

  it('leaves the person where they went: New pressed, or the back button, while the request ran', async () => {
    const pressed = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(pressed.root, 'a blue mug');
    tabNamed(pressed.root, 'New').click();
    expect(where(pressed)).toEqual(['#home', ['home'], false]);
    pressed.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    // The page has the truth all the same: no Running tab, and Results holds the request.
    expect(where(pressed)).toEqual(['#home', ['home'], true]);
    tabNamed(pressed.root, 'Results').click();
    expect(view(pressed.root, 'result').byTag('h1')[0]?.textContent).toBe('a blue mug');

    const back = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    await start(back.root, 'a blue mug');
    back.win.go('#home');
    back.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(back)).toEqual(['#home', ['home'], true]);
  });

  it('leaves the person composing an edit: a picture’s Edit is the person’s choice of the New view', async () => {
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    page.win.document.canvasContext = () => recordingContext().ctx;
    await start(page.root, 'a blue mug');
    page.fixture.emit(AFTER_MID_GENERATE);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], true]);
    // Another page's request, heard of in a resumed session's history: at work, this page still on Results.
    const second = TWO_RESULTS.filter((e) => e.type === 'message' && e.id === 'm-0101');
    page.fixture.emit([GAP, ...asHistory(GENERATION), ...second]);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], false]);
    openers(page.root, 'result')[0]?.click();
    tool(page.root, 'Edit').click();
    expect(where(page)).toEqual(['#home', ['home'], false]);
    page.fixture.emit([GAP, ...TWO_RESULTS]);
    await settle();
    expect(where(page)).toEqual(['#home', ['home'], true]);
  });

  it('does not move for a request it never showed as running: one sent and answered while the page was away', async () => {
    const page = await open({ run: RUN_UP });
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(page)).toEqual(['', ['home'], true]);
    // Nor at the page's first history, which holds a request and its reply: the page opens on New.
    const first = await open({ run: RUN_UP });
    first.fixture.emit(asHistory(GENERATION));
    await settle();
    expect(where(first)).toEqual(['', ['home'], true]);
  });

  it('reads the run again on a gap, once, and says what it reads: a team stopped while away is offline, Stop gone', async () => {
    const script: { run: RunState } = { run: RUN_UP };
    const page = await open(script);
    const pill = (): string | undefined => page.root.byClass('pill')[0]?.textContent;
    expect([pill(), buttonNamed(page.root, 'Stop').hidden, page.fixture.names()]).toEqual([
      'online',
      false,
      ['run', 'watch'],
    ]);
    script.run = RUN_DOWN;
    page.fixture.emit([GAP]);
    await settle();
    expect([pill(), buttonNamed(page.root, 'Stop').hidden, page.fixture.names()]).toEqual([
      'offline',
      true,
      ['run', 'watch', 'run'],
    ]);
    // Started again while away: the next gap's read says so.
    script.run = RUN_UP;
    page.fixture.emit([GAP]);
    await settle();
    expect([pill(), buttonNamed(page.root, 'Stop').hidden, page.fixture.names()]).toEqual([
      'online',
      false,
      ['run', 'watch', 'run', 'run'],
    ]);
    expect(where(page)).toEqual(['', ['home'], true]);
  });

  it('shows the failure when the team was stopped while away: the request stopped, on Results, in its words', async () => {
    const script: { run: RunState } = { run: RUN_UP };
    const page = await openedMidRun(script);
    script.run = RUN_DOWN;
    // The history holds no reply: the team was stopped before it made one.
    page.fixture.emit([GAP, ...asHistory(UNTIL_MID_GENERATE)]);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], true]);
    expect([
      stoppedRow(page.root),
      page.root
        .byClass('asha-sr')
        .filter((s) => s.getAttribute('role') === 'status')
        .map((s) => s.textContent),
    ]).toEqual([[false, 'a blue mug', 'stopped'], ['offline']]);
    expect(page.fixture.names().filter((name) => name === 'run')).toEqual(['run', 'run']);
  });

  it('shows the failure where the person stayed too: on New, pressed before, the Running tab goes and Results holds it', async () => {
    const script: { run: RunState } = { run: RUN_UP };
    const page = await openedMidRun(script);
    tabNamed(page.root, 'New').click();
    script.run = RUN_DOWN;
    page.fixture.emit([GAP]);
    await settle();
    expect(where(page)).toEqual(['#home', ['home'], true]);
    tabNamed(page.root, 'Results').click();
    expect(stoppedRow(page.root)).toEqual([false, 'a blue mug', 'stopped']);
  });

  it('keeps the request stopped when the run is read before the history comes: its older steps, replayed, start nothing', async () => {
    const script: { run: RunState } = { run: RUN_UP };
    const page = await open(script);
    // The request and the director's first word to the analyst, heard before the session was lost.
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE).slice(0, 2));
    script.run = RUN_DOWN;
    page.fixture.emit([GAP]);
    await settle();
    expect([where(page), stoppedRow(page.root)]).toEqual([
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
    ]);
    // The rest of what the team did before it was stopped, which this page had not heard.
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    await settle();
    expect([where(page), stoppedRow(page.root)]).toEqual([
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
    ]);
    // Started again, and the team takes the request up, live: it is at work once more.
    script.run = RUN_UP;
    page.fixture.emit(RUN_UP.agents.map((a): RunEvent => ({ type: 'agent_joined', agent: a.handle })));
    await settle();
    page.fixture.emit(AFTER_MID_GENERATE.filter((e) => e.type === 'message' && e.id === 'm-0006'));
    expect([runningTab(page.root).hidden, page.root.byClass('pill')[0]?.textContent]).toEqual([false, 'working']);
  });

  it('stops a request no member had taken up, too, when the team was stopped while away (short review CR-M1)', async () => {
    const script: { run: RunState } = { run: RUN_UP };
    const page = await open(script);
    // The request alone: sent, and waiting.
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE).slice(0, 1));
    expect(where(page)).toEqual(['', ['home'], false]);
    script.run = RUN_DOWN;
    page.fixture.emit([GAP, ...asHistory(UNTIL_MID_GENERATE).slice(0, 1)]);
    await settle();
    expect([where(page), stoppedRow(page.root), page.root.byClass('pill')[0]?.textContent]).toEqual([
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
      'offline',
    ]);
  });

  it('says a read of the run that failed after a gap, and reads again when the session next speaks, once a burst (short review CR-H1)', async () => {
    const script: { run: RunState; refuse?: string } = { run: RUN_UP };
    const page = await openedMidRun(script);
    const said = (): readonly unknown[] => {
      const line = page.root.byClass('bar-said')[0];
      return [line?.hidden, line?.textContent, line?.getAttribute('role')];
    };
    const reads = (): number => page.fixture.names().filter((name) => name === 'run').length;
    expect([said(), reads()]).toEqual([[true, '', 'alert'], 1]);
    // The server is not reachable yet when the gap is said, as on the server's own page.
    script.run = RUN_DOWN;
    script.refuse = 'the server did not answer';
    page.fixture.emit([GAP]);
    await settle();
    expect([said(), reads(), where(page)]).toEqual([
      [false, 'The team’s state was not read: the server did not answer', 'alert'],
      2,
      ['', ['home'], false],
    ]);
    // The history replayed, still not answered: one more read for the burst, not one a message.
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    await settle();
    expect([said()[0], reads(), where(page)]).toEqual([false, 3, ['', ['home'], false]]);
    // The session speaks again and the server answers: the read is the gap's, so the team found down stops the request.
    delete script.refuse;
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE).slice(0, 1));
    await settle();
    expect([said(), reads(), where(page), stoppedRow(page.root)]).toEqual([
      [true, '', 'alert'],
      4,
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
    ]);
    // Read: nothing more is asked for by what comes next.
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    await settle();
    expect(reads()).toBe(4);
  });

  const NOT_SENT: RunEvent = {
    type: 'error',
    reason: 'attachment_failed',
    detail: 'your message was not sent: the channel’s file space is full',
  };
  /** The line under the bar: hidden or not, its words. */
  const barLine = (page: Page): readonly unknown[] => {
    const line = page.root.byClass('bar-said')[0];
    return [line?.hidden, line?.textContent];
  };

  it('says an error the server sends on the channel, on every view, until the next request is sent (a message answered as taken, whose file could not be copied; applications R81a)', async () => {
    const page = await open({ run: RUN_UP });
    await start(page.root, 'make it blue');
    expect(barLine(page)).toEqual([true, '']);
    page.fixture.emit([NOT_SENT]);
    const words = 'Your message was not sent: the channel’s file space is full';
    expect(barLine(page)).toEqual([false, words]);
    // On each view, through later events, and through a read of the run that the server answers.
    for (const hash of ['#result', '#home']) {
      page.win.go(hash);
      expect(barLine(page)).toEqual([false, words]);
    }
    // Nor is it written again, which a screen reader would hear as a second failure: its text node is the same one.
    const line = page.root.byClass('bar-said')[0];
    const spoken = line?.childNodes[0];
    page.fixture.emit([{ type: 'agent_joined', agent: 'critic-2' }]);
    await settle();
    expect(page.fixture.names().filter((name) => name === 'run')).toHaveLength(2);
    expect(barLine(page)).toEqual([false, words]);
    expect([spoken !== undefined, line?.childNodes[0] === spoken]).toEqual([true, true]);
    await start(page.root, 'make it blue');
    expect(barLine(page)).toEqual([true, '']);
  });

  it('keeps that line while the next request is refused: nothing was sent', async () => {
    const page = await open({ run: RUN_DOWN, launch: { ok: false, reason: 'failed', detail: 'no disk' } });
    page.fixture.emit([NOT_SENT]);
    await start(page.root, 'make it blue');
    expect(page.fixture.names()).toEqual(['run', 'watch', 'launch']);
    expect(barLine(page)[0]).toBe(false);
  });

  it('a message said not to have been sent is no longer awaited: the same words sent without a picture are no upload’s', async () => {
    const page = await open({ run: RUN_UP });
    const input = page.root.byClass('attach-input')[0];
    if (input === undefined) throw new Error('no picker');
    input.files = [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'mug.png')];
    input.dispatch(new FakeEvent('change'));
    for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    await start(page.root, 'a blue mug');
    page.fixture.emit([NOT_SENT]);
    buttonNamed(page.root, 'New image').click();
    await start(page.root, 'a blue mug');
    expect(page.fixture.log.filter((c) => c[0] === 'say')).toEqual([
      ['say', 'a blue mug', { upload: 'u-1', name: 'mug.png' }],
      ['say', 'a blue mug'],
    ]);
    page.fixture.emit(GENERATION);
    await settle();
    // A result made from words alone offers Faster and Better; one made from an upload offers neither.
    expect(asks(page.root).slice(0, 2).map(askWord)).toEqual(['Faster', 'Better']);
  });

  it('says the state not read before an error, and the error again once the state is read', async () => {
    const script: { run: RunState; refuse?: string } = { run: RUN_UP };
    const page = await open(script);
    // As the server's own page is told when its watch ends for good (src/app-shell/local-host.ts).
    page.fixture.emit([{ type: 'error', reason: 'refused', detail: 'this page is signed out' }]);
    expect(barLine(page)).toEqual([false, 'This page is signed out']);
    script.refuse = 'the server did not answer';
    page.fixture.emit([GAP]);
    await settle();
    expect(barLine(page)).toEqual([false, 'The team’s state was not read: the server did not answer']);
    delete script.refuse;
    page.fixture.emit([GAP]);
    await settle();
    expect(barLine(page)).toEqual([false, 'This page is signed out']);
  });

  it('says nothing of a stream the server ended because this page fell behind: the host opens it again by itself', async () => {
    const page = await open({ run: RUN_UP });
    page.fixture.emit([{ type: 'error', reason: 'slow_reader', detail: 'the reader fell behind' }, GAP]);
    await settle();
    expect(barLine(page)).toEqual([true, '']);
  });

  it('follows at a gap only what is at work then: a request answered before it moves nothing', async () => {
    const page = await open({ run: RUN_UP });
    page.fixture.emit(asHistory(GENERATION));
    await settle();
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(page)).toEqual(['', ['home'], true]);
  });

  it('leaves the person on New once they attached an image or typed, a request at work ending while away (R265)', async () => {
    const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const attached = await openedMidRun({ run: RUN_UP });
    const input = attached.root.byClass('attach-input')[0];
    if (input === undefined) throw new Error('no picker');
    input.files = [new File([new Uint8Array(PNG_HEAD)], 'mug.png')];
    input.dispatch(new FakeEvent('change'));
    await settle();
    attached.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect([where(attached), attached.root.byClass('attach-live')[0]?.textContent]).toEqual([
      ['', ['home'], true],
      'Image attached: mug.png',
    ]);
    // Results still holds the finished request when the person goes there.
    tabNamed(attached.root, 'Results').click();
    expect(view(attached.root, 'result').byTag('h1')[0]?.textContent).toBe('a blue mug');

    const typed = await openedMidRun({ run: RUN_UP });
    prompt(typed.root).value = 'a red cup';
    prompt(typed.root).dispatch(new FakeEvent('input'));
    typed.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect([where(typed), prompt(typed.root).value]).toEqual([['', ['home'], true], 'a red cup']);
  });

  it('takes no automatic re-upload for the person’s choice of New: after the page moved itself there, a request ending while away moves it (R265)', async () => {
    const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const script: { run: RunState; history: readonly RunEvent[]; launch?: Done<{ readonly run: RunState }> } = {
      run: RUN_DOWN,
      history: asHistory(GENERATION),
      launch: { ok: false, reason: 'failed', detail: 'no disk' },
    };
    const page = await open(script);
    // The person attaches (their choice of New) and sends it: the upload is spent, as an older server's is.
    const input = page.root.byClass('attach-input')[0];
    if (input === undefined) throw new Error('no picker');
    input.files = [new File([new Uint8Array(PNG_HEAD)], 'mug.png')];
    input.dispatch(new FakeEvent('change'));
    await settle();
    delete script.launch;
    await start(page.root, 'make it red');
    // Try another from Results, the team down by the page's read: the page moves itself to New, the launch refused.
    script.run = RUN_DOWN;
    page.fixture.emit([{ type: 'agent_left', agent: 'director-1', detail: 'stopped' }]);
    await settle();
    script.launch = { ok: false, reason: 'failed', detail: 'no disk' };
    tabNamed(page.root, 'Results').click();
    asks(page.root)[0]?.click();
    await settle();
    expect(page.root.getAttribute(MOVED_ATTRIBUTE)).toBe('1 result>home team-down away=0 up=0');
    // Generate again: the spent upload is sent again by itself, which is no choice of the person's.
    delete script.launch;
    script.run = RUN_UP;
    await start(page.root, 'make it blue');
    expect(page.fixture.log.filter((c) => c[0] === 'attach')).toEqual([
      ['attach', 'mug.png'],
      ['attach', 'mug.png'],
    ]);
    // A request at work, heard live, ends while the session was lost: the page moves, as R43 (j) says.
    page.fixture.emit([...TWO_RESULTS.filter((e) => e.type === 'message' && e.id === 'm-0101'), SECOND_STEP]);
    await settle();
    page.fixture.emit([GAP, ...TWO_RESULTS]);
    await settle();
    expect([where(page), page.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['#result', ['result'], true],
      '2 home>result ended-away away=0 up=1',
    ]);
  });

  it('follows nothing at a gap while the team is down: a request half told by the first history, its answer after the gap, moves no one (debt D405 L2)', async () => {
    // The stage suite's run 9, S20: the page opened with the team stopped, the session lost while the history still came.
    const page = await open({ run: RUN_DOWN });
    prompt(page.root).value = 'left as typed';
    const told = asHistory(GENERATION);
    page.fixture.emit(told.slice(0, 1));
    await settle();
    page.fixture.emit([GAP, ...told]);
    await settle();
    expect([where(page), prompt(page.root).value, page.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['', ['home'], true],
      'left as typed',
      null,
    ]);
    // Its answer told in a later replay, or its stop by the read: either way it ended while away, and moves nothing.
    const stoppedOnly = await open({ run: RUN_DOWN });
    stoppedOnly.fixture.emit(told.slice(0, 1));
    stoppedOnly.fixture.emit([GAP]);
    await settle();
    expect(where(stoppedOnly)).toEqual(['', ['home'], true]);
    // A live step is the team at work whatever the last read said: that request is followed, and its end moves the page.
    const heardLive = await open({ run: RUN_DOWN });
    heardLive.fixture.emit([...told.slice(0, 1), ...UNTIL_MID_GENERATE.slice(1).filter((e) => e.type === 'message')]);
    await settle();
    expect(where(heardLive)).toEqual(['', ['home'], false]);
    heardLive.fixture.emit([GAP, ...told]);
    await settle();
    // The move is said on the element, with why, in a trace line's form: no request named, none of its words.
    expect([where(heardLive), heardLive.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['#result', ['result'], true],
      '1 home>result ended-away away=0 up=0',
    ]);
    heardLive.unmount();
    expect(heardLive.root.getAttribute(MOVED_ATTRIBUTE)).toBeNull();
  });

  it('moves again once the page has moved by itself since the person’s choice: two at work, one answered while away', async () => {
    const page = await open({ run: RUN_UP, afterSay: UNTIL_MID_GENERATE });
    tabNamed(page.root, 'New').click();
    await start(page.root, 'a blue mug');
    page.fixture.emit([SECOND_ASKED]);
    expect(where(page)).toEqual(['#run', ['run'], false]);
    page.fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    // The first is answered, the second still at work: Results, the Running tab still there, one request still followed.
    expect([where(page), page.root.getAttribute(MOVED_ATTRIBUTE)]).toEqual([
      ['#result', ['result'], false],
      '3 run>result ended-away away=1 up=1',
    ]);
    expect(view(page.root, 'result').byTag('h1')[0]?.textContent).toBe('a blue mug');
  });

  it('takes the browser’s hash change for the page’s own move as the page’s, not the person’s', async () => {
    const win = new AppWindow();
    win.location.hash = '#run';
    const root = win.document.createElement('div');
    win.document.body.append(root);
    const fixture = new FixtureHost({ run: RUN_UP });
    const page: Page = { win, root, fixture, unmount: mount(asHtml(root), fixture.host) };
    await settle();
    // Nothing at work: the page moved to New by itself, and the browser says the hash changed, as it does after.
    expect(where(page)).toEqual(['#home', ['home'], true]);
    win.go('#home');
    fixture.emit(asHistory(UNTIL_MID_GENERATE));
    fixture.emit([GAP, ...asHistory(GENERATION)]);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], true]);
    // And for that move too: a later request at work, answered while away, moves it from where it then went by itself.
    win.go('#result');
    fixture.emit([SECOND_ASKED]);
    expect(where(page)).toEqual(['#run', ['run'], false]);
    win.go('#run');
    fixture.emit([{ ...SECOND_ASKED, id: 'm-0201', conversation: 'm-0201' }]);
    fixture.emit([GAP, ...TWO_RESULTS]);
    await settle();
    expect(where(page)).toEqual(['#result', ['result'], false]);
  });

  it('moves when the history comes after the run is read, as on the website: the team up, and the team found down', async () => {
    const up = await openedMidRun({ run: RUN_UP });
    up.fixture.emit([GAP]);
    await settle();
    expect([where(up), up.fixture.names().filter((name) => name === 'run').length]).toEqual([['', ['home'], false], 2]);
    up.fixture.emit(asHistory(GENERATION));
    await settle();
    expect(where(up)).toEqual(['#result', ['result'], true]);
    expect(up.fixture.log.filter((c) => c[0] === 'show')).toEqual([['show', B1_PNG]]);

    // Found down, so stopped; then its reply comes all the same, made before the team was stopped: it is done.
    const script: { run: RunState } = { run: RUN_UP };
    const down = await openedMidRun(script);
    script.run = RUN_DOWN;
    down.fixture.emit([GAP]);
    await settle();
    expect([where(down), stoppedRow(down.root)]).toEqual([
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
    ]);
    down.fixture.emit(asHistory(GENERATION));
    await settle();
    expect([
      where(down),
      stoppedRow(down.root),
      view(down.root, 'result').byTag('h1')[0]?.textContent,
      openers(down.root, 'result')[0]?.getAttribute('aria-label'),
    ]).toEqual([['#result', ['result'], true], [true, '', 'stopped'], 'a blue mug', 'Open b1.png']);
  });

  it('holds a request stopped only against a replayed history, and only from a gap’s read to a read that says up', async () => {
    const stoppedAway = async (): Promise<Page> => {
      const script: { run: RunState } = { run: RUN_UP };
      const page = await open(script);
      page.fixture.emit(asHistory(UNTIL_MID_GENERATE).slice(0, 2));
      script.run = RUN_DOWN;
      page.fixture.emit([GAP]);
      await settle();
      expect(where(page)).toEqual(['#result', ['result'], true]);
      return page;
    };
    // A live step is the team at work now, whatever the read said: the request is at work again.
    const live = await stoppedAway();
    live.fixture.emit(AFTER_MID_GENERATE.filter((e) => e.type === 'message' && e.id === 'm-0006'));
    await settle();
    expect(where(live)).toEqual(['#result', ['result'], false]);
    // A later read that is no gap's and still says down changes nothing: older steps replayed still start nothing.
    const again = await stoppedAway();
    again.fixture.emit([{ type: 'agent_left', agent: 'critic-1', detail: 'stopped' }]);
    await settle();
    again.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    await settle();
    expect([where(again), again.fixture.names().filter((name) => name === 'run').length]).toEqual([
      ['#result', ['result'], true],
      3,
    ]);
    // With no gap, a read that says the team is down stops nothing: only a member's leaving does, as before.
    const script: { run: RunState } = { run: RUN_UP };
    const noGap = await openedMidRun(script);
    script.run = RUN_DOWN;
    noGap.fixture.emit([{ type: 'agent_joined', agent: 'writer-1' }]);
    await settle();
    expect([
      where(noGap),
      noGap.root.byClass('pill')[0]?.textContent,
      noGap.fixture.names().filter((name) => name === 'run').length,
    ]).toEqual([['', ['home'], false], 'offline', 2]);
  });

  it('reads one at a time through two gaps, and the read begun after the last gap is the one that speaks for it', async () => {
    const { page, answer, asked } = openHeld();
    await answer(RUN_UP);
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    page.fixture.emit([GAP]);
    expect(asked()).toBe(2);
    page.fixture.emit([GAP]);
    expect(asked()).toBe(2);
    await answer(RUN_UP);
    expect([asked(), where(page)]).toEqual([3, ['', ['home'], false]]);
    await answer(RUN_DOWN);
    expect([asked(), where(page), stoppedRow(page.root)]).toEqual([
      3,
      ['#result', ['result'], true],
      [false, 'a blue mug', 'stopped'],
    ]);
  });

  it('unmounted while the gap’s read is out, draws nothing when it answers and asks nothing more', async () => {
    const { page, answer, asked } = openHeld();
    await answer(RUN_UP);
    page.fixture.emit(asHistory(UNTIL_MID_GENERATE));
    page.fixture.emit([GAP]);
    page.unmount();
    await answer(RUN_DOWN);
    expect([asked(), page.root.children.length, page.win.location.hash, page.fixture.names()]).toEqual([
      2,
      0,
      '',
      ['watch', 'unwatch'],
    ]);
  });

  it('a run that is still up after a gap fails nothing: the request stays at work, the page where it was', async () => {
    const page = await openedMidRun({ run: RUN_UP });
    page.fixture.emit([GAP, ...asHistory(UNTIL_MID_GENERATE)]);
    await settle();
    expect(where(page)).toEqual(['', ['home'], false]);
    expect(page.root.byClass('pill')[0]?.textContent).toBe('working');
  });
});

describe('each move the page makes by itself is said on its element, with why (data-asha-moved)', () => {
  const moved = (page: Page): string | null => page.root.getAttribute(MOVED_ATTRIBUTE);
  /** A page whose host refuses every message, the team up: its Results hold the fixture generation. */
  const refusingSays = async (): Promise<Page> => {
    const win = new AppWindow();
    const root = win.document.createElement('div');
    win.document.body.append(root);
    const fixture = new FixtureHost({ run: RUN_UP, history: asHistory(GENERATION) });
    const host: ApplicationHost = {
      ...fixture.host,
      say: () => Promise.resolve({ ok: false, reason: 'refused', detail: 'not now' }),
    };
    const unmount = mount(asHtml(root), host);
    await settle();
    win.go('#result');
    return { win, root, fixture, unmount };
  };

  it('says reply, opened-at-work, opened-idle, see-result, sent, not-sent and team-down, each where the page moves for it', async () => {
    const replied = await open({ run: RUN_UP, afterSay: GENERATION });
    await start(replied.root, 'a blue mug');

    const atWork = await open({ run: RUN_UP, history: asHistory(UNTIL_MID_GENERATE) });

    const idleWin = new AppWindow();
    idleWin.location.hash = '#run';
    const idleRoot = idleWin.document.createElement('div');
    idleWin.document.body.append(idleRoot);
    const idleFixture = new FixtureHost({ run: RUN_UP });
    const idle: Page = {
      win: idleWin,
      root: idleRoot,
      fixture: idleFixture,
      unmount: mount(asHtml(idleRoot), idleFixture.host),
    };
    await settle();

    const seeing = await open({
      run: RUN_UP,
      history: TWO_RESULTS.filter((e) => e.type !== 'message' || e.id !== 'm-0108'),
    });
    buttonNamed(seeing.root, 'See the result').click();

    const retried = await onResult();
    asks(retried.root)[0]?.click();
    await settle();

    const refused = await refusingSays();
    asks(refused.root)[0]?.click();
    await settle();

    const down = await onResult({ run: RUN_DOWN, launch: { ok: false, reason: 'failed', detail: 'no disk' } });
    asks(down.root)[0]?.click();
    await settle();

    expect([replied, atWork, idle, seeing, retried, refused, down].map(moved)).toEqual([
      '2 run>result reply away=0 up=1',
      '1 home>run opened-at-work away=0 up=1',
      '1 run>home opened-idle away=0 up=1',
      '2 run>result see-result away=0 up=1',
      '1 result>run sent away=0 up=1',
      '1 result>home not-sent away=0 up=1',
      '1 result>home team-down away=0 up=0',
    ]);
  });
});

describe("the start on opening (R285) is the owner's; a shared person is offered Start the team (R284, R282)", () => {
  const SHARED = 'c0123456789abcdef0123456789abcde';

  it("starts a team that is down when the owner's page opens, once, and sends nothing", async () => {
    const { fixture } = await open({ run: RUN_DOWN }, realMount);
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'run']);
    const up = await open({ run: RUN_UP }, realMount);
    expect(up.fixture.names()).toEqual(['run', 'watch']);
  });

  it('starts nothing for a shared person, and offers Start the team, which starts it', async () => {
    const { root, fixture } = await open({ run: RUN_DOWN, user: SHARED }, realMount);
    expect(fixture.names()).toEqual(['run', 'watch']);
    expect(root.byClass('cmp-notice')[0]?.textContent).toContain(WHY.down);
    buttonNamed(root, 'Start the team').click();
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'run']);
  });

  it('starts nothing on a host that may not start the team', async () => {
    const { fixture } = await open(
      { run: RUN_DOWN, capabilities: CAPABILITIES.filter((c) => c !== 'run.launch') },
      realMount,
    );
    expect(fixture.names()).toEqual(['run', 'watch']);
  });

  it('shows the licences first when the start on opening is refused for them; Agree starts the team, sending nothing', async () => {
    const offer: AgreementOffer = { licences: [{ title: 'Model licence', text: 'x' }], notices: [], token: 't-1' };
    const { root, fixture } = await open(
      { run: RUN_DOWN, launch: { ok: false, reason: 'licences', detail: 'agree first', offer } },
      realMount,
    );
    expect(root.byClass('cmp-notice')[0]?.textContent).toContain('Model licence');
    buttonNamed(root, 'Agree').click();
    await settle();
    expect(fixture.names()).toEqual(['run', 'watch', 'launch', 'agree', 'launch']);
    expect(fixture.log.some((call) => call[0] === 'say')).toBe(false);
  });
});
