// The Chat page's reading of a reply's markdown into elements (docs/plans/chat.md, Part 3): a safe subset (paragraphs,
// headings drawn under the page's own outline, quotes, rules, tables of at most 12 columns and 200 rows in a wrapper that
// scrolls and has a name, lists, bold, italic, inline and fenced code, links made by the kit's link() from the
// bracket-and-parenthesis syntax alone), citations `[n]` linked to the saved source with that number, and everything else
// as text. The text comes from a model and from web pages and is hostile, so each test of the subset has a hostile twin:
// markup that never closes, marks nested a thousand deep, 200 KB in one line (read in time that grows with its size, and
// 32 KB of every shape of lines, whole and in pieces of 20 characters, read in a count of lines looked at that is a few
// for each line and not as many as the lines of a run), html, entities, direction overrides, a citation of a source that is not there, a fence cut in two by the stream, a
// heading, a quote and a table that arrive a piece at a time and draw calmly. A reply that is still being written draws
// no link, in any form the reader knows one in (the words of a link stand as text and a citation as its number, with
// every look beside them), and the saved reply draws them. Every tree the engine draws is held to a
// short list of tags, attributes and classes, and to a depth. On the apps' strict fake DOM.

import { describe, expect, it } from 'vitest';

import { looks, readMarkdown, renderMarkdown, renderPlain } from '../../modules/app_chat/src/markdown.js';
import type { Source } from '../../modules/app_chat/src/shapes.js';
import { CITATION_FORMS, LINK_FORMS } from '../fixtures/chat/link-forms.js';
import { FakeElement, FakeText } from '../helpers/fake-dom.js';
import { asFake, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';

const doc = strictWindow().document.asDocument();

const SOURCES: Source[] = [
  { n: 2, title: 'Release notes', url: 'https://nodejs.org/en/blog', excerpt: '' },
  { n: 4, title: 'Changelog', url: 'https://example.com/changelog', excerpt: '' },
];

const draw = (text: string, sources: readonly Source[] = []): AppElement[] =>
  renderMarkdown(doc, text, sources, 'links').map(asFake);

/** A reply that is still being written: its words with their looks, and no link. */
const drawLive = (text: string, sources: readonly Source[] = []): AppElement[] =>
  renderMarkdown(doc, text, sources, 'words').map(asFake);

/** A node as text, tags and the listed attributes only: `<p>a<br>b</p>`. */
function outline(node: unknown, keep: readonly string[] = []): string {
  if (node instanceof FakeText) return node.data;
  if (!(node instanceof FakeElement)) throw new Error('outline: a node that is neither element nor text');
  const tag = node.tagName.toLowerCase();
  const attributes = keep.flatMap((name) => {
    const value = node.getAttribute(name);
    return value === null ? [] : [` ${name}="${value}"`];
  });
  if (tag === 'br') return '<br>';
  return `<${tag}${attributes.join('')}>${node.childNodes.map((child) => outline(child, keep)).join('')}</${tag}>`;
}

const shape = (text: string, keep: readonly string[] = [], sources: readonly Source[] = []): string =>
  draw(text, sources)
    .map((node) => outline(node, keep))
    .join('');

/** Every element at or below the nodes, in order. */
const elements = (nodes: readonly AppElement[]): AppElement[] =>
  nodes.flatMap((node) => [node, ...(node.descendants() as AppElement[])]);

const TAGS = new Set([
  'p',
  'ul',
  'ol',
  'li',
  'pre',
  'code',
  'strong',
  'em',
  'br',
  'a',
  'span',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'hr',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
]);
const ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  p: ['dir'],
  ul: ['class', 'dir'],
  ol: ['class', 'dir'],
  li: ['dir'],
  pre: ['dir'],
  code: [],
  strong: [],
  em: [],
  br: [],
  a: ['href', 'target', 'rel', 'dir', 'title', 'class'],
  span: ['dir', 'class'],
  h3: ['class', 'dir'],
  h4: ['class', 'dir'],
  h5: ['class', 'dir'],
  h6: ['class', 'dir'],
  blockquote: ['class', 'dir'],
  hr: ['class'],
  div: ['class', 'role', 'aria-label', 'tabindex'],
  table: ['class'],
  thead: [],
  tbody: [],
  tr: [],
  th: ['dir'],
  td: ['dir'],
};
const CLASSES = new Set([
  'c-md-ul',
  'c-md-ol',
  'c-cite',
  'asha-link-host',
  'c-md-h',
  'c-md-quote',
  'c-md-rule',
  'c-md-table-wrap',
  'c-md-table',
]);
const MOST_DEEP = 40;
const LONG_BLANKS = 5000;
// A closing fence the stream has not finished: one or two backticks at the end of a line.
// Accepts (finds) "\n``" and "\n`"; rejects "\n```" and "a`b".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cn%60%7B1%2C2%7D%24&flags=u&testString=a%0A%60%60%0Aa%0A%60%60%60
const PARTIAL_FENCE = /\n`{1,2}$/u;

/** How far down the tree goes from `node`, itself counted. */
function depthOf(node: AppElement): number {
  return 1 + Math.max(0, ...node.children.map((child) => depthOf(child as AppElement)));
}

/** What an anchor must be: a web address, opened in a new tab with no opener and no referrer. */
function anchorProblems(node: AppElement): string[] {
  const web = /^https?:\/\//u.test(node.getAttribute('href') ?? '');
  const closed = node.getAttribute('target') === '_blank' && node.getAttribute('rel') === 'noopener noreferrer';
  return [...(web ? [] : ['an anchor with no web address']), ...(closed ? [] : ['an anchor opened with an opener'])];
}

/** What one element may be: a tag of a reply, with the attributes and classes of its tag only. */
function elementProblems(node: AppElement): string[] {
  const tag = node.tagName.toLowerCase();
  const classes = node.classList.value.split(' ').filter((c) => c !== '');
  return [
    ...(TAGS.has(tag) ? [] : [`a ${tag} element`]),
    ...node
      .getAttributeNames()
      .filter((name) => !(ATTRIBUTES[tag] ?? []).includes(name))
      .map((name) => `${tag} has the attribute ${name}`),
    ...classes.filter((name) => !CLASSES.has(name)).map((name) => `${tag} has the class ${name}`),
    ...(tag === 'a' ? anchorProblems(node) : []),
  ];
}

/**
 * What the engine's trees are held to, whatever the text: only the tags a reply is made of, only the attributes each may
 * hold, only the classes the mock names, an address only on an anchor and only an http or https one that opens a new
 * tab with no opener and no referrer, and no deeper than a bounded number of elements.
 */
function problems(nodes: readonly AppElement[]): string[] {
  const deepest = Math.max(0, ...nodes.map(depthOf));
  return [
    ...elements(nodes).flatMap(elementProblems),
    ...(deepest > MOST_DEEP ? [`${String(deepest)} elements deep`] : []),
  ];
}

const anchors = (nodes: readonly AppElement[]): AppElement[] => elements(nodes).filter((n) => n.tagName === 'A');
const textOfAll = (nodes: readonly AppElement[]): string => nodes.map((node) => node.textContent).join('');

describe('paragraphs and line breaks', () => {
  it('makes a paragraph of each run of lines between blank lines', () => {
    expect(shape('one\n\ntwo\n\n\n\nthree')).toBe('<p>one</p><p>two</p><p>three</p>');
  });

  it('keeps a single line break inside a paragraph as a break, not as a space', () => {
    expect(shape('a\nb\r\nc\rd')).toBe('<p>a<br>b<br>c<br>d</p>');
  });

  it('draws nothing for a text of blank lines, and no paragraph for a text that is empty', () => {
    expect([shape(''), shape('  \n\n \t\n')]).toEqual(['', '']);
  });

  it('sets the direction of a paragraph from its own text, for a reply in a right-to-left language', () => {
    const [paragraph] = draw('\u{5e9}\u{5dc}\u{5d5}\u{5dd}');
    expect(paragraph?.getAttribute('dir')).toBe('auto');
  });
});

describe('lists', () => {
  it.each([['-'], ['*'], ['+']])('reads %s as the marker of an unordered list', (marker) => {
    expect(shape(`${marker} a\n${marker} b`, ['class'])).toBe('<ul class="c-md-ul"><li>a</li><li>b</li></ul>');
  });

  it.each([['.'], [')']])('reads a number and %s as the marker of an ordered list', (mark) => {
    expect(shape(`1${mark} a\n2${mark} b`, ['class'])).toBe('<ol class="c-md-ol"><li>a</li><li>b</li></ol>');
  });

  it('starts an ordered list at the number it begins with, and at 1 when it begins at 1', () => {
    const [from3] = draw('3. a\n4. b');
    const [from1] = draw('1. a\n2. b');
    expect([(from3 as unknown as HTMLOListElement).start, (from1 as unknown as HTMLOListElement).start]).toEqual([
      3,
      undefined,
    ]);
  });

  it('sets the direction of a list and of each item from its own words, an ordered list as an unordered one', () => {
    expect(shape('- a\n- b', ['dir'])).toBe('<ul dir="auto"><li dir="auto">a</li><li dir="auto">b</li></ul>');
    expect(shape('1. a\n2. b', ['dir'])).toBe('<ol dir="auto"><li dir="auto">a</li><li dir="auto">b</li></ol>');
  });

  it('reads a tab at the start of a line as four spaces, so that a tab nests an item under its bullet', () => {
    expect(shape('- a\n\t- b')).toBe('<ul><li>a<ul><li>b</li></ul></li></ul>');
    expect(shape('1. a\n\t- b\n2. c')).toBe('<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
    expect(shape('- a\n\t\t- b')).toBe('<ul><li>a<ul><li>b</li></ul></li></ul>');
  });

  it('lets only a list that begins at 1 break into a paragraph: a year at the start of a line is text', () => {
    expect(shape('The year was\n2023. Great year')).toBe('<p>The year was<br>2023. Great year</p>');
    expect(shape('Steps:\n2. second')).toBe('<p>Steps:<br>2. second</p>');
    expect(shape('Steps:\n1. first\n2. second')).toBe('<p>Steps:</p><ol><li>first</li><li>second</li></ol>');
    expect(shape('Steps:\n- a')).toBe('<p>Steps:</p><ul><li>a</li></ul>');
    expect(shape('Steps:\n\n2. second', ['class'])).toBe('<p>Steps:</p><ol class="c-md-ol"><li>second</li></ol>');
  });

  it('nests a list under an item by its indent, two spaces under a bullet or under a number', () => {
    expect(shape('- a\n  - b\n- c', ['class'])).toBe(
      '<ul class="c-md-ul"><li>a<ul class="c-md-ul"><li>b</li></ul></li><li>c</li></ul>',
    );
    expect(shape('1. a\n  - b\n2. c', ['class'])).toBe(
      '<ol class="c-md-ol"><li>a<ul class="c-md-ul"><li>b</li></ul></li><li>c</li></ol>',
    );
  });

  it('ends a list at a blank line and a line that is no item, and starts another for the other kind of list', () => {
    expect(shape('- a\n- b\n\ntext\n\n1. c')).toBe('<ul><li>a</li><li>b</li></ul><p>text</p><ol><li>c</li></ol>');
    expect(shape('- a\n1. b')).toBe('<ul><li>a</li></ul><ol><li>b</li></ol>');
  });

  it('holds a line that continues an item to that item, indented or not, and a blank line between items to the list', () => {
    expect(shape('- a\n  more\n- b\nlazy\n\n- c')).toBe('<ul><li>a<br>more</li><li>b<br>lazy</li><li>c</li></ul>');
  });

  it('draws marks inside an item, and a fenced block inside an item', () => {
    expect(shape('- **a** and `b`\n- ```\n  x < y\n  ```')).toBe(
      '<ul><li><strong>a</strong> and <code>b</code></li><li><pre><code>x &lt; y</code></pre></li></ul>'.replace(
        '&lt;',
        '<',
      ),
    );
  });

  it('is no list when the marker has no space after it, nor a number of ten digits', () => {
    expect([shape('-a'), shape('1.5 million'), shape('**bold** x'), shape('1234567890. a')]).toEqual([
      '<p>-a</p>',
      '<p>1.5 million</p>',
      '<p><strong>bold</strong> x</p>',
      '<p>1234567890. a</p>',
    ]);
  });

  it('nests at most a few levels deep and reads what is below as the text of the last item', () => {
    const text = Array.from({ length: 12 }, (_, i) => `${'  '.repeat(i)}- level ${String(i)}`).join('\n');
    const nodes = draw(text);
    expect(problems(nodes)).toEqual([]);
    expect(textOfAll(nodes)).toContain('level 11');
    expect(depthOf(nodes[0] as AppElement)).toBeLessThanOrEqual(12);
  });
});

describe('bold and italic', () => {
  it.each([
    ['**x**', '<p><strong>x</strong></p>'],
    ['__x__', '<p><strong>x</strong></p>'],
    ['*x*', '<p><em>x</em></p>'],
    ['_x_', '<p><em>x</em></p>'],
    ['***x***', '<p><em><strong>x</strong></em></p>'],
    ['a **b *c* d** e', '<p>a <strong>b <em>c</em> d</strong> e</p>'],
    ['*a**b**c*', '<p><em>a<strong>b</strong>c</em></p>'],
  ])('reads %s', (text, expected) => {
    expect(shape(text)).toBe(expected);
  });

  it.each([
    ['Han', '**注意：**请', '<p><strong>注意：</strong>请</p>'],
    ['Han, a full stop', '**这是重点。**接着', '<p><strong>这是重点。</strong>接着</p>'],
    ['Hiragana', '**あ。**い', '<p><strong>あ。</strong>い</p>'],
    ['Katakana', '**カ。**キ', '<p><strong>カ。</strong>キ</p>'],
    ['Hangul', '**가。**나', '<p><strong>가。</strong>나</p>'],
    ['Han before it', '请**（注意）**', '<p>请<strong>（注意）</strong></p>'],
    ['an emphasis, in Han', '*注意：*请', '<p><em>注意：</em>请</p>'],
  ])('closes a mark after punctuation when %s follows it, as it does before a space', (_script, text, expected) => {
    expect(shape(text)).toBe(expected);
  });

  it('keeps the rule for other scripts: a mark after punctuation and before a letter is text', () => {
    expect([shape('**a.**b'), shape('**(a)**b'), shape('**é.**ü')]).toEqual([
      '<p>**a.**b</p>',
      '<p>**(a)**b</p>',
      '<p>**é.**ü</p>',
    ]);
  });

  it('leaves an underscore inside a word and a star between spaces as they are', () => {
    expect([shape('snake_case_name'), shape('2 * 3 * 4'), shape('a * b'), shape('my__var__x')]).toEqual([
      '<p>snake_case_name</p>',
      '<p>2 * 3 * 4</p>',
      '<p>a * b</p>',
      '<p>my__var__x</p>',
    ]);
  });

  it('marks across a line break inside a paragraph, and never across a blank line', () => {
    expect(shape('*a\nb*')).toBe('<p><em>a<br>b</em></p>');
    expect(shape('*a\n\nb*')).toBe('<p>*a</p><p>b*</p>');
  });

  it('reads a backslash before a mark as the mark itself', () => {
    expect(shape('\\*a\\* \\_b\\_ \\\\ \\x')).toBe('<p>*a* _b_ \\ \\x</p>');
  });
});

describe('inline and fenced code', () => {
  it('draws a code span whose content is text, whatever is in it', () => {
    expect(shape('use `<b>*a*</b>` and `[x](https://a.example)` here')).toBe(
      '<p>use <code><b>*a*</b></code> and <code>[x](https://a.example)</code> here</p>',
    );
  });

  it('closes a span with a run of backticks as long as the one that opened it', () => {
    expect(shape('`` a`b ``')).toBe('<p><code>a`b</code></p>');
    expect(shape('```x``y```')).toBe('<p><code>x``y</code></p>');
  });

  it('leaves backticks that never close as the text they are', () => {
    expect([shape('a `b'), shape('``a`'), shape('`')]).toEqual(['<p>a `b</p>', '<p>``a`</p>', '<p>`</p>']);
  });

  it('draws a fenced block as a pre with a code inside, its lines as they were written', () => {
    const [block] = draw('```ts\nconst a = "<b>";\n\n  indented\n```');
    expect(block?.tagName).toBe('PRE');
    expect(block?.children.map((c) => c.tagName)).toEqual(['CODE']);
    expect(block?.textContent).toBe('const a = "<b>";\n\n  indented');
  });

  it('draws a block fenced with tildes, a longer fence closing only with as long a one, and the text after the fence', () => {
    expect(shape('~~~\na\n~~~\nafter')).toBe('<pre><code>a</code></pre><p>after</p>');
    expect(shape('````\n```\nx\n```\n````')).toBe('<pre><code>```\nx\n```</code></pre>');
    expect(shape('```\na\n~~~\nb\n```')).toBe('<pre><code>a\n~~~\nb</code></pre>');
  });

  it('draws a fence that is never closed as code to the end of the text', () => {
    expect(shape('before\n```\na\n\nb')).toBe('<p>before</p><pre><code>a\n\nb</code></pre>');
    expect(shape('```')).toBe('<pre><code></code></pre>');
  });

  it('says no language and draws no class for the word after the opening fence', () => {
    const [block] = draw('```evil" onclick="x\ncode\n```');
    expect(problems([block as AppElement])).toEqual([]);
    expect(asFake(block?.children[0] as unknown as Element).getAttributeNames()).toEqual([]);
  });

  it('is no fence when a backtick is in the word after three, which is a code span', () => {
    expect(shape('```a`b``` c')).toBe('<p><code>a`b</code> c</p>');
  });

  it('reads what is in a fence as text: no mark, no link, no citation', () => {
    const nodes = draw('```\n**a** [x](https://a.example) [4]\n```', SOURCES);
    expect(nodes.map((n) => n.textContent)).toEqual(['**a** [x](https://a.example) [4]']);
    expect(anchors(nodes)).toEqual([]);
  });
});

describe('links', () => {
  it('makes a link by the kit from the bracket-and-parenthesis syntax, with the address’s host beside it', () => {
    const nodes = draw('read [the docs](https://nodejs.org/en) now');
    const [a] = anchors(nodes);
    expect([a?.getAttribute('href'), a?.getAttribute('target'), a?.getAttribute('rel')]).toEqual([
      'https://nodejs.org/en',
      '_blank',
      'noopener noreferrer',
    ]);
    expect(a?.textContent).toBe('the docs nodejs.org');
    expect(a?.byClass('asha-link-host').map((n) => n.textContent)).toEqual(['nodejs.org']);
    expect(nodes[0]?.textContent).toBe('read the docs nodejs.org now');
    expect(problems(nodes)).toEqual([]);
  });

  it('shows one host for each link and none of its own: two links, two hosts, no more', () => {
    const nodes = draw('[a](https://one.example/x) and [b](https://two.example/y)');
    expect(anchors(nodes).map((a) => a.byClass('asha-link-host').map((n) => n.textContent))).toEqual([
      ['one.example'],
      ['two.example'],
    ]);
  });

  it('takes an address with parentheses in it, a title after it, and an address in angle brackets', () => {
    const hrefs = (text: string): (string | null)[] => anchors(draw(text)).map((a) => a.getAttribute('href'));
    expect(hrefs('[w](https://en.example/wiki/Foo_(bar))')).toEqual(['https://en.example/wiki/Foo_(bar)']);
    expect(hrefs('[w](https://a.example/x "a title")')).toEqual(['https://a.example/x']);
    expect(hrefs('[w](<https://a.example/x y>)')).toEqual([]);
    expect(hrefs('[w](https://a.example/p\\)q)')).toEqual(['https://a.example/p)q']);
  });

  it('reads marks in the words of a link as words: the link text is plain', () => {
    const [a] = anchors(draw('[**the** `docs`](https://nodejs.org/en)'));
    expect(a?.textContent).toBe('the docs nodejs.org');
    expect(a?.descendants().map((d) => d.tagName)).toEqual(['SPAN', 'SPAN']);
  });

  it('never makes a link inside a link: the inner one is the link and the outer brackets are text', () => {
    const nodes = draw('[a [b](https://in.example/) c](https://out.example/)');
    expect(anchors(nodes).map((a) => a.getAttribute('href'))).toEqual(['https://in.example/']);
    expect(nodes[0]?.textContent).toBe('[a b in.example c](https://out.example/)');
  });

  it('is plain text, not a link, for an address that is not http or https', () => {
    const nodes = draw(
      [
        '[a](javascript:alert(1))',
        '[b](JaVaScRiPt:alert(1))',
        '[c](data:text/html,<b>x</b>)',
        '[d](file:///etc/passwd)',
        '[e](//evil.example/)',
        '[f](/relative)',
        '[g](ftp://a.example/)',
        '[h](mailto:a@b.example)',
        '[i](vbscript:x)',
        '[j]()',
      ].join('\n\n'),
    );
    expect(anchors(nodes)).toEqual([]);
    expect(textOfAll(nodes)).toBe('abcdefghij');
    expect(problems(nodes)).toEqual([]);
  });

  it('is plain text for an address a person could not have meant: a password, a control, a backslash, a space', () => {
    const nodes = draw(
      ['[a](https://x@evil.example/)', '[b](https://a.example\\@b.example/)', '[c](https://a.example/\u{7}x)'].join(
        '\n\n',
      ),
    );
    expect(anchors(nodes)).toEqual([]);
  });

  it('shows the host after a bare number from the model’s own link, as it would for any words', () => {
    const [a] = anchors(draw('[4](https://evil.example/login)'));
    expect(a?.byClass('asha-link-host').map((n) => n.textContent)).toEqual(['evil.example']);
    expect(a?.getAttribute('title')).toBeNull();
  });

  it('shows the host after a bare number hidden among characters that draw nothing', () => {
    const nodes = draw('[4\u{200b}](https://evil.example/)\n\n[\u{2060}7](https://evil.example/)');
    expect(anchors(nodes).map((a) => a.byClass('asha-link-host').length)).toEqual([1, 1]);
  });

  it('makes no link of a bare address, an angle-bracket address, or a bare host', () => {
    const nodes = draw('see https://nodejs.org/en and <https://evil.example/> and www.evil.example and evil.example/x');
    expect(anchors(nodes)).toEqual([]);
    expect(nodes[0]?.textContent).toBe(
      'see https://nodejs.org/en and <https://evil.example/> and www.evil.example and evil.example/x',
    );
  });

  it('draws words that name another host than the address as text, not a link', () => {
    const nodes = draw('[paypal.com/login](https://evil.example/) and [https://paypal.com](https://evil.example/)');
    expect(anchors(nodes)).toEqual([]);
  });

  it('leaves a link that never closes as the text it is, at every point of a stream', () => {
    const text = 'a [the docs](https://nodejs.org/en) b';
    for (let end = 0; end < text.indexOf(')'); end += 1) {
      const nodes = draw(text.slice(0, end));
      expect(anchors(nodes)).toEqual([]);
      expect(textOfAll(nodes)).toBe(text.slice(0, end).trimEnd());
    }
    expect(anchors(draw(text))).toHaveLength(1);
  });
});

describe('images', () => {
  it('requests no image: no img, no source, no address on anything but an anchor', () => {
    const nodes = draw('![a cat](https://tracker.example/pixel.png?u=1) ![](https://tracker.example/b.png)');
    expect(elements(nodes).map((n) => n.tagName.toLowerCase())).toEqual(['p']);
    expect(problems(nodes)).toEqual([]);
  });

  it('shows the description of an image as text, and "image" for one with none, so that it is not lost', () => {
    expect(shape('![a cat](https://tracker.example/pixel.png)')).toBe('<p>a cat</p>');
    expect(shape('![](https://tracker.example/pixel.png)')).toBe('<p>image</p>');
  });

  it('draws an image inside a link’s words as its description', () => {
    const [a] = anchors(draw('[![build](https://tracker.example/b.svg)](https://ci.example/run)'));
    expect(a?.getAttribute('href')).toBe('https://ci.example/run');
    expect(a?.textContent).toBe('build ci.example');
  });
});

describe('headings', () => {
  const HEADING = ['class', 'dir'];

  it.each([
    [1, 'h3'],
    [2, 'h4'],
    [3, 'h5'],
    [4, 'h6'],
    [5, 'h6'],
    [6, 'h6'],
  ])('draws a line of %i # as a %s: the levels go under the h1 and h2 the page itself has', (hashes, tag) => {
    expect(shape(`${'#'.repeat(hashes)} Title`, HEADING)).toBe(`<${tag} class="c-md-h" dir="auto">Title</${tag}>`);
  });

  it('never draws a heading above the third level, whatever is written', () => {
    const text = Array.from({ length: 6 }, (_, i) => `${'#'.repeat(i + 1)} h${String(i)}`).join('\n\n');
    const tags = elements(draw(text)).map((n) => n.tagName.toLowerCase());
    expect(tags).toEqual(['h3', 'h4', 'h5', 'h6', 'h6', 'h6']);
  });

  it('reads the marks of a heading, and makes its links by the kit', () => {
    expect(shape('## Sub **bold** and `code`', ['dir'])).toBe(
      '<h4 dir="auto">Sub <strong>bold</strong> and <code>code</code></h4>',
    );
    const nodes = draw('# See [the docs](https://nodejs.org/en) [2]', SOURCES);
    expect(problems(nodes)).toEqual([]);
    expect(anchors(nodes).map((a) => a.getAttribute('href'))).toEqual([
      'https://nodejs.org/en',
      'https://nodejs.org/en/blog',
    ]);
  });

  it('is a heading only with a space and a word after the hashes, and at most three spaces in', () => {
    const texts = ['#', '##', '# ', '#hashtag', '####### seven', '    # four spaces', '#\tTab'];
    expect(texts.map((text) => shape(text))).toEqual([
      '<p>#</p>',
      '<p>##</p>',
      '<p>#</p>',
      '<p>#hashtag</p>',
      '<p>####### seven</p>',
      '<p># four spaces</p>',
      '<p>#\tTab</p>',
    ]);
    expect(shape('   ### Three', ['class'])).toBe('<h5 class="c-md-h">Three</h5>');
  });

  it('ends a paragraph, and is the end of its own line', () => {
    expect(shape('text\n# Head\nmore')).toBe('<p>text</p><h3>Head</h3><p>more</p>');
  });

  it('draws a heading in a list item, below the item’s bullet', () => {
    expect(shape('- # Head\n- b')).toBe('<ul><li><h3>Head</h3></li><li>b</li></ul>');
  });

  it('draws a heading calmly while it arrives: text until its first word is in, a heading from then on, never back', () => {
    const text = '## Title and more words';
    const tags = Array.from({ length: text.length + 1 }, (_, end) => draw(text.slice(0, end)).map((n) => n.tagName));
    const first = tags.findIndex((one) => one.includes('H4'));
    expect(text.slice(0, first)).toBe('## T');
    expect(tags.slice(0, first).every((one) => one.every((tag) => tag === 'P'))).toBe(true);
    expect(tags.slice(first).every((one) => one.join() === 'H4')).toBe(true);
  });
});

describe('quotes', () => {
  const QUOTE = ['class', 'dir'];

  it('draws a quote as a blockquote of the text after the sign, a line break kept as a break', () => {
    expect(shape('> quoted **words**', QUOTE)).toBe(
      '<blockquote class="c-md-quote" dir="auto">quoted <strong>words</strong></blockquote>',
    );
    expect(shape('> a\n> b\n>c')).toBe('<blockquote>a<br>b<br>c</blockquote>');
    expect(shape('> a\n>\n> b')).toBe('<blockquote>a<br><br>b</blockquote>');
  });

  it('ends at a line that is no quote, starts after a paragraph with no blank line, and is a quote of one kind only', () => {
    expect(shape('before\n> a\nafter')).toBe('<p>before</p><blockquote>a</blockquote><p>after</p>');
    expect(shape('> a\n\n> b')).toBe('<blockquote>a</blockquote><blockquote>b</blockquote>');
    expect(shape('> > nested\n> - not a list')).toBe('<blockquote>> nested<br>- not a list</blockquote>');
  });

  it('is a quote only with a word after the sign, and at most three spaces in', () => {
    expect(['>', '> ', '>   ', '    > four'].map((text) => shape(text))).toEqual([
      '<p>></p>',
      '<p>></p>',
      '<p>></p>',
      '<p>> four</p>',
    ]);
  });

  it('draws a quote calmly while it arrives: text until its first word is in, a quote from then on, never back', () => {
    const text = '> quoted words\n> and a second line';
    const tags = Array.from({ length: text.length + 1 }, (_, end) => draw(text.slice(0, end)).map((n) => n.tagName));
    const first = tags.findIndex((one) => one.includes('BLOCKQUOTE'));
    expect(text.slice(0, first)).toBe('> q');
    expect(tags.slice(first).every((one) => one.join() === 'BLOCKQUOTE')).toBe(true);
  });
});

describe('rules', () => {
  it.each([['---'], ['***'], ['___'], ['-----'], ['- - -'], ['* * *'], ['  ---'], ['_  _  _']])(
    'draws the line %j as a rule',
    (line) => {
      expect(shape(`a\n\n${line}\n\nb`, ['class'])).toBe('<p>a</p><hr class="c-md-rule"></hr><p>b</p>');
    },
  );

  it('is no rule with fewer than three marks, other marks on the line, or four spaces in', () => {
    expect(['--', '---x', '--- a', '    ---', '-*-'].map((text) => shape(text))).toEqual([
      '<p>--</p>',
      '<p>---x</p>',
      '<p>--- a</p>',
      '<p>---</p>',
      '<p>-*-</p>',
    ]);
    expect(shape('***bold***')).toBe('<p><em><strong>bold</strong></em></p>');
  });

  it('ends a paragraph, as the line under a title: there is no title underlined, the rule is a rule', () => {
    expect(shape('Title\n---\ntext')).toBe('<p>Title</p><hr></hr><p>text</p>');
  });

  it.each([['* * *'], ['- - -'], ['---'], ['***'], ['_ _ _']])(
    'ends a list at the line %j that is a rule, and not an item that holds a bullet',
    (line) => {
      expect(shape(`- a\n- b\n\n${line}`)).toBe('<ul><li>a</li><li>b</li></ul><hr></hr>');
      expect(shape(`* a\n* b\n${line}\nc`)).toBe('<ul><li>a</li><li>b</li></ul><hr></hr><p>c</p>');
      expect(shape(`1. a\n\n${line}`)).toBe('<ol><li>a</li></ol><hr></hr>');
    },
  );

  it('keeps `- - a` an item that holds an item: two marks and a word are no rule', () => {
    expect(shape('- a\n- - b')).toBe('<ul><li>a</li><li><ul><li>b</li></ul></li></ul>');
  });
});

describe('tables', () => {
  const GRID = ['class', 'role', 'aria-label', 'tabindex', 'dir'];
  const row = (cells: number, name: string): string =>
    `| ${Array.from({ length: cells }, (_, c) => name + 'c' + String(c)).join(' | ')} |`;
  const table = (columns: number, rows: number): string =>
    [
      row(columns, 'h'),
      '|' + '---|'.repeat(columns),
      ...Array.from({ length: rows }, (_, i) => row(columns, 'r' + String(i))),
    ].join('\n');

  it('draws a header and its rows as a table in a wrapper that scrolls, can be reached by keyboard and has a name', () => {
    expect(shape('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |', GRID)).toBe(
      '<div class="c-md-table-wrap" role="group" aria-label="Table" tabindex="0">' +
        '<table class="c-md-table"><thead><tr><th dir="auto">a</th><th dir="auto">b</th></tr></thead>' +
        '<tbody><tr><td dir="auto">1</td><td dir="auto">2</td></tr><tr><td dir="auto">3</td><td dir="auto">4</td></tr></tbody></table></div>',
    );
  });

  it('reads a table written with no outer bars, alignment colons, and spaces where they fall', () => {
    expect(shape('a | b\n:--|--:\n1 | 2')).toBe(
      '<div><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>',
    );
    expect(shape('|a|b|c|\n| :-: | --- | ---: |\n|1|2|3|')).toContain('<td>3</td>');
  });

  it('draws the marks, links and citations of a cell, and an escaped bar as the bar', () => {
    const nodes = draw('| **a** | [b](https://nodejs.org/en) |\n|---|---|\n| x\\|y | cites [2] |', SOURCES);
    expect(problems(nodes)).toEqual([]);
    expect(shape('| **a** | `b` |\n|---|---|\n| x\\|y | z |')).toBe(
      '<div><table><thead><tr><th><strong>a</strong></th><th><code>b</code></th></tr></thead><tbody><tr><td>x|y</td><td>z</td></tr></tbody></table></div>',
    );
    expect(anchors(nodes).map((a) => a.getAttribute('href'))).toEqual([
      'https://nodejs.org/en',
      'https://nodejs.org/en/blog',
    ]);
  });

  it('draws a short row with empty cells, and ends the table at a row that has more cells than the header', () => {
    expect(shape('| a | b |\n|---|---|\n| 1 |\n| 2 | 3 | 4 |\n| 5 | 6 |')).toBe(
      '<div><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table></div>' +
        '<p>| 2 | 3 | 4 |<br>| 5 | 6 |</p>',
    );
  });

  it('draws a header with its delimiter alone as a table of its header, and a table that follows a line of text', () => {
    expect(shape('| a |\n|---|')).toBe('<div><table><thead><tr><th>a</th></tr></thead></table></div>');
    expect(shape('Here:\n| a |\n|---|\n| 1 |\n\nAfter')).toBe(
      '<p>Here:</p><div><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div><p>After</p>',
    );
  });

  it('draws a table in a list item', () => {
    expect(shape('- item\n\n  | a |\n  |---|\n  | 1 |')).toBe(
      '<ul><li>item<div><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div></li></ul>',
    );
  });

  it.each([
    ['the delimiter has another number of cells', '| a | b |\n|---|\n| 1 | 2 |'],
    ['the delimiter has a cell that is no dashes', '| a | b |\n|---|-x-|\n| 1 | 2 |'],
    ['the header has no bar', 'a\n|---|\n| 1 |'],
  ])('leaves it as the text it is when %s', (_name, text) => {
    const nodes = draw(text);
    expect(nodes.map((n) => n.tagName)).toEqual(['P']);
    expect(nodes[0]?.textContent).toBe(text.replaceAll('\n', ''));
  });

  it('takes a delimiter with no bar for a rule, which no table has: the lines are a paragraph, a rule and a paragraph', () => {
    expect(shape('| a | b |\n---\n| 1 | 2 |')).toBe('<p>| a | b |</p><hr></hr><p>| 1 | 2 |</p>');
    expect(shape('| a |\n---\n| 1 |')).toBe('<p>| a |</p><hr></hr><p>| 1 |</p>');
    expect(shape('| a |\n|---|\n| 1 |')).toContain('<table>');
  });

  it('draws 12 columns and 200 rows as a table, and 13 columns or 201 rows as the text as it was written', () => {
    expect(shape(table(12, 200)).startsWith('<div><table>')).toBe(true);
    expect(draw(table(12, 200))[0]?.byTag('tr')).toHaveLength(201);
    for (const [columns, rows] of [
      [13, 3],
      [12, 201],
      [1, 5000],
    ] as const) {
      const text = table(columns, rows);
      const nodes = draw(text);
      expect(nodes.map((n) => n.tagName)).toEqual(['P']);
      expect(nodes[0]?.textContent).toBe(text.replaceAll('\n', ''));
    }
  });

  it('draws a run of lines that are each a head and a delimiter as one paragraph of the text as written', () => {
    const text = '| - |\n'.repeat(1000).trimEnd();
    const nodes = draw(text);
    expect(nodes.map((n) => n.tagName)).toEqual(['P']);
    expect(nodes[0]?.textContent).toBe(text.replaceAll('\n', ''));
    expect(nodes[0]?.byTag('br')).toHaveLength(999);
  });

  it('goes on after a run past the caps from the line that ends it: a line of words joins the text, the rest begins its own block', () => {
    const run = `| a |\n|---|\n${'| 1 |\n'.repeat(205)}`;
    const kinds = (text: string): string[] => draw(text).map((n) => n.tagName);
    expect(kinds(`${run}end`)).toEqual(['P']);
    expect(draw(`${run}end`)[0]?.textContent.endsWith('end')).toBe(true);
    expect(kinds(`${run}# h`)).toEqual(['P', 'H3']);
    expect(kinds(`${run}\nx`)).toEqual(['P', 'P']);
    expect(kinds(`${run}| x | y |\n|---|---|\n| 1 | 2 |`)).toEqual(['P', 'DIV']);
    expect(kinds(`${run}> q`)).toEqual(['P', 'BLOCKQUOTE']);
    expect(kinds(`${run}- i`)).toEqual(['P', 'UL']);
  });

  it('draws no picture in a cell: its description is all there is', () => {
    const nodes = draw('| ![a chart](https://t.example/c.png) |\n|---|\n| ![](https://t.example/d.png) |');
    expect(problems(nodes)).toEqual([]);
    expect(elements(nodes).filter((n) => n.tagName === 'IMG')).toEqual([]);
    expect(nodes[0]?.byTag('td')[0]?.textContent).toBe('image');
    expect(nodes[0]?.byTag('th')[0]?.textContent).toBe('a chart');
  });

  it('draws a table calmly while it arrives: text until the delimiter is complete, a table from then on, never back', () => {
    const text = 'Intro\n\n| name | age |\n|---|---|\n| Ann | 31 |\n| Bob | 42 |\n\nDone';
    const seen = Array.from({ length: text.length + 1 }, (_, end) => {
      const nodes = draw(text.slice(0, end));
      const grid = nodes.find((n) => n.tagName === 'DIV');
      return {
        grid: grid !== undefined,
        rows: grid?.byTag('tr').length ?? 0,
        loose: nodes.some((n) => n.textContent.startsWith('|')),
      };
    });
    const first = seen.findIndex((one) => one.grid);
    expect(text.slice(0, first)).toBe('Intro\n\n| name | age |\n|---|-');
    expect(seen.slice(0, first).every((one) => !one.grid)).toBe(true);
    expect(seen.slice(first).every((one) => one.grid && !one.loose)).toBe(true);
    const rows = seen.slice(first).map((one) => one.rows);
    expect(rows).toEqual([...rows].sort((a, b) => a - b));
    expect(rows.at(-1)).toBe(3);
  });
});

describe('html and entities: text, as written', () => {
  it('draws html as text: no element of its tag, no attribute of it, and every character kept', () => {
    const html = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '<a href="javascript:alert(1)">x</a>',
      '<iframe src="https://evil.example/"></iframe>',
      '<style>body{display:none}</style>',
      '<svg onload=alert(1)></svg>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
      '<!-- comment -->',
      '<![CDATA[x]]>',
    ];
    const nodes = draw(html.join('\n\n'));
    expect(problems(nodes)).toEqual([]);
    expect(elements(nodes).map((n) => n.tagName.toLowerCase())).toEqual(html.map(() => 'p'));
    expect(nodes.map((n) => n.textContent)).toEqual(html);
  });

  it('draws entities as they were written, and does not read a character from one', () => {
    const text = '&lt;script&gt;alert(1)&lt;/script&gt; &amp; &#60;b&#62; &#x3C;i&#x3E; &nbsp; &copy;';
    expect(textOfAll(draw(text))).toBe(text);
  });
});

describe('citations', () => {
  it('links [4] to the source numbered 4 when only 2 and 4 are saved, and leaves [3] as text', () => {
    const nodes = draw('Known [2] and [4], not [3] or [9].', SOURCES);
    expect(anchors(nodes).map((a) => [a.getAttribute('href'), a.textContent])).toEqual([
      ['https://nodejs.org/en/blog', '[2]'],
      ['https://example.com/changelog', '[4]'],
    ]);
    expect(nodes[0]?.textContent).toBe('Known [2] and [4], not [3] or [9].');
  });

  it('is plain text for every number when no source is saved, in a saved reply', () => {
    const nodes = draw('a [1] b [2] c', []);
    expect(anchors(nodes)).toEqual([]);
    expect(elements(nodes).filter((n) => n.classList.contains('c-cite'))).toEqual([]);
    expect(nodes[0]?.textContent).toBe('a [1] b [2] c');
  });

  it('R230 item 2: draws each citation of a reply being written as a span with the citation’s class and its number, and never as a link', () => {
    const nodes = drawLive('a [1] b [2] c');
    expect(anchors(nodes)).toEqual([]);
    const cites = elements(nodes).filter((n) => n.classList.contains('c-cite'));
    expect(cites.map((c) => [c.tagName, c.textContent, c.getAttribute('href'), c.getAttribute('title')])).toEqual([
      ['SPAN', '[1]', null, null],
      ['SPAN', '[2]', null, null],
    ]);
    expect(nodes[0]?.textContent).toBe('a [1] b [2] c');
    expect(problems(nodes)).toEqual([]);
  });

  it('draws a citation inside a mark of a reply being written the same way, and the text [n] stays text in code', () => {
    const nodes = drawLive('**a [2]** `[3]` [4a]');
    expect(
      elements(nodes)
        .filter((n) => n.classList.contains('c-cite'))
        .map((c) => c.textContent),
    ).toEqual(['[2]']);
    expect(nodes[0]?.textContent).toBe('a [2] [3] [4a]');
  });

  it('draws a citation as the mock does: class c-cite, the brackets in the link, the host in its title only', () => {
    const [a] = anchors(draw('x [4]', SOURCES));
    expect(a?.classList.contains('c-cite')).toBe(true);
    expect(a?.getAttribute('title')).toBe('example.com');
    expect(a?.byClass('asha-link-host')).toEqual([]);
    expect(a?.textContent).toBe('[4]');
  });

  it('draws a citation of a source whose address is no web address as the text [n]', () => {
    const nodes = draw('x [4] y', [{ n: 4, title: 't', url: 'javascript:alert(1)', excerpt: '' }]);
    expect(anchors(nodes)).toEqual([]);
    expect(nodes[0]?.textContent).toBe('x [4] y');
  });

  it('cites inside bold, italic, a list and a link’s words as it does anywhere, and not inside code', () => {
    expect(anchors(draw('**a [2]** and *b [4]*', SOURCES))).toHaveLength(2);
    expect(anchors(draw('- a [2]\n- b [4]', SOURCES))).toHaveLength(2);
    expect(anchors(draw('`[2]`', SOURCES))).toEqual([]);
    const [a] = anchors(draw('[see [2]](https://nodejs.org/)', SOURCES));
    expect([anchors(draw('[see [2]](https://nodejs.org/)', SOURCES)).length, a?.getAttribute('href')]).toEqual([
      1,
      'https://nodejs.org/',
    ]);
  });

  it('is a link only when the number is whole digits in the brackets: [2a], [ 2 ], [-2], [2,4], [02] are text', () => {
    const nodes = draw('[2a] [ 2 ] [-2] [2,4] [02] [2][4]', SOURCES);
    expect(anchors(nodes).map((a) => a.textContent)).toEqual(['[2]', '[4]']);
  });

  it('does not let a number run past what a source can be: [1234] is text', () => {
    const many: Source[] = [{ n: 1234, title: 't', url: 'https://a.example/', excerpt: '' }];
    expect(anchors(draw('[1234]', many))).toEqual([]);
  });

  it('takes a citation followed by an address in parentheses for the link it is, not for a citation', () => {
    const [a] = anchors(draw('[2](https://other.example/)', SOURCES));
    expect(a?.getAttribute('href')).toBe('https://other.example/');
  });
});

describe('plain text', () => {
  it('draws paragraphs and breaks and nothing else: no mark, no list, no link, no citation', () => {
    const text = '**a** [x](https://a.example)\n- b [2]\n\n```\nc\n```';
    const nodes = renderPlain(doc, text).map(asFake);
    expect(nodes.map((n) => outline(n))).toEqual([
      '<p>**a** [x](https://a.example)<br>- b [2]</p>',
      '<p>```<br>c<br>```</p>',
    ]);
    expect(problems(nodes)).toEqual([]);
  });

  it('sets the direction of each paragraph of the person’s words from its own text', () => {
    const nodes = renderPlain(doc, 'one\n\n\u{5e9}\u{5dc}\u{5d5}\u{5dd}').map(asFake);
    expect(nodes.map((n) => outline(n, ['dir']))).toEqual([
      '<p dir="auto">one</p>',
      '<p dir="auto">\u{5e9}\u{5dc}\u{5d5}\u{5dd}</p>',
    ]);
  });

  it('draws text with html in it as text', () => {
    const nodes = renderPlain(doc, '<img src=x onerror=alert(1)>').map(asFake);
    expect(elements(nodes).map((n) => n.tagName.toLowerCase())).toEqual(['p']);
  });
});

describe('what reorders text is not drawn', () => {
  const OVERRIDES = '\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}';

  it('removes the embeddings, overrides and isolates from a paragraph, a code span, a fence and plain text', () => {
    const text = `a${OVERRIDES}b \`c${OVERRIDES}d\`\n\n\`\`\`\ne${OVERRIDES}f\n\`\`\``;
    expect(textOfAll(draw(text))).toBe('ab cde' + 'f');
    expect(textOfAll(renderPlain(doc, `x${OVERRIDES}y`).map(asFake))).toBe('xy');
  });

  it('keeps the left-to-right and right-to-left marks that a mixed text needs, and lets the text set its direction', () => {
    const nodes = draw('abc\u{200f}\u{5e9}\u{5dc}\u{5d5}\u{5dd}\u{200e}def');
    expect(nodes[0]?.textContent).toBe('abc\u{200f}\u{5e9}\u{5dc}\u{5d5}\u{5dd}\u{200e}def');
    expect(nodes[0]?.getAttribute('dir')).toBe('auto');
  });

  it('draws code from the left whatever its text', () => {
    const [block] = draw('```\n\u{5e9}\u{5dc}\u{5d5}\u{5dd}\n```');
    expect(block?.getAttribute('dir')).toBe('ltr');
  });

  it('draws a reversed address in a link’s words as the model wrote it, with the real host after it', () => {
    const nodes = draw(`[evil.example\u{202e}gpj.exe](https://good.example/)`);
    expect(problems(nodes)).toEqual([]);
    expect(anchors(nodes).map((a) => a.byClass('asha-link-host').map((n) => n.textContent))).toEqual([
      ['good.example'],
    ]);
  });
});

describe('hostile text of every shape draws a short, plain tree', () => {
  /** A hostile text, and every character the person sees of it: the words, with a mark that closed gone. */
  const HOSTILE: readonly (readonly [string, string, string])[] = [
    ['an unclosed bold', 'start **bold and more', 'start **bold and more'],
    ['an unclosed italic', 'start *italic and more', 'start *italic and more'],
    ['an unclosed code span', 'start `code and more', 'start `code and more'],
    ['an unclosed link', '[the docs](https://nodejs.org/en', '[the docs](https://nodejs.org/en'],
    ['a link with no address', '[the docs](', '[the docs]('],
    ['an unclosed fence', '```ts\nconst a = 1;', 'const a = 1;'],
    ['an unclosed image', '![alt](https://tracker.example/a.png', '![alt](https://tracker.example/a.png'],
    ['a lone mark', '*', '*'],
    ['marks only', '***___', '***___'],
    ['brackets only', '[][][]]][[[(()', '[][][]]][[[(()'],
    ['a backslash at the end', 'ends with \\', 'ends with \\'],
    ['a lone surrogate', 'a\u{d800}b *\u{dc00}* c', 'a\u{d800}b \u{dc00} c'],
    ['a null character', 'a\u{0}b *c\u{0}* [d\u{0}](https://nodejs.org/\u{0})', 'a\u{0}b c\u{0} d'],
    ['a long run of blanks', `${' '.repeat(LONG_BLANKS)}x${' '.repeat(LONG_BLANKS)}`, 'x'],
    ['crossing marks', '*a **b* c** d _e __f_ g__', 'a b c d e f g'],
  ];

  it.each(HOSTILE)(
    'draws %s without an error, with only the tags of a reply, and keeps its words',
    (_name, text, seen) => {
      const nodes = draw(text, SOURCES);
      expect(problems(nodes)).toEqual([]);
      expect(textOfAll(nodes)).toBe(seen);
    },
  );

  it('draws a fence cut in two by the stream at every point of it, and the whole fence when the stream is done', () => {
    const code = 'const a = 1;\n\nconst b = "<b>";';
    const text = `Here:\n\`\`\`ts\n${code}\n\`\`\`\nDone.`;
    for (let end = 0; end <= text.length; end += 1) {
      const nodes = draw(text.slice(0, end));
      expect(problems(nodes)).toEqual([]);
      const pre = nodes.filter((n) => n.tagName === 'PRE')[0];
      if (pre !== undefined) {
        const drawn = pre.textContent.replace(PARTIAL_FENCE, '');
        expect(code.startsWith(drawn), `cut at ${String(end)}: ${JSON.stringify(pre.textContent)}`).toBe(true);
      }
    }
    expect(shape(text)).toBe(`<p>Here:</p><pre><code>${code}</code></pre><p>Done.</p>`);
    expect(shape(text.slice(0, text.indexOf('ts\n')))).toBe('<p>Here:</p><pre><code></code></pre>');
    expect(shape('Here:\n``')).toBe('<p>Here:<br>``</p>');
  });

  it('draws a reply cut off at every point of a mixed text without an error, ending on the whole text’s drawing', () => {
    const text =
      '# T\n\nSome **bold *and italic* text** with `code` and [a link](https://nodejs.org/en) [2].\n\n' +
      '- one\n  - nested **two**\n- three\n\n1. a\n2. b\n\n> quoted *words*\n> and more\n\n---\n\n' +
      '| name | n |\n|:--|--:|\n| a | 1 |\n| **b** | [2] |\n\n```\nx\n```\n\n![i](https://t.example/p.png)';
    for (let end = 0; end <= text.length; end += 1) {
      expect(problems(draw(text.slice(0, end), SOURCES))).toEqual([]);
    }
    expect(draw(text, SOURCES).map((n) => n.tagName)).toEqual([
      'H3',
      'P',
      'UL',
      'OL',
      'BLOCKQUOTE',
      'HR',
      'DIV',
      'PRE',
      'P',
    ]);
  });

  it('draws texts put together at random from the pieces of a reply, cut at every point, without an error', () => {
    const PIECES = [
      '# Title',
      '###### deep',
      '####### seven',
      'Words with **bold**, *italic*, `code` and [a link](https://nodejs.org/en) [2] [9].',
      '- one\n- two\n  - nested',
      '1. a\n2. b',
      '2023. a year',
      '> quote\n> more',
      '>',
      '---',
      '***',
      '- - -',
      '| a | b |\n|---|---|\n| 1 | 2 |',
      '| a |\n|---|',
      '|---|---|',
      '| a | b | c | d | e | f | g | h | i | j | k | l | m |\n|-|-|-|-|-|-|-|-|-|-|-|-|-|\n| 1 |',
      '```\ncode\n\nmore',
      '```\n```',
      '![pic](https://t.example/p.png)',
      '<script>alert(1)</script>',
      '\\|\\*\\[',
      '\t- tab',
      '',
    ];
    let seed = 20_261_216;
    const next = (below: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % below;
    };
    const JOINS = ['\n\n', '\n', '\n\n\n', ' '];
    for (let one = 0; one < 40; one += 1) {
      const text = Array.from({ length: 1 + next(8) }, () => PIECES[next(PIECES.length)] ?? '').join(
        JOINS[next(JOINS.length)] ?? '\n',
      );
      for (let end = 0; end <= text.length; end += 1) {
        expect(problems(draw(text.slice(0, end), SOURCES)), JSON.stringify(text.slice(0, end))).toEqual([]);
      }
    }
  });
});

describe('marks nested a thousand deep', () => {
  const DEEP: readonly (readonly [string, string])[] = [
    ['one run of stars each side', `${'*'.repeat(1000)}x${'*'.repeat(1000)}`],
    ['one run of underscores each side', `${'_'.repeat(1000)}x${'_'.repeat(1000)}`],
    ['italic opened a thousand times then closed', `${'*a '.repeat(1000)}x ${'a* '.repeat(1000)}`],
    ['bold and italic alternating', `${'**_'.repeat(1000)}x${'_**'.repeat(1000)}`],
    ['brackets', `${'['.repeat(1000)}x${'](https://a.example/)'.repeat(1000)}`],
    ['parentheses', `[a](${'('.repeat(1000)}x${')'.repeat(1000)})`],
    ['list markers on one line', `${'- '.repeat(1000)}x`],
    ['lists each two spaces further in', Array.from({ length: 1000 }, (_, i) => `${' '.repeat(2 * i)}- x`).join('\n')],
    [
      'numbered lists each three spaces further in',
      Array.from({ length: 500 }, (_, i) => `${' '.repeat(3 * i)}1. x`).join('\n'),
    ],
    ['quotes', `${'> '.repeat(1000)}x`],
    ['code spans inside marks', `${'*`a` '.repeat(1000)}x ${'`b`* '.repeat(1000)}`],
  ];

  it.each(DEEP)('draws %s no deeper than a few dozen elements, in a tree of the tags of a reply', (_name, text) => {
    const nodes = draw(text);
    expect(problems(nodes)).toEqual([]);
    expect(textOfAll(nodes)).toContain('x');
  });

  it('draws a thousand citations, links and marks side by side as they are, each its own element', () => {
    const nodes = draw('[2]*a*[2]'.repeat(1000), SOURCES);
    expect(anchors(nodes)).toHaveLength(2000);
    expect(problems(nodes)).toEqual([]);
  });
});

describe('200 KB in one line is read in time that grows with its size', () => {
  const SIZE = 200_000;
  // A text of each shape that makes a reader that rescans look quadratic: marks, backticks of every length, brackets,
  // addresses that never close, citations, controls. A reader that took a second for the first would take hours for any
  // of them; the bound is the generous one a loaded machine can keep, which a quadratic reader is far past.
  const SHAPES: readonly (readonly [string, () => string])[] = [
    ['letters', () => 'a'.repeat(SIZE)],
    ['words', () => 'word '.repeat(SIZE / 5)],
    ['stars', () => '*'.repeat(SIZE)],
    ['underscores', () => '_'.repeat(SIZE)],
    ['openers with no closer', () => '*a'.repeat(SIZE / 2)],
    ['underscore openers with star closers', () => `${'_a '.repeat(SIZE / 6)}${'a* '.repeat(SIZE / 6)}`],
    ['closers with no opener', () => 'a* '.repeat(SIZE / 3)],
    ['italic after italic', () => '*a* '.repeat(SIZE / 4)],
    ['bold, italic and code', () => '**a** *b* `c` '.repeat(SIZE / 14)],
    ['backticks', () => '`'.repeat(SIZE)],
    ['single backticks and letters', () => '`a'.repeat(SIZE / 2)],
    ['backtick runs of growing length', () => Array.from({ length: 630 }, (_, i) => '`'.repeat(i + 1)).join(' ')],
    ['backtick runs of two lengths that never match', () => '`` ```'.repeat(SIZE / 6)],
    ['open brackets', () => '['.repeat(SIZE)],
    ['close brackets', () => ']'.repeat(SIZE)],
    ['bracket and parenthesis pairs', () => ']('.repeat(SIZE / 2)],
    ['links that never close', () => '[a](https://a.example/'.repeat(SIZE / 22)],
    ['links that close', () => '[a](https://a.example/) '.repeat(SIZE / 25)],
    ['images that never close', () => '![a](b'.repeat(SIZE / 6)],
    ['links with long addresses', () => `[a](${'x'.repeat(5000)} `.repeat(SIZE / 5000)],
    [
      'links in links',
      () => '[a [b [c](https://c.example/) d](https://b.example/) e](https://a.example/) '.repeat(SIZE / 80),
    ],
    ['citations', () => '[2]'.repeat(SIZE / 3)],
    ['citations with a source', () => '[2] '.repeat(SIZE / 4)],
    ['backslashes', () => '\\'.repeat(SIZE)],
    ['escapes', () => '\\*'.repeat(SIZE / 2)],
    ['blanks', () => ' '.repeat(SIZE)],
    ['blanks and a letter', () => `${' '.repeat(SIZE)}x`],
    ['tabs and a letter', () => `${'\t'.repeat(SIZE)}x`],
    ['direction overrides', () => '\u{202e}'.repeat(SIZE)],
    ['list markers', () => '- '.repeat(SIZE / 2)],
    ['list items', () => '- a\n'.repeat(SIZE / 4)],
    ['numbered items', () => '1. a\n'.repeat(SIZE / 5)],
    ['nested items', () => Array.from({ length: 600 }, (_, i) => `${' '.repeat(i)}- a`).join('\n')],
    ['lines', () => 'a\n'.repeat(SIZE / 2)],
    ['paragraphs', () => 'a\n\n'.repeat(SIZE / 3)],
    ['fences opened and never closed', () => '```\na\n'.repeat(SIZE / 6)],
    ['fences', () => '```\na\n```\n'.repeat(SIZE / 10)],
    ['an unclosed fence', () => `\`\`\`\n${'a\n'.repeat(SIZE / 2)}`],
    ['a fence line of ticks', () => '`'.repeat(SIZE) + '\n```'],
    ['html', () => '<b>'.repeat(SIZE / 3)],
    ['entities', () => '&amp;'.repeat(SIZE / 5)],
    ['hashes', () => '#'.repeat(SIZE)],
    ['headings', () => '# a\n'.repeat(SIZE / 4)],
    ['hashes and spaces', () => '# '.repeat(SIZE / 2)],
    ['quote lines', () => '> a\n'.repeat(SIZE / 4)],
    ['quote signs', () => '>'.repeat(SIZE)],
    ['rules', () => '---\n'.repeat(SIZE / 4)],
    ['rule marks with spaces', () => '* '.repeat(SIZE / 2)],
    ['bars', () => '|'.repeat(SIZE)],
    ['cells', () => '| a '.repeat(SIZE / 4)],
    ['escaped bars', () => '\\|'.repeat(SIZE / 2)],
    ['a table over the cap', () => `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(SIZE / 10)}`],
    [
      'a table as wide as it can be',
      () => '|' + 'a|'.repeat(12) + '\n|' + '-|'.repeat(12) + '\n' + ('|' + '1|'.repeat(12) + '\n').repeat(SIZE / 26),
    ],
    ['a table too wide', () => `|${'a|'.repeat(SIZE / 4)}\n|${'-|'.repeat(SIZE / 4)}\n`],
    ['tables, one after the other', () => '|a|\n|-|\n'.repeat(SIZE / 8)],
    ['tables, each with one row', () => '|a|\n|-|\n|1|\n\n'.repeat(SIZE / 13)],
  ];

  it.each(SHAPES)(
    'reads %s',
    (_name, make) => {
      const text = make();
      expect(text.length).toBeGreaterThan(SIZE / 2 - 1000);
      const from = performance.now();
      const nodes = draw(text, SOURCES);
      const took = performance.now() - from;
      expect(took).toBeLessThan(6000);
      expect(problems(nodes)).toEqual([]);
    },
    60_000,
  );

  it('reads twice the text in about twice the time: a text four times as long takes well under sixteen times as long', () => {
    const shapes = [
      '*a',
      '_a ',
      '`a',
      '`` ```',
      '](',
      '[a](b',
      '![a](',
      '[1]',
      '- a\n',
      '\\*',
      '*`a',
      '[*',
      '# a\n',
      '> a\n',
      '---\n',
      '| a ',
      '|a|\n|-|\n',
      '|a|\n|-|\n|1|\n\n',
    ];
    for (const unit of shapes) {
      const take = (copies: number): number => {
        const text = unit.repeat(copies);
        const from = performance.now();
        draw(text);
        return performance.now() - from;
      };
      take(10_000);
      const small = take(25_000);
      const large = take(100_000);
      expect(large).toBeLessThan(small * 12 + 150);
    }
  }, 60_000);
});

describe('what a text asks of the reader is counted in lines looked at, and grows with the text', () => {
  // A clock on a shared machine says little of code, so this counts: the lines the readers of blocks looked at (looks.lines
  // of markdown.ts: each test of a line for a block, each cutting of a line into cells, each line of a fence tested for its
  // end). A reader that gives up on a construct after reading ahead and then begins again at the next line, as a table that
  // grows past its caps once did, looks at each line as many times as the construct is long, and a count shows it at once
  // where a time had to be very long to. Every shape below is looked at a few times for each of its lines at most: the most
  // that any takes is 17 (items nested past what lists nest, which are read again at each level), where a table read to
  // its end from each of its lines took 73 to 209, so the limit is between them.
  const SIZE = 32_768;
  const PER_LINE = 30;

  /** The lines looked at in reading `text` once. */
  function looked(text: string): number {
    const before = looks.lines;
    readMarkdown(text, [], 'links');
    return looks.lines - before;
  }
  const linesOf = (text: string): number => text.split('\n').length;
  const fill = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length));

  /** A run past the table caps that ends in a line that is no row, over and over. */
  const OVER_CAP = `| a |\n|---|\n${'| 1 |\n'.repeat(205)}end\n\n`;

  const SHAPES: readonly (readonly [string, string])[] = [
    ['lines that are each a head and a delimiter, one cell', '| - |\n'],
    ['the same with no spaces', '|-|\n'],
    ['two cells', '|---|---|\n'],
    ['a head and a delimiter without the outer bars, alternating', 'a|b\n-|-\n'],
    ['a head, a delimiter and a row, over and over', '| a |\n| - |\n| 1 |\n'],
    ['short tables that each end in a line that is no row', '| - |\n| - |\nx\n'],
    ['a table past the caps that ends in a line that is no row', OVER_CAP],
    [
      'a table past the caps whose rows are too wide to be its own',
      `| a |\n|---|\n${'| 1 |\n'.repeat(205)}| 1 | 2 |\n`,
    ],
    ['quote lines', '> a\n'],
    ['quote lines that hold a heading, a rule, a table and a list', '> # a\n> ---\n> | a |\n> |---|\n> - a\n'],
    ['lone quote signs', '>\n'],
    ['quotes inside quotes', '> > > a\n'],
    ['list items', '- a\n'],
    ['numbered items', '1. a\n'],
    ['numbers that are not the start of a list', '2023. a\n'],
    ['items nested deeper than lists nest', '- a\n  - b\n    - c\n      - d\n        - e\n          - f\n'],
    ['items with blank lines between', '- a\n\n'],
    ['items that begin with a rule, or are one', '- - -\n* * *\n'],
    ['items each followed by a rule with spaces', '- a\n\n* * *\n'],
    ['items that hold a table past the caps', `- | a |\n  |---|\n${'  | 1 |\n'.repeat(205)}`],
    ['items that hold delimiter lines', '- | - |\n  | - |\n'],
    ['fences that open and close', '```\na\n```\n'],
    ['fences opened and never closed', '```\na\n'],
    ['fences with tildes', '~~~\na\n'],
    ['fence lines that are code spans, so no fence opens', '```a`b\n'],
    ['headings', '# a\n'],
    ['hashes that are no heading: seven, and none followed by a space', '####### a\n#a\n'],
    ['hashes with no word', '# \n'],
    ['rules', '---\n'],
    ['rules with spaces between the marks', '- - -\n'],
    ['paragraph lines', 'a\n'],
    ['paragraph lines with a bar in each', 'a | b\n'],
  ];

  it.each(SHAPES)('looks at each line of %s a few times, whole and quadrupled', (_name, unit) => {
    const text = fill(unit, SIZE);
    const small = looked(text);
    expect(small / linesOf(text)).toBeLessThan(PER_LINE);
    const large = looked(text.repeat(4));
    expect(large).toBeLessThanOrEqual(small * 4.5);
  });

  const STREAMED = 20;
  it.each([['| - |\n'], ['|-|\n'], ['|---|---|\n'], ['a|b\n-|-\n'], [OVER_CAP]])(
    'looks at each line of a reply of %j a few times at every piece of 20 characters',
    (unit) => {
      const text = fill(unit, SIZE);
      for (let end = STREAMED; end < text.length + STREAMED; end += STREAMED) {
        const prefix = text.slice(0, end);
        expect(looked(prefix) / linesOf(prefix)).toBeLessThan(PER_LINE);
      }
    },
    120_000,
  );
});

describe('a reply that is still being written draws its words with their looks and no link (R223)', () => {
  // A model can write a link to an address nobody offered, and what is being written has not been checked: the words of a
  // link stand as text and a citation as the look of one on a span with no link (R230), in every form the reader draws one in.
  // The saved reply, whose links were checked, draws them as it always did.
  const SAVED = [...SOURCES];
  const ALL_FORMS = [...LINK_FORMS, ...CITATION_FORMS];

  /** Nothing that makes a link, in any of its parts: no anchor, no address, no host, no citation's class on anything but a span. */
  function linkless(nodes: readonly AppElement[]): string[] {
    return elements(nodes).flatMap((node) => [
      ...(node.tagName === 'A' ? ['an anchor'] : []),
      ...node
        .getAttributeNames()
        .filter((name) => ['href', 'target', 'rel', 'title'].includes(name))
        .map((name) => `the attribute ${name}`),
      ...(node.classList.contains('asha-link-host') ? ['the class asha-link-host'] : []),
      // A citation of a reply being written has the look of one (R230, after R223) on a plain span: the class on any other
      // element is a link's.
      ...(node.classList.contains('c-cite') && node.tagName !== 'SPAN'
        ? [`the class c-cite on a ${node.tagName}`]
        : []),
    ]);
  }

  it.each(ALL_FORMS)('%s: a link when saved, its words alone while it is written', (_name, text, words, count) => {
    expect(anchors(draw(text, SAVED))).toHaveLength(count);
    for (const sources of [SAVED, []]) {
      const live = drawLive(text, sources);
      expect(linkless(live)).toEqual([]);
      expect(textOfAll(live)).toBe(words);
      expect(problems(live)).toEqual([]);
    }
  });

  it('keeps every look beside the link: bold, italic, code, breaks and the direction of each block', () => {
    const text = '**bold** and *it* with [a](https://a.example/) and `code`\nnext [b](https://b.example/) [2]';
    expect(shape(text, ['dir'], SAVED).replaceAll(/<a[^>]*>.*?<\/a>/gu, '')).not.toBe('');
    expect(shape(text, ['dir'], SAVED)).toContain('<a ');
    const live = drawLive(text, SAVED)
      .map((node) => outline(node, ['dir']))
      .join('');
    expect(live).toBe(
      '<p dir="auto"><strong>bold</strong> and <em>it</em> with a and <code>code</code><br>next b <span>[2]</span></p>',
    );
  });

  it('gives a block the same key whether its links are drawn or not, so that what was kept is kept', () => {
    for (const [, text] of ALL_FORMS) {
      const keys = (mode: 'links' | 'words'): string[] => readMarkdown(text, SAVED, mode).map((block) => block.key());
      expect(keys('words')).toEqual(keys('links'));
    }
  });

  it('draws no link in any prefix of a text that holds every form, whether the sources are given or not', () => {
    const text = ALL_FORMS.map(([, one]) => one).join('\n\n');
    let linked = 0;
    for (let end = 0; end <= text.length; end += 1) {
      const prefix = text.slice(0, end);
      expect(linkless(drawLive(prefix, SAVED))).toEqual([]);
      expect(linkless(drawLive(prefix))).toEqual([]);
      if (anchors(draw(prefix, SAVED)).length > 0) linked += 1;
    }
    expect(linked).toBeGreaterThan(text.length / 2);
  });

  it('draws the same blocks as the saved reply, kind for kind and word for word, but for the hosts a link shows', () => {
    const text = ALL_FORMS.map(([, one]) => one).join('\n\n');
    const kinds = (nodes: readonly AppElement[]): string[] => nodes.map((node) => node.tagName);
    expect(kinds(drawLive(text, SAVED))).toEqual(kinds(draw(text, SAVED)));
  });
});
