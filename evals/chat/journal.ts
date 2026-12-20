// The comparison's journal (docs/plans/chat.md 6.2; R87, R176; PRINCIPLES 13): one file, `answers.jsonl`, in which each answer
// of the run is written down the moment it is finished, so that a run that is stopped (a kill, a crash, the machine) goes on
// from where it was when it is started again with the same commit, and loses at most the answer in flight.
//
// The first line is the header: the commit, whether the tree was dirty and a digest of its diff, and the digests of the three
// files the answers are judged by (the bars, the cases, the corpus). Every other line is an answer (a model, a case, a seed,
// the try it was, the saved reply and what the runner measured) or a model that was not measured. A journal is opened only for
// the run that made it: another commit, another tree or other bars is refused by name, a line stamped by another commit is
// refused when read and when written, and a result written by another commit is never counted. A kill can cut the last write:
// that torn line, and only that one, is dropped (and said); any other line that does not read is an error. One writer at a
// time, by the pid lock the daemon takes.
//
// An answer the runner voided (its own fault, not the model's) stands until a rerun answers; at most MAX_ATTEMPTS tries are
// made, but for the voids a death of the model's server ended: they are forgiven (answersAfterDeaths), the server's doing and
// not the answer's. What is still to play is every case of every seed not yet answered, the first seed of every case before the second of
// any, so that a run cut short leaves whole cases, never half a case (R87: cut runs, never cases).

import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import type { Logger } from '../../src/daemon/log.js';
import { acquirePidLock } from '../../src/daemon/process/pid-lock.js';
import type { Run } from './score.js';

/** The journal's file name inside a run's folder. */
export const JOURNAL_FILE = 'answers.jsonl';
/** The lock file of the writer, in the same folder. */
const LOCK_FILE = 'answers.lock';
/** The most times one case of one seed is played when the runner voids it: the first try and two reruns. */
export const MAX_ATTEMPTS = 3;
const SCHEMA = 1;
const FIRST_LINE = 1;
const NEWLINE = 0x0a;

/** The three files the answers are judged by, as digests. */
export interface Hashes {
  readonly thresholds: string;
  readonly cases: string;
  readonly corpus: string;
}

/** What a run says it is, and what a journal must say it was made by before it is carried on. */
export interface Expected {
  readonly commit: string;
  readonly dirty: boolean;
  /** The digest of the tree's diff against the commit and its untracked files: all zeros for a clean tree. */
  readonly diffSha256: string;
  readonly hashes: Hashes;
}

/** The journal's first line. */
export interface Header extends Expected {
  readonly kind: 'header';
  readonly schema: typeof SCHEMA;
  readonly startedAt: string;
}

/** One answer played, with the try it was (1 to MAX_ATTEMPTS). */
export interface Answer {
  readonly kind: 'answer';
  readonly commit: string;
  readonly model: string;
  /** The case's id. */
  readonly id: string;
  readonly seed: number;
  readonly attempt: number;
  /** Wall time of the whole answer, for the pace of the run. */
  readonly wallMs: number;
  /** The digest of the first request body the model server was sent for this answer; null when none was sent. */
  readonly requestSha256: string | null;
  readonly run: Run;
}

/** Why a model has no answers of its own to count: the scheduler refused it, its server did not start, or it stopped answering. */
export type Why = 'refused' | 'failed-to-start' | 'died';
const WHYS: readonly Why[] = ['refused', 'failed-to-start', 'died'];

/** A model that is not measured, with the words it was told in; `why` is absent in a line written before it was said. */
export interface NotLoaded {
  readonly kind: 'did-not-load';
  readonly commit: string;
  readonly model: string;
  readonly words: string;
  readonly at: string;
  readonly why?: Why;
}

export type Line = Answer | NotLoaded;

/** The journal is of another run: another commit, another tree, other bars, or a line another commit wrote. */
export class JournalOfAnotherRun extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'JournalOfAnotherRun';
  }
}

/** A line of the journal that does not read, with its number. */
class JournalUnreadable extends Error {
  constructor(line: number, detail: string) {
    super(`${JOURNAL_FILE} line ${String(line)}: ${detail}`);
    this.name = 'JournalUnreadable';
  }
}

export interface JournalIo {
  readonly isAlive: (pid: number) => boolean;
  /** Where a note goes (a torn line dropped, a dead writer's lock taken). */
  readonly say: (line: string) => void;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** How a line of the journal is told of a field that is missing or wrong. */
function need(line: number, ok: boolean, what: string): void {
  if (!ok) throw new JournalUnreadable(line, what);
}

/** Checks the header against what this run is, naming each field that differs. */
function checkHeader(value: unknown, expected: Expected): Header {
  need(FIRST_LINE, isObject(value) && value['kind'] === 'header', 'the first line is not the header');
  const header = value as Omit<Header, 'schema'> & { readonly schema: number };
  need(FIRST_LINE, header.schema === SCHEMA, `the schema is ${String(header.schema)}, not ${String(SCHEMA)}`);
  const hashes: Partial<Hashes> = isObject(header.hashes) ? header.hashes : {};
  const differ = [
    ['commit', header.commit, expected.commit],
    ['dirty', header.dirty, expected.dirty],
    ['diffSha256', header.diffSha256, expected.diffSha256],
    ['thresholds', hashes.thresholds, expected.hashes.thresholds],
    ['cases', hashes.cases, expected.hashes.cases],
    ['corpus', hashes.corpus, expected.hashes.corpus],
  ].filter(([, had, now]) => had !== now);
  if (differ.length > 0)
    throw new JournalOfAnotherRun(
      `${JOURNAL_FILE} was made by another run: ${differ
        .map(([field, had, now]) => `${String(field)} was ${String(had)}, this run's is ${String(now)}`)
        .join('; ')}`,
    );
  return header as Header;
}

/** Reads one answer or one refusal-to-load line, checked, as the line `n`. */
function lineOf(value: unknown, n: number, commit: string): Line {
  need(n, isObject(value), 'is not an object');
  const object = value as Readonly<Record<string, unknown>>;
  need(n, object['kind'] === 'answer' || object['kind'] === 'did-not-load', `has the kind "${String(object['kind'])}"`);
  if (object['commit'] !== commit)
    throw new JournalOfAnotherRun(
      `${JOURNAL_FILE} line ${String(n)} was written by commit ${String(object['commit'])}, this run is ${commit}`,
    );
  need(n, text(object['model']), 'has no model');
  if (object['kind'] === 'did-not-load') {
    need(n, text(object['words']) && text(object['at']), 'is a model that did not load with no words or no time');
    need(
      n,
      object['why'] === undefined || WHYS.includes(object['why'] as Why),
      `says why in words it does not know: "${String(object['why'])}"`,
    );
    return object as unknown as NotLoaded;
  }
  need(n, text(object['id']) && whole(object['seed']), 'is an answer with no case or no seed');
  need(n, whole(object['attempt']) && object['attempt'] >= 1, 'is an answer with no try number');
  need(n, whole(object['wallMs']), 'is an answer with no wall time');
  need(n, object['requestSha256'] === null || text(object['requestSha256']), 'has a request digest that is no text');
  const run = object['run'];
  need(n, isObject(run) && Array.isArray(run['parts']) && text(run['state']), 'is an answer with no run');
  need(
    n,
    (run as Readonly<Record<string, unknown>>)['seed'] === object['seed'],
    "is an answer whose run's seed is another",
  );
  return object as unknown as Answer;
}

/** The complete lines of the file, and how many bytes they take; what follows the last line feed is torn. */
function completeLines(bytes: Buffer): { readonly lines: string[]; readonly kept: number; readonly torn: number } {
  const kept = bytes.lastIndexOf(NEWLINE) + 1;
  return {
    lines: bytes
      .subarray(0, kept)
      .toString('utf8')
      .split('\n')
      .filter((l) => l !== ''),
    kept,
    torn: bytes.length - kept,
  };
}

function parsed(line: string, n: number): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    throw new JournalUnreadable(n, `is not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
}

/**
 * A finished journal, read and nothing more: a promoted copy (`results/<commit>/answers.jsonl`), which no run writes to
 * again, so it takes no lock, compares its header with no run, and drops no line: a torn last line or a line another
 * commit wrote is an error, as any line that does not read is. What `rescore.ts` scores again.
 */
export function journalOf(bytes: Buffer): { readonly header: Header; readonly lines: readonly Line[] } {
  const { lines, torn } = completeLines(bytes);
  if (torn > 0) throw new JournalUnreadable(lines.length + 1, `is torn: ${String(torn)} bytes with no line feed`);
  const [first, ...rest] = lines;
  if (first === undefined) throw new JournalUnreadable(FIRST_LINE, 'is missing: the journal is empty');
  const value = parsed(first, FIRST_LINE);
  need(FIRST_LINE, isObject(value) && value['kind'] === 'header', 'the first line is not the header');
  const own = value as Header;
  const hashes: unknown = own.hashes;
  need(
    FIRST_LINE,
    text(own.commit) && isObject(hashes) && ['thresholds', 'cases', 'corpus'].every((k) => text(hashes[k])),
    'the header names no commit, or not the digests of the bars, the cases and the corpus',
  );
  const header = checkHeader(value, own);
  return {
    header,
    lines: rest.map((line, i) => lineOf(parsed(line, i + FIRST_LINE + 1), i + FIRST_LINE + 1, header.commit)),
  };
}

export class Journal {
  readonly #fd: number;
  readonly #header: Header;
  readonly #lines: Line[];
  readonly #release: () => Promise<void>;
  #closed = false;

  private constructor(fd: number, header: Header, lines: Line[], release: () => Promise<void>) {
    this.#fd = fd;
    this.#header = header;
    this.#lines = lines;
    this.#release = release;
  }

  /**
   * Opens the run's journal in `folder`: a new one with its header written, or the one a stopped run left, read and checked
   * against `expected`. Throws LockHeld when another process is writing it, JournalOfAnotherRun when it was made by
   * another commit, tree or bars, and an error naming the line of any line that does not read but a torn last one.
   */
  static async open(folder: string, expected: Expected, io: JournalIo): Promise<Journal> {
    mkdirSync(folder, { recursive: true });
    const logger: Logger = {
      info: (event) => {
        io.say(event);
      },
      warn: (event, fields) => {
        io.say(`${event} ${JSON.stringify(fields ?? {})}`);
      },
      error: (event) => {
        io.say(event);
      },
    };
    const release = await acquirePidLock({
      file: join(folder, LOCK_FILE),
      pid: process.pid,
      isAlive: io.isAlive,
      logger,
    });
    const file = join(folder, JOURNAL_FILE);
    const fd = openSync(file, 'a+');
    try {
      return Journal.#read(fd, file, expected, io, release);
    } catch (error) {
      closeSync(fd);
      await release();
      throw error;
    }
  }

  static #read(fd: number, file: string, expected: Expected, io: JournalIo, release: () => Promise<void>): Journal {
    const { lines, kept, torn } = completeLines(readFileSync(file));
    if (lines.length === 0) {
      // A new journal, or one cut inside its header: both are begun again.
      ftruncateSync(fd, 0);
      const header: Header = { kind: 'header', schema: SCHEMA, ...expected, startedAt: new Date().toISOString() };
      writeSync(fd, `${JSON.stringify(header)}\n`);
      fsyncSync(fd);
      return new Journal(fd, header, [], release);
    }
    const [first = '', ...rest] = lines;
    const header = checkHeader(parsed(first, FIRST_LINE), expected);
    const read = rest.map((line, i) => lineOf(parsed(line, i + FIRST_LINE + 1), i + FIRST_LINE + 1, expected.commit));
    if (torn > 0) {
      ftruncateSync(fd, kept);
      fsyncSync(fd);
      io.say(
        `${JOURNAL_FILE}: dropped a torn last line of ${String(torn)} bytes, the write a stop cut; its answer is played again`,
      );
    }
    return new Journal(fd, header, read, release);
  }

  /** Every answer written so far, in the order they were written. */
  answers(): readonly Answer[] {
    return this.#lines.filter((line): line is Answer => line.kind === 'answer');
  }

  /** Every line written so far, answers and failures together, in the order they were written. */
  lines(): readonly Line[] {
    return [...this.#lines];
  }

  /** Every model that was not measured (refused, not started, stopped answering), in the order it was told. */
  notLoaded(): readonly NotLoaded[] {
    return this.#lines.filter((line): line is NotLoaded => line.kind === 'did-not-load');
  }

  /** Writes one line, and has it on disk before it returns. A line of another commit is refused. */
  append(line: Line): void {
    if (this.#closed) throw new Error(`${JOURNAL_FILE} is closed`);
    if (line.commit !== this.#header.commit)
      throw new JournalOfAnotherRun(
        `a line of commit ${line.commit} is not written to the journal of commit ${this.#header.commit}`,
      );
    writeSync(this.#fd, `${JSON.stringify(line)}\n`);
    fsyncSync(this.#fd);
    this.#lines.push(line);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#fd);
    await this.#release();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The standing of each case and seed, and what is still to play.
// ---------------------------------------------------------------------------------------------------------------

/** One case of one seed of one model, as the journal stands: its answer, the tries made, and whether it is still void. */
export interface Standing {
  /** The last answer that is not void, or, while none is, the last one. */
  readonly last: Answer;
  readonly attempts: number;
  readonly voided: boolean;
}

/** The key of a case and a seed, in the form the tally names them. */
export const keyOf = (id: string, seed: number): string => `${id} seed ${String(seed)}`;

const isVoid = (answer: Answer): boolean => answer.run.fault !== undefined;

/** The answer that stands after `a`: `a` itself when it is not void, else the good one before it, if there was one. */
function goodAfter(a: Answer, was: Standing | undefined): Answer | undefined {
  if (!isVoid(a)) return a;
  return was?.voided === false ? was.last : undefined;
}

/** The standing of every case and seed `model` has an answer for: a voided answer is replaced by its rerun, never counted beside it. */
export function standing(answers: readonly Answer[], model: string): Map<string, Standing> {
  return answers
    .filter((a) => a.model === model)
    .reduce((map, a) => {
      const key = keyOf(a.id, a.seed);
      const was = map.get(key);
      const good = goodAfter(a, was);
      return map.set(key, { last: good ?? a, attempts: (was?.attempts ?? 0) + 1, voided: good === undefined });
    }, new Map<string, Standing>());
}

/**
 * The answers of `model` as its standing is made of them: those written, but for the void ones a death of its server ended.
 * A model whose server stopped answering is told in a `died` line right after the voids that were the server's doing, not
 * the answers'; they are forgiven, so that a run started again plays those answers afresh. A void that a good answer
 * followed was another matter and stands, as does every void of a model whose server did not die.
 */
export function answersAfterDeaths(lines: readonly Line[], model: string): Answer[] {
  return lines
    .filter((line) => line.model === model)
    .reduce<Answer[]>((kept, line) => {
      if (line.kind === 'answer') return [...kept, line];
      if (line.why !== 'died') return kept;
      return kept.slice(0, kept.findLastIndex((a) => !isVoid(a)) + 1);
    }, []);
}

/** The cases and seeds still to play, in the order to play them: seed by seed, each over every case in the file's order. */
export function stillToPlay(
  held: ReadonlyMap<string, Standing>,
  cases: readonly string[],
  seeds: readonly number[],
): { readonly id: string; readonly seed: number }[] {
  const owed = (id: string, seed: number): boolean => {
    const s = held.get(keyOf(id, seed));
    return s === undefined || (s.voided && s.attempts < MAX_ATTEMPTS);
  };
  return seeds.flatMap((seed) => cases.filter((id) => owed(id, seed)).map((id) => ({ id, seed })));
}
