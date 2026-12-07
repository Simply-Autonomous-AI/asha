// `asha --cloud apps on|off` and the `apps` line of `asha --cloud status` (docs/plans/applications.md, Version 1, R64):
// the switch that lets an application opened in the website start its own team on this server, stored for this
// binding in `ASHA_HOME/cloud/apps.json` (apps-settings.ts), which the daemon's relay reads at every launch request.

import type { AppsFiles } from '../daemon/cloud/apps-settings.js';
import { readAppsCommand } from '../daemon/cloud/apps-settings.js';
import type { BindingStore } from '../daemon/cloud/binding.js';
import { EXIT } from '../shared/lines.js';
import type { Ctx } from './commands.js';

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';

/** `asha --cloud apps on` or `off`, the words after `apps` (R64). */
export async function setApps(
  ctx: Ctx,
  store: Pick<BindingStore, 'readBinding'>,
  files: Pick<AppsFiles, 'write'>,
  words: readonly string[],
): Promise<number> {
  const command = readAppsCommand(words);
  if (!command.ok) {
    ctx.stderr(`✗ ${command.problem}\n`);
    return EXIT.usage;
  }
  const binding = await store.readBinding();
  if (binding === undefined) {
    ctx.stderr(NOT_BOUND);
    return EXIT.failed;
  }
  await files.write({ hostId: binding.hostId, on: command.on });
  ctx.stdout(
    command.on
      ? 'Applications you open in the website may now start their own teams on this server.\n'
      : 'Applications you open in the website can no longer start teams on this server; the daemon reads it at the next request.\n',
  );
  return EXIT.ok;
}

/** R64: the `apps` line of `--cloud status`. */
export async function appLines(files: Pick<AppsFiles, 'stored'>, hostId: string): Promise<string[]> {
  const on = (await files.stored(hostId))?.on === true;
  return [`apps:           ${on ? 'on' : 'off (asha --cloud apps on turns it on)'}`];
}
