// An application's launch switch at the machine (docs/plans/archive/applications.md, Version 1, R64): `ASHA_HOME/cloud/apps.json`,
// `{hostId, on}`, written by `asha --cloud apps on|off` and stored on by an `asha --login` that showed its line, and read
// by the daemon's relay at every `app_req` `launch` (R63). A missing file, or one naming another binding's host id,
// reads as off: a website tab never starts a team on this machine unless its owner was told it can.

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { writePrivateFile } from '../private-file/index.js';
import { objectOf } from './fields.js';
import { RelayFileCorrupt, readIfThere } from './relay-settings.js';

const SETTINGS_KEYS = 'hostId,on';
const DIR_MODE = 0o700;
const JSON_INDENT = 2;

/** The line `asha --login` prints with its other notices (R64), word for word. */
export const APPS_LOGIN_LINE =
  'Applications you open in the website may start their own teams on this server; `asha --cloud apps off` stops that.';

/** What `asha --cloud apps` stored for one binding (R64). */
export interface AppsSettings {
  readonly hostId: string;
  readonly on: boolean;
}

function settingsOf(file: string, text: string): AppsSettings {
  const fields = objectOf(text);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== SETTINGS_KEYS)
    throw new RelayFileCorrupt(file);
  const { hostId, on } = fields;
  if (typeof hostId !== 'string' || hostId === '' || typeof on !== 'boolean') throw new RelayFileCorrupt(file);
  return { hostId, on };
}

/** `ASHA_HOME/cloud/apps.json` (R64). */
export class AppsFiles {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, 'apps.json');
  }

  /** The settings stored for this binding, or undefined: none stored, or stored for another host id. */
  async stored(hostId: string): Promise<AppsSettings | undefined> {
    const text = await readIfThere(this.file);
    const stored = text === undefined ? undefined : settingsOf(this.file, text);
    return stored?.hostId === hostId ? stored : undefined;
  }

  /** Whether launches from the website are on for this binding: off unless stored on for it (R64). */
  async on(hostId: string): Promise<boolean> {
    return (await this.stored(hostId))?.on === true;
  }

  async write(settings: AppsSettings): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify(settings, null, JSON_INDENT)}\n`);
  }
}

/**
 * The relay's read of the switch at each request (R63) and at each 2 s tick of the website's access (T9): the bound
 * host's stored switch; off with no binding, and off, logged, for a file that is not the command's — a switch that lets
 * a website tab start a team is never guessed on. A damaged file is logged once until a read goes well again, not at
 * every tick (T9's review, M1).
 */
export function appsSwitch(
  files: Pick<AppsFiles, 'on'>,
  hostId: () => Promise<string | undefined>,
  logger: Logger,
): () => Promise<boolean> {
  const told = { unreadable: false };
  return async () => {
    try {
      const id = await hostId();
      const on = id !== undefined && (await files.on(id));
      told.unreadable = false;
      return on;
    } catch (error) {
      if (!told.unreadable) logger.error('cloud.apps_settings_unreadable', { error });
      told.unreadable = true;
      return false;
    }
  };
}

/** What `asha --cloud apps …` asks for, or the usage line (R64). */
export type AppsCommand =
  { readonly ok: true; readonly on: boolean } | { readonly ok: false; readonly problem: string };

const USAGE = 'usage: asha --cloud apps on | asha --cloud apps off';

/** The words after `asha --cloud apps` (R64). */
export function readAppsCommand(words: readonly string[]): AppsCommand {
  if (words.length === 1 && (words[0] === 'on' || words[0] === 'off')) return { ok: true, on: words[0] === 'on' };
  return { ok: false, problem: USAGE };
}
