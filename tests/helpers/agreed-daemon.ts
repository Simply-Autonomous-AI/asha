// A daemon start whose home has agreed first (docs/plans/archive/licence-agreement.md R7): the home made as the start makes it,
// then every licence and notice its tree and its installed modules make known agreed through the production writer,
// then the real start. A test that installs a module or adds a model to a running daemon's tree agrees again itself.

import { mkdir } from 'node:fs/promises';

import { startDaemon as startUnagreed } from '../../src/daemon/compose.js';
import { loadInstalledModules } from '../../src/daemon/modules/index.js';
import { RecordingLogger } from './fakes.js';
import { agreeToLicences } from './licences.js';

/** {@link startUnagreed}, its home agreeing first to everything its tree and installed modules make known. */
export const startDaemon: typeof startUnagreed = async (props) => {
  await mkdir(props.paths.home, { recursive: true, mode: 0o700 });
  // The installed modules as the start reads them; what that read logs is the start's own to log, not this one's.
  const installed = await loadInstalledModules(props.paths.modulesDir, new RecordingLogger(), (id) => id, new Set());
  await agreeToLicences(props.paths.home, props.root, installed);
  return startUnagreed(props);
};
