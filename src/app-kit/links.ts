// The one place an application's page makes a link. Its address and its text come from a model that has read hostile
// pages, so a page never sets an address itself: the apps guard (tests/unit/apps-guard.test.ts) lets this file alone
// set `href`, `target` and `rel`, and refuses them everywhere else, and `link` gives back an `a` only for an address
// that is plainly an http or https one.
//
// What it refuses, each as plain text in a `span` and never as an error: any other scheme (`javascript:`, `data:`,
// `blob:`, `file:`); an address with no `://` straight after an http or https scheme and a first character of the host
// (`//host`, `/path`, `https:host`, `https:///host`: the parser reads the last two as `https://host/`, which the person
// who reads the address did not write); a name or a password before the host (`https://paypal.com@evil.example/` goes to
// evil.example); a backslash (the parser reads it as a slash, so `https://a.example\@b.example/` goes to a.example); a
// control character, line break, space, or any character that draws nothing or reorders (zero-width, bidirectional,
// variation selector, tag, fillers), but the two joiners a Persian, Sinhala or emoji address needs, anywhere in it (the
// parser deletes tabs and line breaks, and maps a soft hyphen or a zero-width space out of a host, so what is read is
// not what is opened); and a host with an empty label (`https://a..b/`, `https://./`), which cannot load. A space or a
// line break at either end of an address makes it text, so a caller trims what it was given. What is opened is always
// the address as the parser serialised it: a click goes where `href` says.
//
// The text is a model's claim, so it is cleaned and checked too: what hides, fills or reorders is taken out (the marks
// and joiners that ordinary Arabic, Hebrew, Persian, Indic and emoji text needs stay), and a text with no letter,
// number, punctuation or symbol left shows the address alone. A text that is written as another address, that is one
// that holds `://` or begins with a scheme (`https:`, `hxxps:`, `ftp:`), with `www.`, or with a host and then a path, a
// query, a fragment or a port, is plain text and no link unless that host is the address's own or a parent of it.
//
// Every other text is a link that says where it goes: the link writes the address's real host after the words, in a
// span of its own (`asha-link-host`, left to right, as the parser gave it, with the port when it is not the scheme's
// own), never cut, while the words are cut at 120 code points. A name such as `Node.js` is a link like any other. Two
// texts get no host after them: one that is, whole and in plain ASCII, the address's host with its port (`www.`
// ignored, so no parent, no shared host such as `github.io`, no other script and no other port), and a citation's number
// of one to three digits, whose element holds the host in its `title`. The kit has no style sheet: the page's carries
// the rules.
//
// A caller's one duty: link only an address the server offered, never one found in a model's words. It shows no host
// of its own beside the link. This leaves a lookalike host (`xn--` for a Cyrillic letter) and an address on the
// loopback or a private network as they are, and shows them in the host span, which is what lets a person see them.

/** The longest address that becomes a link, in UTF-16 units: a browser's usual limit, above the 1,024 of a source's address. */
export const MAX_ADDRESS = 2048;

// A character no address a person meant holds: a control (C0, DEL, C1), a space or line separator, a lone surrogate (the
// parser turns it into U+FFFD), a backslash, and any format or default-ignorable character (soft hyphen, zero-width,
// bidirectional marks, embeddings, overrides and isolates, byte order mark, variation selectors, fillers, tag characters,
// which the parser drops from a host) but the zero-width non-joiner and joiner.
const NOT_IN_AN_ADDRESS =
  // Accepts "a", "%20", "\u{e9}" and "\u{200d}"; rejects "\n", " ", "\u{202e}" and "\u{fe0f}".
  // Tester: https://regex101.com/?flavor=javascript&regex=%5B%5C%5C%5Cp%7BCc%7D%5Cp%7BZs%7D%5Cp%7BZl%7D%5Cp%7BZp%7D%5Cp%7BCs%7D%5D%7C%28%3F%21%5B%5Cu%7B200c%7D%5Cu%7B200d%7D%5D%29%5B%5Cp%7BCf%7D%5Cp%7BDefault_Ignorable_Code_Point%7D%5D&flags=u&testString=a%2520%C3%A9%E2%80%8D%0A%E2%80%AE
  /[\\\p{Cc}\p{Zs}\p{Zl}\p{Zp}\p{Cs}]|(?![\u{200c}\u{200d}])[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
// An address that begins as the plain form: the scheme, `://`, and a first character of the host that is no slash.
// Accepts "https://a.example" and "HTTP://a"; rejects "https:a.example", "https:///a" and "//a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Ehttps%3F%3A%5C%2F%5C%2F%5B%5E%2F%5C%5C%5D&flags=i&testString=https%3A%2F%2Fa.example%0Ahttps%3Aa.example%0Ahttps%3A%2F%2F%2Fa%0A%2F%2Fa
const PLAIN_WEB_ADDRESS = /^https?:\/\/[^/\\]/i;
// What hides, fills or reorders in a text, taken out, but what words need: the two joiners of emoji and Persian and
// Indic words, the variation selectors of emoji presentation, the left-to-right, right-to-left and Arabic letter marks
// that one strong mark in a mixed text needs, the Arabic number signs and end-of-ayah marks, and the tag run of the
// flags of England, Scotland and Wales, kept whole in group 1. What goes: the other format and default-ignorable
// characters (zero-width, soft hyphen, embeddings, overrides and isolates, byte order mark, word joiner, other tag
// characters, fillers, the Braille blank and the object replacement character, which draw nothing or a blank).
const HIDDEN_OR_REORDERING =
  // Accepts "\u{202e}", "\u{200b}" and "\u{3164}"; rejects "a", "\u{200d}" and "\u{200e}".
  // Tester: https://regex101.com/?flavor=javascript&regex=%28%5Cu%7B1f3f4%7D%5Cu%7Be0067%7D%5Cu%7Be0062%7D%28%3F%3A%5Cu%7Be0065%7D%5Cu%7Be006e%7D%5Cu%7Be0067%7D%7C%5Cu%7Be0073%7D%5Cu%7Be0063%7D%5Cu%7Be0074%7D%7C%5Cu%7Be0077%7D%5Cu%7Be006c%7D%5Cu%7Be0073%7D%29%5Cu%7Be007f%7D%29%7C%5B%5Cu%7B2800%7D%5Cu%7Bfffc%7D%5D%7C%28%3F%21%5B%5Cu%7B200c%7D%5Cu%7B200d%7D%5D%7C%5B%5Cu%7Bfe0e%7D%5Cu%7Bfe0f%7D%5D%7C%5B%5Cu%7B200e%7D%5Cu%7B200f%7D%5Cu%7B61c%7D%5D%7C%5B%5Cu%7B600%7D-%5Cu%7B605%7D%5Cu%7B6dd%7D%5Cu%7B70f%7D%5Cu%7B890%7D%5Cu%7B891%7D%5Cu%7B8e2%7D%5D%29%5B%5Cp%7BCf%7D%5Cp%7BDefault_Ignorable_Code_Point%7D%5D&flags=gu&testString=a%E2%80%AE%E2%80%8B%E3%85%A4%0A%E2%80%8D%E2%80%8E
  /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\u{2800}\u{fffc}]|(?![\u{200c}\u{200d}]|[\u{fe0e}\u{fe0f}]|[\u{200e}\u{200f}\u{61c}]|[\u{600}-\u{605}\u{6dd}\u{70f}\u{890}\u{891}\u{8e2}])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// A run of controls, spaces and line separators, which a text shows as one space.
// Accepts "\n\r" and "  "; rejects "a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BCc%7D%5Cp%7BZs%7D%5Cp%7BZl%7D%5Cp%7BZp%7D%5D%2B&flags=gu&testString=a%0A%0Db%20%20c
const BLANKS = /[\p{Cc}\p{Zs}\p{Zl}\p{Zp}]+/gu;
// A character that a reader does not see, whatever a browser does with it.
// Accepts "\u{200d}" and "\u{3164}"; rejects "a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Cp%7BDefault_Ignorable_Code_Point%7D&flags=gu&testString=a%E2%80%8D%E3%85%A4b
const UNSEEN = /\p{Default_Ignorable_Code_Point}/gu;
// A character that shows something: a letter, number, punctuation mark or symbol.
// Accepts "a", "7", "!" and "\u{1f600}"; rejects "\u{200d}" and "\u{2800}".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Cp%7BL%7D%5Cp%7BN%7D%5Cp%7BP%7D%5Cp%7BS%7D%5D&flags=u&testString=a%E2%80%8D%E2%A0%80
const SHOWS = /[\p{L}\p{N}\p{P}\p{S}]/u;
// A host with a path, query, fragment or port after it, at the start of a text, in capture 1: dot-joined labels of
// letters, numbers and hyphens ending in two letters or more.
// Accepts "nodejs.org/en" and "a.b.example:8080"; rejects "nodejs.org", "Node.js 26" and "3.13".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%28%5B%5Cp%7BL%7D%5Cp%7BN%7D-%5D%2B%28%3F%3A%5C.%5B%5Cp%7BL%7D%5Cp%7BN%7D-%5D%2B%29%2A%5C.%5Cp%7BL%7D%7B2%2C%7D%29%28%3F%3D%5B%2F%3F%23%5D%7C%3A%5Cd%29&flags=u&testString=nodejs.org%2Fen%0Aa.b.example%3A8080%0Anodejs.org%0ANode.js%2026%0A3.13
const HOST_AND_MORE = /^([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,})(?=[/?#]|:\d)/u;
// A host written with `www.` at the start of a text, a path or not.
// Accepts "www.paypal.com" and "WWW.A.example/x"; rejects "paypal.com" and "www.a".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Ewww%5C.%28%3F%3A%5B%5Cp%7BL%7D%5Cp%7BN%7D-%5D%2B%5C.%29%2A%5Cp%7BL%7D%7B2%2C%7D&flags=iu&testString=www.paypal.com%0AWWW.A.example%2Fx%0Apaypal.com%0Awww.a
const WWW_HOST = /^www\.(?:[\p{L}\p{N}-]+\.)*\p{L}{2,}/iu;
// A text that is a host in plain ASCII and nothing else: letters, digits and hyphens in dot-joined labels, the last of
// two letters or more, in any case; no other letter or script, no joiner, no port and no path.
// Accepts "nodejs.org", "NodeJS.org" and "docs.nodejs.org"; rejects "nodejs.org/", "Node.js 26" and a Cyrillic "o" in it.
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z0-9-%5D%2B%28%3F%3A%5C.%5Ba-z0-9-%5D%2B%29%2A%5C.%5Ba-z%5D%7B2%2C%7D%24&flags=i&testString=nodejs.org%0ANodeJS.org%0Adocs.nodejs.org%0Anodejs.org%2F%0ANode.js%2026%0A%D0%BE.org
const ASCII_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
// A text that begins with a scheme, a space before its colon allowed, in any case, as a link spells it or hides it.
// Accepts "https://a", "hxxps://a", "https :a" and "FTP:a"; rejects "http" and "Node.js".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%28%3F%3Ahttps%3F%7Chxxps%3F%7Cftps%3F%29%5Cs%2A%3A&flags=i&testString=https%3A%2F%2Fa%0Ahxxps%3A%2F%2Fa%0Ahttps%20%3Aa%0AFTP%3Aa%0Ahttp%0ANode.js
const SCHEME_FIRST = /^(?:https?|hxxps?|ftps?)\s*:/i;
// A citation's number: one to three ASCII digits (no `u` flag, so `\d` is `[0-9]`) and nothing else.
// Accepts "1" and "123"; rejects "1234", "[1]" and "a1".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5Cd%7B1%2C3%7D%24&flags=&testString=1%0A123%0A1234%0A%5B1%5D%0Aa1
const CITATION = /^\d{1,3}$/;

/** The most code points of a link's words that are shown: a longer text is cut, so that the host after it stays in view. */
const MAX_LABEL = 120;

/** The address as the parser read it when `url` is plainly an http or https one a click may open; undefined otherwise. */
function webAddress(url: string): URL | undefined {
  if (url.length > MAX_ADDRESS || NOT_IN_AN_ADDRESS.test(url) || !PLAIN_WEB_ADDRESS.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // An address the parser refuses (no host, a bad port or escape) is not one to open: plain text, as any other.
    return undefined;
  }
  const host = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname;
  const labelled = host.split('.').every((label) => label !== '');
  return parsed.username === '' && parsed.password === '' && labelled ? parsed : undefined;
}

/** The text with what hides or reorders removed, every run of blanks one space, and no blank at either end. */
function readable(text: string): string {
  return text
    .replaceAll(HIDDEN_OR_REORDERING, (_match, flag: string | undefined) => flag ?? '')
    .replaceAll(BLANKS, ' ')
    .trim();
}

/** The text as a reader's eye compares it with a host: nothing unseen, full-width forms folded, U+3002 a dot. */
const skeleton = (text: string): string => text.replaceAll(UNSEEN, '').normalize('NFKC').replaceAll('\u{3002}', '.');

/** A host without its `www.`, the form two sites are compared in. */
const bare = (host: string): string => (host.startsWith('www.') ? host.slice('www.'.length) : host);

/** The host `claimed` is as the parser reads it; empty when the parser refuses it, which is no host of the address's. */
function hostOf(claimed: string): string {
  try {
    return new URL(`https://${claimed}`).hostname;
  } catch {
    // A host the parser refuses cannot be the address's own: the caller reads it as another.
    return '';
  }
}

/** Whether the host `claimed` is the address's host or a parent of it, `www.` ignored. */
function isOwn(claimed: string, address: URL): boolean {
  const own = bare(address.hostname);
  return claimed !== '' && (bare(claimed) === own || own.endsWith(`.${bare(claimed)}`));
}

/** Whether `text` is written as another address than `address`: `://`, a scheme, `www.` or a host with more after it. */
function claimsAnother(text: string, address: URL): boolean {
  const seen = skeleton(text);
  if (seen.includes('://') || SCHEME_FIRST.test(seen)) return true;
  const claimed = HOST_AND_MORE.exec(seen)?.[1] ?? WWW_HOST.exec(seen)?.[0];
  return claimed !== undefined && !isOwn(hostOf(claimed), address);
}

/**
 * Whether the whole text is the address's host and nothing else, the one text that needs no host after it: plain ASCII
 * as the person reads it (no joiner, no full-width or other-script letter, so no lookalike), equal to the host as the
 * parser gives it, port included, `www.` ignored. A parent of the host, a shared host or public suffix such as
 * `github.io`, and the name on another port are not it: the real host is written after them.
 */
function isTheHost(text: string, address: URL): boolean {
  return ASCII_HOST.test(text) && bare(text.toLowerCase()) === bare(address.host);
}

/** The text, or its first MAX_LABEL code points and an ellipsis when it is longer. */
function cut(text: string): string {
  const letters = Array.from(text);
  return letters.length > MAX_LABEL ? `${letters.slice(0, MAX_LABEL).join('')}\u{2026}` : text;
}

/**
 * A link to `url` showing `text`, as an `a` that opens a new tab with no opener and no referrer when `url` is an http or
 * https address of the plain form and `text` is not written as another address, else the text alone in a `span`. The
 * text goes in as text, cleaned of what hides or reorders characters, cut when long, in a `span` of its own, and the
 * host the address is read to have follows it in another, except after a text that is that host in plain ASCII and
 * after a citation's number, whose `title` holds the host. A text with nothing in it that shows is the address alone.
 */
export function link(doc: Document, url: string, text: string): HTMLElement {
  const address = webAddress(url);
  const shown = readable(text);
  if (address === undefined || claimsAnother(shown, address)) {
    const plain = doc.createElement('span');
    plain.setAttribute('dir', 'auto');
    plain.textContent = shown;
    return plain;
  }
  const anchor = doc.createElement('a');
  anchor.setAttribute('href', address.href);
  anchor.setAttribute('target', '_blank');
  anchor.setAttribute('rel', 'noopener noreferrer');
  anchor.setAttribute('dir', 'auto');
  if (!SHOWS.test(shown)) {
    anchor.textContent = address.href;
    return anchor;
  }
  const words = doc.createElement('span');
  words.setAttribute('dir', 'auto');
  words.textContent = cut(shown);
  anchor.append(words);
  if (CITATION.test(shown)) {
    anchor.setAttribute('title', address.host);
  } else if (!isTheHost(shown, address)) {
    const where = doc.createElement('span');
    where.setAttribute('dir', 'ltr');
    where.className = 'asha-link-host';
    where.textContent = address.host;
    anchor.append(' ', where);
  }
  return anchor;
}
