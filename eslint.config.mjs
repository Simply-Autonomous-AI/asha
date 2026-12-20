// The linter: ESLint with typescript-eslint's type-checked strict rules, ESLint's recommended rules and SonarJS's
// recommended rules (docs/quality/index.md#lint). `npm run lint` runs it with `--max-warnings 0`, so every finding fails.
//
// Every rule of those three presets is on, at error, with its default options, but for the exemptions below, each
// with its reason; tests/unit/lint.test.ts fails on any other rule switched off, loosened or set to warn. An exemption
// lives in this file, never in the code: `noInlineConfig` makes an `eslint-disable` comment inert and reports it,
// and `reportUnusedDisableDirectives` and `reportUnusedInlineConfigs` make a stale one an error too.
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    // Not linted: what .gitignore keeps out of git (dependencies, build output, scratch); .claude/, where agents keep
    // their own whole checkouts, and .qa/, the sdlc reviews' runs, both kept out by .git/info/exclude; and
    // evals/probes/, the dated probes kept byte for byte as they ran, the record their plans cite, with the copies of
    // them that shipped tests read (tests/fixtures/probes/, tests/fixtures/README.md); and src/app-shell/vendor/, the
    // A2UI renderer the website built, a minified bundle kept byte for byte with its licences, record and hand-written
    // declarations (the widget design's section 8, R154), which tests/unit/a2ui-vendor.test.ts holds to its record and
    // to the compiler, and beside which every file is linted.
    ignores: [
      'node_modules/**',
      'dist/**',
      'dist-fixtures/**',
      'build/**',
      'coverage/**',
      '.tmp/**',
      '.vitest/**',
      '.playwright-mcp/**',
      '.claude/**',
      '.qa/**',
      'evals/probes/**',
      'tests/fixtures/probes/**',
      'src/app-shell/vendor/**',
    ],
  },

  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  sonarjs.configs.recommended,

  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: 'error',
      reportUnusedInlineConfigs: 'error',
    },
    languageOptions: {
      parserOptions: {
        // The four programs `npm run typecheck` checks: the Node one, the portal's page, the applications' pages
        // (docs/plans/archive/applications.md, Version 1) and the pages' DOM tests.
        project: ['./tsconfig.json', './tsconfig.portal.json', './tsconfig.apps.json', './tsconfig.dom-tests.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // asha and its tools run the owner's own git, npm, brew, ps and open from PATH, on the owner's machine, as a
      // shell would; an absolute path would differ between Homebrew prefixes and machines.
      'sonarjs/no-os-command-from-path': 'off',
      // The addresses are the design: the egress proxy's private-range blocklist, colima's fixed host gateway
      // (HOST_GATEWAY, docs/architecture/index.md) and the TEST-NET resolver agents are given.
      'sonarjs/no-hardcoded-ip': 'off',
      // A duplicate: SonarJS's S1874, "deprecated APIs should not be used", is enforced by strictTypeChecked's
      // @typescript-eslint/no-deprecated, which stays on and reports every use this rule does. The owner's answer to
      // record `lint-slow-rules`, (a), 2026-11-27 1:28 PM Central; the rule took about 10% of the lint's time (21 s of
      // 209 s, ESLint's TIMING=12).
      'sonarjs/deprecation': 'off',
      // An AWS CDK and CloudFormation rule, and this repository has no CDK (AGENTS.md §2, §22). The owner's answer to
      // record `lint-slow-rules`, (a), 2026-11-27 1:28 PM Central; the rule took about 7% of the lint's time (15 s of
      // 209 s, TIMING=12). The other seventeen sonarjs/aws-* rules stay on, and a future CDK stack turns this one back
      // on.
      'sonarjs/aws-restricted-ip-admin-access': 'off',
    },
  },

  {
    // Plain JavaScript is in neither TypeScript program, so it gets the rules that need no types.
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: { ...globals.node } },
  },

  {
    // In the tests a /tmp path is a path inside an agent's container, or the suites' shared lock files, which live in
    // /tmp by design (rules/gate-and-tests.md).
    files: ['tests/**'],
    rules: { 'sonarjs/publicly-writable-directories': 'off' },
  },
  {
    // Code that runs only inside an agent's container, where its /tmp is the container's own: the owner's answer to
    // record `coding-agent-task-folder`, 2026-11-26, "Linter rules should not apply to paths inside the agent
    // container at all. Inside an agent's container it can read/write any files." Exactly the files that run only
    // there: the coding image's task loop and the two coding images' own sources. The rest of the agent SDK and the
    // other images' sources also run on the host (evals/, tools/film-crew/), so they keep the rule (the review of
    // 33b2187c, R1-SECURITY-001); tests/unit/lint-format.test.ts proves no host code imports these.
    files: ['src/agent-sdk/folder-task.ts', 'images/coding/src/**', 'images/suite-coding/src/**'],
    rules: { 'sonarjs/publicly-writable-directories': 'off' },
  },
  {
    // Host code that only writes a container's own paths into docker's argument list: the coding team's install
    // stages give HOME=/tmp/home and npm's --logs-dir /tmp/npm-logs inside the stage's own 64 MiB /tmp, and never open
    // either path itself. The owner's answer to record `coding-team-install-tmp-lint`, (a), 2026-11-27: "Exempt
    // install.ts from the rule". Exactly this one file; a host /tmp path written in it is no longer caught.
    files: ['src/daemon/workspace/install.ts'],
    rules: { 'sonarjs/publicly-writable-directories': 'off' },
  },
  {
    // A project rule, beyond the presets: AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fractional delay, and a
    // bound computed from a high-resolution clock is fractional, so the website's open of an application failed on Prod
    // on 2026-12-04 (docs/plans/archive/applications.md, Version 1). boundedSignal (src/shared/abort.ts) rounds a bound up and
    // refuses a bad one; it is the one caller. Not the tests, which spy on and bound by it directly, nor modules/, whose
    // drop-in modules import nothing of the harness and bound by an integer constant.
    files: ['**/*.{ts,mts,cts,js,mjs,cjs}'],
    ignores: ['src/shared/abort.ts', 'tests/**', 'modules/**'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'AbortSignal',
          property: 'timeout',
          message: 'Use boundedSignal (src/shared/abort.ts): AbortSignal.timeout throws on a fractional delay.',
        },
      ],
    },
  },
  {
    // These two implement and test the docs' gap marker, so they name it (its test moved with the plans' checks into
    // docs-plans.test.ts, docs/plans/archive/oss-release.md R2).
    files: ['tools/docs/render.mts', 'tests/unit/docs-plans.test.ts'],
    rules: { 'sonarjs/todo-tag': 'off' },
  },
);
