// Cloud Connect 3's agreement and its three stored fields (the web plan cloud-connect-live-channels.md, "The agreement
// at login"; R1, R2, R36): the text `asha --login` shows, its number, and `ASHA_HOME/cloud/channels.json`, written only
// by the command line (`--login`, `--cloud channels off|watch|on`) and read by the daemon's relay every 2 s.
//
// The file names the host id it was set for, as relay.json does, so a mode of an earlier binding is not this one's.
// With none for this binding the mode is `off` with no agreement: a binding made before this project, or on a stage
// that did not offer channels, showed nobody the text (R1). A stored agreement for a text `agreementAccepted` refuses
// (agreement-number.ts: an earlier one than the oldest that counts, or a later one than the readable number) is read as none
// (R2; docs/plans/chat.md, "Consent"), and the daemon then answers `relay_off` with `not_agreed`.
//
// Beside it, `ASHA_HOME/cloud/channel-status.json`, written only by the daemon and read by `asha --cloud status`: the
// website's open sessions by their callers' hashes and when each opened, and the last say, answer or stop from the
// website (R36). It names the host id it was written for, as the others do.

import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { userIdProblem } from '../../shared/protocol.js';
import { writePrivateFile } from '../private-file/index.js';
import type { TranscriptFolder } from '../transcripts/index.js';
import { isSharedUser } from '../../shared/shared-user.js';
import { agreementAccepted, storedAgreement, type StoredAgreement } from './agreement-number.js';
import { isoTime, objectOf, shown } from './fields.js';
import { RelayFileCorrupt } from './relay-settings.js';

/** What a host lets its owner's browser do (R36). */
type ChannelMode = 'on' | 'watch' | 'off';
const CHANNEL_MODES: readonly ChannelMode[] = ['on', 'watch', 'off'];

/** How the agreement was given: Enter at a terminal, or the word `agree` (R1). */
type AgreementHow = 'terminal' | 'flag';

interface ChannelAgreement {
  /** The number of the text that was shown, as the file holds it. */
  readonly number: StoredAgreement;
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
 * The notice's `use` row (number 4, approved 2026-12-16, `chat-api-legal-sentences` (a)): what the website may do with
 * the applications that have an API of their own. `asha --cloud apps` says it in these words (R213).
 */
export const NOTICE_USE_ROW: readonly string[] = [
  "  use    this server's applications that have an API of their own: send them requests, read",
  '         their answers and live results, and start their team with a message; the people',
  '         you share this server with can too, each seeing only the conversations they started',
];

/** The notice's sentence on outside services (the same approval), which `asha --cloud apps` says too (R213). */
export const NOTICE_OUTSIDE_SERVICES: readonly string[] = [
  "An application's team may send what you type to outside services you have set up on this",
  'server; that goes from this server, not through SimplyAutonomous.AI, and what it uses',
  'counts against your account with them, whoever typed it.',
];

/** The agreement text of R1, with `<id>` the user its messages are posted as. */
export function agreementText(user: string): string {
  return [
    "Binding this server to your SimplyAutonomous.AI account lets that account's signed-in browser",
    '',
    "  read   this server's channels: the agents on them, every message, each model's reply",
    '         and its thinking as they are written, and each tool call with its arguments',
    "  see    this server's load: CPU use, GPU use, memory, free disk, the number of running",
    '         agents, the ids of the loaded models, the names of installed applications and',
    '         the progress of their jobs. The server measures its load every 15 seconds while',
    '         it runs and keeps the last 15 minutes in memory only. Your browser receives them',
    "         while this server's page is open, starting with the minutes it already holds.",
    '         While memory is low, you alone also see the short names of the programs using',
    '         the most memory and how much each uses, never their arguments, files or paths',
    "  write  to them: send a message to an agent, answer an agent's question, stop a channel",
    ...NOTICE_USE_ROW,
    '',
    "It travels encrypted between your browser and your server, through SimplyAutonomous.AI's",
    'servers, which deliver it and do not store it. The contents of files are not sent.',
    ...NOTICE_OUTSIDE_SERVICES,
    `Messages from the website are posted as the user ${user}.`,
    'Never read the code below to anyone, or type it on a page someone sent you:',
    'whoever enters it gets this access.',
    'Turn it down at any time on this machine:',
    '  asha --cloud channels watch   read only (the website sends applications nothing but reads)',
    '  asha --cloud channels off     neither read nor write',
    '  asha --cloud apps off         no application can start a team or send requests',
    '  asha --cloud telemetry off    no load figures',
    '',
    'Press Enter to agree and bind, or Ctrl-C to stop.',
  ].join('\n');
}

/** Why a user id cannot be the one `say` posts as (R1, R36): the command line's own words, or the cloud form's. */
export function sayUserProblem(user: string, isDefault = false): string | undefined {
  const problem = userIdProblem(user, { isDefault });
  if (problem !== undefined) return problem;
  return isSharedUser(user)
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
  return { number: storedAgreement(number), at, how };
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
  if (!agreementAccepted(settings.agreement?.number)) return { mode: 'off', reason: 'not_agreed' };
  return settings.mode === 'off' ? { mode: 'off', reason: 'off' } : { mode: settings.mode };
}

/** What a key of a website session may do (chat part 2, T7): everything, `GET` alone, or nothing. */
export type WebAccess = 'on' | 'watch' | 'off';

/**
 * The website's access to this server's applications, from what the relay's own mode is made of (its `modeOf`): the
 * stored settings, none of which is `off`; the stage's permission; and the applications' switch, `asha --cloud apps`.
 * `off` when any of them says so, else the mode the settings hold in force. The daemon's rules for a session key and the
 * relay read the same inputs through this one function, so the two cannot disagree.
 */
export function webAccessOf(settings: ChannelSettings | undefined, stageAllows: boolean, appsOn: boolean): WebAccess {
  if (settings === undefined || !stageAllows || !appsOn) return 'off';
  return effectiveMode(settings).mode;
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

  private get reportFile(): string {
    return join(this.dir, 'channel-status.json');
  }

  /** What the daemon last reported of the website for this binding, or undefined: none written, or for an earlier one. */
  async report(hostId: string): Promise<WebsiteReport | undefined> {
    let text: string | undefined;
    try {
      text = await readFile(this.reportFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const report = text === undefined ? undefined : reportOf(this.reportFile, text);
    return report?.hostId === hostId ? report : undefined;
  }

  async writeReport(report: WebsiteReport): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.reportFile, `${JSON.stringify(report, null, JSON_INDENT)}\n`);
  }
}

/** An action from the website that `--cloud status` names (R36). */
export type WebsiteAction = 'say' | 'answer' | 'stop';
const WEBSITE_ACTIONS: readonly WebsiteAction[] = ['say', 'answer', 'stop'];

/** What the daemon's relay last told of the website, for `--cloud status` (R36). */
export interface WebsiteReport {
  readonly hostId: string;
  /** When the daemon wrote it. */
  readonly at: string;
  /** Each open session: its caller's keyed hash, and when it opened. */
  readonly sessions: readonly { readonly cal: string; readonly openedAt: string }[];
  /** The last `say`, `answer` or `stop` from the website since the daemon started, or null. */
  readonly last: { readonly at: string; readonly cal: string; readonly action: WebsiteAction } | null;
}

/** What the relay reports: a {@link WebsiteReport} before it is stamped with its host and time. */
export type WebsiteReportBody = Pick<WebsiteReport, 'sessions' | 'last'>;

const REPORT_KEYS = 'at,hostId,last,sessions';
const SESSION_KEYS = 'cal,openedAt';
const LAST_KEYS = 'action,at,cal';

function recordOf(value: unknown, keys: string): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const fields = value as Readonly<Record<string, unknown>>;
  return Object.keys(fields).sort(byCodeUnit).join(',') === keys ? fields : undefined;
}

function sessionOf(value: unknown): WebsiteReport['sessions'][number] | undefined {
  const fields = recordOf(value, SESSION_KEYS);
  const cal = shown(fields?.['cal']);
  const openedAt = isoTime(fields?.['openedAt']);
  return cal === undefined || openedAt === undefined ? undefined : { cal, openedAt };
}

/** The last action, null for none, or undefined for a value of any other shape. */
function lastOf(value: unknown): WebsiteReport['last'] | undefined {
  if (value === null) return null;
  const fields = recordOf(value, LAST_KEYS);
  const cal = shown(fields?.['cal']);
  const at = isoTime(fields?.['at']);
  const action = WEBSITE_ACTIONS.find((each) => each === fields?.['action']);
  return cal === undefined || at === undefined || action === undefined ? undefined : { at, cal, action };
}

function reportOf(file: string, text: string): WebsiteReport {
  const fields = objectOf(text);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== REPORT_KEYS)
    throw new RelayFileCorrupt(file);
  const hostId = fields['hostId'];
  const at = isoTime(fields['at']);
  const listed = fields['sessions'];
  const sessions = Array.isArray(listed) ? listed.map(sessionOf) : undefined;
  const last = lastOf(fields['last']);
  if (
    typeof hostId !== 'string' ||
    hostId === '' ||
    at === undefined ||
    sessions === undefined ||
    last === undefined ||
    sessions.some((each) => each === undefined)
  )
    throw new RelayFileCorrupt(file);
  return { hostId, at, sessions: sessions as WebsiteReport['sessions'], last };
}

/** The relay's reports, written one after another, never throwing: a failure is logged (PRINCIPLES §11). */
export interface ChannelReporter {
  (report: WebsiteReportBody): void;
  /** Resolves when every report made so far has been written or has failed. */
  flushed(): Promise<void>;
}

/** The function the relay calls with each report, which stamps it with the bound host and the time and writes it. */
export function channelReporter(deps: {
  readonly files: Pick<ChannelFiles, 'writeReport'>;
  readonly hostId: () => Promise<string | undefined>;
  readonly logger: Logger;
  readonly now: () => number;
}): ChannelReporter {
  let chain: Promise<void> = Promise.resolve();
  const write = async (before: Promise<void>, body: WebsiteReportBody): Promise<void> => {
    await before;
    try {
      const hostId = await deps.hostId();
      if (hostId === undefined) return;
      await deps.files.writeReport({ hostId, at: new Date(deps.now()).toISOString(), ...body });
    } catch (error) {
      deps.logger.error('cloud.channel_report_failed', { error });
    }
  };
  return Object.assign(
    (body: WebsiteReportBody): void => {
      chain = write(chain, body);
    },
    { flushed: () => chain },
  );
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
