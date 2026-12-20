// The bound on a crash loop under launchd (docs/plans/archive/persistent-macos.md R12). launchd starts a job that failed again
// every 10 s without end (measured on macOS 27.2.1, 2026-12-11), and stops only at an exit 0. The launcher (`asha`)
// writes a line per start, before Node runs, so a start in which Node or the build is missing counts too; the server
// reads them here, and the sixth within 300 s is its last. Nothing here runs without launchd.

import { readFile, rename, rm } from 'node:fs/promises';

import type { HarnessPaths } from '../shared/paths.js';
import type { Logger } from './log.js';
import { writePrivateFile } from './private-file/index.js';

/** The start that is refused, and the launcher's own count of starts that never reached the server (`asha`). */
const SERVICE_START_LIMIT = 6;
const SERVICE_START_WINDOW_MS = 300_000;
const MS_PER_S = 1_000;
/** A line the launcher wrote: `date +%s`. */
const EPOCH_SECONDS = /^\d{10}$/;

export interface ServiceStartsProps {
  readonly paths: Pick<HarnessPaths, 'serviceStarts' | 'serviceGaveUp'>;
  readonly logger: Logger;
  readonly now: () => number;
}

export class ServiceStarts {
  constructor(private readonly props: ServiceStartsProps) {}

  /**
   * This start, judged before anything else of the server's: `gave_up` when it is the sixth within 300 s — logged at
   * error, and `service-gave-up` left for `asha --status` — else `go`, the starts older than that forgotten.
   */
  async begin(): Promise<'go' | 'gave_up'> {
    const { paths, logger, now } = this.props;
    let text: string;
    try {
      text = await readFile(paths.serviceStarts, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'go';
      throw error;
    }
    const recent = text
      .split('\n')
      .filter((line) => EPOCH_SECONDS.test(line))
      .map((line) => Number(line) * MS_PER_S)
      .filter((at) => at <= now() && now() - at < SERVICE_START_WINDOW_MS);
    if (recent.length < SERVICE_START_LIMIT) {
      await writePrivateFile(paths.serviceStarts, recent.map((at) => `${String(at / MS_PER_S)}\n`).join(''));
      return 'go';
    }
    logger.error('daemon.restart_intensity_exceeded', {
      error: new Error(
        `the server started ${String(recent.length)} times in ${String(SERVICE_START_WINDOW_MS / MS_PER_S)} s and did not stay up; it is not started again`,
      ),
      starts: recent.map((at) => new Date(at).toISOString()),
    });
    await rename(paths.serviceStarts, paths.serviceGaveUp);
    return 'gave_up';
  }

  /** The server answers: an earlier loop's mark goes. */
  up(): Promise<void> {
    return this.clear(this.props.paths.serviceGaveUp);
  }

  /** A stop or a restart someone asked for is no failed start: the next one counts from one. */
  asked(): Promise<void> {
    return this.clear(this.props.paths.serviceStarts);
  }

  /** Never rejects: a failure here must not end a server that runs, nor turn a stop that was asked for into a crash. */
  private async clear(file: string): Promise<void> {
    try {
      await rm(file, { force: true });
    } catch (error) {
      this.props.logger.error('service.starts_not_cleared', { file, error });
    }
  }
}
