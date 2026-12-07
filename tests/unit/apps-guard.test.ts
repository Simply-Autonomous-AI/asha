// The apps guard (docs/plans/applications.md, Version 1, R73, A51): an application's page and the kit it is built from
// hold no markup, no address, no network, no storage, no code from text, no style attribute, no console and no timer,
// and import only the kit and their own files; the page's stylesheet styles nothing outside `.asha-app`. It reads every
// source under modules/app_*/src and src/app-kit, and each fixture under tests/fixtures/apps/guard proves a rule fails.

// Detail: comments, strings and escapes are read as a browser reads them; a keyframes block must be steps of
// declarations named asha-…; sibling combinators after .asha-app, other at-rules, url-like functions and
// backslashes are refused (applications R76 amended 2026-12-06).

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'apps', 'guard');

/** One banned use: its name in a finding, and the pattern that finds it in code with comments blanked. */
interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
}

// Each pattern runs on one line of code with its comments blanked. A rule's examples are the line of
// tests/fixtures/apps/guard/banned.ts.txt that names it; what it passes is every line of the real sources, read below.
const RULES: readonly Rule[] = [
  { name: 'markup by property', pattern: /\b(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc)\b/ },
  { name: 'document.write', pattern: /\bdocument\.write(?:ln)?\b/ },
  { name: 'DOMParser', pattern: /\bDOMParser\b/ },
  { name: 'fetch', pattern: /\bfetch\s*\(/ },
  { name: 'a network object', pattern: /\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/ },
  { name: 'storage', pattern: /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/ },
  { name: 'code from text', pattern: /\beval\s*\(|\bnew\s+Function\b/ },
  { name: 'window.open', pattern: /\bwindow\.open\b/ },
  { name: 'assignment to location', pattern: /\blocation(?:\.(?:href|pathname|search|host|origin))?\s*=(?!=)/ },
  { name: 'new Image', pattern: /\bnew\s+Image\b/ },
  { name: 'dynamic import', pattern: /\bimport\s*\(/ },
  { name: 'an address property', pattern: /\.(?:src|srcset|href|action)\s*=(?!=)/ },
  { name: 'an object address', pattern: /\b(?:createObjectURL|revokeObjectURL)\b/ },
  {
    name: 'an address or style attribute',
    pattern: /setAttribute\(\s*['"`](?:src|srcset|href|action|style|on\w+)['"`]/,
  },
  {
    name: 'style not by setProperty',
    pattern: /\.style\s*=(?!=)|\.style\.(?!setProperty\b|removeProperty\b)\w+\s*=(?!=)/,
  },
  { name: 'a markup string', pattern: /['"`]\s*<\/?[a-zA-Z!]/ },
  { name: 'console', pattern: /\bconsole\./ },
  { name: 'a timer', pattern: /\b(?:setTimeout|setInterval|requestIdleCallback)\s*\(/ },
];

/** The text with every comment blanked to spaces, line breaks kept, so a finding's line is the source's. */
export function blankComments(text: string): string {
  return text
    .replaceAll(/\/\*[\s\S]*?\*\//g, (block) => block.replaceAll(/[^\n]/g, ' '))
    .replaceAll(/(^|[^:'"`\\])\/\/[^\n]*/gm, (_, before: string) => before);
}

/** Every banned use in one source, as `<file>:<line>: <rule>`. */
export function codeProblems(file: string, text: string): readonly string[] {
  return blankComments(text)
    .split('\n')
    .flatMap((line, n) => RULES.filter((r) => r.pattern.test(line)).map((r) => `${file}:${String(n + 1)}: ${r.name}`));
}

// An import's specifier: accepts "from './dom.js'" and "import './a.js'", gives the text between the quotes.
// Tester: https://regex101.com/?regex=%28%3F%3Afrom%7Cimport%29%5Cs%2B%5B%27%22%5D%28%5B%5E%27%22%5D%2B%29%5B%27%22%5D&testString=import%20%7B%20a%20%7D%20from%20%27.%2Fdom.js%27%3B
const SPECIFIER = /(?:from|import)\s+['"]([^'"]+)['"]/g;
// A module's own file or a kit file: accepts "./dom.js" and "../../../src/app-kit/stage.js"; rejects "./dom".
// Tester: https://regex101.com/?regex=%5E%28%3F%3A%5C.%5C%2F%5Ba-z0-9-%5D%2B%7C%5C.%5C.%5C%2F%5C.%5C.%5C%2F%5C.%5C.%5C%2Fsrc%5C%2Fapp-kit%5C%2F%5Ba-z0-9-%5D%2B%29%5C.js%24&testString=.%2Fdom.js
const MODULE_IMPORT = /^(?:\.\/[a-z0-9-]+|\.\.\/\.\.\/\.\.\/src\/app-kit\/[a-z0-9-]+)\.js$/;
// A kit file's sibling: accepts "./contract.js"; rejects "../shared/x.js".
// Tester: https://regex101.com/?regex=%5E%5C.%5C%2F%5Ba-z0-9-%5D%2B%5C.js%24&testString=.%2Fcontract.js
const KIT_IMPORT = /^\.\/[a-z0-9-]+\.js$/;

/** Every import a source may not make: a module imports its own files and the kit, the kit only itself. */
export function importProblems(file: string, text: string, kit: boolean): readonly string[] {
  const allowed = kit ? KIT_IMPORT : MODULE_IMPORT;
  return blankComments(text)
    .split('\n')
    .flatMap((line, n) =>
      [...line.matchAll(SPECIFIER)]
        .map((m) => m[1] ?? '')
        .filter((specifier) => !allowed.test(specifier))
        .map((specifier) => `${file}:${String(n + 1)}: imports ${specifier}`),
    );
}

// A comment's, a string's or an escape's start: accepts "/*", "\"", "'" and "\\"; rejects "a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5C%2F%5C*%7C%5B%22'%5C%5C%5D&testString=a%20%2F*%20b%0A%22c%22%0A%5Cd
const CSS_SPECIAL = /\/\*|["'\\]/;
// A string from its quote, its escapes in it, ended by its quote or left open at its line's end, as a browser ends one:
// accepts "\"a\\\"b\"" whole.
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%22(%3F%3A%5B%5E%22%5C%5C%5Cn%5D%7C%5C%5C%5B%5Cs%5CS%5D)*%22%3F&testString=%22a%5C%22b%22%20c
const DOUBLE_STRING = /^"(?:[^"\\\n]|\\[\s\S])*"?/;
// The same, for a single quote: accepts "'a\\'b'" whole.
// Tester: https://regex101.com/?flavor=javascript&regex=%5E'(%3F%3A%5B%5E'%5C%5C%5Cn%5D%7C%5C%5C%5B%5Cs%5CS%5D)*'%3F&testString='a%5C'b'%20c
const SINGLE_STRING = /^'(?:[^'\\\n]|\\[\s\S])*'?/;

/** The comment, string or escape at the start of `text`: a comment left open runs to the file's end, as in a browser. */
function cssToken(text: string): string {
  if (text.startsWith('/*')) {
    const end = text.indexOf('*/', 2);
    return end === -1 ? text : text.slice(0, end + 2);
  }
  if (text.startsWith('\\')) return text.slice(0, 2);
  return (text.startsWith('"') ? DOUBLE_STRING : SINGLE_STRING).exec(text)?.[0] ?? text;
}

/** A stylesheet with each comment blanked, its lines kept, read as a browser reads it: no comment starts in a string. */
function blankCssComments(text: string): string {
  let done = '';
  let rest = text;
  for (let next = CSS_SPECIAL.exec(rest); next !== null; next = CSS_SPECIAL.exec(rest)) {
    const token = cssToken(rest.slice(next.index));
    done += rest.slice(0, next.index) + (token.startsWith('/*') ? token.replaceAll(/[^\n]/g, ' ') : token);
    rest = rest.slice(next.index + token.length);
  }
  return done + rest;
}

// Where a `@keyframes` rule begins: accepts "@keyframes asha-x"; rejects "@media".
// Tester: https://regex101.com/?flavor=javascript&regex=%40keyframes%5Cb&testString=%40keyframes%20asha-x
const KEYFRAMES_AT = /@keyframes\b/g;
// A `@keyframes` rule's head, from its start, its name and its opening brace captured: accepts "@keyframes asha-x {".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%40keyframes%5Cs%2B(%5B%5Cw-%5D*)%5Cs*(%5C%7B)%3F&testString=%40keyframes%20asha-x%20%7B
const KEYFRAMES_HEAD = /^@keyframes\s+([\w-]*)\s*(\{)?/;
// One keyframes step from its start, its head captured: accepts " from, 50% { a: b; }"; rejects " }".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E(%5B%5E%7B%7D%5D*)%5C%7B%5B%5E%7B%7D%5D*%5C%7D&testString=%20from%2C%2050%25%20%7B%20a%3A%20b%3B%20%7D%20%7D
const KEYFRAMES_STEP = /^([^{}]*)\{[^{}]*\}/;
// A step's selector: accepts "from", "to" and "12.5%"; rejects "a" and "body".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E(%3F%3Afrom%7Cto%7C%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F%25)%24&testString=from%0A12.5%25%0Aa
const STEP_SELECTOR = /^(?:from|to|\d+(?:\.\d+)?%)$/;
// A block's closing brace, from its start: accepts " }".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Cs*%5C%7D&testString=%20%7D
const BLOCK_END = /^\s*\}/;
// A quote or a backslash, either of which hides a brace from a count of brace characters: accepts "a: \"{\"".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%22'%5C%5C%5D&testString=a%3A%20%22%7B%22
const QUOTE_OR_BACKSLASH = /["'\\]/;
/** The prefix every animation of the page is named with: a keyframes' name is the whole document's, not the page's. */
const OWN_KEYFRAMES = 'asha-';

/**
 * The `@keyframes` rule at the start of `text`: its name, and its length when it is plain, that is steps headed `from`,
 * `to` or `N%` (comma lists too), each of declarations alone, with no quote and no backslash, so that its braces are a
 * browser's braces; its length is null when it is not.
 */
function keyframesAt(text: string): { readonly name: string; readonly length: number | null } {
  const head = KEYFRAMES_HEAD.exec(text);
  const name = head?.[1] ?? '';
  if (head?.[2] === undefined) return { name, length: null };
  let rest = text.slice(head[0].length);
  for (let step = KEYFRAMES_STEP.exec(rest); step !== null; step = KEYFRAMES_STEP.exec(rest)) {
    const selectors = (step[1] ?? '').split(',').map((selector) => selector.trim());
    if (!selectors.every((selector) => STEP_SELECTOR.test(selector))) return { name, length: null };
    rest = rest.slice(step[0].length);
  }
  const end = BLOCK_END.exec(rest);
  if (end === null) return { name, length: null };
  const length = text.length - rest.length + end[0].length;
  return { name, length: QUOTE_OR_BACKSLASH.test(text.slice(0, length)) ? null : length };
}
// An at-rule's name: accepts "@import url(x);", giving "import"; rejects "a".
// Tester: https://regex101.com/?flavor=javascript&regex=%40(%5B%5Cw-%5D*)&testString=%40import%20url(x)%3B
const AT_RULE = /@([\w-]*)/g;
/** The at-rules a page's stylesheet may hold: none of them loads anything or styles outside the page. */
const AT_RULES: ReadonlySet<string> = new Set(['media', 'container', 'keyframes']);
// A function that loads an address, its name captured: accepts "url(" and "image-set("; rejects "rotate(".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cb(url%7Csrc%7Cimage-set%7Cimage)%5Cs*%5C(&testString=a%3A%20url(x)%3B%20b%3A%20image-set(%22x%22%201x)%3B%20c%3A%20rotate(1deg)&flags=gi
const ADDRESS = /\b(url|src|image-set|image)\s*\(/gi;

/**
 * Every selector in a stylesheet that does not begin with `.asha-app` (a class or combinator after it), or styles a
 * sibling of it, by line; every `@keyframes` not named `asha-…` or not plain steps of declarations: its steps (`from`,
 * `50%`, `to`) are no selectors and style nothing themselves, but its name is shared with the page around the
 * application; every at-rule but `@media`, `@container` and `@keyframes`; every function that loads an address; and
 * every backslash, which escapes any name past these checks (`u\72l(` is `url(`). Comments are read as a browser reads
 * them: none starts inside a string.
 */
export function cssProblems(file: string, text: string): readonly string[] {
  const plain = blankCssComments(text);
  const at = (index: number): string => `${file}:${String(plain.slice(0, index).split('\n').length)}`;
  const keyframes = [...plain.matchAll(KEYFRAMES_AT)].map((start) => ({
    index: start.index,
    ...keyframesAt(plain.slice(start.index)),
  }));
  const keyframesProblems = keyframes.flatMap(({ index, name, length }) => {
    if (length === null) return [`${at(index)}: @keyframes ${name}, not steps of declarations`];
    return name.startsWith(OWN_KEYFRAMES) ? [] : [`${at(index)}: @keyframes ${name}`];
  });
  // Each plain keyframes rule blanked, its lines kept: what is left is rules of selectors.
  const css = keyframes.reduce(
    (blanked, { index, length }) =>
      length === null
        ? blanked
        : blanked.slice(0, index) +
          blanked.slice(index, index + length).replaceAll(/[^\n]/g, ' ') +
          blanked.slice(index + length),
    plain,
  );
  const atRules = [...plain.matchAll(AT_RULE)]
    .filter((m) => !AT_RULES.has(m[1] ?? ''))
    .map((m) => `${at(m.index)}: ${m[0]}`);
  const addresses = [...plain.matchAll(ADDRESS)].map(
    (m) => `${at(m.index)}: an address: ${(m[1] ?? '').toLowerCase()}(`,
  );
  const backslashes = [...plain.matchAll(/\\/g)].map((m) => `${at(m.index)}: a backslash`);
  return [...selectorProblems(file, css), ...keyframesProblems, ...atRules, ...addresses, ...backslashes];
}

function selectorProblems(file: string, css: string): readonly string[] {
  // The text cut at each brace and semicolon, the cuts kept: a head is the piece before a "{".
  const pieces = css.split(/([{};])/);
  const starts = pieces.map((_, n) => pieces.slice(0, n).join('').length);
  return pieces.flatMap((head, n) => {
    if (pieces[n + 1] !== '{' || head.trim() === '' || head.trim().startsWith('@')) return [];
    const line = css.slice(0, (starts[n] ?? 0) + head.length - head.trimStart().length).split('\n').length;
    return head
      .split(',')
      .map((selector) => selector.trim())
      .filter((selector) => !ASHA_APP.test(selector) || SIBLING_OF_APP.test(selector) || oneClass(selector))
      .map((selector) => `${file}:${String(line)}: ${selector}`);
  });
}

// A selector inside the page: accepts ".asha-app .btn" and ".asha-app"; rejects ".asha-applet" and "body".
// Tester: https://regex101.com/?regex=%5E%5C.asha-app%28%3F%21%5B%5Cw-%5D%29&testString=.asha-app%20.btn%0A.asha-applet
const ASHA_APP = /^\.asha-app(?![\w-])/;
// A selector that leaves the page for a sibling of it: `.asha-app`, its own classes and pseudo-classes, then `+` or `~`.
// Accepts ".asha-app ~ p" and ".asha-app:hover + p"; rejects ".asha-app .a + .b".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5C.asha-app(%3F!%5B%5Cw-%5D)(%3F%3A%5B%5E%5Cs%3E%2B~(%5D%7C%5C(%5B%5E()%5D*%5C))*%5Cs*%5B%2B~%5D&testString=.asha-app%20~%20p%0A.asha-app%3Ahover%20%2B%20p%0A.asha-app%20.a%20%2B%20.b
const SIBLING_OF_APP = /^\.asha-app(?![\w-])(?:[^\s>+~(]|\([^()]*\))*\s*[+~]/;
/**
 * A descendant rule of one class alone, which the console's `.app-mount * { all: revert; }` outranks: ".asha-app *" and
 * ".asha-app > *" are; ".asha-app.asha-app *", ".asha-app p" and ".asha-app *::before" are not.
 */
const oneClass = (selector: string): boolean =>
  selector.startsWith('.asha-app ') && selector.slice('.asha-app'.length).replaceAll(/[\s>+~]/g, '') === '*';

/** Every .ts file under a directory, depth first, sorted. */
function sources(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return entry.name.endsWith('.ts') ? [path] : [];
    });
}

const appDirs = readdirSync(join(ROOT, 'modules'))
  .filter((name) => name.startsWith('app_'))
  .toSorted((a, b) => a.localeCompare(b));
const kitFiles = sources(join(ROOT, 'src', 'app-kit'));
const moduleFiles = appDirs.flatMap((name) => sources(join(ROOT, 'modules', name, 'src')));
const read = (path: string): string => readFileSync(path, 'utf8');
const fixture = (name: string): string => read(join(FIXTURES, name));

describe('the apps guard over the tree (A51)', () => {
  it('reads the kit and every application module', () => {
    expect(appDirs).toEqual(['app_image_generation']);
    expect(kitFiles.map((f) => relative(ROOT, f))).toEqual([
      'src/app-kit/activity.ts',
      'src/app-kit/colours.ts',
      'src/app-kit/contract.ts',
      'src/app-kit/layout.ts',
      'src/app-kit/list.ts',
      'src/app-kit/scene.ts',
      'src/app-kit/split.ts',
      'src/app-kit/stage.ts',
    ]);
    expect(moduleFiles.map((f) => relative(ROOT, f))).toEqual(
      [
        'app.ts',
        'attach.ts',
        'board.ts',
        'dom.ts',
        'home.ts',
        'lanes.ts',
        'marks.ts',
        'models.ts',
        'presets.ts',
        'reply.ts',
        'result.ts',
        'run.ts',
        'sender.ts',
        'viewer.ts',
      ].map((f) => `modules/app_image_generation/src/${f}`),
    );
  });

  it('finds no banned use, and no import but the kit and the module’s own', () => {
    const files = [...kitFiles, ...moduleFiles];
    expect(files.flatMap((f) => codeProblems(relative(ROOT, f), read(f)))).toEqual([]);
    expect(kitFiles.flatMap((f) => importProblems(relative(ROOT, f), read(f), true))).toEqual([]);
    expect(moduleFiles.flatMap((f) => importProblems(relative(ROOT, f), read(f), false))).toEqual([]);
  });

  it('finds every selector of each application’s stylesheet inside .asha-app', () => {
    const paths = appDirs.map((name) => join(ROOT, 'modules', name, 'static', 'app.css'));
    expect(paths.flatMap((path) => cssProblems(relative(ROOT, path), read(path)))).toEqual([]);
  });
});

describe('the apps guard fails each fixture (A51)', () => {
  it('names the file, line and rule of every banned use, and nothing in a comment', () => {
    expect(codeProblems('banned.ts', fixture('banned.ts.txt'))).toEqual([
      'banned.ts:3: markup by property',
      'banned.ts:4: markup by property',
      'banned.ts:5: markup by property',
      'banned.ts:6: document.write',
      'banned.ts:7: markup by property',
      'banned.ts:8: DOMParser',
      'banned.ts:9: fetch',
      'banned.ts:10: a network object',
      'banned.ts:11: a network object',
      'banned.ts:12: a network object',
      'banned.ts:13: a network object',
      'banned.ts:14: storage',
      'banned.ts:15: storage',
      'banned.ts:16: storage',
      'banned.ts:17: storage',
      'banned.ts:18: code from text',
      'banned.ts:19: code from text',
      'banned.ts:20: window.open',
      'banned.ts:21: assignment to location',
      'banned.ts:22: assignment to location',
      'banned.ts:22: an address property',
      'banned.ts:23: new Image',
      'banned.ts:24: dynamic import',
      'banned.ts:25: an address property',
      'banned.ts:26: an address property',
      'banned.ts:27: an address property',
      'banned.ts:28: an address or style attribute',
      'banned.ts:29: an address or style attribute',
      'banned.ts:30: style not by setProperty',
      'banned.ts:31: style not by setProperty',
      'banned.ts:32: a markup string',
      'banned.ts:33: console',
      'banned.ts:34: a timer',
      'banned.ts:35: a timer',
      'banned.ts:36: an object address',
      'banned.ts:37: an object address',
    ]);
  });

  it('passes what the page does do: setProperty, a hash, an image made by createElement', () => {
    const allowed = [
      "node.style.setProperty('--c', colour);",
      "win.location.hash = '#run';",
      "const image = doc.createElement('img');",
      "if (a < b) node.textContent = 'x < y';",
    ].join('\n');
    expect(codeProblems('allowed.ts', allowed)).toEqual([]);
  });

  it('names each import outside the kit and the module’s own files', () => {
    expect(importProblems('imports.ts', fixture('imports.ts.txt'), false)).toEqual([
      'imports.ts:3: imports ../../../src/daemon/server.js',
      'imports.ts:4: imports left-pad',
      'imports.ts:5: imports ../../../src/app-kit/contract',
    ]);
    expect(importProblems('kit.ts', "import { x } from '../shared/x.js';\nimport { y } from './y.js';", true)).toEqual([
      'kit.ts:1: imports ../shared/x.js',
    ]);
  });

  it('names each selector outside .asha-app, in @media too, each the console’s revert outranks, and a keyframes not named asha-', () => {
    expect(cssProblems('style.css', fixture('style.css.txt'))).toEqual([
      'style.css:3: body',
      'style.css:4: .tab:hover',
      'style.css:7: .band',
      'style.css:9: .asha-applet',
      'style.css:10: .asha-app *',
      'style.css:10: .asha-app > *',
      'style.css:12: @keyframes spin',
    ]);
  });

  it('takes only a name that begins asha-, hyphen and all, as a page’s keyframes (review L1)', () => {
    const css = [
      '@keyframes ashax-turn { to { a: b; } }',
      '@keyframes a { to { a: b; } }',
      '@keyframes asha { to { a: b; } }',
      '@keyframes asha-a { to { a: b; } }',
    ].join('\n');
    expect(cssProblems('a.css', css)).toEqual([
      'a.css:1: @keyframes ashax-turn',
      'a.css:2: @keyframes a',
      'a.css:3: @keyframes asha',
    ]);
  });

  it('takes a @keyframes of from, to and N% steps, comma lists too, holding declarations alone', () => {
    const css =
      '@keyframes asha-x { from, 50% { a: b; } 12.5% { c: d; } to { e: f; } }\n.asha-app .x { animation: asha-x 1s; }\n';
    expect(cssProblems('a.css', css)).toEqual([]);
  });

  it('refuses, by its line, a @keyframes holding a quote, a backslash, another step head or a nested rule, and reads the rules it hid (review M1)', () => {
    expect(
      cssProblems('a.css', '.asha-app .x { a: b; }\n@keyframes asha-x { a: "{"; } body { display: none } }\n'),
    ).toEqual(['a.css:2: a: "', 'a.css:2: body', 'a.css:2: @keyframes asha-x, not steps of declarations']);
    expect(cssProblems('a.css', '@keyframes asha-x { \\{ } html, body { display: none } }\n')).toEqual([
      'a.css:1: \\',
      'a.css:1: html',
      'a.css:1: body',
      'a.css:1: @keyframes asha-x, not steps of declarations',
      'a.css:1: a backslash',
    ]);
    expect(
      cssProblems('a.css', '@keyframes asha-x {\n  from { .y { a: b; } }\n}\n@keyframes asha-y { a { b: c; } }\n'),
    ).toEqual([
      'a.css:2: from',
      'a.css:2: .y',
      'a.css:4: a',
      'a.css:1: @keyframes asha-x, not steps of declarations',
      'a.css:4: @keyframes asha-y, not steps of declarations',
    ]);
  });

  it('reads a rule between two strings holding a comment’s marks, which a browser reads as no comment', () => {
    const css =
      '.asha-app .x::after { content: "/*"; }\nbody { display: none; }\n.asha-app .y::after { content: "*/"; }\n';
    expect(cssProblems('a.css', css)).toEqual(['a.css:2: body']);
  });

  it('refuses a rule for the console’s siblings, an at-rule but @media, @container and @keyframes, an address and a backslash, by line (review L2)', () => {
    const siblings =
      '.asha-app ~ p { a: b; }\n.asha-app + x, .asha-app:hover ~ p { a: b; }\n.asha-app .a + .b, .asha-app > .c ~ p { a: b; }\n';
    expect(cssProblems('a.css', siblings)).toEqual([
      'a.css:1: .asha-app ~ p',
      'a.css:2: .asha-app + x',
      'a.css:2: .asha-app:hover ~ p',
    ]);
    const loads = [
      '@import url(https://e.example/a.css);',
      '@font-face { font-family: f; src: url(https://e.example/f.woff); }',
      '.asha-app .x { background: image-set("https://e.example/p.png" 1x); }',
      '.asha-app .y { background: u\\72l(https://e.example/p.png); }',
      '@media (max-width: 1px) { .asha-app .z { a: b; } }',
      '@container (min-width: 1px) { .asha-app .z { a: b; } }',
    ].join('\n');
    expect(cssProblems('a.css', loads)).toEqual([
      'a.css:1: @import',
      'a.css:2: @font-face',
      'a.css:1: an address: url(',
      'a.css:2: an address: url(',
      'a.css:3: an address: image-set(',
      'a.css:4: a backslash',
    ]);
  });
});
