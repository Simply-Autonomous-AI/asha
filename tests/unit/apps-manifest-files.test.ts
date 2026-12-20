// The application modules' `files` maps (docs/plans/archive/applications.md, Version 1, "The module and the build"): the
// committed map of every Application under modules/ (the Image Generation app's, modules/app_image_generation, among
// them) equals the one tools/apps/manifest-files.mts computes, that computation is exact on a fixture folder, and the tool
// finds the application modules by their kind and names none (docs/plans/chat.md R7, its names guard).

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applicationModules,
  manifestFiles,
  rewriteManifest,
  rewriteModules,
} from '../../tools/apps/manifest-files.mjs';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'asha-app-manifest-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'static'));
  writeFileSync(join(dir, 'module.json'), '{"id":"app_x","files":{"stale":"0"},"licence":{"id":"Apache-2.0"}}');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export {};\n');
  writeFileSync(join(dir, 'src', 'B.ts'), 'b\n');
  writeFileSync(join(dir, 'static', 'app.css'), '.asha-app {}\n');
  writeFileSync(join(dir, 'LICENSE'), 'licence\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('manifestFiles', () => {
  it('hashes every file but module.json, by relative path in code-unit order', () => {
    const files = manifestFiles(dir);
    expect(files).toEqual({
      LICENSE: sha('licence\n'),
      'src/B.ts': sha('b\n'),
      'src/app.ts': sha('export {};\n'),
      'static/app.css': sha('.asha-app {}\n'),
    });
    expect(Object.keys(files)).toEqual(['LICENSE', 'src/B.ts', 'src/app.ts', 'static/app.css']);
  });

  it('rewrites the map in place, keeping the other keys in their order', () => {
    rewriteManifest(dir);
    const text = readFileSync(join(dir, 'module.json'), 'utf8');
    expect(Object.keys(JSON.parse(text) as object)).toEqual(['id', 'files', 'licence']);
    expect((JSON.parse(text) as { files: unknown }).files).toEqual(manifestFiles(dir));
    expect(text.endsWith('}\n')).toBe(true);
  });
});

describe('applicationModules', () => {
  it('lists the folders of modules/ whose manifest is of kind Application, by name, and none that is not', () => {
    mkdirSync(join(dir, 'modules', 'b_app'), { recursive: true });
    mkdirSync(join(dir, 'modules', 'a_app'), { recursive: true });
    mkdirSync(join(dir, 'modules', 'a_plugin'), { recursive: true });
    mkdirSync(join(dir, 'modules', 'no_manifest'), { recursive: true });
    writeFileSync(join(dir, 'modules', 'b_app', 'module.json'), '{"id":"b_app","kind":"Application","files":{}}');
    writeFileSync(join(dir, 'modules', 'a_app', 'module.json'), '{"id":"a_app","kind":"Application","files":{}}');
    writeFileSync(join(dir, 'modules', 'a_plugin', 'module.json'), '{"id":"a_plugin","kind":"Plugin","files":{}}');
    writeFileSync(join(dir, 'modules', 'README'), 'not a module\n');
    expect(applicationModules(dir)).toEqual(['modules/a_app', 'modules/b_app']);
  });

  it('lists none for a tree with no modules folder', () => {
    expect(applicationModules(dir)).toEqual([]);
  });
});

describe('rewriteModules', () => {
  /** A tree of two Application modules and a Plugin, each with a stale map and a file. */
  function modules(): void {
    for (const [name, kind] of [
      ['a_app', 'Application'],
      ['b_app', 'Application'],
      ['c_plugin', 'Plugin'],
    ] as const) {
      mkdirSync(join(dir, 'modules', name), { recursive: true });
      writeFileSync(
        join(dir, 'modules', name, 'module.json'),
        `{"id":"${name}","kind":"${kind}","files":{"stale":"0"}}`,
      );
      writeFileSync(join(dir, 'modules', name, 'a.txt'), `${name}\n`);
    }
  }
  const mapOf = (name: string): unknown =>
    (JSON.parse(readFileSync(join(dir, 'modules', name, 'module.json'), 'utf8')) as { files: unknown }).files;

  it('rewrites every application module when it is given none, and no module of another kind', () => {
    modules();
    rewriteModules(dir, []);
    expect([mapOf('a_app'), mapOf('b_app'), mapOf('c_plugin')]).toEqual([
      { 'a.txt': sha('a_app\n') },
      { 'a.txt': sha('b_app\n') },
      { stale: '0' },
    ]);
  });

  it('rewrites the folders it is given alone, one joined to the root and one that is absolute', () => {
    modules();
    rewriteModules(dir, ['modules/b_app']);
    expect([mapOf('a_app'), mapOf('b_app')]).toEqual([{ stale: '0' }, { 'a.txt': sha('b_app\n') }]);
    rewriteModules(resolve(dir, 'elsewhere'), [join(dir, 'modules', 'a_app')]);
    expect(mapOf('a_app')).toEqual({ 'a.txt': sha('a_app\n') });
  });

  it('names the manifest it cannot read, whichever way it was found', () => {
    modules();
    writeFileSync(join(dir, 'modules', 'b_app', 'module.json'), '{ "id": ');
    expect(() => applicationModules(dir)).toThrow(/modules[\\/]b_app[\\/]module\.json/u);
    expect(() => {
      rewriteModules(dir, ['modules/b_app']);
    }).toThrow(/modules[\\/]b_app[\\/]module\.json/u);
  });
});

describe('the tree', () => {
  it("every application module's committed files map equals the recomputed one, the Image Generation app's among them", () => {
    const root = join(import.meta.dirname, '..', '..');
    const modules = applicationModules(root);
    expect(modules).toContain('modules/app_image_generation');
    for (const folder of modules) {
      const module = join(root, folder);
      const manifest = JSON.parse(readFileSync(join(module, 'module.json'), 'utf8')) as { files: unknown };
      expect([folder, manifest.files]).toEqual([folder, manifestFiles(module)]);
    }
  });
});
