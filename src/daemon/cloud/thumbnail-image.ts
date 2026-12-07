// The thumbnail image's exact tag, for the maker (web plan cloud-connect-artifacts R42, licence-agreement R11, debt D274).
// Built from the tree like every image the harness runs and named by the digest of its context, never by a floating tag:
// the tag is found by one inspect of asha's VM, and an image that is missing is built once in the background, so that
// no file's upload ever waits on a build. Until the tag is there the answer is none and the file goes up without a
// thumbnail (R30). Nothing is staged, inspected or built while the thumbnailer's notice is not agreed (R11), while asha's
// VM has not been readied in this daemon's life, or, after a failed build or a context that could not be staged or
// inspected, for ten minutes: the `switches` frame asks for the tag every 5 seconds while an owner's session is open
// (the website's plan files-tab-redesign R29), so a failure is logged once and not tried at every reading.

import { imageTag, type ContainerRuntime } from '../container-runtime/index.js';
import type { StagedImage } from '../images/index.js';
import type { Logger } from '../log.js';

const MINUTE_MS = 60_000;
/** A failed build, stage or inspection is not tried again before ten minutes have passed. */
const RETRY_AFTER_MS = 10 * MINUTE_MS;

export interface ThumbnailImageDeps {
  /** Whether the home's licence agreement holds the thumbnailer's notice at its fingerprint, read at every call. */
  readonly agreed: () => Promise<boolean>;
  /** Whether asha's VM has been readied in this daemon's life (its Docker socket is known). */
  readonly vmKnown: () => boolean;
  /** The image's context staged from the tree, as every agent image's is. */
  readonly stage: () => Promise<StagedImage>;
  readonly images: Pick<ContainerRuntime, 'imagePresent' | 'ensureImage'>;
  readonly now: () => number;
  readonly logger: Logger;
}

/** The thumbnail image's tag, or none, and why: the codes `cloud.thumbnail_image` carries. */
type Why = 'not_agreed' | 'vm_unknown' | 'building' | 'build_failed' | 'stage_failed';

export class ThumbnailImage {
  /** The tag once the image is known to be there: the tree does not change under a daemon, so it is not asked again. */
  private ready: string | undefined;
  /** The resolution in flight, shared by files that ask at once. */
  private resolving: Promise<string | null> | undefined;
  /** The background build in flight. */
  private building: Promise<void> | undefined;
  /** The last failure, and when: nothing is tried again for ten minutes after it. */
  private failed: { readonly at: number; readonly why: 'build_failed' | 'stage_failed' } | undefined;
  /** The last reason logged, so that a run of files with one reason logs it once. */
  private lastWhy: Why | undefined;

  constructor(private readonly deps: ThumbnailImageDeps) {}

  /** The image's exact tag, or null: the maker uploads the file without a thumbnail. Never waits for a build. */
  async tag(): Promise<string | null> {
    if (!(await this.deps.agreed())) return this.none('not_agreed');
    if (this.ready !== undefined) return this.ready;
    if (!this.deps.vmKnown()) return this.none('vm_unknown');
    if (this.building !== undefined) return this.none('building');
    if (this.failed !== undefined && this.deps.now() - this.failed.at < RETRY_AFTER_MS)
      return this.none(this.failed.why);
    this.resolving ??= this.resolveOnce();
    return this.resolving;
  }

  /** {@link resolve}, shared by the files that ask while it runs. */
  private async resolveOnce(): Promise<string | null> {
    try {
      return await this.resolve();
    } finally {
      this.resolving = undefined;
    }
  }

  private none(why: Why): null {
    if (this.lastWhy !== why) this.deps.logger.info('cloud.thumbnail_image', { code: why });
    this.lastWhy = why;
    return null;
  }

  /** Stages the context and inspects for the tag; a missing image starts its build and is none until it is built. */
  private async resolve(): Promise<string | null> {
    let staged: StagedImage;
    try {
      staged = await this.deps.stage();
    } catch (error) {
      this.deps.logger.error('cloud.thumbnail_image_stage_failed', { error });
      this.failed = { at: this.deps.now(), why: 'stage_failed' };
      return null;
    }
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      await staged.cleanup();
    };
    try {
      if (await this.deps.images.imagePresent(staged.spec.repository, staged.spec.sourceDigest)) {
        this.ready = imageTag(staged.spec);
        this.lastWhy = undefined;
        return this.ready;
      }
      this.building = this.build(staged, cleanup);
      return this.none('building');
    } catch (error) {
      this.deps.logger.error('cloud.thumbnail_image_stage_failed', { error });
      this.failed = { at: this.deps.now(), why: 'stage_failed' };
      return null;
    } finally {
      if (this.building === undefined) await cleanup();
    }
  }

  /** The background build: ends in the tag remembered or a failure logged, the context cleaned either way. */
  private async build(staged: StagedImage, cleanup: () => Promise<void>): Promise<void> {
    try {
      this.ready = (await this.deps.images.ensureImage(staged.spec)).tag;
      this.failed = undefined;
      this.lastWhy = undefined;
    } catch (error) {
      this.failed = { at: this.deps.now(), why: 'build_failed' };
      this.deps.logger.error('cloud.thumbnail_image_build_failed', { error });
    } finally {
      this.building = undefined;
      await cleanup();
    }
  }
}
