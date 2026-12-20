// The lock on the licence agreement file (the review of h-stalebuild, I-4): the daemon's route and every CLI command that agrees
// (`asha --accept-all-licenses`, `--cloud artifacts on`, `--login`) make their yes through `LicenceAgreements.agree`, which holds
// `<file>.lock` across the read, the check and the replacing rename. Before it, two processes' writes (a daemon's and the
// CLI's) read the same file and the last rename won: an entry, a legal record of a yes, was lost with no error. Raced here
// by writers in one process and by writers in processes of their own; the lock's refusal and a dead holder's lock are in
// cli-accept-all-licences.test.ts.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LicenceAgreements, writeLicenceAgreement } from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import type { LicenceAgreementFile } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { ALPHA_LICENSE, chatEntry, entryOf, removeTemps, temp, writeCatalogue } from '../helpers/licence-fixtures.js';

afterEach(removeTemps);

const ROOT = join(import.meta.dirname, '..', '..');
const CHILD = join(ROOT, 'tests', 'helpers', 'licence-writer-child.ts');
const REGISTER = join(ROOT, 'tools', 'demos', 'register.mjs');

/** A home whose agreement already holds the thumbnail container's notice, and a tree whose catalogue holds `models`. */
async function home(models: readonly string[]) {
  const dir = await temp('asha-lock-home-');
  const root = await temp('asha-lock-root-');
  await mkdir(join(root, 'catalogue'));
  for (const model of models)
    await writeCatalogue(root, model, chatEntry(model, { named: 'LICENSE', sha: ALPHA_LICENSE }));
  const file = join(dir, 'licence-agreement.json');
  await writeLicenceAgreement(file, entryOf({ licences: [], notices: [THUMBNAILER_NOTICE] }));
  return { dir, root, file };
}

/** The models the file's entries agree to, in the order they were written, the first entry's none among them. */
const agreedModels = (file: string): string[] =>
  (JSON.parse(readFileSync(file, 'utf8')) as LicenceAgreementFile).agreements.flatMap((entry) =>
    entry.licences.flatMap((licence) => licence.models.map((model) => model.id)),
  );

describe('two writers of the agreement, each with a yes of its own', () => {
  it('in one process: every yes of eight concurrent writers is in the file', async () => {
    const models = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const h = await home(models);
    const writers = models.map(
      () =>
        new LicenceAgreements({
          file: h.file,
          root: h.root,
          installed: new Map(),
          clock: () => new Date('2026-12-19T15:00:00.000Z'),
          logger: new RecordingLogger(),
        }),
    );
    const refusals = await Promise.all(
      writers.map((writer, i) =>
        writer.check(`writer ${String(i)}`, { recipes: [], team: null, models: [models[i] ?? ''] }),
      ),
    );
    const outcomes = await Promise.all(
      writers.map((writer, i) =>
        writer.agree(
          { how: 'flag', agreement: refusals[i]?.agreement ?? { licences: [], notices: [], digest: '' } },
          'test',
        ),
      ),
    );
    expect(outcomes.map((outcome) => outcome.ok)).toEqual(models.map(() => true));
    expect(agreedModels(h.file).toSorted((a, b) => a.localeCompare(b))).toEqual(models);
    // And the lock is let go of: nothing is left behind to refuse the next writer.
    expect(existsSync(`${h.file}.lock`)).toBe(false);
  });

  it('in processes of their own: every yes of four concurrent writers is in the file', async () => {
    const models = ['p0', 'p1', 'p2', 'p3'];
    const h = await home(models);
    const go = join(h.dir, 'go');
    const run = (
      model: string,
    ): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--experimental-transform-types',
            '--disable-warning=ExperimentalWarning',
            '--import',
            REGISTER,
            CHILD,
            h.file,
            h.root,
            model,
            join(h.dir, `ready-${model}`),
            go,
          ],
          { cwd: h.dir, env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' } },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString();
        });
        child.on('error', (error) => {
          reject(error);
        });
        child.on('close', (code) => {
          resolve({ code, out, err });
        });
      });
    const children = models.map(run);
    // Every child is ready, its refusal asked, before any makes its yes: the four yes's are then made together.
    const deadline = Date.now() + 30_000;
    while (!models.every((model) => existsSync(join(h.dir, `ready-${model}`)))) {
      if (Date.now() > deadline) throw new Error('the writers were not all ready in 30 s');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await import('node:fs/promises').then(({ writeFile }) => writeFile(go, 'go'));
    const results = await Promise.all(children);
    expect(results.map((r) => [r.code, r.err])).toEqual(models.map(() => [0, '']));
    expect(results.map((r) => r.out)).toEqual(models.map(() => '{"ok":true}\n'));
    expect(agreedModels(h.file).toSorted((a, b) => a.localeCompare(b))).toEqual(models);
    expect(existsSync(`${h.file}.lock`)).toBe(false);
  }, 60_000);
});
