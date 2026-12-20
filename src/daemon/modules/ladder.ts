// A pack command's ladder at launch and at install (docs/plans/archive/image-generation.md R3–R6): the memory a launch has for
// a laddered command's environment — the launch's memory rule's own arithmetic, deterministic, the same at launch and
// at call — which rungs fit it, the refusal of one that does not, and which rungs' models an install downloads. Pure:
// the machine's figures, the launch's residents and the cache's answer are given.

import type { CommandLadder, LadderRung, TeamPackManifest } from '../../shared/modules.js';
import type { OfferedLadder } from '../../shared/protocol.js';
import type { VmAllocations } from '../container-runtime/index.js';
import type { HostTiming } from './rung-timings.js';

/** The system's share of the machine's memory, beside what the harness holds resident (docs/plans/archive/nonneural-3d-modeler.md R11). */
export const SYSTEM_MEMORY_GIB = 4;

/** Bytes in a GiB, 2^30. */
const GIB = 1_073_741_824;

/** Tenths of a GiB: a budget is rounded down to one decimal (image-generation R4). */
const TENTHS = 10;
/** The decimals a budget's tenths are fixed to before the floor, so float noise (378.09999…) never drops a tenth. */
const NOISE_DECIMALS = 6;

/** One thing a launch would hold resident: a model server at its recorded peak, or a host environment at its declared memory. */
export interface MemoryContributor {
  readonly name: string;
  readonly peakGiB: number;
}

/**
 * The machine's figures the memory rule reads: `hw.memsize`, the allocation of the colima VM asha runs in, and that of
 * every other colima VM running beside it (docs/plans/archive/asha-vm.md R10; from a listing at most 60 s old).
 */
export interface MachineMemory {
  readonly hwMemsizeBytes: number;
  readonly colimaGiB: number;
  /** Every other colima VM running beside asha's, by allocation (asha-vm R10); 0 when none runs. */
  readonly otherVmsGiB: number;
}

/** The machine's figures read from where a daemon's or the CLI's dependencies hold them, once asked. */
export function machineMemory(source: {
  readonly hwMemsizeBytes: () => number;
  readonly vmAllocations: () => Promise<VmAllocations>;
}): () => Promise<MachineMemory> {
  return async () => {
    // The machine's memory is asked first, as it was before the listing: a caller may hold the VM's start on it.
    const hwMemsizeBytes = source.hwMemsizeBytes();
    const { allocatedGiB, otherVmsGiB } = await source.vmAllocations();
    return { hwMemsizeBytes, colimaGiB: allocatedGiB, otherVmsGiB };
  };
}

/** The other running colima VMs' allocation a machine's figures hold. */
function otherVmsGiB(machine: MachineMemory): number {
  return machine.otherVmsGiB;
}

/** `n` GiB rounded down to one decimal, the float noise of the subtraction fixed away first. */
function floorTenth(n: number): number {
  return Math.floor(Number((n * TENTHS).toFixed(NOISE_DECIMALS))) / TENTHS;
}

/**
 * The budget of a laddered command's `host` environment (image-generation R4): the machine's memory less the system's
 * 4 GiB, colima's allocation, the other running colima VMs' and every other contributor the launch holds resident —
 * each chat model's peak once, each other host environment's memoryGiB once, never this environment's own floor —
 * rounded down to one decimal.
 */
export function ladderBudgetGiB(machine: MachineMemory, others: readonly MemoryContributor[]): number {
  const held = others.reduce((n, c) => n + c.peakGiB, 0);
  return floorTenth(machine.hwMemsizeBytes / GIB - SYSTEM_MEMORY_GIB - machine.colimaGiB - otherVmsGiB(machine) - held);
}

/**
 * What a host budget is made of, as R5's refusal says it: `<machine> GiB less the system's 4, colima's <c>, <name>
 * <peak> GiB, …` — with `other colima VMs <n> GiB` after colima's figure when other VMs run (asha-vm R10), and
 * otherwise byte for byte what it was before them.
 */
export function budgetBreakdown(machine: MachineMemory, others: readonly MemoryContributor[]): string {
  return [
    `${String(machine.hwMemsizeBytes / GIB)} GiB less the system's ${String(SYSTEM_MEMORY_GIB)}`,
    `colima's ${String(machine.colimaGiB)}`,
    ...(otherVmsGiB(machine) > 0 ? [`other colima VMs ${String(otherVmsGiB(machine))} GiB`] : []),
    ...others.map((c) => `${c.name} ${String(c.peakGiB)} GiB`),
  ].join(', ');
}

/**
 * The ladder as an agent is offered it (image-generation R4, R6, R26): each rung `fits` when its peak is within the
 * budget and `present` says its models are on this machine — the budget is unchanged by a rung that is not — and
 * carries the studio's benchmark seconds and, when `host` holds its value, this host's estimate and how many runs it
 * is the median of.
 */
export function offeredLadder(
  ladder: CommandLadder,
  budgetGiB: number,
  present: (rung: LadderRung) => boolean,
  host: ReadonlyMap<string, HostTiming>,
  now: FreeAtLaunch,
): OfferedLadder {
  return {
    argument: ladder.argument,
    default: ladder.default,
    budgetGiB,
    freeGiB: now.freeGiB,
    rungs: ladder.rungs.map((rung) => {
      const timed = host.get(rung.value);
      const fits = rung.peakGiB <= budgetGiB && present(rung);
      return {
        value: rung.value,
        peakGiB: rung.peakGiB,
        benchmarkSeconds: rung.benchmarkSeconds,
        ...(timed === undefined ? {} : { hostSeconds: timed.seconds, hostRuns: timed.runs }),
        steps: rung.steps,
        summary: rung.summary,
        fits,
        fitsNow: 'container' in now ? fits : rung.peakGiB <= now.freeGiB + now.heldGiB,
      };
    }),
  };
}

/**
 * The memory free at a launch, for its ladders' `fitsNow` (resource-scheduler R11): R2's figure, and what a host
 * environment's holder already is; a container environment has no holder, its memory inside colima's allocation (the
 * lead's call under the owner's 2026-11-26 instruction).
 */
export type FreeAtLaunch =
  { readonly freeGiB: number; readonly heldGiB: number } | { readonly freeGiB: number; readonly container: true };

/**
 * What a host environment's server still holds of the last call it completed (docs/plans/archive/film-crew.md R33): the rung
 * that call named, at its declared peak, beside the environment's own floor (`memoryGiB`). A pipeline stays loaded in
 * its server after its call, so another environment's rung has that much less than the launch's budget says.
 */
export interface RungHolding {
  /** `<pack>/<env>`: the name the environment has as a {@link MemoryContributor}. */
  readonly env: string;
  readonly rung: string;
  readonly peakGiB: number;
  readonly floorGiB: number;
}

/**
 * A {@link RungHolding} as the call that loaded it recorded it, with what the website's server card names it by
 * (web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06; the owner: "they're hosting multiple models, like
 * HiDream and Qwen, but the Overview and Servers pages only show the server as hosting a single model"): the command
 * that loaded it and the rung's name, {@link rungName} of its summary.
 */
export interface HeldRung extends RungHolding {
  readonly command: string;
  readonly name: string;
}

/** A rung's name from its summary: moved to the shared rules, which a pack's manifest is held to as well. */
export { rungName } from '../../shared/loaded-names.js';

/** Where the last rung of each host environment's running server is kept, and read (film-crew R33). */
export interface HostHoldings {
  /**
   * After a call of `held.env` returned: records its rung when that environment's running server answered the call,
   * and not otherwise — a call refused before it reached the server, or one that started none, records nothing.
   */
  completed(held: HeldRung): void;
  /** Every running server's last rung, in the order first recorded. */
  held(): readonly HeldRung[];
}

/**
 * A host budget less what the other host environments hold over their floors (film-crew R33): for each of `held` but
 * `env`'s own, the excess of its rung's peak over its floor, each named in the breakdown after the launch's own —
 * `, <pack>/<env> running <rung> <excess> GiB over its floor`. One at or under its floor changes nothing.
 */
export function budgetBesideHeld(
  env: string,
  budgetGiB: number,
  breakdown: string,
  held: readonly RungHolding[],
): { readonly budgetGiB: number; readonly breakdown: string } {
  let left = budgetGiB;
  const parts = [breakdown];
  for (const other of held) {
    const excess = floorTenth(other.peakGiB - other.floorGiB);
    if (other.env === env || excess <= 0) continue;
    left -= excess;
    parts.push(`${other.env} running ${other.rung} ${String(excess)} GiB over its floor`);
  }
  return { budgetGiB: floorTenth(left), breakdown: parts.join(', ') };
}

/** R5's refusal detail of a rung over the budget. */
export function insufficientDetail(rung: LadderRung, budgetGiB: number, breakdown: string): string {
  return `pipeline ${rung.value} needs ${String(rung.peakGiB)} GiB resident; this launch has ${String(budgetGiB)} GiB for it (${breakdown})`;
}

/**
 * A rung within the launch's budget that the memory free now cannot hold (resource-scheduler R11): its need and the
 * budget, as R5's detail names them, then the scheduler's refusal (R7), which names the memory free.
 */
export function freeNowDetail(rung: LadderRung, budgetGiB: number, breakdown: string, refusal: string): string {
  return `pipeline ${rung.value} needs ${String(rung.peakGiB)} GiB resident and fits this launch's ${String(budgetGiB)} GiB for it (${breakdown}), but not the memory free now: ${refusal}`;
}

/** R6's refusal detail of a rung whose models this machine's install did not download. */
export function notDownloadedDetail(rung: LadderRung): string {
  return `pipeline ${rung.value}'s models are not downloaded on this machine; restart the daemon to install them`;
}

/** The laddered commands of a pack's environment, in manifest order. */
function ladders(manifest: TeamPackManifest, envId: string): readonly CommandLadder[] {
  return manifest.commands.flatMap((c) => (c.env === envId && c.ladder !== undefined ? [c.ladder] : []));
}

/** What a host pack's install takes of an environment's catalogue (image-generation R6). */
export interface RungDownloads {
  /** Whether the install downloads the catalogue entry `id`: one no rung names always; a rung's, when one naming it fits. */
  readonly wanted: (id: string) => boolean;
  /** The rungs that could not fit this machine beside the pack's team, each command's in its order, faster first. */
  readonly skipped: readonly LadderRung[];
}

/**
 * Which of an environment's models the install downloads (image-generation R6): a rung's models only when the rung
 * could fit `budgetGiB` — the machine's memory less the system's 4 GiB, colima's allocation and the pack's own team's
 * chat models — a model shared with a fitting rung always, and an entry no rung names always, as before ladders.
 */
export function rungDownloads(manifest: TeamPackManifest, envId: string, budgetGiB: number): RungDownloads {
  const rungs = ladders(manifest, envId).flatMap((l) => l.rungs);
  const named = new Set(rungs.flatMap((r) => r.models));
  const fitting = new Set(rungs.filter((r) => r.peakGiB <= budgetGiB).flatMap((r) => r.models));
  return {
    wanted: (id) => !named.has(id) || fitting.has(id),
    skipped: rungs.filter((r) => r.peakGiB > budgetGiB),
  };
}
