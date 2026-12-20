// The Chat page's stylesheet and palette (docs/plans/chat.md, part 3, T11; R75, R79, R84, R88, R126, R139): modules/app_chat/static/app.css
// is the approved mock's style block under .asha-app, read here as text. It passes the apps guard's stylesheet check and holds
// none of the mock's frame, controls or website view; every text colour of the page is read from its own rule, through its
// token, and held to its ratio on the ground its rule's neighbours draw, under both themes (the lowest is the dark theme's
// open-row meta line, 4.73 to 1), so a rule moved to a worse colour fails, and so does a rule that sets a colour and is
// not in the table, and no opacity below 1 and no painted background is out of the table's sight (each is read by a row, or
// is on a list with its reason); the dark attribute gives the tokens the light theme sets and the mock's own values; no colour is named
// outside the two theme rules and every tint is a mix of a token; the folded list is hidden only outside the narrow room
// (the mock's bug); reduced motion stops every animation and transition in the file's last block; every class the mock
// draws is a selector; the rules that keep a phone's width hold, fenced code and a long line of any kind wrap and the host
// of an address is never clipped (R139); an element with the hidden attribute stays hidden whatever display a class gives it;
// the fold button has 44 px, a link is underlined and the meter reads its width.
// Each guard is shown failing by a fixture here. Its own table: app-kit-colours.test.ts reads only Image Generation's file.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { LARGE_RATIO, TEXT_RATIO, THEME_ATTRIBUTE, contrast, mix } from '../../src/app-kit/colours.js';
import { cssProblems } from '../helpers/apps-css.js';

const FILE = 'modules/app_chat/static/app.css';
const css = readFileSync(new URL(`../../${FILE}`, import.meta.url), 'utf8');

/** The lowest text ratio of the page, the open row's meta line under the dark theme: the brief's figure. */
const LOWEST_RATIO = 4.73;
/** The places a ratio is written to. */
const PLACES = 2;
/** The width of a finger's target, and what the fold button's square is, and the reach its ::after adds on each side. */
const TARGET_PX = 44;
const SQUARE_PX = 24;
const REACH_PX = 10;
const SIDES = 2;
/** How much darker the open row is than the row under the pointer, least, under the light theme. */
const LEAST_ROW_GAP = 1.2;

// A stylesheet comment: accepts "/* a */" and one over several lines; rejects "/ * a * /".
// Tester: https://regex101.com/?regex=%5C%2F%5C%2A%5B%5Cs%5CS%5D%2A%3F%5C%2A%5C%2F&testString=a%20%2F%2A%20b%20%2A%2F%20c&flags=g
const COMMENT = /\/\*[\s\S]*?\*\//g;
// A colour written as #rrggbb: accepts "#0f1216"; rejects "rgb(0 0 0)" and "#fff".
// Tester: https://regex101.com/?regex=%5E%23%5B0-9a-f%5D%7B6%7D%24&testString=%230f1216%0Argb%280%200%200%29%0A%23fff
const HEX = /^#[0-9a-f]{6}$/;
// A frame or website rule of the mock: accepts ".asha-app .web-bar" and "body"; rejects ".asha-app .c-body" and ".c-msg__body".
// Tester: https://regex101.com/?regex=%5C.%28%3F%3Amock-bar%7Cshell-%7Cweb-%7Cframe%5Cb%7Cis-web%29%7C%23app%7C%28%3F%3A%5E%7C%5B%5Cs%3E%2B~%5D%29%28%3F%3Ahtml%7Cbody%29%28%3F%21%5B%5Cw-%5D%29&testString=.asha-app%20.web-bar%0Abody%0A.asha-app%20.c-body%0A.asha-app%20.c-msg__body
const FRAME = /\.(?:mock-bar|shell-|web-|frame\b|is-web)|#app|(?:^|[\s>+~])(?:html|body)(?![\w-])/;
// A colour written as a code: accepts "#fff" and "rgb(0 0 0 / 0.5)"; rejects "var(--c-bg)".
// Tester: https://regex101.com/?regex=%23%5B0-9a-f%5D%7B3%2C8%7D%5Cb%7C%5Cb%28%3F%3Argba%3F%7Chsla%3F%7Chwb%7Clab%7Clch%7Coklab%7Coklch%7Ccolor%29%5C%28&testString=color%3A%20%23fff%0Abackground%3A%20rgb%280%200%200%20%2F%200.5%29%0Acolor%3A%20var%28--c-bg%29&flags=i
const COLOUR_CODE = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
// A colour written as a name: accepts "white" and "Red"; rejects "transparent" and "var(--c-bg)".
// Tester: https://regex101.com/?regex=%5Cb%28%3F%3Awhite%7Cblack%7Cred%7Cgreen%7Cblue%7Cgr%5Bea%5Dy%7Cyellow%7Corange%7Cpurple%7Ccyan%7Cpink%29%5Cb&testString=border%3A%201px%20solid%20white%0Acolor%3A%20Red%0Abackground%3A%20transparent%0Acolor%3A%20var%28--c-bg%29&flags=i
const COLOUR_NAME = /\b(?:white|black|red|green|blue|gr[ea]y|yellow|orange|purple|cyan|pink)\b/i;
// A token a value reads: accepts "var(--c-accent)" and gives "--c-accent"; rejects "red".
// Tester: https://regex101.com/?regex=var%5C%28%28--%5B%5Cw-%5D%2B%29&testString=color%3A%20var%28--c-accent%29%0Acolor%3A%20red&flags=g
const TOKEN_READ = /var\((--[\w-]+)/g;
// A tint: accepts "color-mix(in srgb, var(--c-accent) 10%, transparent)" and gives the token and the percent; rejects a mix of "#fff".
// Tester: https://regex101.com/?regex=color-mix%5C%28in%20srgb%2C%20var%5C%28%28--c-%5B%5Cw-%5D%2B%29%5C%29%20%28%5Cd%2B%29%25%2C%20transparent%5C%29&testString=color-mix%28in%20srgb%2C%20var%28--c-accent%29%2010%25%2C%20transparent%29%0Acolor-mix%28in%20srgb%2C%20%23fff%2010%25%2C%20transparent%29&flags=g
const TINT = /color-mix\(in srgb, var\((--c-[\w-]+)\) (\d+)%, transparent\)/g;
// A keyframes rule of the page: accepts "@keyframes asha-chat-pulse" and gives "asha-chat-pulse"; rejects "@keyframes spin".
// Tester: https://regex101.com/?regex=%40keyframes%20%28asha-%5B%5Cw-%5D%2B%29&testString=%40keyframes%20asha-pulse%20%7B%0A%40keyframes%20spin%20%7B&flags=g
const KEYFRAMES = /@keyframes (asha-[\w-]+)/g;
// A class of a selector: accepts ".asha-app .c-msg--user" and gives both; rejects "div > p".
// Tester: https://regex101.com/?regex=%5C.%5B%5Cw-%5D%2B&testString=.asha-app%20.c-msg--user%0Adiv%20%3E%20p&flags=g
const CLASS = /\.[\w-]+/g;
// A colour token alone: accepts "var(--c-bg)" and gives "--c-bg"; rejects "var(--bar, 64px)" and a mix.
// Tester: https://regex101.com/?regex=%5Evar%5C%28%28--c-%5B%5Cw-%5D%2B%29%5C%29%24&testString=var%28--c-bg%29%0Avar%28--bar%2C%2064px%29%0Acolor-mix%28in%20srgb%2C%20var%28--c-bg%29%205%25%2C%20transparent%29
const TOKEN_WHOLE = /^var\((--c-[\w-]+)\)$/;
// A whole tint, as a ground: accepts "color-mix(in srgb, var(--c-accent) 10%, transparent)", giving the token and the percent; rejects "var(--c-accent)".
// Tester: https://regex101.com/?regex=%5Ecolor-mix%5C%28in%20srgb%2C%20var%5C%28%28--c-%5B%5Cw-%5D%2B%29%5C%29%20%28%5Cd%2B%29%25%2C%20transparent%5C%29%24&testString=color-mix%28in%20srgb%2C%20var%28--c-accent%29%2010%25%2C%20transparent%29%0Avar%28--c-accent%29
const TINT_WHOLE = /^color-mix\(in srgb, var\((--c-[\w-]+)\) (\d+)%, transparent\)$/;
// A gradient, its arguments captured: accepts "linear-gradient(180deg, var(--c-bg-deep), var(--c-bg))"; rejects "var(--c-bg)".
// Tester: https://regex101.com/?regex=%5E%28%3F%3Alinear%7Cradial%29-gradient%5C%28%28.%2A%29%5C%29%24&testString=linear-gradient%28180deg%2C%20var%28--c-bg-deep%29%2C%20var%28--c-bg%29%29%0Avar%28--c-bg%29
const GRADIENT = /^(?:linear|radial)-gradient\((.*)\)$/;
// A gradient's first argument when it is a direction or a shape and no stop: accepts "180deg" and "ellipse at 18% 0%"; rejects "var(--c-bg)".
// Tester: https://regex101.com/?regex=%5E%28%3F%3A%5Cd%2Bdeg%7Cto%20%7Cellipse%7Ccircle%29&testString=180deg%0Aellipse%20at%2018%25%200%25%0Avar%28--c-bg%29
const SHAPE = /^(?:\d+deg|to |ellipse|circle)/;

/** One rule of the sheet: its selectors, its declarations, and the at-rules it stands inside, outermost first. */
interface Rule {
  readonly selectors: readonly string[];
  readonly declarations: Readonly<Record<string, string>>;
  readonly within: readonly string[];
}
interface Block {
  readonly head: string;
  readonly body: string;
}

/** A rule's declarations, each property with its value; a property named twice keeps its last value. */
const declarationsOf = (body: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    body
      .split(';')
      .map((declaration) => declaration.trim())
      .filter((declaration) => declaration !== '')
      .map((declaration) => {
        const at = declaration.indexOf(':');
        return [declaration.slice(0, at).trim(), declaration.slice(at + 1).trim()] as const;
      }),
  );

/** Every block of `text` at its own level: its head, and its body between the braces. */
function blocksOf(text: string): readonly Block[] {
  const state = { depth: 0, from: 0, open: 0, blocks: [] as Block[] };
  text.split('').forEach((char, at) => {
    if (char === '{') {
      if (state.depth === 0) state.open = at;
      state.depth += 1;
    }
    if (char === '}') {
      state.depth -= 1;
      if (state.depth < 0) throw new Error(`the brace at ${String(at)} closes nothing`);
      if (state.depth === 0) {
        state.blocks.push({ head: text.slice(state.from, state.open).trim(), body: text.slice(state.open + 1, at) });
        state.from = at + 1;
      }
    }
  });
  if (state.depth !== 0) throw new Error('a brace is never closed');
  return state.blocks;
}

/** Every innermost rule of a sheet, a keyframes step and a rule inside an @media among them, with its comments taken out. */
function rulesOf(sheet: string, within: readonly string[] = []): readonly Rule[] {
  return blocksOf(sheet.replace(COMMENT, '')).flatMap(({ head, body }) =>
    body.includes('{')
      ? rulesOf(body, [...within, head])
      : [{ selectors: head.split(',').map((selector) => selector.trim()), declarations: declarationsOf(body), within }],
  );
}

/** The heads of a sheet's blocks at its top level, in order. */
const topLevel = (sheet: string): readonly string[] => blocksOf(sheet.replace(COMMENT, '')).map((block) => block.head);

const UNDER = ' > ';
const AT = '@';

/** The declarations every rule that names `selector` whole, inside `within`, gives it, the later over the earlier. */
const declared = (
  list: readonly Rule[],
  selector: string,
  within: readonly string[] = [],
): Readonly<Record<string, string>> =>
  list
    .filter((rule) => rule.selectors.includes(selector) && rule.within.join(UNDER) === within.join(UNDER))
    .reduce((all, rule) => ({ ...all, ...rule.declarations }), {});

/** The sheet with one declaration of the rules that name `selector` set to another value: a rule moved, for a fixture. */
const moved = (list: readonly Rule[], selector: string, name: string, value: string): readonly Rule[] =>
  list.map((rule) =>
    rule.selectors.includes(selector) ? { ...rule, declarations: { ...rule.declarations, [name]: value } } : rule,
  );

const rules = rulesOf(css);
/** The custom properties a rule sets, each with its value. */
const tokensOf = (rule: Rule): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(rule.declarations).filter(([name]) => name.startsWith('--')));

/** The page's colour tokens, by the role the table names them with. */
const NAMES = {
  bg: '--c-bg',
  bgDeep: '--c-bg-deep',
  surface: '--c-surface',
  surface2: '--c-surface-2',
  rowActive: '--c-row-active',
  fg: '--c-fg',
  dim: '--c-fg-dim',
  muted: '--c-fg-muted',
  faint: '--c-fg-faint',
  subtle: '--c-fg-subtle',
  accent: '--c-accent',
  accentDeep: '--c-accent-deep',
  warning: '--c-warning',
  warningDeep: '--c-warning-deep',
  rule: '--c-rule',
  ruleStrong: '--c-rule-strong',
  success: '--c-success',
  error: '--c-error',
  focus: '--c-focus',
} as const;
type Role = keyof typeof NAMES;
const isRole = (name: string): name is Role => name in NAMES;
const ROLE_OF_TOKEN: ReadonlyMap<string, Role> = new Map(
  (Object.entries(NAMES) as readonly (readonly [Role, string])[]).map(([role, token]) => [token, role]),
);

/** The tokens of the dark theme's rule and of the light theme's and the shared one, which the sheet writes in that order. */
const DARK_SELECTOR = `.asha-app[${THEME_ATTRIBUTE}="dark"]`;
const darkRule = rules.find((rule) => rule.selectors[0] === DARK_SELECTOR);
const rootRules = rules.filter((rule) => rule.selectors.length === 1 && rule.selectors[0] === '.asha-app');
const [lightRule, sharedRule] = rootRules;
if (darkRule === undefined || lightRule === undefined || sharedRule === undefined || rootRules.length !== SIDES) {
  throw new Error('the stylesheet has no theme rules');
}
const light = tokensOf(lightRule);
const dark = tokensOf(darkRule);
const shared = tokensOf(sharedRule);

/** The mock's tokens (chat-v1.html :50-66), which the dark theme holds exactly, and the focus ring of its shell (:29). */
const MOCK_DARK: Readonly<Record<string, string>> = {
  '--c-bg': '#0f1216',
  '--c-bg-deep': '#0a0d10',
  '--c-surface': '#171b21',
  '--c-surface-2': '#1c2128',
  '--c-fg': '#e8ecf1',
  '--c-fg-dim': '#b9c2cd',
  '--c-fg-muted': '#8b97a5',
  '--c-fg-faint': '#6b7684',
  '--c-fg-subtle': '#808c9b',
  '--c-accent': '#22d3ee',
  '--c-accent-deep': '#0e7490',
  '--c-warning': '#facc15',
  '--c-warning-deep': '#713f12',
  '--c-rule': '#2a313a',
  '--c-rule-strong': '#3a434f',
  '--c-success': '#4ade80',
  '--c-error': '#f87171',
  '--c-focus': '#ffc53d',
};

/** The one colour token the dark theme sets that is no token of the mock: the open row's ground, which was `--c-surface-2`. */
const ADDED_DARK: Readonly<Record<string, string>> = { '--c-row-active': '#1c2128' };

/** The mock's tokens that are the same under both themes (:68-80): type, spacing, the radius. */
const MOCK_SHARED = [
  '--c-font-display',
  '--c-font-body',
  '--c-font-mono',
  '--c-space-1',
  '--c-space-2',
  '--c-space-3',
  '--c-space-4',
  '--c-space-6',
  '--c-space-8',
  '--c-radius',
];

/** The tokens each theme sets that are no colour a pair is drawn from: a translucent colour and the grain's. */
const OTHER_TOKENS = ['--c-scrim', '--c-shadow', '--c-shadow-menu', '--c-grain'];

type Palette = Readonly<Record<Role, string>>;

/** A theme's tokens read from its rule as colours: each role must be a #rrggbb. */
const colours = (tokens: Readonly<Record<string, string>>): Palette =>
  Object.fromEntries(
    (Object.entries(NAMES) as readonly (readonly [Role, string])[]).map(([role, name]) => {
      const value = tokens[name];
      if (value === undefined || !HEX.test(value)) throw new Error(`${name} is no #rrggbb colour: ${String(value)}`);
      return [role, value];
    }),
  ) as Record<Role, string>;

const THEMES = { light: colours(light), dark: colours(dark) } as const;
const THEME_COUNT = Object.keys(THEMES).length;

// ---------------------------------------------------------------------------------------------------------------------
// The table. Each row names a rule of the stylesheet whose colour is read (its `color`, or for the ring its `outline`) through
// the token it names, and the grounds the text of that rule is drawn on. A ground is written as the page draws it:
//   "@<selector>"            the background of that rule, read from it: a token, a tint, or a gradient's stops (a stop that
//                            is `transparent`, and a rule with no background, show what is under them);
//   "<spec> > <ground>"      a spec laid over a ground, which is any of these ("@.asha-app .c-retry > @.asha-app .c-notice--info");
//   "<role>", "<role> <N>"   a token, and a tint of it at N percent (over what follows), for a ground no rule draws.
// So a rule moved to a worse colour, or to a worse ground, is measured as it is, and a rule that sets a colour and has no row
// here fails the totality check below.
// ---------------------------------------------------------------------------------------------------------------------

interface Use {
  readonly rule: string;
  readonly within: readonly string[];
  readonly property: 'color' | 'outline';
  readonly on: readonly string[];
  readonly use: string;
  readonly least: number;
}

const use = (
  rule: string,
  on: readonly string[],
  what: string,
  least = TEXT_RATIO,
  within: readonly string[] = [],
  property: 'color' | 'outline' = 'color',
): Use => ({ rule, within, property, on, use: what, least });
const over = (selector: string, ground: string): string => `${AT}${selector}${UNDER}${ground}`;

const PAGE = `${AT}.asha-app`;
const CHAT = `${AT}.asha-app .c-panel--chat`;
const LIST = `${AT}.asha-app .c-panel--sessions`;
const BODY = `${AT}.asha-app .c-msg__body`;
const USER = `${AT}.asha-app .c-msg--user .c-msg__body`;
const ROW_REST = over('.asha-app .c-session', LIST);
const ROW_HOVER = `${AT}.asha-app .c-session:hover`;
const ROW_OPEN = `${AT}.asha-app .c-session.is-active`;
const ROWS = [ROW_REST, ROW_HOVER, ROW_OPEN];
const NOTICES = ['info', 'warn', 'error'].map((kind) => over(`.asha-app .c-notice--${kind}`, CHAT));
const TOOL = over('.asha-app .c-toolcall', CHAT);
const STORAGE = over('.asha-app .c-storage', over('.asha-app .c-composer', CHAT));
const BOX = `${AT}.asha-app .c-composer__box`;
const MENU = `${AT}.asha-app .c-ctxmenu`;
const MODAL = `${AT}.asha-app .c-modal`;
const AGENT_CARD = `${AT}.asha-app .c-agentpick`;
/** The grounds a link can be on: a message, the page, a notice. */
const LINKED = [BODY, USER, CHAT, ...NOTICES];
/** The three grounds a button of the list or of the dialog stands on. */
const BUTTONED = [LIST, MODAL];
const OVER_BUTTONED = (selector: string): readonly string[] => BUTTONED.map((ground) => over(selector, ground));
const KEYFRAMES_PULSE = ['@keyframes asha-activity-pulse'];

const USES: readonly Use[] = [
  // The page, and what has no colour of its own and reads the console's: the title, the agent card's name.
  use('.asha-app', [PAGE], 'the page’s own text'),
  use(
    '.asha-app .c-console',
    [`${AT}.asha-app .c-console`, CHAT, AGENT_CARD],
    'the console’s text, read by all that sets none',
  ),
  use('.asha-app :where(.c-console) a', LINKED, 'a link'),
  use('.asha-app :where(.c-console) a:hover', LINKED, 'a link under the pointer'),
  use('.asha-app span.c-cite', [BODY], 'a citation in a reply being written, which is no link and has a link’s colour'),
  use(
    '.asha-app .c-console ::selection',
    [CHAT, BODY, USER].map((ground) => over('.asha-app .c-console ::selection', ground)),
    'selected text',
  ),
  // The list.
  use('.asha-app .c-panel__head', [LIST], 'the list header label'),
  use('.asha-app .c-panel__head .tick', [LIST], 'the list header tick'),
  use('.asha-app .c-collapse-btn', [over('.asha-app .c-collapse-btn', LIST)], 'the fold glyph'),
  use('.asha-app .c-collapse-btn:hover', [over('.asha-app .c-collapse-btn', LIST)], 'the fold glyph under the pointer'),
  use('.asha-app .c-newchat', [over('.asha-app .c-newchat', LIST)], 'New chat and Show my chats'),
  use('.asha-app .c-newchat:hover', [`${AT}.asha-app .c-newchat:hover`], 'New chat under the pointer'),
  use(
    '.asha-app .c-sessions__retry:hover:not(:disabled)',
    [`${AT}.asha-app .c-sessions__retry:hover:not(:disabled)`],
    'the list’s Try again under the pointer',
  ),
  use('.asha-app .c-sessions__group', [LIST], 'a group label'),
  use('.asha-app .c-sessions__note', [LIST], 'a note in the list'),
  use('.asha-app .c-sessions__retry', [over('.asha-app .c-sessions__retry', LIST)], 'the list’s Try again'),
  use('.asha-app .c-session__title', ROWS, 'a row’s title, at rest, under the pointer, open'),
  use('.asha-app .c-session__meta', ROWS, 'a row’s meta line'),
  use('.asha-app .c-session__more', ROWS, 'a row’s menu button'),
  use('.asha-app .c-session__more:hover', ROWS, 'a row’s menu button under the pointer'),
  use('.asha-app .c-rename__input', [`${AT}.asha-app .c-rename__input`], 'a chat’s new name in its field'),
  use('.asha-app .c-btn', OVER_BUTTONED('.asha-app .c-btn'), 'a button of the rename or of the dialog'),
  use('.asha-app .c-btn:hover:not(:disabled)', OVER_BUTTONED('.asha-app .c-btn'), 'a button under the pointer'),
  use('.asha-app .c-btn--primary', OVER_BUTTONED('.asha-app .c-btn--primary'), 'a primary button'),
  use(
    '.asha-app .c-btn--primary:hover:not(:disabled)',
    OVER_BUTTONED('.asha-app .c-btn--primary'),
    'a primary button under the pointer',
  ),
  use('.asha-app .c-btn--danger', OVER_BUTTONED('.asha-app .c-btn--danger'), 'a danger button'),
  use(
    '.asha-app .c-btn--danger:hover:not(:disabled)',
    OVER_BUTTONED('.asha-app .c-btn--danger:hover:not(:disabled)'),
    'a danger button under the pointer',
  ),
  use('.asha-app .c-agentpick__img', [`${AT}.asha-app .c-agentpick__img`], 'the agent card’s glyph'),
  use('.asha-app .c-agentpick__role', [AGENT_CARD], 'the agent card’s role line'),
  // The header.
  use('.asha-app .c-agent-portrait__face', [`${AT}.asha-app .c-agent-portrait__face`], 'the portrait’s glyph'),
  use('.asha-app .c-chip--training', [over('.asha-app .c-chip--training', CHAT)], 'the Starting chip'),
  use('.asha-app .c-chip--online', [over('.asha-app .c-chip--online', CHAT)], 'the Running chip'),
  use('.asha-app .c-chip--off', [over('.asha-app .c-chip--off', CHAT)], 'the Not running chip'),
  use('.asha-app .c-chip--error', [over('.asha-app .c-chip--error', CHAT)], 'the Could not start chip'),
  use('.asha-app .c-chat__id-role', [CHAT], 'the model line'),
  use('.asha-app .c-chat__id-num', [CHAT], 'the model’s name'),
  use('.asha-app .c-iconbtn', [`${AT}.asha-app .c-iconbtn`], 'the chats button'),
  use('.asha-app .c-iconbtn:hover', [`${AT}.asha-app .c-iconbtn`], 'the chats button under the pointer'),
  // The messages.
  use('.asha-app .c-msg__avatar--agent', [over('.asha-app .c-msg__avatar--agent', CHAT)], 'the agent’s avatar'),
  use('.asha-app .c-msg__avatar--user', [`${AT}.asha-app .c-msg__avatar--user`], 'the person’s avatar'),
  use('.asha-app .c-msg__body', [BODY], 'the agent’s message'),
  use('.asha-app .c-msg--user .c-msg__body', [USER], 'the person’s message'),
  use('.asha-app .c-msg__chip', [`${AT}.asha-app .c-msg__chip`], 'a chip in or after a message'),
  use(
    '.asha-app .c-msg__body code',
    [`${AT}.asha-app .c-msg__body code`, BODY, USER],
    'inline code, and code in a fenced block',
  ),
  use('.asha-app .c-md-h', [BODY], 'a heading in a reply'),
  use('.asha-app .c-md-quote', [BODY], 'a quote in a reply'),
  use(
    '.asha-app .c-md-table th',
    [`${AT}.asha-app .c-md-table th`],
    'the header cell of a table in a reply, on its own ground',
  ),
  use('.asha-app .asha-link-host', [BODY, USER, TOOL, CHAT, ...NOTICES], 'the host of an address after a link’s words'),
  use('.asha-app .c-msg__sources-label', [BODY], 'the Sources label'),
  use('.asha-app .c-source__n', [BODY], 'a source’s number'),
  // A tool call.
  use('.asha-app .c-toolcall__head', [TOOL], 'a tool call’s header'),
  use('.asha-app .c-toolcall__chevron', [TOOL], 'a tool call’s chevron, a glyph', LARGE_RATIO),
  use('.asha-app .c-toolcall__name', [TOOL], 'a tool call’s name'),
  use('.asha-app .c-toolcall__state', [TOOL], 'a tool call’s state'),
  use('.asha-app .c-toolcall__state .ok', [TOOL], 'a tool call done'),
  use('.asha-app .c-toolcall__state .err', [TOOL], 'a tool call failed'),
  use('.asha-app .c-toolcall__body', [TOOL], 'a tool call’s body'),
  use('.asha-app .c-toolcall__body .k', [TOOL], 'a tool call’s keys'),
  use('.asha-app .c-toolcall__body .v', [TOOL], 'a tool call’s values'),
  use('.asha-app .c-toolcall__body .ok', [TOOL], 'a result in a tool call’s body'),
  use('.asha-app .c-toolcall__body .err', [TOOL], 'an error in a tool call’s body'),
  // The notices.
  use('.asha-app .c-notice', [...NOTICES, CHAT], 'a notice'),
  use('.asha-app .c-notice__title', [...NOTICES, CHAT, STORAGE], 'a notice’s title, and the storage notice’s'),
  use('.asha-app .c-notice__meta', [...NOTICES, CHAT, STORAGE], 'a notice’s meta line'),
  use('.asha-app .c-notice--quiet', [CHAT], 'the quiet note at the top of a long chat'),
  use('.asha-app .c-pre', [`${AT}.asha-app .c-pre`], 'a command in a notice'),
  use(
    '.asha-app .c-retry',
    NOTICES.flatMap((notice) => [over('.asha-app .c-retry', notice), over('.asha-app .c-retry:hover', notice)]),
    'Try again, at rest and under the pointer',
  ),
  // The start.
  use('.asha-app .c-typing__activity', [BODY], 'the start line at rest'),
  use('.asha-app .c-thinking__words', [BODY], 'the thinking mark’s words, in the reply’s bubble'),
  use('0%', [BODY], 'the start line at rest of its pulse', TEXT_RATIO, KEYFRAMES_PULSE),
  use('100%', [BODY], 'the start line at rest of its pulse', TEXT_RATIO, KEYFRAMES_PULSE),
  use('50%', [BODY], 'the start line at the peak of its pulse', TEXT_RATIO, KEYFRAMES_PULSE),
  use('.asha-app .c-start__step', [BODY], 'the start line'),
  use('.asha-app .c-start__step b', [BODY], 'the step count of the start'),
  use('.asha-app .c-start__hint', [BODY], 'the start hint'),
  // The composer.
  use('.asha-app .c-composer textarea', [BOX], 'the message box'),
  use('.asha-app .c-composer textarea::placeholder', [BOX], 'the message box’s placeholder'),
  use(
    '.asha-app .c-send',
    [over('.asha-app .c-send', BOX), over('.asha-app .c-send:hover', BOX)],
    'Send, at rest and under the pointer',
  ),
  use('.asha-app .c-stop', [`${AT}.asha-app .c-stop`], 'Stop'),
  use('.asha-app .c-stop:hover', [`${AT}.asha-app .c-stop`], 'Stop under the pointer'),
  use('.asha-app .c-storage', [STORAGE], 'the storage notice'),
  use('.asha-app .c-storage__row', [STORAGE], 'the storage notice’s meter line'),
  // The menu and the dialog.
  use(
    '.asha-app .c-ctxmenu__item',
    [MENU, `${AT}.asha-app .c-ctxmenu__item:hover`, `${AT}.asha-app .c-ctxmenu__item:focus-visible`],
    'a menu item, at rest, under the pointer and with the keyboard',
  ),
  use('.asha-app .c-ctxmenu__item--danger', [MENU], 'Delete chat'),
  use(
    '.asha-app .c-ctxmenu__item--danger:hover',
    [over('.asha-app .c-ctxmenu__item--danger:hover', MENU)],
    'Delete chat under the pointer',
  ),
  use(
    '.asha-app .c-ctxmenu__item--danger:focus-visible',
    [over('.asha-app .c-ctxmenu__item--danger:focus-visible', MENU)],
    'Delete chat with the keyboard',
  ),
  use('.asha-app .c-modal__title', [MODAL], 'the dialog’s title'),
  use('.asha-app .c-modal__message', [MODAL], 'the dialog’s message'),
  use('.asha-app .c-modal__status', [MODAL], 'the dialog’s status line, which says what it waits for'),
  use('.asha-app .c-agreement__part summary', [MODAL], 'the title of a licence or a notice in the agreement'),
  use('.asha-app .c-capability__label', [MODAL], 'a label of a capability’s settings: a key, a limit'),
  use(
    '.asha-app .c-capability__status.ok',
    [MODAL],
    'a capability’s settings saying they were saved, or its test worked',
  ),
  use('.asha-app .c-capability__status.err', [MODAL], 'a capability’s settings saying what failed, and its fix'),
  use(
    '.asha-app .c-agreement__text',
    [`${AT}.asha-app .c-agreement__text`],
    'the text of a licence or a notice in the agreement',
  ),
  // The ring round a focused control, on every ground it can be drawn on.
  use(
    '.asha-app :focus-visible',
    [LIST, CHAT, BODY, USER, ROW_HOVER, ROW_OPEN, MENU, MODAL],
    'the focus ring',
    LARGE_RATIO,
    [],
    'outline',
  ),
];

/** The colour token a value names, as its role: a value that names none, or two, is no colour of the page. */
const roleOf = (value: string): Role => {
  const tokens = [...value.matchAll(TOKEN_READ)].map((m) => m[1] ?? '');
  const role = tokens.length === 1 ? ROLE_OF_TOKEN.get(tokens[0] ?? '') : undefined;
  if (role === undefined) throw new Error(`${value} names no one colour token of the page`);
  return role;
};

/** The parts of a value at its top level: split at the commas that are in no parenthesis. */
function splitTop(value: string): readonly string[] {
  const state = { depth: 0, current: '', parts: [] as string[] };
  value.split('').forEach((char) => {
    if (char === '(') state.depth += 1;
    if (char === ')') state.depth -= 1;
    if (char === ',' && state.depth === 0) {
      state.parts.push(state.current.trim());
      state.current = '';
    } else {
      state.current += char;
    }
  });
  return [...state.parts, state.current.trim()];
}

const unique = (list: readonly string[]): readonly string[] => [...new Set(list)];

/** A tint of a token at a percent, over each of the grounds under it. */
function tintOver(token: string, percent: string, under: readonly string[]): readonly string[] {
  const role = ROLE_OF_TOKEN.get(token);
  if (role === undefined) throw new Error(`${token} is no colour token of the page`);
  if (under.length === 0) throw new Error(`a tint of ${token} has no ground under it`);
  return under.map((ground) => `${role} ${percent}${UNDER}${ground}`);
}

/** A gradient's colour stop without the position that ends it: "transparent 55%" is "transparent", "var(--c-bg)" is itself. */
function withoutPosition(stop: string): string {
  const at = stop.lastIndexOf(' ');
  const tail = stop.slice(at + 1);
  const percent = tail.slice(0, -1);
  return at !== -1 && tail.endsWith('%') && percent !== '' && !Number.isNaN(Number(percent)) ? stop.slice(0, at) : stop;
}

/** The grounds one layer of a background draws, over the grounds under it. */
function layerGrounds(layer: string, under: readonly string[]): readonly string[] {
  if (layer === 'transparent' || layer === 'none') return under;
  if (TOKEN_WHOLE.test(layer)) return [roleOf(layer)];
  const tint = TINT_WHOLE.exec(layer);
  if (tint !== null) return tintOver(tint[1] ?? '', tint[2] ?? '', under);
  const gradient = GRADIENT.exec(layer)?.[1];
  if (gradient === undefined) throw new Error(`a background of ${layer} is read by no rule of this test`);
  const [first = '', ...rest] = splitTop(gradient);
  return (SHAPE.test(first) ? rest : [first, ...rest]).flatMap((stop) => layerGrounds(withoutPosition(stop), under));
}

/** The grounds the background of the rule `selector` draws over those under it: a layer under the last shows the last. */
function backgroundGrounds(list: readonly Rule[], selector: string, under: readonly string[]): readonly string[] {
  const declarations = declared(list, selector);
  const value = declarations['background'] ?? declarations['background-color'];
  const layers = value === undefined ? ['transparent'] : splitTop(value);
  const last = layers.at(-1) ?? 'transparent';
  const base = TOKEN_WHOLE.test(last) ? [roleOf(last)] : under;
  const grounds = unique(layers.flatMap((layer) => layerGrounds(layer, layer === last ? under : base)));
  if (grounds.length === 0) throw new Error(`${selector} is transparent over nothing: it has no ground`);
  return grounds;
}

/** The concrete grounds a spec of the table stands for: each a role, or tints of roles laid over one, `a 12 > b 5 > bg`. */
function groundsOf(list: readonly Rule[], spec: string): readonly string[] {
  const [head = '', ...rest] = spec.split(UNDER);
  const under = rest.length === 0 ? [] : groundsOf(list, rest.join(UNDER));
  if (head.startsWith(AT)) return backgroundGrounds(list, head.slice(AT.length), under);
  const [role = '', percent] = head.split(' ');
  if (!isRole(role)) throw new Error(`${role} is no colour of the page`);
  return percent === undefined ? [role] : tintOver(NAMES[role], percent, under);
}

/** A concrete ground's colour under a theme: a role's own, or a tint's token mixed over the ground behind it. */
function groundOf(theme: Palette, ground: string): string {
  const [head = '', ...under] = ground.split(UNDER);
  const [role = '', percent = ''] = head.split(' ');
  if (!isRole(role)) throw new Error(`${role} is no role of the page's palette`);
  return under.length === 0 ? theme[role] : mix(theme[role], Number(percent), groundOf(theme, under.join(UNDER)));
}

/** The tints a concrete ground is made of, each as `<role> <percent>`, and none for a role alone. */
const tintsOf = (ground: string): readonly string[] => ground.split(UNDER).slice(0, -1);

interface Measured {
  readonly theme: string;
  readonly row: Use;
  readonly ratio: number;
  readonly named: string;
}

/** Every row of the table under every theme, each colour read from its rule and each ground drawn from its rules. */
const measure = (
  themes: Readonly<Record<string, Palette>>,
  list: readonly Rule[],
  table: readonly Use[],
): readonly Measured[] =>
  Object.entries(themes).flatMap(([theme, palette]) =>
    table.flatMap((row) => {
      const value = declared(list, row.rule, row.within)[row.property];
      if (value === undefined) throw new Error(`${row.rule} sets no ${row.property}`);
      const role = roleOf(value);
      return row.on.flatMap((spec) =>
        groundsOf(list, spec).map((ground) => {
          const colour = groundOf(palette, ground);
          return {
            theme,
            row,
            ratio: contrast(palette[role], colour),
            named: `${theme}: ${NAMES[role]} ${palette[role]} on ${colour} (${row.rule} on ${spec})`,
          };
        }),
      );
    }),
  );

/** The measures under their least ratio, each named with its ratio to two places. */
const failing = (measured: readonly Measured[]): readonly string[] =>
  measured
    .filter((m) => m.ratio < m.row.least)
    .map((m) => `${m.named}: ${m.ratio.toFixed(PLACES)} < ${String(m.row.least)}`);

/** The classes a selector names, each with its dot. */
const classesOf = (selector: string): readonly string[] => selector.match(CLASS) ?? [];

/** A list in alphabetical order, by a comparison that does not depend on the locale's own. */
const sorted = (list: readonly string[]): readonly string[] => list.toSorted((a, b) => a.localeCompare(b, 'en'));

/** The colour values that name no colour of their own, and so have no row. */
const INHERITING = ['inherit', 'currentColor'];

/** The rules of a one-line label, each of which ends in an ellipsis or is a word or two: the only ones that keep a line whole. */
const ONE_LINE = [
  '.asha-app .c-session__title',
  '.asha-app .c-chat__id-role',
  '.asha-app .c-cite',
  '.asha-app .c-toolcall__state',
];
const KEPT_WHOLE = ['nowrap', 'pre'];
/** What a long word, a long address or a fenced line would be cut off by: a rule that keeps a line whole, and a `pre` that cannot wrap. */
function wrapProblems(list: readonly Rule[]): readonly string[] {
  const kept = list.flatMap((rule) =>
    KEPT_WHOLE.includes(rule.declarations['white-space'] ?? '')
      ? rule.selectors
          .filter((selector) => !ONE_LINE.includes(selector))
          .map((selector) => `${selector} keeps a line whole`)
      : [],
  );
  const fences = unique(
    list.flatMap((rule) => rule.selectors).filter((selector) => selector.split(' ').at(-1) === 'pre'),
  );
  const unwrapped = fences
    .filter((selector) => {
      const own = declared(list, selector);
      return own['white-space'] !== 'pre-wrap' || own['overflow-wrap'] !== 'anywhere';
    })
    .map((selector) => `${selector} cannot wrap`);
  return [...kept, ...(fences.length === 0 ? ['no rule for a fenced block'] : []), ...unwrapped];
}

/** The sides of a box that a reply's blocks name by the text's own start and end, so that a right-to-left reply is drawn from the right. */
const PHYSICAL_BOXES = ['padding', 'margin', 'border', 'inset'];
const PHYSICAL_SIDES = ['left', 'right'];
const isPhysical = (name: string, value: string): boolean =>
  PHYSICAL_BOXES.some((box) =>
    PHYSICAL_SIDES.some((side) => name === `${box}-${side}` || name.startsWith(`${box}-${side}-`)),
  ) ||
  (name === 'text-align' && PHYSICAL_SIDES.includes(value)) ||
  (name === 'float' && PHYSICAL_SIDES.includes(value));
/** What a reply's blocks (the markdown the page draws: its lists, headings, quotes, rules and tables) give a side by its physical name. */
const physicalProblems = (list: readonly Rule[]): readonly string[] =>
  list
    .filter((rule) => !inKeyframes(rule))
    .flatMap((rule) =>
      rule.selectors
        .filter((selector) => selector.includes('.c-md-') || selector.includes('.c-msg__md'))
        .flatMap((selector) =>
          Object.entries(rule.declarations)
            .filter(([name, value]) => isPhysical(name, value))
            .map(([name]) => `${selector} ${name}`),
        ),
    );

/** The rules whose text is never clipped, since the host of an address is shown whole (R139). */
const NEVER_CLIPPED = [
  '.asha-app .c-source',
  '.asha-app .c-source__d',
  '.asha-app .asha-link-host',
  '.asha-app .c-msg__body',
  '.asha-app .c-msg__md',
];
const CLIPPING = ['ellipsis', 'hidden', 'clip'];
const clipProblems = (list: readonly Rule[]): readonly string[] =>
  NEVER_CLIPPED.flatMap((selector) => {
    const own = declared(list, selector);
    const clipped = ['text-overflow', 'overflow', 'overflow-x'].filter((name) => CLIPPING.includes(own[name] ?? ''));
    return [
      ...clipped.map((name) => `${selector} ${name}: ${own[name] ?? ''}`),
      ...(own['white-space'] === 'nowrap' ? [`${selector} white-space: nowrap`] : []),
    ];
  });

/** The rule that keeps `hidden` working: a class that gives display: flex would otherwise win over the attribute's own none. */
const HIDDEN = '.asha-app [hidden]';
const hiddenProblems = (list: readonly Rule[]): readonly string[] => {
  const own = list.filter((rule) => rule.selectors.includes(HIDDEN));
  const display = declared(list, HIDDEN)['display'];
  const rivals = list
    .filter((rule) => !rule.selectors.includes(HIDDEN) && (rule.declarations['display'] ?? '').includes('!important'))
    .flatMap((rule) => rule.selectors);
  return [
    ...(own.length === 0 ? [`no rule ${HIDDEN}`] : []),
    ...(own.length > 0 && display !== 'none !important' ? [`${HIDDEN} display: ${display ?? ''}`] : []),
    ...rivals.map((selector) => `${selector} sets display !important and may beat ${HIDDEN}`),
  ];
};

/** A rule's place in the sheet as one key: the at-rules it stands in, outermost first, then one of its selectors. */
const keyOf = (within: readonly string[], selector: string): string => [...within, selector].join(UNDER);
const inKeyframes = (rule: Rule): boolean => rule.within.some((head) => head.startsWith('@keyframes'));

/** The rules that dim what they draw (an opacity below 1, the keyframes' steps apart), each with why no text is lost to it. */
const DIMMED: Readonly<Record<string, string>> = {
  '.asha-app .c-sessions__retry:disabled': 'a disabled button, exempt from the ratio and meant to read as off',
  '.asha-app .c-btn:disabled': 'a disabled button, the same',
  '.asha-app .c-agent-portrait::after': 'the glow behind the portrait: no text is on it',
  '.asha-app .c-session__more':
    'a row’s menu button, 0 until the row is pointed at, open or focused (the rules after it make it 1)',
  '.asha-app :where(.c-console.is-room-narrow) .c-drawer-backdrop': 'the drawer’s scrim, 0 until the drawer opens',
};

/** An opacity of 1 or more; a value that is no number (a token, say) is not one, so it is looked at. */
const isFullOpacity = (value: string): boolean => Number(value) >= 1;

/** What the opacity rules of a sheet get wrong: one below 1 that is not on the list, one on the list that dims nothing. */
function dimProblems(list: readonly Rule[], allowed: Readonly<Record<string, string>>): readonly string[] {
  const dimming = list
    .filter((rule) => !inKeyframes(rule) && !isFullOpacity(rule.declarations['opacity'] ?? '1'))
    .flatMap((rule) => rule.selectors.map((selector) => ({ selector, value: rule.declarations['opacity'] ?? '' })));
  const names = Object.keys(allowed);
  return [
    ...dimming.filter(({ selector }) => !names.includes(selector)).map((m) => `${m.selector} opacity: ${m.value}`),
    ...names
      .filter((name) => !dimming.some(({ selector }) => selector === name))
      .map((name) => `${name} is on the list and dims nothing`),
  ];
}

/** The rules that paint a background no text stands on (a mark, a glow, a scrim), each with what it is. */
const NO_TEXT_ON: Readonly<Record<string, string>> = {
  '.asha-app .c-dot--ok': 'a status dot, 6 px, a mark',
  '.asha-app .c-dot--run': 'a status dot',
  '.asha-app .c-dot--wait': 'a status dot',
  '.asha-app .c-dot--err': 'a status dot',
  '.asha-app .c-session.is-active::before': 'the open row’s bar, 2 px',
  '.asha-app .c-agent-portrait::after': 'the glow behind the portrait',
  '.asha-app .c-cursor': 'the cursor block after a reply that is still coming',
  '.asha-app .c-thinking__dots i': 'a dot of the thinking mark, 6 px: its words are beside it, not on it',
  '.asha-app .c-prep__bar': 'the start’s bar: its step line is beside it, not on it',
  '.asha-app .c-prep__fill': 'the start’s sweep',
  '.asha-app .c-stop i': 'the Stop square, a mark',
  '.asha-app .c-meter': 'the storage meter’s track, 4 px',
  '.asha-app .c-meter i': 'the storage meter’s bar',
  '.asha-app .c-modal-backdrop': 'the dialog’s scrim: the dialog has its own ground, and a row reads it',
  '.asha-app :where(.c-console.is-room-narrow) .c-drawer-backdrop':
    'the drawer’s scrim, a row of the list is not on it',
  '@media (forced-colors: active) > .asha-app .c-dot': 'forced colours: the same mark in the system’s text colour',
  '@media (forced-colors: active) > .asha-app .c-stop i': 'forced colours: the same mark',
  '@media (forced-colors: active) > .asha-app .c-cursor': 'forced colours: the same mark',
  '@media (forced-colors: active) > .asha-app .c-thinking__dots i': 'forced colours: the same mark',
  '@media (forced-colors: active) > .asha-app .c-prep__fill': 'forced colours: the same mark',
  '@media (forced-colors: active) > .asha-app .c-meter i': 'forced colours: the same mark',
  '@media (forced-colors: active) > .asha-app .c-session.is-active::before': 'forced colours: the same mark',
};

/** A background that paints nothing is no ground. */
const PAINTLESS = ['transparent', 'none'];
const paints = (rule: Rule): boolean =>
  ['background', 'background-color'].some((name) => {
    const value = rule.declarations[name];
    return value !== undefined && !PAINTLESS.includes(value);
  });

/** The rules whose background a row of the table reads, as keys: each `@selector` of each ground the rows name. */
const readBackgrounds = (table: readonly Use[]): readonly string[] =>
  table.flatMap((row) =>
    row.on.flatMap((spec) =>
      spec
        .split(UNDER)
        .filter((part) => part.startsWith(AT))
        .map((part) => keyOf([], part.slice(AT.length))),
    ),
  );

/** The backgrounds of a sheet that no row reads and no list excuses, and the list's entries that paint none or are read. */
function backgroundProblems(
  list: readonly Rule[],
  table: readonly Use[],
  allowed: Readonly<Record<string, string>>,
): readonly string[] {
  const read = readBackgrounds(table);
  const painting = unique(
    list
      .filter((rule) => !inKeyframes(rule) && paints(rule))
      .flatMap((rule) => rule.selectors.map((selector) => keyOf(rule.within, selector))),
  );
  const names = Object.keys(allowed);
  return [
    ...painting
      .filter((key) => !read.includes(key) && !names.includes(key))
      .map((key) => `${key} paints a background no row reads`),
    ...names.filter((key) => !painting.includes(key)).map((key) => `${key} is on the list and paints no background`),
    ...names.filter((key) => read.includes(key)).map((key) => `${key} is on the list and a row reads it`),
  ];
}

/** The classes of the list a folded list hides, whose rule must name the rooms outside the narrow one. */
const LIST_CLASSES = ['.c-sessions', '.c-session', '.c-agentpick', '.c-panel--sessions'];
const hidesListInNarrow = (list: readonly Rule[]): readonly string[] =>
  list
    .filter((rule) => rule.declarations['display'] === 'none')
    .flatMap((rule) => rule.selectors)
    .filter(
      (selector) =>
        classesOf(selector).some((name) => LIST_CLASSES.includes(name)) && !selector.includes(':not(.is-room-narrow)'),
    );

// ---------------------------------------------------------------------------------------------------------------------

describe('the Chat page’s stylesheet and palette (T11)', () => {
  it('the stylesheet passes cssProblems', () => {
    expect(cssProblems(FILE, css)).toEqual([]);
    // The guard fails the mock's own unscoped rules, a class with no .asha-app before it, and a descendant of it alone.
    const mock =
      '* { a: b; }\nhtml, body { a: b; }\n.c-body { a: b; }\n.asha-app * { a: b; }\n.asha-app .c-body { a: b; }\n';
    expect(cssProblems('mock.css', mock)).toEqual([
      'mock.css:1: *',
      'mock.css:2: html',
      'mock.css:2: body',
      'mock.css:3: .c-body',
      'mock.css:4: .asha-app *',
    ]);
    // And the sheet with one such rule added is refused, at the line it is on.
    expect(cssProblems(FILE, `${css}body { margin: 0; }\n`)).toEqual([
      `${FILE}:${String(css.split('\n').length)}: body`,
    ]);
  });

  it('holds none of the mock’s controls, its frame and shell bar, its website view or its unscoped rules', () => {
    const selectors = rules.flatMap((rule) => rule.selectors);
    expect(selectors.filter((selector) => FRAME.test(selector))).toEqual([]);
    // Each universal selector is one of the scoped forms that outrank the website's `.app-mount *`, never a bare one.
    const universal = new Set(['.asha-app.asha-app *', '.asha-app *::before', '.asha-app *::after']);
    expect(selectors.filter((selector) => selector.includes('*') && !universal.has(selector))).toEqual([]);
    expect(FRAME.test('.asha-app .web-bar')).toBe(true);
    expect(FRAME.test('.asha-app .c-body')).toBe(false);
    expect(css).not.toContain('@font-face');
  });

  it('every text pair meets its ratio, the lowest 4.73:1', () => {
    const measured = measure(THEMES, rules, USES);
    expect(failing(measured)).toEqual([]);
    const words = measured.filter((m) => m.row.least === TEXT_RATIO).toSorted((a, b) => a.ratio - b.ratio);
    const lowest = words[0];
    expect([lowest?.ratio.toFixed(PLACES), lowest?.named]).toEqual([
      String(LOWEST_RATIO),
      'dark: --c-fg-subtle #808c9b on #1c2128 (.asha-app .c-session__meta on @.asha-app .c-session.is-active)',
    ]);
    // The light theme is no weaker than the dark one's lowest: nothing in it is under it.
    expect(words.filter((m) => m.theme === 'light').every((m) => m.ratio >= LOWEST_RATIO)).toBe(true);
    // What is held to 3 to 1 is a glyph and the ring, and nothing else, on every ground each is drawn on, under both themes.
    const glyphs = measured.filter((m) => m.row.least === LARGE_RATIO);
    expect(sorted(unique(glyphs.map((m) => m.row.rule)))).toEqual(
      sorted(['.asha-app .c-toolcall__chevron', '.asha-app :focus-visible']),
    );
    expect(unique(glyphs.map((m) => m.theme))).toHaveLength(THEME_COUNT);
  });

  it('reads each colour from its rule: a rule moved to a worse colour, or to a worse ground, fails', () => {
    const named = (list: readonly Rule[], rule: string): readonly string[] =>
      failing(measure(THEMES, list, USES)).filter((entry) => entry.includes(`(${rule} on `));
    // The open row's meta line moved to the deep teal, a notice's meta line to the faint grey: each fails under both themes.
    const meta = named(
      moved(rules, '.asha-app .c-session__meta', 'color', 'var(--c-fg-faint)'),
      '.asha-app .c-session__meta',
    );
    expect(unique(meta.map((entry) => entry.split(':')[0] ?? ''))).toEqual(['light', 'dark']);
    const notice = named(
      moved(rules, '.asha-app .c-notice__meta', 'color', 'var(--c-accent-deep)'),
      '.asha-app .c-notice__meta',
    );
    expect(notice.length).toBeGreaterThan(0);
    expect(notice.every((entry) => entry.includes('--c-accent-deep'))).toBe(true);
    // The faint grey is the mock's decoration colour, 3.74 to 1 on a dark surface and 4.37 on a light one: as text it is refused.
    expect(
      named(moved(rules, '.asha-app .c-msg__body', 'color', 'var(--c-fg-faint)'), '.asha-app .c-msg__body'),
    ).toEqual([
      'light: --c-fg-faint #6f7a87 on #ffffff (.asha-app .c-msg__body on @.asha-app .c-msg__body): 4.37 < 4.5',
      'dark: --c-fg-faint #6b7684 on #171b21 (.asha-app .c-msg__body on @.asha-app .c-msg__body): 3.74 < 4.5',
    ]);
    // A ground moved: the message's text on the accent.
    const ground = named(
      moved(rules, '.asha-app .c-msg__body', 'background', 'var(--c-accent)'),
      '.asha-app .c-msg__body',
    );
    expect(ground.length).toBeGreaterThan(0);
    // A rule that is no longer in the sheet is an error, not a pass.
    const without = rules.filter((rule) => !rule.selectors.includes('.asha-app .c-session__meta'));
    expect(() => measure(THEMES, without, USES)).toThrow('.asha-app .c-session__meta sets no color');
  });

  it('lists every rule that sets a colour, so a colour cannot be moved out of the table', () => {
    const listed = new Set(USES.filter((row) => row.property === 'color').map((row) => keyOf(row.within, row.rule)));
    const colouring = rules
      .filter((rule) => rule.declarations['color'] !== undefined && !INHERITING.includes(rule.declarations['color']))
      .flatMap((rule) => rule.selectors.map((selector) => keyOf(rule.within, selector)));
    expect(colouring.filter((entry) => !listed.has(entry))).toEqual([]);
    expect([...listed].filter((entry) => !colouring.includes(entry))).toEqual([]);
    // A rule that sets a colour and has no row is found.
    const planted = rulesOf('.asha-app .c-new { color: var(--c-fg-faint); }');
    expect(
      planted
        .flatMap((rule) => rule.selectors.map((selector) => keyOf(rule.within, selector)))
        .filter((entry) => !listed.has(entry)),
    ).toEqual(['.asha-app .c-new']);
  });

  it('keeps the faint grey for the one glyph that is decoration, and no text', () => {
    const readers = rules.filter((rule) =>
      Object.values(rule.declarations).some((value) => value.includes('var(--c-fg-faint)')),
    );
    expect(readers.map((rule) => rule.selectors)).toEqual([['.asha-app .c-toolcall__chevron']]);
    // And that one is held to the 3 to 1 of a glyph, under both themes, on the tool call's ground and what it is laid on.
    const chevron = USES.find((row) => row.rule === '.asha-app .c-toolcall__chevron');
    expect(chevron?.least).toBe(LARGE_RATIO);
  });

  it('the dark attribute resolves the same tokens', () => {
    expect(THEME_ATTRIBUTE).toBe('data-asha-theme');
    // The dark rule sets every token the light one does, and no other: none falls through to light.
    expect(sorted(Object.keys(dark))).toEqual(sorted(Object.keys(light)));
    expect(sorted(Object.keys(dark))).toEqual(
      sorted([...Object.keys(MOCK_DARK), ...Object.keys(ADDED_DARK), ...OTHER_TOKENS]),
    );
    // Its colours are the mock's, to the digit, and the two themes differ in every one.
    expect(Object.fromEntries(Object.keys(MOCK_DARK).map((name) => [name, dark[name]]))).toEqual(MOCK_DARK);
    expect(Object.fromEntries(Object.keys(ADDED_DARK).map((name) => [name, dark[name]]))).toEqual(ADDED_DARK);
    expect(Object.keys({ ...MOCK_DARK, ...ADDED_DARK }).filter((name) => light[name] === dark[name])).toEqual([]);
    // The open row's ground is the one the mock drew it on, under the dark theme.
    expect(dark['--c-row-active']).toBe(dark['--c-surface-2']);
    expect([lightRule.declarations['color-scheme'], darkRule.declarations['color-scheme']]).toEqual(['light', 'dark']);
    // The type, the spacing and the radius are the mock's, set once for both.
    expect(sorted(Object.keys(shared))).toEqual(sorted(MOCK_SHARED));
    expect(Object.keys(shared).filter((name) => name in light || name in dark)).toEqual([]);
    // Every token a rule reads is one the sheet sets, but the host's bar and the meter's width, which the page sets on the fill.
    const set = new Set([...Object.keys(light), ...Object.keys(shared)]);
    const read = rules.flatMap((rule) =>
      Object.values(rule.declarations).flatMap((value) => [...value.matchAll(TOKEN_READ)].map((m) => m[1] ?? '')),
    );
    expect(unique(read.filter((name) => !set.has(name)))).toEqual(['--bar', '--c-meter-width']);
  });

  it('shows the dark attribute failing when a token is missing from it or changed', () => {
    const without = Object.keys(dark).filter((name) => name !== '--c-fg-subtle');
    expect(Object.keys(light).filter((name) => !without.includes(name))).toEqual(['--c-fg-subtle']);
    const changed: Readonly<Record<string, string | undefined>> = { ...dark, '--c-fg-subtle': '#707c8b' };
    expect(Object.keys(MOCK_DARK).filter((name) => changed[name] !== MOCK_DARK[name])).toEqual(['--c-fg-subtle']);
  });

  it('the open row is told from the row under the pointer', () => {
    // The light theme's open row is darker than the row the pointer is on, as the dark theme's is lighter.
    expect(contrast(THEMES.light.rowActive, THEMES.light.surface)).toBeGreaterThanOrEqual(LEAST_ROW_GAP);
    expect(declared(rules, '.asha-app .c-session:hover')['background']).toBe('var(--c-surface)');
    expect(declared(rules, '.asha-app .c-session.is-active')['background']).toBe('var(--c-row-active)');
  });

  it('names no colour outside the two theme rules: each rule reads a token, and a tint is a mix of one', () => {
    const literals = (list: readonly Rule[]): readonly string[] =>
      list.flatMap((rule) =>
        Object.entries(rule.declarations)
          .filter(([, value]) => COLOUR_CODE.test(value) || COLOUR_NAME.test(value))
          .map(([name, value]) => `${rule.selectors.join(', ')} { ${name}: ${value} }`),
      );
    const outside = rules.filter((rule) => rule !== lightRule && rule !== darkRule);
    expect(literals(outside)).toEqual([]);
    // The theme rules do: every colour of the table and the translucent three, the light grain being no colour at all.
    expect(literals([darkRule]).map((entry) => entry.split(' ')[2])).toEqual(
      Object.keys(dark).map((name) => `${name}:`),
    );
    expect(literals([lightRule]).map((entry) => entry.split(' ')[2])).toEqual(
      Object.keys(light)
        .filter((name) => name !== '--c-grain')
        .map((name) => `${name}:`),
    );
    // A rule that does name one is found.
    const planted = rulesOf('.asha-app .c-pre { color: #fff; border: 1px solid white; background: rgb(0 0 0 / 0.5); }');
    expect(literals(planted)).toEqual([
      '.asha-app .c-pre { color: #fff }',
      '.asha-app .c-pre { border: 1px solid white }',
      '.asha-app .c-pre { background: rgb(0 0 0 / 0.5) }',
    ]);

    // Every tint is color-mix(in srgb, <token> N%, transparent): the figures are those a text is measured on in the table, drawn
    // from the rules, or a border, a glow or a track no text stands on.
    const used = [...css.matchAll(TINT)].map((m) => `${m[1] ?? ''} ${m[2] ?? ''}`);
    expect(css.split('color-mix(').length - 1).toBe(used.length);
    const measuredOn = USES.flatMap((row) => row.on.flatMap((spec) => groundsOf(rules, spec)))
      .flatMap(tintsOf)
      .map((entry) => {
        const [role = '', percent = ''] = entry.split(' ');
        return `${isRole(role) ? NAMES[role] : role} ${percent}`;
      });
    const other = ['--c-accent 18', '--c-accent 20', '--c-error 40', '--c-fg 10', '--c-success 40'];
    expect(sorted(unique(used))).toEqual(sorted(unique([...measuredOn, ...other])));
  });

  it('hides a folded list only outside the narrow room: every rule that folds it is one of the wide rooms', () => {
    const OUTSIDE = '.asha-app :where(.c-console:not(.is-room-narrow)) .c-body.is-collapsed';
    const folds = (sheet: string): readonly Rule[] =>
      rulesOf(sheet).filter((rule) => rule.selectors.some((selector) => selector.includes('.is-collapsed')));
    const hides = (list: readonly Rule[]): readonly string[] =>
      list.filter((rule) => rule.declarations['display'] === 'none').flatMap((rule) => rule.selectors);
    // Every selector that mentions a folded list starts with the wide rooms' prefix, so none reaches the drawer.
    expect(
      folds(css)
        .flatMap((rule) => rule.selectors)
        .filter((selector) => !selector.startsWith(OUTSIDE)),
    ).toEqual([]);
    // What it hides is the label, the tick, the rows and the agent card: the same four as the mock hid.
    const hidden = ['.c-panel__head-label', '.c-panel--sessions .tick', '.c-sessions', '.c-agentpick'];
    expect(hides(folds(css)).map((selector) => selector.slice(OUTSIDE.length).trim())).toEqual(hidden);
    // Its rail is 44 px, the head is centred on it, and the fold button turns over: only outside the narrow room too.
    expect(folds(css).map((rule) => [rule.selectors.length, Object.keys(rule.declarations)])).toEqual([
      [1, ['grid-template-columns']],
      [hidden.length, ['display']],
      [1, ['padding', 'justify-content']],
      [1, ['margin-left', 'transform']],
    ]);
    expect(folds(css)[0]?.declarations['grid-template-columns']).toBe(`${String(TARGET_PX)}px minmax(0, 1fr)`);
    // The mock's rule, which hid them in every room (:211-214), is found.
    const mock =
      '.asha-app .c-body.is-collapsed .c-sessions, .asha-app .c-body.is-collapsed .c-agentpick { display: none; }';
    expect(hides(folds(mock)).filter((selector) => !selector.startsWith(OUTSIDE))).toEqual([
      '.asha-app .c-body.is-collapsed .c-sessions',
      '.asha-app .c-body.is-collapsed .c-agentpick',
    ]);
    // And no other rule of the sheet hides the list, its rows or its card, but in the rooms outside the narrow one.
    expect(hidesListInNarrow(rules)).toEqual([]);
    expect(hidesListInNarrow(rulesOf('.asha-app .c-sessions { display: none; }'))).toEqual(['.asha-app .c-sessions']);
  });

  it('stops every animation and transition under reduced motion, in the file’s last block', () => {
    const blocks = topLevel(css);
    const REDUCED = '@media (prefers-reduced-motion: reduce)';
    expect(blocks.filter((head) => head.includes('prefers-reduced-motion'))).toEqual([REDUCED]);
    expect(blocks.at(-1)).toBe(REDUCED);
    const inside = rules.filter((rule) => rule.within.includes(REDUCED));
    // The universal rule is there, important so that no rule of the page outranks it, and it names every animation property.
    expect(inside[0]?.selectors).toEqual(['.asha-app.asha-app *', '.asha-app *::before', '.asha-app *::after']);
    expect(inside[0]?.declarations).toEqual({
      animation: 'none !important',
      transition: 'none !important',
      'scroll-behavior': 'auto !important',
    });
    // The press that scaled a button does not, and the bar that would stand still part full is left out.
    const presses = [
      '.asha-app .c-iconbtn:active',
      '.asha-app .c-send:active',
      '.asha-app .c-stop:active',
      '.asha-app .c-retry:active',
    ];
    expect(inside.slice(1).map((rule) => [rule.selectors, rule.declarations])).toEqual([
      [presses, { transform: 'none' }],
      [['.asha-app .c-prep__bar'], { display: 'none' }],
    ]);
    // Every press of the page that scales is one of those four.
    const scaling = rules.filter(
      (rule) => !rule.within.includes(REDUCED) && (rule.declarations['transform'] ?? '').startsWith('scale('),
    );
    expect(sorted(scaling.flatMap((rule) => rule.selectors))).toEqual(sorted(presses));
    // Everything the page animates is the page's own keyframes, each one that exists.
    const named = [...css.matchAll(KEYFRAMES)].map((m) => m[1] ?? '');
    const animated = rules
      .filter((rule) => !rule.within.includes(REDUCED))
      .flatMap((rule) =>
        rule.declarations['animation'] === undefined ? [] : [rule.declarations['animation'].split(' ')[0] ?? ''],
      );
    expect(animated.filter((name) => !named.includes(name))).toEqual([]);
    expect(new Set(animated).size).toBe(named.length);
    expect(sorted(named)).toEqual([
      'asha-activity-pulse',
      'asha-blink',
      'asha-chat-pulse',
      'asha-fade-up',
      'asha-prep-sweep',
      'asha-think',
    ]);
    // The pulse of the start's line moves its colour between two greys that both meet their ratio, where the mock dimmed it to
    // 60 % of its opacity, which falls under 3 to 1.
    const pulse = rules.filter((rule) => rule.within.includes('@keyframes asha-activity-pulse'));
    expect(pulse.flatMap((rule) => Object.keys(rule.declarations))).toEqual(['color', 'color']);
  });

  it('keeps the marks that are a background alone, and the open row, under forced colours', () => {
    const FORCED = '@media (forced-colors: active)';
    const heads = topLevel(css);
    // Before the reduced-motion block, which is the file's last.
    expect(heads.indexOf(FORCED)).toBeGreaterThan(-1);
    expect(heads.indexOf(FORCED)).toBeLessThan(heads.length - 1);
    const inside = rules.filter((rule) => rule.within.includes(FORCED));
    expect(inside.map((rule) => [sorted(rule.selectors), rule.declarations])).toEqual([
      [
        sorted([
          '.asha-app .c-dot',
          '.asha-app .c-meter i',
          '.asha-app .c-stop i',
          '.asha-app .c-cursor',
          '.asha-app .c-thinking__dots i',
          '.asha-app .c-prep__fill',
          '.asha-app .c-session.is-active::before',
        ]),
        { 'forced-color-adjust': 'none', background: 'CanvasText' },
      ],
      // The neutral dot, a hollow ring (a call that found nothing), stays hollow, drawn in the system's text colour.
      [['.asha-app .c-dot--off'], { background: 'transparent', 'border-color': 'CanvasText' }],
      // The meter's track is an outline, so the bar shows on whichever page colour the system's palette gives.
      [
        ['.asha-app .c-meter'],
        { 'forced-color-adjust': 'none', background: 'transparent', outline: '1px solid CanvasText' },
      ],
      [['.asha-app .c-session.is-active'], { 'border-left-color': 'Highlight' }],
    ]);
  });

  it('keeps an element with the hidden attribute hidden, whatever display a class gives it', () => {
    expect(hiddenProblems(rules)).toEqual([]);
    // The page does give display to classes (flex, grid), so the attribute's own `none` is not enough: only !important outranks them.
    expect(
      rules.filter((rule) => ['flex', 'grid'].includes(rule.declarations['display'] ?? '')).length,
    ).toBeGreaterThan(0);
    // The rule gone, its !important gone, and a later !important display of another rule, are each found.
    expect(hiddenProblems(rules.filter((rule) => !rule.selectors.includes(HIDDEN)))).toEqual([`no rule ${HIDDEN}`]);
    expect(hiddenProblems(moved(rules, HIDDEN, 'display', 'none'))).toEqual([`${HIDDEN} display: none`]);
    expect(hiddenProblems([...rules, ...rulesOf('.asha-app .c-send { display: flex !important; }')])).toEqual([
      '.asha-app .c-send sets display !important and may beat .asha-app [hidden]',
    ]);
  });

  it('lets nothing dim a text unseen: an opacity below 1 is on a list, with its reason', () => {
    expect(dimProblems(rules, DIMMED)).toEqual([]);
    expect(Object.values(DIMMED).filter((reason) => reason === '')).toEqual([]);
    // The fault the table could not see: the lowest text, a row's meta line, dimmed by opacity alone (2.15 to 1 rendered, light).
    const dimmed = ['.asha-app .c-session__meta opacity: 0.55'];
    expect(dimProblems(moved(rules, '.asha-app .c-session__meta', 'opacity', '0.55'), DIMMED)).toEqual(dimmed);
    expect(dimProblems([...rules, ...rulesOf('.asha-app .c-session__meta { opacity: 0.55; }')], DIMMED)).toEqual(
      dimmed,
    );
    // A value that is no number is no opacity of 1 either; 1 is none.
    expect(dimProblems([...rules, ...rulesOf('.asha-app .c-x { opacity: var(--o); }')], DIMMED)).toEqual([
      '.asha-app .c-x opacity: var(--o)',
    ]);
    expect(dimProblems([...rules, ...rulesOf('.asha-app .c-x { opacity: 1; }')], DIMMED)).toEqual([]);
    // An entry whose rule has gone, or dims no more, is found, so the list cannot go stale.
    expect(
      dimProblems(
        rules.filter((rule) => !rule.selectors.includes('.asha-app .c-btn:disabled')),
        DIMMED,
      ),
    ).toEqual(['.asha-app .c-btn:disabled is on the list and dims nothing']);
    expect(dimProblems(moved(rules, '.asha-app .c-btn:disabled', 'opacity', '1'), DIMMED)).toEqual([
      '.asha-app .c-btn:disabled is on the list and dims nothing',
    ]);
  });

  it('lets no background hide from the table: each is read by a row or is one no text stands on', () => {
    expect(backgroundProblems(rules, USES, NO_TEXT_ON)).toEqual([]);
    expect(Object.values(NO_TEXT_ON).filter((reason) => reason === '')).toEqual([]);
    // The fault the table could not see: a wrapper no row names (the sources' box) painted the colour of the text on it.
    const wrapper = ['.asha-app .c-msg__sources paints a background no row reads'];
    const fault = (name: string): readonly Rule[] => [
      ...rules,
      ...rulesOf(`.asha-app .c-msg__sources { ${name}: var(--c-fg-dim); }`),
    ];
    expect(backgroundProblems(fault('background'), USES, NO_TEXT_ON)).toEqual(wrapper);
    expect(backgroundProblems(fault('background-color'), USES, NO_TEXT_ON)).toEqual(wrapper);
    // One that paints nothing is no ground; one in an at-rule is told by its place.
    expect(
      backgroundProblems(
        rulesOf('.asha-app .c-x { background: transparent; } .asha-app .c-y { background: none; }'),
        [],
        {},
      ),
    ).toEqual([]);
    expect(
      backgroundProblems(
        rulesOf('@media (forced-colors: active) { .asha-app .c-x { background: CanvasText; } }'),
        [],
        {},
      ),
    ).toEqual(['@media (forced-colors: active) > .asha-app .c-x paints a background no row reads']);
    // A row that no longer names a ground leaves its rule unread: the rule goes to the list or the row comes back.
    const without = USES.map((row) => ({
      ...row,
      on: row.on.filter((spec) => !spec.includes(`${AT}.asha-app .c-modal`)),
    }));
    expect(backgroundProblems(rules, without, NO_TEXT_ON)).toEqual([
      '.asha-app .c-modal paints a background no row reads',
    ]);
    // An entry whose rule paints none, or that a row reads, is found, so the list cannot go stale.
    const first = Object.keys(NO_TEXT_ON)[0] ?? '';
    expect(
      backgroundProblems(
        rules.filter((rule) => !rule.selectors.includes(first)),
        USES,
        NO_TEXT_ON,
      ),
    ).toEqual([`${first} is on the list and paints no background`]);
    expect(backgroundProblems(rules, USES, { ...NO_TEXT_ON, '.asha-app .c-panel--chat': 'a ground' })).toEqual([
      '.asha-app .c-panel--chat is on the list and a row reads it',
    ]);
  });

  it('every class the mock draws is a selector', () => {
    // The page's classes (chat-v1.html, its markup and its script), by the part that sets them. Not in the list: the chats
    // button's two glyph classes (c-chats-btn__local, c-chats-btn__web), since one glyph serves both places (R88), and the mock's
    // own controls, frame and website view.
    const MOCK_CLASSES = [
      // T19, the page: the console, the body, the header, the room and the drawer's state.
      'c-console',
      'c-body',
      'c-panel',
      'c-panel--chat',
      'c-panel--sessions',
      'c-panel__head',
      'c-panel__head-label',
      'tick',
      'c-chat__head',
      'c-chat__id',
      'c-chat__id-role',
      'c-chat__id-num',
      'c-agent-portrait',
      'c-agent-portrait__face',
      'c-chip',
      'c-chip--online',
      'c-chip--training',
      'c-chip--off',
      'c-chip--error',
      'c-dot',
      'c-dot--ok',
      'c-dot--run',
      'c-dot--wait',
      'c-dot--pulse',
      'c-dot--err',
      'c-dot--off',
      'c-chat__scroll',
      'c-composer__above',
      'c-storage',
      'c-storage__row',
      'c-meter',
      'is-room-mid',
      'is-room-narrow',
      'is-drawer-open',
      'c-drawer-backdrop',
      'c-iconbtn',
      'c-chats-btn',
      // T13, T14: messages, their markdown, the sources, the tool cards and the start.
      'c-thread',
      'c-msg',
      'c-msg--user',
      'c-msg--agent',
      'c-msg--waiting',
      'c-msg--typing',
      'c-msg__avatar',
      'c-msg__avatar--agent',
      'c-msg__avatar--user',
      'c-msg__body',
      'c-msg__chip',
      'c-msg__chip--end',
      'c-msg__md',
      'c-md-ul',
      'c-md-ol',
      'c-md-h',
      'c-md-quote',
      'c-md-rule',
      'c-md-table-wrap',
      'c-md-table',
      'c-cite',
      'c-cursor',
      'c-msg__sources',
      'c-msg__sources-label',
      'c-source',
      'c-source__n',
      'c-source__d',
      'c-toolcall',
      'c-toolcall--open',
      'c-toolcall__head',
      'c-toolcall__chevron',
      'ic',
      'c-toolcall__label',
      'c-toolcall__name',
      'c-toolcall__state',
      'ok',
      'err',
      'c-toolcall__body',
      'k',
      'v',
      'c-notice',
      'c-notice--info',
      'c-notice--warn',
      'c-notice--error',
      'c-notice--quiet',
      'c-notice__title',
      'c-notice__row',
      'c-notice__meta',
      'c-notice__steps',
      'c-pre',
      'c-retry',
      'c-typing__activity',
      // The thinking mark, which the mock does not draw (the owner, 2026-12-19).
      'c-thinking',
      'c-thinking__dots',
      'c-thinking__words',
      'c-start',
      'c-start__step',
      'c-start__hint',
      'c-prep__bar',
      'c-prep__fill',
      // T15: the list, its menu and its fold.
      'c-sessions',
      'c-sessions__group',
      'c-sessions__note',
      'c-sessions__retry',
      'c-sessions__locked',
      'c-newchat',
      'c-session',
      'is-active',
      'c-session__main',
      'c-session__top',
      'c-session__title',
      'c-session__meta',
      'c-session__status',
      'c-session__more',
      'c-rename',
      'c-rename__input',
      'c-rename__actions',
      'c-collapse-btn',
      'c-sessions-close',
      'is-collapsed',
      'c-agentpick',
      'c-agentpick__img',
      'c-agentpick__name',
      'c-agentpick__role',
      'c-ctxmenu',
      'c-ctxmenu__item',
      'c-ctxmenu__item--danger',
      // T16: the dialogs.
      'c-modal-backdrop',
      'c-modal',
      'c-modal__title',
      'c-modal__message',
      'c-modal__actions',
      // The agreement, which the mock does not draw: the classes its dialog sets are its contract with this sheet.
      'c-modal--wide',
      'c-modal__status',
      'c-agreement',
      'c-agreement__part',
      'c-agreement__text',
      'c-agreement__closing',
      'c-btn',
      'c-btn--primary',
      'c-btn--danger',
      'c-btn--small',
      // T17: the composer.
      'c-composer',
      'c-composer__inner',
      'c-composer__box',
      'c-send',
      'c-stop',
      // The kit's: the host of an address that link() writes after its words (R139).
      'asha-link-host',
    ];
    const selectors = rules
      .filter((rule) => !rule.within.some((head) => head.startsWith('@keyframes')))
      .flatMap((rule) => rule.selectors);
    const missing = (list: readonly string[], sheet: readonly string[]): readonly string[] =>
      list.filter((name) => !sheet.some((selector) => classesOf(selector).includes(`.${name}`)));
    expect(missing(MOCK_CLASSES, selectors)).toEqual([]);
    expect(new Set(MOCK_CLASSES).size).toBe(MOCK_CLASSES.length);
    // A class with no rule is found: here the one the mock draws without a rule of its own.
    expect(missing(['c-msg--agent', 'c-msg'], ['.asha-app .c-msg--user', '.asha-app .c-msg'])).toEqual([
      'c-msg--agent',
    ]);
  });

  it('keeps a phone’s width: nothing in the page can be wider than its room, and the drawer is out of the way when closed', () => {
    const NARROW = '.asha-app :where(.c-console.is-room-narrow)';
    const HOLDS: readonly (readonly [string, string, string])[] = [
      ['.asha-app', 'text-size-adjust', '100%'],
      ['.asha-app', '-webkit-text-size-adjust', '100%'],
      ['.asha-app .c-console', 'overflow', 'hidden'],
      ['.asha-app .c-body', 'overflow', 'hidden'],
      ['.asha-app .c-body', 'min-width', '0'],
      ['.asha-app .c-panel', 'min-width', '0'],
      ['.asha-app .c-chat__scroll', 'overflow-x', 'hidden'],
      ['.asha-app .c-chat__scroll', 'min-width', '0'],
      ['.asha-app .c-thread', 'min-width', '0'],
      ['.asha-app .c-msg', 'min-width', '0'],
      ['.asha-app .c-msg__body', 'min-width', '0'],
      ['.asha-app .c-msg__body', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-msg__md pre', 'white-space', 'pre-wrap'],
      ['.asha-app .c-msg__md pre', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-msg__md pre code', 'background', 'none'],
      ['.asha-app .c-msg__md pre code', 'border', '0'],
      ['.asha-app .c-msg__md pre code', 'padding', '0'],
      ['.asha-app .c-md-table-wrap', 'overflow-x', 'auto'],
      ['.asha-app .c-md-table-wrap', 'max-width', '100%'],
      ['.asha-app .c-toolcall__body', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-toolcall__label', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-notice', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-pre', 'white-space', 'pre-wrap'],
      ['.asha-app .c-pre', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-source', 'max-width', '100%'],
      ['.asha-app .c-source', 'white-space', 'normal'],
      ['.asha-app .c-source__d', 'min-width', '0'],
      ['.asha-app .c-source__d', 'overflow-wrap', 'anywhere'],
      ['.asha-app .asha-link-host', 'overflow-wrap', 'anywhere'],
      ['.asha-app .asha-link-host', 'unicode-bidi', 'isolate'],
      ['.asha-app .c-start', 'min-width', 'min(260px, 70vw)'],
      ['.asha-app .c-prep__bar', 'width', 'min(260px, 100%)'],
      ['.asha-app .c-modal', 'width', 'min(420px, 100%)'],
      // The agreement's dialog is as wide as its room and no taller: the licences scroll inside it, Agree stays in reach.
      ['.asha-app .c-modal.c-modal--wide', 'width', 'min(640px, 100%)'],
      ['.asha-app .c-modal.c-modal--wide', 'max-height', '100%'],
      ['.asha-app .c-modal.c-modal--wide', 'display', 'flex'],
      ['.asha-app .c-modal.c-modal--wide', 'flex-direction', 'column'],
      ['.asha-app .c-modal-backdrop', 'grid-template-rows', 'minmax(0, 1fr)'],
      ['.asha-app .c-agreement', 'overflow', 'auto'],
      ['.asha-app .c-agreement', 'min-height', '0'],
      ['.asha-app .c-agreement__text', 'white-space', 'pre-wrap'],
      ['.asha-app .c-agreement__text', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-modal__title', 'overflow-wrap', 'anywhere'],
      ['.asha-app .c-modal__message', 'overflow-wrap', 'anywhere'],
      // The status line stays rendered when empty, with no room of its own: it is a live region, and one that is not
      // rendered is not in the accessibility tree, so the words put into it later would not be reliably said.
      ['.asha-app .c-modal__status:empty', 'margin', '0'],
      // The ring of a summary is drawn inside it: the agreement's scroll box would clip it at 3 px outside.
      ['.asha-app .c-agreement__part summary:focus-visible', 'outline-offset', '-2px'],
      ['.asha-app .c-modal:focus-visible', 'outline', 'none'],
      ['.asha-app .c-chat__id', 'min-width', '0'],
      ['.asha-app .c-chat__id-role', 'text-overflow', 'ellipsis'],
      ['.asha-app .c-session__title', 'text-overflow', 'ellipsis'],
      ['.asha-app .c-composer textarea', 'min-width', '0'],
      ['.asha-app .c-rename__input', 'min-width', '0'],
      [`${NARROW} .c-body`, 'display', 'block'],
      [`${NARROW} .c-panel--chat`, 'position', 'absolute'],
      [`${NARROW} .c-msg`, 'max-width', '100%'],
      [`${NARROW} .c-panel--sessions`, 'width', 'min(320px, 86%)'],
      [`${NARROW} .c-panel--sessions`, 'transform', 'translateX(-102%)'],
      [`${NARROW} .c-panel--sessions`, 'visibility', 'hidden'],
      [`${NARROW}.is-drawer-open .c-panel--sessions`, 'visibility', 'visible'],
      [`${NARROW} .c-drawer-backdrop`, 'visibility', 'hidden'],
    ];
    expect(HOLDS.filter(([selector, name, value]) => declared(rules, selector)[name] !== value)).toEqual([]);
    // The status line is never taken out of the page, empty or not, and the agreement's dialog is no `.c-modal` of lower weight.
    expect(declared(rules, '.asha-app .c-modal__status:empty')['display']).toBeUndefined();
    expect(declared(rules, '.asha-app .c-modal__status')['display']).toBeUndefined();
    expect(declared(rules, '.asha-app .c-modal--wide')).toEqual({});
    // The page is one column of exactly the room's height, whose conversation scrolls inside it.
    expect(declared(rules, '.asha-app')['height']).toBe('calc(100dvh - var(--bar, 64px))');
    // A held rule that is gone is found.
    expect(declared(rules, '.asha-app .c-nothing')['overflow']).toBeUndefined();
  });

  it('draws the lists, quotes and tables of a reply from the side its text starts on, not from the left', () => {
    expect(physicalProblems(rules)).toEqual([]);
    expect(declared(rules, '.asha-app .c-md-ul')['padding-inline-start']).toBe('var(--c-space-6)');
    expect(declared(rules, '.asha-app .c-md-ol')['padding-inline-start']).toBe('var(--c-space-6)');
    expect(declared(rules, '.asha-app .c-md-quote')['border-inline-start']).toBe('2px solid var(--c-accent-deep)');
    // The fault it is for: a list indented from the left, in a reply that reads right to left.
    expect(physicalProblems(moved(rules, '.asha-app .c-md-ol', 'padding-left', 'var(--c-space-6)'))).toEqual([
      '.asha-app .c-md-ul padding-left',
      '.asha-app .c-md-ol padding-left',
    ]);
    expect(physicalProblems([...rules, ...rulesOf('.asha-app .c-md-table th { text-align: left; }')])).toEqual([
      '.asha-app .c-md-table th text-align',
    ]);
    expect(
      physicalProblems([...rules, ...rulesOf('.asha-app .c-msg__md blockquote { border-right-color: red; }')]),
    ).toEqual(['.asha-app .c-msg__md blockquote border-right-color']);
    // What is not a reply's block is not held to it.
    expect(physicalProblems([...rules, ...rulesOf('.asha-app .c-toolcall { margin-left: 4px; }')])).toEqual([]);
  });

  it('lets no line stay whole but a one-line label’s, and fenced code wrap', () => {
    expect(wrapProblems(rules)).toEqual([]);
    // A fenced block that keeps its lines whole, or has no rule at all, and a rule that keeps a line whole, are found.
    const fenced = (value: string): readonly Rule[] => moved(rules, '.asha-app .c-msg__md pre', 'white-space', value);
    expect(wrapProblems(fenced('pre'))).toEqual([
      '.asha-app .c-msg__md pre keeps a line whole',
      '.asha-app .c-msg__md pre cannot wrap',
    ]);
    expect(wrapProblems(fenced('nowrap'))).toEqual([
      '.asha-app .c-msg__md pre keeps a line whole',
      '.asha-app .c-msg__md pre cannot wrap',
    ]);
    expect(wrapProblems(rules.filter((rule) => !rule.selectors.includes('.asha-app .c-msg__md pre')))).toEqual([
      'no rule for a fenced block',
    ]);
    expect(wrapProblems(moved(rules, '.asha-app .c-source', 'white-space', 'nowrap'))).toEqual([
      '.asha-app .c-source keeps a line whole',
    ]);
  });

  it('never clips the host of an address, nor the words round it (R139)', () => {
    expect(clipProblems(rules)).toEqual([]);
    // The pill's ellipsis, which cut the host, and a hidden overflow on its parent are found.
    expect(clipProblems(moved(rules, '.asha-app .c-source__d', 'text-overflow', 'ellipsis'))).toEqual([
      '.asha-app .c-source__d text-overflow: ellipsis',
    ]);
    expect(clipProblems([...rules, ...rulesOf('.asha-app .c-msg__md { overflow: hidden; }')])).toEqual([
      '.asha-app .c-msg__md overflow: hidden',
    ]);
    // Two lines in a pill are a pill of 14 px corners, not a stadium of 999 px.
    expect(declared(rules, '.asha-app .c-source')['border-radius']).toBe('14px');
  });

  it('gives the fold button a 44 px target round its 24 px square, and links an underline, and the meter its width', () => {
    const square = declared(rules, '.asha-app .c-collapse-btn');
    const reach = declared(rules, '.asha-app .c-collapse-btn::after');
    expect([square['width'], square['height'], square['position'], reach['position'], reach['inset']]).toEqual([
      `${String(SQUARE_PX)}px`,
      `${String(SQUARE_PX)}px`,
      'relative',
      'absolute',
      `-${String(REACH_PX)}px`,
    ]);
    // The square and the reach on each side make the width of the rail the button folds the list to.
    expect(SQUARE_PX + SIDES * REACH_PX).toBeGreaterThanOrEqual(TARGET_PX);
    // A link in a reply is underlined, so it is told from the words round it; a citation is told by its shape.
    expect(declared(rules, '.asha-app .c-msg__md a:not(.c-cite)')['text-decoration']).toBe('underline');
    expect(declared(rules, '.asha-app :where(.c-console) a')['text-decoration']).toBe('none');
    // The meter's fill reads the width the page sets on it.
    expect(declared(rules, '.asha-app .c-meter i')['width']).toBe('var(--c-meter-width, 0%)');
    // R229 item 4: the notices are a thread of their own under the thread: a gap of the thread's own between the two when the
    // notices hold anything (24 px, 16 in the narrow room), and none when they hold nothing (the column is empty).
    expect(declared(rules, '.asha-app .c-thread + .c-thread:not(:empty)')['margin-top']).toBe('var(--c-space-6)');
    expect(
      declared(rules, '.asha-app :where(.c-console.is-room-narrow) .c-thread + .c-thread:not(:empty)')['margin-top'],
    ).toBe('var(--c-space-4)');
    // Fix round 3: a notice's row wraps, and the text's column of a row with two buttons or more has a basis of 200 px, so that
    // on a phone the buttons go under the text and do not squeeze it to a few words; the row of one button is the design's.
    expect(declared(rules, '.asha-app .c-notice__row')['flex-wrap']).toBe('wrap');
    expect(declared(rules, '.asha-app .c-notice__row > :first-child')['flex']).toBe('1');
    expect(declared(rules, '.asha-app .c-notice__row--buttons > :first-child')['flex']).toBe('1 1 200px');
    expect(declared(rules, '.asha-app .c-notice__row--buttons > :first-child')['min-width']).toBeUndefined();
    // R230 item 2: a citation in a reply being written is no link and has a link's colour.
    expect(declared(rules, '.asha-app span.c-cite')['color']).toBe('var(--c-accent)');
  });
});
