// The generic helpers a team's agent suites assert through (docs/plans/archive/nonneural-3d-modeler-removal.md R3; first
// written for the Non-neural 3D Modeler's suites, docs/plans/archive/nonneural-3d-modeler.md R19, R21, A15): the daemon-log
// reader, the module-command summaries, the transcript's internal-message reader and the returned-files reader the
// build assertions read, and the file bound R21 gives a suite file. Everything the suites run goes through ./asha,
// colima and the pinned local models; nothing is faked. These pure helpers are unit-tested in
// tests/unit/team-support.test.ts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { byCodeUnit } from '../../src/shared/order.js';

/** One JSON-line record of the suite home's daemon log. */
export type DaemonRecord = Record<string, unknown>;

/** The daemon log's records from `since` (ISO) on, in order. */
export function daemonLog(home: string, since?: string): DaemonRecord[] {
  const lines = readFileSync(join(home, 'logs', 'daemon.jsonl'), 'utf8')
    .trim()
    .split('\n');
  return lines
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as DaemonRecord)
    .filter((r) => since === undefined || String(r['ts']) >= since);
}

/** A plugin.call record as the suites compare it: who called, its exit, the read paths copied in and the write paths copied back. */
export interface CallSummary {
  readonly agent: string;
  readonly exitCode: unknown;
  readonly pathsIn: unknown;
  readonly pathsBack: unknown;
}

/** Every `plugin.call` of `command` among `records`, in order, as {@link CallSummary}s. */
export function pluginCalls(records: readonly DaemonRecord[], command: string): CallSummary[] {
  return records
    .filter((r) => r['event'] === 'plugin.call' && r['command'] === command)
    .map((r) => ({
      agent: String(r['agent']),
      exitCode: r['exitCode'],
      pathsIn: r['pathsIn'],
      pathsBack: r['pathsBack'],
    }));
}

/**
 * A suite file's share of the page's `# bound` (R21: the most one scenario file's run may take, its launch
 * included): started at the launch, it gives each command what is left as its timeout and fails a file past it.
 */
export class FileBound {
  private readonly started: number;

  constructor(
    readonly boundMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.started = now();
  }

  /** The time since the launch began. */
  elapsedMs(): number {
    return this.now() - this.started;
  }

  /** What is left of the bound for `what`, the next command; a bound already spent throws naming it. */
  leftMs(what: string): number {
    const left = this.boundMs - this.elapsedMs();
    if (left <= 0)
      throw new Error(
        `${what}: the file's bound of ${String(this.boundMs)} ms is spent, ${String(this.elapsedMs())} ms since the launch (R21)`,
      );
    return left;
  }
}

/** A transcript event as the consult assertions read it: an internal message's sender, addressee and text. */
export interface TranscriptMessage {
  readonly type: string;
  readonly from?: string;
  readonly to?: string | null;
  readonly text?: string;
}

/** The internal message `from` sent `to` — the consult the designer carried (R24(b)). Undefined when there is none. */
export function internalText(events: readonly TranscriptMessage[], from: string, to: string): string | undefined {
  return events.find((e) => e.type === 'internal' && e.from === from && e.to === to && e.text !== undefined)?.text;
}

/** The names of the files a reply returned, from the CLI's `file: asha-files/<channel>/<name> (…)` lines, in code-unit order. */
export function returnedFiles(stdout: string, channel: string): string[] {
  return returnedInOrder(stdout, channel).sort(byCodeUnit);
}

/** The same names in the order the CLI saved them, the reply's own (it saves each in turn, src/cli/commands.ts). */
export function returnedInOrder(stdout: string, channel: string): string[] {
  // The channel is matched as text: a name's regex characters (a dot, say) never widen the match.
  const literal = channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^file: asha-files/${literal}/(\\S+) \\(`);
  return stdout.split('\n').flatMap((l) => {
    const name = line.exec(l)?.[1];
    return name === undefined ? [] : [name];
  });
}
