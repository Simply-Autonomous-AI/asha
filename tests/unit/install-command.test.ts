// The command a refusal names (host-pack-auto-install R5): a module the repository ships by its own folder, any other
// by a description, and the tree's ids as the daemon reads them — over the repository's own modules/ and a scratch root.

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { installCommand, treeModuleIds } from '../../src/daemon/modules/install-command.js';

describe('installCommand', () => {
  it('names modules/<id> for a module the tree ships, and describes the folder of any other', () => {
    const tree = new Set(['image_generation']);
    expect(installCommand('image_generation', tree)).toBe('asha --install-module path=modules/image_generation --yes');
    expect(installCommand('mine', tree)).toBe('asha --install-module path=<the folder holding module mine> --yes');
  });
});

describe('treeModuleIds', () => {
  // Over the repository's own modules/: tests/unit/install-command-tree.test.ts, since its subject, image_generation,
  // is a pack the public export leaves out (docs/plans/archive/oss-release.md R12).
  it('is every folder of modules/ holding a module.json, and nothing for a root without modules/', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-tree-ids-'));
    try {
      expect([...(await treeModuleIds(root))]).toEqual([]);
      await mkdir(join(root, 'modules', 'a_tool'), { recursive: true });
      await writeFile(join(root, 'modules', 'a_tool', 'module.json'), '{}');
      // A folder with no module.json is no module, and neither is a plain file.
      await mkdir(join(root, 'modules', 'notes'));
      await writeFile(join(root, 'modules', 'README.md'), 'not a module');
      expect([...(await treeModuleIds(root))]).toEqual(['a_tool']);
      // A module.json that is a folder is no manifest: the cond-expr's other arm.
      await mkdir(join(root, 'modules', 'odd', 'module.json'), { recursive: true });
      // A module.json under a plain file stats ENOTDIR: no module either.
      await writeFile(join(root, 'modules', 'flat'), 'a file');
      expect([...(await treeModuleIds(root))]).toEqual(['a_tool']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rethrows a modules/ that cannot be read for any reason but its absence: a plain file (ENOTDIR), unreadable (EACCES)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-tree-ids-'));
    const dir = join(root, 'modules');
    try {
      await writeFile(dir, 'not a folder');
      await expect(treeModuleIds(root)).rejects.toMatchObject({ code: 'ENOTDIR', syscall: 'scandir', path: dir });
      await rm(dir);
      await mkdir(dir);
      await chmod(dir, 0o000);
      await expect(treeModuleIds(root)).rejects.toMatchObject({ code: 'EACCES', syscall: 'scandir', path: dir });
    } finally {
      await chmod(dir, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rethrows a module.json whose stat fails for any reason but ENOENT/ENOTDIR (a symlink loop, ELOOP)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-tree-ids-'));
    const manifest = join(root, 'modules', 'loop', 'module.json');
    try {
      await mkdir(join(root, 'modules', 'loop'), { recursive: true });
      await symlink(manifest, manifest);
      await expect(treeModuleIds(root)).rejects.toMatchObject({ code: 'ELOOP', syscall: 'stat', path: manifest });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
