// The linter and the formatter are guards too (PRINCIPLES §3), so their configuration is pinned here
// (docs/plans/archive/lint-format.md R1–R5, A6). The real eslint.config.mjs is compared rule by rule with the bare presets it
// declares: any rule switched off, set to warn or given looser options fails, naming the rule, unless it is one of the
// exemptions listed below, each of which the config states a reason for. Canaries prove the type-aware, SonarJS and
// inline-comment checks fire through the real config, and that Prettier reads the repo's settings.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import js from '@eslint/js';
import { ESLint, type Linter } from 'eslint';
import sonarjs from 'eslint-plugin-sonarjs';
import prettier from 'prettier';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** What `calculateConfigForFile` returns, as far as these tests read it. */
interface ResolvedConfig {
  rules: Record<string, Linter.RuleEntry>;
  linterOptions: {
    noInlineConfig?: boolean;
    reportUnusedDisableDirectives?: number;
    reportUnusedInlineConfigs?: number;
  };
}

const PARSER_OPTIONS = { project: ['./tsconfig.json', './tsconfig.portal.json'], tsconfigRootDir: ROOT };

/** The presets eslint.config.mjs declares, alone: what every file must match but for its exemptions. */
const PRESETS: Linter.Config[] = [
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  sonarjs.configs.recommended,
  { languageOptions: { parserOptions: PARSER_OPTIONS } },
  { files: ['**/*.{js,mjs,cjs}'], ...tseslint.configs.disableTypeChecked },
];

/**
 * Off in every file. The first two are the owner's answer to `lint-slow-rules`, (a), 2026-11-27: sonarjs/deprecation
 * duplicates @typescript-eslint/no-deprecated (proved below to report the same use, with this one off), and
 * sonarjs/aws-restricted-ip-admin-access is a CDK rule in a repository with no CDK.
 */
const EVERYWHERE = [
  'sonarjs/aws-restricted-ip-admin-access', // a CDK rule (no CDK here); the comment also keeps gitleaks' generic-api-key from reading the next name as a value
  'sonarjs/deprecation',
  'sonarjs/no-hardcoded-ip',
  'sonarjs/no-os-command-from-path',
];
const TODO_MARKER_FILES = ['tools/docs/render.mts', 'tests/unit/docs-plans.test.ts'];

/**
 * Code that runs only inside an agent's container (the owner's answer to `coding-agent-task-folder`, 2026-11-26),
 * exactly: the coding image's task loop and the two coding images' own sources. The rest of the agent SDK and the other
 * images' sources also run on the host (evals/, tools/film-crew/), so they are not exempt (the review of 33b2187c,
 * R1-SECURITY-001).
 */
const AGENT_CONTAINER_ONLY = ['src/agent-sdk/folder-task.ts', 'images/coding/src/', 'images/suite-coding/src/'];

/**
 * Host code exempt because it writes only a container's own /tmp paths into docker's argument list: the owner's answer
 * to `coding-team-install-tmp-lint`, (a), 2026-11-27.
 */
const CONTAINER_ARGUMENTS_ONLY = ['src/daemon/workspace/install.ts'];

function inAgentContainer(file: string): boolean {
  return AGENT_CONTAINER_ONLY.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}

/** The rules eslint.config.mjs switches off for a file beyond the presets, sorted. */
function exemptions(file: string): string[] {
  return [
    ...EVERYWHERE,
    ...(file.startsWith('tests/') || inAgentContainer(file) || CONTAINER_ARGUMENTS_ONLY.includes(file)
      ? ['sonarjs/publicly-writable-directories']
      : []),
    ...(TODO_MARKER_FILES.includes(file) ? ['sonarjs/todo-tag'] : []),
  ].sort(byCodeUnit);
}

/**
 * The project's own rules, beyond the presets, and the files each binds: no-restricted-properties bans
 * AbortSignal.timeout outside boundedSignal (src/shared/abort.ts), since Node throws on a fractional delay (the
 * website's open of an application failed on Prod, 2026-12-04). Not the tests, nor modules/'s drop-in modules.
 */
const ABORT_BAN: unknown[] = [
  2,
  {
    object: 'AbortSignal',
    property: 'timeout',
    message: 'Use boundedSignal (src/shared/abort.ts): AbortSignal.timeout throws on a fractional delay.',
  },
];
function added(file: string): Record<string, unknown[]> {
  return file === 'src/shared/abort.ts' || file.startsWith('tests/') || file.startsWith('modules/')
    ? {}
    : { 'no-restricted-properties': ABORT_BAN };
}

function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** A code file in each folder neither tool may read, whether or not one exists there now (the last, the vendored renderer). */
const UNTRACKED = [
  'node_modules/x/index.js',
  'dist/src/x.js',
  'build/release/x.mjs',
  'coverage/x.js',
  '.tmp/x.ts',
  '.vitest/x.js',
  '.playwright-mcp/x.js',
  '.claude/worktrees/agent-x/src/x.ts',
  '.qa/code-review/20261012T000000Z/round-1/review/evidence/x.mjs',
  'evals/probes/x-2026-10-12/x.mjs',
  'tests/fixtures/probes/x-2026-10-12/x.mjs',
  'src/app-shell/vendor/x.js',
];

const CODE = /\.(ts|mts|cts|js|mjs|cjs)$/;
/** The dated probes, and the copies of them the shipped tests read (tests/fixtures/README.md): kept byte for byte. */
const RECORDS = ['evals/probes/', 'tests/fixtures/probes/'];
/** The A2UI renderer the website built, kept byte for byte with its declarations (tests/unit/a2ui-vendor.test.ts). */
const VENDORED = ['src/app-shell/vendor/'];
const isRecord = (f: string): boolean => [...RECORDS, ...VENDORED].some((r) => f.startsWith(r));

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f !== '');
}

/** Every tracked file npm run lint reads: TypeScript and JavaScript but the dated probes, their copies and the vendored renderer. */
function linted(): string[] {
  return trackedFiles().filter((f) => CODE.test(f) && !isRecord(f));
}

async function resolvedConfig(eslint: ESLint, file: string): Promise<ResolvedConfig> {
  return (await eslint.calculateConfigForFile(join(ROOT, file))) as ResolvedConfig;
}

/** A rule's entry as severity 0, 1 or 2 followed by its options, so 'error' and ['error'] compare equal. */
function normalised(entry: Linter.RuleEntry | undefined): unknown[] {
  if (entry === undefined) return [0];
  const [level, ...options]: [Linter.RuleSeverity | Linter.StringSeverity, ...unknown[]] = Array.isArray(entry)
    ? entry
    : [entry];
  const severity = { off: 0, warn: 1, error: 2 } as const;
  return [typeof level === 'string' ? severity[level] : level, ...options];
}

describe('npm run lint and npm run format:check', () => {
  it('run exactly these commands, so any finding and any unformatted file fails', () => {
    const scripts = (
      JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    ).scripts;
    expect({
      lint: scripts['lint'],
      'lint:unused': scripts['lint:unused'],
      'lint:fix': scripts['lint:fix'],
      format: scripts['format'],
      'format:check': scripts['format:check'],
    }).toEqual({
      lint: 'node --max-old-space-size=8192 node_modules/eslint/bin/eslint.js --max-warnings 0 .',
      'lint:unused': 'knip',
      'lint:fix': 'node --max-old-space-size=8192 node_modules/eslint/bin/eslint.js --max-warnings 0 --fix .',
      format: 'prettier --write .',
      'format:check': 'prettier --check .',
    });
  });
});

describe('knip, the unused-code check (lint:unused)', () => {
  /** knip, the repository's pinned copy, over a small project of its own: its exit status and its compact report. */
  const knip = (dir: string): { readonly status: number | null; readonly out: string } => {
    const run = spawnSync(join(ROOT, 'node_modules', '.bin', 'knip'), ['--reporter', 'compact', '--no-progress'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { status: run.status, out: `${run.stdout}${run.stderr}`.trim() };
  };

  // Its first run loads the TypeScript compiler: about 1 s alone, more beside the rest of the tier.
  it('fails on an export nothing imports, naming it, and passes once that export is used', { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'asha-knip-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'k', private: true, type: 'module', main: 'src/index.ts' }),
    );
    // Its imports name `.js` as this repository's do, which a NodeNext tsconfig maps to the `.ts` file.
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' } }),
    );
    writeFileSync(join(dir, 'src', 'index.ts'), "import { used } from './lib.js';\nconsole.log(used);\n");
    writeFileSync(join(dir, 'src', 'lib.ts'), 'export const used = 1;\nexport const unused = 2;\n');
    const dead = knip(dir);
    expect([dead.status, dead.out]).toEqual([1, 'Unused exports (1)\nsrc/lib.ts: unused']);
    writeFileSync(
      join(dir, 'src', 'index.ts'),
      "import { unused, used } from './lib.js';\nconsole.log(used, unused);\n",
    );
    expect(knip(dir)).toEqual({ status: 0, out: '' });
  });
});

describe('eslint.config.mjs', () => {
  const eslint = new ESLint({ cwd: ROOT });
  const bare = new ESLint({ cwd: ROOT, overrideConfigFile: true, baseConfig: PRESETS });

  it('every linted file has every preset rule at its preset severity and options, but its exemptions, which are off', async () => {
    const wrong: string[] = [];
    for (const file of linted()) {
      const actual = (await resolvedConfig(eslint, file)).rules;
      const preset = (await resolvedConfig(bare, file)).rules;
      const own = added(file);
      const differing = [...new Set([...Object.keys(actual), ...Object.keys(preset)])]
        .filter((rule) => !(rule in own))
        .filter((rule) => JSON.stringify(normalised(actual[rule])) !== JSON.stringify(normalised(preset[rule])))
        .sort(byCodeUnit);
      const notOff = differing.filter((rule) => normalised(actual[rule])[0] !== 0);
      if (JSON.stringify(differing) !== JSON.stringify(exemptions(file)) || notOff.length > 0)
        wrong.push(`${file}: differs from the presets on [${differing.join(', ')}], not off: [${notOff.join(', ')}]`);
      for (const [rule, entry] of Object.entries(own))
        if (JSON.stringify(normalised(actual[rule])) !== JSON.stringify(entry))
          wrong.push(`${file}: ${rule} is ${JSON.stringify(actual[rule])}, not ${JSON.stringify(entry)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('every linted file has no rule at warn, and an inline comment can exempt nothing in it', async () => {
    const wrong: string[] = [];
    for (const file of linted()) {
      const config = await resolvedConfig(eslint, file);
      const warn = Object.keys(config.rules).filter((rule) => normalised(config.rules[rule])[0] === 1);
      if (warn.length > 0) wrong.push(`${file}: at warn: ${warn.join(', ')}`);
      const { noInlineConfig, reportUnusedDisableDirectives, reportUnusedInlineConfigs } = config.linterOptions;
      if (noInlineConfig !== true || reportUnusedDisableDirectives !== 2 || reportUnusedInlineConfigs !== 2)
        wrong.push(`${file}: linterOptions ${JSON.stringify(config.linterOptions)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('the exemptions differ by file as expected: one file of each kind', () => {
    expect(
      Object.fromEntries(
        [
          'src/shared/abort.ts',
          'tools/demos/register.mjs',
          'tests/unit/tsconfig.test.ts',
          'src/agent-sdk/folder-task.ts',
          'src/agent-sdk/index.ts',
          'images/coding/src/main.ts',
          'images/suite-coding/src/main.ts',
          'images/default-image/src/main.ts',
          'images/coding/Dockerfile.ts',
          'src/daemon/images/index.ts',
          'src/daemon/workspace/install.ts',
          'src/daemon/workspace/volumes.ts',
          ...TODO_MARKER_FILES,
        ].map((f) => [f, exemptions(f)]),
      ),
    ).toEqual({
      'src/shared/abort.ts': EVERYWHERE,
      'tools/demos/register.mjs': EVERYWHERE,
      'tests/unit/tsconfig.test.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories'],
      'src/agent-sdk/folder-task.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories'],
      'src/agent-sdk/index.ts': EVERYWHERE,
      'images/coding/src/main.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories'],
      'images/suite-coding/src/main.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories'],
      'images/default-image/src/main.ts': EVERYWHERE,
      'images/coding/Dockerfile.ts': EVERYWHERE,
      'src/daemon/images/index.ts': EVERYWHERE,
      'src/daemon/workspace/install.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories'],
      'src/daemon/workspace/volumes.ts': EVERYWHERE,
      'tools/docs/render.mts': [...EVERYWHERE, 'sonarjs/todo-tag'],
      'tests/unit/docs-plans.test.ts': [...EVERYWHERE, 'sonarjs/publicly-writable-directories', 'sonarjs/todo-tag'],
    });
  });

  it('no code the host runs reaches a file exempt as agent-container code, by any chain of imports', () => {
    // The host's entry points: the daemon, the CLI, the tools and the evals (their dated probes run where their scripts
    // say, and are not linted).
    const host = trackedFiles().filter(
      (f) => CODE.test(f) && /^(src\/daemon|src\/cli|tools|evals)\//.test(f) && !f.startsWith('evals/probes/'),
    );
    expect(reachingAgentContainerCode(host)).toEqual([]);
  });

  it('lints every tracked TypeScript and JavaScript file but the dated probes, their copies and the vendored renderer', async () => {
    const code = trackedFiles().filter((f) => CODE.test(f));
    const ignored = await Promise.all(code.map(async (f) => [f, await eslint.isPathIgnored(join(ROOT, f))] as const));
    expect(ignored.filter(([f, isIgnored]) => isIgnored !== isRecord(f)).map(([f]) => f)).toEqual([]);
    expect(linted().length).toBeGreaterThan(0);
  });

  it("lints nothing in the folders git keeps out, the agents' checkouts, the reviews' runs, the dated probes or the vendored renderer", async () => {
    const ignored = await Promise.all(UNTRACKED.map((f) => eslint.isPathIgnored(join(ROOT, f))));
    expect(UNTRACKED.filter((_, i) => ignored[i] !== true)).toEqual([]);
  });

  // Its first lint builds the three TypeScript programs the config reads types from: 1,151 ms alone on 2026-10-17, past
  // the default 5 s under a coverage run of the whole unit tier on every core — so its own bound, six times that.
  // Under CI=true, which GitHub's runners set, typescript-eslint infers a single run and parses the file from disk, not
  // the text given: the canary linted abort.ts as committed and found nothing (2026-10-18). Its own instance says no.
  it(
    'reports, through the real config, a floating promise (type-aware) and an all-duplicated branch (SonarJS)',
    { timeout: 30_000 },
    async () => {
      const canary = new ESLint({
        cwd: ROOT,
        overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
      });
      const [result] = await canary.lintText(
        'export function f(p: Promise<number>): void {\n  p.then(() => 1);\n}\n' +
          'export const g = (b: boolean): number => (b ? 1 : 1);\n',
        { filePath: join(ROOT, 'src/shared/abort.ts') },
      );
      expect(result?.messages.map((m) => [m.ruleId, m.line, m.severity])).toEqual([
        ['@typescript-eslint/no-floating-promises', 2, 2],
        ['sonarjs/no-all-duplicated-branches', 4, 2],
      ]);
    },
  );

  // The premise of turning sonarjs/deprecation off (the owner's answer to `lint-slow-rules`, (a), 2026-11-27): the rule
  // it duplicates still reports a deprecated use through the real config, and the off one reports nothing.
  it(
    'reports, through the real config, a deprecated use by @typescript-eslint/no-deprecated and none by sonarjs/deprecation',
    { timeout: 30_000 },
    async () => {
      const canary = new ESLint({
        cwd: ROOT,
        overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
      });
      const [result] = await canary.lintText(
        '/** @deprecated use newer */\nexport function old(): number {\n  return 1;\n}\nexport const n = old();\n' +
          'export const u = new Buffer(1);\n',
        { filePath: join(ROOT, 'src/shared/abort.ts') },
      );
      expect(result?.messages.map((m) => [m.ruleId, m.line, m.column, m.severity, m.message])).toEqual([
        ['@typescript-eslint/no-deprecated', 5, 18, 2, '`old` is deprecated. use newer'],
        [
          '@typescript-eslint/no-deprecated',
          6,
          22,
          2,
          '`Buffer` is deprecated. since v10.0.0 - Use `Buffer.alloc()` instead (also see `Buffer.allocUnsafe()`).',
        ],
      ]);
    },
  );

  it('reports an eslint-disable comment instead of obeying it, so --max-warnings 0 fails on it', async () => {
    const [result] = await eslint.lintText('// eslint-disable-next-line no-unused-vars\nexport const x = 1;\n', {
      filePath: join(ROOT, 'tools/demos/register.mjs'),
    });
    expect(result?.messages.map((m) => [m.ruleId, m.line, m.severity, m.message])).toEqual([
      [
        null,
        1,
        1,
        "'// eslint-disable-next-line no-unused-vars' has no effect because you have 'noInlineConfig' setting in your config.",
      ],
    ]);
  });

  it('reports a direct AbortSignal.timeout outside boundedSignal, and not in src/shared/abort.ts', async () => {
    const code = 'export const s = AbortSignal.timeout(1);\n';
    const [outside] = await eslint.lintText(code, { filePath: join(ROOT, 'tools/demos/register.mjs') });
    expect(outside?.messages.map((m) => [m.ruleId, m.line, m.severity, m.message])).toEqual([
      [
        'no-restricted-properties',
        1,
        2,
        "'AbortSignal.timeout' is restricted from being used. Use boundedSignal (src/shared/abort.ts): AbortSignal.timeout throws on a fractional delay.",
      ],
    ]);
    const [inside] = await eslint.lintText(code, { filePath: join(ROOT, 'src/shared/abort.ts') });
    expect(inside?.messages.filter((m) => m.ruleId === 'no-restricted-properties')).toEqual([]);
  });
});

describe('Prettier', () => {
  it('reads .prettierrc.json for code: 120 columns and single quotes', async () => {
    expect(await prettier.resolveConfig(join(ROOT, 'src/shared/abort.ts'), { editorconfig: false })).toEqual({
      printWidth: 120,
      singleQuote: true,
    });
  });

  it('checks every tracked TypeScript and JavaScript file but the dated probes, their copies and the vendored renderer, and no other kind of file', async () => {
    const ignorePath = [join(ROOT, '.gitignore'), join(ROOT, '.prettierignore')];
    // Resolved together, as the next test does: one at a time took over 5 s at a load of 16 to 23. Together they still
    // take 1.1 s unloaded (7,336 files, 2026-11-26), 0.26 s of it without the two ignore files, which Prettier reads
    // again for every file, and passed the 5 s default under load; so this test's own bound is 30 s.
    const files = trackedFiles();
    const infos = await Promise.all(files.map((f) => prettier.getFileInfo(join(ROOT, f), { ignorePath })));
    const checked = files.filter((_, i) => infos[i]?.ignored === false && infos[i].inferredParser !== null);
    expect(checked).toEqual(linted());
  }, 30_000);

  it("checks nothing in the folders git keeps out, the agents' checkouts, the reviews' runs, the dated probes or the vendored renderer", async () => {
    const ignorePath = [join(ROOT, '.gitignore'), join(ROOT, '.prettierignore')];
    const infos = await Promise.all(UNTRACKED.map((f) => prettier.getFileInfo(join(ROOT, f), { ignorePath })));
    expect(UNTRACKED.filter((_, i) => infos[i]?.ignored !== true)).toEqual([]);
  });

  it('fails an unformatted file and passes its formatted form', async () => {
    const options = { filepath: join(ROOT, 'src/shared/abort.ts'), printWidth: 120, singleQuote: true };
    expect(await prettier.check('export const a = {b:"c"}\n', options)).toBe(false);
    expect(await prettier.check("export const a = { b: 'c' };\n", options)).toBe(true);
  });
});

/** The relative imports of a file, resolved to tracked paths (`.js` read as the `.ts` or `.mts` it compiles from). */
function importsOf(file: string): string[] {
  const text = readFileSync(join(ROOT, file), 'utf8');
  // Every quoted relative path: an import's or export's specifier, static or dynamic, and any other such string,
  // which can only add a chain to follow, never hide one.
  const specs = [...text.matchAll(/['"](\.\.?\/[^'"\n]+)['"]/g)].map((m) => String(m[1]));
  return specs.flatMap((spec) => {
    const path = join(dirname(file), spec);
    return [path, path.replace(/\.js$/, '.ts'), path.replace(/\.mjs$/, '.mts')].filter(
      (p, i, all) => all.indexOf(p) === i,
    );
  });
}

/** Each chain from a host file to an exempt file, as `host -> ... -> exempt`; none when the exemption holds. */
function reachingAgentContainerCode(host: readonly string[]): string[] {
  const tracked = new Set(trackedFiles());
  const found: string[] = [];
  for (const start of host) {
    const seen = new Set<string>([start]);
    const queue: string[][] = [[start]];
    while (queue.length > 0) {
      const chain = queue.shift() ?? [];
      const at = chain.at(-1) ?? '';
      if (inAgentContainer(at)) {
        found.push(chain.join(' -> '));
        continue;
      }
      for (const next of importsOf(at).filter((p) => tracked.has(p) && !seen.has(p))) {
        seen.add(next);
        queue.push([...chain, next]);
      }
    }
  }
  return found;
}
