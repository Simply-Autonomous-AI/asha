// Cloud Connect 3's agreement and its three stored fields (the web plan cloud-connect-live-channels.md, "The agreement
// at login"; R1, R2, R36): the text `asha --login` shows, its number, and `ASHA_HOME/cloud/channels.json`, written only
// by the command line (`--login`, `--cloud channels off|watch|on`) and read by the daemon's relay every 2 s.
//
// The file names the host id it was set for, as relay.json does, so a mode of an earlier binding is not this one's.
// With none for this binding the mode is `off` with no agreement: a binding made before this project, or on a stage
// that did not offer channels, showed nobody the text (R1). A stored agreement for an older text than AGREEMENT_NUMBER
// is read as none (R2), and the daemon then answers `relay_off` with `not_agreed`.

import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import { userIdProblem } from '../../shared/protocol.js';
import { writePrivateFile } from '../private-file/index.js';
import type { TranscriptFolder } from '../transcripts/index.js';
import { OTHER_ACCOUNT_USER } from './channel-content.js';
import { isoTime, objectOf } from './fields.js';
import { RelayFileCorrupt } from './relay-settings.js';

/** What a host lets its owner's browser do (R36). */
type ChannelMode = 'on' | 'watch' | 'off';
const CHANNEL_MODES: readonly ChannelMode[] = ['on', 'watch', 'off'];

/** How the agreement was given: Enter at a terminal, or the word `agree` (R1). */
type AgreementHow = 'terminal' | 'flag';

interface ChannelAgreement {
  /** The number of the text that was shown. */
  readonly number: number;
  readonly at: string;
  readonly how: AgreementHow;
}

/** The three stored fields of one binding (R1, R36). */
export interface ChannelSettings {
  readonly hostId: string;
  readonly mode: ChannelMode;
  readonly agreement: ChannelAgreement | null;
  /** The daemon user a `say` from the owner's browser is posted as. */
  readonly user: string;
}

/**
 * The agreement's number (R36): raised whenever AGREEMENT_LINES changes, which the unit test pins to the text's
 * sha256, so changing the text without it fails.
 */
export const AGREEMENT_NUMBER = 1;

/** The agreement text of R1, with `<id>` the user its messages are posted as. */
export function agreementText(user: string): string {
  return [
    "Binding this server to your SimplyAutonomous.AI account lets that account's signed-in browser",
    '',
    "  read   this server's channels: the agents on them, every message, each model's reply",
    '         and its thinking as they are written, and each tool call with its arguments',
    "  see    this server's load while its page is open: CPU, memory, free disk, the number",
    '         of running agents and the ids of the loaded models',
    "  write  to them: send a message to an agent, answer an agent's question, stop a channel",
    '',
    "It travels encrypted between your browser and your server, through SimplyAutonomous.AI's",
    'servers, which deliver it and do not store it. The contents of files are not sent.',
    `Messages from the website are posted as the user ${user}.`,
    'Never read the code below to anyone, or type it on a page someone sent you:',
    'whoever enters it gets this access.',
    'Turn it down at any time on this machine:',
    '  asha --cloud channels watch   read only',
    '  asha --cloud channels off     neither read nor write',
    '  asha --cloud telemetry off    no load figures',
    '',
    'Press Enter to agree and bind, or Ctrl-C to stop.',
  ].join('\n');
}

/** Why a user id cannot be the one `say` posts as (R1, R36): the command line's own words, or the cloud form's. */
export function sayUserProblem(user: string, isDefault = false): string | undefined {
  const problem = userIdProblem(user, { isDefault });
  if (problem !== undefined) return problem;
  return OTHER_ACCOUNT_USER.test(user)
    ? `${user} has the form of another account's id on a shared server (c and 31 hexadecimal characters); choose another with user=<id>`
    : undefined;
}

const SETTINGS_KEYS = 'agreement,hostId,mode,user';
const AGREEMENT_KEYS = 'at,how,number';
const DIR_MODE = 0o700;
const JSON_INDENT = 2;

/** The stored agreement, or null; a value of any other shape is a corrupt file. */
function agreementOf(file: string, value: unknown): ChannelAgreement | null {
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

function settingsOf(file: string, text: string): ChannelSettings {
  const fields = objectOf(text);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== SETTINGS_KEYS)
    throw new RelayFileCorrupt(file);
  const { hostId, mode, user } = fields;
  const agreement = agreementOf(file, fields['agreement']);
  const known = CHANNEL_MODES.find((each) => each === mode);
  if (
    typeof hostId !== 'string' ||
    hostId === '' ||
    known === undefined ||
    typeof user !== 'string' ||
    sayUserProblem(user) !== undefined
  )
    throw new RelayFileCorrupt(file);
  return { hostId, mode: known, agreement, user };
}

/** What the relay acts on: the mode in force, and why it is off when it is (R2). */
export function effectiveMode(
  settings: ChannelSettings,
): { readonly mode: 'on' | 'watch' } | { readonly mode: 'off'; readonly reason: 'off' | 'not_agreed' } {
  if (settings.agreement?.number !== AGREEMENT_NUMBER) return { mode: 'off', reason: 'not_agreed' };
  return settings.mode === 'off' ? { mode: 'off', reason: 'off' } : { mode: settings.mode };
}

/** `ASHA_HOME/cloud/channels.json`. */
export class ChannelFiles {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, 'channels.json');
  }

  /** The fields stored for this binding, or undefined: none stored, or stored for an earlier binding. */
  async stored(hostId: string): Promise<ChannelSettings | undefined> {
    let text: string | undefined;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const stored = text === undefined ? undefined : settingsOf(this.file, text);
    return stored?.hostId === hostId ? stored : undefined;
  }

  /** This binding's fields: those stored for it, else `off`, no agreement and `user` given. */
  async settings(hostId: string, user: string): Promise<ChannelSettings> {
    return (await this.stored(hostId)) ?? { hostId, mode: 'off', agreement: null, user };
  }

  async write(settings: ChannelSettings): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify(settings, null, JSON_INDENT)}\n`);
  }
}

/** The most of one day file a subscribe reads, from its end (R10): the newest 50 messages are near it. */
export const HISTORY_TAIL_BYTES = 16 * 1_024 * 1_024;
const DAYS_READ = 2;

/** The last `bytes` of a file, from its first whole line when it was cut. */
async function tailOf(file: string, bytes: number): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    await handle.close();
  }
}

/**
 * Every record of a channel's two newest transcript day files, oldest first (R10), each read from its last 16 MiB.
 * A line that is not JSON is the one the writer is appending now, or a cut one: it is given as null, which no reader
 * takes for a message, and the relay counts it.
 */
export async function channelHistory(folder: TranscriptFolder, channel: string): Promise<readonly unknown[]> {
  const days = folder.dayFiles(channel).slice(-DAYS_READ);
  const texts = await Promise.all(days.map((day) => tailOf(join(folder.channelDir(channel), day), HISTORY_TAIL_BYTES)));
  return texts.flatMap((text) =>
    text
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }),
  );
}
