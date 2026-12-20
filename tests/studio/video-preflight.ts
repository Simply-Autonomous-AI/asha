// The studio's memory, before and after a Video Generation run (docs/plans/archive/video-generation.md R22, R23): the video
// pack's host environment needs its `memoryGiB` beside the team's one chat model, and the studio's other tenant — the
// DeepSeek server, a llama-server not this harness's — can hold most of the machine. So a studio file first records
// `vm_stat` and every llama-server not its own — its pid, resident size, `--port`, weights' file name and whether it is
// permitted, never its command line, which names another project's home folder and the project (2111e78a's D4 record
// carried the tenant's, and was rewritten) — and
// refuses to start, naming the servers and the owner's action, when one is up that is neither the permanent tenant
// (the only server on port 28181) nor a Pico eval server (a `-m`/`--model` argument under a `pico-v<n>` folder) — matched by process, as
// P1's guard.sh does, never by size: an mmap'd server's resident size falls while it stays up (the DeepSeek tenant's
// read 3 GB, then 14 MB, 1cb27dfc) — or when what is left is below the pack's need. It stops, signals or reconfigures
// nothing. What is left is the launch's own budget (src/daemon/modules/ladder.ts `ladderBudgetGiB`: this machine less
// the system's 4 GiB, colima's allocation and the team's chat models) less what the permitted servers hold resident —
// Appendix B's arithmetic, with their measured share in place of its estimate. `memory_pressure` is not read: it counts
// a mapped model's weights as free (the studio, 2026-11-15). Every server's pid, size and command come from one `ps`
// read, so none is counted without its size; the command is read where it is read and dropped.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';

import { VM_SIZE_SETS, hostMachine } from '../../src/daemon/container-runtime/vm.js';
import { serializeError, type Logger } from '../../src/daemon/log.js';
import { packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import { ladderBudgetGiB, type MemoryContributor } from '../../src/daemon/modules/ladder.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import { present } from '../../src/shared/assert-present.js';
import { REPO, foreignLlamaServers, serverArgsNamed, serverArgsOf, type ServerArgs } from '../agents/support.js';
import { ensureAshaVm } from '../helpers/asha-vm.js';

/** What a foreign server's command line yields to the record: its port and weights' file name, and whether a video run
 * may share the studio with it (PERMITTED, tested on the command while it is in hand). */
export interface ForeignServerArgs extends ServerArgs {
  readonly permitted: boolean;
}

/** A llama-server this run's daemon did not start, as recorded: its pid and resident GiB, with its command line's
 * port, weights and permission — never the command line. */
export interface ForeignServer extends ForeignServerArgs {
  readonly pid: number;
  readonly residentGiB: number;
}

/** The host's memory at one moment, as the run records it. */
export interface HostMemory {
  readonly at: string;
  /** `vm_stat`'s output, whole. */
  readonly vmStat: string;
  readonly foreign: readonly ForeignServer[];
}

/** A host command's output: the host itself in a studio file, a fake in the unit tests. */
export type HostRead = (command: string, args: readonly string[]) => string;

/** `ps`'s rss is in KiB; two decimals, as the catalogue's measurements are read. */
const KIB_PER_GIB = 1_048_576;
const HUNDREDTHS = 100;
/** Each host command's bound. */
const COMMAND_MS = 10_000;

/** The head of one `ps -Ao pid=,rss=,args=` line, its command after it: matches " 123 4567 /bin/llama-server" (pid 123,
 * 4567 KiB); rejects "123 /bin/llama-server" and "pid rss args". Tester:
 * https://regex101.com/?regex=%5E%5Cs*(%5Cd%2B)%5Cs%2B(%5Cd%2B)%5Cs%2B&testString=%20123%204567%20%2Fbin%2Fllama-server%0A123%20%2Fbin%2Fllama-server%0Apid%20rss%20args&flags=m */
const PS_HEAD = /^\s*(\d+)\s+(\d+)\s+/;
/** A llama-server binary as a command's first word: matches "/opt/bin/llama-server" and "llama-server"; rejects
 * "llama-server-wrapper". Tester: https://regex101.com/?regex=(%5E%7C%5C%2F)llama-server%24&testString=%2Fopt%2Fbin%2Fllama-server%0Allama-server-wrapper */
const LLAMA_SERVER = /(^|\/)llama-server$/;
/** The servers a video run may share the studio with (P1's guard.sh): the permanent tenant, the only one on port 28181,
 * and the Pico project's eval servers, whose model argument (`-m` or `--model`) is under a `pico-v<n>` folder — the
 * argument, so a `pico-v<n>` elsewhere in a command (a log path, an alias) permits nothing. Matches "--port 28181",
 * "--port 28181 -c 4096", "-m /m/pico-v3/x.gguf" and "--model /m/pico-v12/x.gguf"; rejects "--port 281810",
 * "-m /m/pico/x.gguf" and "--log-file /l/pico-v3/x -m d.gguf". Tester:
 * https://regex101.com/?regex=--port%2028181(%20%7C%24)%7C(%5E%7C%20)(-m%7C--model)%20%5CS*%5C%2Fpico-v%5Cd&testString=--port%2028181%0A--port%2028181%20-c%204096%0A-m%20%2Fm%2Fpico-v3%2Fx.gguf%0A--model%20%2Fm%2Fpico-v12%2Fx.gguf%0A--port%20281810%0A-m%20%2Fm%2Fpico%2Fx.gguf%0A--log-file%20%2Fl%2Fpico-v3%2Fx%20-m%20d.gguf */
const PERMITTED = /--port 28181( |$)|(^| )(-m|--model) \S*\/pico-v\d/;

/** A foreign server's command line, read into what the record keeps: its port, weights' file name and PERMITTED. */
export function foreignServerOf(command: string): ForeignServerArgs {
  return { ...serverArgsOf(command), permitted: PERMITTED.test(command) };
}

/** Every llama-server in one `ps -Ao pid=,rss=,args=` read: its pid, resident KiB and command line. */
export function llamaServersOf(
  ps: string,
): { readonly pid: number; readonly rssKiB: number; readonly command: string }[] {
  return ps.split('\n').flatMap((line) => {
    const head = PS_HEAD.exec(line);
    if (head === null) return [];
    const command = line.slice(head[0].length);
    const first = command.split(' ')[0] ?? '';
    return LLAMA_SERVER.test(first) ? [{ pid: Number(head[1]), rssKiB: Number(head[2]), command }] : [];
  });
}

/** Runs a host command, bounded. */
const hostRead: HostRead = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: COMMAND_MS });

/** The host's memory now: `vm_stat`, and every llama-server not naming `home` with its resident GiB, port, weights and
 * permission. */
export function hostMemory(home: string, read: HostRead = hostRead): HostMemory {
  const vmStat = read('vm_stat', []);
  const servers = llamaServersOf(read('ps', ['-Ao', 'pid=,rss=,args=']));
  const rss = new Map(servers.map((p) => [p.pid, p.rssKiB]));
  const foreign = foreignLlamaServers(servers, home).map((p) => ({
    pid: p.pid,
    residentGiB:
      Math.round((present(rss.get(p.pid), `pid ${String(p.pid)}'s rss`) * HUNDREDTHS) / KIB_PER_GIB) / HUNDREDTHS,
    ...foreignServerOf(p.command),
  }));
  return { at: new Date().toISOString(), vmStat, foreign };
}

/**
 * Why the video pack cannot be served now, or undefined. Any server up that is not permitted refuses whatever it holds
 * resident; otherwise the launch's budget less what the permitted servers hold, against the environment's `memoryGiB`.
 * Each message names the servers and the owner's action, and says the run stops nothing.
 */
export function preflightProblem(props: {
  readonly budgetGiB: number;
  readonly needGiB: number;
  readonly foreign: readonly ForeignServer[];
}): string | undefined {
  const named = (servers: readonly ForeignServer[]): string[] =>
    servers.map((s) => `  pid ${String(s.pid)}, ${String(s.residentGiB)} GiB, ${serverArgsNamed(s)}`);
  const action =
    'The likely holder is the studio’s DeepSeek tenant: ask the owner to stop it before a video run (docs/plans/archive/video-generation.md R22). This run stops, signals and reconfigures nothing.';
  const blockers = props.foreign.filter((s) => !s.permitted);
  if (blockers.length > 0)
    return [
      'A llama-server this run did not start is up, neither the permanent tenant on port 28181 nor a Pico eval server; its resident size is no measure of what it holds (an mmap’d model’s pages leave rss while it runs):',
      ...named(blockers),
      action,
    ].join('\n');
  const held = Math.round(props.foreign.reduce((n, s) => n + s.residentGiB, 0) * HUNDREDTHS) / HUNDREDTHS;
  const left = Math.round((props.budgetGiB - held) * HUNDREDTHS) / HUNDREDTHS;
  if (left >= props.needGiB) return undefined;
  return [
    `The video pack needs ${String(props.needGiB)} GiB and ${String(left)} GiB is left: the launch's budget of ${String(props.budgetGiB)} GiB less ${String(held)} GiB held by llama-servers this run did not start:`,
    ...named(props.foreign),
    action,
  ].join('\n');
}

/** What videoPreflight reads, each the host's own unless a test passes its fake (0e6aed8b's short review,
 * R1-COVERAGE-001). */
export interface PreflightReads {
  readonly totalmem?: () => number;
  readonly colimaGiB?: () => Promise<number>;
  readonly teamResidents?: (dir: string, manifest: TeamPackManifest) => Promise<readonly MemoryContributor[]>;
  readonly hostRead?: HostRead;
  /** The pack's folder, `modules/video_generation` of this tree by default. */
  readonly packDir?: string;
}

/** The video pack's manifest, and its host environment's `memoryGiB`. */
export function videoPack(dir: string): { readonly manifest: TeamPackManifest; readonly needGiB: number } {
  const file = join(dir, 'module.json');
  const manifest = parseModuleManifest(JSON.parse(readFileSync(file, 'utf8')), file) as TeamPackManifest;
  const needGiB = manifest.python.find((env) => env.id === 'video')?.memoryGiB;
  if (needGiB === undefined) throw new Error(`${file}'s video environment has no memoryGiB`);
  return { manifest, needGiB };
}

/** Where the VM's readiness lines go when the preflight makes sure of it: the preflight's own standard error. */
const PREFLIGHT_LOGGER: Logger = {
  info: (event, fields) => process.stderr.write(`${JSON.stringify({ level: 'info', event, ...fields })}\n`),
  warn: (event, fields) => process.stderr.write(`${JSON.stringify({ level: 'warn', event, ...fields })}\n`),
  error: (event, fields) =>
    process.stderr.write(
      `${JSON.stringify({ level: 'error', event, ...fields, error: serializeError(fields.error) })}\n`,
    ),
};

/** The memory before the run, recorded; throws preflightProblem's message when the pack cannot be served. */
export async function videoPreflight(home: string, reads: PreflightReads = {}): Promise<HostMemory> {
  const before = hostMemory(home, reads.hostRead);
  const dir = reads.packDir ?? join(REPO, 'modules', 'video_generation');
  const { manifest, needGiB } = videoPack(dir);
  // asha's own VM, made by the daemon's rule when it is missing, counted at its allocation beside every other colima VM
  // running (docs/plans/archive/asha-vm.md R10, R18); a test's `colimaGiB` is the allocation alone, with no other VM.
  const vm =
    reads.colimaGiB === undefined
      ? await ensureAshaVm({
          runner: new ExecCommandRunner(),
          machine: hostMachine,
          sizeSets: VM_SIZE_SETS,
          logger: PREFLIGHT_LOGGER,
        })
      : { allocatedGiB: await reads.colimaGiB(), otherVmsGiB: 0 };
  const residents = reads.teamResidents ?? ((at, m) => packTeamResidents(at, m, REPO));
  const budgetGiB = ladderBudgetGiB(
    { hwMemsizeBytes: (reads.totalmem ?? totalmem)(), colimaGiB: vm.allocatedGiB, otherVmsGiB: vm.otherVmsGiB },
    await residents(dir, manifest),
  );
  const problem = preflightProblem({ budgetGiB, needGiB, foreign: before.foreign });
  if (problem !== undefined) throw new Error(problem);
  return before;
}
