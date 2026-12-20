// The row of sources under a reply (docs/plans/chat.md, Part 3): the word "Sources" and a pill for each source, as the
// mock draws it (chat-v1.html, `sources`): the source's number and its host. A pill is a link to the address the server
// saved, made by the kit's link() alone, the one place a page makes a link; an address it refuses (any scheme but http
// and https, a name before the host, a backslash, a character that hides) is the same pill as plain text, with no
// address behind it.
//
// A pill is its number and the host link() writes, for every address link() accepts, and nothing else: the page's title
// is the page's claim about itself, so it is never the words of a pill (link() turns a title that reads as another
// address into plain text, which would leave a pill with no host and no link), only its tooltip, made plain. The words
// of a pill are the address's own host, which link() needs no host after; where link() writes its own host after them (an
// address with a port, a name with no letter in its last label, `localhost`), the pill keeps that host alone, so the host
// is on a pill once whatever the address, and it is always the one link() wrote.

import { hostOf, plain } from './cards.js';
import { el, show } from './dom.js';
import type { Source } from './shapes.js';

import { link } from '../../../src/app-kit/links.js';

/** The class of the host link() writes after a text that is not the address's own host. */
const LINK_HOST = '.asha-link-host';

/** One source as a pill: its number, then its host, a link to its address when that is a web address. */
function pill(doc: Document, source: Source): HTMLElement {
  const node = link(doc, source.url, hostOf(source.url));
  node.classList.add('c-source');
  const written = node.querySelector<HTMLElement>(LINK_HOST);
  // link() wrote its host after words that repeat it: that host is the whole of the pill's text.
  if (written !== null) node.replaceChildren(written);
  const words = node.firstElementChild;
  if (words === null) {
    // An address link() refused is one span of text: it gets the pill's own place for the words.
    node.replaceChildren(el(doc, 'span', 'c-source__d', node.textContent));
  } else {
    words.classList.add('c-source__d');
  }
  node.prepend(el(doc, 'span', 'c-source__n', String(source.n)));
  const tooltip = plain(source.title);
  if (tooltip !== '') node.setAttribute('title', tooltip);
  return node;
}

/** The "Sources" label and a pill for each of `items`, in their order; hidden, and so showing no label, when there are none. */
export function sourcesRow(doc: Document, items: readonly Source[]): HTMLElement {
  const row = el(doc, 'div', 'c-msg__sources');
  row.append(el(doc, 'span', 'c-msg__sources-label', 'Sources'), ...items.map((source) => pill(doc, source)));
  show(row, items.length > 0);
  return row;
}
