// The code that docs/architecture/application-api.md quotes from Counter (docs/plans/chat.md, step 12c): a block of the
// page whose first line is a comment holding a path (`// images/suite-app-counter/src/api.ts`) is that file's own text, so
// that what the page shows cannot drift from what the application does. A line `// …` by itself stands for what the
// quote leaves out; each piece between two of them must be in the file as it stands, letter for letter, indentation
// and line breaks included.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..', '..');
const PAGE = join(ROOT, 'docs', 'architecture', 'application-api.md');
const ELISION = '// …';

/** A fenced block of the page that quotes a file: the file's path, and the pieces of it that the block holds. */
interface Quote {
  readonly path: string;
  readonly pieces: readonly string[];
}

/** `lines` less the blank ones at either end. */
function withoutBlankEnds(lines: readonly string[]): string[] {
  let first = 0;
  let last = lines.length;
  while (first < last && lines[first]?.trim() === '') first += 1;
  while (last > first && lines[last - 1]?.trim() === '') last -= 1;
  return lines.slice(first, last);
}

/** The pieces of `lines`, split at each elision, each with its blank lines at either end cut off; the empty ones left out. */
function piecesOf(lines: readonly string[]): string[] {
  const pieces: string[][] = [[]];
  for (const line of lines) {
    if (line.trim() === ELISION) pieces.push([]);
    else pieces[pieces.length - 1]?.push(line);
  }
  return pieces
    .map(withoutBlankEnds)
    .filter((piece) => piece.length > 0)
    .map((piece) => piece.join('\n'));
}

/** Every block of `markdown` that begins with a comment naming a path. */
function quotesOf(markdown: string): Quote[] {
  const quotes: Quote[] = [];
  // A fence with a language, its first line `// <path>`, and the lines to the closing fence.
  const fence = /^```[a-z]+\n\/\/ ([A-Za-z0-9_./-]+)\n([\s\S]*?)^```$/gmu;
  for (const match of markdown.matchAll(fence)) {
    const [, path, body] = match;
    if (path === undefined || body === undefined) throw new Error('a fence the pattern matched has no parts');
    quotes.push({ path, pieces: piecesOf(body.split('\n')) });
  }
  return quotes;
}

describe('the code the application API page quotes', () => {
  const quotes = quotesOf(readFileSync(PAGE, 'utf8'));

  it('quotes the two files of Counter that the page names, and no other', () => {
    expect(quotes.map((quote) => quote.path)).toEqual([
      'images/suite-app-counter/src/api.ts',
      'tests/fixtures/apps/counter/src/app.ts',
    ]);
  });

  it.each(quotes.map((quote) => [quote.path, quote] as const))(
    '%s: every piece of the quote is in the file',
    (path, quote) => {
      expect(existsSync(join(ROOT, path))).toBe(true);
      const file = readFileSync(join(ROOT, path), 'utf8');
      expect(quote.pieces.length).toBeGreaterThan(0);
      for (const piece of quote.pieces) expect(file.includes(piece), `not in ${path}:\n${piece}`).toBe(true);
    },
  );
});

describe('what counts as a quote', () => {
  it('splits a block at each line that is only an elision, and cuts the blank lines off a piece', () => {
    const markdown = ['```ts', '// a/b.ts', 'one', '', '// …', '  two', '  // …', '', 'three', '```'].join('\n');
    expect(quotesOf(markdown)).toEqual([{ path: 'a/b.ts', pieces: ['one', '  two', 'three'] }]);
  });

  it('leaves a block whose first line is no path alone', () => {
    const markdown = ['```sh', 'npm test', '```', '```ts', '// a note, not a path', 'x', '```'].join('\n');
    expect(quotesOf(markdown)).toEqual([]);
  });
});
