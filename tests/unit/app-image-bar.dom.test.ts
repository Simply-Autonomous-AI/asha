// The app bar of the Image Generation page after the owner's inputs of 2026-12-07, on a phone: "Those elements should
// never exceed 1 vertical row of elements"; the status pill off the row of New, Running, Results and Stop, to the row
// of New image and Edit an image; no pink dot on that row; and the tabs clearly legible, the one shown outlined. What
// a browser lays out is measured in the website's VM suite (console-app-image.spec.ts); here the page's elements, on
// the apps' fake DOM, and the stylesheet's rules, which make a second row impossible: the bar is a flex row that never
// wraps and holds nothing that takes a line of its own.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { ApplicationHost, Done, RunState } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { contrast } from '../../src/app-kit/colours.js';
import { mountImageGeneration } from '../../modules/app_image_generation/src/app.js';
import { AppWindow, asHtml, type AppElement } from '../fixtures/apps/app-dom.js';
import { RUN_DOWN, RUN_UP, USER } from '../fixtures/apps/generation.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

/** The bar's parts: the name, the views and Stop. */
const BAR_PARTS = 3;
/** Places a contrast ratio is held to. */
const PLACES = 2;

/** Lets every settled promise run its continuation. */
const TURNS = 10;
const settle = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

/** The page on a host that answers `run`, or refuses it with `refusal`, and nothing else. */
async function open(run: RunState, place: ApplicationHost['place'], refusal?: string): Promise<AppElement> {
  const never = (): Promise<Done<never>> =>
    Promise.resolve({ ok: false, reason: 'refused', detail: 'not in this test' });
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const host: ApplicationHost = {
    contract: { major: 1, minor: 0 },
    capabilities: CAPABILITIES,
    place,
    attachMaxBytes: 1,
    user: USER,
    run: () =>
      Promise.resolve(refusal === undefined ? { ok: true, run } : { ok: false, reason: 'refused', detail: refusal }),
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
  return root;
}

const one = (root: AppElement, name: string): AppElement => {
  const found = root.byClass(name)[0];
  if (found === undefined) throw new Error(`no .${name}`);
  return found;
};
/** An element's children as tag and class. */
const parts = (node: AppElement): readonly (readonly string[])[] => node.children.map((c) => [c.tagName, c.className]);

describe('the app bar is one row that holds the name, the views and Stop (the owner, 2026-12-07)', () => {
  it('holds exactly the name, the views and Stop, and the refusal’s line is its next sibling, not its child', async () => {
    const root = await open(RUN_UP, 'website');
    expect(parts(root)).toEqual([
      ['HEADER', 'bar'],
      ['P', 'notice bar-said'],
      ['SPAN', 'asha-sr'],
      ['DIV', 'cols'],
    ]);
    expect(parts(one(root, 'bar'))).toEqual([
      ['SPAN', 'brand'],
      ['NAV', 'tabs'],
      ['BUTTON', 'btn quiet bar-stop'],
    ]);
    expect(parts(one(root, 'tabs'))).toEqual([
      ['BUTTON', 'tab'],
      ['BUTTON', 'tab'],
      ['BUTTON', 'tab'],
    ]);
    expect(one(root, 'tabs').children.map((tab) => [tab.textContent, tab.hidden])).toEqual([
      ['New', false],
      ['Running', true],
      ['Results', false],
    ]);
  });

  it('says a refusal on its own line under the bar, an alert, and the bar still holds three parts', async () => {
    const root = await open(RUN_UP, 'website', 'no application of that name runs here');
    const said = one(root, 'bar-said');
    expect([said.hidden, said.getAttribute('role'), said.textContent, root.children.indexOf(said)]).toEqual([
      false,
      'alert',
      'The server refused: no application of that name runs here',
      1,
    ]);
    expect(one(root, 'bar').children).toHaveLength(BAR_PARTS);
    expect(one(root, 'bar').byClass('bar-said')).toEqual([]);
  });

  it('draws no dot on the row: the brand is its name alone, and the only marks are the Running tab’s and Stop’s', async () => {
    const local = await open(RUN_UP, 'local');
    const website = await open(RUN_UP, 'website');
    expect([local, website].map((root) => root.byClass('brand-dot').length)).toEqual([0, 0]);
    expect(
      [local, website].map((root) =>
        one(root, 'bar')
          .byTag('i')
          .map((mark) => mark.className),
      ),
    ).toEqual([
      ['tab-spin', 'stop-mark'],
      ['tab-spin', 'stop-mark'],
    ]);
    expect(parts(one(local, 'brand'))).toEqual([['B', 'brand-name']]);
    expect(parts(one(website, 'brand'))).toEqual([['B', 'brand-name asha-sr']]);
  });

  it('keeps the status pill off the row: it is the one pill of the composer’s first row, after the kinds', async () => {
    const root = await open(RUN_UP, 'website');
    expect(one(root, 'bar').byClass('pill')).toEqual([]);
    const composer = one(root, 'cmp');
    expect(parts(composer)[0]).toEqual(['DIV', 'cmp-top']);
    expect(parts(one(root, 'cmp-top'))).toEqual([
      ['DIV', 'seg cmp-kinds'],
      ['SPAN', 'pill'],
    ]);
    expect(one(root, 'cmp-kinds').children.map((kind) => kind.textContent)).toEqual(['New image', 'Edit an image']);
    const pills = root.byClass('pill').filter((pill) => pill.getAttribute('role') === 'status');
    expect(pills.map((pill) => [pill.textContent, pill.getAttribute('data-state')])).toEqual([['online', 'online']]);
    // Its word is a part of its own, which the sheet folds away where the row has no room for it.
    expect(pills.flatMap((pill) => pill.children.map((c) => [c.tagName, c.className, c.textContent]))).toEqual([
      ['SPAN', 'pill-word', 'online'],
    ]);
    // The team down: the same pill, in the same place, reads offline.
    const down = await open(RUN_DOWN, 'website');
    expect(parts(one(down, 'cmp-top'))[1]).toEqual(['SPAN', 'pill']);
    expect(one(down, 'cmp-top').children[1]?.textContent).toBe('offline');
  });

  it('says the team’s state to a screen reader on Running and Results, where the composer and its pill are not shown', async () => {
    const win = new AppWindow();
    const root = win.document.createElement('div');
    win.document.body.append(root);
    const never = (): Promise<Done<never>> =>
      Promise.resolve({ ok: false, reason: 'refused', detail: 'not in this test' });
    mount(asHtml(root), {
      contract: { major: 1, minor: 0 },
      capabilities: CAPABILITIES,
      place: 'website',
      attachMaxBytes: 1,
      user: USER,
      run: () => Promise.resolve({ ok: true, run: RUN_UP }),
      launch: never,
      agree: never,
      watch: () => () => undefined,
      say: never,
      stop: never,
      attach: never,
      show: () => Promise.resolve('shown'),
    });
    /** The status outside the composer, and the pill's own word element. */
    const heard = (): readonly unknown[] => {
      const status = root.children[2];
      return [status?.tagName, status?.className, status?.getAttribute('role'), status?.textContent];
    };
    const pillWord = (): readonly unknown[] =>
      one(root, 'cmp-top')
        .byClass('pill-word')
        .map((w) => w.textContent);
    // Before the run is read, on New: the pill says it, the status outside nothing.
    expect([heard(), pillWord()]).toEqual([['SPAN', 'asha-sr', 'status', ''], ['connecting']]);
    await settle();
    expect([heard(), pillWord()]).toEqual([['SPAN', 'asha-sr', 'status', ''], ['online']]);
    // On Results and on Running the composer is hidden, and the status outside says the word.
    win.go('#result');
    expect([heard(), pillWord(), one(root, 'side').hidden]).toEqual([
      ['SPAN', 'asha-sr', 'status', 'online'],
      ['online'],
      true,
    ]);
    win.go('#run');
    expect(heard()).toEqual(['SPAN', 'asha-sr', 'status', 'online']);
    // Back on New it is empty again: the word is never said twice.
    win.go('#home');
    expect([heard(), pillWord(), one(root, 'side').hidden]).toEqual([
      ['SPAN', 'asha-sr', 'status', ''],
      ['online'],
      false,
    ]);
  });

  it('Stop is a square and its word: the word is the button’s text, so its name, shown or folded', async () => {
    const root = await open(RUN_UP, 'website');
    const stop = one(root, 'bar-stop');
    expect(stop.children.map((c) => [c.tagName, c.className, c.getAttribute('aria-hidden'), c.textContent])).toEqual([
      ['I', 'stop-mark', 'true', ''],
      ['SPAN', 'stop-word', null, 'Stop'],
    ]);
    expect([stop.textContent, stop.getAttribute('aria-label'), stop.getAttribute('type'), stop.hidden]).toEqual([
      'Stop',
      null,
      'button',
      false,
    ]);
  });
});

describe('the bar’s rules in the stylesheet: a second row is impossible, and the tabs are legible', () => {
  const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
  /** The declarations of the rule whose selector is exactly `selector`. */
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    if (at === -1) throw new Error(`no rule ${selector}`);
    return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at)).trim();
  };
  /** How many rules the sheet holds for exactly `selector`, at any depth. */
  const count = (selector: string): number => css.split(`${selector} {`).length - 1;
  /** A theme's tokens, each with its value: the declarations of its block that begin `--`. */
  const tokens = (block: string): Readonly<Record<string, string>> =>
    Object.fromEntries(
      block
        .split(';')
        .map((declaration) => declaration.slice(declaration.lastIndexOf('--')).split(': '))
        .filter((pair) => pair[0]?.startsWith('--') === true)
        .map((pair) => [(pair[0] ?? '').slice('--'.length), (pair[1] ?? '').trim()]),
    );
  const darkAt = css.indexOf('.asha-app[data-asha-theme="dark"] {');
  const light = tokens(css.slice(css.indexOf('.asha-app {'), darkAt));
  const dark = tokens(css.slice(darkAt, css.indexOf('}', darkAt)));
  const token = (theme: Readonly<Record<string, string>>, name: string): string => {
    const value = theme[name];
    if (value === undefined) throw new Error(`no --${name}`);
    return value;
  };
  /** The text of every `@media` and `@container` block of a sheet, each from its `{` to the `}` that closes it. */
  const conditionalBlocks = (sheet: string): readonly string[] => {
    const starts = ['@media', '@container'].flatMap((at) =>
      sheet
        .split(at)
        .slice(1)
        .map((rest) => rest.slice(rest.indexOf('{'))),
    );
    return starts.map((rest) => {
      // The depth after each character: the block ends where it first comes back to none.
      const depths = Array.from({ length: rest.length }, (_, at) => rest.charAt(at)).reduce<number[]>((seen, c) => {
        const before = seen.at(-1) ?? 0;
        if (c === '{') return [...seen, before + 1];
        return [...seen, c === '}' ? before - 1 : before];
      }, []);
      return rest.slice(0, depths.indexOf(0) + 1);
    });
  };
  /** The bar's parts a sheet names in a block under a condition. */
  const BAR_PARTS_NAMED = [
    '.bar ',
    '.bar>',
    '.bar{',
    '.tabs',
    '.tab ',
    '.tab[',
    '.tab{',
    '.bar-stop',
    '.brand',
    '.stop-',
  ];
  const underCondition = (sheet: string): readonly string[] => {
    const blocks = conditionalBlocks(sheet).join('\n');
    return BAR_PARTS_NAMED.filter((name) => blocks.includes(name));
  };
  const ratio = (theme: Readonly<Record<string, string>>, text: string, ground: string): string =>
    contrast(token(theme, text), token(theme, ground)).toFixed(PLACES);

  it('makes the bar a flex row that never wraps, by one rule and no other', () => {
    expect(rule('.asha-app .bar')).toBe(
      'display: flex; flex-wrap: nowrap; align-items: center; padding: clamp(6px, 1cqi + 2px, 8px) clamp(12px, 2cqi + 4px, 16px); background: var(--paper); border-bottom: 1px solid var(--hair);',
    );
    // One rule for the bar in the whole sheet: none under a width, so none can bring wrapping back at one.
    expect(count('.asha-app .bar')).toBe(1);
    // No rule that names the bar, the views or a tab is under a width of the window or of the page.
    // No rule that names the bar, the views, a tab, Stop or the name is under a width of the window or of the page,
    // however the block is written.
    expect(underCondition(css)).toEqual([]);
    // The check itself: a rule under a width, on one line or nested and indented otherwise, is found.
    expect(underCondition(`${css}\n@container asha (max-width: 420px) { .asha-app .tabs { gap: 0; } }\n`)).toEqual([
      '.tabs',
    ]);
    expect(
      underCondition(
        `${css}\n@media (max-width: 640px) {\n@supports (gap: 1px) {\n.asha-app .bar-stop{padding:0}\n}\n}\n`,
      ),
    ).toEqual(['.bar-stop']);
    expect(underCondition(`${css}\n@media (max-width: 640px) {\n\t.asha-app .bar { flex-wrap: wrap; }\n}\n`)).toEqual([
      '.bar ',
    ]);
    // Nothing in the bar takes a whole line: the refusal's line has no flex basis, being no child of the bar.
    expect(rule('.asha-app .bar-said')).toBe(
      'padding: 0 clamp(12px, 2cqi + 4px, 16px) 8px; background: var(--paper); border-bottom: 1px solid var(--hair); color: var(--bad);',
    );
    expect(rule('.asha-app .bar:has(+ .bar-said:not([hidden]))')).toBe('border-bottom-color: transparent;');
  });

  it('lets what is too wide give way in order: the name, then Stop’s word, then the views; no target under 44 px', () => {
    expect(rule('.asha-app .brand')).toBe(
      'flex: 0 1000000000 auto; min-width: 0; overflow: hidden; font-weight: 700; font-size: 18px; white-space: nowrap; text-overflow: ellipsis;',
    );
    expect(rule('.asha-app .tabs')).toBe(
      'display: flex; flex: 0 1 auto; min-width: 0; gap: clamp(0px, 1cqi - 3px, 2px);',
    );
    expect(rule('.asha-app .tab')).toBe(
      'display: inline-flex; align-items: center; flex: 0 1 auto; min-width: 44px; min-height: 44px; overflow: hidden; padding: 0 clamp(6px, 2cqi - 1px, 12px); border: 0; border-radius: 999px; background: transparent; font-size: clamp(13px, 5cqi, 1em); font-weight: 600; white-space: nowrap; color: var(--soft);',
    );
    expect(count('.asha-app .tab')).toBe(1);
    expect(rule('.asha-app .tab::before, .asha-app .tab::after')).toBe('content: ""; flex: 1 1 0;');
    // Stop: a box of one line that wraps inside itself, so its word folds away and its square stays; never the bar.
    expect(rule('.asha-app .bar-stop')).toBe('margin-left: auto;');
    expect(rule('.asha-app .btn.quiet.bar-stop')).toBe(
      'display: flex; flex-wrap: wrap; align-content: flex-start; justify-content: center; flex: 0 10000 auto; min-width: 44px; height: 44px; padding: 0 8px; overflow: hidden;',
    );
    expect(rule('.asha-app .stop-mark')).toBe(
      'flex: none; width: 12px; height: 42px; background: linear-gradient(currentColor, currentColor) 50% 50% / 12px 12px no-repeat;',
    );
    expect(rule('.asha-app .stop-word')).toBe('flex: none; margin-left: 7px; line-height: 42px; white-space: nowrap;');
    expect(rule('.asha-app .bar-stop::after')).toBe('content: ""; flex: 0 1 2px; height: 0;');
    expect(rule('.asha-app .btn')).toContain('min-height: 44px;');
  });

  it('draws no dot beside the name: the sheet has no rule for one', () => {
    expect(css.includes('brand-dot')).toBe(false);
    expect(rule('.asha-app .brand-name:not(.asha-sr)')).toBe('margin-right: 12px;');
  });

  it('a tab’s word meets 4.5 to 1 in every state under both themes, by the tokens its rules name', () => {
    // Not shown: the soft ink on the bar's ground. Shown: the full ink on the sky fill.
    expect(rule('.asha-app .bar')).toContain('background: var(--paper);');
    expect(rule('.asha-app .tab')).toContain('color: var(--soft);');
    expect(rule('.asha-app .tab[aria-current="page"]')).toBe(
      'background: var(--sky); color: var(--ink); box-shadow: inset 0 0 0 2px var(--blue-ink);',
    );
    expect({
      light: { rest: ratio(light, 'soft', 'paper'), shown: ratio(light, 'ink', 'sky') },
      dark: { rest: ratio(dark, 'soft', 'paper'), shown: ratio(dark, 'ink', 'sky') },
    }).toEqual({
      light: { rest: '11.12', shown: '14.91' },
      dark: { rest: '13.09', shown: '13.95' },
    });
    // The muted ink the tabs wore before: 6.85 and 7.80, under the soft ink's 11.12 and 13.09.
    expect([ratio(light, 'muted', 'paper'), ratio(dark, 'muted', 'paper')]).toEqual(['6.85', '7.80']);
    // The kinds, New image and Edit an image: the soft ink on the sky group, the full ink on the pressed one.
    expect(rule('.asha-app .seg')).toContain('background: var(--sky);');
    expect(rule('.asha-app .seg button')).toContain('color: var(--soft);');
    expect({
      light: { rest: ratio(light, 'soft', 'sky'), pressed: ratio(light, 'ink', 'paper') },
      dark: { rest: ratio(dark, 'soft', 'sky'), pressed: ratio(dark, 'ink', 'paper') },
    }).toEqual({
      light: { rest: '9.81', pressed: '16.90' },
      dark: { rest: '11.09', pressed: '16.46' },
    });
  });

  it('outlines the tab shown and the kind pressed with a ring, 3 to 1 and more, and keeps the keyboard’s ring apart', () => {
    expect(rule('.asha-app .seg button[aria-pressed="true"]')).toBe(
      'background: var(--paper); color: var(--ink); box-shadow: inset 0 0 0 2px var(--blue-ink), 0 1px 3px var(--shade);',
    );
    // The ring against the bar around the tab, and against the tab's own fill inside it.
    expect({
      light: [ratio(light, 'blue-ink', 'paper'), ratio(light, 'blue-ink', 'sky')],
      dark: [ratio(dark, 'blue-ink', 'paper'), ratio(dark, 'blue-ink', 'sky')],
    }).toEqual({ light: ['6.63', '5.85'], dark: ['9.42', '7.98'] });
    // The keyboard's ring: an outline 2 px clear of the control, where the ring of the one shown is inside its edge.
    expect(rule('.asha-app :focus-visible')).toBe(
      'outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 6px;',
    );
    // A tab and a kind keep their round ends under focus: each one's own rule, with its radius, is as specific as the
    // page's focus rule and stands after it.
    const focusAt = css.indexOf('.asha-app :focus-visible {');
    expect([
      focusAt < css.indexOf('.asha-app .tab {'),
      focusAt < css.indexOf('.asha-app .seg button {'),
      rule('.asha-app .tab').includes('border-radius: 999px;'),
      rule('.asha-app .seg button').includes('border-radius: 999px;'),
    ]).toEqual([true, true, true, true]);
    expect([ratio(light, 'focus', 'paper'), ratio(dark, 'focus', 'paper')]).toEqual(['6.63', '11.59']);
  });

  it('moves nothing of a tab but the Running mark, which is still under reduced motion', () => {
    // Motion in a rule: matches "transition: none" and "animation: asha-turn 1s", and not "border-radius: 999px".
    const MOTION = /transition|animation/;
    expect(rule('.asha-app .tab')).not.toMatch(MOTION);
    expect(rule('.asha-app .tab[aria-current="page"]')).not.toMatch(MOTION);
    expect(rule('.asha-app .tab-spin')).toBe(
      'flex: none; width: 12px; height: 12px; margin-right: clamp(4px, 1cqi + 1px, 7px); border: 2px solid var(--media); border-right-color: transparent; border-radius: 50%; animation: asha-turn 0.9s linear infinite;',
    );
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce) {'));
    expect(reduced).toContain('animation: none !important;');
  });

  it('lays the composer’s first row out as the kinds at its start and the pill at its end', () => {
    expect(rule('.asha-app .cmp-top')).toBe(
      'display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;',
    );
    // The pill gives way before the kinds do: its word folds out of sight, its dot stays.
    expect(rule('.asha-app .cmp-top > .seg')).toBe('flex: 0 1 auto; flex-wrap: nowrap; min-width: 0;');
    expect(rule('.asha-app .cmp-top > .pill')).toBe(
      'display: flex; flex-wrap: wrap; align-content: flex-start; justify-content: flex-end; gap: 0; flex: 0 10000 auto; min-width: 9px; height: calc(1.5em + 2px); padding: 0; border-color: transparent; background: transparent; overflow: hidden;',
    );
    // It stands after the rules that give a state its wash, and is as specific, so here the pill has no ground.
    expect(css.indexOf('.asha-app .pill[data-state="working"] {')).toBeLessThan(
      css.indexOf('.asha-app .cmp-top > .pill {'),
    );
    // The kinds never wrap in this row, as they do elsewhere: each one's padding and text follow the composer's own
    // width, and a kind gives way, never under 44 px, before the row would take a second line.
    expect(rule('.asha-app .seg')).toContain('flex-wrap: wrap;');
    expect(rule('.asha-app .cmp-top .seg button')).toBe(
      'flex: 0 1 auto; min-width: 44px; overflow: hidden; padding: 0 clamp(6px, 4cqi - 4px, 14px); font-size: clamp(13px, 6cqi, 1em); white-space: nowrap;',
    );
    expect(rule('.asha-app .cmp')).toContain('container-type: inline-size;');
    expect(rule('.asha-app .cmp-top > .pill::before')).toBe('margin: calc(0.75em - 3.5px) 0;');
    expect(rule('.asha-app .cmp-top > .pill::after')).toBe('content: ""; flex: 0 1 2px; height: 0;');
    expect(rule('.asha-app .pill-word')).toBe('flex: none; margin-left: 6px;');
    // The pill's one mark is its own dot, drawn by the sheet: no second marker stands beside it.
    expect(rule('.asha-app .pill::before')).toBe(
      'content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; border: 1.5px solid currentColor;',
    );
  });
});
