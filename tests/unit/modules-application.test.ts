// The Application module kind (docs/plans/archive/applications.md, Version 1, R54; A39): the tree's app_image_generation
// manifest parses to its declaration, and each field R54 closes is refused naming the module and that field; so are the
// optional `api` and, since docs/plans/chat.md R25, `stageStandIn`, and every case of the facts' shared file
// (tests/fixtures/apps/facts-vectors.json, which the website holds as well) is run through the parse.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ManifestInvalid,
  parseAnyModuleManifest,
  parseModuleManifest,
  type ApplicationManifest,
} from '../../src/shared/modules.js';
import { visible } from '../../src/shared/visible.js';

const TREE_MANIFEST = join(import.meta.dirname, '..', '..', 'modules', 'app_image_generation', 'module.json');

/** One case of the shared file: a fact's value and the one problem its first refusal names, or null when it is taken. */
interface FactCase {
  readonly fact: 'title' | 'summary' | 'teams' | 'stage';
  readonly name: string;
  readonly value: unknown;
  readonly teams?: readonly string[];
  readonly problem: { readonly path: string; readonly detail: string } | null;
}

/** The cases the website's tests hold byte for byte (tests/fixtures/apps/facts-vectors.json). */
const FACT_CASES = (
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'apps', 'facts-vectors.json'), 'utf8')) as {
    readonly cases: readonly FactCase[];
  }
).cases;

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
      summary: 'Generate images on your own server and see the images you have made before.',
      entry: 'app.js',
      teams: ['image_generation'],
      contract: { major: 1, minMinor: 0 },
      stageStandIn: { module: 'suite_app_stage', as: 'image_generation' },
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

  it('parses an api of a member and a major (docs/plans/chat.md R6, ruling R1), and has none when it is absent', () => {
    const parsed = parseAnyModuleManifest(withApplication({ api: { member: 'chat', major: 1 } }), 'module.json');
    expect((parsed as ApplicationManifest).application.api).toEqual({ member: 'chat', major: 1 });
    expect('api' in (parseAnyModuleManifest(fixture(), 'module.json') as ApplicationManifest).application).toBe(false);
  });

  it('refuses an api with another field, a member that is no member name, or a major that is no whole number', () => {
    expect(refusal(withApplication({ api: { member: 'chat', major: 1, minor: 0 } }))).toEqual({
      module: 'app_fixture',
      field: 'application.api.minor',
      message: 'module app_fixture: application.api.minor: unknown field',
    });
    expect(refusal(withApplication({ api: { member: 'Chat', major: 1 } }))).toEqual({
      module: 'app_fixture',
      field: 'application.api.member',
      message: 'module app_fixture: application.api.member: "Chat" does not match /^[a-z][a-z0-9-]{0,31}$/',
    });
    expect(refusal(withApplication({ api: { member: 'chat', major: 1.5 } }))).toEqual({
      module: 'app_fixture',
      field: 'application.api.major',
      message: 'module app_fixture: application.api.major: must be a whole number from 0',
    });
    expect(refusal(withApplication({ api: { member: 'chat' } })).field).toBe('application.api.major');
    expect(refusal(withApplication({ api: 'chat' })).field).toBe('application.api');
  });

  it('parses a stageStandIn of the module that stands in and the module it is placed as, and has none when it is absent', () => {
    const stand = { module: 'suite_app_stage', as: 'image_generation' };
    const parsed = parseAnyModuleManifest(withApplication({ stageStandIn: stand }), 'module.json');
    expect((parsed as ApplicationManifest).application.stageStandIn).toEqual(stand);
    expect(
      'stageStandIn' in (parseAnyModuleManifest(fixture(), 'module.json') as ApplicationManifest).application,
    ).toBe(false);
  });

  it('refuses a stageStandIn with another field, a missing one, a name that is no module id, or a value that is no object', () => {
    const stand = { module: 'suite_app_stage', as: 'image_generation' };
    expect(refusal(withApplication({ stageStandIn: { ...stand, team: 'x' } }))).toEqual({
      module: 'app_fixture',
      field: 'application.stageStandIn.team',
      message: 'module app_fixture: application.stageStandIn.team: unknown field',
    });
    expect(refusal(withApplication({ stageStandIn: { module: stand.module } }))).toEqual({
      module: 'app_fixture',
      field: 'application.stageStandIn.as',
      message: 'module app_fixture: application.stageStandIn.as: missing',
    });
    expect(refusal(withApplication({ stageStandIn: { as: stand.as } })).field).toBe('application.stageStandIn.module');
    expect(refusal(withApplication({ stageStandIn: { ...stand, module: 'Suite-App-Stage' } }))).toEqual({
      module: 'app_fixture',
      field: 'application.stageStandIn.module',
      message:
        'module app_fixture: application.stageStandIn.module: "Suite-App-Stage" does not match /^[a-z][a-z0-9_]{0,31}$/',
    });
    expect(refusal(withApplication({ stageStandIn: { ...stand, as: `a${'b'.repeat(32)}` } })).field).toBe(
      'application.stageStandIn.as',
    );
    expect(refusal(withApplication({ stageStandIn: { ...stand, as: '' } })).message).toBe(
      'module app_fixture: application.stageStandIn.as: must be a non-empty string',
    );
    expect(refusal(withApplication({ stageStandIn: { ...stand, as: 7 } })).field).toBe('application.stageStandIn.as');
    expect(refusal(withApplication({ stageStandIn: 'suite_app_stage' }))).toEqual({
      module: 'app_fixture',
      field: 'application.stageStandIn',
      message: 'module app_fixture: application.stageStandIn: must be an object',
    });
    expect(refusal(withApplication({ stageStandIn: null })).field).toBe('application.stageStandIn');
  });

  it.each(FACT_CASES)('$name, as the manifest parse reads it', (c) => {
    const key = c.fact === 'stage' ? 'stageStandIn' : c.fact;
    const change = c.fact === 'stage' ? { teams: c.teams, stageStandIn: c.value } : { [key]: c.value };
    if (c.problem === null) {
      const parsed = parseAnyModuleManifest(withApplication(change), 'module.json') as ApplicationManifest;
      expect(parsed.application[key as 'title']).toEqual(c.value);
      return;
    }
    const field = `application.${key}${c.problem.path}`;
    expect(refusal(withApplication(change))).toEqual({
      module: 'app_fixture',
      field,
      message: visible(`module app_fixture: ${field}: ${c.problem.detail}`),
    });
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
