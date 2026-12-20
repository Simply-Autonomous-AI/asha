// `asha --cloud apps on|off` and the `apps` line of `asha --cloud status` (docs/plans/archive/applications.md, Version 1, R64):
// the switch that lets an application opened in the website start its own team on this server, stored for this
// binding in `ASHA_HOME/cloud/apps.json` (apps-settings.ts), which the daemon's relay reads at every launch request.

import type { AppsFiles } from '../daemon/cloud/apps-settings.js';
import { readAppsCommand } from '../daemon/cloud/apps-settings.js';
import { NOTICE_OUTSIDE_SERVICES, NOTICE_USE_ROW } from '../daemon/cloud/channel-settings.js';
import type { BindingStore } from '../daemon/cloud/binding.js';
import { EXIT } from '../shared/lines.js';
import type { Ctx } from './commands.js';

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';

/**
 * R213: the approved notice's `use` row and its sentence on outside services, in the notice's own words, which the
 * switch says after its own line, so an owner who agreed before those words were added is told them.
 */
const NOTICE_LINES: readonly string[] = [...NOTICE_USE_ROW, ...NOTICE_OUTSIDE_SERVICES];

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
      ? `Applications you open in the website may now start their own teams on this server.\n${NOTICE_LINES.join('\n')}\n`
      : 'Applications you open in the website can no longer start teams or be used from the website on this server; within 2 seconds the daemon ends every website key, code and call to them.\n',
  );
  return EXIT.ok;
}

/** R64: the `apps` line of `--cloud status`, and R213's words of the notice after it. */
export async function appLines(files: Pick<AppsFiles, 'stored'>, hostId: string): Promise<string[]> {
  const on = (await files.stored(hostId))?.on === true;
  return [`apps:           ${on ? 'on' : 'off (asha --cloud apps on turns it on)'}`, ...NOTICE_LINES];
}
