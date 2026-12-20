// The apps guard's check of an application's stylesheet (docs/plans/archive/applications.md, Version 1, R73, A51), kept in a
// helper of its own so that the guard's test and any application's own stylesheet test run it without running the guard's
// test again: every selector begins `.asha-app`, a keyframes rule is plain steps named `asha-…`, no at-rule but `@media`,
// `@container` and `@keyframes`, no function that loads an address, no backslash. Comments and strings are read as a
// browser reads them.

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
