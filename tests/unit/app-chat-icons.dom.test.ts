// The Chat page's icons (docs/plans/chat.md, Part 3): each glyph of the mock (chat-v1.html), drawn with
// createElementNS as an `svg` that no screen reader reads and that takes the colour of the text around it, so that no
// markup string and no address ever reaches the page. On the apps' fake DOM (tests/fixtures/apps/app-dom.ts).

import { describe, expect, it } from 'vitest';

import { ICON_NAMES, icon } from '../../modules/app_chat/src/icons.js';
import { asFake, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';

const SVG = 'http://www.w3.org/2000/svg';
const doc = strictWindow().document.asDocument();

/** The drawing of an icon as the test reads it: each child by its tag and the attributes the mock gives it. */
function drawn(node: AppElement): [string, Record<string, string | null>][] {
  return node.children.map((child) => [
    child.tagName,
    Object.fromEntries(
      ['d', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'rx', 'fill', 'stroke', 'stroke-width'].flatMap((name) => {
        const value = child.getAttribute(name);
        return value === null ? [] : [[name, value]];
      }),
    ) as Record<string, string | null>,
  ]);
}

describe('icon', () => {
  it('names exactly the glyphs the mock has, chevron-left, close, chat, chats, send and more, then the page’s own user and robot', () => {
    expect(ICON_NAMES).toEqual(['chevron-left', 'close', 'chat', 'chats', 'send', 'more', 'user', 'robot']);
  });

  it.each(ICON_NAMES)('%s is an svg with aria-hidden true, in the SVG namespace, drawn in the text colour', (name) => {
    const svg = asFake(icon(doc, name));
    expect([svg.namespaceURI, svg.tagName, svg.getAttribute('aria-hidden'), svg.getAttribute('focusable')]).toEqual([
      SVG,
      'svg',
      'true',
      'false',
    ]);
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.children.length).toBeGreaterThan(0);
    expect(svg.children.map((child) => child.namespaceURI)).toEqual(svg.children.map(() => SVG));
    expect(svg.children.map((child) => child.getAttribute('stroke') ?? child.getAttribute('fill'))).toEqual(
      svg.children.map(() => 'currentColor'),
    );
    expect(svg.children.flatMap((child) => child.children)).toEqual([]);
  });

  it('draws the mock’s glyphs: the same paths, so that the page and the mock look alike', () => {
    expect(drawn(asFake(icon(doc, 'chevron-left')))).toEqual([
      ['path', { d: 'M15 6L9 12L15 18', stroke: 'currentColor', 'stroke-width': '2' }],
    ]);
    expect(drawn(asFake(icon(doc, 'close')))).toEqual([
      ['path', { d: 'M6 6l12 12M18 6L6 18', stroke: 'currentColor', 'stroke-width': '2' }],
    ]);
    expect(drawn(asFake(icon(doc, 'chat')))).toEqual([
      [
        'path',
        {
          d: 'M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 4V6a1 1 0 0 1 1-1Z',
          stroke: 'currentColor',
          'stroke-width': '1.8',
        },
      ],
    ]);
    expect(drawn(asFake(icon(doc, 'chats')))).toEqual([
      ['path', { d: 'M4 6h16M4 12h16M4 18h10', stroke: 'currentColor', 'stroke-width': '1.8' }],
    ]);
    expect(drawn(asFake(icon(doc, 'send')))).toEqual([
      ['path', { d: 'M4 12L20 4L13 20L11 13L4 12Z', stroke: 'currentColor', 'stroke-width': '1.6' }],
    ]);
    expect(drawn(asFake(icon(doc, 'more')))).toEqual([
      ['circle', { cx: '5', cy: '12', r: '1.7', fill: 'currentColor' }],
      ['circle', { cx: '12', cy: '12', r: '1.7', fill: 'currentColor' }],
      ['circle', { cx: '19', cy: '12', r: '1.7', fill: 'currentColor' }],
    ]);
  });

  it.each([
    ['chevron-left', '14'],
    ['close', '14'],
    ['chat', '16'],
    ['chats', '20'],
    ['send', '16'],
    ['more', '14'],
    ['user', '18'],
    ['robot', '18'],
  ] as const)('%s is drawn %s pixels square, and its lines are round at their ends and corners', (name, side) => {
    const svg = asFake(icon(doc, name));
    expect([svg.getAttribute('width'), svg.getAttribute('height')]).toEqual([side, side]);
    const paths = svg.children.filter((child) => child.tagName === 'path');
    expect(paths.map((path) => [path.getAttribute('stroke-linecap'), path.getAttribute('stroke-linejoin')])).toEqual(
      paths.map(() => ['round', 'round']),
    );
  });

  it('draws chat at stroke 1.6 at 24 pixels as the mock does, and at 1.8 at its other sizes; no other icon changes with its size', () => {
    const stroke = (name: 'chat' | 'chevron-left' | 'send', size?: number): (string | null)[] =>
      asFake(icon(doc, name, size)).children.map((child) => child.getAttribute('stroke-width'));
    expect([16, 20, undefined].map((size) => stroke('chat', size))).toEqual([['1.8'], ['1.8'], ['1.8']]);
    expect(stroke('chat', 24)).toEqual(['1.6']);
    expect([stroke('chevron-left', 24), stroke('chevron-left'), stroke('send', 24), stroke('send')]).toEqual([
      ['2'],
      ['2'],
      ['1.6'],
      ['1.6'],
    ]);
  });

  it('takes the size the place draws it at, as the mock draws chat at 16, 20 and 24, and refuses a size that is none', () => {
    const wanted = [16, 20, 24];
    expect(
      wanted.map((side) => [
        asFake(icon(doc, 'chat', side)).getAttribute('width'),
        asFake(icon(doc, 'chat', side)).getAttribute('height'),
      ]),
    ).toEqual(wanted.map((side) => [String(side), String(side)]));
    const none = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    const thrown = none.map((side) => {
      try {
        icon(doc, 'chat', side);
        return 'made an icon';
      } catch (error) {
        return error instanceof Error ? error.message : 'not an Error';
      }
    });
    expect(thrown).toEqual(none.map((side) => `icon: ${String(side)} is no size in pixels`));
  });

  it('draws the avatars of the two sides in one colour, the text’s (the owner, 2026-12-19): a person’s head and shoulders, a robot’s head', () => {
    expect(drawn(asFake(icon(doc, 'user')))).toEqual([
      ['circle', { cx: '12', cy: '8', r: '3.6', stroke: 'currentColor', 'stroke-width': '1.8' }],
      ['path', { d: 'M4.5 20.5c0-4.1 3.4-6.5 7.5-6.5s7.5 2.4 7.5 6.5', stroke: 'currentColor', 'stroke-width': '1.8' }],
    ]);
    const robot = drawn(asFake(icon(doc, 'robot')));
    // The head, the antenna and its ball, two eyes, the mouth and the ears: strokes and fills of the one colour, no other.
    expect(robot.map(([tag]) => tag)).toEqual(['path', 'path', 'circle', 'circle', 'circle', 'path', 'path']);
    expect(robot.map(([, attributes]) => attributes['stroke'] ?? attributes['fill'])).toEqual(
      robot.map(() => 'currentColor'),
    );
    expect(robot.filter(([tag]) => tag === 'circle').map(([, a]) => [a['cx'], a['cy']])).toEqual([
      ['12', '4.2'],
      ['9.3', '13.2'],
      ['14.7', '13.2'],
    ]);
    // Nothing is drawn outside the box of 24 the viewBox gives.
    const numbers = robot.flatMap(
      ([, a]) => [a['d'] ?? '', a['cx'] ?? '', a['cy'] ?? ''].join(' ').match(/\d+(?:\.\d+)?/gu) ?? [],
    );
    expect(numbers.map(Number).filter((n) => n > 24)).toEqual([]);
  });

  it('makes a new element at each call, and an unknown name throws', () => {
    expect(icon(doc, 'send')).not.toBe(icon(doc, 'send'));
    const unknown = ['', 'Send', 'chat ', 'constructor', '__proto__', 'toString', 'hasOwnProperty'];
    const thrown = unknown.map((name) => {
      try {
        icon(doc, name as 'send');
        return 'made an icon';
      } catch (error) {
        return error instanceof Error ? error.message : 'not an Error';
      }
    });
    expect(thrown).toEqual(unknown.map((name) => `icon: no icon is named ${JSON.stringify(name)}`));
  });
});
