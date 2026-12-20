// docs/plans/archive/coding-team.md R35 (A33's manifest half): a TeamPack's manifest may list in `hosts` names from a closed
// set the harness holds, the three package registries, which the module install's summary prints as it prints a
// module's hosts. Any other name is still refused at load, and a pack that lists none reaches no network.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { installSummary } from '../../src/daemon/modules/install.js';
import { ManifestInvalid, PACK_REGISTRY_HOSTS, parseModuleManifest } from '../../src/shared/modules.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const REGISTRIES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];

const pack = (hosts: unknown): Record<string, unknown> => ({
  id: 'coding_test',
  kind: 'TeamPack',
  version: '0.1.0',
  licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
  hosts,
  secrets: [],
  cost: { model: 'local' },
  python: [],
  commands: [],
  files: { 'team.json': sha('{}'), 'director.json': sha('{}') },
});

describe("a TeamPack's registry hosts (coding-team R35, A33)", () => {
  it('holds exactly the three registries, in this order', () => {
    expect(PACK_REGISTRY_HOSTS).toStrictEqual(REGISTRIES);
  });

  it('parses a pack listing the three, keeping them as given', () => {
    const manifest = parseModuleManifest(pack(REGISTRIES), 'module.json');
    expect(manifest.kind).toBe('TeamPack');
    expect(manifest.hosts).toStrictEqual(REGISTRIES);
  });

  it('parses a pack listing one of them, and one listing none', () => {
    expect(parseModuleManifest(pack(['pypi.org']), 'module.json').hosts).toStrictEqual(['pypi.org']);
    expect(parseModuleManifest(pack([]), 'module.json').hosts).toStrictEqual([]);
  });

  it.each([
    ['a fourth name', [...REGISTRIES, 'example.com'], '"example.com"'],
    ['a registry by another name', ['registry.yarnpkg.com'], '"registry.yarnpkg.com"'],
    ['a wildcard', ['*.pythonhosted.org'], '"*.pythonhosted.org"'],
  ])('refuses %s at load, naming it and the set', (_, hosts, named) => {
    expect(() => parseModuleManifest(pack(hosts), 'module.json')).toThrow(
      new ManifestInvalid(
        'coding_test',
        'hosts',
        `${named} is not a package registry a team pack may list: registry.npmjs.org, pypi.org, files.pythonhosted.org (docs/plans/archive/coding-team.md R35)`,
      ),
    );
  });

  it('refuses a name twice, and hosts that are not a list', () => {
    expect(() => parseModuleManifest(pack(['pypi.org', 'pypi.org']), 'module.json')).toThrow(
      new ManifestInvalid('coding_test', 'hosts', 'names a host twice'),
    );
    expect(() => parseModuleManifest(pack('pypi.org'), 'module.json')).toThrow(
      new ManifestInvalid('coding_test', 'hosts', 'must be a list of host names ([] for none)'),
    );
  });

  it("prints the three in the install's summary as a module's hosts, and none for a pack with none", () => {
    const listed = installSummary(parseModuleManifest(pack(REGISTRIES), 'module.json'), {
      members: [],
      catalogue: [],
    });
    expect(listed.split('\n')[1]).toBe('  hosts:   registry.npmjs.org, pypi.org, files.pythonhosted.org');
    const none = installSummary(parseModuleManifest(pack([]), 'module.json'), { members: [], catalogue: [] });
    expect(none.split('\n')[1]).toBe('  hosts:   none (it reaches no network)');
  });
});

// A33's guard of the pack's manifest, modules/coding_team/module.json (held as module.pending.json until step 10,
// Answered 45), and of its twin's, modules/suite_coding_team/module.json (R29): each lists the three registries (R35),
// in that order, and is a local pack with no secret.
describe("the coding team's pack and its twin list the three registries (coding-team R29, R35, A33)", () => {
  it('modules/suite_coding_team/module.json lists the three, local, no secret, as the pack does', () => {
    const manifestOf = (id: string): ReturnType<typeof parseModuleManifest> => {
      const file = join(import.meta.dirname, '..', '..', 'modules', id, 'module.json');
      return parseModuleManifest(JSON.parse(readFileSync(file, 'utf8')), file);
    };
    const twin = manifestOf('suite_coding_team');
    expect([twin.id, twin.kind, twin.hosts, twin.secrets, twin.cost]).toStrictEqual([
      'suite_coding_team',
      'TeamPack',
      REGISTRIES,
      [],
      { model: 'local' },
    ]);
    expect(twin.hosts).toStrictEqual(manifestOf('coding_team').hosts);
  });

  it('modules/coding_team/module.json lists the three, local, no secret', () => {
    const file = join(import.meta.dirname, '..', '..', 'modules', 'coding_team', 'module.json');
    const manifest = parseModuleManifest(JSON.parse(readFileSync(file, 'utf8')), file);
    expect([manifest.id, manifest.kind, manifest.hosts, manifest.secrets, manifest.cost]).toStrictEqual([
      'coding_team',
      'TeamPack',
      REGISTRIES,
      [],
      { model: 'local' },
    ]);
  });
});
