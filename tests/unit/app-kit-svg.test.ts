// The one place an application's page makes an SVG node (src/app-kit/svg.ts): an element of the SVG namespace of a tag
// and an attribute set from the lists written out there, and nothing else, so that a page which sets no markup and no
// computed attribute can still draw. On the apps' fake DOM (tests/fixtures/apps/app-dom.ts).

import { describe, expect, it } from 'vitest';

import { svgNode, type SvgAttribute, type SvgTag } from '../../src/app-kit/svg.js';
import { AppWindow, asFake } from '../fixtures/apps/app-dom.js';

const doc = new AppWindow().document.asDocument();
const SVG = 'http://www.w3.org/2000/svg';

const ATTRIBUTES: readonly SvgAttribute[] = [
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
];

/** The outcome of a call, as the message it threw or the text `made`. */
const outcome = (make: () => unknown): string => {
  try {
    make();
    return 'made';
  } catch (error) {
    return error instanceof Error ? error.message : 'not an Error';
  }
};

describe('svgNode', () => {
  it.each(['svg', 'path', 'circle'] as const)(
    'makes a %s element of the SVG namespace, with no attribute it was not given',
    (tag) => {
      const node = asFake(svgNode(doc, tag, {}));
      expect([node.namespaceURI, node.tagName, node.getAttribute('class'), node.children.length]).toEqual([
        SVG,
        tag,
        null,
        0,
      ]);
    },
  );

  it('sets each attribute of its list, by its name, and no other', () => {
    const given = Object.fromEntries(ATTRIBUTES.map((name) => [name, `v-${name}`]));
    const node = asFake(svgNode(doc, 'path', given));
    expect(ATTRIBUTES.map((name) => [name, node.getAttribute(name)])).toEqual(
      ATTRIBUTES.map((name) => [name, `v-${name}`]),
    );
  });

  it('sets nothing for an attribute it was not given, and an empty value is a value', () => {
    const node = asFake(svgNode(doc, 'circle', { r: '', cx: '5' }));
    expect([node.getAttribute('r'), node.getAttribute('cx'), node.getAttribute('cy')]).toEqual(['', '5', null]);
  });

  it('throws for a tag that takes an address or runs code, and for one that is none', () => {
    const tags = ['a', 'use', 'image', 'script', 'foreignObject', 'style', 'animate', 'set', '', 'constructor'];
    expect(tags.map((tag) => outcome(() => svgNode(doc, tag as SvgTag, {})))).toEqual(
      tags.map((tag) => `svgNode: no ${JSON.stringify(tag)} element is made here`),
    );
  });

  it('throws for an attribute that is an address, a style, an event handler or any name outside its list', () => {
    const names = [
      'href',
      'xlink:href',
      'src',
      'style',
      'onload',
      'onclick',
      'class',
      'id',
      'transform',
      'constructor',
      '__proto__',
      '',
    ];
    expect(names.map((name) => outcome(() => svgNode(doc, 'path', { [name]: 'x' })))).toEqual(
      names.map((name) => `svgNode: no ${JSON.stringify(name)} attribute is set here`),
    );
  });

  it.each([
    ['viewBox', '0 0 24 24'],
    ['d', 'M15 18l-6-6 6-6'],
    ['d', 'M3.5 4h17M3.5 12h17M3.5 20h17'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke', '#1a2b3c'],
    ['fill', 'rgb(10, 20, 30)'],
    ['fill', 'rgba(10, 20, 30, 0.5)'],
    ['fill', 'hsl(120, 50%, 50%)'],
    ['fill', 'hsla(120, 50%, 50%, 0.5)'],
    ['stroke', 'var(--c-fg)'],
    ['stroke-width', 'calc(1px + 0.5px)'],
    ['stroke-width', 'calc((1 + 2) - (3 - 1))'],
    ['fill', 'RGB(1, 2, 3)'],
    ['fill', 'Var(--c-accent)'],
    ['stroke-width', '1.5'],
    ['stroke-linecap', 'round'],
    ['r', '50%'],
    ['width', ''],
  ])('sets %s to %j, a value a drawing needs', (name, value) => {
    const node = asFake(svgNode(doc, 'path', { [name]: value }));
    expect(node.getAttribute(name)).toBe(value);
  });

  it.each([
    ['fill', 'url(https://evil.example/x.svg#p)'],
    ['fill', 'url(#p)'],
    ['stroke', 'URL(#p)'],
    ['fill', 'u\u{72}l (#p)'],
    ['d', 'javascript:alert(1)'],
    ['d', 'data:text/html,x'],
    ['fill', '<b>'],
    ['fill', 'a;b'],
    ['fill', "'x'"],
    ['fill', '"x"'],
    ['d', 'M0 0\\1'],
    ['d', 'M0 0 {}'],
    ['fill', 'a=b'],
    ['d', 'M0 0\u{202e}'],
    ['d', 'M0 0\u{200b}'],
    ['fill', 'https://evil.example/'],
    ['fill', 'src(x)'],
    ['fill', 'paint(x)'],
    ['fill', 'element(#a)'],
    ['fill', 'cross-fade(a, b)'],
    ['fill', 'image-set(a 1x)'],
    ['fill', 'rgb(1, 2, 3) url(#p)'],
    ['fill', 'calc(1 + src(x))'],
    ['fill', 'rgbx(1, 2, 3)'],
    ['fill', 'xrgb(1, 2, 3)'],
  ])('refuses %s set to %j, which a drawing never needs and a page could be given by data', (name, value) => {
    expect(outcome(() => svgNode(doc, 'path', { [name]: value }))).toBe(
      `svgNode: the ${JSON.stringify(name)} attribute takes no value like ${JSON.stringify(value)}`,
    );
  });

  it('makes its element in the document it is given', () => {
    const other = new AppWindow().document.asDocument();
    expect(asFake(svgNode(other, 'svg', {})).ownerDocument).toBe(other);
  });
});
