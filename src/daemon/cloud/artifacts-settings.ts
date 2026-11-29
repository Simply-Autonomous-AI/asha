// Cloud Connect 4's files agreement and switch (the web plan cloud-connect-artifacts.md, "When file storage is on";
// R3): the text `asha --login` and `asha --cloud artifacts on` show, its number, and `ASHA_HOME/cloud/artifacts.json`,
// written only by the command line and read by the daemon's uploader every 2 s. The file names the host id it was set
// for, as channels.json does, so a switch of an earlier binding is not this one's. A stored agreement for an older
// text than FILES_AGREEMENT_NUMBER is read as none, and file storage is then off.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import { writePrivateFile } from '../private-file/index.js';
import { effectiveMode, type ChannelSettings } from './channel-settings.js';
import { isoTime, objectOf } from './fields.js';
import { RelayFileCorrupt } from './relay-settings.js';

/** How the agreement was given: Enter at a terminal, or the word `agree` (R3). */
type AgreementHow = 'terminal' | 'flag';

export interface FilesAgreement {
  readonly number: number;
  readonly at: string;
  readonly how: AgreementHow;
}

/** The two stored fields of one binding (R3). */
export interface ArtifactSettings {
  readonly hostId: string;
  /** The host's files switch: on from the moment the agreement is given, off by `asha --cloud artifacts off`. */
  readonly on: boolean;
  readonly agreement: FilesAgreement | null;
}

/**
 * The files agreement's number (R3): raised whenever the text changes, which the unit test pins to its sha256, so
 * changing the text without it fails.
 */
export const FILES_AGREEMENT_NUMBER = 1;

/** The files agreement text of "The agreement" (R3): its own, apart from Cloud Connect 3's. */
export function filesAgreementText(): string {
  return [
    "Storing files lets your SimplyAutonomous.AI account's signed-in browser see the files your agents return:",
    '',
    "  Files your agents return in conversations relayed to the website are copied to SimplyAutonomous.AI's",
    '  servers, with their names, and kept there for 7 days.',
    "  They are stored readable: the company's systems can read them, they are protected by access controls,",
    '  and they are not encrypted with a key only you hold.',
    '  You can see and open them from your signed-in browser, also while this server is off.',
    '  Anyone who can sign in to your account can do the same.',
    '  A file older than 7 days stays on this server and is copied again only when you ask.',
    '  asha --cloud artifacts off stops new copies; files already copied stay until they are 7 days old',
    '  or you delete them on the website.',
    '',
    'Press Enter to agree, or type no and press Enter to go on without storing files.',
  ].join('\n');
}

/** Why file storage is off (the five conditions of "When file storage is on", in the order they are read). */
export type StorageOff = 'stage' | 'channels' | 'mode' | 'not_agreed' | 'off';

/** What the five conditions are read from: the last relay token, channels.json and artifacts.json. */
export interface StorageInputs {
  /** The relay token's `artifacts`, missing meaning false. */
  readonly stageArtifacts: boolean;
  /** The relay token's `channels`. */
  readonly stageChannels: boolean;
  readonly channels: ChannelSettings | undefined;
  readonly artifacts: ArtifactSettings | undefined;
}

/** Whether every condition holds (R3), or the first that does not. */
export function storageState(
  inputs: StorageInputs,
): { readonly on: true } | { readonly on: false; readonly why: StorageOff } {
  if (!inputs.stageArtifacts) return { on: false, why: 'stage' };
  if (!inputs.stageChannels) return { on: false, why: 'channels' };
  if (inputs.channels === undefined || effectiveMode(inputs.channels).mode === 'off') return { on: false, why: 'mode' };
  const artifacts = inputs.artifacts;
  if (artifacts?.agreement?.number !== FILES_AGREEMENT_NUMBER) return { on: false, why: 'not_agreed' };
  return artifacts.on ? { on: true } : { on: false, why: 'off' };
}

const SETTINGS_KEYS = 'agreement,hostId,on';
const AGREEMENT_KEYS = 'at,how,number';
const DIR_MODE = 0o700;
const JSON_INDENT = 2;

function agreementOf(file: string, value: unknown): FilesAgreement | null {
  if (value === null) return null;
  const fields =
    typeof value === 'object' && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : undefined;
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== AGREEMENT_KEYS)
    throw new RelayFileCorrupt(file);
  const { number, at, how } = fields;
  const numbered = typeof number === 'number' && Number.isInteger(number) && number >= 1;
  if (!numbered || typeof at !== 'string' || isoTime(at) === undefined || (how !== 'terminal' && how !== 'flag'))
    throw new RelayFileCorrupt(file);
  return { number, at, how };
}

function settingsOf(file: string, text: string): ArtifactSettings {
  const fields = objectOf(text);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== SETTINGS_KEYS)
    throw new RelayFileCorrupt(file);
  const { hostId, on } = fields;
  const agreement = agreementOf(file, fields['agreement']);
  if (typeof hostId !== 'string' || hostId === '' || typeof on !== 'boolean') throw new RelayFileCorrupt(file);
  return { hostId, on, agreement };
}

/** `ASHA_HOME/cloud/artifacts.json`. */
export class ArtifactFiles {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, 'artifacts.json');
  }

  /** The fields stored for this binding, or undefined: none stored, or stored for an earlier binding. */
  async stored(hostId: string): Promise<ArtifactSettings | undefined> {
    let text: string | undefined;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const stored = text === undefined ? undefined : settingsOf(this.file, text);
    return stored?.hostId === hostId ? stored : undefined;
  }

  async write(settings: ArtifactSettings): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify(settings, null, JSON_INDENT)}\n`);
  }
}
