// The Chat page's icons (docs/plans/chat.md, Part 3): the glyphs of the mock (chat-v1.html), each made as an `svg` by
// the kit's svgNode (createElementNS and named attributes), never from a markup string, so that a page which sets no
// markup by property still has its icons. An icon is hidden from a screen reader and drawn in the colour of the text
// around it; the control that holds it carries the name (dom.ts, `iconButton`). The `chats` glyph is the mock's local one,
// the three lines. `user` and `robot` are this page's own, not the mock's (the owner, 2026-12-19): the avatars of the
// person's messages and of the agent's (the robot is the header's portrait too, R299), in place of the mock's word YOU and its chat glyph; the bubble they stand in
// carries the name a reader hears ("You", "Chat"), so they are hidden like every other icon.

import { svgNode, type SvgAttribute, type SvgTag } from '../../../src/app-kit/svg.js';

/** What an icon is drawn with: the colour of the text it sits in. */
const INK = 'currentColor';

/** One drawn shape of an icon: its tag and the attributes the mock gives it. */
interface Mark {
  readonly tag: SvgTag;
  readonly attributes: Readonly<Partial<Record<SvgAttribute, string>>>;
}

/** An icon: the size the mock draws it at, its shapes in order, and the stroke the mock gives it at another size. */
interface Drawing {
  readonly size: string;
  readonly marks: readonly Mark[];
  readonly strokeAt?: Readonly<Record<string, string>>;
}

/** A line of the mock's, round at its ends and corners. */
const line = (d: string, width: string): Mark => ({
  tag: 'path',
  attributes: { d, stroke: INK, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
});

/** A dot of the mock's more glyph. */
const dot = (cx: string): Mark => ({ tag: 'circle', attributes: { cx, cy: '12', r: '1.7', fill: INK } });

/** A filled round mark at `cx`, `cy`: an eye, the ball of an antenna. */
const spot = (cx: string, cy: string, r: string): Mark => ({ tag: 'circle', attributes: { cx, cy, r, fill: INK } });

/** A drawn circle, not filled: a head. */
const ring = (cx: string, cy: string, r: string, width: string): Mark => ({
  tag: 'circle',
  attributes: { cx, cy, r, stroke: INK, 'stroke-width': width },
});

const DRAWINGS = {
  'chevron-left': { size: '14', marks: [line('M15 6L9 12L15 18', '2')] },
  close: { size: '14', marks: [line('M6 6l12 12M18 6L6 18', '2')] },
  chat: {
    size: '16',
    marks: [line('M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 4V6a1 1 0 0 1 1-1Z', '1.8')],
    // The mock's empty-state chat, at 24, is drawn thinner.
    strokeAt: { '24': '1.6' },
  },
  chats: { size: '20', marks: [line('M4 6h16M4 12h16M4 18h10', '1.8')] },
  send: { size: '16', marks: [line('M4 12L20 4L13 20L11 13L4 12Z', '1.6')] },
  more: { size: '14', marks: [dot('5'), dot('12'), dot('19')] },
  // The person: a head and shoulders.
  user: {
    size: '18',
    marks: [ring('12', '8', '3.6', '1.8'), line('M4.5 20.5c0-4.1 3.4-6.5 7.5-6.5s7.5 2.4 7.5 6.5', '1.8')],
  },
  // The agent: a robot's head with an antenna, two eyes, a mouth and its ears.
  robot: {
    size: '18',
    marks: [
      line(
        'M7 8.5h10a2.5 2.5 0 0 1 2.5 2.5v6A2.5 2.5 0 0 1 17 19.5H7A2.5 2.5 0 0 1 4.5 17v-6A2.5 2.5 0 0 1 7 8.5Z',
        '1.8',
      ),
      line('M12 8.5V5.5', '1.8'),
      spot('12', '4.2', '1.5'),
      spot('9.3', '13.2', '1.4'),
      spot('14.7', '13.2', '1.4'),
      line('M10.3 16.6h3.4', '1.6'),
      line('M2.5 12.5v3M21.5 12.5v3', '1.8'),
    ],
  },
} as const satisfies Readonly<Record<string, Drawing>>;

/** The names of the icons: the mock's in the order of its first use, then the page's own two. */
export const ICON_NAMES = Object.keys(DRAWINGS) as readonly IconName[];

export type IconName = keyof typeof DRAWINGS;

/**
 * The icon `name` as a new `svg` element: `aria-hidden="true"`, not focusable, its sides `size` pixels (the mock's own
 * for that icon when none is given: the mock draws `chat` at 16, 20 and 24 in three places, at stroke 1.6 for the 24,
 * and a stylesheet may give another), its shapes in the colour of the text. A name that is not an icon's, or a size that is not a whole number
 * above zero, throws: that is a mistake in the page, not something a server can send.
 */
export function icon(doc: Document, name: IconName, size?: number): SVGElement {
  if (!Object.hasOwn(DRAWINGS, name)) throw new Error(`icon: no icon is named ${JSON.stringify(name)}`);
  if (size !== undefined && !(Number.isInteger(size) && size > 0))
    throw new Error(`icon: ${String(size)} is no size in pixels`);
  const drawing: Drawing = DRAWINGS[name];
  const side = size === undefined ? drawing.size : String(size);
  const svg = svgNode(doc, 'svg', {
    viewBox: '0 0 24 24',
    width: side,
    height: side,
    fill: 'none',
    focusable: 'false',
  });
  svg.setAttribute('aria-hidden', 'true');
  const stroke = drawing.strokeAt?.[side];
  drawing.marks.forEach((mark) => {
    svg.append(
      svgNode(doc, mark.tag, stroke === undefined ? mark.attributes : { ...mark.attributes, 'stroke-width': stroke }),
    );
  });
  return svg;
}
