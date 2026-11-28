// `node --experimental-strip-types tools/studio/memory-free.mts <GiB needed>` (docs/plans/model-builds.md R20): the
// memory check every step-8 studio step and the studio test make first. The machine's memory (`hw.memsize`, as
// os.totalmem() reads it) less the sum of every process's resident size (`ps -axo rss=`) must be at least the need —
// the entry's `serve.residentPeakGiB`, 400 while it is unmeasured. It prints one line and exits 0 when it is, and
// prints `insufficient resources: needs <n> GiB, <m> GiB free` and exits 5 when it is not; it never waits and never
// makes room. A listing that fails or passes its bound is exit 1, a usage error exit 2. The decision is
// memoryVerdict's, pure and unit-tested (tests/unit/studio-memory.test.ts, A22).

import { execFileSync } from 'node:child_process';
import { totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';

const GIB = 1024 ** 3;
const KIB = 1024;
/** One `ps` listing of every process. */
const PS_TIMEOUT_MS = 30_000;
/** The exit status of a refusal, as lock.sh reads it. */
const EXIT_INSUFFICIENT = 5;
const EXIT_USAGE = 2;

/** What the check reads: the machine's memory in bytes and each process's resident size in KiB. */
interface MemoryReading {
  readonly memBytes: number;
  readonly rssKiB: readonly number[];
}

/** The check's answer and the one line it prints. */
interface MemoryVerdict {
  readonly ok: boolean;
  readonly needGiB: number;
  /** The memory free by R20's rule, in GiB, rounded down to one decimal. */
  readonly freeGiB: number;
  readonly line: string;
}

/** R20: admitted when the memory less every resident size is at least the need; the free figure rounded down. */
export function memoryVerdict(reading: MemoryReading, needGiB: number): MemoryVerdict {
  if (!Number.isFinite(needGiB) || needGiB <= 0)
    throw new Error(`the memory needed must be a positive number of GiB, not ${String(needGiB)}`);
  const residentBytes = reading.rssKiB.reduce((sum, kib) => sum + kib * KIB, 0);
  const freeBytes = reading.memBytes - residentBytes;
  const freeGiB = Math.floor((freeBytes / GIB) * 10) / 10;
  const ok = freeBytes >= needGiB * GIB;
  const figures = `needs ${String(needGiB)} GiB, ${String(freeGiB)} GiB free`;
  return { ok, needGiB, freeGiB, line: ok ? `enough memory: ${figures}` : `insufficient resources: ${figures}` };
}

/** `ps -axo rss=`'s output: one whole number of KiB a line; anything else is refused, naming the line. */
export function parseRss(text: string): number[] {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error('ps -axo rss= printed no process');
  return lines.map((line) => {
    // A whole number of KiB: matches "52428800", not "12x" or "1.5".
    if (!/^\d+$/.test(line)) throw new Error(`ps -axo rss= printed a line that is not a whole number: "${line}"`);
    return Number(line);
  });
}

/** This machine's reading, now. */
function readMemory(): MemoryReading {
  const listing = execFileSync('/bin/ps', ['-axo', 'rss='], { encoding: 'utf8', timeout: PS_TIMEOUT_MS });
  return { memBytes: totalmem(), rssKiB: parseRss(listing) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [needArg] = process.argv.slice(2);
  if (needArg === undefined) {
    process.stderr.write('usage: memory-free.mts <GiB needed>\n');
    process.exit(EXIT_USAGE);
  }
  const verdict = memoryVerdict(readMemory(), Number(needArg));
  process.stdout.write(`${verdict.line}\n`);
  process.exit(verdict.ok ? 0 : EXIT_INSUFFICIENT);
}
