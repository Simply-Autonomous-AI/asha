// The counts and debt lists of the debt register and the plans index, written from what they count (priorities "Less
// bookkeeping, fewer tokens" (1)): the register's open, paid and withdrawn entries; the index's plans by status, its
// open-debt count, and its two lists of open debt — the entries some plan's **Retires:** line names, and the rest. Each
// is written between a `<!-- generated:<name> -->` marker and its `<!-- /generated:<name> -->` on one line, so a new
// entry or plan changes no hand-kept number and two agents adding debt collide on nothing but their own rows.
// `npm run docs` runs this before the renderer; tests/unit/docs-plans.test.ts fails when the committed text differs
// from what this writes. The public export leaves the docs/plans/ folder out, and there this does nothing; a plans
// folder missing either page is refused. Each page is validated before either is written. A merge conflict in a
// generated line is resolved by taking either side, then running npm run docs (rules/docs.md).
//
// Run: npm run docs (or node --experimental-strip-types tools/docs/plans-counts.mts) — rewrites what differs.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { present } from '../../src/shared/assert-present.js';

import { listSources, parseFrontMatter } from './render.mjs';

/** The two pages, from docs/. */
const DEBT = join('plans', 'debt.md');
const INDEX = join('plans', 'index.md');

/** A malformed register heading, an id used twice, or a page whose markers are missing, doubled or unknown. */
export class PlansCountsError extends Error {
  override readonly name = 'PlansCountsError';
}

type DebtStatus = 'open' | 'paid' | 'withdrawn';

/** Each register entry's id and status, in the register's order. */
export function debtStatuses(register: string): Map<string, DebtStatus> {
  const out = new Map<string, DebtStatus>();
  for (const [heading] of register.matchAll(/^#+ *[Dd]\d[^\n]*/gm)) {
    if (!heading.startsWith('### D'))
      throw new PlansCountsError(`debt.md: the heading "${heading}" names an entry but is not "### D<n> …"`);
    const m = /^### (D\d+) (?:<span class="badge (open|paid)">(\w*)<\/span>|(withdrawn)\b)/.exec(heading);
    const id = m?.[1];
    const status = (m?.[2] ?? m?.[4]) as DebtStatus | undefined;
    if (id === undefined || status === undefined)
      throw new PlansCountsError(
        `debt.md: the heading "${heading}" is not "### D<n> <span class="badge open|paid">" or "### D<n> withdrawn"`,
      );
    if (m?.[2] !== undefined && m[3] !== m[2])
      throw new PlansCountsError(
        `debt.md: the heading "${heading}" has a badge of class ${m[2]} reading ${String(m[3])}`,
      );
    if (out.has(id)) {
      const n = [...register.matchAll(new RegExp(`^### ${id}\\b`, 'gm'))].length;
      throw new PlansCountsError(`debt.md: ${id} has ${String(n)} headings`);
    }
    out.set(id, status);
  }
  return out;
}

/** The debt ids a plan's `**Retires:** ` line links, in its order. */
export function retiredIds(plan: string): string[] {
  const line = plan.split('\n').find((l) => l.startsWith('**Retires:** ')) ?? '';
  return [...line.matchAll(/\[(D\d+)\]\((?:\.\.\/)?debt\.md#d\d+\)/g)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
}

/** The ids as links from the index, by number, or `none`. */
function links(ids: readonly string[]): string {
  const sorted = [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  return sorted.length === 0 ? 'none' : sorted.map((id) => `[${id}](debt.md#${id.toLowerCase()})`).join(', ');
}

/** Every region's text, from the register and the plans under `docs`. */
export function regionValues(docs: string): Record<string, string> {
  const statuses = debtStatuses(readFileSync(join(docs, DEBT), 'utf8'));
  const count = (s: DebtStatus): number => [...statuses.values()].filter((x) => x === s).length;
  const plans = listSources(docs)
    .filter((f) => f.startsWith('plans/'))
    .map((f) => {
      const text = readFileSync(join(docs, f), 'utf8');
      return { status: parseFrontMatter(f, text).meta.status, text };
    })
    .filter((p) => p.status !== undefined);
  const done = plans.filter((p) => p.status === 'done').length;
  const archived = plans.filter((p) => p.status === 'archived').length;
  // An archived record's Retires line is history: its open work, and the debt that work retires, moved to a live plan.
  const retired = new Set(plans.filter((p) => p.status !== 'archived').flatMap((p) => retiredIds(p.text)));
  const open = [...statuses].filter(([, s]) => s === 'open').map(([id]) => id);
  return {
    'debt-counts': `${String(count('open'))} open · ${String(count('paid'))} paid · ${String(count('withdrawn'))} withdrawn (${String(statuses.size)} ids)`,
    'plan-counts': `${String(plans.length)} plans · ${String(done)} done, ${String(archived)} archived, ${String(plans.length - done - archived)} open`,
    'open-debt-count': `${String(count('open'))} open debt entries`,
    'debt-planned': links(open.filter((id) => retired.has(id))),
    'debt-unplanned': links(open.filter((id) => !retired.has(id))),
  };
}

/**
 * The page with each region it holds — `<!-- generated:<name> -->…<!-- /generated:<name> -->` on one line — given
 * its value. Every name in `values` must be on the page once, and every marker on the page must have a value.
 */
export function splice(page: string, values: Readonly<Record<string, string>>): string {
  if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(page))
    throw new PlansCountsError(
      'the page holds a merge conflict: take either side of each generated line, then run npm run docs (rules/docs.md)',
    );
  for (const [marker, slash, name] of page.matchAll(/<!-- (\/?)generated:([\w-]+) -->/g))
    if (slash !== undefined && name !== undefined && !Object.hasOwn(values, name))
      throw new PlansCountsError(`the page holds ${marker}, which nothing generates`);
  const times = (text: string): number => page.split(text).length - 1;
  let out = page;
  for (const [name, value] of Object.entries(values)) {
    const open = `<!-- generated:${name} -->`;
    const close = `<!-- /generated:${name} -->`;
    const region = new RegExp(`${open}[^\\n]*?${close}`, 'g');
    const n = [...out.matchAll(region)].length;
    if (n !== 1)
      throw new PlansCountsError(
        `the page must hold ${open}…${close} once, on one line; it holds it ${String(n)} times`,
      );
    if (times(open) !== 1 || times(close) !== 1)
      throw new PlansCountsError(
        `the page must hold ${open} and ${close} once each; it holds them ${String(times(open))} and ${String(times(close))} times`,
      );
    out = out.replace(region, () => `${open}${value}${close}`);
  }
  return out;
}

/** The region names on each page, from docs/. */
export const PAGES: Readonly<Record<string, readonly string[]>> = {
  [DEBT]: ['debt-counts'],
  [INDEX]: ['plan-counts', 'open-debt-count', 'debt-planned', 'debt-unplanned'],
};

/** Rewrites each page whose regions differ, saying so through `say`; returns whether it wrote any. */
export function main(
  root: string,
  say: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
): boolean {
  const docs = join(root, 'docs');
  if (!existsSync(join(docs, 'plans'))) return false;
  for (const page of Object.keys(PAGES))
    if (!existsSync(join(docs, page)))
      throw new PlansCountsError(
        `docs/plans/ holds no ${basename(page)}: the register and the index are written together`,
      );
  const values = regionValues(docs);
  // Every page spliced, and so validated, before any is written: a refusal leaves both as they were.
  const changed = Object.entries(PAGES).flatMap(([page, names]) => {
    const path = join(docs, page);
    const text = readFileSync(path, 'utf8');
    const next = splice(text, Object.fromEntries(names.map((n) => [n, present(values[n], `the value of ${n}`)])));
    return next === text ? [] : [{ page, path, next }];
  });
  for (const { page, path, next } of changed) {
    writeFileSync(path, next);
    say(`wrote the counts of docs/${page}\n`);
  }
  return changed.length > 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
}
