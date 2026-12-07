// `asha --cloud inference on|off` and the inference lines of `asha --cloud status` (Cloud Connect 6, the web plan
// cloud-connect-inference.md, R38, R41). The switch is stored for this binding in `ASHA_HOME/cloud/inference.json`
// (inference-settings.ts), which the daemon reads every 2 seconds. The command checks only that each id is a chat model
// in the tree's catalogue; whether it is installed and its licence agreed are the daemon's checks at request time (R40).

import type { BindingStore } from '../daemon/cloud/binding.js';
import { InferenceFiles, readInferenceCommand } from '../daemon/cloud/inference-settings.js';
import type { RelayStatus } from '../daemon/cloud/relay-settings.js';
import { DefinitionError } from '../daemon/definitions/index.js';
import { EXIT } from '../shared/lines.js';
import type { HarnessPaths } from '../shared/paths.js';
import { visible } from '../shared/visible.js';
import type { Ctx } from './commands.js';
import { treeDefinitions } from './folders.js';

/** What `--cloud inference` reaches beyond the CLI's context: injected, so each is testable. */
export interface CloudInferenceIo {
  readonly files: Pick<InferenceFiles, 'stored' | 'write'>;
  /** Of `ids`, those that are chat models in the tree's catalogue (its packs included). */
  readonly chatModels: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
}

/** The production effects: the home's inference.json, and the tree's catalogue as the daemon resolves it. */
export function cloudInferenceIo(ctx: Ctx, paths: HarnessPaths): CloudInferenceIo {
  return {
    files: new InferenceFiles(paths.cloudDir),
    chatModels: async (ids) => {
      if (ids.length === 0) return new Set();
      const definitions = await treeDefinitions(ctx.root, paths, ctx.createLogger(paths));
      const chat = await Promise.all(
        ids.map(async (id) => {
          try {
            await definitions.chatModel(id);
            return id;
          } catch (error) {
            // Missing, unreadable or not a chat model: the command names it (R38).
            if (error instanceof DefinitionError) return undefined;
            throw error;
          }
        }),
      );
      return new Set(chat.filter((id) => id !== undefined));
    },
  };
}

/** What `--cloud`'s usage line adds where the command offers the verb. */
export const INFERENCE_USAGE = 'inference on models=<id>[,<id>…] [max=<1-4>]|off';

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';

/** The ids `models=` names, for the catalogue to be asked about: every word's, so a repeated one is still refused. */
function namedIds(words: readonly string[]): string[] {
  return words
    .filter((word) => word.startsWith('models='))
    .flatMap((word) => word.slice('models='.length).split(','))
    .filter((id) => id !== '');
}

/** `asha --cloud inference on models=<id>[,<id>…] [max=<n>]` or `off`, the words after `inference` (R38). */
export async function setInference(
  ctx: Ctx,
  store: Pick<BindingStore, 'readBinding'>,
  io: CloudInferenceIo,
  words: readonly string[],
): Promise<number> {
  const binding = await store.readBinding();
  if (binding === undefined) {
    ctx.stderr(NOT_BOUND);
    return EXIT.failed;
  }
  const command = readInferenceCommand(words, await io.chatModels(namedIds(words)));
  if (!command.ok) {
    ctx.stderr(`✗ ${visible(command.problem)}\n`);
    return EXIT.usage;
  }
  const { hostId } = binding;
  if (!command.on) {
    await io.files.write({ hostId, on: false, models: [], max: 0 });
    ctx.stdout(
      'Remote inference is off for this server. The daemon closes every inference session within 5 seconds.\n',
    );
    return EXIT.ok;
  }
  await io.files.write({ hostId, on: true, models: command.models, max: command.max });
  ctx.stdout(
    `Remote inference is on for this server: ${visible(command.models.join(', '))}, at most ${String(command.max)} requests at once.\n` +
      'The daemon reads it within 2 seconds.\n',
  );
  return EXIT.ok;
}

/** R41: whether remote inference is on, its models and `max`, and how many requests the daemon relayed since it started. */
export async function inferenceLines(
  io: CloudInferenceIo,
  hostId: string,
  status: RelayStatus | undefined,
): Promise<string[]> {
  const stored = await io.files.stored(hostId);
  const state =
    stored?.on === true
      ? `on, at most ${String(stored.max)} at once: ${stored.models.join(', ')}`
      : 'off (asha --cloud inference on models=<id> turns it on)';
  const relayed =
    status?.relayed === undefined
      ? 'not reported by the daemon yet'
      : `${String(status.relayed)} since the daemon started`;
  return [`inference:      ${state}`, `relayed:        ${relayed}`];
}
