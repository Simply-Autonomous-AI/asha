// The composer of the New view after the low-text round (docs/plans/archive/low-text-round.md, package P3; A8): the small
// print behind a shield button in the field's box (R11), the plan's count as five dots in the members' colours (R12),
// and New's "Past images" heading kept for a screen reader's outline alone (R9). The page is mounted on the apps' fake
// DOM (tests/fixtures/apps/app-dom.ts), which bubbles no event: a key is dispatched on the control that hears it.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { ApplicationHost, Done, RunState } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { mountImageGeneration } from '../../modules/app_image_generation/src/app.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppWindow, asHtml, type AppElement } from '../fixtures/apps/app-dom.js';
import { ARTIST_RUN_UP } from '../fixtures/apps/generation-artist.js';
import { RUN_DOWN, RUN_UP, USER } from '../fixtures/apps/generation.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

/** The sentence the shield keeps, whole. */
const SMALL_PRINT = 'The team screens nothing it makes. You are responsible for what you ask for.';
/** The plan's stages: Read, Write, Draw, Review and Reply. */
const STAGE_COUNT = 5;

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
}

/** The page on a host that answers `run` and nothing else; without `launch`, the page may not start the team. */
async function open(run: RunState, capabilities: ApplicationHost['capabilities'] = CAPABILITIES): Promise<Page> {
  const never = (): Promise<Done<never>> =>
    Promise.resolve({ ok: false, reason: 'refused', detail: 'not in this test' });
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const host: ApplicationHost = {
    contract: { major: 1, minor: 0 },
    capabilities,
    place: 'local',
    attachMaxBytes: 1,
    user: USER,
    run: () => Promise.resolve({ ok: true, run }),
    launch: never,
    agree: never,
    watch: () => () => undefined,
    say: never,
    stop: never,
    attach: never,
    show: () => Promise.resolve('shown'),
  };
  mount(asHtml(root), host);
  await settle();
  return { win, root };
}

const one = (root: AppElement, name: string): AppElement => {
  const found = root.byClass(name)[0];
  if (found === undefined) throw new Error(`no .${name}`);
  return found;
};
const buttonNamed = (root: AppElement, text: string): AppElement => {
  const found = root.byTag('button').find((b) => b.textContent === text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};
const key = (name: string): FakeEvent => new FakeEvent('keydown', { key: name });

/** The text a sighted person reads in `node`: nothing hidden, and nothing kept for a screen reader alone. */
function shownText(node: AppElement): string {
  if (node.hidden || node.classList.contains('asha-sr')) return '';
  if (node.children.length === 0) return node.textContent;
  return node.children.map((child) => shownText(child as AppElement)).join('');
}

/** The shield's panel as a test reads it: whether it is hidden, its words, and what the shield says of it. */
const panel = (root: AppElement): readonly unknown[] => {
  const note = one(root, 'cmp-resp');
  return [note.hidden, note.textContent, one(root, 'shield').getAttribute('aria-expanded')];
};

describe('the small print behind a shield (low-text-round R11)', () => {
  it('puts the field, attach, its picker, the shield and Generate in the box, and has no row under it', async () => {
    const { root } = await open(RUN_UP);
    const box = one(root, 'cmp-box');
    // The drop hint is the box's last child, hidden but while an image is dragged over the box: it covers the box.
    expect(box.children.map((c) => [c.tagName, c.className, c.hidden])).toEqual([
      ['TEXTAREA', '', false],
      ['BUTTON', 'attach-btn', false],
      ['INPUT', 'attach-input', false],
      ['BUTTON', 'icon-btn shield', false],
      ['BUTTON', 'btn go', false],
      ['P', 'cmp-drop-hint', true],
    ]);
    expect(root.byClass('cmp-go')).toEqual([]);
    // The panel comes right after the box among the composer's parts.
    const parts = one(root, 'cmp').children.map((c) => c.className);
    expect(parts.indexOf('pop cmp-resp') - parts.indexOf('cmp-box')).toBe(1);
  });

  it('names the shield Your responsibility, an icon alone, tied to its panel, a note', async () => {
    const { root } = await open(RUN_UP);
    const shield = one(root, 'shield');
    expect(
      ['type', 'aria-label', 'title', 'aria-expanded', 'aria-controls'].map((name) => shield.getAttribute(name)),
    ).toEqual(['button', 'Your responsibility', 'Your responsibility', 'false', 'asha-resp']);
    expect(shield.children.map((c) => [c.tagName, c.className, c.getAttribute('aria-hidden')])).toEqual([
      ['I', 'ico ico-shield', 'true'],
    ]);
    expect(shield.textContent).toBe('');
    const note = one(root, 'cmp-resp');
    expect([note.tagName, note.className, note.getAttribute('id'), note.getAttribute('role')]).toEqual([
      'DIV',
      'pop cmp-resp',
      'asha-resp',
      'note',
    ]);
  });

  it('shows the sentence nowhere until the shield is pressed; pressed again, it is gone', async () => {
    const { root } = await open(RUN_UP);
    expect(panel(root)).toEqual([true, '', 'false']);
    expect(shownText(root)).not.toContain('The team screens nothing it makes');
    expect(root.textContent).not.toContain('The team screens nothing it makes');
    one(root, 'shield').click();
    expect(panel(root)).toEqual([false, SMALL_PRINT, 'true']);
    expect(shownText(root)).toContain(SMALL_PRINT);
    one(root, 'shield').click();
    expect(panel(root)).toEqual([true, '', 'false']);
    expect(shownText(root)).not.toContain('The team screens nothing it makes');
  });

  it('Escape hides the panel with focus on the shield; another key, and Escape with it closed, do nothing', async () => {
    const { root, win } = await open(RUN_UP);
    const shield = one(root, 'shield');
    shield.focus();
    shield.click();
    shield.dispatch(key('Enter'));
    expect(panel(root)).toEqual([false, SMALL_PRINT, 'true']);
    shield.dispatch(key('Escape'));
    expect(panel(root)).toEqual([true, '', 'false']);
    expect(win.document.activeElement).toBe(shield);
    shield.dispatch(key('Escape'));
    expect(panel(root)).toEqual([true, '', 'false']);
  });

  it('is there for an edit as for a new image, and the panel stays open across the change of kind', async () => {
    const { root } = await open(RUN_UP);
    buttonNamed(root, 'Edit an image').click();
    expect([one(root, 'shield').hidden, one(root, 'shield').disabled]).toEqual([false, false]);
    expect(panel(root)).toEqual([true, '', 'false']);
    one(root, 'shield').click();
    expect(panel(root)).toEqual([false, SMALL_PRINT, 'true']);
    buttonNamed(root, 'New image').click();
    expect(panel(root)).toEqual([false, SMALL_PRINT, 'true']);
    one(root, 'shield').dispatch(key('Escape'));
    expect(panel(root)).toEqual([true, '', 'false']);
  });

  it('is there with the team down and no launch from this page, beside what the page says of that, unchanged', async () => {
    const { root } = await open(
      RUN_DOWN,
      CAPABILITIES.filter((c) => c !== 'run.launch'),
    );
    const team = one(root, 'cmp-team');
    expect([team.hidden, team.textContent]).toEqual([
      false,
      'This page may not start the team. Open it on the server, whose page may: asha --app image-generation.',
    ]);
    expect(buttonNamed(root, 'Generate').disabled).toBe(true);
    // Generate is off; the shield is not.
    expect([one(root, 'shield').hidden, one(root, 'shield').disabled]).toEqual([false, false]);
    expect(shownText(root)).not.toContain('The team screens nothing it makes');
    one(root, 'shield').click();
    expect(panel(root)).toEqual([false, SMALL_PRINT, 'true']);
    one(root, 'shield').dispatch(key('Escape'));
    expect(panel(root)).toEqual([true, '', 'false']);
  });
});

describe('the plan’s count is five dots (low-text-round R12)', () => {
  const summary = (root: AppElement): AppElement => {
    const found = one(root, 'plan').byTag('summary')[0];
    if (found === undefined) throw new Error('no summary');
    return found;
  };
  const colours = (root: AppElement): readonly string[] =>
    one(root, 'plan-dots').children.map((dot) => dot.style.getPropertyValue('--c'));

  it('reads The plan to a sighted person and The plan, 5 steps to a screen reader, the dots never read out', async () => {
    const { root } = await open(ARTIST_RUN_UP);
    expect(summary(root).children.map((c) => [c.tagName, c.className, c.textContent])).toEqual([
      ['SPAN', 'plan-title', 'The plan'],
      ['SPAN', 'plan-dots', ''],
      ['SPAN', 'asha-sr', ', 5 steps'],
    ]);
    expect(shownText(summary(root))).toBe('The plan');
    expect(summary(root).textContent).toBe('The plan, 5 steps');
    expect(one(root, 'plan-dots').getAttribute('aria-hidden')).toBe('true');
    expect(root.textContent).not.toContain('The plan: 5 steps');
    // The steps' list is still named by the title.
    const board = one(root, 'plan').byClass('plan-steps')[0];
    expect([one(root, 'plan-title').getAttribute('id'), board?.getAttribute('aria-labelledby')]).toEqual([
      'asha-plan-title',
      'asha-plan-title',
    ]);
  });

  it('draws a dot a stage in its member’s colour: the analyst’s, writer’s, artist’s, critic’s and director’s', async () => {
    const { root } = await open(ARTIST_RUN_UP);
    expect(one(root, 'plan-dots').children.map((dot) => [dot.tagName, dot.className, dot.textContent])).toEqual(
      Array.from({ length: STAGE_COUNT }, () => ['I', '', '']),
    );
    // The roster's order gives the director, the artist, the analyst, the writer and the critic the kit's five colours.
    expect(colours(root)).toEqual(['#a678ff', '#ff5fa2', '#22d3ee', '#3ddc97', '#4c8dff']);
  });

  it('gives a stage whose member is not on the roster no colour: the stylesheet draws it in the outline’s', async () => {
    // This roster has no artist: the director, the analyst, the writer and the critic.
    const { root } = await open(RUN_UP);
    expect(colours(root)).toEqual(['#22d3ee', '#a678ff', '', '#ff5fa2', '#4c8dff']);
  });
});

describe('New’s own heading (low-text-round R9)', () => {
  it('keeps Past images for the outline, not shown', async () => {
    const { root } = await open(RUN_UP);
    const home = root.byTag('section').find((s) => s.getAttribute('data-view') === 'home');
    if (home === undefined) throw new Error('no New view');
    expect(home.byTag('h2').map((h) => [h.className, h.textContent])).toEqual([['asha-sr', 'Past images']]);
    expect(shownText(home)).not.toContain('Past images');
  });
});

describe('the stylesheet’s composer region (low-text-round R11, R12, R14)', () => {
  const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
  /** The region's rules: from its comment's end to the reduced-motion block, a rule a line. */
  const opened = css.indexOf('/* region: composer');
  const region = css
    .slice(css.indexOf('*/', opened) + '*/'.length, css.indexOf('@media (prefers-reduced-motion: reduce)'))
    .split('\n')
    .filter((line) => line.startsWith('.asha-app '));

  it('lays the box out as the field across the top and attach, the shield and Generate under it, Generate at the end', () => {
    expect(region).toEqual([
      '.asha-app .cmp-box { flex-wrap: wrap; align-items: center; }',
      '.asha-app .cmp-box textarea { flex: 1 1 100%; }',
      '.asha-app .cmp-box > .go { margin-left: auto; }',
      '.asha-app .cmp-box > .attach-btn { border-radius: 50%; }',
      '.asha-app .cmp-resp { justify-self: start; max-width: 34ch; border-color: var(--amber-ink); font-size: 13px; }',
      '.asha-app .plan-dots { display: inline-flex; gap: 5px; }',
      '.asha-app .plan-dots > i { width: 9px; height: 9px; border-radius: 50%; background: var(--c, var(--field)); }',
    ]);
  });

  it('moves nothing: the region holds no animation and no transition, and the row under the box has no rule left', () => {
    expect(region.filter((line) => line.includes('animation') || line.includes('transition'))).toEqual([]);
    expect(css).not.toContain('.cmp-go');
  });
});
