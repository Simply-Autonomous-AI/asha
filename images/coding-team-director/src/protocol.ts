// The coding team director's run, in the build notes' order (docs/plans/coding-team.md R13–R17, R20, R21, R27, R33,
// R36; "The protocol, in order"): the allowance sized, the copy-in, the clone, the analyst's profile, the install and
// its snapshot, the baseline with the base's rule files kept, the tester's tests and the check that they fail, the
// coder's sessions with its disputes, the review rounds (runRounds), the last full run of every profiled command, the
// result line, the bundle and the record, the copy-out and the reply. The run is the task's one delivery (the lead's
// call, Answered 38). Every step is a port, injected, so the order and every result line are tested without a
// container; main.ts wires the real ones (ports.ts). The director decides the result from its own record alone:
// recorded exit codes and counted verdicts (R17).

import {
  RECORD_ARCHIVE,
  type CopyInAnswer,
  type CopyOutAnswer,
  type RepoRefusal,
  type TeamCopyOutRequest,
} from '../../../src/shared/repo.js';
import { resultLine, type RunResult } from '../../../src/shared/coding-team-result.js';
import {
  RECORD_LAYOUT,
  teamReplyText,
  type ListedFinding,
  type TeamCommit,
} from '../../../src/shared/coding-team-record.js';
import type { Member, TakenAnswer } from './answers.js';
import type { CommandOfRecord } from './commands.js';
import { ConsultBudgetReached } from './consults.js';
import { coverageFindings, parseCoverage, type CoverageReport } from './coverage.js';
import { checkProfile, type EvidenceReader, type InstallStep, type Profile } from './profile.js';
import {
  checkVerdicts,
  reviewFiles,
  runRounds,
  type Open,
  type RoundsOutcome,
  type RoundsPorts,
  type Session,
} from './rounds.js';
import type { SessionCheck, SessionRules } from './sessions.js';
import type { Snapshot } from './snapshot.js';

/** R27's margin before the director's bound, and the copy-out's allowance: its route's bound and the agent's wait. */
const DEADLINE_MARGIN_MS = 125_000;
const COPY_OUT_ALLOWANCE_MS = 870_000;
/** A step asked and, when refused, re-asked once (R15, R16). */
const ATTEMPTS = 2;
/** The director's `messageTimeoutMs` (R27): 8 h. */
const DIRECTOR_MESSAGE_TIMEOUT_MS = 28_800_000;
/**
 * The deadline after the run's start (R27): the director's bound less a 125,000 ms margin and 870,000 ms for the
 * copy-out, `COPY_OUT_BOUND_MS` (840,000) and the 30,000 the asking agent waits beyond it.
 */
export const RUN_DEADLINE_MS = DIRECTOR_MESSAGE_TIMEOUT_MS - DEADLINE_MARGIN_MS - COPY_OUT_ALLOWANCE_MS;
/** The answer to a second task message in one launch (the Requirements' opening). */
export const SECOND_TASK = 'this run has its task; launch the team again';
/** The coder's sessions at R16's step 3, and the disputes a run may raise (R16). */
const CODER_SESSIONS = 5;
/** The skeptic's words for a dispute (R16). */
const DISPUTE_VERDICTS = ['agreed', 'refused'];
const DISPUTES = 2;
/** The most everything the install leaves in the ignored paths may hold (R36). */
const INSTALLED_MAX_BYTES = 1_073_741_824;
/** R20's bar when the profile gives none: 95 % of lines and 75 % of branches. */
const LINE_BAR = 95;
const BRANCH_BAR = 75;
/** The most characters of a dispute, a reason or a command's output a consult's text carries inline. */
const INLINE_MAX_CHARS = 50_000;
/** The digits of a session record's number: `sessions/001-tester.json`. */
const SEQ_DIGITS = 3;
/** The signal number SIGKILL, for a command's exit when its bound killed it: 128 + 9 (R17's `exit <code>`). */
const KILLED_EXIT = 137;

/** The refusal of a TESTS file that is neither form R16 step 1 takes. */
const NOT_TESTS = 'the TESTS file is not a JSON list of paths, or {tests, testsOnly}';

const isPaths = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((p) => typeof p === 'string');

/** Runs `step` on each item in turn, each awaited before the next; their results in order. */
function inTurn<T, R>(items: readonly T[], step: (item: T, index: number) => Promise<R>): Promise<R[]> {
  return items.reduce<Promise<R[]>>(
    async (done, item, index) => [...(await done), await step(item, index)],
    Promise.resolve([]),
  );
}

/** The profiled commands in their order (R15, R17). */
const COMMAND_KEYS = ['test', 'lint', 'typecheck', 'coverage'] as const;

/** One command of record's run as the director keeps it (R13): its exit and output, and what it left. */
export interface CommandRun {
  readonly key: CommandOfRecord['key'];
  readonly exit: number | null;
  readonly signal: string | null;
  readonly boundHit: boolean;
  /** It left a `.git` or an entry that is no regular file, folder or link (R4): a failed command. */
  readonly failed: boolean;
  /** Everything under /repo passed 16 GiB at its end (R8). */
  readonly overSize: boolean;
  readonly output: string;
}

/** One install stage's answer (R36). */
interface InstallStage {
  readonly exit: number | null;
  readonly ms: number;
  readonly output: string;
  readonly boundHit: boolean;
}

/** The install's answer: the fetch's, and the build's, or null when the fetch did not exit 0 (R36). */
export interface InstallAnswer {
  readonly fetch: InstallStage;
  readonly build: InstallStage | null;
}

/** What the director's run is given: every step it does not do in itself. */
export interface DirectorPorts {
  readonly now: () => number;
  /** R33's sizing `{run: 1}`; false when the channel refused it. */
  readonly sizeAllowance: () => Promise<boolean>;
  readonly copyIn: () => Promise<CopyInAnswer | RepoRefusal>;
  /** R4's clone of the base's branch into /director/git and /repo. */
  readonly clone: (branch: string) => Promise<void>;
  /** One consult of `member` (R12), its answer taken; throws ConsultBudgetReached at the 54th (R33). */
  readonly ask: (member: Member, text: string) => Promise<TakenAnswer>;
  /** The text of an answer's copy in the record (R12). */
  readonly read: (copy: string) => Promise<string>;
  /** A line of a file of /repo, read by lstat (R15's evidence). */
  readonly evidence: EvidenceReader;
  /** A rule file of /repo, read by lstat, or undefined when it is no regular file of at most 1 MiB (R15). */
  readonly ruleFile: (path: string) => Promise<string | undefined>;
  /** R36's install through the daemon's two containers, or the route's refusal of it. */
  readonly install: (step: InstallStep) => Promise<InstallAnswer | RepoRefusal>;
  /** After the install (R36): whether `git status` shows a change, and the bytes the ignored paths hold. */
  readonly installed: () => Promise<{ readonly changed: boolean; readonly bytes: number }>;
  /** R36's snapshot of the ignored paths as they are now, copied to /director/installed/. */
  readonly snapshot: () => Promise<Snapshot>;
  /** R13: one command of record, the ignored paths equalized first and the tree restored after. */
  readonly command: (command: CommandOfRecord) => Promise<CommandRun>;
  /** R14's check after a session and its commit. */
  readonly session: (rules: SessionRules) => Promise<SessionCheck>;
  /** The tree restored to `commit`, or to HEAD when none is given (R13, R20), logged with `reason` (R32). */
  readonly restore: (reason: string, commit?: string) => Promise<void>;
  readonly head: () => Promise<string>;
  readonly diffs: RoundsPorts['diffs'];
  readonly nonce: () => string;
  /** R32: a voided consult logged with its file and both sha256. */
  readonly voided: RoundsPorts['voided'];
  /** The channel's root, /channel (R19). */
  readonly channel: string;
  /** Writes a new file of the record, `name` in R21's names rule (RECORD_LAYOUT). */
  readonly write: (name: string, text: string) => Promise<void>;
  /** Keeps round `round`'s inputs and its log in the record's `rounds/<n>/` (R21). */
  readonly keepRound: (round: number, log: string) => Promise<void>;
  /** `/result/result.bundle` of the base to the branch's tip, when the tip is not the base: whether it made one. */
  readonly bundle: (base: string, branch: string) => Promise<boolean>;
  /** The commits made since the base, oldest first. */
  readonly commits: (base: string) => Promise<readonly TeamCommit[]>;
  /** R21's pack of the record at RECORD_ARCHIVE. */
  readonly pack: () => Promise<void>;
  readonly copyOut: (request: TeamCopyOutRequest) => Promise<CopyOutAnswer | RepoRefusal>;
  /** The run's reply, posted in the task's conversation. */
  readonly reply: (text: string) => Promise<void>;
  /** The longest a member's consult may take, its `messageTimeoutMs` (R27; the lead's call, Answered 39). */
  readonly consultBoundMs: number;
}

/** The run ended with `result` before its last step: thrown, and caught where the run delivers. */
class RunEnded extends Error {
  constructor(readonly result: RunResult) {
    super(resultLine(result));
    this.name = 'RunEnded';
  }
}

const ended = (result: RunResult): never => {
  throw new RunEnded(result);
};
const reason = (r: Extract<RunResult, { kind: 'reason' }>['reason']): RunResult => ({ kind: 'reason', reason: r });

/** At most INLINE_MAX_CHARS of `text`, saying so when it was cut. */
function inline(text: string): string {
  return text.length <= INLINE_MAX_CHARS
    ? text
    : `${text.slice(0, INLINE_MAX_CHARS)}\n[cut at ${String(INLINE_MAX_CHARS)} characters]`;
}

/** A command as R17's line names its exit: the recorded code, or 137 when its bound killed it. */
function exitOf(run: CommandRun): number {
  if (run.exit !== null) return run.exit;
  if (run.boundHit || run.signal === 'SIGKILL') return KILLED_EXIT;
  throw new Error(`the command ${run.key} ended with no exit code and no SIGKILL (signal ${String(run.signal)})`);
}

/** A command of record that passed: exit 0 within its bound, leaving nothing it should not (R13, R4). */
const green = (run: CommandRun): boolean => run.exit === 0 && !run.boundHit && !run.failed;

/** A tester or coder session's end, before or after R14's check. */
type Sat =
  | { readonly kind: 'ok'; readonly answer: TakenAnswer; readonly commit: string | null }
  | { readonly kind: 'failed'; readonly reason: string };

/** The texts the director asks its members with: the task and the facts a member needs, then a refusal's line. */
const reAsked = (refusal: string | null): string[] =>
  refusal === null ? [] : ['', `Your previous answer was refused: ${refusal}. Answer again.`];

/** The director's run of one task. */
class DirectorRun {
  private readonly start: number;
  private profile: Profile | undefined;
  private snapshot: Snapshot | undefined;
  private readonly baseline = new Map<string, CommandRun>();
  private sessionSeq = 0;
  private newTests: readonly string[] = [];
  /** A tests-only answer's reason: the task changes no source, so R16 step 2's failing check is skipped; else null. */
  private testsOnly: string | null = null;
  private rounds: RoundsOutcome | undefined;

  constructor(
    private readonly task: string,
    private readonly ports: DirectorPorts,
  ) {
    this.start = ports.now();
  }

  /** The whole run (R16): its result, then the bundle, the record, the copy-out and the reply. */
  async run(): Promise<void> {
    await this.ports.write(RECORD_LAYOUT.task, this.task);
    if (!(await this.ports.sizeAllowance())) {
      await this.ports.reply(resultLine(reason('the post budget could not be raised')));
      return;
    }
    const copied = await this.ports.copyIn();
    if (!copied.ok) {
      await this.ports.reply(copied.detail === '' ? copied.reason : `${copied.reason}\n${copied.detail}`);
      return;
    }
    await this.ports.clone(copied.branch);
    let result: RunResult;
    try {
      result = await this.work();
    } catch (error) {
      if (error instanceof RunEnded) result = error.result;
      else if (error instanceof ConsultBudgetReached) result = reason('consult budget reached');
      else throw error;
    }
    await this.deliver(result, copied);
  }

  /** R27: ends the run `time budget reached` before a step whose bound is longer than the time left. */
  private inTime(boundMs: number): void {
    if (this.ports.now() + boundMs > this.start + RUN_DEADLINE_MS) ended(reason('time budget reached'));
  }

  private get accepted(): Profile {
    if (this.profile === undefined) throw new Error('the profile is read before it was accepted');
    return this.profile;
  }

  private get installed(): Snapshot {
    if (this.snapshot === undefined) throw new Error('the snapshot is read before it was taken');
    return this.snapshot;
  }

  /** Everything between the clone and the result (R15, R36, R16, R19, R20, R17). */
  private async work(): Promise<RunResult> {
    this.profile = await this.profileStep();
    await this.ports.write(RECORD_LAYOUT.profile, `${JSON.stringify(this.profile, null, 2)}\n`);
    await this.installStep();
    await this.keepRules();
    (await inTurn(this.commands(), (command) => this.runCommand(command))).forEach((run) => {
      this.baseline.set(run.key, run);
    });
    await this.testerStep();
    // A tests-only answer whose tests are green needs no code change: no coder session is asked (R16).
    if (this.testsOnly === null || !green(await this.runCommand(this.testCommand()))) await this.coderStep();
    const rounds = await this.roundsStep();
    if (rounds.kind !== 'converged' && rounds.kind !== 'capped') return rounds;
    // Every command runs once more, in order; the first that is not green decides the line (R17).
    const last = await inTurn(this.commands(), (command) => this.runCommand(command));
    const red = last.find((run) => !green(run));
    return red === undefined ? rounds : { kind: 'command-failed', command: red.key, exit: exitOf(red) };
  }

  /** The profiled commands, in R15's order, each with its argument list and bound held in memory (R13). */
  private commands(): readonly CommandOfRecord[] {
    const { commands } = this.accepted;
    return COMMAND_KEYS.flatMap((key) => {
      const c = commands[key];
      return c === null ? [] : [{ key, argv: c.argv, timeoutMs: c.timeoutMs }];
    });
  }

  /** R13: one command of record within the time left; over 16 GiB ends the run (R8). */
  private async runCommand(command: CommandOfRecord): Promise<CommandRun> {
    this.inTime(command.timeoutMs);
    const run = await this.ports.command(command);
    if (run.overSize) ended(reason('workspace over 16 GiB'));
    return run;
  }

  /** One consult within the time left (R27). */
  private async ask(member: Member, text: string): Promise<TakenAnswer> {
    this.inTime(this.ports.consultBoundMs);
    return this.ports.ask(member, text);
  }

  /**
   * R15: the analyst's profile, checked and re-asked once. A second profile refused ends the run `no test procedure
   * found`; a second session that gave no form, `analyst failed twice`; a BLOCKED, `blocked`.
   */
  private async profileStep(attempt = 1, refusal: string | null = null): Promise<Profile> {
    const answer = await this.ask('analyst', ['Profile the repository in /repo.', ...reAsked(refusal)].join('\n'));
    if (answer.kind === 'blocked') ended({ kind: 'blocked', member: 'analyst', reason: answer.reason });
    let why: string;
    let sessionFailed = false;
    if (answer.kind === 'file') {
      const checked = checkProfile(await this.ports.read(answer.copy), this.ports.evidence);
      if (checked.ok) return checked.profile;
      why = checked.reason;
    } else {
      why = answer.kind === 'failed' ? answer.reason : 'the analyst answers PROFILE or BLOCKED';
      sessionFailed = true;
    }
    if (attempt < ATTEMPTS) return this.profileStep(attempt + 1, why);
    return sessionFailed
      ? ended({ kind: 'failed-twice', member: 'analyst' })
      : ended(reason('no test procedure found'));
  }

  /** R36: the install and its checks when the profile names one, then the snapshot and its manifest kept. */
  private async installStep(): Promise<void> {
    const step = this.accepted.commands.install;
    if (step !== null) {
      this.inTime(step.timeoutMs);
      const answer = await this.ports.install(step);
      // The route's refusal (an input no regular file by lstat, R36): no stage ran; the run's install failed, the
      // refusal kept (the lead's call under the owner's 2026-11-26 instruction, Answered 42).
      if ('reason' in answer) {
        const refused = { reason: answer.reason, detail: answer.detail };
        await this.ports.write(`${RECORD_LAYOUT.install}/refused.json`, `${JSON.stringify(refused)}\n`);
        return ended(reason('install failed'));
      }
      await this.ports.write(`${RECORD_LAYOUT.install}/fetch.json`, `${JSON.stringify(answer.fetch)}\n`);
      if (answer.build !== null)
        await this.ports.write(`${RECORD_LAYOUT.install}/build.json`, `${JSON.stringify(answer.build)}\n`);
      if (answer.fetch.exit !== 0 || answer.build?.exit !== 0) ended(reason('install failed'));
      const after = await this.ports.installed();
      if (after.changed) ended(reason('install wrote outside ignored paths'));
      if (after.bytes > INSTALLED_MAX_BYTES) ended(reason('installed files over 1 GiB'));
    }
    this.snapshot = await this.ports.snapshot();
    await this.ports.write(RECORD_LAYOUT.manifest, `${JSON.stringify(this.snapshot.manifest)}\n`);
  }

  /** R15: the base's copies of the rule files, `rules/<n>.txt`, and their index; a file that is not there is noted. */
  private async keepRules(): Promise<void> {
    const index = await inTurn(this.accepted.rules, async (path, i) => {
      const text = await this.ports.ruleFile(path);
      if (text !== undefined) await this.ports.write(`${RECORD_LAYOUT.rules}/${String(i + 1)}.txt`, text);
      return { n: i + 1, path, kept: text !== undefined };
    });
    await this.ports.write(`${RECORD_LAYOUT.rules}/index.json`, `${JSON.stringify(index)}\n`);
  }

  /** The base's rule files as the rounds give them (R19): those kept, with their texts. */
  private async ruleTexts(): Promise<readonly { readonly path: string; readonly text: string }[]> {
    const texts = await inTurn(this.accepted.rules, (path) => this.ports.ruleFile(path));
    return this.accepted.rules.flatMap((path, i) => {
      const text = texts[i];
      return text === undefined ? [] : [{ path, text }];
    });
  }

  /** The files no session may change, each with why (R14): install inputs, frozen files, evidence, rule files. */
  private protectedPaths(): ReadonlyMap<string, string> {
    const p = this.accepted;
    const out = new Map<string, string>();
    const add = (paths: readonly string[], why: string): void => {
      paths.forEach((path) => {
        if (!out.has(path)) out.set(path, why);
      });
    };
    add(p.commands.install?.inputs ?? [], 'an install input');
    add(p.frozen, 'a file the profile names as frozen');
    const evidence = [p.commands.install, ...COMMAND_KEYS.map((k) => p.commands[k])].flatMap((c) =>
      c === null ? [] : [c.evidence.path],
    );
    add(evidence, "a command's evidence file");
    add(p.rules, 'a repository rule file');
    return out;
  }

  /**
   * One session of the tester or the coder (R12, R14): the consult; a BLOCKED ends the run; a last line that is no
   * form, or an answer `validate` refuses, is a failed session, restored; otherwise R14's check and its commit.
   */
  private async session(
    member: 'tester' | 'coder',
    step: string,
    text: string,
    validate: (answer: TakenAnswer) => Promise<string | undefined>,
  ): Promise<Sat> {
    const answer = await this.ask(member, text);
    if (answer.kind === 'blocked') ended({ kind: 'blocked', member, reason: answer.reason });
    let sat: Sat;
    const invalid = answer.kind === 'failed' ? answer.reason : await validate(answer);
    if (invalid === undefined) {
      const checked = await this.ports.session({
        member,
        step,
        testDirs: this.accepted.testDirs,
        protectedPaths: this.protectedPaths(),
        manifest: this.installed.manifest,
        snapshot: this.installed,
      });
      if (checked.kind === 'over-size') ended(reason('workspace over 16 GiB'));
      sat =
        checked.kind === 'failed'
          ? checked
          : { kind: 'ok', answer, commit: checked.kind === 'committed' ? checked.commit : null };
    } else {
      await this.ports.restore(`the ${member}'s session failed: ${invalid}`);
      sat = { kind: 'failed', reason: invalid };
    }
    this.sessionSeq += 1;
    const name = `${RECORD_LAYOUT.sessions}/${String(this.sessionSeq).padStart(SEQ_DIGITS, '0')}-${member}.json`;
    await this.ports.write(name, `${JSON.stringify({ member, step, ...sat })}\n`);
    return sat;
  }

  /** A session and, when it failed, its one re-ask; a second failure ends the run `<member> failed twice` (R16). */
  private async twice(
    member: 'tester' | 'coder',
    step: string,
    text: (refusal: string | null) => string,
    validate: (answer: TakenAnswer) => Promise<string | undefined>,
  ): Promise<Extract<Sat, { kind: 'ok' }>> {
    const first = await this.session(member, step, text(null), validate);
    if (first.kind === 'ok') return first;
    const second = await this.session(member, step, text(first.reason), validate);
    return second.kind === 'ok' ? second : ended({ kind: 'failed-twice', member });
  }

  /** The facts a tester or coder session is given beside the task: the folders and the test command. */
  private facts(): string[] {
    const p = this.accepted;
    return [
      `the source folders: ${p.sourceDirs.join(', ')}`,
      `the test folders: ${p.testDirs.join(', ')}`,
      `the test command: ${p.commands.test.argv.join(' ')}`,
    ];
  }

  /**
   * The tester's answer at R16's steps 1 and 4: a TESTS file holding a JSON list of paths, which may be empty (R12),
   * or `{tests, testsOnly}`, the list and the reason the task changes no source; kept as the new tests the coder and
   * the test reviewer are told.
   */
  private readonly testsList = async (answer: TakenAnswer): Promise<string | undefined> => {
    const read = await this.readTests(answer);
    if (typeof read === 'string') return read;
    this.newTests = read.tests;
    this.testsOnly = read.testsOnly;
    return undefined;
  };

  /** A TESTS file's list of paths and its tests-only reason, or why the answer is not one. */
  private async readTests(
    answer: TakenAnswer,
  ): Promise<{ readonly tests: readonly string[]; readonly testsOnly: string | null } | string> {
    if (answer.kind !== 'file') return 'the tester answers TESTS or BLOCKED';
    let list: unknown;
    try {
      list = JSON.parse(await this.ports.read(answer.copy));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return 'the TESTS file is not JSON';
    }
    if (isPaths(list)) return { tests: list, testsOnly: null };
    if (typeof list !== 'object' || list === null || Array.isArray(list)) return NOT_TESTS;
    const keys = Object.keys(list).sort((a, b) => a.localeCompare(b));
    const { tests, testsOnly } = list as Record<string, unknown>;
    if (keys.join() !== 'tests,testsOnly' || !isPaths(tests)) return NOT_TESTS;
    if (typeof testsOnly !== 'string' || testsOnly.trim() === '') return "the TESTS file's testsOnly is not a reason";
    return { tests, testsOnly };
  }

  /**
   * R16's steps 1 and 2: the tester's tests; with a list that is not empty and a green baseline, the test command must
   * now fail, else the tester is asked once more and the run ends `the new tests pass before the change`.
   */
  private async testerStep(): Promise<void> {
    const text =
      (note: string | null) =>
      (refusal: string | null): string =>
        [
          'Write tests for the task. The task:',
          this.task,
          '',
          ...this.facts(),
          ...(note === null ? [] : ['', note]),
          ...reAsked(refusal),
        ].join('\n');
    await this.twice('tester', 'tests', text(null), this.testsList);
    if (this.testsOnly !== null) {
      await this.ports.write('notes/tests-only.txt', `tests only: ${this.testsOnly}\n`);
      return;
    }
    if (this.newTests.length === 0) {
      await this.ports.write('notes/no-new-tests.txt', 'no new tests\n');
      return;
    }
    const baseline = this.baseline.get('test');
    if (baseline === undefined || !green(baseline)) {
      await this.ports.write('notes/baseline-red.txt', 'baseline red\n');
      return;
    }
    if (!green(await this.runCommand(this.testCommand()))) return;
    const again = 'The new tests pass before the change: write tests the task’s change must make pass.';
    await this.twice('tester', 'tests', text(again), this.testsList);
    if (green(await this.runCommand(this.testCommand()))) ended(reason('the new tests pass before the change'));
  }

  /** The coder's answer: DONE or a DISPUTE file (R12). */
  private readonly coderForm = (answer: TakenAnswer): Promise<string | undefined> =>
    Promise.resolve(
      answer.kind === 'done' || answer.kind === 'file' ? undefined : 'the coder answers DONE, DISPUTE or BLOCKED',
    );

  /**
   * R16's step 3: the coder changes the code until the director's own run of the test command exits 0, in at most five
   * sessions, a re-ask among them; a failed session and its re-ask end the run `coder failed twice`; a DISPUTE goes to
   * the skeptic (step 4).
   */
  private async coderStep(
    sessions = 0,
    state: { readonly note: string | null; readonly refusal: string | null; readonly disputes: number } = {
      note: null,
      refusal: null,
      disputes: 0,
    },
  ): Promise<void> {
    if (sessions >= CODER_SESSIONS) ended({ kind: 'coder-sessions' });
    const text = [
      'Change the code for the task. The task:',
      this.task,
      '',
      ...this.facts(),
      `the tester's new tests: ${this.newTests.length === 0 ? 'none' : this.newTests.join(', ')}`,
      ...(state.note === null ? [] : ['', state.note]),
      ...reAsked(state.refusal),
    ].join('\n');
    const sat = await this.session('coder', 'code', text, this.coderForm);
    if (sat.kind === 'failed') {
      if (state.refusal !== null) ended({ kind: 'failed-twice', member: 'coder' });
      return this.coderStep(sessions + 1, { ...state, refusal: sat.reason });
    }
    const disputes = state.disputes + (sat.answer.kind === 'file' ? 1 : 0);
    const note = sat.answer.kind === 'file' ? await this.dispute(sat.answer, disputes) : null;
    const run = await this.runCommand(this.testCommand());
    if (green(run)) return undefined;
    const exited = `The test command exited ${String(exitOf(run))}:\n${inline(run.output)}`;
    return this.coderStep(sessions + 1, {
      note: note === null ? exited : `${note}\n${exited}`,
      refusal: null,
      disputes,
    });
  }

  /** The profile's test command (R15 requires one). */
  private testCommand(): CommandOfRecord {
    const { test } = this.accepted.commands;
    return { key: 'test', argv: test.argv, timeoutMs: test.timeoutMs };
  }

  /**
   * R16's step 4: a DISPUTE goes to the skeptic, whose verdict file answers `agreed` or `refused` for `dispute-<n>`,
   * checked and re-asked once; when agreed the tester repairs the test. A third dispute is refused unasked. Returns
   * the note the coder's next session is given.
   */
  private async dispute(answer: Extract<TakenAnswer, { kind: 'file' }>, n: number): Promise<string> {
    if (n > DISPUTES) return `Your dispute was refused: a run raises at most ${String(DISPUTES)} disputes.`;
    const id = `dispute-${String(n)}`;
    const dispute = inline(await this.ports.read(answer.copy));
    const verdict = await this.disputeVerdict(id, dispute);
    if (verdict === 'refused') return `The skeptic refused your dispute ${id}: change the code, not the test.`;
    const repair = (refused: string | null): string =>
      [
        `Repair the test the coder disputed (${id}), as the skeptic agreed. The dispute:`,
        dispute,
        '',
        ...this.facts(),
        ...reAsked(refused),
      ].join('\n');
    await this.twice('tester', 'repair', repair, this.testsList);
    return `The skeptic agreed with your dispute ${id}, and the tester repaired the test.`;
  }

  /** The skeptic's verdict on a dispute, checked and re-asked once; a second failure ends `skeptic failed twice`. */
  private async disputeVerdict(
    id: string,
    dispute: string,
    attempt = 1,
    refusal: string | null = null,
  ): Promise<string> {
    const asked = await this.ask(
      'skeptic',
      [`the coder's dispute: ${id}`, `the ids you answer: ${id}`, 'The dispute:', dispute, ...reAsked(refusal)].join(
        '\n',
      ),
    );
    let why: string;
    if (asked.kind === 'file') {
      const checked = checkVerdicts(await this.ports.read(asked.copy), [id], DISPUTE_VERDICTS);
      if (checked.kind === 'accepted')
        return checked.verdicts.get(id) ?? ended({ kind: 'failed-twice', member: 'skeptic' });
      why = checked.reason;
    } else why = asked.kind === 'failed' ? asked.reason : 'the skeptic answers VERDICTS';
    if (attempt < ATTEMPTS) return this.disputeVerdict(id, dispute, attempt + 1, why);
    return ended({ kind: 'failed-twice', member: 'skeptic' });
  }

  /** R13's measurement of a round's commit: every profiled command, and the director's coverage findings (R20). */
  private async measure(round: number): Promise<{ commit: string; measurements: string; coverage: readonly Open[] }> {
    const commit = await this.ports.head();
    const runs = await inTurn(this.commands(), (command) => this.runCommand(command));
    const measurements = `${JSON.stringify({ commit, commands: runs.map((r) => ({ key: r.key, exit: r.exit, signal: r.signal, boundHit: r.boundHit, failed: r.failed, output: r.output })) }, null, 2)}\n`;
    const cov = this.accepted.commands.coverage;
    const ran = runs.find((r) => r.key === 'coverage');
    const base = this.baseline.get('coverage');
    if (cov === null || ran === undefined || base === undefined) return { commit, measurements, coverage: [] };
    const changed = reviewFiles((await this.ports.diffs(commit, null)).nameStatusZ, this.accepted.sourceDirs);
    const report: CoverageReport = parseCoverage(cov.format, ran.output);
    const coverage = coverageFindings({
      round,
      report,
      baseline: parseCoverage(cov.format, base.output),
      changed,
      bar: { line: cov.lineBar ?? LINE_BAR, branch: cov.branchBar ?? BRANCH_BAR },
    });
    return { commit, measurements, coverage };
  }

  /** The rounds' consult port: one consult within the budgets, the text of the file its answer names (R12, R19). */
  private readonly roundConsult: RoundsPorts['consult'] = async (member, text) => {
    try {
      const answer = await this.ask(member, text);
      if (answer.kind !== 'file')
        return { kind: 'value', value: answer.kind === 'failed' ? answer.reason : `the ${member} gave no file` };
      return { kind: 'value', value: await this.ports.read(answer.copy) };
    } catch (error) {
      if (error instanceof RunEnded) return { kind: 'end', result: error.result };
      if (error instanceof ConsultBudgetReached) return { kind: 'end', result: reason('consult budget reached') };
      throw error;
    }
  };

  /** The rounds' fix port (R20): one session on one file's findings, then the test command; restored when red. */
  private readonly fix: RoundsPorts['fix'] = async (fix: Session, round: number) => {
    try {
      const before = await this.ports.head();
      const ids = fix.findings.map((o) => `${o.workflow}/${o.id}`).join(', ');
      const text = [
        `Fix these findings of round ${String(round)} in ${fix.file}: ${ids}`,
        `the round's folder: ${this.ports.channel}/round-${String(round)}/`,
        "the reviews' answers: findings-code-review.json, findings-unit-tests-review.json",
        ...fix.findings.flatMap((o) => (o.title === undefined ? [] : [`${o.workflow}/${o.id}: ${o.title}`])),
        '',
        ...this.facts(),
      ].join('\n');
      const step = `fix ${fix.findings.map((o) => o.id).join(' ')}`;
      const sat = await this.session(fix.member, step, text, fix.member === 'tester' ? this.anyForm : this.coderForm);
      if (sat.kind === 'failed') return { kind: 'value', value: false };
      if (green(await this.runCommand(this.testCommand()))) return { kind: 'value', value: true };
      await this.ports.restore(`the fix session ${step} left the tests red`, before);
      return { kind: 'value', value: false };
    } catch (error) {
      if (error instanceof RunEnded) return { kind: 'end', result: error.result };
      if (error instanceof ConsultBudgetReached) return { kind: 'end', result: reason('consult budget reached') };
      throw error;
    }
  };

  /** A tester's fix session answers TESTS, checked as any other, its list leaving the new tests as they were (R20). */
  private readonly anyForm = async (answer: TakenAnswer): Promise<string | undefined> => {
    const list = await this.readTests(answer);
    return typeof list === 'string' ? list : undefined;
  };

  /** R19, R20: the review rounds, each kept in the record; their result. */
  private async roundsStep(): Promise<RunResult> {
    // A measurement that ends the run (a bound past the deadline, the tree over 16 GiB) throws RunEnded through
    // runRounds, which ends only on its own RoundsEnded, to the run's catch.
    const outcome = await runRounds(
      {
        channel: this.ports.channel,
        profile: `${JSON.stringify(this.accepted, null, 2)}\n`,
        sourceDirs: this.accepted.sourceDirs,
        testDirs: this.accepted.testDirs,
        rules: await this.ruleTexts(),
        newTests: this.newTests,
        testsOnly: this.testsOnly,
        protectedPaths: [...this.protectedPaths().keys()],
      },
      {
        measure: (round) => this.measure(round),
        diffs: this.ports.diffs,
        nonce: this.ports.nonce,
        consult: this.roundConsult,
        fix: this.fix,
        voided: this.ports.voided,
      },
    );
    this.rounds = outcome;
    await inTurn(outcome.rounds, (log) =>
      this.ports.keepRound(
        log.round,
        `${JSON.stringify({ ...log, digests: Object.fromEntries(log.digests) }, null, 2)}\n`,
      ),
    );
    return outcome.result;
  }

  /** The findings the reply lists (R21): the last round's listed ones and, capped, its open mediums. */
  private listedFindings(): readonly ListedFinding[] {
    const last = this.rounds?.rounds.at(-1);
    const settled = last?.settled;
    if (last === undefined || settled === undefined || settled === null) return [];
    const raw = new Map<string, { title: string; line: number | null; file: string }>();
    last.answers.forEach(([member, text]) => {
      if (member === 'skeptic') return;
      readFindings(text).forEach((f) => raw.set(f.id, f));
    });
    const listed = settled.listed.map((l): ListedFinding => {
      const f = raw.get(l.id);
      return { severity: l.severity, file: f?.file ?? '', line: f?.line ?? null, title: f?.title ?? l.id };
    });
    const mediums = settled.open
      .filter((o) => o.severity === 'medium')
      .map((o): ListedFinding => {
        const f = raw.get(o.id);
        return { severity: 'medium', file: o.row, line: f?.line ?? null, title: o.title ?? f?.title ?? o.id };
      });
    return [...mediums, ...listed];
  }

  /** The run's end (R5, R17, R21): the result line, the bundle, the record, the copy-out and the reply. */
  private async deliver(result: RunResult, copied: CopyInAnswer): Promise<void> {
    const line = resultLine(result);
    await this.ports.write(RECORD_LAYOUT.result, `${line}\n`);
    const bundle = await this.ports.bundle(copied.base, copied.branch);
    const commits = await this.ports.commits(copied.base);
    await this.ports.pack();
    const answer = await this.ports.copyOut({ bundle, result: line, record: RECORD_ARCHIVE });
    const refused = answer.ok ? undefined : refusedLine(answer.reason);
    await this.ports.reply(
      teamReplyText({
        result: refused ?? line,
        commits,
        outcome: answer.ok ? answer.outcome : null,
        findings: this.listedFindings(),
        record: answer.record ?? null,
      }),
    );
  }
}

/** The reply's line for a refused copy-out (R17): the daemon's team refusal is already worded so. */
function refusedLine(why: string): string {
  return why.startsWith('not accepted: ') ? why : `not accepted: copy-out refused: ${why}`;
}

/** A reviewer's answer read leniently for the reply: each finding's id, title, line and file, when it has them. */
function readFindings(text: string): readonly { id: string; title: string; line: number | null; file: string }[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  const findings = (value as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(findings)) return [];
  return findings.flatMap((f: unknown) => {
    const o = f as Record<string, unknown> | null;
    if (o === null || typeof o !== 'object' || typeof o['id'] !== 'string') return [];
    return [
      {
        id: o['id'],
        title: typeof o['title'] === 'string' ? o['title'] : o['id'],
        line: typeof o['line'] === 'number' && Number.isInteger(o['line']) && o['line'] > 0 ? o['line'] : null,
        file: typeof o['row'] === 'string' ? o['row'] : '',
      },
    ];
  });
}

/** Runs one task as the director's run (R16), through `ports`. */
export async function runDirector(task: string, ports: DirectorPorts): Promise<void> {
  await new DirectorRun(task, ports).run();
}
