// The one helper an application's page makes a link with: an address and a text, both of them from a model that has
// read hostile pages. An address that is an http or https one, whole and plain, is an `a` that opens a new tab with no
// opener and no referrer; every other address, and so everything `new URL` is kind to that a person would not be (a
// name and password before the host, a control character or a line break, a backslash, an address with no host or an
// empty label in it), is the text alone, in a `span`. The text loses what reorders or hides characters, shows the
// address when nothing of it shows, is plain text when it says it is another address (a scheme, `://`, `www.`, a host
// with a path or a port), and is isolated from the words around it. Every other text is a link that says where it goes:
// the real host, as the parser read it, written after the text by the helper itself and never clipped, but for a text
// that is, in plain ASCII, the host with its port (www. ignored), and a citation's number, which holds the host in its
// title. Every odd character below is an escape, so that no file of this repository holds a hidden one.

import { describe, expect, it } from 'vitest';

import { MAX_ADDRESS, link } from '../../src/app-kit/links.js';
import { AppWindow, asFake } from '../fixtures/apps/app-dom.js';

const doc = new AppWindow().document.asDocument();
/** The longest address that is a link, the plan's: a browser's usual, and room above the Source shape's 1,024. */
const LONGEST_ADDRESS = 2048;
/** The most code points of a link's text before the cut, and a text far beyond it. */
const MAX_LABEL = 120;
const LONG_TEXT = 5000;
/** The code point before the tag characters: a tag letter is this and the ASCII letter's code. */
const TAG_BASE = 0xe0000;
/** A word written in tag characters, which no screen shows and a model reads as the word. */
const tagged = (word: string): string =>
  Array.from(word, (letter) => String.fromCodePoint(TAG_BASE + (letter.codePointAt(0) ?? 0))).join('');

/** What the test reads of a link: its tag, attributes, whole text, label (the words) and the host written after them. */
interface Made {
  readonly tag: string;
  readonly attr: (name: string) => string | null;
  readonly text: string;
  readonly label: string;
  readonly hosts: readonly { readonly text: string; readonly dir: string | null }[];
  readonly kids: number;
}

/** The link as the test reads it: the label is the first child's text when there are children, else the whole text. */
function made(url: string, text: string): Made {
  const node = asFake(link(doc, url, text));
  const kids = Array.from(node.children);
  const hosts = kids
    .filter((kid) => kid.className === 'asha-link-host')
    .map((kid) => ({ text: kid.textContent, dir: kid.getAttribute('dir') }));
  const label = kids.length === 0 ? node.textContent : (kids[0]?.textContent ?? '');
  return {
    tag: node.tagName,
    attr: (name) => node.getAttribute(name),
    text: node.textContent,
    label,
    hosts,
    kids: kids.length,
  };
}

describe('link', () => {
  it('makes a new-tab anchor for https and http, with no opener and no referrer', () => {
    const https = made('https://nodejs.org/en/blog', 'Release notes');
    expect([https.tag, https.attr('href'), https.attr('target'), https.attr('rel'), https.label]).toEqual([
      'A',
      'https://nodejs.org/en/blog',
      '_blank',
      'noopener noreferrer',
      'Release notes',
    ]);
    expect(https.hosts).toEqual([{ text: 'nodejs.org', dir: 'ltr' }]);
    const http = made('http://example.com', 'Example');
    expect([http.tag, http.attr('href'), http.attr('target'), http.attr('rel'), http.label]).toEqual([
      'A',
      'http://example.com/',
      '_blank',
      'noopener noreferrer',
      'Example',
    ]);
    expect(http.hosts).toEqual([{ text: 'example.com', dir: 'ltr' }]);
  });

  it('sets the address the parser read, so what a click opens is what the address says', () => {
    expect(made('HTTPS://Example.COM:443/A?q=1#top', 'x').attr('href')).toBe('https://example.com/A?q=1#top');
    expect(made('https://de.wikipedia.org/wiki/Z\u{fc}rich', 'x').attr('href')).toBe(
      'https://de.wikipedia.org/wiki/Z%C3%BCrich',
    );
    expect(made('https://m\u{fc}nchen.example/', 'x').attr('href')).toBe('https://xn--mnchen-3ya.example/');
    expect(made('https://%65xample.com/', 'x').attr('href')).toBe('https://example.com/');
    expect(made('http://2130706433/', 'x').attr('href')).toBe('http://127.0.0.1/');
  });

  it.each([
    ['javascript:alert(1)'],
    ['JaVaScRiPt:alert(1)'],
    [' javascript:alert(1)'],
    ['java\nscript:alert(1)'],
    ['data:text/html,<script>alert(1)</script>'],
    ['vbscript:msgbox(1)'],
    ['blob:https://example.com/0b1c'],
    ['file:///etc/passwd'],
    ['ftp://example.com/a'],
    ['ws://example.com/a'],
    ['mailto:a@example.com'],
    ['//evil.example/path'],
    ['/relative/path'],
    ['example.com'],
    [''],
    ['   '],
    ['not an address'],
    ['https://'],
    ['https://?q=1'],
    ['https://:80/'],
    ['https://[::1'],
    ['https://exa mple.com/'],
    ['https://example.com:99999/'],
  ])('makes plain text for %j', (url) => {
    const node = made(url, 'the words');
    expect([node.tag, node.attr('href'), node.attr('target'), node.attr('rel'), node.text]).toEqual([
      'SPAN',
      null,
      null,
      null,
      'the words',
    ]);
  });

  it.each([
    ['a name and a password', 'https://user:secret@evil.example/'],
    ['a name that reads as a host', 'https://paypal.com@evil.example/'],
    ['a name and a password that read as a host and a port', 'https://paypal.com:443@evil.example/'],
    ['an escaped at sign as the name', 'http://%40@evil.example/'],
    ['a password and no name', 'https://:secret@evil.example/'],
    ['a name and an empty password', 'https://u:@evil.example/'],
  ])('makes plain text for an address with %s before the host', (_what, url) => {
    expect(made(url, 'x').tag).toBe('SPAN');
  });

  it.each([
    ['no slashes after the scheme', 'https:evil.example/'],
    ['one slash after the scheme', 'https:/evil.example/'],
    ['three slashes after the scheme', 'https:///evil.example/'],
    ['four slashes after the scheme', 'https:////evil.example/'],
    ['two backslashes after the scheme', 'https:\\\\evil.example/'],
    ['a backslash for the host', 'https://\\evil.example/'],
    ['a backslash before an at sign', 'https://example.com\\@evil.example/'],
    ['a backslash in the path', 'https://example.com/a\\b'],
  ])('makes plain text for an address with %s, which the parser reads as another address', (_what, url) => {
    expect(made(url, 'x').tag).toBe('SPAN');
  });

  it.each([
    ['a line feed', 'https://exa\nmple.com/'],
    ['a carriage return and a line feed', 'https://example.com/\r\nSet-Cookie: a=b'],
    ['a tab', 'https://example.com/a\tb'],
    ['a null', 'https://example.com/\u0000'],
    ['an escape', 'https://example.com/\u001b[2J'],
    ['a delete', 'https://example.com/\u007f'],
    ['a next line', 'https://example.com/\u0085'],
    ['a space', 'https://example.com/ a'],
    ['a space before it', ' https://example.com/'],
    ['a space after it', 'https://example.com/ '],
    ['a no-break space', 'https://example.com/\u{a0}'],
    ['a line separator', 'https://example.com/\u{2028}'],
    ['a paragraph separator', 'https://example.com/\u{2029}'],
    ['an ideographic space', 'https://example.com/\u{3000}'],
    ['a zero-width space, which the host parser drops', 'https://exam\u{200b}ple.com/'],
    ['a soft hyphen, which the host parser drops', 'https://exam\u{ad}ple.com/'],
    ['a right-to-left override', 'https://example.com/\u{202e}evil'],
    ['a left-to-right isolate', 'https://example.com/\u{2066}'],
    ['a right-to-left mark', 'https://example.com/\u{200f}'],
    ['a combining grapheme joiner, which the host parser drops', 'https://exam\u{34f}ple.com/'],
    ['a Hangul choseong filler, which the host parser drops', 'https://exam\u{115f}ple.com/'],
    ['a Khmer inherent vowel, which the host parser drops', 'https://exam\u{17b4}ple.com/'],
    ['a Mongolian free variation selector, which the host parser drops', 'https://exam\u{180b}ple.com/'],
    ['a Hangul filler, which the host parser drops', 'https://exam\u{3164}ple.com/'],
    ['a variation selector, which the host parser drops', 'https://exam\u{fe0f}ple.com/'],
    ['a halfwidth Hangul filler, which the host parser drops', 'https://exam\u{ffa0}ple.com/'],
    ['a variation selector of the supplement, which the host parser drops', 'https://exam\u{e0100}ple.com/'],
    ['a word joiner', 'https://exam\u{2060}ple.com/'],
    ['a byte order mark', 'https://example.com/\u{feff}'],
    ['a tag character', 'https://example.com/\u{e0041}'],
    ['a lone surrogate, which the parser turns into a replacement', 'https://example.com/\u{d800}'],
  ])('makes plain text for an address with %s', (_what, url) => {
    expect(made(url, 'x').tag).toBe('SPAN');
  });

  it('makes plain text for an address over MAX_ADDRESS, and a link for one of exactly that length', () => {
    const base = 'https://example.com/';
    expect(MAX_ADDRESS).toBe(LONGEST_ADDRESS);
    expect(made(base + 'a'.repeat(MAX_ADDRESS - base.length), 'x').tag).toBe('A');
    expect(made(base + 'a'.repeat(MAX_ADDRESS - base.length + 1), 'x').tag).toBe('SPAN');
  });

  it('shows the text it is given, as text and never as markup', () => {
    const node = asFake(link(doc, 'https://example.com/', '<script>alert(1)</script><b>x</b>'));
    expect(Array.from(node.children).map((kid) => [kid.tagName, kid.children.length])).toEqual([
      ['SPAN', 0],
      ['SPAN', 0],
    ]);
    expect(node.textContent).toBe('<script>alert(1)</script><b>x</b> example.com');
    const plain = asFake(link(doc, 'javascript:alert(1)', '<img src=x onerror=alert(1)>'));
    expect([plain.tagName, plain.textContent, plain.children.length]).toEqual([
      'SPAN',
      '<img src=x onerror=alert(1)>',
      0,
    ]);
  });

  it.each([
    ['a right-to-left override', 'evil\u{202e}moc.lapyap', 'evilmoc.lapyap'],
    ['the other embeddings and overrides', 'a\u{202a}b\u{202c}c\u{202d}d\u{202b}e', 'abcde'],
    ['isolates', 'a\u{2066}b\u{2067}c\u{2068}d\u{2069}e', 'abcde'],
    ['a zero-width space', 'pay\u{200b}pal', 'paypal'],
    ['a word joiner and a byte order mark', 'pay\u{2060}pal\u{feff}', 'paypal'],
    ['a soft hyphen', 'pay\u{ad}pal', 'paypal'],
    ['a tag character', 'pay\u{e0041}pal', 'paypal'],
    ['line breaks and tabs, each a space', 'one\ntwo\r\nthree\tfour', 'one two three four'],
    ['spaces at the ends', '  padded  ', 'padded'],
    ['controls, each a space', 'a\u0000b\u001bc\u007fd', 'a b c d'],
    ['no-break and ideographic spaces', 'a\u{a0}b\u{3000}c\u{2028}d', 'a b c d'],
    ['a paragraph separator, a space', 'a\u{2029}b', 'a b'],
    ['a variation selector of the supplement and a Mongolian selector', 'a\u{e0100}b\u{180b}c', 'abc'],
    [
      'an open run of tag characters after a black flag, which would carry hidden words',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}x',
      '\u{1f3f4}x',
    ],
  ])('shows a text holding %s without what hides or reorders, as a link and as plain text', (_what, text, shown) => {
    expect(made('https://example.com/', text).label).toBe(shown);
    expect(made('javascript:alert(1)', text).label).toBe(shown);
  });

  it('keeps the marks a mixed Hebrew, Arabic or Latin text needs, the Arabic number signs, and the flags of England, Scotland and Wales', () => {
    const marks = 'Node.js\u{200f} \u{5d4}\u{5d5}\u{5d0} (a)\u{200e} - 2024 \u{627}\u{61c}-b';
    expect(made('https://example.com/', marks).label).toBe(marks);
    const signs = '\u{600}12 \u{6dd}3 \u{70f}a \u{890}1 \u{8e2}2';
    expect(made('https://example.com/', signs).label).toBe(signs);
    const flags = [
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}',
    ];
    expect(flags.map((flag) => made('https://example.com/', flag).label)).toEqual(flags);
    expect(made('https://example.com/', '\u{1f1fa}\u{1f1f8} \u{1f3fd} 1\u{fe0f}\u{20e3}').label).toBe(
      '\u{1f1fa}\u{1f1f8} \u{1f3fd} 1\u{fe0f}\u{20e3}',
    );
  });

  it('removes a closed run of tag characters after a black flag that is no flag of England, Scotland or Wales: a hidden sentence', () => {
    const label = (text: string): string => made('https://example.com/', text).label;
    expect(label(`\u{1f3f4}\u{e0067}\u{e0062}${tagged('ignore')}\u{e007f}`)).toBe('\u{1f3f4}');
    expect(label(`\u{1f3f4}${tagged('ignore this')}\u{e007f}`)).toBe('\u{1f3f4}');
    expect(label(`a${tagged('hidden words')}b`)).toBe('ab');
    const england = `\u{1f3f4}${tagged('gbeng')}\u{e007f}`;
    expect(label(england)).toBe(england);
  });

  it('keeps what a joiner or a variation selector makes, and words in any script', () => {
    const family = '\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}';
    expect(made('https://example.com/', family).label).toBe(family);
    expect(made('https://example.com/', '\u{2764}\u{fe0f}').label).toBe('\u{2764}\u{fe0f}');
    expect(made('https://example.com/', '\u{6af}\u{200c}\u{644}').label).toBe('\u{6af}\u{200c}\u{644}');
    expect(made('https://example.com/', '\u{5e9}\u{5dc}\u{5d5}\u{5dd} Node').label).toBe(
      '\u{5e9}\u{5dc}\u{5d5}\u{5dd} Node',
    );
  });

  it('isolates the text from the words around it, link and plain text alike', () => {
    expect(made('https://example.com/', 'x').attr('dir')).toBe('auto');
    expect(made('javascript:alert(1)', 'x').attr('dir')).toBe('auto');
  });

  it('shows the address when the text is empty, so a link is never invisible', () => {
    expect(made('https://example.com/a', '').text).toBe('https://example.com/a');
    expect(made('https://example.com/a', ' \u{202e}\u{200b} ').text).toBe('https://example.com/a');
    expect(made('javascript:alert(1)', '').text).toBe('');
  });

  it('shows the address alone, with no host after it and nothing else in the element, when no text shows', () => {
    const node = made('https://example.com/a?b=c#d', '\u{3164}');
    expect([node.tag, node.text, node.kids, node.hosts, node.attr('title')]).toEqual([
      'A',
      'https://example.com/a?b=c#d',
      0,
      [],
      null,
    ]);
  });

  it.each([
    ['a Hangul filler', '\u{3164}'],
    ['a Braille blank', '\u{2800}'],
    ['a zero-width non-joiner', '\u{200c}'],
    ['a zero-width joiner', '\u{200d}'],
    ['a variation selector', '\u{fe0f}'],
    ['a combining grapheme joiner', '\u{34f}'],
    ['a Khmer inherent vowel', '\u{17b4}'],
    ['a choseong and a jungseong filler', '\u{115f}\u{1160}'],
    ['a halfwidth Hangul filler', '\u{ffa0}'],
    ['a variation selector of the supplement', '\u{e0100}'],
    ['a Mongolian free variation selector', '\u{180b}'],
    ['an object replacement character', '\u{fffc}'],
    ['a joiner and a mark that draw nothing together', '\u{200d}\u{200e}\u{fe0f}'],
  ])('shows the address for a text of %s alone, which draws nothing: a link is never a blank', (_what, text) => {
    expect(made('https://example.com/a', text).text).toBe('https://example.com/a');
  });

  it.each([
    ['https://\u{3b1}\u{3b2}.example/', 'a Greek host'],
    ['https://\u{6a9}\u{200c}\u{644}.example/', 'a Persian host with a zero-width non-joiner'],
    ['https://\u{dc1}\u{dca}\u{200d}\u{dbb}\u{dd3}.lk/', 'a Sinhala host with a zero-width joiner'],
    [
      'https://fa.wikipedia.org/wiki/\u{645}\u{6cc}\u{200c}\u{62e}\u{648}\u{627}\u{647}\u{645}',
      'a path with a zero-width non-joiner',
    ],
    ['https://example.com/\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}', 'a path with an emoji family'],
    ['https://example.com./', 'a host written with its final dot'],
  ])('makes a link for %s, %s: the parser keeps what the joiners do', (url) => {
    expect(made(url, 'x').tag).toBe('A');
  });

  it.each([['https://./'], ['https://a..b/'], ['https://.com/'], ['https://example..com/']])(
    'makes plain text for %j, a host with an empty label, which cannot load',
    (url) => {
      expect(made(url, 'x').tag).toBe('SPAN');
    },
  );

  it.each([
    ['https://paypal.com/login'],
    ['sign in at https://paypal.com'],
    ['hxxps://paypal.com'],
    ['HXXP://paypal.com'],
    ['https ://paypal.com'],
    ['https :paypal.com'],
    ['ftp://example.com'],
    ['ftps:paypal.com'],
    ['www.paypal.com'],
    ['WWW.PayPal.com'],
    ['paypal.com/login'],
    ['Paypal.Com/signin'],
    ['paypal.com:443'],
    ['paypal.com?next=1'],
    ['paypal.com#top'],
    ['paypal\u{200d}.com/x'],
    ['paypal\u{34f}.com/x'],
    ['\u{ff50}\u{ff41}\u{ff59}\u{ff50}\u{ff41}\u{ff4c}\u{ff0e}\u{ff43}\u{ff4f}\u{ff4d}\u{ff0f}x'],
    ['paypal\u{3002}com/x'],
    ['\u{43f}\u{440}\u{438}\u{43c}\u{435}\u{440}.\u{440}\u{444}/x'],
  ])('makes plain text of the text %j over another address, which says it is that address', (text) => {
    const node = made('https://evil.test/', text);
    expect([node.tag, node.attr('href'), node.hosts]).toEqual(['SPAN', null, []]);
    expect(node.text).not.toBe('');
  });

  it.each([
    ['nodejs.org/en', 'https://nodejs.org.evil.test/'],
    ['nodejs.org/en', 'https://evilnodejs.org/'],
    ['nodejs.org:8080', 'https://nodejs.com/'],
    ['www.nodejs.org', 'https://nodejs.com/'],
  ])('makes plain text of the text %j over %s, whose host is neither it nor a child of it', (text, url) => {
    expect(made(url, text).tag).toBe('SPAN');
  });

  it.each([
    ['paypal.com'],
    ['paypal.com.'],
    ['(paypal.com)'],
    ['Official paypal.com'],
    ['\u{bb} paypal.com'],
    ['Sign in at paypal.com/login'],
    ['Visit www.paypal.com now'],
    ['paypal.com\\login'],
    ['PayPal'],
    ['Your bank'],
    ['paypal\u{200d}.com'],
    ['paypal\u{34f}.com'],
    ['PAYPAL.COM'],
    ['\u{ff50}\u{ff41}\u{ff59}\u{ff50}\u{ff41}\u{ff4c}\u{ff0e}\u{ff43}\u{ff4f}\u{ff4d}'],
    ['paypal\u{3002}com'],
    ['\u{43f}\u{440}\u{438}\u{43c}\u{435}\u{440}.\u{440}\u{444}'],
    ['docs.paypal.com'],
  ])('makes a link of the text %j over another address, with that address written after it', (text) => {
    const node = made('https://evil.test/login', text);
    expect([node.tag, node.attr('href'), node.hosts]).toEqual([
      'A',
      'https://evil.test/login',
      [{ text: 'evil.test', dir: 'ltr' }],
    ]);
  });

  it.each([
    ['Node.js', 'https://nodejs.org/', 'nodejs.org'],
    ['Next.js', 'https://nextjs.org/docs', 'nextjs.org'],
    ['Vue.js', 'https://vuejs.org/', 'vuejs.org'],
    ['ASP.NET', 'https://dotnet.microsoft.com/apps/aspnet', 'dotnet.microsoft.com'],
    ['Booking.com', 'https://www.booking.es/', 'www.booking.es'],
    ['Booking.com', 'https://www.booking.com.au/', 'www.booking.com.au'],
    ['Node.js', 'https://example.com/', 'example.com'],
    ['Node.js 26 release notes', 'https://nodejs.org/', 'nodejs.org'],
    ['Python 3.13', 'https://docs.python.org/3/', 'docs.python.org'],
    ['26.1.2', 'https://example.com/', 'example.com'],
    ['Release notes', 'https://nodejs.org/en/blog', 'nodejs.org'],
    ['what is a link?', 'https://example.com/', 'example.com'],
    ['\u{5e9}\u{5dc}\u{5d5}\u{5dd}', 'https://example.co.il/', 'example.co.il'],
    ['nodejs.org/en/blog', 'https://nodejs.org/en/blog', 'nodejs.org'],
    ['www.nodejs.org/en', 'https://nodejs.org/en', 'nodejs.org'],
  ])('makes a link of the name %j over %s, with its real host %j after it', (text, url, host) => {
    const node = made(url, text);
    expect([node.tag, node.label, node.hosts]).toEqual(['A', text, [{ text: host, dir: 'ltr' }]]);
  });

  it.each([
    ['nodejs.org', 'https://nodejs.org/en/blog'],
    ['NodeJS.org', 'https://nodejs.org/'],
    ['www.nodejs.org', 'https://nodejs.org/'],
    ['nodejs.org', 'https://www.nodejs.org/'],
    ['docs.nodejs.org', 'https://docs.nodejs.org/api'],
    ['nodejs.org', 'https://nodejs.org:443/'],
    ['example.com', 'http://example.com:80/a'],
  ])('writes no host after the text %j over %s, which is plain ASCII and the host with its port', (text, url) => {
    const node = made(url, text);
    expect([node.tag, node.hosts, node.kids]).toEqual(['A', [], 1]);
    expect(node.label).toBe(text);
  });

  it.each([
    ['nodejs.org', 'https://docs.nodejs.org/api', 'docs.nodejs.org'],
    ['nodejs\u{200d}.org', 'https://nodejs.org/', 'nodejs.org'],
    [
      '\u{ff4e}\u{ff4f}\u{ff44}\u{ff45}\u{ff4a}\u{ff53}\u{ff0e}\u{ff4f}\u{ff52}\u{ff47}',
      'https://nodejs.org/',
      'nodejs.org',
    ],
    ['nodejs.org', 'https://nodejs.org:8443/', 'nodejs.org:8443'],
  ])(
    'writes the host after the text %j over %s, which is a parent, a joiner, a full-width form or another port',
    (text, url, host) => {
      const node = made(url, text);
      expect([node.tag, node.hosts, node.kids]).toEqual(['A', [{ text: host, dir: 'ltr' }], 2]);
    },
  );

  it.each([
    ['github.io', 'https://evil.github.io/login', 'evil.github.io'],
    ['blogspot.com', 'https://phish.blogspot.com/', 'phish.blogspot.com'],
    ['co.uk', 'https://evil.co.uk/', 'evil.co.uk'],
  ])('writes the host after the text %j over %s: a public suffix or shared host is not the page', (text, url, host) => {
    expect(made(url, text).hosts).toEqual([{ text: host, dir: 'ltr' }]);
  });

  it.each([
    ['\u{430}\u{440}\u{440}\u{4cf}\u{435}.com', 'https://xn--80ak6aa92e.com/', 'xn--80ak6aa92e.com'],
    ['n\u{43e}dejs.org', 'https://xn--ndejs-jye.org/', 'xn--ndejs-jye.org'],
    ['\u{440}\u{430}\u{443}\u{440}\u{430}l.com', 'https://xn--l-7sba6dbr.com/', 'xn--l-7sba6dbr.com'],
  ])(
    'writes the xn-- host after the Cyrillic text %j over %s, so that no lookalike stands for the host',
    (text, url, host) => {
      expect(made(url, text).hosts).toEqual([{ text: host, dir: 'ltr' }]);
    },
  );

  it.each([
    ['127.0.0.1', 'http://127.0.0.1/', '127.0.0.1'],
    ['localhost', 'http://localhost/', 'localhost'],
    ['nodejs.org.', 'https://nodejs.org./', 'nodejs.org.'],
  ])(
    'writes the host after the text %j over %s: a name with no letters in its last label, one label alone, or a trailing dot is no host name of the plain form',
    (text, url, host) => {
      expect(made(url, text).hosts).toEqual([{ text: host, dir: 'ltr' }]);
    },
  );

  it('writes the port after the host name when the text is the name alone: nodejs.org over nodejs.org:8443', () => {
    const node = made('https://nodejs.org:8443/', 'nodejs.org');
    expect([node.label, node.hosts, node.text]).toEqual([
      'nodejs.org',
      [{ text: 'nodejs.org:8443', dir: 'ltr' }],
      'nodejs.org nodejs.org:8443',
    ]);
  });

  it.each([['1'], ['12'], ['123'], ['007']])(
    'writes no host after the number %j, a citation, and puts the host in the title',
    (text) => {
      const node = made('https://evil.test:8443/a', text);
      expect([node.tag, node.label, node.hosts, node.kids, node.attr('title')]).toEqual([
        'A',
        text,
        [],
        1,
        'evil.test:8443',
      ]);
    },
  );

  it.each([['1234'], ['12a'], ['a1'], ['1.5'], ['[1]'], ['1 2'], ['\u{ff11}'], ['\u{661}']])(
    'writes the host after the text %j, which is not one to three ASCII digits alone',
    (text) => {
      const node = made('https://evil.test/a', text);
      expect([node.tag, node.hosts, node.attr('title')]).toEqual(['A', [{ text: 'evil.test', dir: 'ltr' }], null]);
    },
  );

  it('writes the host as the parser read it: ASCII, punycode, with a port that is not the default of its scheme', () => {
    const host = (url: string): readonly string[] => made(url, 'x').hosts.map((each) => each.text);
    expect(host('https://m\u{fc}nchen.example/')).toEqual(['xn--mnchen-3ya.example']);
    expect(host('https://EXAMPLE.com:443/a')).toEqual(['example.com']);
    expect(host('http://example.com:80/a')).toEqual(['example.com']);
    expect(host('https://example.com:8443/a')).toEqual(['example.com:8443']);
    expect(host('http://127.0.0.1:3000/a')).toEqual(['127.0.0.1:3000']);
    expect(host('http://[::1]:3000/a')).toEqual(['[::1]:3000']);
    expect(host('https://example.com./a')).toEqual(['example.com.']);
  });

  it('writes the host once, after the words, in a left-to-right span the words cannot reorder, and never clips it', () => {
    const hebrew = made('https://evil.test:8443/', '\u{5e9}\u{5dc}\u{5d5}\u{5dd} \u{5e2}\u{5d5}\u{5dc}\u{5dd}');
    expect([hebrew.hosts, hebrew.label, hebrew.text]).toEqual([
      [{ text: 'evil.test:8443', dir: 'ltr' }],
      '\u{5e9}\u{5dc}\u{5d5}\u{5dd} \u{5e2}\u{5d5}\u{5dc}\u{5dd}',
      '\u{5e9}\u{5dc}\u{5d5}\u{5dd} \u{5e2}\u{5d5}\u{5dc}\u{5dd} evil.test:8443',
    ]);
    const node = asFake(link(doc, 'https://evil.test/', 'Words'));
    expect(Array.from(node.children).map((kid) => [kid.tagName, kid.getAttribute('dir'), kid.className])).toEqual([
      ['SPAN', 'auto', ''],
      ['SPAN', 'ltr', 'asha-link-host'],
    ]);
    const long = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example`;
    expect(made(`https://${long}/`, 'Words').hosts).toEqual([{ text: long, dir: 'ltr' }]);
  });

  it('cuts a long text after 120 code points with an ellipsis, so that the host stays in view', () => {
    const cut = (text: string): string => made('https://evil.test/', text).label;
    const letters = 'a'.repeat(LONG_TEXT);
    expect(cut(letters)).toBe(`${'a'.repeat(MAX_LABEL)}\u{2026}`);
    expect(Array.from(cut('b'.repeat(MAX_LABEL + 1)))).toHaveLength(MAX_LABEL + 1);
    expect(cut('c'.repeat(MAX_LABEL))).toBe('c'.repeat(MAX_LABEL));
    const faces = '\u{1f600}'.repeat(MAX_LABEL + 80);
    expect(cut(faces)).toBe(`${'\u{1f600}'.repeat(MAX_LABEL)}\u{2026}`);
    const long = made('https://evil.test/', letters);
    expect([long.hosts, long.text.length]).toEqual([
      [{ text: 'evil.test', dir: 'ltr' }],
      MAX_LABEL + 1 + 1 + 'evil.test'.length,
    ]);
  });

  it('makes its element in the document it is given', () => {
    const other = new AppWindow().document.asDocument();
    expect(asFake(link(other, 'https://example.com/', 'x')).ownerDocument).toBe(other);
    expect(asFake(link(other, 'javascript:alert(1)', 'x')).ownerDocument).toBe(other);
  });
});
