// The apps guard (docs/plans/archive/applications.md, Version 1, R73, A51): an application's page and the kit it is built from
// hold no markup, no address, no network, no storage, no code from text, no style attribute, no console and no timer,
// and import only the kit and their own files; the page's stylesheet styles nothing outside `.asha-app`, and each
// application's static/ holds app.css alone. An address is made in src/app-kit/links.ts and a drawing in
// src/app-kit/svg.ts, and nowhere else: `setAttribute` takes a name from a short list. It reads every source under
// modules/app_*/src and src/app-kit, the page and stylesheet of each test-only application under tests/fixtures/apps
// (Counter's and Notes', chat step 12a) by the same rules, and each fixture under tests/fixtures/apps/guard proves a rule
// fails.

// Detail: comments, strings and escapes are read as a browser reads them; a keyframes block must be steps of
// declarations named asha-…; sibling combinators after .asha-app, other at-rules, url-like functions and
// backslashes are refused (applications R76 amended 2026-12-06).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { applicationModules } from '../../tools/apps/manifest-files.mjs';
import { cssProblems } from '../helpers/apps-css.js';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'apps', 'guard');

/** One banned use: its name in a finding, and the pattern that finds it in code with comments blanked. */
interface Rule {
  readonly name: string;
  /** The pattern, or the pattern for the file being read. */
  readonly pattern: RegExp | ((file: string) => RegExp);
  /** The one file that is not held to this rule. */
  readonly exceptIn?: string;
}

/** The one file that may set `href`, `target` and `rel`, and so make a link: a page calls `link()` there. */
const ADDRESS_MAKER = 'src/app-kit/links.ts';
/** The one file that may make an element in the SVG namespace and set the names of a drawing: a page calls `svgNode()`. */
const SVG_MAKER = 'src/app-kit/svg.ts';

/**
 * The attributes a page sets with `setAttribute`, each as the pattern of its whole name. Each one names a state, a label,
 * a hint, a language or a control's own value, and none loads, navigates or runs anything, which is why it is here. A
 * name not on the list is a finding, and a new name is added in the commit that needs it, with a test: in alphabetical
 * order and one name a line, so that builders adding to it at once each change a line of their own.
 */
const ATTRIBUTES: readonly string[] = [
  'accept',
  'alt',
  'aria-[a-z]+',
  'autocomplete',
  'data-[a-z-]+',
  'datetime',
  'dir',
  'disabled',
  'enterkeyhint',
  'for',
  'hidden',
  'id',
  'inputmode',
  'lang',
  'max',
  'maxlength',
  'min',
  'open',
  'placeholder',
  'role',
  'rows',
  'spellcheck',
  'step',
  'tabindex',
  'title',
  'type',
  'value',
];
/** What one file of the kit sets besides, so that the way to make a link and the way to draw are no hole for any other. */
const FILE_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  [ADDRESS_MAKER]: ['href', 'target', 'rel'],
  [SVG_MAKER]: [
    'viewBox',
    'width',
    'height',
    'fill',
    'focusable',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'd',
    'cx',
    'cy',
    'r',
  ],
};

/**
 * A `setAttribute(` whose first argument is no string literal of a name `file` may set, in any case but the one written
 * here (`'HREF'` is not `'href'`, nor is a concatenation or a variable): the match is that call, from its name.
 */
function attributePattern(file: string): RegExp {
  const names = [...ATTRIBUTES, ...(FILE_ATTRIBUTES[file] ?? [])].join('|');
  // Accepts (finds) "setAttribute(" before a name that is not a listed literal, as in "a.setAttribute('href', u)" and "setAttribute('role' + x"; rejects "a.setAttribute('role', 'list')", over lines too.
  // Tester: https://regex101.com/?flavor=javascript&regex=%5CbsetAttribute%5Cs%2A%5C%28%5Cs%2A%28%3F%21%5Cs%29%28%3F%21%28%5B%27%22%60%5D%29%28%3F%3Arole%7Caria-%5Ba-z%5D%2B%29%5C1%5Cs%2A%5B%2C%29%5D%29&flags=g&testString=a.setAttribute%28%27href%27%2C%20u%29%0Aa.setAttribute%28%0A%20%20%27role%27%20%2B%20x%2C%0A%20%20u%2C%0A%29%0Aa.setAttribute%28%27role%27%2C%20%27list%27%29%0Aa.setAttribute%28%0A%20%20%27aria-label%27%2C%0A%20%20t%2C%0A%29
  return new RegExp(String.raw`\bsetAttribute\s*\(\s*(?!\s)(?!(['"\x60])(?:${names})\1\s*[,)])`);
}

/** The keys the website's bundle guard refuses in an object (its `ADDRESS_KEYS`, web bdd60699): see the rule below. */
const OBJECT_KEYS = 'src|srcset|href|action|formAction|formaction|srcdoc|style|poster|ping';

// Each pattern runs on the whole code of a source with its comments blanked, so that a call broken over lines is read
// as one, and a finding is the line its match begins on. A rule's examples are the lines of
// tests/fixtures/apps/guard/banned.ts.txt that break it; what it passes is every line of the real sources, read below.
const RULES: readonly Rule[] = [
  // Accepts "node.innerHTML = text;"; rejects "node.textContent = text;".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AinnerHTML%7CouterHTML%7CinsertAdjacentHTML%7Csrcdoc%29%5Cb&flags=g&testString=node.innerHTML%20%3D%20text%3B%0Anode.textContent%20%3D%20text%3B
  { name: 'markup by property', pattern: /\b(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc)\b/ },
  // Accepts "document.write(text);"; rejects "document.body".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbdocument%5C.write%28%3F%3Aln%29%3F%5Cb&flags=g&testString=document.write%28text%29%3B%0Adocument.body
  { name: 'document.write', pattern: /\bdocument\.write(?:ln)?\b/ },
  // Accepts "new DOMParser()"; rejects "new Parser()".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5CbDOMParser%5Cb&flags=g&testString=new%20DOMParser%28%29%0Anew%20Parser%28%29
  { name: 'DOMParser', pattern: /\bDOMParser\b/ },
  // Accepts "void fetch(\n  '/v1/apps',\n);"; rejects "refetch(a)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbfetch%5Cs%2A%5C%28&flags=g&testString=void%20fetch%28%0A%20%20%27%2Fv1%2Fapps%27%2C%0A%29%3B%0Arefetch%28a%29
  { name: 'fetch', pattern: /\bfetch\s*\(/ },
  // Accepts "new WebSocket(address)"; rejects "new Map()".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AXMLHttpRequest%7CWebSocket%7CEventSource%7CsendBeacon%29%5Cb&flags=g&testString=new%20WebSocket%28address%29%0Anew%20Map%28%29
  { name: 'a network object', pattern: /\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/ },
  // Accepts "localStorage.getItem(key)"; rejects "document.title".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AlocalStorage%7CsessionStorage%7CindexedDB%29%5Cb%7C%5Cbdocument%5C.cookie%5Cb&flags=g&testString=localStorage.getItem%28key%29%0Adocument.title
  { name: 'storage', pattern: /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/ },
  // Accepts "eval(text)"; rejects "evaluate(text)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbeval%5Cs%2A%5C%28%7C%5Cbnew%5Cs%2BFunction%5Cb&flags=g&testString=eval%28text%29%0Aevaluate%28text%29
  { name: 'code from text', pattern: /\beval\s*\(|\bnew\s+Function\b/ },
  // Accepts "win.open(address)"; rejects "words.open(address)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3Awindow%7Cwin%7Cself%7Ctop%7Cparent%7CglobalThis%7CdefaultView%7Cview%29%5Cs%2A%28%3F%3A%5C%3F%5C.%7C%5C.%29%5Cs%2Aopen%5Cs%2A%5C%28&flags=g&testString=win.open%28address%29%0Awords.open%28address%29
  {
    name: 'window.open',
    pattern: /\b(?:window|win|self|top|parent|globalThis|defaultView|view)\s*(?:\?\.|\.)\s*open\s*\(/,
  },
  // Accepts "win.location.href = address;"; rejects "win.location.hash = '#run';".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cblocation%28%3F%3A%5Cs%2A%5C.%5Cs%2A%28%3F%21hash%5Cb%29%5Cw%2B%29%3F%5Cs%2A%3D%28%3F%21%5B%3D%3E%5D%29&flags=g&testString=win.location.href%20%3D%20address%3B%0Awin.location.hash%20%3D%20%27%23run%27%3B
  { name: 'assignment to location', pattern: /\blocation(?:\s*\.\s*(?!hash\b)\w+)?\s*=(?![=>])/ },
  // Accepts "new Image()"; rejects "new Imagery()".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbnew%5Cs%2BImage%5Cb&flags=g&testString=new%20Image%28%29%0Anew%20Imagery%28%29
  { name: 'new Image', pattern: /\bnew\s+Image\b/ },
  // Accepts "await import('./later.js')"; rejects "import { a } from './b.js'".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbimport%5Cs%2A%5C%28&flags=g&testString=await%20import%28%27.%2Flater.js%27%29%0Aimport%20%7B%20a%20%7D%20from%20%27.%2Fb.js%27
  { name: 'dynamic import', pattern: /\bimport\s*\(/ },
  // Accepts "meta.httpEquiv = 'refresh';"; rejects "if (link.href === address) return;".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5C.%5Cs%2A%28%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cposter%7Cping%7ChttpEquiv%7CimageSrcset%29%5Cb%5Cs%2A%5B%5E%5Cs%5Cw%3D%21%3C%3E%5D%7B0%2C2%7D%3D%28%3F%21%5B%3D%3E%5D%29&flags=g&testString=meta.httpEquiv%20%3D%20%27refresh%27%3B%0Aif%20%28link.href%20%3D%3D%3D%20address%29%20return%3B
  {
    name: 'an address property',
    pattern:
      /\.\s*(?:src|srcset|href|action|formAction|poster|ping|httpEquiv|imageSrcset)\b\s*[^\s\w=!<>]{0,2}=(?![=>])/,
  },
  // Accepts "link['href'] = address;"; rejects "if (link['href'] === address) return;".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5C%5B%5Cs%2A%5B%27%22%60%5D%28%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cposter%7Cping%7ChttpEquiv%7CimageSrcset%29%5B%27%22%60%5D%5Cs%2A%5C%5D%5Cs%2A%5B%5E%5Cs%5Cw%3D%21%3C%3E%5D%7B0%2C2%7D%3D%28%3F%21%5B%3D%3E%5D%29&flags=g&testString=link%5B%27href%27%5D%20%3D%20address%3B%0Aif%20%28link%5B%27href%27%5D%20%3D%3D%3D%20address%29%20return%3B
  {
    name: 'an address property',
    pattern:
      /\[\s*['"`](?:src|srcset|href|action|formAction|poster|ping|httpEquiv|imageSrcset)['"`]\s*\]\s*[^\s\w=!<>]{0,2}=(?![=>])/,
  },
  // Accepts "URL.createObjectURL(file)"; rejects "new URL(address)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AcreateObjectURL%7CrevokeObjectURL%29%5Cb&flags=g&testString=URL.createObjectURL%28file%29%0Anew%20URL%28address%29
  { name: 'an object address', pattern: /\b(?:createObjectURL|revokeObjectURL)\b/ },
  // The names a page may set with setAttribute, by file: see attributePattern.
  { name: 'an attribute off the list', pattern: attributePattern },
  // Accepts "node.style.color = 'red';"; rejects "node.style.setProperty('--c', colour);".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5C.style%5Cs%2A%3D%28%3F%21%5B%3D%3E%5D%29%7C%5C.style%5C.%28%3F%21setProperty%5Cb%7CremoveProperty%5Cb%29%5Cw%2B%5Cs%2A%3D%28%3F%21%5B%3D%3E%5D%29&flags=g&testString=node.style.color%20%3D%20%27red%27%3B%0Anode.style.setProperty%28%27--c%27%2C%20colour%29%3B
  {
    name: 'style not by setProperty',
    pattern: /\.style\s*=(?![=>])|\.style\.(?!setProperty\b|removeProperty\b)\w+\s*=(?![=>])/,
  },
  // Accepts "node.append(`<b>${name}</b>`);"; rejects "if (a < b) done();".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5B%27%22%60%5D%5B%20%5Ct%5D%2A%3C%5C%2F%3F%5Ba-zA-Z%21%5D&flags=g&testString=node.append%28%60%3Cb%3E%24%7Bname%7D%3C%2Fb%3E%60%29%3B%0Aif%20%28a%20%3C%20b%29%20done%28%29%3B
  { name: 'a markup string', pattern: /['"`][ \t]*<\/?[a-zA-Z!]/ },
  // Accepts "console.log(name);"; rejects "const consoles = [];".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbconsole%5C.&flags=g&testString=console.log%28name%29%3B%0Aconst%20consoles%20%3D%20%5B%5D%3B
  { name: 'console', pattern: /\bconsole\./ },
  // Accepts "const timer = setTimeout(go, 10);"; rejects "const later = setTimeoutLater;".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AsetTimeout%7CsetInterval%7CrequestIdleCallback%29%5Cs%2A%5C%28&flags=g&testString=const%20timer%20%3D%20setTimeout%28go%2C%2010%29%3B%0Aconst%20later%20%3D%20setTimeoutLater%3B
  { name: 'a timer', pattern: /\b(?:setTimeout|setInterval|requestIdleCallback)\s*\(/ },
  // Accepts "node.setAttributeNS(null, 'href', address);"; rejects "node.setAttribute('role', 'list');".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AsetAttributeNS%7CsetAttributeNode%28%3F%3ANS%29%3F%7CcreateAttribute%28%3F%3ANS%29%3F%7CsetNamedItem%28%3F%3ANS%29%3F%29%5Cb%7C%5CbsetAttribute%5Cb%28%3F%21%5Cs%2A%5C%28%29&flags=g&testString=node.setAttributeNS%28null%2C%20%27href%27%2C%20address%29%3B%0Anode.setAttribute%28%27role%27%2C%20%27list%27%29%3B
  {
    name: 'an attribute set another way',
    pattern:
      /\b(?:setAttributeNS|setAttributeNode(?:NS)?|createAttribute(?:NS)?|setNamedItem(?:NS)?)\b|\bsetAttribute\b(?!\s*\()/,
  },
  // Accepts "history.pushState(null, '', address);"; rejects "location.hash = '#run';".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cblocation%5Cs%2A%5C.%5Cs%2A%28%3F%3Aassign%7Creplace%29%5Cs%2A%5C%28%7C%5Cbhistory%5Cs%2A%5C.%5Cs%2A%28%3F%3ApushState%7CreplaceState%29%5Cs%2A%5C%28&flags=g&testString=history.pushState%28null%2C%20%27%27%2C%20address%29%3B%0Alocation.hash%20%3D%20%27%23run%27%3B
  {
    name: 'navigation by location',
    pattern: /\blocation\s*\.\s*(?:assign|replace)\s*\(|\bhistory\s*\.\s*(?:pushState|replaceState)\s*\(/,
  },
  // Accepts "range.createContextualFragment(markup)"; rejects "range.selectNode(node)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3AcreateContextualFragment%7CsetHTMLUnsafe%7CsetHTML%7CparseHTMLUnsafe%7CexecCommand%29%5Cb&flags=g&testString=range.createContextualFragment%28markup%29%0Arange.selectNode%28node%29
  {
    name: 'markup by a method',
    pattern: /\b(?:createContextualFragment|setHTMLUnsafe|setHTML|parseHTMLUnsafe|execCommand)\b/,
  },
  // Accepts "'url(' + address + ')'"; rejects "new URL(address)".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cb%28%3F%3Aurl%7Cimage-set%29%5Cs%2A%5C%28&flags=g&testString=%27url%28%27%20%2B%20address%20%2B%20%27%29%27%0Anew%20URL%28address%29
  { name: 'an address in a style', pattern: /\b(?:url|image-set)\s*\(/ },
  // Accepts "importScripts(address);"; rejects "new AudioContext()".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbnew%5Cs%2B%28%3F%3AAudio%7CWorker%7CSharedWorker%29%5Cb%7C%5CbimportScripts%5Cs%2A%5C%28&flags=g&testString=importScripts%28address%29%3B%0Anew%20AudioContext%28%29
  { name: 'a loader by constructor', pattern: /\bnew\s+(?:Audio|Worker|SharedWorker)\b|\bimportScripts\s*\(/ },
  // Accepts "doc.createElement('IFRAME')"; rejects "doc.createElement('img')".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5CbcreateElement%5Cs%2A%5C%28%5Cs%2A%5B%27%22%60%5D%28%3F%3Ascript%7Ciframe%7Cobject%7Cembed%7Cmeta%7Cbase%7Clink%7Cform%29%5B%27%22%60%5D&flags=ig&testString=doc.createElement%28%27IFRAME%27%29%0Adoc.createElement%28%27img%27%29
  {
    name: 'an element that loads',
    pattern: /\bcreateElement\s*\(\s*['"`](?:script|iframe|object|embed|meta|base|link|form)['"`]/i,
  },
  // Accepts "el(doc, 'iframe', {})"; rejects "el(doc, 'div', {})".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5Cbel%5Cs%2A%5C%28%5Cs%2A%5Cw%2B%5Cs%2A%2C%5Cs%2A%5B%27%22%60%5D%28%3F%3Ascript%7Ciframe%7Cobject%7Cembed%7Cmeta%7Cbase%7Clink%7Cform%29%5B%27%22%60%5D&flags=ig&testString=el%28doc%2C%20%27iframe%27%2C%20%7B%7D%29%0Ael%28doc%2C%20%27div%27%2C%20%7B%7D%29
  {
    name: 'an element that loads',
    pattern: /\bel\s*\(\s*\w+\s*,\s*['"`](?:script|iframe|object|embed|meta|base|link|form)['"`]/i,
  },
  // Accepts "doc.createElementNS(ns, 'circle')"; rejects "doc.createElement('div')".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5CbcreateElementNS%5Cb&flags=g&testString=doc.createElementNS%28ns%2C%20%27circle%27%29%0Adoc.createElement%28%27div%27%29
  { name: 'an SVG element made outside svg.ts', pattern: /\bcreateElementNS\b/, exceptIn: SVG_MAKER },
  // The website's bundle guard's rule of this name (its tools/app-bundle-guard.ts, `ADDRESS_KEYS`, read at web bdd60699 on
  // 2026-12-19), with its key list, so that a page the website would refuse in its build is refused here in its source: it
  // refused Chat's bundle for the shorthand `{ action }` in cards.ts, and T26 for a menu's `action` key. A key named so is
  // data as often as an address, but the website cannot tell which, so a page names it otherwise.
  // Accepts "Object.assign(a, { href: u })", "{ 'src': u }", "{ ['action']: u }" and "{ style }"; rejects "{ hrefs: u }",
  // "{ label: l }" and "['a', 'src', 'b']".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5B%7B%2C%5D%5Cs*(%3F%3A(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)%5Cs*(%3F%3A%3A%7C(%3F%3D%5B%2C%7D%5D))%7C(%3F%3A'(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)'%7C%22(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)%22%7C%5C%5B%5Cs*(%3F%3A'(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)'%7C%22(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)%22%7C%5Cu0060(%3F%3Asrc%7Csrcset%7Chref%7Caction%7CformAction%7Cformaction%7Csrcdoc%7Cstyle%7Cposter%7Cping)%5Cu0060)%5Cs*%5C%5D)%5Cs*%3A)&testString=Object.assign(a%2C%20%7B%20href%3A%20u%20%7D)%0A%7B%20'src'%3A%20u%20%7D%0A%7B%20%5B'action'%5D%3A%20u%20%7D%0A%7B%20style%20%7D%0A%7B%20hrefs%3A%20u%20%7D%0A%7B%20label%3A%20l%20%7D%0A%5B'a'%2C%20'src'%2C%20'b'%5D
  {
    name: 'an address or style key in an object',
    pattern: new RegExp(
      String.raw`[{,]\s*(?:(?:${OBJECT_KEYS})\s*(?::|(?=[,}]))|(?:'(?:${OBJECT_KEYS})'|"(?:${OBJECT_KEYS})"|\[\s*(?:'(?:${OBJECT_KEYS})'|"(?:${OBJECT_KEYS})"|\x60(?:${OBJECT_KEYS})\x60)\s*\])\s*:)`,
    ),
  },
];

/**
 * The comments of `text` as the compiler reads them, by position: a `//` or a `/*` in a string, a template or a regular
 * expression is none. Each is found as the trivia before or after a token of the parsed source.
 */
function commentRanges(text: string): readonly ts.CommentRange[] {
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, false);
  const found = new Map<number, ts.CommentRange>();
  const visit = (node: ts.Node): void => {
    [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.end) ?? []),
    ].forEach((range) => found.set(range.pos, range));
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  return [...found.values()];
}

/** The text with every comment blanked to spaces, line breaks kept, so a finding's line and place are the source's. */
export function blankComments(text: string): string {
  return commentRanges(text).reduce(
    (done, { pos, end }) => done.slice(0, pos) + done.slice(pos, end).replaceAll(/[^\n]/g, ' ') + done.slice(end),
    text,
  );
}

/** The line of `index` in `text`, counted from 1. */
const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/**
 * Every banned use in one source, as `<file>:<line>: <rule>`, by line and then by the order of the rules, a rule once a
 * line. Each rule is read over the whole text, so a call broken over lines is found at the line it begins on.
 */
export function codeProblems(file: string, text: string): readonly string[] {
  const code = blankComments(text);
  const found = RULES.filter((rule) => rule.exceptIn !== file).flatMap((rule, order) => {
    const pattern = typeof rule.pattern === 'function' ? rule.pattern(file) : rule.pattern;
    return [...code.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].map((match) => ({
      line: lineAt(code, match.index),
      order,
      name: rule.name,
    }));
  });
  const sorted = found.toSorted((a, b) => a.line - b.line || a.order - b.order);
  return [...new Set(sorted.map(({ line, name }) => `${file}:${String(line)}: ${name}`))];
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

/** The application modules under `modules`, by name. */
const appDirsOf = (modules: string): readonly string[] =>
  readdirSync(modules)
    .filter((name) => name.startsWith('app_'))
    .toSorted((a, b) => a.localeCompare(b));

/** What each application module under `modules` lacks of what the guard reads, its `src` and its `static/app.css`. */
export function missingParts(modules: string): readonly string[] {
  return appDirsOf(modules).flatMap((name) =>
    ['src', join('static', 'app.css')]
      .filter((part) => !existsSync(join(modules, name, part)))
      .map((part) => `modules/${name}: no ${part}`),
  );
}

/** Each file in an application module's `static/` but its `app.css`, which the bundler would ship as it stands. */
export function strayStatic(modules: string): readonly string[] {
  return appDirsOf(modules).flatMap((name) => {
    const folder = join(modules, name, 'static');
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
      .filter((file) => file !== 'app.css')
      .toSorted((a, b) => a.localeCompare(b))
      .map((file) => `modules/${name}/static/${file}`);
  });
}

/** The application modules by their kind, as folder names: none is named here, so a new application is read at once. */
const appDirs = applicationModules(ROOT).map((dir) => relative('modules', dir));
const kitFiles = sources(join(ROOT, 'src', 'app-kit'));
const moduleFilesOf = (name: string): readonly string[] => sources(join(ROOT, 'modules', name, 'src'));
const moduleFiles = appDirs.flatMap(moduleFilesOf);
const read = (path: string): string => readFileSync(path, 'utf8');
const fixture = (name: string): string => read(join(FIXTURES, name));

describe('the apps guard over the tree (A51)', () => {
  it('reads the kit and every application module, as found: each one, its own sources, none left out', () => {
    expect(appDirs).not.toEqual([]);
    // The kind and the folder name agree, so that an application the guard would not read is no application.
    expect(appDirs).toEqual(appDirsOf(join(ROOT, 'modules')));
    expect(kitFiles.map((f) => relative(join(ROOT, 'src', 'app-kit'), f))).toEqual(
      expect.arrayContaining(['contract.ts', 'links.ts', 'svg.ts']),
    );
    appDirs.forEach((name) => {
      expect(moduleFilesOf(name).map((f) => relative(join(ROOT, 'modules', name, 'src'), f))).toContain('app.ts');
    });
    expect(new Set(moduleFiles.map((f) => relative(join(ROOT, 'modules'), f).split(sep)[0]))).toEqual(new Set(appDirs));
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

  it('finds every application module with its src/ and its static/app.css', () => {
    expect(missingParts(join(ROOT, 'modules'))).toEqual([]);
  });

  it('finds nothing in an application’s static/ but its app.css, which is all the guard reads there', () => {
    expect(strayStatic(join(ROOT, 'modules'))).toEqual([]);
  });
});

// The test-only applications (docs/plans/chat.md, step 12): each is a folder of tests/fixtures/apps with a module.json; the
// folder `guard` is this test's own fixtures, which are not one. Their pages sit two folders deeper than a module's, so the
// kit's path differs by two levels and by that alone.
const FIXTURE_APPS = join(ROOT, 'tests', 'fixtures', 'apps');
const testApps = readdirSync(FIXTURE_APPS)
  .filter((name) => existsSync(join(FIXTURE_APPS, name, 'module.json')))
  .toSorted((a, b) => a.localeCompare(b));
const testAppFiles = testApps.flatMap((name) => sources(join(FIXTURE_APPS, name, 'src')));
const KIT_FROM_A_FIXTURE = '../../../../../src/app-kit/';
const KIT_FROM_A_MODULE = '../../../src/app-kit/';

describe('the apps guard over the test-only applications (chat step 12a)', () => {
  it('reads the page of each test-only application', () => {
    // By hand, because the files read are what this block is about: a list derived from the folders would pass with one missing.
    expect(testApps).toEqual(['counter', 'notes']);
    expect(testAppFiles.map((f) => relative(ROOT, f))).toEqual([
      'tests/fixtures/apps/counter/src/app.ts',
      'tests/fixtures/apps/notes/src/app.ts',
    ]);
  });

  it('finds no banned use, and no import but the kit and their own files', () => {
    expect(testAppFiles.flatMap((f) => codeProblems(relative(ROOT, f), read(f)))).toEqual([]);
    expect(
      testAppFiles.flatMap((f) =>
        importProblems(relative(ROOT, f), read(f).replaceAll(KIT_FROM_A_FIXTURE, KIT_FROM_A_MODULE), false),
      ),
    ).toEqual([]);
  });

  it('finds every selector of each stylesheet inside .asha-app', () => {
    const paths = testApps.map((name) => join(FIXTURE_APPS, name, 'static', 'app.css'));
    expect(paths.flatMap((path) => cssProblems(relative(ROOT, path), read(path)))).toEqual([]);
  });

  it('would find a banned use planted in a page, and an import outside the kit', () => {
    const page = read(testAppFiles[0] ?? '');
    expect(codeProblems('page.ts', `${page}\nroot.innerHTML = text;\n`)).toEqual([
      `page.ts:${String(page.split('\n').length + 1)}: markup by property`,
    ]);
    const outside = page.replaceAll(KIT_FROM_A_FIXTURE, KIT_FROM_A_MODULE).replace('contract.js', '../shared/x.js');
    expect(importProblems('page.ts', outside, false)).toHaveLength(1);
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
      'banned.ts:28: an attribute off the list',
      'banned.ts:29: an attribute off the list',
      'banned.ts:30: style not by setProperty',
      'banned.ts:31: style not by setProperty',
      'banned.ts:32: a markup string',
      'banned.ts:33: console',
      'banned.ts:34: a timer',
      'banned.ts:35: a timer',
      'banned.ts:36: an object address',
      'banned.ts:37: an object address',
      'banned.ts:38: an attribute off the list',
      'banned.ts:42: an attribute off the list',
      'banned.ts:43: an attribute off the list',
      'banned.ts:44: an attribute off the list',
      'banned.ts:45: an attribute set another way',
      'banned.ts:46: an attribute set another way',
      'banned.ts:47: window.open',
      'banned.ts:48: window.open',
      'banned.ts:49: navigation by location',
      'banned.ts:50: navigation by location',
      'banned.ts:51: assignment to location',
      'banned.ts:52: an address property',
      'banned.ts:53: an address property',
      'banned.ts:54: an address property',
      'banned.ts:55: markup by a method',
      'banned.ts:56: markup by a method',
      'banned.ts:57: markup by a method',
      'banned.ts:58: an address in a style',
      'banned.ts:59: a loader by constructor',
      'banned.ts:60: a loader by constructor',
      'banned.ts:61: an element that loads',
      'banned.ts:62: an element that loads',
      'banned.ts:63: an SVG element made outside svg.ts',
      'banned.ts:64: an SVG element made outside svg.ts',
      'banned.ts:65: style not by setProperty',
      'banned.ts:66: an element that loads',
      'banned.ts:67: an address property',
      'banned.ts:68: navigation by location',
      'banned.ts:69: navigation by location',
      'banned.ts:70: a loader by constructor',
      'banned.ts:71: an address property',
      'banned.ts:72: an address or style key in an object',
      'banned.ts:73: an address or style key in an object',
      'banned.ts:74: an address or style key in an object',
      'banned.ts:75: an address or style key in an object',
    ]);
  });

  it('lets src/app-kit/links.ts alone set href, target and rel: every other rule holds there, and every other file is held to all', () => {
    const banned = fixture('banned.ts.txt');
    const found = (file: string): readonly string[] => codeProblems(file, banned).map((p) => p.slice(file.length));
    const linksOnly = found('banned.ts').filter((p) => !found('src/app-kit/links.ts').includes(p));
    // The `href` setAttribute call broken over lines, and nothing else: `.href =` and `src`, `style` and `on…` are no exception.
    expect(linksOnly).toEqual([':38: an attribute off the list']);
    expect(found('src/app-kit/links.ts')).toContain(':33: console');
    expect(found('src/app-kit/links.ts')).toContain(':25: an address property');
    expect(found('src/app-kit/links.ts')).toContain(':28: an attribute off the list');
    expect(found('src/app-kit/links.ts')).toContain(':29: an attribute off the list');
    [
      'modules/app_image_generation/src/links.ts',
      'modules/app_image_generation/src/app.ts',
      'src/app-kit/list.ts',
    ].forEach((file) => {
      expect(found(file)).toEqual(found('banned.ts'));
    });
  });

  it('lets src/app-kit/svg.ts alone make an SVG element and set the names of a drawing, and links.ts alone href, target and rel', () => {
    const set = (name: string): string => `node.setAttribute('${name}', value);`;
    const files = ['src/app-kit/svg.ts', 'src/app-kit/links.ts', 'modules/app_image_generation/src/icons.ts'] as const;
    const drawing = ['viewBox', 'width', 'height', 'fill', 'focusable', 'stroke', 'stroke-width', 'stroke-linecap'];
    const address = ['href', 'target', 'rel'];
    const found = (file: string, name: string): readonly string[] => codeProblems(file, set(name));
    expect(drawing.flatMap((name) => files.map((file) => [file, name, found(file, name).length] as const))).toEqual(
      drawing.flatMap((name) => files.map((file) => [file, name, file === 'src/app-kit/svg.ts' ? 0 : 1] as const)),
    );
    expect(address.flatMap((name) => files.map((file) => [file, name, found(file, name).length] as const))).toEqual(
      address.flatMap((name) => files.map((file) => [file, name, file === 'src/app-kit/links.ts' ? 0 : 1] as const)),
    );
    const make = "doc.createElementNS(ns, 'circle');";
    expect(codeProblems('src/app-kit/svg.ts', make)).toEqual([]);
    expect(codeProblems('src/app-kit/links.ts', make)).toEqual([
      'src/app-kit/links.ts:1: an SVG element made outside svg.ts',
    ]);
  });

  it('takes a name off the list only as a literal of exactly that name, in any quote, over any number of lines', () => {
    const accepted = [
      "node.setAttribute('role', 'list');",
      'node.setAttribute("aria-label", text);',
      'node.setAttribute(`data-state`, state);',
      "node.setAttribute(\n  'aria-valuenow',\n  String(n),\n);",
      "node.setAttribute('data-read', '');",
      "input.setAttribute('placeholder', hint); input.setAttribute('maxlength', limit);",
      "input.setAttribute('autocomplete', 'off'); input.setAttribute('spellcheck', 'false');",
      "node.setAttribute('hidden', ''); button.setAttribute('disabled', ''); input.setAttribute('value', text);",
      "label.setAttribute('for', id); node.setAttribute('lang', 'he'); input.setAttribute('inputmode', 'text');",
      "input.setAttribute('enterkeyhint', 'send');",
    ];
    const refused = [
      "node.setAttribute('roles', 'list');",
      "node.setAttribute('aria-', text);",
      "node.setAttribute('data-', text);",
      "node.setAttribute('ARIA-label', text);",
      "node.setAttribute('role' + x, text);",
      'node.setAttribute(`data-${name}`, text);',
      "node.setAttribute(['href'][0], text);",
      "node.setAttribute('style', text);",
      "node.setAttribute('onclick', text);",
      "node.setAttribute('xlink:href', text);",
      "node.setAttribute('ping', text);",
      "node.setAttribute('poster', text);",
      "node.setAttribute('content', text);",
      "node.setAttribute('data', text);",
      "node.setAttribute(\n  'href',\n  text,\n);",
    ];
    expect(accepted.flatMap((code) => codeProblems('a.ts', code))).toEqual([]);
    expect(refused.map((code) => codeProblems('a.ts', code))).toEqual(
      refused.map(() => ['a.ts:1: an attribute off the list']),
    );
  });

  it('reads comments as the compiler does: a // or a /* in a string, a template or a regular expression hides nothing', () => {
    const hidden = [
      "const s = 'a//b'; a.href = u;",
      "const t = '/*'; node.innerHTML = h; const u = '*/';",
      'const r = `x//${y}`; a.href = u;',
      'const q = "http://x"; win.open(address);',
      'const n = `${a}//${b}`; node.innerHTML = h;',
      'const e = /[//]/; node.innerHTML = h;',
      "const m = 'a\\'//'; node.innerHTML = h;",
    ];
    expect(hidden.map((code) => codeProblems('a.ts', code).length)).toEqual(hidden.map(() => 1));
  });

  it('blanks every comment: a line comment, a block comment over lines, a doc comment, one after code', () => {
    const commented = [
      '// a.href = u;',
      '/* node.innerHTML = h;',
      '   win.open(address); */',
      '/** @example node.outerHTML = h; */',
      'const ok = 1; // location = address;',
      "const s = 'a'; /* fetch('/x') */ const t = 2;",
    ].join('\n');
    expect(codeProblems('a.ts', commented)).toEqual([]);
    expect(blankComments(commented)).toHaveLength(commented.length);
    expect(blankComments(commented).split('\n')).toHaveLength(commented.split('\n').length);
    expect(blankComments("const s = 'a//b'; // gone")).toBe("const s = 'a//b';        ");
  });

  it('reads a call over the whole text, and names the line it begins on, once for each rule', () => {
    const broken = ['const a = 1;', 'win', '  .open(', '    address,', '  );', "win.open('x'); win.open('y');"].join(
      '\n',
    );
    expect(codeProblems('a.ts', broken)).toEqual(['a.ts:2: window.open', 'a.ts:6: window.open']);
  });

  it('names an application module whose static/ holds anything but app.css', () => {
    const modules = mkdtempSync(join(tmpdir(), 'asha-guard-'));
    try {
      mkdirSync(join(modules, 'app_a', 'static'), { recursive: true });
      mkdirSync(join(modules, 'app_b', 'static', 'deep'), { recursive: true });
      mkdirSync(join(modules, 'app_c'));
      mkdirSync(join(modules, 'not_an_app', 'static'), { recursive: true });
      writeFileSync(join(modules, 'app_a', 'static', 'app.css'), '.asha-app {}\n');
      writeFileSync(join(modules, 'app_b', 'static', 'app.css'), '.asha-app {}\n');
      writeFileSync(join(modules, 'app_b', 'static', 'extra.js'), 'x\n');
      writeFileSync(join(modules, 'app_b', 'static', 'logo.svg'), '<svg/>\n');
      writeFileSync(join(modules, 'not_an_app', 'static', 'x.js'), 'x\n');
      expect(strayStatic(modules)).toEqual([
        'modules/app_b/static/deep',
        'modules/app_b/static/extra.js',
        'modules/app_b/static/logo.svg',
      ]);
    } finally {
      rmSync(modules, { recursive: true, force: true });
    }
  });

  it('names an application module with no src/ or no static/app.css', () => {
    const modules = mkdtempSync(join(tmpdir(), 'asha-guard-'));
    try {
      for (const name of ['app_whole', 'app_no_css', 'app_no_src', 'not_an_app']) mkdirSync(join(modules, name));
      for (const name of ['app_whole', 'app_no_css']) mkdirSync(join(modules, name, 'src'));
      for (const name of ['app_whole', 'app_no_src']) mkdirSync(join(modules, name, 'static'));
      for (const name of ['app_whole', 'app_no_src'])
        writeFileSync(join(modules, name, 'static', 'app.css'), '.asha-app {}\n');
      expect(missingParts(modules)).toEqual(['modules/app_no_css: no static/app.css', 'modules/app_no_src: no src']);
    } finally {
      rmSync(modules, { recursive: true, force: true });
    }
  });

  it('passes what the page does do: setProperty, a hash, an image made by createElement, a comparison of an address, a listed attribute', () => {
    const allowed = [
      "node.style.setProperty('--c', colour);",
      "win.location.hash = '#run';",
      "const image = doc.createElement('img');",
      "if (a < b) node.textContent = 'x < y';",
      "if (link.href === address || link['src'] !== address) return;",
      // A key `src` is refused (the website's object-key rule); `srcs` is no address.
      "const hrefs = { srcs: 1 }; hrefs.srcs = 2; node.hrefLang = 'en';",
      'words.open(item); viewer.open(item); const url = new URL(address, base);',
      "node.setAttribute('aria-label', text); node.setAttribute('data-state', 'open');",
      "const anchor = doc.createElement('a'); const label = doc.createElement('label');",
      "if (location.hash === '#run' && win.location.search.length === 0) go();",
      'const sound = new AudioContext(); const refetch = prefetched(address);',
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
