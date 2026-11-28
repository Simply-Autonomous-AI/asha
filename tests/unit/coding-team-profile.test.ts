// docs/plans/coding-team.md R15, R36 (A15's profile half): the analyst's profile, checked by the director against the
// build notes' schema; a profile that fails it, names no test command, or whose evidence line does not hold the
// command's first argument or script name is refused and re-asked once, and a second failure ends the run
// `not accepted: no test procedure found`. An install names a manager and its files and carries no argument list.
import { describe, expect, it, vi } from 'vitest';

import { acceptProfile, checkProfile, type EvidenceReader } from '../../images/coding-team-director/src/profile.js';
import { runDirector, type DirectorPorts } from '../../images/coding-team-director/src/protocol.js';
import { NO_SNAPSHOT } from '../../images/coding-team-director/src/snapshot.js';
import { resultLine } from '../../src/shared/coding-team-result.js';

/** The demo repository's package.json, by line (R28): the test script on line 7, the coverage one on line 8. */
const PACKAGE_JSON = [
  '{',
  '  "name": "demo",',
  '  "version": "1.0.0",',
  '  "type": "module",',
  '  "main": "src/index.js",',
  '  "scripts": {',
  '    "test": "node --test",',
  '    "coverage": "node --test --experimental-test-coverage"',
  '  }',
  '}',
];
const FILES: Record<string, readonly string[]> = {
  'package.json': PACKAGE_JSON,
  'package-lock.json': ['{', '  "lockfileVersion": 3', '}'],
  'requirements.txt': ['six==1.17.0'],
};
const read: EvidenceReader = (path, line) => FILES[path]?.[line - 1];

/** The build notes' example profile. */
const valid = (): Record<string, unknown> => ({
  languages: ['javascript'],
  sourceDirs: ['src'],
  testDirs: ['test'],
  rules: ['AGENTS.md'],
  frozen: ['package.json'],
  commands: {
    test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 7 } },
    install: null,
    lint: null,
    typecheck: null,
    coverage: {
      argv: ['node', '--test', '--experimental-test-coverage'],
      timeoutMs: 300_000,
      format: 'node-test',
      lineBar: null,
      branchBar: null,
      evidence: { path: 'package.json', line: 8 },
    },
  },
});
const withCommands = (commands: Record<string, unknown>): Record<string, unknown> => ({
  ...valid(),
  commands: { ...(valid()['commands'] as Record<string, unknown>), ...commands },
});
const npmInstall = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  manager: 'npm',
  inputs: ['package.json', 'package-lock.json'],
  timeoutMs: 600_000,
  evidence: { path: 'package-lock.json', line: 1 },
  ...over,
});
/** The refusal of `raw`, given as JSON, or as it is when it is text that is not JSON. */
const refusal = (raw: unknown): string => {
  const checked = checkProfile(raw === 'not json' ? raw : JSON.stringify(raw), read);
  if (checked.ok) throw new Error('it was accepted');
  return checked.reason;
};

describe("the analyst's profile (coding-team R15, A15)", () => {
  it('accepts the build notes’ profile, each command as given', () => {
    expect(checkProfile(JSON.stringify(valid()), read)).toStrictEqual({
      ok: true,
      profile: {
        languages: ['javascript'],
        sourceDirs: ['src'],
        testDirs: ['test'],
        rules: ['AGENTS.md'],
        frozen: ['package.json'],
        commands: {
          test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 7 } },
          install: null,
          lint: null,
          typecheck: null,
          coverage: {
            argv: ['node', '--test', '--experimental-test-coverage'],
            timeoutMs: 300_000,
            format: 'node-test',
            lineBar: null,
            branchBar: null,
            evidence: { path: 'package.json', line: 8 },
          },
        },
      },
    });
  });

  it("gives a command with no timeoutMs R13's 600,000, and reads an absent optional command as null", () => {
    const checked = checkProfile(
      JSON.stringify({
        ...valid(),
        commands: { test: { argv: ['npm', 'test'], evidence: { path: 'package.json', line: 7 } } },
      }),
      read,
    );
    expect(checked.ok && checked.profile.commands).toStrictEqual({
      test: { argv: ['npm', 'test'], timeoutMs: 600_000, evidence: { path: 'package.json', line: 7 } },
      install: null,
      lint: null,
      typecheck: null,
      coverage: null,
    });
  });

  it.each([
    ['test null', withCommands({ test: null })],
    ['test absent', { ...valid(), commands: { lint: null } }],
  ])('refuses a profile whose %s: it names no test command', (_, raw) => {
    expect(refusal(raw)).toBe('the profile names no test command (commands.test)');
  });

  it.each([
    ['text that is not JSON', 'not json', 'the profile is not JSON'],
    ['a list', [], 'the profile must be a JSON object'],
    ['an unknown key', { ...valid(), extra: 1 }, 'the profile has an unknown field extra'],
    ['no sourceDirs', { ...valid(), sourceDirs: undefined }, 'sourceDirs must be a list of paths'],
    ['a languages entry that is not text', { ...valid(), languages: [1] }, 'languages must be a list of names'],
    ['a test folder with ..', { ...valid(), testDirs: ['../x'] }, 'testDirs[0] must be a normalized relative path'],
    ['a rule file at /', { ...valid(), rules: ['/etc/passwd'] }, 'rules[0] must be a normalized relative path'],
    ['a frozen path not normalized', { ...valid(), frozen: ['a//b'] }, 'frozen[0] must be a normalized relative path'],
    ['an unknown command', withCommands({ build: null }), 'commands has an unknown field build'],
    [
      'an empty argv',
      withCommands({ lint: { argv: [], evidence: { path: 'package.json', line: 7 } } }),
      'commands.lint.argv must be a non-empty list of strings',
    ],
    [
      'a bound under 1,000',
      withCommands({ lint: { argv: ['npm', 'test'], timeoutMs: 999, evidence: { path: 'package.json', line: 7 } } }),
      'commands.lint.timeoutMs must be a whole number from 1,000 to 1,800,000',
    ],
    [
      'a bound over 1,800,000',
      withCommands({
        lint: { argv: ['npm', 'test'], timeoutMs: 1_800_001, evidence: { path: 'package.json', line: 7 } },
      }),
      'commands.lint.timeoutMs must be a whole number from 1,000 to 1,800,000',
    ],
    [
      'an evidence line of 0',
      withCommands({ lint: { argv: ['npm', 'test'], evidence: { path: 'package.json', line: 0 } } }),
      'commands.lint.evidence must be {"path", "line"}, the line a whole number from 1',
    ],
    [
      'a coverage format that is not text',
      withCommands({
        coverage: { ...(valid()['commands'] as Record<string, Record<string, unknown>>)['coverage'], format: 3 },
      }),
      'commands.coverage.format must be a non-empty string',
    ],
    [
      'a coverage bar over 100',
      withCommands({
        coverage: { ...(valid()['commands'] as Record<string, Record<string, unknown>>)['coverage'], lineBar: 101 },
      }),
      'commands.coverage.lineBar must be null or a number from 0 to 100',
    ],
  ])('refuses %s, naming the field', (_, raw, reason) => {
    expect(refusal(raw)).toBe(reason);
  });

  it("accepts '.' and a trailing slash for a folder, never for a file", () => {
    const folders = checkProfile(JSON.stringify({ ...valid(), sourceDirs: ['.'], testDirs: ['test/'] }), read);
    expect(folders.ok && [folders.profile.sourceDirs, folders.profile.testDirs]).toStrictEqual([['.'], ['test/']]);
    // './' is '.', the whole tree, as 'src/' is 'src'.
    const dotSlash = checkProfile(JSON.stringify({ ...valid(), sourceDirs: ['./'], testDirs: ['.//'] }), read);
    expect(dotSlash.ok && [dotSlash.profile.sourceDirs, dotSlash.profile.testDirs]).toStrictEqual([['.'], ['.']]);
    expect(refusal({ ...valid(), rules: ['.'] })).toBe('rules[0] must be a normalized relative path');
    expect(refusal({ ...valid(), frozen: ['package.json/'] })).toBe('frozen[0] must be a normalized relative path');
  });

  it('refuses an evidence line that does not hold the command, and a path or line not in the repository', () => {
    expect(
      refusal(withCommands({ test: { argv: ['npm', 'test'], evidence: { path: 'package.json', line: 2 } } })),
    ).toBe('commands.test.evidence: line 2 of package.json does not hold "npm" or the script name "test"');
    expect(refusal(withCommands({ test: { argv: ['npm', 'test'], evidence: { path: 'Makefile', line: 1 } } }))).toBe(
      'commands.test.evidence: the repository has no line 1 in Makefile',
    );
    expect(
      refusal(withCommands({ test: { argv: ['npm', 'test'], evidence: { path: 'package.json', line: 99 } } })),
    ).toBe('commands.test.evidence: the repository has no line 99 in package.json');
  });

  it('reads the script name past "run" and past options', () => {
    const line8 = { path: 'package.json', line: 8 };
    for (const argv of [
      ['npm', 'run', 'coverage'],
      ['npm', '--silent', 'run-script', 'coverage'],
      ['node', '--test'],
    ])
      expect(checkProfile(JSON.stringify(withCommands({ lint: { argv, evidence: line8 } })), read).ok).toBe(true);
  });

  it('accepts a valid npm install and a valid pip one, with their inputs as given (R36)', () => {
    const npm = checkProfile(JSON.stringify(withCommands({ install: npmInstall() })), read);
    expect(npm.ok && npm.profile.commands.install).toStrictEqual(npmInstall());
    const pip = {
      manager: 'pip',
      inputs: ['requirements.txt', 'sub/constraints-dev.txt'],
      timeoutMs: 1_800_000,
      evidence: { path: 'requirements.txt', line: 1 },
    };
    const checked = checkProfile(JSON.stringify(withCommands({ install: pip })), read);
    expect(checked.ok && checked.profile.commands.install).toStrictEqual(pip);
    const nested = npmInstall({ inputs: ['package.json', 'sub/package-lock.json'] });
    expect(checkProfile(JSON.stringify(withCommands({ install: nested })), read).ok).toBe(true);
  });

  it.each([
    ['a manager outside the two', npmInstall({ manager: 'yarn' }), 'commands.install.manager must be "npm" or "pip"'],
    [
      'an argv key',
      npmInstall({ argv: ['npm', 'install'] }),
      'commands.install has an argv, and an install carries none: the harness holds its argument lists (R36)',
    ],
    [
      'npm inputs without a lock file',
      npmInstall({ inputs: ['package.json'] }),
      'commands.install.inputs must include a package-lock.json for npm',
    ],
    [
      'pip inputs without a requirements file',
      { ...npmInstall({ manager: 'pip', inputs: ['constraints.txt'] }) },
      'commands.install.inputs must include a requirements file for pip',
    ],
    [
      'an input that is not a manifest or lock name',
      npmInstall({ inputs: ['package-lock.json', 'src/index.js'] }),
      'commands.install.inputs[1] "src/index.js" is not a file npm reads: package.json, package-lock.json, npm-shrinkwrap.json',
    ],
    [
      'an input outside the repository',
      npmInstall({ inputs: ['package-lock.json', '../director/package.json'] }),
      'commands.install.inputs[1] must be a normalized relative path',
    ],
    [
      'an input at /',
      npmInstall({ inputs: ['/etc/package-lock.json'] }),
      'commands.install.inputs[0] must be a normalized relative path',
    ],
    [
      'an input twice',
      npmInstall({ inputs: ['package-lock.json', 'package-lock.json'] }),
      'commands.install.inputs names a file twice',
    ],
    [
      '65 inputs',
      npmInstall({ inputs: Array.from({ length: 65 }, (_, i) => `d${String(i)}/package-lock.json`) }),
      'commands.install.inputs must be a list of 1 to 64 paths',
    ],
    [
      'a bound over 1,800,000',
      npmInstall({ timeoutMs: 1_800_001 }),
      'commands.install.timeoutMs must be a whole number from 1,000 to 1,800,000',
    ],
    [
      'no evidence',
      npmInstall({ evidence: undefined }),
      'commands.install.evidence must be {"path", "line"}, the line a whole number from 1',
    ],
  ])('refuses an install with %s, naming the field (R36)', (_, install, reason) => {
    expect(refusal(withCommands({ install }))).toBe(reason);
  });
});

describe("the profile's step: one re-ask, then the run ends (coding-team R15, A15)", () => {
  it('accepts a valid profile at once, asking once', async () => {
    const ask = vi.fn<(reason: string | null) => Promise<string>>().mockResolvedValue(JSON.stringify(valid()));
    const step = await acceptProfile(ask, read);
    expect(step.kind).toBe('accepted');
    expect(ask.mock.calls).toStrictEqual([[null]]);
  });

  it('accepts on the second a profile that failed the schema first, re-asked with the reason', async () => {
    const ask = vi
      .fn<(reason: string | null) => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify({ ...valid(), extra: 1 }))
      .mockResolvedValueOnce(JSON.stringify(valid()));
    const step = await acceptProfile(ask, read);
    expect(step.kind).toBe('accepted');
    expect(ask.mock.calls).toStrictEqual([[null], ['the profile has an unknown field extra']]);
  });

  it('ends `not accepted: no test procedure found` when the test command is missing twice', async () => {
    const ask = vi
      .fn<(reason: string | null) => Promise<string>>()
      .mockResolvedValue(JSON.stringify(withCommands({ test: null })));
    const step = await acceptProfile(ask, read);
    expect(step.kind === 'ended' && resultLine(step.result)).toBe('not accepted: no test procedure found');
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

// A15's baseline step (R15: "run every profiled command once on the base and record the results as the baseline, and
// keep the base's copies of the rule files"): the director's run over fake ports, ended by the tester's BLOCKED right
// after the baseline, so the commands each ran once, in R15's order, before any member's session.
describe('the baseline step (coding-team R15, A15)', () => {
  const PROFILE = {
    ...valid(),
    rules: ['AGENTS.md', 'CONTRIBUTING.md', 'docs/missing.md'],
    commands: {
      ...(valid()['commands'] as Record<string, unknown>),
      lint: { argv: ['npm', 'run', 'lint'], timeoutMs: 60_000, evidence: { path: 'package.json', line: 7 } },
      typecheck: { argv: ['npx', 'tsc', '--noEmit'], timeoutMs: 120_000, evidence: { path: 'package.json', line: 7 } },
    },
  };
  const RULES: Record<string, string> = {
    'AGENTS.md': 'Every exported function has a JSDoc comment.\n',
    'CONTRIBUTING.md': 'Run npm test before a commit.\n',
  };

  it('runs every profiled command once on the base, in order, records each result, and keeps the base’s rule files', async () => {
    const events: string[] = [];
    const written = new Map<string, string>();
    const commands: { key: string; argv: readonly string[]; timeoutMs: number }[] = [];
    const evidence: EvidenceReader = (path, line) =>
      path === 'package.json' && line === 7
        ? '"test": "npm test", "lint": "npm run lint", "tsc": "npx tsc"'
        : read(path, line);
    const ports: DirectorPorts = {
      now: () => 0,
      sizeAllowance: () => Promise.resolve(true),
      copyIn: () => Promise.resolve({ ok: true, base: 'b'.repeat(40), branch: 'main' }),
      clone: () => Promise.resolve(),
      ask: (member) => {
        events.push(`ask ${member}`);
        if (member === 'analyst')
          return Promise.resolve({
            kind: 'file',
            form: 'PROFILE',
            copy: '/director/record/answers/analyst-1.json',
            sha256: 's',
          });
        return Promise.resolve({ kind: 'blocked', reason: 'stop after the baseline' });
      },
      read: () => Promise.resolve(JSON.stringify(PROFILE)),
      evidence,
      ruleFile: (path) => Promise.resolve(RULES[path]),
      install: () => Promise.reject(new Error('no install is profiled')),
      installed: () => Promise.reject(new Error('no install is profiled')),
      snapshot: () => Promise.resolve(NO_SNAPSHOT),
      command: (command) => {
        events.push(`command ${command.key}`);
        commands.push({ key: command.key, argv: command.argv, timeoutMs: command.timeoutMs });
        return Promise.resolve({
          key: command.key,
          exit: command.key === 'lint' ? 2 : 0,
          signal: null,
          boundHit: false,
          failed: false,
          overSize: false,
          output: `${command.key} output`,
        });
      },
      session: () => Promise.reject(new Error('no session comes before the tester')),
      restore: () => Promise.resolve(),
      head: () => Promise.resolve('b'.repeat(40)),
      diffs: () => Promise.reject(new Error('no round is reached')),
      nonce: () => '0'.repeat(32),
      voided: () => {
        throw new Error('no consult is voided in this run');
      },
      channel: '/channel',
      write: (name, text) => {
        events.push(`write ${name}`);
        written.set(name, text);
        return Promise.resolve();
      },
      keepRound: () => Promise.reject(new Error('no round is reached')),
      bundle: () => Promise.resolve(false),
      commits: () => Promise.resolve([]),
      pack: () => Promise.resolve(),
      copyOut: () => Promise.resolve({ ok: true, outcome: { kind: 'nothing-to-deliver' }, record: '/runs/r/record' }),
      reply: () => Promise.resolve(),
      consultBoundMs: 630_000,
    };
    await runDirector('Make sum([]) return 0.', ports);
    // Each profiled command once, in R15's order, with the accepted argument list and bound, after the rule files are
    // kept and before the tester is asked.
    expect(commands).toEqual([
      { key: 'test', argv: ['npm', 'test'], timeoutMs: 300_000 },
      { key: 'lint', argv: ['npm', 'run', 'lint'], timeoutMs: 60_000 },
      { key: 'typecheck', argv: ['npx', 'tsc', '--noEmit'], timeoutMs: 120_000 },
      { key: 'coverage', argv: ['node', '--test', '--experimental-test-coverage'], timeoutMs: 300_000 },
    ]);
    const at = (event: string): number => events.indexOf(event);
    expect(at('write rules/index.json')).toBeLessThan(at('command test'));
    expect(at('command coverage')).toBeLessThan(at('ask tester'));
    expect(events.filter((e) => e.startsWith('command '))).toHaveLength(4);
    // The base's rule files kept in the record, the one that is no file noted as not kept.
    expect(written.get('rules/1.txt')).toBe(RULES['AGENTS.md']);
    expect(written.get('rules/2.txt')).toBe(RULES['CONTRIBUTING.md']);
    expect(written.has('rules/3.txt')).toBe(false);
    expect(JSON.parse(written.get('rules/index.json') ?? '')).toEqual([
      { n: 1, path: 'AGENTS.md', kept: true },
      { n: 2, path: 'CONTRIBUTING.md', kept: true },
      { n: 3, path: 'docs/missing.md', kept: false },
    ]);
    expect(written.get('result.txt')).toBe('not accepted: blocked: tester: stop after the baseline\n');
  });
});
