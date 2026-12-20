// A data folder team's hold on its folder (docs/plans/archive/model-training-team.md R21): one folder holds one run at a time.
// A team's launch takes the folder before any container starts; each member's record joins the hold when it is made
// and leaves it when its container is gone; the launch settles it once it is over, whole or not. The folder is given
// back once the launch has settled and no member is left: a second launch on it is refused until then.

import type { AllowedRoot } from '../modules/paths.js';

export class DataFolderHold {
  private members = 0;
  private settled = false;
  private released = false;

  constructor(
    /** The data folder's real path. */
    readonly folder: string,
    private readonly release: () => void,
  ) {}

  /** A member's record made: the folder stays held while it is there. */
  join(): void {
    this.members += 1;
  }

  /** A member's record gone. */
  leave(): void {
    if (this.members === 0) throw new Error(`a member left the hold on ${this.folder} that none had joined`);
    this.members -= 1;
    this.releaseWhenDone();
  }

  /** The launch over, whole or not. */
  settle(): void {
    this.settled = true;
    this.releaseWhenDone();
  }

  private releaseWhenDone(): void {
    if (!this.settled || this.members > 0 || this.released) return;
    this.released = true;
    this.release();
  }
}

/** A data folder team member's root `job` (R21): the folder, mode `read`, for its team's own pack's jobs alone. */
export interface DataRoot {
  /** The id of the pack whose team it is; undefined for a team of the tree, whose jobs no pack of its own runs. */
  readonly pack: string | undefined;
  readonly root: AllowedRoot;
}

/**
 * The roots a job of `module`'s command is given (R21): the member's own, and the data folder's `job` when the command
 * is its team's own pack's; never a module call's, never another pack's.
 */
export function jobRoots(
  roots: readonly AllowedRoot[],
  data: DataRoot | undefined,
  module: string,
): readonly AllowedRoot[] {
  return data?.pack !== undefined && data.pack === module ? [...roots, data.root] : roots;
}
