// The CLI's questions answered at a real terminal, in a process of its own (tests/helpers/cli-process-child.ts): each
// command that asks two or more questions in a row reads every answer, and the process exits on its own after the last,
// its standard input still open. The owner's `--cloud channels on` on the studio, 2026-12-01: after Enter at the
// agreement it printed the second question and ended at once with `Warning: Detected unsettled top-level await`, since
// the first question's read had destroyed stdin. Asked again for what already holds, each says so and asks nothing.
//
// script(1) gives the command a terminal; on macOS it refuses a socket for stdin or stdout, which Node's stdio pipes
// are, so `cat` on each side turns them into pipes (as tests/eval/hello-world.eval.test.ts does). Only the cloud is
// fake (the child's FakeCloud, mint and thumbnailer notice); the home is a temporary ASHA_HOME.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const CHILD = join(ROOT, 'tests', 'helpers', 'cli-process-child.ts');
const REGISTER = join(ROOT, 'tools', 'demos', 'register.mjs');
/** The longest a step may wait for its text: a cold start of the child under a loaded Mac took about 3 s (2026-12-01). */
const STEP_MS = 30_000;
/** One whole run's bound: every step's, with room. */
const RUN_MS = 120_000;

const AGREE_CHANNELS = 'Press Enter to agree and bind, or Ctrl-C to stop.';
const RAISE_ON = 'If this is your own account, press Enter to let its browser read and write';
const AGREE_FILES = 'Press Enter to agree, or type no and press Enter to go on without storing files.';
const NOTICE = 'Type yes to agree to these licences and switch file storage on: ';
const LOGIN_LAST = 'Bound to testuser2. If this is your own account: turn on all Cloud Connect features? [Y/n]';

/** A question's text, then what is typed at it. */
type Step = readonly [awaited: string, typed: string];

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function newHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'asha-prompts-process-'));
  homes.push(home);
  return home;
}

/**
 * Runs the child's `scenario` under script(1)'s terminal in `home`, typing each step's answer once its question is
 * shown, then waits, standard input still open, for the child to exit by itself: its exit code and all it printed.
 */
async function atTerminal(
  home: string,
  scenario: readonly string[],
  steps: readonly Step[],
): Promise<{ readonly code: number; readonly out: string }> {
  const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;
  const command = [
    process.execPath,
    '--experimental-transform-types',
    '--disable-warning=ExperimentalWarning',
    '--import',
    REGISTER,
    CHILD,
    ...scenario,
  ]
    .map(quote)
    .join(' ');
  const inner = `${command}; echo "exit=$?"`;
  // BSD script(1) (macOS) takes the command after the transcript file; util-linux's takes it with -c, before.
  const terminal =
    process.platform === 'darwin'
      ? `script -q /dev/null /bin/sh -c ${quote(inner)}`
      : `script -q -e -c ${quote(inner)} /dev/null`;
  // Only what the child needs of this environment: no ASHA_*, SSH_* or other variable of the machine reaches it.
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir(), ASHA_HOME: home };
  const child = spawn('/bin/sh', ['-c', `cat | ${terminal} | cat`], {
    cwd: ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  const changed: (() => void)[] = [];
  const take = (chunk: Buffer): void => {
    out += chunk.toString();
    changed.splice(0).forEach((wake) => {
      wake();
    });
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      resolve();
    });
  });
  /** Resolves at the next output, or after `ms`. */
  const nextOutput = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      changed.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  /** Waits until the output after `from` holds `text`; fails naming it, and what was printed, at `deadline`. */
  const shown = async (text: string, from: number, deadline = Date.now() + STEP_MS): Promise<number> => {
    const at = out.indexOf(text, from);
    if (at >= 0) return at + text.length;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`not shown within ${String(STEP_MS)} ms: ${JSON.stringify(text)}; printed:\n${out}`);
    await nextOutput(left);
    return shown(text, from, deadline);
  };
  try {
    // Each answer typed only once its question is shown, one after another.
    const from = await steps.reduce(async (previous: Promise<number>, [awaited, typed]) => {
      const after = await shown(awaited, await previous);
      child.stdin.write(`${typed}\n`);
      return after;
    }, Promise.resolve(0));
    // The child must end by itself: its stdin, the terminal, stays open until it has. The shell's `echo "exit=$?"`
    // line ends with its newline, so its digits are whole once that is shown.
    const ended = await shown('exit=', from);
    await shown('\n', ended);
    // That line: matches "exit=0\r\n" and "exit=13\n", taking the digits; rejects "exit=\n".
    const exit = /exit=(\d+)\r?\n/.exec(out.slice(from));
    if (exit === null) throw new Error(`no exit code after "exit=": ${out}`);
    return { code: Number(exit[1]), out: out.replaceAll('\r\n', '\n') };
  } finally {
    child.stdin.end();
    child.kill();
    await closed;
  }
}

describe('two or more questions in a row, at a real terminal, in a process of its own', () => {
  it(
    '--cloud channels on: the agreement, then the account, both read; the process exits 0 by itself; asked again, already on',
    async () => {
      const home = await newHome();
      const first = await atTerminal(
        home,
        ['channels', 'on'],
        [
          [AGREE_CHANNELS, ''],
          [RAISE_ON, ''],
        ],
      );
      expect({ code: first.code, unsettled: first.out.includes('unsettled top-level await') }).toEqual({
        code: 0,
        unsettled: false,
      });
      expect(first.out).toContain("Channels are on for this server: its account's browser can read and write them.\n");
      const stored = JSON.parse(await readFile(join(home, 'cloud', 'channels.json'), 'utf8')) as { mode: string };
      expect(stored.mode).toBe('on');
      const again = await atTerminal(home, ['channels', 'on'], []);
      expect({ code: again.code, asked: again.out.includes(AGREE_CHANNELS) || again.out.includes(RAISE_ON) }).toEqual({
        code: 0,
        asked: false,
      });
      expect(again.out).toContain('✓ channels already on\n');
    },
    RUN_MS,
  );

  it(
    '--cloud artifacts on: the files text, then the notice, both read; exits 0 by itself; asked again, already on',
    async () => {
      const home = await newHome();
      const first = await atTerminal(
        home,
        ['artifacts', 'on'],
        [
          [AGREE_FILES, ''],
          [NOTICE, 'yes'],
        ],
      );
      expect(first.code).toBe(0);
      expect(first.out).toContain('File storage is on for this server');
      const again = await atTerminal(home, ['artifacts', 'on'], []);
      expect({ code: again.code, asked: again.out.includes(AGREE_FILES) }).toEqual({ code: 0, asked: false });
      expect(again.out).toContain('✓ file storage already on\n');
    },
    RUN_MS,
  );

  it(
    '--login: the agreement, the files text, the notice and the account, all four read; exits 0 by itself; again, already bound',
    async () => {
      const home = await newHome();
      const first = await atTerminal(
        home,
        ['login'],
        [
          [AGREE_CHANNELS, ''],
          [AGREE_FILES, ''],
          [NOTICE, 'yes'],
          [LOGIN_LAST, ''],
        ],
      );
      expect(first.code).toBe(0);
      expect(first.out).toContain("testuser2's browser can now read and write this server's channels.");
      const again = await atTerminal(home, ['login'], []);
      expect({ code: again.code, asked: again.out.includes(AGREE_CHANNELS) }).toEqual({ code: 0, asked: false });
      expect(again.out).toContain(
        '✓ already bound to testuser2. To bind another account: asha --logout, then asha --login.\n',
      );
    },
    RUN_MS,
  );
});
