// The Application module kind (docs/plans/applications.md, Version 1, R54; A39): the tree's app_image_generation
// manifest parses to its declaration, and each field R54 closes is refused naming the module and that field.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ManifestInvalid,
  parseAnyModuleManifest,
  parseModuleManifest,
  type ApplicationManifest,
} from '../../src/shared/modules.js';

const TREE_MANIFEST = join(import.meta.dirname, '..', '..', 'modules', 'app_image_generation', 'module.json');

/** A whole Application manifest, valid, for one field to be changed. */
function fixture(): Record<string, unknown> {
  return {
    id: 'app_fixture',
    kind: 'Application',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-12-03' },
    application: {
      slug: 'fixture',
      title: 'Fixture',
      summary: 'A fixture application.',
      entry: 'app.js',
      teams: ['image_generation'],
      contract: { major: 1, minMinor: 0 },
    },
    files: { 'src/app.ts': 'a'.repeat(64) },
  };
}

function withApplication(change: Record<string, unknown>): Record<string, unknown> {
  const raw = fixture();
  return { ...raw, application: { ...(raw['application'] as Record<string, unknown>), ...change } };
}

/** The refusal `raw` gets: its module, field and message. */
function refusal(raw: unknown): { readonly module: string; readonly field: string; readonly message: string } {
  try {
    parseAnyModuleManifest(raw, 'module.json', 'app_fixture');
  } catch (error) {
    if (!(error instanceof ManifestInvalid)) throw error;
    return { module: error.module, field: error.field, message: error.message };
  }
  throw new Error('the manifest was accepted');
}

describe('the Application kind (R54, A39)', () => {
  it("parses the tree's app_image_generation manifest to its declaration", () => {
    const raw: unknown = JSON.parse(readFileSync(TREE_MANIFEST, 'utf8'));
    const manifest = parseAnyModuleManifest(raw, TREE_MANIFEST, 'app_image_generation') as ApplicationManifest;
    expect(manifest.kind).toBe('Application');
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.application).toEqual({
      slug: 'image-generation',
      title: 'Image Generation',
      summary: 'Make a picture from words, or edit one, and watch the team work.',
      entry: 'app.js',
      teams: ['image_generation'],
      contract: { major: 1, minMinor: 0 },
    });
  });

  it('parses the fixture exactly', () => {
    expect(parseAnyModuleManifest(fixture(), 'module.json', 'app_fixture')).toEqual({
      id: 'app_fixture',
      kind: 'Application',
      version: '0.1.0',
      files: { 'src/app.ts': 'a'.repeat(64) },
      licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0.txt', read: '2026-12-03' },
      application: {
        slug: 'fixture',
        title: 'Fixture',
        summary: 'A fixture application.',
        entry: 'app.js',
        teams: ['image_generation'],
        contract: { major: 1, minMinor: 0 },
      },
    });
  });

  it('refuses an unknown application field, naming the module and the field', () => {
    expect(refusal(withApplication({ icon: 'x.svg' }))).toEqual({
      module: 'app_fixture',
      field: 'application.icon',
      message: 'module app_fixture: application.icon: unknown field',
    });
  });

  it('refuses the slug "Bad"', () => {
    expect(refusal(withApplication({ slug: 'Bad' }))).toEqual({
      module: 'app_fixture',
      field: 'application.slug',
      message: 'module app_fixture: application.slug: "Bad" does not match /^[a-z][a-z0-9-]{0,27}$/',
    });
  });

  it('refuses a slug of 29 characters, whose channel would pass 32', () => {
    expect(refusal(withApplication({ slug: `a${'b'.repeat(28)}` })).field).toBe('application.slug');
    expect(parseAnyModuleManifest(withApplication({ slug: `a${'b'.repeat(27)}` }), 'module.json').kind).toBe(
      'Application',
    );
  });

  it('refuses an empty teams', () => {
    expect(refusal(withApplication({ teams: [] }))).toEqual({
      module: 'app_fixture',
      field: 'application.teams',
      message: 'module app_fixture: application.teams: must be 1 to 8 module ids',
    });
  });

  it('refuses nine teams and a team named twice', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `team_${String(i)}`);
    expect(refusal(withApplication({ teams: nine })).field).toBe('application.teams');
    expect(refusal(withApplication({ teams: ['a', 'a'] })).message).toBe(
      'module app_fixture: application.teams: names a module twice',
    );
  });

  it('refuses a title of 41 characters and takes one of 40', () => {
    expect(refusal(withApplication({ title: 't'.repeat(41) }))).toEqual({
      module: 'app_fixture',
      field: 'application.title',
      message: 'module app_fixture: application.title: must be 1 to 40 characters with no control character',
    });
    expect(parseAnyModuleManifest(withApplication({ title: 't'.repeat(40) }), 'module.json').kind).toBe('Application');
  });

  it('refuses a summary of 201 characters', () => {
    expect(refusal(withApplication({ summary: 's'.repeat(201) })).message).toBe(
      'module app_fixture: application.summary: must be 1 to 200 characters with no control character',
    );
  });

  it('refuses an entry that is not a relative .js path', () => {
    expect(refusal(withApplication({ entry: 'app.ts' })).message).toBe(
      'module app_fixture: application.entry: "app.ts" must be a relative .js path',
    );
    expect(refusal(withApplication({ entry: '../app.js' })).field).toBe('application.entry');
  });

  it('refuses a contract that is not two whole numbers from 0', () => {
    expect(refusal(withApplication({ contract: { major: 1, minMinor: -1 } })).message).toBe(
      'module app_fixture: application.contract.minMinor: must be a whole number from 0',
    );
    expect(refusal(withApplication({ contract: { major: 1.5, minMinor: 0 } })).field).toBe(
      'application.contract.major',
    );
    expect(refusal(withApplication({ contract: { major: 1 } })).field).toBe('application.contract.minMinor');
  });

  it('refuses a top-level commands, naming it', () => {
    expect(refusal({ ...fixture(), commands: [] })).toEqual({
      module: 'app_fixture',
      field: 'commands',
      message: 'module app_fixture: commands: an Application declares no tools, models, hosts, secrets or code',
    });
  });

  for (const key of ['tools', 'models', 'hosts', 'secrets', 'python', 'executable', 'entry'])
    it(`refuses a top-level ${key}, naming it`, () => {
      expect(refusal({ ...fixture(), [key]: [] }).field).toBe(key);
    });

  it('refuses a missing application', () => {
    const raw = fixture();
    delete raw['application'];
    expect(refusal(raw).message).toBe('module app_fixture: application: missing');
  });

  it('is refused by the module parse, which installs and loads modules', () => {
    expect(() => parseModuleManifest(fixture(), 'module.json')).toThrow(
      'module app_fixture: kind: an Application is served from the tree, never installed or run as a module',
    );
  });
});
