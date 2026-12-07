// The thumbnail hooks the daemon gives Cloud Connect 4's uploader (web plan cloud-connect-artifacts R42, debt D274;
// licence-agreement R11): the image's exact tag and the runner that starts its container, both bound to asha's own VM
// through the Docker socket the daemon was given and to nothing else. The licence agreement is read at every file: no
// image is staged, inspected or built, and no container started, while the home's agreement does not hold the
// thumbnailer's notice at its fingerprint.

import { randomBytes } from 'node:crypto';

import { DockerSocketUnknown, type ContainerRuntime } from '../container-runtime/index.js';
import type { StagedImage } from '../images/index.js';
import { thumbnailerAgreed } from '../licences/index.js';
import type { Logger } from '../log.js';
import type { CommandRunner } from '../process/index.js';
import { ThumbnailImage } from './thumbnail-image.js';
import { DockerThumbnailRunner } from './thumbnail-runner.js';
import { makeThumbnail, type ThumbnailMaker, type ThumbnailRunner } from './thumbnail.js';

/** The directory of `images/` the thumbnail container's image is built from. */
export const THUMBNAIL_IMAGE_NAME = 'thumbnailer';

/** What the uploader's maker is given: the exact image tag or none, and the runner. */
export interface ThumbnailHooks {
  readonly image: () => Promise<string | null>;
  readonly runner: ThumbnailRunner;
}

export interface ThumbnailWiringProps {
  /** ASHA_HOME/licence-agreement.json. */
  readonly agreementFile: string;
  /**
   * The Docker socket of asha's VM as `DOCKER_HOST` takes it; throws DockerSocketUnknown before the VM has been readied
   * in this daemon's life. Absent (a test's fakes), no thumbnail is ever made.
   */
  readonly dockerSocket: (() => string) | undefined;
  readonly commandRunner: CommandRunner;
  readonly images: Pick<ContainerRuntime, 'imagePresent' | 'ensureImage'>;
  /** The image's context staged from the tree. */
  readonly stage: () => Promise<StagedImage>;
  readonly now: () => number;
  readonly logger: Logger;
}

/**
 * The maker over the daemon's hooks, one fresh container name a file: what the uploader is given, and the relay for a
 * thumbnail read over the session (applications R124; the website's plan files-tab-redesign R29).
 */
export function thumbnailMaker(hooks: ThumbnailHooks, logger: Logger): ThumbnailMaker {
  return (input) =>
    makeThumbnail(
      {
        image: hooks.image,
        runner: hooks.runner,
        logger,
        name: () => `asha-thumb-${randomBytes(8).toString('hex')}`,
      },
      input,
    );
}

/**
 * Whether the thumbnail maker is available now, for the `switches` frame's `thumbs` (the web repository's plan
 * files-tab-redesign, R29): the image has its exact tag, so a thumbnail read is answered. Rejects where the image
 * cannot be asked (an agreement that does not parse), which the switches' reader sends as off and logs.
 */
export function thumbnailsReady(hooks: ThumbnailHooks): () => Promise<boolean> {
  return async () => (await hooks.image()) !== null;
}

/** Whether the daemon's VM has been readied: its socket is known. Anything but the not-yet-readied refusal is thrown. */
function socketKnown(dockerSocket: (() => string) | undefined): boolean {
  if (dockerSocket === undefined) return false;
  try {
    dockerSocket();
    return true;
  } catch (error) {
    if (error instanceof DockerSocketUnknown) return false;
    throw error;
  }
}

/** The uploader's thumbnail hooks over the daemon's runtime and licence agreement. */
export function thumbnailHooks(props: ThumbnailWiringProps): ThumbnailHooks {
  const image = new ThumbnailImage({
    agreed: () => thumbnailerAgreed(props.agreementFile),
    vmKnown: () => socketKnown(props.dockerSocket),
    stage: props.stage,
    images: props.images,
    now: props.now,
    logger: props.logger,
  });
  return {
    image: () => image.tag(),
    runner: new DockerThumbnailRunner({
      runner: props.commandRunner,
      dockerSocket: () => {
        if (props.dockerSocket === undefined) throw new DockerSocketUnknown();
        return props.dockerSocket();
      },
      logger: props.logger,
    }),
  };
}
