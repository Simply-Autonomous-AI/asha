// The Image Generation stylesheet's marks for the low-text round (docs/plans/archive/low-text-round.md R14, R15, A9): a
// drawing for each new icon and each step's icon, the shared marks the three views use, every animation named
// `asha-…`, the universal reduced-motion rule still the file's last block with the three packages' regions before it,
// and the sizes a finger needs. It reads `static/app.css` as text: no test sees a shape, which is looked at in the VM
// (A10).

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');

// A stylesheet comment: accepts "/* a */" and one over several lines; rejects "/ * a * /".
// Tester: https://regex101.com/?regex=%5C%2F%5C*%5B%5Cs%5CS%5D*%3F%5C*%5C%2F&flags=g&testString=a%20%2F*%20b%20*%2F%20c
const COMMENT = /\/\*[\s\S]*?\*\//g;
interface Rule {
  readonly selectors: readonly string[];
  readonly declarations: Readonly<Record<string, string>>;
}

/** A rule's declarations, each property with its value. */
const declarationsOf = (body: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    body
      .split(';')
      .map((declaration) => declaration.trim())
      .filter((declaration) => declaration !== '')
      .map((declaration) => {
        const at = declaration.indexOf(':');
        return [declaration.slice(0, at).trim(), declaration.slice(at + 1).trim()] as const;
      }),
  );

// Each innermost rule, a keyframes step and a rule inside an @media among them: the text before a "}" is a rule's
// declarations back to its "{", and its selectors back from there to the "{" of whatever holds it.
const rulesOf = (sheet: string): readonly Rule[] =>
  sheet
    .replace(COMMENT, '')
    .split('}')
    .filter((chunk) => chunk.includes('{'))
    .map((chunk) => {
      const open = chunk.lastIndexOf('{');
      const head = chunk.slice(0, open);
      return {
        selectors: head
          .slice(head.lastIndexOf('{') + 1)
          .split(',')
          .map((selector) => selector.trim()),
        declarations: declarationsOf(chunk.slice(open + 1)),
      };
    });
const rules = rulesOf(css);

/** Every declaration of the rules whose selectors hold exactly `selector`, a later rule's over an earlier's. */
const declared = (selector: string): Readonly<Record<string, string>> =>
  rules
    .filter((rule) => rule.selectors.includes(selector))
    .reduce<Readonly<Record<string, string>>>((all, rule) => ({ ...all, ...rule.declarations }), {});

/** The characters a class name may go on with: a letter, a digit, a hyphen or an underscore. */
const NAME_CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';

/** Whether `selector` names the class `name` whole: `.ico-bolt` in ".ico-bolt::before", never in ".ico-bolts". */
function names(selector: string, name: string): boolean {
  const at = selector.indexOf(`.${name}`);
  if (at === -1) return false;
  const next = selector.charAt(at + name.length + 1);
  return next === '' || !NAME_CHARACTERS.includes(next);
}

// A drawing's pseudo-element at a selector's end: accepts the "::before" of ".ico-bolt::before"; rejects ":hover".
// Tester: https://regex101.com/?regex=%3A%3A%28before%7Cafter%29%24&testString=.ico-bolt%3A%3Abefore
const PSEUDO = /::(before|after)$/;
// A combinator: accepts the " > " of ".icon-btn > .ico-bolt"; rejects ".chip.got".
// Tester: https://regex101.com/?regex=%5B%5Cs%3E%2B~%5D&testString=.icon-btn%20%3E%20.ico-bolt
const COMBINATOR = /[\s>+~]/;

/** A selector's one compound after `.asha-app `, its `::before` or `::after` taken off; null where it has a combinator. */
function subjectOf(selector: string): string | null {
  const PAGE = '.asha-app ';
  if (!selector.startsWith(PAGE)) return null;
  const compound = selector.slice(PAGE.length).replace(PSEUDO, '');
  return COMBINATOR.test(compound) ? null : compound;
}

/**
 * Whether some rule of `sheet` draws the class `name`: it is the subject of a selector, and the last class of it — a
 * rule `.asha-app .name`, `.asha-app .name::before` or `::after`, or `.asha-app .other.name` — never a class named
 * inside another's selector (`.asha-app .icon-btn > .name` centres a drawing, and draws none; short review M3).
 */
const drawnIn = (sheet: readonly Rule[], name: string): boolean =>
  sheet.some((rule) =>
    rule.selectors.some((selector) => {
      const subject = subjectOf(selector);
      return subject !== null && names(subject, name) && subject.endsWith(`.${name}`);
    }),
  );
const drawn = (name: string): boolean => drawnIn(rules, name);

// A keyframes' name: accepts the "asha-turn" of "@keyframes asha-turn {"; rejects "@media (max-width: 1px) {".
// Tester: https://regex101.com/?regex=%40keyframes%5Cs%2B%28%5B%5E%5Cs%7B%5D%2B%29&flags=g&testString=%40keyframes%20asha-turn%20%7B%20to%20%7B%7D%20%7D
const KEYFRAMES = /@keyframes\s+([^\s{]+)/g;
// A region's opening comment and its name: accepts the "running" of "/* region: running (P1)"; rejects "/* running */".
// Tester: https://regex101.com/?regex=%5C%2F%5C*%20region%3A%20%28%5Cw%2B%29%20&flags=g&testString=%2F*%20region%3A%20running%20%28P1%29%20*%2F
const REGION = /\/\* region: (\w+) /g;
/** The animations the stylesheet had before this plan: the tab's ring, a running pill's and a working segment's. */
const ANIMATIONS_BEFORE = 3;

const REDUCED = `@media (prefers-reduced-motion: reduce) {
  .asha-app.asha-app *, .asha-app *::before, .asha-app *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}`;

describe('the stylesheet’s marks (low-text-round A9)', () => {
  it('draws each new icon and each step’s icon', () => {
    const names = [
      'ico-bolt',
      'ico-gem',
      'ico-grid',
      'ico-shield',
      'ico-screen',
      'ico-clock',
      'ico-image',
      'ico-json',
      'ico-new',
      'ico-redo',
      'step-read',
      'step-write',
      'step-draw',
      'step-look',
      'step-reply',
    ];
    expect(names.filter((name) => !drawn(name))).toEqual([]);
    // The check itself: a class no rule names is not drawn, and a longer name is not a shorter one's.
    expect([drawn('ico-none'), drawn('ico-bol'), drawn('ico-save')]).toEqual([false, false, true]);
    // A class only named in a list of selectors whose subject is inside another's is not drawn; its own rule is.
    const centred = rulesOf('.asha-app .icon-btn > .ico-x, .asha-app .icon-btn > .ico-y { display: block; }');
    const own = rulesOf('.asha-app .ico-x::after { content: ""; } .asha-app .tag > .ico { margin: 0; }');
    expect([drawnIn(centred, 'ico-x'), drawnIn(centred, 'ico-y'), drawnIn(own, 'ico-x'), drawnIn(own, 'tag')]).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it('holds the shared marks the three views use', () => {
    // Each mark has a rule of its own, with declarations; and each state of one (`.chip.got`, `.av.guest`, the time
    // pill) a rule whose subject it is.
    const marks = ['tag', 'chip', 'av', 'pop', 'sep', 'sent', 'sent-said', 'step-ico'];
    expect(marks.filter((name) => Object.keys(declared(`.asha-app .${name}`)).length === 0)).toEqual([]);
    expect(['req-when', 'got', 'guest'].filter((name) => !drawn(name))).toEqual([]);
    expect(
      ['.asha-app .pill.model', '.asha-app .pill.clock'].filter((s) => Object.keys(declared(s)).length === 0),
    ).toEqual([]);
    // A model pill's dot is the colour its maker sets (`--c`), and the clock and time pills have an icon or none.
    expect(declared('.asha-app .pill.model::before')).toEqual({
      'border-color': 'var(--c, currentColor)',
      background: 'var(--c, currentColor)',
    });
    expect(declared('.asha-app .pill.clock::before')).toEqual({ content: 'none' });
    expect(declared('.asha-app .pill.req-when::before')).toEqual({ content: 'none' });
  });

  it('names every animation and keyframes asha-…', () => {
    const animations = rules.flatMap((rule) =>
      Object.entries(rule.declarations)
        .filter(([property]) => property === 'animation' || property === 'animation-name')
        .map(([, value]) => value.replace(' !important', '')),
    );
    expect(animations.length).toBeGreaterThanOrEqual(ANIMATIONS_BEFORE);
    expect(animations.filter((value) => value !== 'none' && !value.startsWith('asha-'))).toEqual([]);
    const keyframes = [...css.matchAll(KEYFRAMES)].map((found) => found[1] ?? '');
    expect(keyframes.length).toBeGreaterThan(1);
    expect(keyframes.filter((name) => !name.startsWith('asha-'))).toEqual([]);
  });

  it('keeps the universal reduced-motion rule as the file’s last block, the three regions before it in order', () => {
    expect(css.trimEnd().endsWith(REDUCED)).toBe(true);
    expect(css.split('@media (prefers-reduced-motion').length - 1).toBe(1);
    const at = (text: string): number => css.indexOf(text);
    const places = [
      at('/* The low-text round’s shared marks'),
      at('/* region: running '),
      at('/* region: results '),
      at('/* region: composer '),
      at(REDUCED),
    ];
    expect(places.every((place) => place !== -1)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    // Each region is named once.
    expect([...css.matchAll(REGION)].map((found) => found[1])).toEqual(['running', 'results', 'composer']);
  });

  it('keeps the sheet a screen reader alone is given to its pixel: no padding and no border of a sheet’s around it', () => {
    // `.sheet`'s rule comes after `.asha-sr`'s with the same weight, so its 20 px of padding and its border drew the
    // Running view's list 42 px square under the clip (found in a browser, low-text-round A10).
    expect(declared('.asha-app .sheet.asha-sr')).toEqual({ padding: '0', border: '0' });
  });

  it('starts the words that stand for a result’s picture under its tag: a picture that is gone says so below the tag, not behind it', () => {
    // The tag sits 10 px down the picture's corner and is some 24 px tall; with no picture the frame holds its sentence
    // alone, which the tag covered (seen in a browser on the server's own page, low-text-round A10).
    expect(declared('.asha-app .res > .pic-open > .pic > .notice:first-child')).toEqual({ 'padding-top': '42px' });
    expect([declared('.asha-app .tag')['top'], declared('.asha-app .tag')['line-height']]).toEqual(['10px', '1.5']);
  });

  it('sizes every new control for a finger: 44 px, a step bar 22 px wide at least', () => {
    const bar = declared('.asha-app .step-bar');
    expect([bar['min-width'], bar['height']]).toEqual(['22px', '44px']);
    expect(declared('.asha-app .mc')['min-height']).toBe('44px');
    expect(declared('.asha-app .chip')['min-height']).toBe('44px');
    expect(declared('.asha-app .sent')['min-height']).toBe('44px');
    const icon = declared('.asha-app .icon-btn');
    expect([icon['width'], icon['height']]).toEqual(['44px', '44px']);
  });

  it('gives an icon button on the page the page’s colours, and the viewer’s its own', () => {
    expect(declared('.asha-app .icon-btn')['color']).toBe('var(--soft)');
    expect(declared('.asha-app .viewer .icon-btn')['color']).toBe('var(--stage-ink)');
    expect(declared('.asha-app .icon-btn.shield')['color']).toBe('var(--amber-ink)');
    expect(declared('.asha-app .chip.got')).toEqual({ 'border-color': 'var(--done)', color: 'var(--done)' });
  });
});
describe('the row of actions on a narrow card (the walkthrough of 2026-12-07)', () => {
  it('breaks at its rule, which is then no line, where the card is narrower than the row: no row ends in a rule', () => {
    // The card measures itself, so the rule holds wherever the card is narrow: a phone, or a column beside another.
    expect(declared('.asha-app .res')).toEqual({ display: 'grid', gap: '12px', container: 'res / inline-size' });
    expect(css).toContain(
      [
        '@container res (max-width: 379px) {',
        '  .asha-app .res-acts { row-gap: 4px; }',
        '  .asha-app .res-acts > .sep { flex: 0 0 100%; height: 0; }',
        '}',
      ].join('\n'),
    );
    // In the results region, and the wide row as it was: 8 px between its controls, the rule 1 by 28.
    const results = css.slice(css.indexOf('/* region: results '), css.indexOf('/* region: composer '));
    expect(results.split('@container res (max-width: 379px) {')).toHaveLength(2);
    expect(declared('.asha-app .res-acts')).toEqual({
      display: 'flex',
      'flex-wrap': 'wrap',
      'align-items': 'center',
      gap: '8px',
      'row-gap': '4px',
    });
    expect(declared('.asha-app .sep')).toEqual({
      flex: 'none',
      'align-self': 'center',
      width: '1px',
      height: '28px',
      background: 'var(--hair)',
    });
  });
});
