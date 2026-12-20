// What `npm run test:affected` must know of an integration test before it starts it (select.mts): whether it drives a
// browser, which never runs on the owner's Mac outside asha's VM, headless included (5a821f7d9 started Firefox there for
// a changed test, 2026-12-11); whether it signs code, which only macOS can; and which of them alone use a changed
// helper. Read from the test files' own imports, so a new browser test is known for one with no list to keep. A way to a
// browser not read here (a child process, a module outside tests/) is stopped by run-steps.mts, which leaves none to start.

import { posix } from 'node:path';

import { byCodeUnit } from '../../src/shared/order.js';
import { runtimeImports } from '../../tests/helpers/import-graph.js';

export interface TestGraph {
  /** Whether the test, or a helper it loads, loads Playwright. */
  readonly drivesBrowser: (test: string) => boolean;
  /** Whether the test, or a helper it loads, makes a signed bundle. */
  readonly signsCode: (test: string) => boolean;
  /**
   * The integration tests that use a changed helper or fixture, sorted, when no unit test loads it; none for a test, for
   * a file a unit test loads, and for one outside tests/. A helper is used by being loaded, any other file under
   * tests/ by being named.
   */
  readonly onlyIntegration: (path: string) => readonly string[];
}

const TEST = /^tests\/(unit|integration)\/.+\.test\.ts$/;
/** Playwright loaded later than the module: `import('playwright-core')`; a type's `import('playwright-core').Page` too. */
const LATE_PLAYWRIGHT = /\bimport\(\s*['"]playwright(?:-core)?['"]/;
/** A file loaded later: `await import('../helpers/browser.js')`. */
const LATE_FILE = /\bimport\(\s*['"](\.[^'"]+)['"]/g;
const SIGNS = /\bwriteAndSignBundle\(/;

/** The graph of the TypeScript files under tests/ named by `files`, their text read by `read`, each at most once. */
export function testGraph(files: readonly string[], read: (path: string) => string): TestGraph {
  const known = new Set(files);
  const texts = new Map<string, string>();
  const text = (path: string): string => {
    const held = texts.get(path) ?? read(path);
    texts.set(path, held);
    return held;
  };
  const packages = (path: string): readonly string[] => [
    ...runtimeImports(text(path)).map(({ specifier }) => specifier),
    ...[...text(path).matchAll(LATE_FILE)].map((m) => m[1] ?? ''),
  ];
  const reached = new Map<string, ReadonlySet<string>>();
  /** The test and every file under tests/ it loads, at any depth. */
  const reach = (test: string): ReadonlySet<string> => {
    const held = reached.get(test);
    if (held !== undefined) return held;
    const seen = new Set([test]);
    // A set's walk takes in what is added to it on the way, so each file is visited once, a ring of imports too.
    for (const path of seen) {
      packages(path)
        .filter((specifier) => specifier.startsWith('.'))
        .map((specifier) => posix.join(posix.dirname(path), specifier.replace(/js$/, 'ts')))
        .filter((file) => known.has(file))
        .forEach((file) => seen.add(file));
    }
    reached.set(test, seen);
    return seen;
  };
  const some = (test: string, holds: (path: string) => boolean): boolean => [...reach(test)].some(holds);
  const tier = (name: string): readonly string[] => files.filter((path) => TEST.exec(path)?.[1] === name);
  return {
    drivesBrowser: (test) =>
      some(
        test,
        (path) => LATE_PLAYWRIGHT.test(text(path)) || packages(path).some((p) => /^playwright(?:-core)?$/.test(p)),
      ),
    signsCode: (test) => some(test, (path) => SIGNS.test(text(path))),
    onlyIntegration: (path) => {
      if (!path.startsWith('tests/') || TEST.test(path)) return [];
      const uses = (test: string): boolean =>
        known.has(path) ? reach(test).has(path) : some(test, (file) => text(file).includes(posix.basename(path)));
      if (tier('unit').some(uses)) return [];
      return tier('integration').filter(uses).toSorted(byCodeUnit);
    },
  };
}
