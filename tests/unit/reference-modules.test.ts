// The committed reference modules and the harness's own images (docs/plans/archive/extension-modules.md R24, R27, R37; A37):
// plain JavaScript with no npm dependency and no build output, every file's sha256 equal to its module.json entry
// (recomputed here, never copied), every manifest valid by the same parser the installer uses, and the harness's own
// images out of reach of `--launch image=`.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { Definitions, UnknownImage } from '../../src/daemon/definitions/index.js';
import { licencesOffAllowlist, parseAnyModuleManifest, parseModuleManifest } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  CHECKER_ONLY_ENTRIES,
  PACK_IN_PROGRESS_FILES,
  checkerOnlyEntries,
  packInProgressFiles,
} from '../helpers/module-folders.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { referenceModuleIds } from '../helpers/tree-tables.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODULES = join(ROOT, 'modules');

/**
 * `source`'s static imports (an `import` at a line's start, whitespace-indented or not) and dynamic `import(`/
 * `require(` calls, as `.match()` would return them, or `null` for none — scanned line by line, never by
 * `/^\s*import\s|\bimport\(|\brequire\(/gm`, whose leading `\s*`, retried at every position under the `g` flag,
 * is scslre's "Move" ambiguity (sonarjs/super-linear-regex). Null-vs-non-null, all this caller reads, confirmed
 * equal to that regex's by a fuzz comparison of 1,000,000 random strings before this change.
 */
function importOrRequireMatches(source: string): string[] | null {
  const found: string[] = [];
  const lines = source.split('\n');
  lines.forEach((line, i) => {
    const trimmed = line.trimStart();
    const followedByNewline = i < lines.length - 1;
    if (trimmed === 'import' && followedByNewline) found.push('import\n');
    else if (trimmed.startsWith('import') && /\s/.test(trimmed[6] ?? '')) found.push(trimmed.slice(0, 7));
    for (const m of line.matchAll(/\bimport\(|\brequire\(/g)) found.push(m[0]);
  });
  return found.length === 0 ? null : found;
}

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    )
    .sort(byCodeUnit);
}

// Every directory in modules/ is a reference module but NOT_MODULES, and the list below is exact, so one without a
// module.json fails. NOT_MODULES are the retired Non-neural 3D Modeler's checker, which holds no module.json and
// exactly CHECKER_ONLY_ENTRIES (docs/plans/archive/nonneural-3d-modeler-removal.md R4), and each pack in progress, which holds
// exactly its PACK_IN_PROGRESS_FILES (tests/helpers/module-folders.ts says which and why).
const ids = referenceModuleIds(MODULES);

describe('the reference modules in modules/ (A37)', () => {
  it('are exactly the Chat and Image Generation applications and team packs, tavily, bedrock, the aws_cli plugin, the image team pack’s suite variant, the Chat twin, the jobs suite pack, the model training twin, and the coding team pack and its twin, of those the public export ships', () => {
    // The image team pack ships from 0.2.11 (its notice shown by the licence agreement). The pack it leaves out,
    // video_generation, and the film crew's suite variant
    // suite_video_generation, are tests/unit/reference-modules-tree.test.ts's (docs/plans/archive/oss-release.md R12; the
    // owner's answer to oss-0-2-8-film-crew).
    // Chat's application, team pack and scripted twin ship since its hold was emptied (docs/plans/chat.md T28). An
    // application the release and the public export hold back is no id here: `shipsPublicly` leaves it out by the list
    // of what is held back, and the per-module cases below read it whole wherever it is.
    expect(ids.filter((id) => shipsPublicly(`modules/${id}/`))).toEqual([
      'app_chat',
      'app_image_generation',
      'aws_cli',
      'bedrock',
      'chat',
      'coding_team',
      'image_generation',
      'suite_app_chat',
      'suite_app_stage',
      'suite_coding_team',
      'suite_image_generation',
      'suite_jobs',
      'suite_model_training',
      'tavily',
    ]);
  });

  it('beside them, modules/modeler_3d holds the checker alone, checks/ and python/csg/, and no module.json (R4)', () => {
    expect(checkerOnlyEntries(MODULES)).toEqual(CHECKER_ONLY_ENTRIES);
  });

  it('beside them, each pack in progress holds exactly its files and no module.json (tests/helpers/module-folders.ts)', () => {
    expect(packInProgressFiles(MODULES)).toEqual(PACK_IN_PROGRESS_FILES);
  });

  for (const id of ids) {
    describe(id, () => {
      const dir = join(MODULES, id);
      const raw = JSON.parse(readFileSync(join(dir, 'module.json'), 'utf8')) as Record<string, unknown>;

      // An Application parses by the tree's parse, which the installer's refuses (docs/plans/archive/applications.md R54).
      const application = raw['kind'] === 'Application';

      it("parses with the installer's parser (an Application with the tree's), its id the directory's, every licence on the allowlist", () => {
        if (application) {
          const manifest = parseAnyModuleManifest(raw, `modules/${id}/module.json`, id);
          expect(manifest.id).toBe(id);
          expect(manifest.licence.id).toBe('Apache-2.0');
          return;
        }
        const manifest = parseModuleManifest(raw, `modules/${id}/module.json`, id);
        expect(manifest.id).toBe(id);
        expect(licencesOffAllowlist(manifest)).toEqual([]);
      });

      it("lists every file it holds but module.json, and each sha256 equals the file's, recomputed", () => {
        const files = raw['files'] as Record<string, string>;
        expect(filesUnder(dir).filter((f) => f !== 'module.json')).toEqual(Object.keys(files).sort(byCodeUnit));
        for (const [file, sha] of Object.entries(files)) {
          expect({
            file,
            sha256: createHash('sha256')
              .update(readFileSync(join(dir, file)))
              .digest('hex'),
          }).toEqual({ file, sha256: sha });
        }
      });

      it('holds no node_modules and no build output', () => {
        expect(existsSync(join(dir, 'node_modules'))).toBe(false);
        expect(existsSync(join(dir, 'dist'))).toBe(false);
        // An Application's page is TypeScript under src/, compiled by the build into dist/apps/ (R55), never here.
        const source = (f: string): boolean => application && f.startsWith('src/') && f.endsWith('.ts');
        expect(filesUnder(dir).filter((f) => /\.(ts|mts|cts|map)$/.test(f) && !source(f))).toEqual([]);
      });

      if (id === 'tavily' || id === 'bedrock') {
        it('is plain ES-module JavaScript whose package-lock.json lists no package and which imports nothing', () => {
          const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as {
            packages: Record<string, unknown>;
          };
          expect(Object.keys(lock.packages)).toEqual(['']);
          const source = readFileSync(join(dir, 'index.mjs'), 'utf8');
          expect(importOrRequireMatches(source)).toBeNull();
        });
      }
    });
  }

  it('no reference secret value or real key prefix is committed in any module file (R24)', () => {
    for (const id of ids) {
      for (const file of filesUnder(join(MODULES, id))) {
        const text = readFileSync(join(MODULES, id, file), 'utf8');
        expect({
          file: `${id}/${file}`,
          found: text.match(/tvly-[A-Za-z0-9]|AKIA[0-9A-Z]{12}|ASIA[0-9A-Z]{12}/g),
        }).toEqual({ file: `${id}/${file}`, found: null });
      }
    }
  });
});

describe('harness-images/ (R37; the Python bases, 3d-modeler R5)', () => {
  it('holds the module base, the egress proxy, the plugin base and the two Python bases, each with a Dockerfile', () => {
    const names = readdirSync(join(ROOT, 'harness-images'))
      .filter((n) => statSync(join(ROOT, 'harness-images', n)).isDirectory())
      .sort(byCodeUnit);
    expect(names).toEqual(['egress-proxy', 'module-base', 'plugin-base', 'python-base-3.13', 'python-base-3.14']);
    for (const name of names) expect(existsSync(join(ROOT, 'harness-images', name, 'Dockerfile'))).toBe(true);
  });

  it('none of them is an agent image: Definitions.image refuses each name with UnknownImage', async () => {
    const definitions = new Definitions(ROOT);
    // Every folder on disk, so a harness image added later is checked too (R1-SEM-009).
    const names = readdirSync(join(ROOT, 'harness-images'))
      .filter((n) => statSync(join(ROOT, 'harness-images', n)).isDirectory())
      .sort(byCodeUnit);
    expect(names).toHaveLength(5);
    const refusals = await Promise.all(
      names.map((name) =>
        definitions.image(name).then(
          (): { name: string; refused: unknown } => ({ name, refused: false }),
          (error: unknown) => ({ name, refused: error }),
        ),
      ),
    );
    for (const { name, refused } of refusals) {
      expect(Object.getPrototypeOf(refused), name).toBe(UnknownImage.prototype);
      expect(refused).toEqual(new UnknownImage(name));
      expect({ image: (refused as UnknownImage).image, message: (refused as Error).message }).toEqual({
        image: name,
        message: `no image named "${name}" (no images/${name}/Dockerfile)`,
      });
    }
  });
});
