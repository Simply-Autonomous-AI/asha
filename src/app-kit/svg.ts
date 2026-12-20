// The one place an application's page makes an SVG node: the page sets no markup, so a drawing is built with
// createElementNS, and every attribute of it is set by a name written out here, never by one that is computed. The
// apps guard (tests/unit/apps-guard.test.ts) lets this file alone set these names and refuses them everywhere else. An
// SVG element that takes an address or runs code (`a`, `use`, `image`, `script`, `foreignObject`, `style`) cannot be
// made through it, and neither can an attribute that does (`href`, `src`, `style`, an event handler): a page that
// needs another tag or name adds it here, in the commit that needs it, with a test. A value is held to what a drawing
// needs, whatever it came from: letters, digits, spaces and the signs of a number, a path or a colour, and brackets that
// group or call `rgb`, `rgba`, `hsl`, `hsla`, `var` or `calc` and no other function (`url` takes a paint server or a
// clip from an address, `src` and `image-set` an image), and never a scheme.

const SVG_NS = 'http://www.w3.org/2000/svg';

// A value a drawing needs: word characters, spaces and the signs of a number, a path, a colour or a function's brackets.
// Accepts "0 0 24 24", "M15 18l-6-6", "#fff" and "rgb(1, 2, 3)"; rejects "javascript:x", "<b>", "a;b" and "'x'".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5B%5Cw%5Cs.%2C%23%25%2B%28%29-%5D%2A%24&flags=&testString=0%200%2024%2024%0AM15%2018l-6-6%0A%23fff%0Argb%281%2C%202%2C%203%29%0Ajavascript%3Ax%0A%3Cb%3E%0Aa%3Bb%0A%27x%27
const PLAIN_VALUE = /^[\w\s.,#%+()-]*$/;
// What ends the name before a bracket: anything that is not a letter, a digit, an underscore or a hyphen.
// Accepts (as a split point) the space in "calc 1" and the comma in "rgb,1"; rejects "calc" and "cross-fade".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5E%5Cw-%5D&flags=u&testString=calc%0Argb%281%2C%202%0A--c-fg
const NOT_A_NAME = /[^\w-]/u;
// A name that holds a letter, as a function's does; a number or a minus sign before a bracket only groups.
// Accepts "rgb", "src" and "--c-fg"; rejects "10", "-" and "".
// Tester: https://regex101.com/?flavor=javascript&regex=%5Ba-z_%5D&flags=i&testString=rgb%0A--x%0A10%0A-
const LETTER = /[a-z_]/i;
/** The only functions a value may call. */
const FUNCTIONS: ReadonlySet<string> = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'var', 'calc']);

/** Whether every bracket of `value` groups or opens one of the six functions: no other name stands before one. */
const callsOnlyTheSix = (value: string): boolean =>
  value
    .split('(')
    .slice(0, -1)
    .every((before) => {
      const name = before.trimEnd().split(NOT_A_NAME).at(-1) ?? '';
      return !LETTER.test(name) || FUNCTIONS.has(name.toLowerCase());
    });

/** What each attribute does, by its name: the whole set a drawing may carry. */
const SETTERS = {
  viewBox: (node: Element, value: string): void => {
    node.setAttribute('viewBox', value);
  },
  width: (node: Element, value: string): void => {
    node.setAttribute('width', value);
  },
  height: (node: Element, value: string): void => {
    node.setAttribute('height', value);
  },
  fill: (node: Element, value: string): void => {
    node.setAttribute('fill', value);
  },
  focusable: (node: Element, value: string): void => {
    node.setAttribute('focusable', value);
  },
  stroke: (node: Element, value: string): void => {
    node.setAttribute('stroke', value);
  },
  'stroke-width': (node: Element, value: string): void => {
    node.setAttribute('stroke-width', value);
  },
  'stroke-linecap': (node: Element, value: string): void => {
    node.setAttribute('stroke-linecap', value);
  },
  'stroke-linejoin': (node: Element, value: string): void => {
    node.setAttribute('stroke-linejoin', value);
  },
  d: (node: Element, value: string): void => {
    node.setAttribute('d', value);
  },
  cx: (node: Element, value: string): void => {
    node.setAttribute('cx', value);
  },
  cy: (node: Element, value: string): void => {
    node.setAttribute('cy', value);
  },
  r: (node: Element, value: string): void => {
    node.setAttribute('r', value);
  },
} as const;

/** An attribute a drawing may carry. */
export type SvgAttribute = keyof typeof SETTERS;
/** The tags a drawing may be made of. */
export type SvgTag = 'svg' | 'path' | 'circle';

/** The tags `svgNode` makes, as a set, for a caller that is not typed. */
const TAGS: ReadonlySet<string> = new Set<SvgTag>(['svg', 'path', 'circle']);

/**
 * A new SVG element of `tag` with `attributes`. A tag or an attribute outside the lists above, or a value outside the
 * plain form, throws: a tag or a name is a mistake in the page, which a type already refuses, and a value is one a page
 * was given as data and must not set.
 */
export function svgNode(
  doc: Document,
  tag: SvgTag,
  attributes: Readonly<Partial<Record<SvgAttribute, string>>>,
): SVGElement {
  if (!TAGS.has(tag)) throw new Error(`svgNode: no ${JSON.stringify(tag)} element is made here`);
  const node = doc.createElementNS(SVG_NS, tag);
  Object.entries(attributes).forEach(([name, value]) => {
    if (!Object.hasOwn(SETTERS, name)) throw new Error(`svgNode: no ${JSON.stringify(name)} attribute is set here`);
    if (!PLAIN_VALUE.test(value) || !callsOnlyTheSix(value)) {
      throw new Error(`svgNode: the ${JSON.stringify(name)} attribute takes no value like ${JSON.stringify(value)}`);
    }
    SETTERS[name as SvgAttribute](node, value);
  });
  return node;
}
