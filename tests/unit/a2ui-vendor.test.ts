// The A2UI renderer the application shell vendors (the widget design's section 8, task U2b; rulings R154, R166, R167,
// R185): four files the website built once and this repository keeps as a byte copy (src/app-shell/vendor/ and
// src/shared/a2ui/catalog.json), each held to the sha256 in the record that names the packages, the build command and
// the hashes; the hand-written declaration file that declares exactly the ten names the bundle exports; the licences,
// kept in THIRD_PARTY_LICENSES.md as the packages' own; the one file of names and addresses the licences ask for; and
// the checks that skip only that folder (ESLint, Prettier, knip) while a bad file beside it is still caught.

// The header above is the Testing page's row (tools/docs/unit-table.mts), so it names no forbidden example; the detail:
//
// The files are copied, never rebuilt here: this repository has no bundler of its own (R150). Nothing imports the bundle
// yet (the host that does is a later task), so knip's check of unused files skips the folder as ESLint and Prettier do.
// The catalog's JSON is not touched by Prettier because the repository's `.prettierignore` already skips every `*.json`;
// its bytes are held by the record's sha256 and by the test that Prettier would change it.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ESLint } from 'eslint';
import prettier from 'prettier';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { BUILT_IN_MARKERS, matchLine, scanFile } from '../../tools/oss/markers.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const VENDOR = 'src/app-shell/vendor';
const PATHS = {
  js: `${VENDOR}/a2ui.js`,
  types: `${VENDOR}/a2ui.d.ts`,
  licences: `${VENDOR}/a2ui.LICENSES.txt`,
  record: `${VENDOR}/a2ui.build.json`,
  catalog: 'src/shared/a2ui/catalog.json',
} as const;
/** The files the website built, with the name the record gives each (the catalog under the website's own name). */
const COPIES = [
  [PATHS.js, 'a2ui.js'],
  [PATHS.licences, 'a2ui.LICENSES.txt'],
  [PATHS.catalog, 'a2ui-catalog.json'],
] as const;
/**
 * The record's own sha256. The record cannot hold its own hash, so without this a hand edit of it (a package's
 * licence, a version) would pass every other check here; it changes only when the website rebuilds, with the files.
 */
const RECORD_SHA256 = 'afa6b2f3c8c1db3657d4e7581e24bb97ec7f6f0da0a507c4cb4468f804130ffc';
const PACKAGES = 13;
const EXPORTS = 10;
const TOOL_BOUND_MS = 60_000;
const PRETTIER_COLUMNS = 120;

interface BuildRecord {
  readonly exports: readonly string[];
  readonly packages: readonly {
    readonly name: string;
    readonly version: string;
    readonly license: string;
  }[];
  readonly catalog: { readonly file: string; readonly package: string; readonly version: string };
  readonly files: Readonly<Record<string, { readonly bytes: number; readonly sha256: string }>>;
}

const bytes = (rel: string): Buffer => readFileSync(join(ROOT, rel));
const text = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const record = (): BuildRecord => JSON.parse(text(PATHS.record)) as BuildRecord;
const byFirst = (a: readonly string[], b: readonly string[]): number => byCodeUnit(a[0] ?? '', b[0] ?? '');

const scratch: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  scratch.forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});
const put = (dir: string, name: string, source: string): void => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), source);
};

describe('the four files are the website copies, byte for byte', () => {
  it("each file's sha256 and size equal a2ui.build.json", () => {
    const files = record().files;
    expect(COPIES.map(([, name]) => name)).toEqual(Object.keys(files));
    const copies = COPIES.map(([path]) => ({ path, bytes: bytes(path).length, sha256: sha256(bytes(path)) }));
    expect(copies).toEqual(
      COPIES.map(([path, name]) => ({ path, bytes: files[name]?.bytes, sha256: files[name]?.sha256 })),
    );
  });

  it('the record is the one the website built: its own sha256 is pinned here, and it names the catalog as the website does', () => {
    expect(sha256(bytes(PATHS.record))).toBe(RECORD_SHA256);
    expect(record().catalog).toMatchObject({ file: 'a2ui-catalog.json', package: '@a2ui/web_core', version: '0.18.0' });
  });

  // A heading of a2ui.LICENSES.txt: `name version (licence)`.
  // Matches "zod 3.25.76 (MIT)", rejects "file: LICENSE".
  // https://regex101.com/?regex=%5E(%5CS%2B)%20(%5CS%2B)%20%5C(%5B%5E)%5D%2B)%5C)%24&flags=gm
  const HEADING = /^(\S+) (\S+) \(([^)]+)\)$/gm;
  it('the bundle starts with its banner and the licence file holds a heading for every package of the record', () => {
    expect(text(PATHS.js).startsWith('/* @a2ui/lit 0.17.1 and @a2ui/web_core 0.18.0 with their dependencies')).toBe(
      true,
    );
    const headings = [...text(PATHS.licences).matchAll(HEADING)].map((m) => [m[1], m[2], m[3]]);
    expect(headings).toEqual(record().packages.map((p) => [p.name, p.version, p.license]));
  });
});

/** The names a module exports, read from its syntax tree (the bundle defines elements when run, so it is never run here). */
function exportedNames(source: string): string[] {
  const file = ts.createSourceFile('a2ui.js', source, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  const fromStatement = (statement: ts.Statement): string[] => {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause === undefined || !ts.isNamedExports(clause)) throw new Error('a2ui.js has an export * statement');
      return clause.elements.map((element) => element.name.text);
    }
    if (ts.isExportAssignment(statement)) return ['default'];
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
    if (modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      throw new Error('a2ui.js exports a declaration outside its one export statement');
    return [];
  };
  return file.statements.flatMap(fromStatement).sort(byCodeUnit);
}

/** The repository's own options for the applications' pages (tsconfig.apps.json), as `npm run typecheck` reads them. */
function appOptions(): ts.CompilerOptions {
  const read = ts.readConfigFile(join(ROOT, 'tsconfig.apps.json'), (p) => ts.sys.readFile(p));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  // The repository checks its programs with skipLibCheck on, which skips every declaration file's body. Here the
  // declarations are checked in full, so that each type they name is looked up.
  return { ...parsed.options, noEmit: true, skipLibCheck: false };
}

/** A program over the real declaration file and virtual files beside it in src/app-shell/ (name to text). */
function programWith(virtual: Readonly<Record<string, string>> = {}): ts.Program {
  const options = appOptions();
  const files = new Map(Object.entries(virtual).map(([name, source]) => [join(ROOT, 'src/app-shell', name), source]));
  const base = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...base,
    getSourceFile: (name, languageVersion, onError, shouldCreate) => {
      const source = files.get(name);
      return source === undefined
        ? base.getSourceFile(name, languageVersion, onError, shouldCreate)
        : ts.createSourceFile(name, source, languageVersion, true);
    },
    fileExists: (name) => files.has(name) || base.fileExists(name),
    readFile: (name) => files.get(name) ?? base.readFile(name),
  };
  return ts.createProgram([join(ROOT, PATHS.types), ...files.keys()], options, host);
}

/** The diagnostics of one file of a program, as `line:TScode` (lines from 0) or, with `words`, their text. */
function problems(program: ts.Program, path: string, words = false): string[] {
  const file = present(program.getSourceFile(path), path);
  return ts
    .getPreEmitDiagnostics(program, file)
    .map((d) =>
      words
        ? ts.flattenDiagnosticMessageText(d.messageText, '\n')
        : `${String(file.getLineAndCharacterOfPosition(d.start ?? 0).line)}:TS${String(d.code)}`,
    );
}

/** The host the design's section 6 describes, written against the declarations alone. */
const HOST = `
import { A2uiSurface, BASIC_FUNCTIONS, MessageProcessor, OpenUrlApi, basicCatalog, createFunctionImplementation, html, nothing, repeat, sanitizeMediaUrl } from './vendor/a2ui.js';
import type { ActionPayload, Catalog, ComponentImplementation, SurfaceModel } from './vendor/a2ui.js';

const TextClass = basicCatalog.components.get('Text')?.element;
if (TextClass === undefined) throw new Error('the catalog has no Text');

class AshaText extends TextClass {
  static readonly tagName = 'asha-a2ui-text';
  override updated(changed: ReadonlyMap<PropertyKey, unknown>): void {
    super.updated(changed);
    this.renderRoot.querySelector('span')?.style.setProperty('flex', '1');
  }
  override render(): unknown {
    const text = this.controller.props?.['text'];
    const rows = repeat(['a', 'b'], (line) => line, (line) => html\`<i>\${line}</i>\`);
    return typeof text === 'string' ? html\`<span>\${text}\${rows}</span>\` : nothing;
  }
}

const openUrl = createFunctionImplementation(OpenUrlApi, (args) => {
  const url = args['url'];
  if (typeof url === 'string') void sanitizeMediaUrl(url);
});
const swapped: ComponentImplementation[] = [...basicCatalog.components.values()].map((c) =>
  c.name === 'Text' ? { ...c, tagName: AshaText.tagName, element: AshaText } : c,
);
const ours: Catalog = basicCatalog.copyWith({
  components: swapped,
  functions: [...BASIC_FUNCTIONS.filter((f) => f.name !== OpenUrlApi.name), openUrl],
});
const pressed: ActionPayload[] = [];
const processor = new MessageProcessor([ours], (action) => {
  pressed.push(action);
});
const seen: SurfaceModel[] = [];
const created = processor.onSurfaceCreated((surface) => {
  seen.push(surface);
});
const deleted = processor.onSurfaceDeleted((id) => {
  void processor.getSurface(id);
});
processor.processMessages([{ version: '1.0', createSurface: { surfaceId: 's1', catalogId: ours.id } }]);
const surface = processor.getSurface('s1');
surface?.dataModel.set('/note', 'typed');
const note: unknown = surface?.dataModel.get('/note');
const element = new A2uiSurface();
element.surface = surface;
created.unsubscribe();
deleted.unsubscribe();
processor.dispose();
export { element, note, pressed };
`;

/** The same names used as the packages refuse them, one fault a line (lines counted from 0 in the check below). */
const WRONG = `
import { MessageProcessor, OpenUrlApi, basicCatalog, createFunctionImplementation, setMarkdownRenderer } from './vendor/a2ui.js';

export const noCatalog = new MessageProcessor();
export const aText = new MessageProcessor([basicCatalog]).processMessages('a text');
export const aNumber = createFunctionImplementation(OpenUrlApi, (args) => args['url'] + 1);
export const unchecked = basicCatalog.components.get('Text').element;
export const markdown = setMarkdownRenderer;
`;

describe('a2ui.d.ts, written by hand for the ten exports', () => {
  it('declares exactly the names that a2ui.js exports and a2ui.build.json lists', () => {
    const program = programWith();
    const checker = program.getTypeChecker();
    const file = present(program.getSourceFile(join(ROOT, PATHS.types)), PATHS.types);
    const declared = checker
      .getExportsOfModule(present(checker.getSymbolAtLocation(file), 'the declaration module'))
      .filter((s) => (s.flags & ts.SymbolFlags.Value) !== 0)
      .map((s) => s.name)
      .sort(byCodeUnit);
    expect(declared).toEqual(exportedNames(text(PATHS.js)));
    expect(declared).toEqual([...record().exports].sort(byCodeUnit));
    expect(declared).toHaveLength(EXPORTS);
  });

  it('is a complete declaration file: checked in full, it has no diagnostic', () => {
    expect(problems(programWith(), join(ROOT, PATHS.types), true)).toEqual([]);
  });

  // A suppression comment in the declarations.
  // Matches "// @ts-ignore" and "/* eslint-disable */", rejects "// the package's own".
  // https://regex101.com/?regex=%40ts-(ignore%7Cexpect-error%7Cnocheck)%7Ceslint-disable
  const SUPPRESSION = /@ts-(ignore|expect-error|nocheck)|eslint-disable/;
  it('uses no any, no suppression comment and no cast', () => {
    const source = text(PATHS.types);
    const file = ts.createSourceFile('a2ui.d.ts', source, ts.ScriptTarget.ES2022, true);
    const kinds = (node: ts.Node): string[] => [
      ...(node.kind === ts.SyntaxKind.AnyKeyword || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
        ? [ts.SyntaxKind[node.kind]]
        : []),
      ...node.getChildren(file).flatMap(kinds),
    ];
    expect(kinds(file)).toEqual([]);
    expect(source).not.toMatch(SUPPRESSION);
  });

  it('is formatted as the repository formats code', async () => {
    const config = await prettier.resolveConfig(join(ROOT, 'src/app-shell/shell.ts'), { editorconfig: false });
    expect(config).toMatchObject({ printWidth: PRETTIER_COLUMNS, singleQuote: true });
    expect(
      await prettier.check(text(PATHS.types), { ...config, filepath: join(ROOT, 'src/app-shell/not-vendor.d.ts') }),
    ).toBe(true);
  });

  it('type-checks the host as the design describes it: an element class, a catalog with its own openUrl, a processor, the surface', () => {
    expect(problems(programWith({ 'host.check.ts': HOST }), join(ROOT, 'src/app-shell/host.check.ts'), true)).toEqual(
      [],
    );
  });

  it('refuses what the packages refuse: no catalog, a text for a message, a sum on an unknown, an unchecked get, a name that is not exported', () => {
    // The first line is the import (a name the bundle does not export), then a missing argument, a text for the
    // payload, the operator on an unknown value, and the catalog entry that may be undefined.
    expect(problems(programWith({ 'wrong.check.ts': WRONG }), join(ROOT, 'src/app-shell/wrong.check.ts'))).toEqual([
      '1:TS2305',
      '3:TS2554',
      '4:TS2345',
      '5:TS2571',
      '6:TS2532',
    ]);
  });
});

describe('THIRD_PARTY_LICENSES.md names the vendored renderer and its licences', () => {
  const licences = text('THIRD_PARTY_LICENSES.md');
  const section = (heading: string): string => {
    const start = licences.indexOf(`\n## ${heading}\n`);
    expect(start, heading).toBeGreaterThan(-1);
    const end = licences.indexOf('\n## ', start + 1);
    return licences.slice(start, end === -1 ? licences.length : end);
  };
  const CELL_EDGE = 2;
  const COLUMNS = 3;
  const rows = (body: string): string[][] =>
    body
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('|---'))
      .slice(1)
      .map((l) => l.slice(CELL_EDGE, -CELL_EDGE).split(' | '));
  const SHELL = 'Files the application shell vendors';

  it('the section for the files the application shell vendors lists every package of the record with its version and licence, and no other', () => {
    const wanted = record()
      .packages.map((p) => [`\`${p.name}\``, p.version, p.license])
      .toSorted(byFirst);
    const listed = rows(section(SHELL)).map((r) => r.slice(0, COLUMNS));
    expect(listed.toSorted(byFirst)).toEqual(wanted);
    expect(wanted).toHaveLength(PACKAGES);
  });

  it('names the files, the build and the licence file that keeps each package licence as shipped', () => {
    const body = section(SHELL);
    const named = [
      'a2ui.js',
      'a2ui.LICENSES.txt',
      'a2ui.build.json',
      'catalog.json',
      'npm run vendor:a2ui',
      'src/app-shell/vendor/',
    ];
    expect(named.filter((n) => !body.includes(n))).toEqual([]);
  });

  it('keeps that section apart from "Packages asha runs with": no vendored package is a production package of the lockfile', () => {
    const runsWith = rows(section('Packages asha runs with')).map((r) => r[0]);
    const lock = JSON.parse(text('package-lock.json')) as { packages: Record<string, { dev?: boolean } | undefined> };
    const names = record().packages.map((p) => p.name);
    expect(names.filter((n) => runsWith.includes(`\`${n}\``))).toEqual([]);
    // A vendored package may also be a development dependency here (zod is one, at version 4, of knip); none is one asha runs with.
    expect(
      names.filter(
        (n) => lock.packages[`node_modules/${n}`] !== undefined && lock.packages[`node_modules/${n}`]?.dev !== true,
      ),
    ).toEqual([]);
  });

  /** The first licence file of each licence in a2ui.LICENSES.txt, as the package that has it ships it. */
  const RULE_WIDTH = 70;
  const HEADING_AT = 1;
  const FILE_AT = 2;
  const CLOSING_AT = 3;
  const BODY_AT = 4;
  const RULE = '='.repeat(RULE_WIDTH);
  // The licence named in the last parentheses of a heading: "zod 3.25.76 (MIT)" gives "MIT".
  const licenceOf = (heading: string): string => heading.slice(heading.lastIndexOf('(') + 1).replace(')', '');
  const shipped = (): Map<string, string> => {
    const lines = text(PATHS.licences).split('\n');
    const starts = lines.flatMap((l, i) =>
      l === RULE && lines[i + FILE_AT]?.startsWith('file: ') === true && lines[i + CLOSING_AT] === RULE ? [i] : [],
    );
    const entries = starts.map((start, n): [string, string] => {
      const id = licenceOf(lines[start + HEADING_AT] ?? '');
      return [id, lines.slice(start + BODY_AT, starts[n + 1] ?? lines.length).join('\n')];
    });
    // The first file of a licence wins: a Map keeps the last of a key, so the entries go in reverse.
    return new Map([...entries].reverse());
  };
  // A line that is a copyright notice: it starts, after white space, with the word.
  // Matches "  Copyright (c) 2022 A Holder", rejects "above copyright notice".
  // https://regex101.com/?regex=%5E%5Cs*copyright%5Cb&flags=i
  const NOTICE = /^\s*copyright\b/i;
  // White space of any kind, to be made one space.
  // Matches "a \n b", rejects "ab".
  // https://regex101.com/?regex=%5Cs%2B&flags=g
  const SPACE = /\s+/g;
  /** A licence without its copyright notice(s) and with its white space made even, so no holder's name is compared. */
  const body = (licence: string): string =>
    licence
      .split('\n')
      .filter((l) => !NOTICE.test(l))
      .join('\n')
      .replace(SPACE, ' ')
      .trim();
  // The copyright line of a text here: the holder and the year are placeholders, as the texts of a licence are kept.
  const placeholderLine = (block: string): boolean =>
    block.split('\n').some((l) => l.startsWith('Copyright (c) <year> <copyright holder>'));

  it.each(['BSD-3-Clause', 'MIT', 'ISC'])(
    '"Licence texts" holds %s as the packages ship it, with a placeholder where the holder is',
    (id) => {
      const start = licences.indexOf(`\n### ${id}\n`);
      expect(start, id).toBeGreaterThan(-1);
      const block = licences.slice(start).split('```text\n')[1]?.split('\n```')[0] ?? '';
      expect(body(block)).toBe(body(present(shipped().get(id), `the ${id} file in a2ui.LICENSES.txt`)));
      expect(placeholderLine(block)).toBe(true);
    },
  );

  // A heading of the licence texts.
  // Matches "### MIT", rejects "## Licence texts".
  // https://regex101.com/?regex=%5E%23%23%23%20(.%2B)%24&flags=gm
  const TEXT_HEADING = /^### (.+)$/gm;
  it('"Licence texts" holds Apache-2.0 and the three more, and a text for every licence the section names', () => {
    const texts = licences.slice(licences.indexOf('\n## Licence texts\n'));
    expect([...texts.matchAll(TEXT_HEADING)].map((m) => m[1])).toEqual(['Apache-2.0', 'BSD-3-Clause', 'ISC', 'MIT']);
    expect(record().packages.filter((p) => !texts.includes(`### ${p.license}\n`))).toEqual([]);
  });
});

describe('the marker scan and the machine paths', () => {
  // A home path of a machine, or of the tool that built the files.
  // Matches "/Users/x/" and "/home/x/", rejects "lit-html".
  // https://regex101.com/?regex=%5C%2FUsers%5C%2F%7C%5C%2Fhome%5C%2F%7C%5C.nvm%5C%2F
  const MACHINE = /\/Users\/|\/home\/|\.nvm\//;
  // A path into the build's installed packages: the record names one, relative, as the catalog's source; the bundle
  // and the declarations must hold none.
  // Matches "node_modules/lit/index.js", rejects "lit-html".
  // https://regex101.com/?regex=node_modules%5C%2F
  const INSTALLED = /node_modules\//;

  it('finds no marker in any of the four files or the declarations, and no path of a machine in the bundle or its record', () => {
    const found = Object.values(PATHS).flatMap((path) => scanFile(BUILT_IN_MARKERS, path, bytes(path)).map(matchLine));
    expect(found).toEqual([]);
    expect([PATHS.js, PATHS.record, PATHS.types].filter((path) => MACHINE.test(text(path)))).toEqual([]);
    expect([PATHS.js, PATHS.types].filter((path) => INSTALLED.test(text(path)))).toEqual([]);
    expect(record().catalog).toMatchObject({ source: expect.not.stringMatching(/^[/~]/) as unknown });
  });
});

/** Files ESLint and Prettier leave alone for this renderer: the folder, at any depth, and nothing else. */
const SKIPPED = ['a2ui.js', 'a2ui.d.ts', 'deeper/other.js', 'other.mjs'].map((f) => `${VENDOR}/${f}`);
/** Files beside it, each a neighbour by name or place, that both tools must still read. */
const READ = [
  'src/app-shell/planted.js',
  'src/app-shell/planted.mjs',
  'src/app-shell/vendor-extra/planted.js',
  'src/app-shell/vendors/planted.js',
  'src/app-shell/vendor.js',
  'src/app-shell/sub/vendor/planted.js',
  'src/vendor/planted.js',
  'vendor/planted.js',
  'src/shared/a2ui/planted.js',
  'modules/app_x/src/vendor/planted.js',
];

describe('lint and format skip only src/app-shell/vendor/', () => {
  const eslint = new ESLint({ cwd: ROOT });

  it(
    'ESLint skips the folder and reads every file beside it, and reports a planted fault in each',
    { timeout: TOOL_BOUND_MS },
    async () => {
      expect(await Promise.all(SKIPPED.map((f) => eslint.isPathIgnored(join(ROOT, f))))).toEqual(
        SKIPPED.map(() => true),
      );
      expect(await Promise.all(READ.map((f) => eslint.isPathIgnored(join(ROOT, f))))).toEqual(READ.map(() => false));
      const rules = await Promise.all(
        READ.map(async (f) => {
          const [result] = await eslint.lintText('var unused = 1;\n', { filePath: join(ROOT, f) });
          return result?.messages.map((m) => m.ruleId);
        }),
      );
      expect(rules).toEqual(READ.map(() => ['@typescript-eslint/no-unused-vars']));
      // The same fault inside the folder is not reported: the only message is that the file is ignored.
      const [inside] = await eslint.lintText('var unused = 1;\n', { filePath: join(ROOT, VENDOR, 'planted.js') });
      expect(inside?.messages.map((m) => [m.ruleId, m.severity])).toEqual([[null, 1]]);
    },
  );

  it(
    'ESLint still reads the TypeScript beside the folder: a floating promise in a file of src/app-shell/ is reported',
    { timeout: TOOL_BOUND_MS },
    async () => {
      const canary = new ESLint({
        cwd: ROOT,
        overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
      });
      const [result] = await canary.lintText('export function f(p: Promise<number>): void {\n  p.then(() => 1);\n}\n', {
        filePath: join(ROOT, 'src/app-shell/shell.ts'),
      });
      expect(result?.messages.map((m) => m.ruleId)).toContain('@typescript-eslint/no-floating-promises');
    },
  );

  it('Prettier skips the folder and the catalog by its kind, and reads every file beside the folder', async () => {
    const ignorePath = [join(ROOT, '.gitignore'), join(ROOT, '.prettierignore')];
    const info = async (f: string): Promise<{ ignored: boolean; parser: string | null }> => {
      const got = await prettier.getFileInfo(join(ROOT, f), { ignorePath });
      return { ignored: got.ignored, parser: got.inferredParser };
    };
    expect((await Promise.all(SKIPPED.map(info))).map((i) => i.ignored)).toEqual(SKIPPED.map(() => true));
    expect(await Promise.all(READ.map(info))).toEqual(READ.map(() => ({ ignored: false, parser: 'babel' })));
    expect(await info('src/app-shell/planted.ts')).toEqual({ ignored: false, parser: 'typescript' });
    expect(await info(PATHS.catalog)).toMatchObject({ ignored: true });
    // A planted file beside the folder that is not formatted is reported, as Prettier reports any.
    const options = { filepath: join(ROOT, READ[0] ?? ''), singleQuote: true, printWidth: PRETTIER_COLUMNS };
    expect(await prettier.check('var   x = {a:1}\n', options)).toBe(false);
  });

  it('Prettier would change the catalog, so its skip is what keeps the bytes; no line names it or any folder but the renderer', async () => {
    const config = await prettier.resolveConfig(join(ROOT, PATHS.catalog), { editorconfig: false });
    expect(await prettier.check(text(PATHS.catalog), { ...config, filepath: join(ROOT, PATHS.catalog) })).toBe(false);
    const ignore = text('.prettierignore')
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('#'));
    expect(ignore.filter((l) => l.includes('catalog') || l.includes('a2ui'))).toEqual([]);
    expect(ignore.filter((l) => l.includes('vendor'))).toEqual(['src/app-shell/vendor/']);
    expect(ignore).toContain('*.json');
  });

  /** knip, the repository's pinned copy, over a project of its own that holds the repository's knip.jsonc. */
  const knip = (files: Readonly<Record<string, string>>): { readonly status: number | null; readonly out: string } => {
    const dir = temp('asha-a2ui-knip-');
    put(dir, 'package.json', JSON.stringify({ name: 'k', private: true, type: 'module' }));
    put(
      dir,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' } }),
    );
    put(dir, 'knip.jsonc', text('knip.jsonc'));
    Object.entries(files).forEach(([name, source]) => {
      put(dir, name, source);
    });
    const run = spawnSync(
      join(ROOT, 'node_modules', '.bin', 'knip'),
      ['--reporter', 'compact', '--no-progress', '--no-config-hints'],
      { cwd: dir, encoding: 'utf8', timeout: TOOL_BOUND_MS },
    );
    return { status: run.status, out: `${run.stdout}${run.stderr}`.trim() };
  };

  it(
    'knip does not report the bundle or its declarations as unused files, and still reports an unused file beside them',
    { timeout: TOOL_BOUND_MS },
    () => {
      const vendored = { [PATHS.js]: 'export const a = 1;\n', [PATHS.types]: 'export declare const a: number;\n' };
      expect(knip(vendored)).toEqual({ status: 0, out: '' });
      const planted = knip({
        ...vendored,
        'src/app-shell/planted.ts': 'export const b = 2;\n',
        'src/app-shell/vendor-extra/planted.js': 'export const c = 3;\n',
      });
      expect(planted.status).toBe(1);
      expect(planted.out.split('\n')).toEqual([
        'Unused files (2)',
        'src/app-shell/planted.ts: src/app-shell/planted.ts',
        'src/app-shell/vendor-extra/planted.js: src/app-shell/vendor-extra/planted.js',
      ]);
    },
  );

  it(
    'typecheck compiles the declarations in the folder and every TypeScript file beside it, and never the bundle',
    { timeout: TOOL_BOUND_MS },
    () => {
      const dir = temp('asha-a2ui-tsc-');
      cpSync(join(ROOT, 'tsconfig.apps.json'), join(dir, 'tsconfig.apps.json'));
      put(dir, 'src/app-shell/vendor/a2ui.js', 'this is not (javascript\n');
      put(dir, 'src/app-shell/vendor/a2ui.d.ts', 'export declare const a: number;\n');
      put(dir, 'src/app-shell/planted.ts', "export const n: number = 'x';\n");
      const tsc = (): string =>
        spawnSync(
          process.execPath,
          [join(ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', join(dir, 'tsconfig.apps.json')],
          { cwd: dir, encoding: 'utf8', timeout: TOOL_BOUND_MS },
        ).stdout.trim();
      const first = tsc();
      expect(first).toContain("src/app-shell/planted.ts(1,14): error TS2322: Type 'string' is not assignable");
      expect(first).not.toContain('a2ui.js');
      put(dir, 'src/app-shell/vendor/a2ui.d.ts', 'export declare const a: (;\n');
      expect(tsc()).toContain('src/app-shell/vendor/a2ui.d.ts');
    },
  );
});
