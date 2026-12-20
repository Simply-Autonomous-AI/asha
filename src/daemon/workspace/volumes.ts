// A team's workspace and packages volumes (docs/plans/archive/coding-team.md R8, R32): one pair per launch of a team that
// declares `workspace`, docker volumes inside asha's VM and never a host path, labelled with the home and the run, and
// removed when the team's launch fails or its channel stops, however the run ended; at the daemon's stop, the runtime's
// reclaim removes them by the home's label, as it does the channel spaces. The workspace is mounted at /repo in each member's
// container (ContainerSpec.workspace); the packages volume is R36's downloads', which only the install's containers
// mount.
import type { ContainerRuntime } from '../container-runtime/index.js';
import type { Logger } from '../log.js';

/** What the volumes need of the container runtime: each call bounded by its DOCKER_TIMEOUT_MS. */
export type WorkspaceRuntime = Pick<ContainerRuntime, 'createVolume' | 'volumeLabel' | 'removeVolume'>;

export interface WorkspaceVolumesProps {
  readonly runtime: WorkspaceRuntime;
  readonly logger: Logger;
  /** The home's id: every volume carries it as `asha.home`, so the runtime's reclaim removes what a dead daemon left. */
  readonly homeId: string;
  /** `bytes` random bytes as lowercase hex: the run's id, and each creation's own label. */
  readonly random: (bytes: number) => string;
}

/** One launch's two volumes, by its run id (R8: "labelled with the home and the run"). */
export interface RunVolumes {
  readonly run: string;
  readonly workspace: string;
  readonly packages: string;
}

/** The label each creation draws and reads back: a create of a taken name succeeds and keeps the old labels (agent-files probe P5). */
const MARK_LABEL = 'asha.workspace';

/** A run's id, and each creation's mark, in random bytes: 16 hex digits. */
const ID_BYTES = 8;

interface MadeRun extends RunVolumes {
  readonly team: string;
}

export class WorkspaceVolumes {
  /** Each channel's runs whose volumes are made and not yet removed. */
  private readonly channels = new Map<string, MadeRun[]>();

  constructor(private readonly props: WorkspaceVolumesProps) {}

  /**
   * A launch's two volumes, made one after the other and each label read back; logged `workspace.created`. A failure
   * removes what this call made (a volume whose name was taken is left for the reclaim), logs
   * `workspace.create_failed`, and throws.
   */
  async create(launch: { readonly channel: string; readonly team: string }): Promise<RunVolumes> {
    const { runtime, logger, homeId, random } = this.props;
    const run = random(ID_BYTES);
    const names = { workspace: `asha-${homeId}-run-${run}-workspace`, packages: `asha-${homeId}-run-${run}-packages` };
    const labels = {
      'asha.home': homeId,
      'asha.run': run,
      'asha.channel': launch.channel,
      'asha.team': launch.team,
      [MARK_LABEL]: random(ID_BYTES),
    };
    const made: string[] = [];
    try {
      for (const volume of [names.workspace, names.packages]) {
        await runtime.createVolume(volume, labels);
        if ((await runtime.volumeLabel(volume, MARK_LABEL)) !== labels[MARK_LABEL])
          throw new Error(
            `workspace volume ${volume} already existed (its ${MARK_LABEL} label is not the one this creation drew); it is left for the reclaim`,
          );
        made.push(volume);
      }
    } catch (error) {
      const cleanup: string[] = [];
      for (const volume of made)
        await runtime.removeVolume(volume).catch((e: unknown) => {
          cleanup.push(`${volume}: ${(e as Error).message}`);
        });
      logger.error('workspace.create_failed', {
        channel: launch.channel,
        team: launch.team,
        run,
        made,
        cleanup,
        error,
      });
      throw error;
    }
    const runVolumes: MadeRun = { run, ...names, team: launch.team };
    this.channels.set(launch.channel, [...(this.channels.get(launch.channel) ?? []), runVolumes]);
    logger.info('workspace.created', {
      channel: launch.channel,
      team: launch.team,
      run,
      volumes: [names.workspace, names.packages],
    });
    return { run, ...names };
  }

  /** The runs made on `channel` and not yet removed, in the order made. */
  runsOf(channel: string): readonly RunVolumes[] {
    return (this.channels.get(channel) ?? []).map(({ run, workspace, packages }) => ({ run, workspace, packages }));
  }

  /** One run's volumes removed (a launch that failed after making them); one not made, or removed already, does nothing. */
  async removeRun(channel: string, run: string): Promise<void> {
    const runs = this.channels.get(channel) ?? [];
    const found = runs.find((r) => r.run === run);
    if (found === undefined) return;
    this.forget(channel, run);
    await this.removeVolumes(channel, found);
  }

  /** Every run of the channel removed, at its stop (R8: "when the team stops, however the run ended"). */
  async removeChannel(channel: string): Promise<void> {
    const runs = this.channels.get(channel) ?? [];
    this.channels.delete(channel);
    for (const run of runs) await this.removeVolumes(channel, run);
  }

  private forget(channel: string, run: string): void {
    const left = (this.channels.get(channel) ?? []).filter((r) => r.run !== run);
    if (left.length === 0) this.channels.delete(channel);
    else this.channels.set(channel, left);
  }

  /**
   * Both volumes of a run removed, logged `workspace.removed` when both went. A removal that fails is logged
   * `workspace.remove_failed`, naming the volume, and the next is still tried: the volume carries the home's label, so
   * the runtime's reclaim at the daemon's next stop or start removes it (PRINCIPLES §11: logged, never swallowed).
   */
  private async removeVolumes(channel: string, made: MadeRun): Promise<void> {
    const { runtime, logger } = this.props;
    const fields = { channel, team: made.team, run: made.run };
    let removed = true;
    for (const volume of [made.workspace, made.packages]) {
      try {
        await runtime.removeVolume(volume);
      } catch (error) {
        removed = false;
        logger.error('workspace.remove_failed', { ...fields, volume, error });
      }
    }
    if (removed) logger.info('workspace.removed', { ...fields, volumes: [made.workspace, made.packages] });
  }
}
