// Cloud Connect 6's switch at the machine (the web plan cloud-connect-inference.md, R38): `ASHA_HOME/cloud/inference.json`,
// written only by `asha --cloud inference on models=<id>[,<id>…] [max=<n>]` and `asha --cloud inference off`, and read
// by the daemon's relay. Remote inference is off until it is run: a missing file, or one naming another binding's host
// id, reads as off. The command checks only that each id is a chat model in the catalogue; whether it is installed and
// its licence agreed are the daemon's checks at request time (R40).

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { writePrivateFile } from '../private-file/index.js';
import { objectOf } from './fields.js';
import { RelayFileCorrupt, readIfThere } from './relay-settings.js';

/** The most requests a host relays at once, across all its sessions (R38). */
const MAX_IN_FLIGHT = 4;
/** `max` when the command names none (R38). */
const DEFAULT_MAX = 2;
/** The most models the switch names: what one `inf_state` carries. */
const MAX_MODELS = 32;
const SETTINGS_KEYS = 'hostId,max,models,on';
const DIR_MODE = 0o700;
const JSON_INDENT = 2;

/** What `asha --cloud inference` stored for one binding (R38). */
export interface InferenceSettings {
  readonly hostId: string;
  readonly on: boolean;
  /** The catalogue ids a remote caller may use, in the order given. */
  readonly models: readonly string[];
  /** How many relayed requests may run at once on the host. */
  readonly max: number;
}

/** What an inference session's `inf_state` says (R38). */
export interface InferenceState {
  readonly on: boolean;
  readonly models: readonly string[];
  readonly max: number;
}

const OFF: InferenceState = { on: false, models: [], max: 0 };

function whole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

function modelsOk(models: unknown, on: boolean): models is readonly string[] {
  return (
    Array.isArray(models) &&
    models.length <= MAX_MODELS &&
    (models.length > 0 || !on) &&
    new Set(models).size === models.length &&
    models.every((each) => typeof each === 'string' && each !== '')
  );
}

function settingsOf(file: string, text: string): InferenceSettings {
  const fields = objectOf(text);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== SETTINGS_KEYS)
    throw new RelayFileCorrupt(file);
  const { hostId, on, models, max } = fields;
  if (typeof hostId !== 'string' || hostId === '' || typeof on !== 'boolean' || !modelsOk(models, on))
    throw new RelayFileCorrupt(file);
  if (!whole(max, on ? 1 : 0, MAX_IN_FLIGHT)) throw new RelayFileCorrupt(file);
  return { hostId, on, models, max };
}

/** `ASHA_HOME/cloud/inference.json` (R38). */
export class InferenceFiles {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, 'inference.json');
  }

  /** The settings stored for this binding, or undefined: none stored, or stored for another host id. */
  async stored(hostId: string): Promise<InferenceSettings | undefined> {
    const text = await readIfThere(this.file);
    const stored = text === undefined ? undefined : settingsOf(this.file, text);
    return stored?.hostId === hostId ? stored : undefined;
  }

  /** What an inference session is told: the stored switch for this binding, else off (R38). */
  async state(hostId: string): Promise<InferenceState> {
    const stored = await this.stored(hostId);
    return stored?.on === true ? { on: true, models: stored.models, max: stored.max } : OFF;
  }

  async write(settings: InferenceSettings): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify(settings, null, JSON_INDENT)}\n`);
  }
}

/**
 * The daemon's copy of the switch (R38): read again with the relay's switches, every 2 seconds, so that an inference
 * session's `inf_state` and each request's checks read it without waiting on a file. A file that is not the command's
 * reads as off, logged: a switch that lets a remote caller use this machine's models is never guessed on.
 */
export class InferenceSwitch {
  private current: InferenceState = OFF;

  constructor(
    private readonly files: Pick<InferenceFiles, 'state'>,
    private readonly logger: Logger,
  ) {}

  get state(): InferenceState {
    return this.current;
  }

  /** Reads the stored switch for this binding again. */
  async refresh(hostId: string): Promise<void> {
    try {
      this.current = await this.files.state(hostId);
    } catch (error) {
      this.logger.error('cloud.inference_settings_unreadable', { error });
      this.current = OFF;
    }
  }
}

/** What `asha --cloud inference …` asks for, or the problem in its words, worded for the command line (R38). */
export type InferenceCommand =
  | { readonly ok: true; readonly on: true; readonly models: readonly string[]; readonly max: number }
  | { readonly ok: true; readonly on: false }
  | { readonly ok: false; readonly problem: string };

const USAGE = 'usage: asha --cloud inference on models=<id>[,<id>…] [max=<1-4>] | asha --cloud inference off';

/**
 * Whole numbers 1 to 4, as `max=` takes them. Matches `"1"` and `"4"`; rejects `"0"`, `"5"`, `"02"` and `"2.0"`.
 * https://regex101.com/?regex=%5E%5B1-4%5D%24&testString=4
 */
const MAX_WORD = /^[1-4]$/;

function onCommand(words: readonly string[], chatModels: ReadonlySet<string>): InferenceCommand {
  const named = new Map<string, string>();
  for (const word of words) {
    const at = word.indexOf('=');
    const key = at === -1 ? word : word.slice(0, at);
    if (at === -1 || (key !== 'models' && key !== 'max') || named.has(key)) return { ok: false, problem: USAGE };
    named.set(key, word.slice(at + 1));
  }
  const list = named.get('models');
  if (list === undefined || list === '') return { ok: false, problem: `name the models: ${USAGE}` };
  const models = list.split(',');
  const unknown = models.filter((each) => !chatModels.has(each));
  if (unknown.length > 0)
    return {
      ok: false,
      problem: `not a chat model in the catalogue: ${unknown.join(', ')} (see the catalogue folder of the harness)`,
    };
  if (new Set(models).size !== models.length) return { ok: false, problem: 'a model is named twice' };
  if (models.length > MAX_MODELS) return { ok: false, problem: `at most ${String(MAX_MODELS)} models` };
  const maxWord = named.get('max');
  if (maxWord !== undefined && !MAX_WORD.test(maxWord))
    return { ok: false, problem: `max must be a whole number from 1 to ${String(MAX_IN_FLIGHT)}` };
  return { ok: true, on: true, models, max: maxWord === undefined ? DEFAULT_MAX : Number(maxWord) };
}

/** The words after `asha --cloud inference`, read against the catalogue's chat model ids (R38). */
export function readInferenceCommand(words: readonly string[], chatModels: ReadonlySet<string>): InferenceCommand {
  const [verb, ...rest] = words;
  if (verb === 'off') return rest.length === 0 ? { ok: true, on: false } : { ok: false, problem: USAGE };
  if (verb === 'on') return onCommand(rest, chatModels);
  return { ok: false, problem: USAGE };
}
