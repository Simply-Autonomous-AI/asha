# Contributing to asha

Thank you for wanting to improve asha. This page says how to build and test it, what a change must carry, and on
what terms a contribution from outside SimplyAutonomous.AI, LLC can be merged.

## Build

On a Mac with Apple silicon, Homebrew and Node.js `^22.13.0 || ^24.0.0 || >=26.0.0`:

```sh
npm install && npm run build
```

`./asha` runs what was built and never runs npm itself; build again after changing the source.

## Test

- **What the tests need:** gitleaks 8.30.1 or later below 9 (`brew install gitleaks`), for the secret scan and its
  tests, Homebrew's Python 3.14 (`brew install python@3.14`), for the unit test that compiles the decider's
  launcher, with numpy and Pillow beside it (`brew install numpy pillow`), for the modeler_3d checker's and
  preparer's tests (`python3.14 -I` ignores the user site, so `pip install --user` does not count), and Playwright's pinned browsers (`npx playwright-core install --no-remove chromium-headless-shell firefox`),
  for the portal's tests.
- **What continuous integration runs** on every push to `main` and every pull request, on macOS, are the checks that do not depend on
  the machine: `npm run lint`, `npm run lint:unused`, `npm run format:check`, `npm run typecheck` and
  `npm run scan:secrets`. The unit tests (`npm test`) and the integration tests (`npm run test:integration`) are not
  among them: their timings, memory figures and installed tools are a Mac's, so they run on yours, and in the full
  gate before every release.
- **What only a Mac with its GPU runs:** the whole gate, `npm run check`, which also builds, runs the unit and
  integration tests, and runs the agent suite, the eval and the routing check — real agents in colima on the real
  models, about 45 minutes on an Apple M4 Pro, after their models are downloaded. A change is done only when it is
  green.
- **What an agent changing the code runs, and you may too:** `npm run test:affected`, the unit tests related to the
  changed files (and `tests/unit/model-ladder.test.ts`, which loads every committed ladder, when a path a ladder hashes
  changed: its file, its eval folder, its eval's recipes and inputs; and the relay's integration test,
  `tests/integration/cloud-relay-paths.test.ts`, on a real daemon and the wall clock, when a path under `src/daemon/cloud/`,
  `src/daemon/apps/`, `src/daemon/jobs/` or `src/shared/`, or `src/daemon/compose.ts`, changed, in the internal
  repository only: the public tree leaves it out, and `test:affected` says so and runs the rest (debt D355); and the daemon's,
  `tests/integration/daemon.test.ts`, when its routes, its wiring or its watched stream changed: `src/daemon/server.ts`,
  `src/daemon/compose.ts`, `src/daemon/repo/routes.ts`, `src/shared/protocol.ts`, `src/shared/sse.ts`,
  `src/shared/lines.ts`, or a path under `src/daemon/channel/`, `src/daemon/agents/`, `src/daemon/model-gateway/`,
  `src/daemon/run-models/` or `src/cli/`; and the guards: each unit test whose recorded reads of the tree hold a changed
  path, present or deleted, from `tests/unit/tree-reads.json`, since no import shows what a test reads from disk; their
  `git ls-files` and `git grep` in the checkout see your new files too, before you add them (`tools/affected/new-files.mts`). The
  unit config's setup file watches every file a test reads or lists and every child process it starts, through
  `util.promisify` too (git in the checkout, or a program given a path in it, counts as reading the whole tree; a
  program given only a working folder in the checkout is not seen, debt D353), and fails the test when it read a path
  its line does not hold, so the record cannot fall behind a test that ran: `npm run tree-reads -- <test files>`
  rewrites their lines, and the record goes in the same commit (a run narrowed by `-t` or a test's line that skips a
  case keeps that file's line and fails; a case the file skips itself, as off macOS, only adds to it; in the published
  tree the lines of the tests the export leaves out are kept); a test that reads the tree where the setup file cannot
  see, a worker thread or a native reader, carries the line `// whole-tree guard:` and runs for any change), then
  ESLint on
  them, knip (`npm run lint:unused`) when code, `package.json`, `knip.jsonc` or a tsconfig changed, Prettier on them,
  the whole-project typecheck (`npm run typecheck`) when a TypeScript file, a tsconfig, `package.json` or
  `package-lock.json` changed, and the secret scan on them (`npm run scan:secrets` given those files: gitleaks'
  default rules over a copy of exactly them, with no git, so a file not yet added is scanned too). A changed
  integration test runs too, whole; a changed test file of a suite it does not run — an agent, eval, studio, training or
  live test, a screenshot — is named in its last lines as not run, and so are an integration test that drives a browser
  (it never starts one), one that signs code where that cannot work, and a helper only integration tests use. It fails when any
  step fails, and when a changed file under `src/` has no unit test that imports it (the A2UI renderer kept as a byte copy in
  `src/app-shell/vendor/` apart: it defines custom elements when it runs, so `tests/unit/a2ui-vendor.test.ts` holds its bytes to its record
  instead). The typecheck and knip add about
  17 s to a small TypeScript change; the guards about 75 s to any change (326 tests read the tree, 95 of them all
  of it, among them `docs.test.ts`), against about 160 s for the whole unit suite (2026-12-06). In the coding team's container it reads the run's changed paths from the
  file `ASHA_CHANGED_PATHS` names; without that variable it takes the diff against `origin/main` and the untracked
  files, and says so.
- **The commands of a coding team's run on this repository** (its director runs them in a container of 4 GiB, where
  the whole unit suite does not pass and `npm run lint` does not fit, D277): test, `npm run test:affected`; lint, none
  of its own, since `npm run test:affected` lints and formats the changed files, runs knip and scans them for secrets; typecheck, `npm run typecheck`
  (which `npm run test:affected` also runs when a TypeScript file changed);
  coverage, none yet.

## What a change carries

- **Tests** that assert exact values, and fail without the change; see [Testing](./docs/testing/index.md).
- **Docs** made true in the same change. The docs are Markdown under `docs/`, rendered to the `.html` beside each by
  `npm run docs`; edit the `.md`, never the `.html`, and commit both.
- **A green gate** (`npm run check`), and the linter and the formatter clean (`npm run lint`, `npm run format`).
- **No key, credential or personal data, ever:** no API key, token or password, no path of your machine, no name or
  address of a person who has not agreed to it. The secret scan and the shipped-file guard fail on what they can see;
  you are the check on the rest.

The rules this repository is built by — for people and for the agents that help build it — are in
[AGENTS.md](./AGENTS.md) and [PRINCIPLES.md](./PRINCIPLES.md).

## The contributor licence agreement

Code, tests and documentation from outside SimplyAutonomous.AI, LLC are merged only after their author has signed the contributor licence agreement, which grants SimplyAutonomous.AI, LLC the right to license the contribution, commercially included.

The agreement is [CLA.md](./CLA.md).

How to sign: comment on your pull request, from the account that opened it, with the sentence in its section 9. To
sign for an organization, someone who may sign for it emails admin@simplyautonomous.ai as that section says.

Where signatures are kept: in SimplyAutonomous.AI, LLC's own records, never in this repository; what each record
holds, and why, is in the [Privacy Policy](./PRIVACY.md).

## Maintainers' tools

`npm run decisions` opens the maintainers' decision queue, which is internal and not part of this repository; in a
clone it fails, naming the missing file. The plans the docs cite as `docs/plans/<plan>.md` are internal too.
