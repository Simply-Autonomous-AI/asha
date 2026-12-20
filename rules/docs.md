# Documentation — how PRINCIPLES §17 applies here

The detail behind [AGENTS.md](../AGENTS.md) §4.

- **Docs (§17).** [docs/index.html](../docs/index.html) is the table of
  contents. Sections: `project/`, `cli/` (the interface), `portal/`,
  `architecture/`, `patterns/` (the pattern demos), `quality/`, `testing/`,
  `deployments/`, `plans/` — one live plan per application and one for the
  server, each holding only open work, with every plan's record (done plans,
  and since 2026-12-11 the archived records of the rest) in `plans/archive/`,
  the one folder a level deeper, listed by the plans index (the owner,
  2026-11-27 and 2026-12-11). **The
  Markdown is the source** (`docs/**/*.md`, diagrams as `.svg` beside it);
  each `.html` beside it is a committed render — edit the `.md`, then run
  `npm run docs` (or `npm run docs -- cli/index.md` for one page); never edit
  a rendered `.html`. One stylesheet, `docs/assets/docs.css`. The Markdown
  contract and a page template:
  [docs/project/documentation.html](../docs/project/documentation.html).
  Gaps: `TODO: …` in the Markdown.
- **The docs guard** is `tests/unit/docs.test.ts` (renderer unit tests:
  `tests/unit/docs-render.test.ts`), in `npm test` and so in the gate: a stale
  render, an `.html` with no `.md` source, a render error, broken relative
  links and `#fragment`s (from the root Markdown too), a link to a `.md`
  source or to a file git ignores, pages not linked from `docs/index.html` or their
  section index, a page without the stylesheet or the required head, duplicate
  ids, unused diagrams, anything loaded from the network, an invisible or
  direction-changing character in a Markdown source, a task box a list item
  opens and does not close as `[ ]` or `[x]` (`- [x **…`), a `planned` badge outside
  `docs/plans/` that is not a span naming its plan (`planned: <slug>`), and a
  link from a page outside `docs/plans/`, the README or the guidance into a path
  the public export leaves out (`tools/oss/manifest.json`); the plans' own
  checks, such as a status that does not match its row in the plans index or a
  done plan or archived record outside `docs/plans/archive/`, are
  `tests/unit/docs-plans.test.ts`'s.
- **GitHub shows the Markdown too.** Front matter must be YAML (no second
  `: ` in a value), and each diagram carries the standalone `<style>` that
  `node --experimental-strip-types tools/docs/svg-standalone.mts` writes, run
  after adding a diagram or changing docs.css's `svg` rules;
  `tests/unit/docs-standalone.test.ts` checks both
  ([conventions](../docs/project/documentation.html#diagrams)).
- **Generated pages.** `docs/testing/agent-tests.html` is written by
  `npm run report` (`evals/report.ts`) from `tests/agents/results/*.json`, not
  by the renderer; never edit it by hand. Testing's unit table, between its
  `unit-table` markers in `docs/testing/index.md`, is written by `npm run docs`
  (`tools/docs/unit-table.mts`, before rendering) from each
  `tests/unit/**/*.test.ts` file's header comment: document a test file in its
  header, never in the row; the docs guard fails on a table that differs. In
  the public export's tree the internal test files are absent, and their rows
  are carried from the page as it stands. The debt register's counts and the
  plans index's counts and open-debt lists, between `generated:` markers, are
  written by `npm run docs` (`tools/docs/plans-counts.mts`) from the register's
  headings and each plan's **Retires:** line: add, pay or withdraw an entry, or
  change a plan's status, then run it; never edit them by hand, and keep no
  history beside them (git holds it). `tests/unit/docs-plans.test.ts` fails on
  a region that differs. A merge conflict in a generated line (two agents
  each adding debt) is resolved by taking either side, then running
  `npm run docs`, which rewrites the line from the merged register; a
  conflict left in the page fails the run, naming this rule.
- **Files under `docs/`** are Markdown, renders, `.svg` diagrams, the stylesheet
  and the demo videos with their sidecars only; anything else (an image for the README, say) lives
  outside `docs/`.
