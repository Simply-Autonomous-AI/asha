// The application module's `files` map (docs/plans/applications.md, Version 1, "The module and the build"): the
// committed map of modules/app_image_generation/module.json equals the one tools/apps/manifest-files.mts computes, and
// that computation is exact on a fixture folder.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { APP_MODULE, manifestFiles, rewriteManifest } from '../../tools/apps/manifest-files.mjs';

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

describe('the tree', () => {
  it("modules/app_image_generation/module.json's files equal the recomputed map", () => {
    const module = join(import.meta.dirname, '..', '..', APP_MODULE);
    const manifest = JSON.parse(readFileSync(join(module, 'module.json'), 'utf8')) as { files: unknown };
    expect(manifest.files).toEqual(manifestFiles(module));
  });
});
