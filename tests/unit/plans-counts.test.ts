// The plans' counts and debt lists generator (tools/docs/plans-counts.mts; priorities "Less bookkeeping, fewer
// tokens" (1)): the debt register's headings read to statuses, a malformed one refused; the ids each plan's Retires
// line names; every region's value over a fixture docs/ tree, exact; the splice between `generated:` markers, refused
// on a missing, doubled or unknown marker; and main writing only what differs, saying so through its injected writer,
// and doing nothing in a tree with no docs/plans/ folder (the public export's); and the short review's lows (L1, L3–L6,
// L8): a mismatched badge, a heading at the wrong level or case, a stray marker or a merge conflict refused, neither
// page written when one refuses, and a plans folder missing one page refused.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  PlansCountsError,
  debtStatuses,
  main,
  regionValues,
  retiredIds,
  splice,
} from '../../tools/docs/plans-counts.mjs';

const roots: string[] = [];

afterEach(() => {
  roots.splice(0).forEach((r) => {
    rmSync(r, { recursive: true, force: true });
  });
});

/** A repository with `files` (path → content). */
function repo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'plans-counts-'));
  roots.push(root);
  Object.entries(files).forEach(([path, content]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  });
  return root;
}

const front = (status?: string): string => {
  const line = status === undefined ? '' : `status: ${status}\n`;
  return `---\ntitle: A plan\ndescription: One.\n${line}---\n\n# A plan\n\n`;
};

const REGISTER =
  '### D1 <span class="badge open">open</span> 2026-01-01 {#d1}\n\nOne.\n\n' +
  '### D2 <span class="badge paid">paid</span> 2026-01-01 {#d2}\n\nTwo.\n\n' +
  '### D3 withdrawn {#d3}\n\nThree.\n\n' +
  '### D10 <span class="badge open">open</span> 2026-01-02 {#d10}\n\nTen.\n\n' +
  '### D4 <span class="badge open">open</span> 2026-01-02 {#d4}\n\nFour.\n';

const DEBT_PAGE = (counts: string): string =>
  `${front()}<div class="facts"><span><!-- generated:debt-counts -->${counts}<!-- /generated:debt-counts --></span></div>\n\n${REGISTER}`;

const INDEX_PAGE = (values: Readonly<Record<string, string>>): string =>
  `${front()}<div class="facts"><span><!-- generated:plan-counts -->${String(values['plan-counts'])}<!-- /generated:plan-counts --></span>` +
  `<span><!-- generated:open-debt-count -->${String(values['open-debt-count'])}<!-- /generated:open-debt-count --></span></div>\n\n` +
  `Named: <!-- generated:debt-planned -->${String(values['debt-planned'])}<!-- /generated:debt-planned -->.\n\n` +
  `None: <!-- generated:debt-unplanned -->${String(values['debt-unplanned'])}<!-- /generated:debt-unplanned -->.\n`;

/** The fixture's plans folder, joined at run time so its made-up plans read as no plan citation (plan-citations.test.ts). */
const PLANS = ['docs', 'plans'].join('/');

const FIXTURE: Readonly<Record<string, string>> = {
  [`${PLANS}/template.md`]: `${front()}**Retires:** [D1](debt.md#d1).\n`,
  [`${PLANS}/a.md`]: `${front('ready')}**Retires:** [D10](debt.md#d10) and [D2](debt.md#d2).\n`,
  [`${PLANS}/b.md`]: `${front('draft')}**Retires:** none.\n`,
  [`${PLANS}/archive/c.md`]: `${front('done')}**Retires:** [D2](../debt.md#d2).\n`,
  // An archived record's Retires line is history: D4, open, is not counted as named by a plan.
  [`${PLANS}/archive/e.md`]: `${front('archived')}**Retires:** [D4](../debt.md#d4).\n`,
  'docs/other/x.md': `${front()}**Retires:** [D4](../plans/debt.md#d4).\n`,
};

const VALUES = {
  'debt-counts': '3 open · 1 paid · 1 withdrawn (5 ids)',
  'plan-counts': '4 plans · 1 done, 1 archived, 2 open',
  'open-debt-count': '3 open debt entries',
  'debt-planned': '[D10](debt.md#d10)',
  'debt-unplanned': '[D1](debt.md#d1), [D4](debt.md#d4)',
};

describe('debtStatuses', () => {
  it("reads each heading's id to open, paid or withdrawn, in the register's order", () => {
    expect([...debtStatuses(REGISTER)]).toEqual([
      ['D1', 'open'],
      ['D2', 'paid'],
      ['D3', 'withdrawn'],
      ['D10', 'open'],
      ['D4', 'open'],
    ]);
  });

  it('refuses a heading that is neither a badge nor withdrawn, naming it', () => {
    expect(() => debtStatuses('### D7 open\n')).toThrow(
      new PlansCountsError(
        'debt.md: the heading "### D7 open" is not "### D<n> <span class="badge open|paid">" or "### D<n> withdrawn"',
      ),
    );
  });

  it('refuses an id used twice', () => {
    expect(() => debtStatuses('### D7 withdrawn\n### D7 withdrawn\n')).toThrow(
      new PlansCountsError('debt.md: D7 has 2 headings'),
    );
  });

  it("refuses a badge whose class and text differ (the short review's L3)", () => {
    expect(() => debtStatuses('### D7 <span class="badge open">paid</span> 2026-01-01 {#d7}\n')).toThrow(
      new PlansCountsError(
        'debt.md: the heading "### D7 <span class="badge open">paid</span> 2026-01-01 {#d7}" has a badge of class open reading paid',
      ),
    );
  });

  it("refuses a debt heading at another level or case, which it would not count (the short review's L4)", () => {
    for (const heading of [
      '#### D3 <span class="badge open">open</span>',
      '### d4 <span class="badge open">open</span>',
      '## D5 withdrawn',
    ])
      expect(() => debtStatuses(`${heading}\n`)).toThrow(
        new PlansCountsError(`debt.md: the heading "${heading}" names an entry but is not "### D<n> …"`),
      );
  });
});

describe('retiredIds', () => {
  it('reads the ids linked on the Retires line alone, from a plan or an archived one', () => {
    expect([...retiredIds('[D9](debt.md#d9)\n**Retires:** [D10](debt.md#d10), [D2](../debt.md#d2).\n')]).toEqual([
      'D10',
      'D2',
    ]);
  });

  it('reads none from "**Retires:** none." or a page with no Retires line', () => {
    expect([...retiredIds('**Retires:** none.\n')]).toEqual([]);
    expect([...retiredIds('No line.\n')]).toEqual([]);
  });
});

describe('regionValues', () => {
  it("counts the register's entries and the plans by status, and lists the open debt a plan names and the rest, by number", () => {
    const root = repo({ ...FIXTURE, 'docs/plans/debt.md': DEBT_PAGE(''), 'docs/plans/index.md': INDEX_PAGE({}) });
    expect(regionValues(join(root, 'docs'))).toEqual(VALUES);
  });

  it('says none for an empty list', () => {
    const root = repo({
      'docs/plans/debt.md': `${front()}### D1 <span class="badge paid">paid</span> {#d1}\n`,
      'docs/plans/index.md': INDEX_PAGE({}),
    });
    expect(regionValues(join(root, 'docs'))).toEqual({
      'debt-counts': '0 open · 1 paid · 0 withdrawn (1 ids)',
      'plan-counts': '0 plans · 0 done, 0 archived, 0 open',
      'open-debt-count': '0 open debt entries',
      'debt-planned': 'none',
      'debt-unplanned': 'none',
    });
  });
});

describe('splice', () => {
  it("replaces each region's text and leaves the rest", () => {
    expect(
      splice('a <!-- generated:x -->old<!-- /generated:x --> b <!-- generated:y --><!-- /generated:y -->', {
        x: '1',
        y: '2',
      }),
    ).toBe('a <!-- generated:x -->1<!-- /generated:x --> b <!-- generated:y -->2<!-- /generated:y -->');
  });

  it('refuses a missing, doubled or unclosed region, and a marker it has no value for', () => {
    expect(() => splice('nothing', { x: '1' })).toThrow(
      new PlansCountsError(
        'the page must hold <!-- generated:x -->…<!-- /generated:x --> once, on one line; it holds it 0 times',
      ),
    );
    expect(() =>
      splice('<!-- generated:x --><!-- /generated:x --> <!-- generated:x --><!-- /generated:x -->', { x: '1' }),
    ).toThrow(
      new PlansCountsError(
        'the page must hold <!-- generated:x -->…<!-- /generated:x --> once, on one line; it holds it 2 times',
      ),
    );
    expect(() => splice('<!-- generated:x -->\n<!-- /generated:x -->', { x: '1' })).toThrow(
      new PlansCountsError(
        'the page must hold <!-- generated:x -->…<!-- /generated:x --> once, on one line; it holds it 0 times',
      ),
    );
    expect(() => splice('<!-- generated:x --><!-- /generated:x --><!-- generated:z -->', { x: '1' })).toThrow(
      new PlansCountsError('the page holds <!-- generated:z -->, which nothing generates'),
    );
  });

  it("refuses a stray closing marker, or a lone opening one beside a region (the short review's L5)", () => {
    expect(() => splice('<!-- generated:x --><!-- /generated:x --> <!-- /generated:z -->', { x: '1' })).toThrow(
      new PlansCountsError('the page holds <!-- /generated:z -->, which nothing generates'),
    );
    expect(() => splice('<!-- generated:x --><!-- /generated:x --> <!-- /generated:x -->', { x: '1' })).toThrow(
      new PlansCountsError(
        'the page must hold <!-- generated:x --> and <!-- /generated:x --> once each; it holds them 1 and 2 times',
      ),
    );
    expect(() => splice('<!-- generated:x -->\n<!-- generated:x --><!-- /generated:x -->', { x: '1' })).toThrow(
      new PlansCountsError(
        'the page must hold <!-- generated:x --> and <!-- /generated:x --> once each; it holds them 2 and 1 times',
      ),
    );
  });

  it("names a merge conflict left in the page, and how to resolve it (the short review's L1)", () => {
    expect(() =>
      splice(
        '<<<<<<< HEAD\n<!-- generated:x -->1<!-- /generated:x -->\n=======\n<!-- generated:x -->2<!-- /generated:x -->\n>>>>>>> b\n',
        { x: '1' },
      ),
    ).toThrow(
      new PlansCountsError(
        'the page holds a merge conflict: take either side of each generated line, then run npm run docs (rules/docs.md)',
      ),
    );
  });
});

describe('main', () => {
  it('rewrites the stale regions of both pages, saying so, and then finds nothing to do', () => {
    const root = repo({ ...FIXTURE, 'docs/plans/debt.md': DEBT_PAGE('9 open'), 'docs/plans/index.md': INDEX_PAGE({}) });
    const said: string[] = [];
    expect(main(root, (line) => said.push(line))).toBe(true);
    expect(said).toEqual(['wrote the counts of docs/plans/debt.md\n', 'wrote the counts of docs/plans/index.md\n']);
    expect(readFileSync(join(root, 'docs/plans/debt.md'), 'utf8')).toBe(DEBT_PAGE(VALUES['debt-counts']));
    expect(readFileSync(join(root, 'docs/plans/index.md'), 'utf8')).toBe(INDEX_PAGE(VALUES));
    expect(main(root, (line) => said.push(line))).toBe(false);
    expect(said).toEqual(['wrote the counts of docs/plans/debt.md\n', 'wrote the counts of docs/plans/index.md\n']);
  });

  it("writes neither page when the second refuses (the short review's L6)", () => {
    const stale = DEBT_PAGE('9 open');
    const root = repo({ ...FIXTURE, 'docs/plans/debt.md': stale, 'docs/plans/index.md': `${front()}no markers\n` });
    const said: string[] = [];
    expect(() => main(root, (line) => said.push(line))).toThrow(PlansCountsError);
    expect(readFileSync(join(root, 'docs/plans/debt.md'), 'utf8')).toBe(stale);
    expect(said).toEqual([]);
  });

  it("refuses a plans folder that lost the register or the index, naming it (the short review's L8)", () => {
    const root = repo({ ...FIXTURE, 'docs/plans/index.md': INDEX_PAGE({}) });
    expect(() => main(root, () => undefined)).toThrow(
      new PlansCountsError('docs/plans/ holds no debt.md: the register and the index are written together'),
    );
    const other = repo({ ...FIXTURE, 'docs/plans/debt.md': DEBT_PAGE('') });
    expect(() => main(other, () => undefined)).toThrow(
      new PlansCountsError('docs/plans/ holds no index.md: the register and the index are written together'),
    );
  });

  it('does nothing in a tree with no docs/plans/, the public export', () => {
    const root = repo({ 'docs/index.md': front() });
    const said: string[] = [];
    expect(main(root, (line) => said.push(line))).toBe(false);
    expect(said).toEqual([]);
  });
});
