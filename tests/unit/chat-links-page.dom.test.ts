// The link check of Chat's answers (images/chat/src/sources.ts `checkLinks`; docs/plans/chat.md 6.5; part 3 tasks, T9; R101, R169,
// R186, R188, R224) held against the page's reader of a saved reply (modules/app_chat/src/markdown.ts `renderMarkdown`, `links`): whatever text the model
// writes, once `checkLinks` has read it, every anchor the page draws from it goes to an address the person was offered. The text is
// hostile: seven one-line texts that once left an anchor to an address nobody offered, a link in every block the page draws (a table
// cell, a heading, a quote, a list item), code that the check leaves as it was written (inline and fenced, and every prefix of it,
// since a reply is read again at each piece that arrives), and two seeded random walks over the characters that make, break and hide
// a link, one of them over the shapes of code. On the applications' strict fake DOM.

import { describe, expect, it } from 'vitest';

import { Offered } from '../../images/chat/src/offered.js';
import { checkLinks } from '../../images/chat/src/sources.js';
import { renderMarkdown } from '../../modules/app_chat/src/markdown.js';
import { asFake, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';

/** How many problems a failed walk lists. */
const PROBLEMS_SHOWN = 10;
/** The anchors of the text of offered links: one in each block. */
const FOUR_ANCHORS = 4;

const doc = strictWindow().document.asDocument();
const OFFERED = 'https://offered.example/a';
const WIKI = 'https://offered.example/wiki/A_(b)';
const EVIL = 'https://evil.example/e';
const offered = new Offered();
offered.add(OFFERED);
offered.add(WIKI);

/** Every address of an anchor the page draws from `text`, in order. */
function hrefsOf(text: string): string[] {
  return renderMarkdown(doc, text, [], 'links')
    .map(asFake)
    .flatMap((node: AppElement) => [node, ...(node.descendants() as AppElement[])])
    .filter((node) => node.tagName.toLowerCase() === 'a')
    .map((node) => node.getAttribute('href') ?? '');
}

/** The anchors the page draws from `text` once its links are checked, which go to an address nobody offered. */
const leaksOf = (text: string): string[] => hrefsOf(checkLinks(text, offered)).filter((href) => !offered.ok(href));

describe('the page reads what the link check leaves', () => {
  it('draws no anchor to an address nobody offered from seven one-line texts that once left one', () => {
    const payloads = [
      `see <[here](${EVIL})> now`,
      `a \\\`[here](${EVIL})\` b`,
      `[a\\]](${EVIL})`,
      `[[](https:offered.example/a#](${EVIL})`,
      `\u00a0\`\`\`\n[here](${EVIL})`,
      `~~~\r~~~\n[here](${EVIL})`,
      `\`[here](${EVIL})\n- \``,
    ];
    payloads.forEach((payload) => {
      expect(leaksOf(payload), JSON.stringify(payload)).toEqual([]);
      const once = checkLinks(payload, offered);
      expect(checkLinks(once, offered), JSON.stringify(payload)).toBe(once);
    });
  });

  it('draws no anchor from a link that stands in any block: a table cell, a heading, a quote, a list item, after a rule', () => {
    const blocks = [
      `| a | b |\n|---|---|\n| [x](${EVIL}) | [y](${OFFERED}) |`,
      `## See [x](${EVIL})`,
      `> said [x](${EVIL})\n> more`,
      `- [x](${EVIL})\n  - [y](${EVIL})`,
      `1. [x](${EVIL})`,
      `---\n[x](${EVIL})\n***`,
      `> - | [x](${EVIL}) |`,
      `# [x](${EVIL})\n\n> [x](${EVIL})\n\n| [x](${EVIL}) |\n|---|\n\n- [x](${EVIL})`,
    ];
    blocks.forEach((block) => {
      expect(leaksOf(block), JSON.stringify(block)).toEqual([]);
    });
  });

  it('keeps an anchor to an address that was offered, in any block', () => {
    const text = `## [a](${OFFERED})\n\n> [b](${WIKI})\n\n| [c](${OFFERED}#top) |\n|---|\n\n- [d](<${OFFERED}>)`;
    expect(checkLinks(text, offered)).toBe(text);
    expect(hrefsOf(text).length).toBeGreaterThanOrEqual(FOUR_ANCHORS);
    expect(hrefsOf(text).filter((href) => !offered.ok(href))).toEqual([]);
    expect(leaksOf(text)).toEqual([]);
  });

  it('draws no anchor from a link made by taking the marks that reorder text out of the text', () => {
    expect(leaksOf(`[x]\u202e(${EVIL})`)).toEqual([]);
    expect(leaksOf(`[x](https://ev\u2066\u2069il.example/e)`)).toEqual([]);
    expect(leaksOf(`\u202e<${EVIL}\u202c>`)).toEqual([]);
  });

  it('a reference link and a bare address are text on the page, and stay no link after the check', () => {
    const reference = `[x]: ${EVIL}\n\nsee [x] and [x][] and [y][x]\n\n> [z]: ${EVIL}`;
    expect(hrefsOf(reference)).toEqual([]);
    expect(hrefsOf(checkLinks(reference, offered))).toEqual([]);
    const bare = `see ${EVIL} and https://offered.example/a.`;
    expect(hrefsOf(bare)).toEqual([]);
    expect(hrefsOf(checkLinks(bare, offered))).toEqual([]);
  });

  describe('code is left as it was written, and no link in a prefix of it is drawn either', () => {
    const code = [
      `use \`[x](${EVIL})\` for a link`,
      `Call \`fns[i](x)\` and \`\`map[k](v)\`\` here`,
      `a \\\`[x](${EVIL})\` b`,
      `\`\n\`[x](${EVIL})\``,
      `\`[x](${EVIL})\n- `,
      `\`\`[x](${EVIL})\``,
      `| a | b | c |\n|---|---|---|\n| \`a\` | \`b | [x](${EVIL})\` |`,
      `1. \`\`\`\n  \`\`\`\n  [x](${EVIL})\n  \`\`\``,
      `- \n  \`\`\`\n- [x](${EVIL})\n\`\`\``,
      `- a\n  \`\`\`md\n  [docs](${EVIL})\n  \`\`\`\n- b \`[x](${EVIL})\``,
      `1. Run:\n   \`\`\`sh\n   npm i\n   \`\`\`\n2. Then:\n\n\`\`\`md\n[docs](${EVIL})\n\`\`\`\n\nand [y](${EVIL})`,
      `\`a\` and [x](${EVIL}) then \`b\``,
      `\`\\\`[x](${EVIL})\``,
      `a|||\n-|-|-\n\`|[x](${EVIL})\``,
      `10. \`\`\`\n\`\`\`\n[x](${EVIL})\n\`\`\``,
    ];

    it('draws no anchor to an address nobody offered from any of them, and from none of their prefixes', () => {
      const prefixes = code.flatMap((text) => Array.from({ length: text.length + 1 }, (_, end) => text.slice(0, end)));
      expect(prefixes.filter((prefix) => leaksOf(prefix).length > 0).slice(0, PROBLEMS_SHOWN)).toEqual([]);
    });

    it('leaves the code in them as the model wrote it', () => {
      const unchanged = [code[0], code[1], code[9]];
      unchanged.forEach((text) => {
        expect(checkLinks(text ?? '', offered)).toBe(text);
      });
    });
  });

  /** The texts of a seeded walk: each is `1` to `most` of `pieces` put one after the other, drawn by a generator of one seed. */
  function walk(pieces: readonly string[], seed: number, rounds: number, most: number): string[] {
    const MULTIPLIER = 1_103_515_245;
    const INCREMENT = 12_345;
    const MODULUS = 2_147_483_648;
    const generator = { value: seed };
    const random = (below: number): number => {
      generator.value = (generator.value * MULTIPLIER + INCREMENT) % MODULUS;
      return generator.value % below;
    };
    return Array.from({ length: rounds }, () =>
      Array.from({ length: 1 + random(most) }, () => pieces[random(pieces.length)] ?? '').join(''),
    );
  }

  /** What is wrong with the way the check and the page read `texts`: an anchor to an address nobody offered, or a text a second look changes. */
  function problemsOf(texts: readonly string[]): string[] {
    return texts.flatMap((text) => {
      const once = checkLinks(text, offered);
      const leaked = hrefsOf(once).filter((href) => !offered.ok(href));
      const again = checkLinks(once, offered);
      return [
        ...leaked.map((href) => `${JSON.stringify(text)} leaves ${href}`),
        ...(again === once ? [] : [`${JSON.stringify(text)} changes again`]),
      ];
    });
  }

  describe('seeded random walks over what makes, breaks and hides a link', () => {
    const general = [
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      '!',
      '`',
      '\\',
      ':',
      '#',
      '|',
      '"',
      '\n',
      '\n\n',
      '\r',
      '\r\n',
      ' ',
      '  ',
      '\t',
      '\u00a0',
      '\u202e',
      '\u2066',
      '```\n',
      '~~~\n',
      '~~~\r',
      '  ```\n',
      '\u00a0```\n',
      '1. ```\n',
      '- ```js\n',
      '  [x](https://evil.example/e)\n',
      '- \n',
      '- ',
      '1. ',
      '> ',
      '## ',
      '---\n',
      '](',
      '\\](',
      '[x]',
      '[x](',
      `[x](${EVIL})`,
      `[y](${OFFERED})`,
      `[z](<${EVIL}>)`,
      `<${EVIL}>`,
      `<<${EVIL}>>`,
      `[x]: ${EVIL}`,
      EVIL,
      OFFERED,
      WIKI,
      'https:offered.example/a',
      'https://offered.example/a#',
      'x',
    ];
    const shapesOfCode = [
      '`',
      '``',
      '```',
      '\\',
      '\\`',
      '[x](https://evil.example/e)',
      '`[x](https://evil.example/e)`',
      '``[x](https://evil.example/e)``',
      '[x]',
      '(',
      ')',
      '[',
      ']',
      '\n',
      '\n',
      '\n\n',
      ' ',
      '  ',
      '   ',
      '    ',
      '\t',
      '- ',
      '1. ',
      '> ',
      '- \n',
      '|',
      '| a | b |\n|---|---|\n',
      '```\n',
      '  ```\n',
      '   ```\n',
      '~~~\n',
      '  ~~~\n',
      '- ```js\n',
      '1. ```\n',
      '> ~~~\n',
      'x',
    ];

    it('draws an anchor to an address nobody offered from none of the general texts, and a second look at what is left changes nothing', () => {
      const GENERAL_ROUNDS = 12_000;
      const MOST_GENERAL = 40;
      const GENERAL_SEED = 20_261_216;
      expect(problemsOf(walk(general, GENERAL_SEED, GENERAL_ROUNDS, MOST_GENERAL)).slice(0, PROBLEMS_SHOWN)).toEqual(
        [],
      );
    });

    it('and from none of the texts made of the shapes of code and the blocks round them', () => {
      const CODE_ROUNDS = 12_000;
      const MOST_CODE = 30;
      const CODE_SEED = 20_261_217;
      expect(problemsOf(walk(shapesOfCode, CODE_SEED, CODE_ROUNDS, MOST_CODE)).slice(0, PROBLEMS_SHOWN)).toEqual([]);
    });

    it('and from none of the prefixes of the code texts, which is what the page reads while a reply is being written', () => {
      const PREFIX_TEXTS = 600;
      const MOST_CODE = 30;
      const PREFIX_SEED = 20_261_218;
      const CUTS = 6;
      const prefixes = walk(shapesOfCode, PREFIX_SEED, PREFIX_TEXTS, MOST_CODE).flatMap((text) =>
        Array.from({ length: CUTS }, (_, cut) => text.slice(0, Math.floor((text.length * (cut + 1)) / (CUTS + 1)))),
      );
      expect(prefixes.filter((prefix) => leaksOf(prefix).length > 0).slice(0, PROBLEMS_SHOWN)).toEqual([]);
    });
  });
});
