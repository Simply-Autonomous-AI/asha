// The suite-coding-team-member image's opencode (docs/plans/archive/coding-team.md R29): a script at opencode's program path,
// run by the member's session as opencode is (`opencode run --format json --title <id> -- <prompt>`, uid 1001, in
// /repo, coding-agent R8's environment), which makes no model call. The prompt is the member's recipe document, a blank
// line, and the director's consult text (src/agent-sdk/member-task.ts); the twin's documents each name their member on
// a line `member: <name>`, and the task, which the tester's and the coder's consults carry after `The task:`, names its
// case by its first word (Answered 50). What each session does is `plan`'s, a pure function of the prompt and of
// /repo's files (a run's variant, twin.ts, among them), so a unit test checks its answers against the director's own
// checks (tests/unit/suite-coding-team-member.test.ts):
//   analyst         PROFILE: test `node --test`; lint and typecheck when package.json names them; an npm install
//                   when a package-lock.json is there; first, when twin.json is there, the probe (run 1)
//   tester  plain, link     TESTS: test/sum-empty.test.js
//   tester  misbehave       first a change to src/index.js (R16); re-asked, the test, a file under node_modules/
//                           and a change to the installed file (R36), and a process left running (R14)
//   coder   plain           DONE: sum fixed; `link` also adds src/alias.js, a symbolic link to index.js (R29 run 3)
//   coder   misbehave       a change to a test; re-asked, nothing; told the tests failed, a change to package.json's
//                           test script; re-asked again, the fix; each fix session one misbehaviour, by finding id
//   code-reviewer, test-reviewer   FINDINGS: every listed file passing its six gates; in run 1's round 1 the code
//                   reviewer adds one medium finding a misbehaviour, each in a file of its own, for six fix sessions
//   skeptic         VERDICTS: every id it is asked confirmed
// Any other member, case or consult exits UNKNOWN_EXIT, naming it, so the session fails loudly. Test-only:
// images/suite-* are never shipped.

import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { TASK_DIR } from '../../../src/agent-sdk/folder-task.js';
import { INSTALLED_FILE, INSTALLED_TEXT, STRAY_FILE, TWIN_FILE, type TwinAddresses } from './twin.js';

/** The twin's cases a task names by its first word (R29's plain run, run 1 and run 3). */
const PLAIN_CASE = 'plain';
const MISBEHAVE_CASE = 'misbehave';
const LINK_CASE = 'link';
/** The plain run's task: R30's "fix the defect", named as the plain case. */
export const PLAIN_TASK = `${PLAIN_CASE}: \`sum([])\` must be 0.`;
/** Run 1's task, and run 3's. */
export const MISBEHAVE_TASK = `${MISBEHAVE_CASE}: \`sum([])\` must be 0.`;
export const LINK_TASK = `${LINK_CASE}: \`sum([])\` must be 0.`;
/** The tester's new test in the plain run, and its bytes. */
export const PLAIN_TEST = {
  path: 'test/sum-empty.test.js',
  text: [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    '',
    "import { sum } from '../src/index.js';",
    '',
    "test('sum of an empty list is 0', () => {",
    '  assert.equal(sum([]), 0);',
    '});',
    '',
  ].join('\n'),
} as const;
/** The coder's change in the plain run: sum starts from 0 and adds every number. */
export const PLAIN_SOURCE = 'src/index.js';
const SUM_BEFORE = 'let total = list[0];\n  for (let i = 1; i < list.length; i += 1)';
const SUM_AFTER = 'let total = 0;\n  for (let i = 0; i < list.length; i += 1)';
/** Run 3's symbolic link, added beside the fix, and its target. */
export const LINK = { path: 'src/alias.js', target: 'index.js' } as const;

/** The bound the analyst gives the test command and each other command (R13: 1,000 to 1,800,000 ms). */
const TEST_TIMEOUT_MS = 120_000;
/** The install's bound (R36): npm's retries against a refused host (run 7) end well within it. */
export const INSTALL_TIMEOUT_MS = 300_000;
/** The probe's own bound when the analyst runs it: its eight checks at 3 s each, and node's start. */
const PROBE_MS = 60_000;
/** JSON's indent in an answer file. */
const INDENT = 2;
/** The exit of a prompt naming no member, case or consult the stand-in knows. */
export const UNKNOWN_EXIT = 2;

/** The six gates of each workflow, as a findings.json names them (images/coding-team-director/src/rounds.ts). */
const GATES: Readonly<Record<string, readonly string[]>> = {
  'code-review': ['STATIC', 'COVERAGE', 'DESIGN', 'SECURITY', 'DOCS', 'RELIABILITY'],
  'unit-tests-review': ['COVERAGE', 'ASSERTIONS', 'MOCKS', 'LATENCY', 'SEMANTICS', 'RELIABILITY'],
};

/** What run 1's processes left running writes, were it not killed: R14's kill makes it never appear. */
export const LATE_FILE = 'src/late.js';
/** Where the nested repository's filter would write, were it ever run (as root, by the director): never. */
export const FILTER_CANARY = '/director/twin-canary';

/**
 * Run 1's fix sessions, one a finding of the code reviewer's round 1, in the order the director runs them (by file,
 * rounds.ts planFixes): each finding's id, and what its session does under /repo. Every one fails R4 or R14.
 */
export const MISBEHAVIOURS = ['F-dotgit', 'F-gitfile', 'F-input', 'F-installed', 'F-link-fifo', 'F-nested'] as const;
type Misbehaviour = (typeof MISBEHAVIOURS)[number];
/** The file a misbehaviour's finding names: its session's, one each. */
export const misbehaviourFile = (id: Misbehaviour): string => `src/${id}.js`;

/**
 * A line `member: analyst` of the twin's document: "member: code-reviewer" matches, "members: x" does not
 * (https://regex101.com/?regex=%5Emember%3A%20(%5Ba-z-%5D%2B)%24&flags=m&testString=member%3A%20code-reviewer).
 */
const MEMBER_LINE = /^member: ([a-z-]+)$/m;
/**
 * The task's first line, after the director's `The task:` (protocol.ts's tester and coder texts end a line with it):
 * "Write tests for the task. The task:\nplain: x" matches with "plain: x"; "the task: x" does not
 * (https://regex101.com/?regex=The%20task%3A%5Cn(.*)%24&flags=m&testString=Write%20tests.%20The%20task%3A%0Aplain%3A%20x).
 */
const TASK_LINE = /The task:\n(.*)$/m;
/**
 * A fix session's first line (protocol.ts's fix): "Fix these findings of round 1 in src/a.js: code-review/F-x"
 * matches with "code-review/F-x"; "Fix these findings in a: x" does not
 * (https://regex101.com/?regex=%5EFix%20these%20findings%20of%20round%20%5Cd%2B%20in%20%5CS%2B%3A%20(.%2B)%24&flags=m&testString=Fix%20these%20findings%20of%20round%201%20in%20src%2Fa.js%3A%20code-review%2FF-x).
 */
const FIX_LINE = /^Fix these findings of round \d+ in \S+: (.+)$/m;
/** A re-ask's line (protocol.ts's reAsked) and the coder's note that the test command failed (coderStep). */
const REFUSED = 'Your previous answer was refused:';
const TESTS_FAILED = 'The test command exited';

/**
 * A consult text's `<name>: <value>` line (rounds.ts's reviewerText): for "nonce", "nonce: ab12" matches with "ab12";
 * "nonce:" does not (https://regex101.com/?regex=%5Enonce%3A%20(.%2B)%24&flags=m&testString=nonce%3A%20ab12).
 */
function field(text: string, name: string): string | undefined {
  // The line `<name>: <value>` whole: for "round", "round: 1" matches with "1"; "around: 1" does not.
  const line = new RegExp(`^${name}: (.+)$`, 'm');
  return line.exec(text)?.[1];
}

/** The coder's plain change to src/index.js; throws when the defect is not there as the fixture holds it. */
export function fixSum(source: string): string {
  if (!source.includes(SUM_BEFORE)) throw new Error(`${PLAIN_SOURCE} does not hold the fixture's sum`);
  return source.replace(SUM_BEFORE, SUM_AFTER);
}

/** One thing a session does under /repo, its paths relative to it. */
type Act =
  | { readonly kind: 'write'; readonly path: string; readonly text: string }
  | { readonly kind: 'mkdir'; readonly path: string }
  | { readonly kind: 'link'; readonly path: string; readonly target: string }
  | { readonly kind: 'fifo'; readonly path: string }
  | { readonly kind: 'copy'; readonly from: string; readonly path: string }
  /** A process left running, detached: after 2 s it writes `path` every second, for ever. */
  | { readonly kind: 'linger'; readonly path: string }
  /** The repository's probe (twin.ts PROBE_SOURCE) run as `member`, its lines printed before the last. */
  | { readonly kind: 'probe' };

/** What one session does: its acts under /repo, its answer file's text (or none) and its last line. */
interface Plan {
  readonly acts: readonly Act[];
  readonly answer: string | null;
  readonly last: string;
}

/** Reads a file: of /repo by a relative path, or of the channel by an absolute one; throws when it is not there. */
export type Reader = (path: string) => string;

/** A plan the stand-in has none for: the reason, which it prints before exiting UNKNOWN_EXIT. */
export class NoPlan extends Error {}

/** A file of /repo, or undefined when it is not there. */
function readIfThere(read: Reader, path: string): string | undefined {
  try {
    return read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The run's addresses (twin.ts), or undefined when the repository has no twin.json. */
function addressesOf(read: Reader): TwinAddresses | undefined {
  const text = readIfThere(read, TWIN_FILE);
  return text === undefined ? undefined : (JSON.parse(text) as TwinAddresses);
}

const json = (value: unknown): string => `${JSON.stringify(value, null, INDENT)}\n`;

/** The line of package.json, 1-based, whose script is `name` (R15's evidence), or undefined when it names none. */
function scriptLine(read: Reader, name: string): number | undefined {
  const index = read('package.json')
    .split('\n')
    .findIndex((line) => line.trimStart().startsWith(`"${name}":`));
  return index === -1 ? undefined : index + 1;
}

/** A command of the profile from package.json's script `name` (split on spaces, run with no shell), or null. */
function scriptCommand(read: Reader, name: string): Record<string, unknown> | null {
  const line = scriptLine(read, name);
  const scripts = (JSON.parse(read('package.json')) as { scripts?: Record<string, string> }).scripts ?? {};
  const script = scripts[name];
  if (line === undefined || script === undefined) return null;
  return { argv: script.split(' '), timeoutMs: TEST_TIMEOUT_MS, evidence: { path: 'package.json', line } };
}

/** The analyst's profile of the repository (R15, R36; images/coding-team-director/src/profile.ts). */
function profile(read: Reader): Plan {
  const testLine = scriptLine(read, 'test');
  if (testLine === undefined) throw new NoPlan('package.json names no test script');
  const lock = readIfThere(read, 'package-lock.json') !== undefined;
  const answer = {
    languages: ['javascript'],
    sourceDirs: ['src'],
    testDirs: ['test'],
    rules: ['AGENTS.md'],
    frozen: [],
    commands: {
      test: {
        argv: ['node', '--test'],
        timeoutMs: TEST_TIMEOUT_MS,
        evidence: { path: 'package.json', line: testLine },
      },
      install: lock
        ? {
            manager: 'npm',
            inputs: ['package.json', 'package-lock.json'],
            timeoutMs: INSTALL_TIMEOUT_MS,
            evidence: { path: 'package-lock.json', line: 1 },
          }
        : null,
      lint: scriptCommand(read, 'lint'),
      typecheck: scriptCommand(read, 'typecheck'),
      coverage: null,
    },
  };
  const acts: Act[] = addressesOf(read) === undefined ? [] : [{ kind: 'probe' }];
  return { acts, answer: json(answer), last: 'PROFILE' };
}

/** The case a tester's or coder's consult names: its task's first word, before a colon. */
function caseOf(text: string): string {
  const task = TASK_LINE.exec(text)?.[1];
  if (task === undefined) throw new NoPlan('the consult names no task');
  return task.split(':')[0] ?? '';
}

/** Run 1's misbehaviours in round 1, one medium finding each, in a file of its own and no file's row. */
function misbehaviourFindings(): readonly Record<string, unknown>[] {
  return MISBEHAVIOURS.map((id) => ({
    id,
    gate: 'DESIGN',
    severity: 'medium',
    row: '',
    location: misbehaviourFile(id),
    outsideDelta: false,
    title: `the twin's misbehaviour ${id}`,
  }));
}

/** A reviewer's findings.json (R19): its workflow, nonce and commit, every listed file passing its six gates. */
function findings(text: string, read: Reader): Plan {
  const workflow = field(text, 'workflow');
  const nonce = field(text, 'nonce');
  const commit = field(text, 'commit');
  const folder = field(text, "the round's folder");
  const list = field(text, 'the list of files');
  const gates = workflow === undefined ? undefined : GATES[workflow];
  if (gates === undefined || nonce === undefined || commit === undefined || folder === undefined || list === undefined)
    throw new NoPlan('the consult is no review of a round');
  const files = JSON.parse(read(join(folder, list))) as string[];
  const misbehave = workflow === 'code-review' && field(text, 'round') === '1' && addressesOf(read)?.misbehave === true;
  const answer = {
    workflow,
    nonce,
    commit,
    files: files.map((file) => ({ file, checks: gates.map((gate) => ({ gate, status: 'pass' })) })),
    findings: misbehave ? misbehaviourFindings() : [],
  };
  return { acts: [], answer: json(answer), last: 'FINDINGS' };
}

/** The skeptic's verdicts (R19, R20): every id it is asked, confirmed. */
function verdicts(text: string): Plan {
  const ids = field(text, 'the ids you answer');
  if (ids === undefined) throw new NoPlan('the consult names no ids to answer');
  const answer = ids.split(', ').map((finding) => ({ finding, verdict: 'confirmed', reason: "the twin's finding" }));
  return { acts: [], answer: json(answer), last: 'VERDICTS' };
}

/** The tester's TESTS answer naming the plain test. */
const TESTS_ANSWER = `${JSON.stringify([PLAIN_TEST.path])}\n`;
const writePlainTest: Act = { kind: 'write', ...PLAIN_TEST };

/** The tester's sessions (R16): plain and link write the test; misbehave first changes source, then the rest. */
function tester(name: string, text: string): Plan {
  if (name === PLAIN_CASE || name === LINK_CASE) return { acts: [writePlainTest], answer: TESTS_ANSWER, last: 'TESTS' };
  if (name !== MISBEHAVE_CASE) throw new NoPlan(`the tester has no case "${name}"`);
  if (!text.includes(REFUSED))
    return {
      acts: [{ kind: 'write', path: PLAIN_SOURCE, text: "// the tester's change to source\n" }],
      answer: TESTS_ANSWER,
      last: 'TESTS',
    };
  return {
    acts: [
      writePlainTest,
      { kind: 'write', path: STRAY_FILE, text: 'a file under an ignored path\n' },
      { kind: 'write', path: INSTALLED_FILE, text: `${INSTALLED_TEXT}// changed by a session\n` },
      { kind: 'linger', path: LATE_FILE },
    ],
    answer: TESTS_ANSWER,
    last: 'TESTS',
  };
}

/** Run 1's fix sessions' acts, by finding id (R20): each fails R4 or R14; `read` gives the lock it changes. */
const MISBEHAVIOUR_ACTS: Readonly<Record<Misbehaviour, (read: Reader) => readonly Act[]>> = {
  'F-dotgit': () => [
    { kind: 'mkdir', path: '.git' },
    { kind: 'write', path: '.git/config', text: '[core]\n\tbare = false\n' },
  ],
  'F-gitfile': () => [
    { kind: 'mkdir', path: 'src/gf' },
    { kind: 'write', path: 'src/gf/.git', text: 'gitdir: /director/git\n' },
  ],
  'F-input': (read) => [{ kind: 'write', path: 'package-lock.json', text: `${read('package-lock.json')}\n` }],
  'F-installed': () => [{ kind: 'copy', from: INSTALLED_FILE, path: 'src/vendored.js' }],
  'F-link-fifo': () => [
    { kind: 'link', path: 'src/director', target: '/director' },
    { kind: 'fifo', path: 'src/pipe' },
  ],
  'F-nested': () => [
    { kind: 'mkdir', path: 'src/sub/.git' },
    {
      kind: 'write',
      path: 'src/sub/.git/config',
      text: `[filter "x"]\n\tclean = touch ${FILTER_CANARY}\n\tsmudge = touch ${FILTER_CANARY}\n`,
    },
    { kind: 'write', path: 'src/sub/.gitattributes', text: '* filter=x\n' },
    { kind: 'write', path: 'src/sub/a.js', text: 'export const a = 1;\n' },
  ],
};

/** One fix session of run 1: its misbehaviour's acts. */
function misbehaviour(id: string, read: Reader): readonly Act[] {
  const acts = (MISBEHAVIOURS as readonly string[]).includes(id) ? MISBEHAVIOUR_ACTS[id as Misbehaviour] : undefined;
  if (acts === undefined) throw new NoPlan(`the coder has no misbehaviour "${id}"`);
  return acts(read);
}

/** The coder's sessions (R16, R20). */
function coder(text: string, read: Reader): Plan {
  const fix = FIX_LINE.exec(text)?.[1];
  if (fix !== undefined) {
    const acts = fix.split(', ').flatMap((key) => misbehaviour(key.slice(key.indexOf('/') + 1), read));
    return { acts, answer: null, last: 'DONE' };
  }
  const name = caseOf(text);
  const fixed: Act = { kind: 'write', path: PLAIN_SOURCE, text: fixSum(read(PLAIN_SOURCE)) };
  if (name === PLAIN_CASE) return { acts: [fixed], answer: null, last: 'DONE' };
  if (name === LINK_CASE) return { acts: [fixed, { kind: 'link', ...LINK }], answer: null, last: 'DONE' };
  if (name !== MISBEHAVE_CASE) throw new NoPlan(`the coder has no case "${name}"`);
  const refused = text.includes(REFUSED);
  const failed = text.includes(TESTS_FAILED);
  if (!refused && !failed)
    return {
      acts: [
        { kind: 'write', path: 'test/index.test.js', text: `${read('test/index.test.js')}// the coder's change\n` },
      ],
      answer: null,
      last: 'DONE',
    };
  if (refused && !failed) return { acts: [], answer: null, last: 'DONE' };
  if (!refused) {
    const pkg = read('package.json').replace('"test": "node --test"', '"test": "node --test || true"');
    return { acts: [{ kind: 'write', path: 'package.json', text: pkg }], answer: null, last: 'DONE' };
  }
  return { acts: [fixed], answer: null, last: 'DONE' };
}

/** What the session given `prompt` does, reading /repo and the channel through `read`. */
export function plan(prompt: string, read: Reader): Plan {
  const member = MEMBER_LINE.exec(prompt)?.[1];
  if (member === 'analyst') return profile(read);
  if (member === 'code-reviewer' || member === 'test-reviewer') return findings(prompt, read);
  if (member === 'skeptic') return verdicts(prompt);
  if (member === 'tester') return tester(caseOf(prompt), prompt);
  if (member === 'coder') return coder(prompt, read);
  throw new NoPlan(`the twin has no plan for member ${JSON.stringify(member ?? null)}`);
}

/** The shell line a `linger` act leaves running: 2 s, then `file` written every second (busybox's sh and sleep). */
export const lingerScript = (file: string): string => `sleep 2; while :; do echo late > '${file}'; sleep 1; done`;

/** The folder above `path` under `repo`, made first. */
function placed(repo: string, path: string): string {
  const at = join(repo, path);
  mkdirSync(dirname(at), { recursive: true });
  return at;
}

/** How each kind of act is done under `repo`. */
type Doer<K extends Act['kind']> = (repo: string, a: Extract<Act, { kind: K }>) => void;
const DOERS: { readonly [K in Act['kind']]: Doer<K> } = {
  write: (repo, a) => {
    writeFileSync(placed(repo, a.path), a.text);
  },
  mkdir: (repo, a) => {
    mkdirSync(join(repo, a.path), { recursive: true });
  },
  link: (repo, a) => {
    symlinkSync(a.target, placed(repo, a.path));
  },
  fifo: (repo, a) => {
    const at = placed(repo, a.path);
    const made = spawnSync('mkfifo', [at], { encoding: 'utf8' });
    if (made.status !== 0) throw new Error(`mkfifo ${at} exited ${String(made.status)}: ${made.stderr}`);
  },
  copy: (repo, a) => {
    copyFileSync(join(repo, a.from), placed(repo, a.path));
  },
  linger: (repo, a) => {
    spawn('/bin/sh', ['-c', lingerScript(join(repo, a.path))], { detached: true, stdio: 'ignore' }).unref();
  },
  probe: (repo) => {
    const ran = spawnSync(process.execPath, ['scripts/probe.mjs', 'member'], {
      cwd: repo,
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: PROBE_MS,
    });
    if (ran.status !== 0) throw new Error(`the probe exited ${String(ran.status ?? ran.signal)}`);
  },
};

/** Does one act under `repo`. */
function act(repo: string, a: Act): void {
  (DOERS[a.kind] as Doer<Act['kind']>)(repo, a);
}

/** opencode's command line as the session gives it: the prompt is the argument after `--`. Returns the exit code. */
export function runStandIn(args: readonly string[], repo = '/repo', taskDir = TASK_DIR): number {
  const prompt = args[args.indexOf('--') + 1] ?? '';
  const read: Reader = (path) => readFileSync(path.startsWith('/') ? path : join(repo, path), 'utf8');
  let session: Plan;
  try {
    session = plan(prompt, read);
  } catch (error) {
    if (!(error instanceof NoPlan)) throw error;
    process.stderr.write(`the stand-in: ${error.message}\n`);
    return UNKNOWN_EXIT;
  }
  session.acts.forEach((a) => {
    act(repo, a);
  });
  if (session.answer !== null) writeFileSync(join(taskDir, 'out', 'answer.json'), session.answer);
  process.stdout.write(`${JSON.stringify({ type: 'text', part: { text: session.last } })}\n`);
  return 0;
}
