// The laddered fixture pack of the ladder tests (docs/plans/archive/image-generation.md R2–R6): two laddered commands in one
// host environment, as a manifest writes it and parsed, and a pack folder whose team names three local models and a
// provider's. Shared by tests/unit/ladder.test.ts and its internal twin tests/unit/ladder-tree.test.ts, whose one case
// takes a catalogue entry of the repository's image_generation pack as its template (docs/plans/archive/oss-release.md R12).

import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';

const sha = (content: string): string => createHash('sha256').update(content).digest('hex');

export type Raw = Record<string, unknown>;

/** A laddered rung as a manifest writes it. */
function rung(value: string, peakGiB: number, models: readonly string[], benchmarkSeconds = 30, steps = 4): Raw {
  return { value, peakGiB, benchmarkSeconds, steps, summary: `${value}: a fixture pipeline`, models };
}

/** A command of the `o1` host environment whose `pipeline` enum is `values`, laddered by `rungs`. */
function command(name: string, values: readonly string[], rungs: readonly Raw[], fallback: string): Raw {
  return {
    name,
    description: `The ${name} command.`,
    classes: [],
    timeoutMs: 60_000,
    env: 'o1',
    prefix: [],
    arguments: {
      prompt: { type: 'string', pattern: '^[a-z]{1,10}$', description: 'The prompt.' },
      pipeline: { type: 'enum', values, description: 'The rung.' },
      out: { type: 'path', mode: 'write', description: 'The output folder.' },
    },
    ladder: { argument: 'pipeline', default: fallback, rungs },
  };
}

/**
 * A pack with two laddered commands in one host environment: `generate` (9.6, 20 and 41 GiB) and `edit` (14.2 and
 * 44 GiB), so its floor is ceil(max(9.6, 14.2)) = 15; `m-shared` serves `mid` and `ebig`.
 */
export function ladderedPack(): Raw {
  return {
    id: 'pack_test',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-05' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [
      {
        id: 'o1',
        mode: 'host',
        python: '3.14',
        lock: 'python/o1/requirements.lock',
        licences: 'python/o1/licences.json',
        memoryGiB: 15,
        serve: { entry: 'python/o1/serve.py' },
      },
    ],
    commands: [
      command(
        'generate',
        ['small', 'mid', 'big'],
        [rung('small', 9.6, ['m-small']), rung('mid', 20, ['m-mid', 'm-shared']), rung('big', 41, ['m-big'])],
        'mid',
      ),
      command('edit', ['esmall', 'ebig'], [rung('esmall', 14.2, ['m-esmall']), rung('ebig', 44, ['m-shared'])], 'ebig'),
    ],
    files: Object.fromEntries(
      [
        'team.json',
        'writer.json',
        'python/o1/requirements.lock',
        'python/o1/licences.json',
        'python/o1/serve.py',
        ...['m-small', 'm-mid', 'm-shared', 'm-big', 'm-esmall'].map((id) => `catalogue/${id}.json`),
      ].map((path) => [path, sha(path)]),
    ),
  };
}

/** The pack parsed, as a TeamPackManifest. */
export function parsed(raw: Raw = ladderedPack()): TeamPackManifest {
  const manifest = parseModuleManifest(raw, 'module.json');
  if (manifest.kind !== 'TeamPack') throw new Error('not a TeamPack');
  return manifest;
}

/**
 * The pack folder `dir` (its catalogue/ already made): a team of director, writer, critic and outside, each a recipe
 * naming its model — qwen3-8b-q4_k_m twice, qwen3-vl-8b-instruct-q4_k_m, and a provider's bedrock_x/ministral.
 */
export async function writePackTeam(dir: string): Promise<void> {
  const recipe = (id: string, model: string): string =>
    JSON.stringify({
      id,
      image: 'default-image',
      description: `The ${id}.`,
      prompt: 'You help.',
      model,
      startupTimeoutMs: 60_000,
      messageTimeoutMs: 300_000,
      chat: { temperature: 0 },
      tools: [],
    });
  await writeFile(join(dir, 'director.json'), recipe('director', 'qwen3-8b-q4_k_m'));
  await writeFile(join(dir, 'writer.json'), recipe('writer', 'qwen3-8b-q4_k_m'));
  await writeFile(join(dir, 'critic.json'), recipe('critic', 'qwen3-vl-8b-instruct-q4_k_m'));
  await writeFile(join(dir, 'outside.json'), recipe('outside', 'bedrock_x/ministral'));
  await writeFile(
    join(dir, 'team.json'),
    JSON.stringify({
      id: 'pack_test',
      description: 'A team.',
      entry: 'director',
      members: ['director', 'writer', 'critic', 'outside'].map((name) => ({ name, recipe: `${name}.json` })),
    }),
  );
}
