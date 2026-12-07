// The models this machine hosts right now, as the live session's telemetry sample names them (the web plan
// cloud-connect-wake-telemetry R28, as amended 2026-12-06; the owner: "I just had the Image Generation team running and I
// know they're hosting multiple models, like HiDream and Qwen, but the Overview and Servers pages only show the server
// as hosting a single model."). Two sources, each what is loaded, never what an agent merely names:
// - the chat and embedding models llama.cpp serves and has ready (`ModelServer.loaded`): one unloaded for idleness is
//   gone from the next sample;
// - the pipeline each host environment's running server holds (`HostHoldings.held`, film-crew R33): the rung its last
//   answered call loaded, kept until that server exits (its idle stop at 600 s included).
// Each is named by its catalogue id or rung value, a display name from its catalogue entry or its rung's summary, its
// kind, its declared resident peak in GiB and the pack that holds it. Nothing of a conversation is in it.

import { displayNameOk, MODEL_ID, RUNG_NAME_MAX, wireName } from '../../shared/loaded-names.js';
import { byCodeUnit } from '../../shared/order.js';
import type { ServedEntry } from '../definitions/index.js';
import type { HeldRung } from '../modules/ladder.js';

/** What a loaded model does: a chat or embedding model, or a pipeline that draws, edits or animates. */
const MODEL_KINDS = ['chat', 'embedding', 'image', 'edit', 'video'] as const;
type ModelKind = (typeof MODEL_KINDS)[number];

/** One loaded model, as the sample's `loaded` carries it. */
export interface LoadedModel {
  /** The catalogue id (a chat or embedding model) or the rung's value (a pack's pipeline). */
  readonly id: string;
  /** Its display name, 1 to {@link RUNG_NAME_MAX} characters. */
  readonly name: string;
  readonly kind: ModelKind;
  /** Its declared resident peak, GiB. */
  readonly gib: number;
  /** The pack whose environment holds it; null for a model the harness serves itself. */
  readonly module: string | null;
}

/**
 * A chat or embedding model's display name: the last segment of its Hugging Face repository less a `-GGUF` suffix,
 * at most {@link RUNG_NAME_MAX} characters. "Qwen/Qwen3-VL-8B-Instruct-GGUF" is "Qwen3-VL-8B-Instruct".
 */
export function servedName(repo: string): string {
  const last = repo.slice(repo.lastIndexOf('/') + 1);
  // A `-GGUF` suffix in any case: matches "Qwen3-VL-8B-Instruct-GGUF" and "x-gguf"; rejects "GGUF-x" (not at the end).
  // https://regex101.com/?flavor=javascript&flags=i&regex=-gguf%24&testString=Qwen3-VL-8B-Instruct-GGUF%0AGGUF-x
  return last.replace(/-gguf$/i, '').slice(0, RUNG_NAME_MAX);
}

/**
 * A pipeline's kind: `edit` for a rung of a command named `edit`; `video` for one of an environment named `video`
 * (video_generation's); `image` otherwise (image_generation's `generate`).
 */
export function rungKind(env: string, command: string): ModelKind {
  if (command === 'edit') return 'edit';
  return env.slice(env.indexOf('/') + 1) === 'video' ? 'video' : 'image';
}

/** Every loaded model: the served ones in the order their servers started, then each environment's pipeline. */
export function loadedModels(served: readonly ServedEntry[], held: readonly HeldRung[]): LoadedModel[] {
  return [
    ...served.map((entry) => ({
      id: entry.id,
      name: servedName(entry.repo),
      kind: entry.kind,
      gib: entry.serve.residentPeakGiB,
      module: null,
    })),
    ...held.map((rung) => ({
      id: rung.rung,
      name: rung.name,
      kind: rungKind(rung.env, rung.command),
      gib: rung.peakGiB,
      module: rung.env.slice(0, rung.env.indexOf('/')),
    })),
  ];
}

/**
 * The most models a sample's `loaded` names. Eight at the validators' bounds are over the frame's 3,000 bytes, so the
 * sampler also drops the last until the sample fits (`HostMetrics`, review L1 of 00b42c194).
 */
const MAX_LOADED = 8;
/** The most GiB a loaded model's peak may say: a figure above it is no machine's. */
const MAX_GIB = 4_096;
const LOADED_KEYS = ['gib', 'id', 'kind', 'module', 'name'];

/** Why an entry was left out of a sample, as the log says it. */
const LOADED_DROPS = {
  id: 'its id is not a catalogue id or rung value',
  module: 'its pack is not a pack id',
  gib: `its peak is not a number of GiB from 0 to ${String(MAX_GIB)}`,
  cap: `a sample names at most ${String(MAX_LOADED)} loaded models`,
} as const;

/** What {@link wireLoaded} changed: an entry left out and why, or one whose name it made a display name. */
export type LoadedChange =
  | { readonly id: string; readonly dropped: string }
  | { readonly id: string; readonly renamed: { readonly from: string; readonly to: string } };

/** Why `model` cannot be sent as it is and is no name to fix, or undefined when it can. */
function dropOf(model: LoadedModel): string | undefined {
  if (!MODEL_ID.test(model.id)) return LOADED_DROPS.id;
  if (model.module !== null && !MODEL_ID.test(model.module)) return LOADED_DROPS.module;
  if (!Number.isFinite(model.gib) || model.gib < 0 || model.gib > MAX_GIB) return LOADED_DROPS.gib;
  return undefined;
}

/**
 * The loaded models as a sample may send them (review M1 of 00b42c194): one whose id, pack or peak breaks the wire rules
 * left out, a name that breaks them made one ({@link wireName}, its id when nothing is left), and the models past
 * {@link MAX_LOADED} left out, so {@link loadedListOk} always takes the list; each change said, for the log.
 */
export function wireLoaded(models: readonly LoadedModel[]): {
  readonly loaded: readonly LoadedModel[];
  readonly changes: readonly LoadedChange[];
} {
  const changes: LoadedChange[] = [];
  const kept = models.flatMap((model): LoadedModel[] => {
    const dropped = dropOf(model);
    if (dropped !== undefined) {
      changes.push({ id: model.id, dropped });
      return [];
    }
    if (displayNameOk(model.name)) return [model];
    const to = wireName(model.name, model.id);
    changes.push({ id: model.id, renamed: { from: model.name, to } });
    return [{ ...model, name: to }];
  });
  kept.slice(MAX_LOADED).forEach((model) => changes.push({ id: model.id, dropped: LOADED_DROPS.cap }));
  return { loaded: kept.slice(0, MAX_LOADED), changes };
}

/** One `loaded` entry of its form: exactly its five keys, each of its type and bounds. */
function loadedModelOk(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(entry).sort(byCodeUnit);
  if (keys.length !== LOADED_KEYS.length || keys.some((key, at) => key !== LOADED_KEYS[at])) return false;
  const { id, name, kind, gib, module } = entry;
  return (
    typeof id === 'string' &&
    MODEL_ID.test(id) &&
    typeof name === 'string' &&
    displayNameOk(name) &&
    MODEL_KINDS.some((each) => each === kind) &&
    typeof gib === 'number' &&
    Number.isFinite(gib) &&
    gib >= 0 &&
    gib <= MAX_GIB &&
    (module === null || (typeof module === 'string' && MODEL_ID.test(module)))
  );
}

/** A sample's `loaded` of its form: a list of at most {@link MAX_LOADED} entries, each {@link loadedModelOk}. */
export function loadedListOk(value: unknown): boolean {
  return Array.isArray(value) && value.length <= MAX_LOADED && value.every(loadedModelOk);
}
