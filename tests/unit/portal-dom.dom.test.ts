// The page's DOM helpers (src/portal/dom.ts; docs/plans/archive/portal.md R13), against a fake DOM (tests/helpers/fake-dom.ts):
// an element made with its attributes and children, text as text nodes and never markup, and none given when none are;
// byId's element of the kind asked, and its error naming the kind and id when the page lacks it; appendText keeping a
// log that was scrolled to its end at the end, and leaving one the reader scrolled up where it was; clear; show.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appendText, byId, clear, el, show } from '../../src/portal/dom.js';
import { FAKE_ELEMENT_KINDS, FakeDocument, FakeElement, FakeText, asElement } from '../helpers/fake-dom.js';

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('el: an element with its attributes and children', () => {
  it('sets each attribute and appends text as a text node, an element as itself, in order', () => {
    const doc = new FakeDocument();
    const child = doc.createElement('b');
    const node = el(doc.asDocument(), 'p', { class: 'line', 'data-x': '<i>' }, '<b>hi</b>', asElement(child), 'end');
    const fake = node as unknown as FakeElement;
    expect([
      fake.tagName,
      fake.getAttribute('class'),
      fake.getAttribute('data-x'),
      fake.childNodes.map((c) => (c instanceof FakeText ? `text:${c.data}` : `element:${c.tagName}`)),
      child.parentNode === fake,
    ]).toEqual(['P', 'line', '<i>', ['text:<b>hi</b>', 'element:B', 'text:end'], true]);
  });

  it('with no attributes and no children: a bare element', () => {
    const doc = new FakeDocument();
    const fake = el(doc.asDocument(), 'div') as unknown as FakeElement;
    expect([fake.tagName, fake.getAttribute('class'), fake.childNodes]).toEqual(['DIV', null, []]);
  });
});

describe('byId: the page’s own element of the kind asked', () => {
  it('returns the element with the id when it is of the kind', () => {
    const doc = new FakeDocument();
    const button = doc.createElement('button');
    button.setAttribute('id', 'go');
    doc.body.append(button);
    expect(byId(doc.asDocument(), 'go', HTMLButtonElement)).toBe(button);
  });

  it('throws naming the kind and the id when no element has the id', () => {
    const doc = new FakeDocument();
    expect(() => byId(doc.asDocument(), 'missing', HTMLButtonElement)).toThrow(
      new Error('the page has no HTMLButtonElement #missing'),
    );
  });

  it('throws naming the kind and the id when the element is of another kind', () => {
    const doc = new FakeDocument();
    const div = doc.createElement('div');
    div.setAttribute('id', 'go');
    doc.body.append(div);
    expect(() => byId(doc.asDocument(), 'go', HTMLInputElement)).toThrow(
      new Error('the page has no HTMLInputElement #go'),
    );
  });
});

describe('appendText: a scrolled-down log stays scrolled down', () => {
  /** The log's visible height and its content's, in px (nothing lays the page out: the test sets them). */
  const VIEW = 100;
  const CONTENT = 300;
  /** The furthest from the end a log counts as at its end. */
  const SLACK = 4;
  const AT_END = CONTENT - VIEW - SLACK;

  /** A log of VIEW px scrolled to `top`, its content CONTENT px tall. */
  const log = (top: number): FakeElement => {
    const node = new FakeDocument().createElement('pre');
    node.append('before');
    node.clientHeight = VIEW;
    node.scrollTop = top;
    node.scrollHeight = CONTENT;
    return node;
  };

  it('at its end (within 4 px): the text appended as a text node, and the log scrolled to its end', () => {
    const node = log(AT_END);
    appendText(asElement(node), '<b>x</b>');
    expect([node.textContent, node.childNodes.at(-1) instanceof FakeText, node.scrollTop]).toEqual([
      'before<b>x</b>',
      true,
      CONTENT,
    ]);
  });

  it('scrolled up by the reader (more than 4 px from the end): the text appended, the scroll left where it was', () => {
    const node = log(AT_END - 1);
    appendText(asElement(node), 'more');
    expect([node.textContent, node.scrollTop]).toEqual(['beforemore', AT_END - 1]);
  });
});

describe('clear and show', () => {
  it('clear empties an element of every child', () => {
    const doc = new FakeDocument();
    const node = doc.createElement('div');
    node.append('a', doc.createElement('span'));
    clear(asElement(node));
    expect(node.childNodes).toEqual([]);
  });

  it('show sets hidden to the opposite of shown', () => {
    const node = new FakeDocument().createElement('div');
    show(asElement(node), false);
    const hidden = node.hidden;
    show(asElement(node), true);
    expect([hidden, node.hidden]).toEqual([true, false]);
  });
});
