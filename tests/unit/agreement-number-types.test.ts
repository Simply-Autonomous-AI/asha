// The login notice's number is guarded twice (docs/plans/chat.md, "Consent. Owner (2026-12-15): being logged in is
// enough"). First by the compiler: a number a file stores for a text is a `StoredAgreement`, which no `number`
// overlaps, so a comparison (`===`, `>=`), arithmetic, `?? 0`, a copy or a destructuring that is then compared, a
// `switch`, `includes`, `Math.max` and `as number` over it do not compile, and the only way to open it is
// `agreementAccepted`. The compiler alone does not stop everything: `typeof x === 'number' && x >= 3`, `Number(x)`,
// a unary `+x`, `Object.is`, `x as unknown as number` and a check that the record is there (`settings.agreement !== null`,
// which decides by presence) all compile, and a number that arrives as plain JSON is no `StoredAgreement` at all. Every
// one of them starts by reading the settings' `agreement` or host-facts.json's `usageText`, so second a check by name
// holds that: those are read only in the files that hold the two readers and the store points (a short list below,
// whose reads are for a reviewer to see), in whatever spelling (dot, bracket, destructured), presence included; and the
// files and the word `usageText` are named only where the readers are.
//
// The lines marked `@ts-expect-error` below are checked by `npm run typecheck` (the gate runs it), which turns each into
// an error the day the line does compile (TS2578): a run of this file alone is green with every one of them stale. The
// forms the project's lint refuses to have written (`===` on a type that cannot be equal, `+` on an object) and the
// `switch`, which the editor's pattern hook forbids, are compiled here from text, and these do fail in a run of this file.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  AGREEMENT_NUMBER,
  HELD_TEXT,
  OLDEST_ACCEPTED_AGREEMENT,
  READABLE_AGREEMENT,
  agreementAccepted,
  storedAgreement,
  storedAgreementText,
  type StoredAgreement,
} from '../../src/daemon/cloud/agreement-number.js';
import type { ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { HostFacts } from '../../src/daemon/cloud/host-facts.js';

type Agreement = NonNullable<ChannelSettings['agreement']>;

const TEXT_3 = 3;
const TEXT_4 = 4;
const TEXT_5 = 5;
const TEXT_6 = 6;
const TEXT_7 = 7;
const STEP = 1;
const COMPILE_MS = 30_000;
const NOT_COMPARABLE = 2678;
const NOT_OVERLAPPING = 2367;
const NO_OPERATOR = 2365;
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SNIPPET = join(ROOT, 'tests/unit/agreement-number-snippet.ts');
const MODULE = '../../src/daemon/cloud/agreement-number.js';

/**
 * Every spelling of a decision by the number that must not compile, one per line, each on a stored number that is there
 * (so that nothing but its type is what the compiler refuses). Never called: the typecheck is the test.
 */
function forms(settings: ChannelSettings, agreement: Agreement, facts: HostFacts): unknown[] {
  const copy = agreement.number;
  const { number } = agreement;
  const { usageText } = facts;
  const found: unknown[] = [];
  // @ts-expect-error ordered against a literal
  found.push(agreement.number >= TEXT_3);
  // @ts-expect-error ordered against the present number less one
  found.push(agreement.number > AGREEMENT_NUMBER - STEP);
  // @ts-expect-error a number made of it by `?? 0` is still no number
  found.push((settings.agreement?.number ?? 0) >= TEXT_3);
  // @ts-expect-error copied to a variable, and compared there
  found.push(copy >= TEXT_3);
  // @ts-expect-error taken apart, and compared there
  found.push(number >= TEXT_3);
  // @ts-expect-error the usageText of host-facts.json taken apart, and ordered there
  found.push(usageText >= TEXT_3);
  // @ts-expect-error the usageText of host-facts.json ordered where it is
  found.push(facts.usageText > TEXT_3);
  // @ts-expect-error subtracted from
  found.push(agreement.number - STEP);
  // @ts-expect-error looked for in a list
  found.push([TEXT_3, TEXT_4].includes(agreement.number));
  // @ts-expect-error given to a function of numbers
  found.push(Math.max(agreement.number, STEP));
  // @ts-expect-error put where a number goes
  const asNumber: number = agreement.number;
  found.push(asNumber);
  // @ts-expect-error cast to a number
  found.push(Math.abs(agreement.number as number));
  return found;
}

/** What may not be made of a number: a stored one, and the rule's argument. */
function refusals(): unknown[] {
  // @ts-expect-error a number is no stored number: only a reader of a file and a login make one, by `storedAgreement`
  const made: StoredAgreement = TEXT_3;
  // @ts-expect-error the rule takes a stored number, not a number someone has in hand
  const accepted = agreementAccepted(TEXT_3);
  return [made, accepted];
}

/** The diagnostics, by code, that the compiler gives a file of this text, with the project's strictness. */
function codesOf(source: string): number[] {
  const options: ts.CompilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    name === SNIPPET ? ts.createSourceFile(name, source, languageVersion) : read(name, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [SNIPPET], options, host });
  const file = program.getSourceFile(SNIPPET);
  return file === undefined ? [] : program.getSemanticDiagnostics(file).map((each) => each.code);
}

/** A function over a stored number, and one that may be none, that returns this expression. */
function returning(expression: string): string {
  return [
    `import { agreementAccepted, type StoredAgreement } from '${MODULE}';`,
    'export function decide(stored: StoredAgreement, usage: StoredAgreement | null): unknown {',
    `  return ${expression};`,
    '}',
  ].join('\n');
}

/**
 * The forms the project's lint refuses to have written down, for the same reason the compiler refuses them (a comparison
 * that can never be true, a sum of an object), so they are compiled from text: the expression, and the compiler's code.
 */
const FORMS_FROM_TEXT: readonly (readonly [string, string, number])[] = [
  ['compared with a literal', 'stored === 3', NOT_OVERLAPPING],
  ['found unequal to a literal', 'stored !== 4', NOT_OVERLAPPING],
  ['compared with a literal, the other way round', '3 === stored', NOT_OVERLAPPING],
  ["host-facts.json's usageText compared with a literal", 'usage === 3', NOT_OVERLAPPING],
  ['added to', 'stored + 1', NO_OPERATOR],
];

/** What compiles, and is meant to: the rule asked, a stored number compared with itself, and presence alone. */
const FORMS_THAT_COMPILE: readonly string[] = [
  'agreementAccepted(stored)',
  'agreementAccepted(usage)',
  'stored === stored',
  'usage === null',
  'usage !== undefined',
];

/** A function that switches on a value of the given type, with a case of the given text. */
function switching(type: string, label: string): string {
  return [
    `import { type StoredAgreement } from '${MODULE}';`,
    `export function dispatch(value: ${type}): string {`,
    '  switch (value) {',
    `    case ${label}:`,
    "      return 'text';",
    '    default:',
    "      return 'other';",
    '  }',
    '}',
  ].join('\n');
}

/** The member of the settings, and the stored field of host-facts.json, that hold a stored number. */
const MEMBER = 'agreement';
const ONLY_IN = 'usageText';
/** Where a file may name the settings: it says so in an import of one of these modules. */
const SETTINGS_MODULES = ['channel-settings.js', 'host-facts.js', 'agreement-number.js'];

/**
 * The files (under `src`) that may read the settings' `agreement`: the two readers, `ChannelFiles` and `HostFactsFile`
 * (channel-settings.ts, host-facts.ts), and the commands that store one (login.ts, cloud-channels.ts, cloud-usage.ts). The last two are
 * the files notice's own record, which is also called `agreement` and is read in artifacts-settings.ts and by the
 * daemon's `files` switch in cloud/index.ts: other words, same name.
 */
const MAY_READ: readonly string[] = [
  'cli/cloud-channels.ts',
  'cli/cloud-usage.ts',
  'cli/login.ts',
  'daemon/cloud/artifacts-settings.ts',
  'daemon/cloud/channel-settings.ts',
  'daemon/cloud/host-facts.ts',
  'daemon/cloud/index.ts',
];

/** What only the readers and the store points name, and the files that may: the two files by name, and the field. */
const RAW_NAMES: readonly (readonly [string, readonly string[]])[] = [
  ['channels.json', ['daemon/cloud/channel-settings.ts']],
  ['host-facts.json', ['daemon/cloud/host-facts.ts']],
  [ONLY_IN, ['cli/cloud-usage.ts', 'cli/login.ts', 'daemon/cloud/host-facts.ts']],
];

/** The nodes under this one, itself first. */
function nodesUnder(node: ts.Node): ts.Node[] {
  const children: ts.Node[] = [];
  ts.forEachChild(node, (child) => {
    children.push(child);
  });
  return [node, ...children.flatMap(nodesUnder)];
}

/** The text of an identifier or a string that names a member, or undefined for anything else. */
function nameOf(node: ts.Node | undefined): string | undefined {
  return node !== undefined && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
}

/** The ways a source reads a member by name: whether the node is one of them. */
const SPELLINGS: readonly (readonly [string, (node: ts.Node) => boolean])[] = [
  ['dot', (node) => ts.isPropertyAccessExpression(node) && node.name.text === MEMBER],
  ['bracket', (node) => ts.isElementAccessExpression(node) && nameOf(node.argumentExpression) === MEMBER],
  [
    'destructured',
    (node) =>
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      (nameOf(node.propertyName) ?? nameOf(node.name)) === MEMBER,
  ],
  [
    'type',
    (node) =>
      ts.isIndexedAccessTypeNode(node) &&
      ts.isLiteralTypeNode(node.indexType) &&
      nameOf(node.indexType.literal) === MEMBER,
  ],
];

/** Whether a node holds text that a name can be in: a string, or a piece of a template. */
function isText(node: ts.Node): node is ts.StringLiteralLike | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail {
  return (
    ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
  );
}

function parsed(text: string): ts.SourceFile {
  return ts.createSourceFile('source.ts', text, ts.ScriptTarget.ES2024, true);
}

/** Each read of the settings' `agreement` in this source, as its spelling and line; comments are not source. */
function readsIn(text: string): string[] {
  const file = parsed(text);
  return nodesUnder(file).flatMap((node) =>
    SPELLINGS.filter(([, is]) => is(node)).map(
      ([spelling]) =>
        `${spelling} at line ${String(file.getLineAndCharacterOfPosition(node.getStart(file)).line + STEP)}`,
    ),
  );
}

/** Each of the names of RAW_NAMES that this source holds in a string, a piece of a template or an identifier. */
function rawNamesIn(text: string): string[] {
  const names = RAW_NAMES.map(([name]) => name);
  return nodesUnder(parsed(text)).flatMap((node) =>
    names.filter((name) => (ts.isIdentifier(node) && node.text === name) || (isText(node) && node.text.includes(name))),
  );
}

/** The path, under `dir`, and the text of each TypeScript source there that this text test can concern. */
async function sourcesUnder(dir: string, concerns: (text: string) => boolean): Promise<Map<string, string>> {
  const names = (await readdir(join(ROOT, dir), { recursive: true })).filter(
    (name) => /\.m?ts$/u.test(name) && !name.endsWith('.d.ts') && !name.includes('node_modules'),
  );
  const read = await Promise.all(
    names.map(async (name) => [name, await readFile(join(ROOT, dir, name), 'utf8')] as const),
  );
  return new Map(read.filter(([, text]) => concerns(text)));
}

/** The names of the files whose text satisfies this, with the reads in them. */
function holders(files: Map<string, string>, found: (text: string) => string[]): Map<string, string[]> {
  return new Map([...files].map(([name, text]) => [name, found(text)] as const).filter(([, hits]) => hits.length > 0));
}

describe('what the type refuses', () => {
  const agreement: Agreement = {
    number: storedAgreement(AGREEMENT_NUMBER),
    at: '2026-12-16T10:00:00.000Z',
    how: 'flag',
  };
  const facts: HostFacts = { hostId: 'h', notice: null, usageText: storedAgreement(AGREEMENT_NUMBER) };

  it('has its forms and refusals checked by the typecheck, which these only name', () => {
    expect([forms, refusals].map((each) => typeof each)).toEqual(['function', 'function']);
  });

  it.each(FORMS_FROM_TEXT)('cannot be %s', { timeout: COMPILE_MS }, (_name, expression, code) => {
    expect(codesOf(returning(expression))).toEqual([code]);
  });

  it.each(FORMS_THAT_COMPILE)('can be written as %s', { timeout: COMPILE_MS }, (expression) => {
    expect(codesOf(returning(expression))).toEqual([]);
  });

  it(
    'cannot be switched on: a case of a number is not comparable with it, though one of a number is',
    { timeout: COMPILE_MS },
    () => {
      expect([
        codesOf(switching('StoredAgreement', String(TEXT_3))),
        codesOf(switching('number', String(TEXT_3))),
      ]).toEqual([[NOT_COMPARABLE], []]);
    },
  );

  it('is asked of the rule, with none, with a stored number from either file and with an oldest of the feature', () => {
    expect([
      agreementAccepted(agreement.number),
      agreementAccepted(facts.usageText),
      agreementAccepted(undefined),
      agreementAccepted(null),
      agreementAccepted(agreement.number, OLDEST_ACCEPTED_AGREEMENT),
      agreementAccepted(agreement.number, AGREEMENT_NUMBER + STEP),
      agreementAccepted(storedAgreement(READABLE_AGREEMENT)),
      agreementAccepted(storedAgreement(READABLE_AGREEMENT + STEP)),
    ]).toEqual([true, true, false, false, true, false, true, false]);
  });

  // FM-E06-S01-T07: before any release stores 6, a stored 6 is read at text 5's scope, while a login still stores 5.
  it('reads a stored 6 at text 5 scope and refuses 7 (FM-E06-S01-T07)', () => {
    expect([AGREEMENT_NUMBER, OLDEST_ACCEPTED_AGREEMENT, READABLE_AGREEMENT, HELD_TEXT]).toEqual([
      TEXT_5,
      TEXT_3,
      TEXT_6,
      TEXT_5,
    ]);
    expect([
      agreementAccepted(storedAgreement(TEXT_5)),
      agreementAccepted(storedAgreement(TEXT_6)),
      agreementAccepted(storedAgreement(TEXT_5), HELD_TEXT),
      agreementAccepted(storedAgreement(TEXT_6), HELD_TEXT),
      agreementAccepted(storedAgreement(TEXT_7)),
      agreementAccepted(storedAgreement(TEXT_7), HELD_TEXT),
    ]).toEqual([true, true, true, true, false, false]);
  });

  it('is shown as the text it is for, and is stored as the number it is', () => {
    expect(storedAgreementText(agreement.number)).toBe(String(AGREEMENT_NUMBER));
    expect(JSON.stringify(agreement)).toBe(
      `{"number":${String(AGREEMENT_NUMBER)},"at":"2026-12-16T10:00:00.000Z","how":"flag"}`,
    );
  });
});

/** Source that reads what only the readers may, each in one spelling; every one must be found, once. */
const PLANTED: readonly (readonly [string, string])[] = [
  ['a dot read that decides by presence alone', 'return settings.agreement !== null;'],
  ['an optional chain to the number', 'return settings?.agreement?.number === undefined;'],
  ['a conversion of the number', 'return Number(settings.agreement?.number) >= 3;'],
  ['a typeof, then a comparison', "const n = settings.agreement?.number; return typeof n === 'number' && n >= 3;"],
  ['a bracket', "return settings['agreement'];"],
  ['a bracket with a template', 'return settings[`agreement`];'],
  ['a destructuring', 'const { agreement } = settings;'],
  ['a destructuring that renames it', 'const { agreement: given } = settings;'],
  ['a destructuring by a string', "const { 'agreement': given } = settings;"],
  ['a parameter destructured', 'const f = ({ agreement }: ChannelSettings) => agreement;'],
  ['its type by key', "type Held = ChannelSettings['agreement'];"],
];

/** Source that does not read it: a variable of the name, the rule, a literal that makes one, a comment, a word. */
const NOT_READS: readonly string[] = [
  'const agreement = 1;',
  'return agreementAccepted(stored);',
  'const made = { hostId, agreement: null };',
  '// settings.agreement is for the readers',
  "const word = 'agreement';",
  'const [agreement] = list;',
  'return `the agreement is ${text}`;',
];

/** The forms the compiler lets through, which is why the reading is held by name. */
const FORMS_THE_COMPILER_ALLOWS: readonly string[] = [
  "typeof stored === 'number' && stored >= 3",
  'Number(stored) >= 3',
  '+stored >= 3',
  'Object.is(stored, 3)',
  '(stored as unknown as number) >= 3',
];

describe('what a type cannot see: the reading of the settings', () => {
  it.each(FORMS_THE_COMPILER_ALLOWS)(
    'compiles as %s, so nothing but the reading of the record holds it',
    { timeout: COMPILE_MS },
    (expression) => {
      expect(codesOf(returning(expression))).toEqual([]);
    },
  );

  it.each(PLANTED)('finds %s', (_name, source) => {
    expect(readsIn(`function f() {\n  ${source}\n}`)).toHaveLength(1);
  });

  it.each(NOT_READS)('finds nothing in %s', (source) => {
    expect(readsIn(source)).toEqual([]);
  });

  it('names `usageText` and the two files by their strings and identifiers, and not by a comment', () => {
    expect(rawNamesIn("join(dir, 'channels.json')")).toEqual(['channels.json']);
    expect(rawNamesIn('join(dir, `${home}/host-facts.json`)')).toEqual(['host-facts.json']);
    expect(rawNamesIn('const { usageText } = facts;')).toEqual([ONLY_IN]);
    expect(rawNamesIn("// channels.json, host-facts.json and usageText are the readers'")).toEqual([]);
  });

  it('is read in the files that may and in no other file that can hold the settings', async () => {
    const scope = await sourcesUnder('src', (text) => SETTINGS_MODULES.some((module) => text.includes(module)));
    expect([...scope.keys()]).toEqual(
      expect.arrayContaining([
        'daemon/cloud/channel-relay.ts',
        'daemon/cloud/artifacts-wiring.ts',
        'daemon/compose.ts',
      ]),
    );
    const reads = holders(scope, readsIn);
    expect(
      [...reads.keys()].filter((name) => !MAY_READ.includes(name)).map((name) => `${name}: ${String(reads.get(name))}`),
    ).toEqual([]);
    expect(MAY_READ.filter((name) => !reads.has(name))).toEqual([]);
  });

  it('has `channels.json`, `host-facts.json` and `usageText` named only where their readers are', async () => {
    const files = new Map([
      ...[...(await sourcesUnder('src', () => true))].map(([name, text]) => [`src/${name}`, text] as const),
      ...[...(await sourcesUnder('tools', () => true))].map(([name, text]) => [`tools/${name}`, text] as const),
    ]);
    const named = holders(files, rawNamesIn);
    const allowed = (path: string, name: string): boolean =>
      RAW_NAMES.some(([each, paths]) => each === name && paths.some((file) => `src/${file}` === path));
    expect(
      [...named].flatMap(([path, names]) =>
        names.filter((name) => !allowed(path, name)).map((name) => `${path}: ${name}`),
      ),
    ).toEqual([]);
    expect(
      RAW_NAMES.flatMap(([name, paths]) =>
        paths.filter((file) => !named.get(`src/${file}`)?.includes(name)).map((file) => `${file}: ${name}`),
      ),
    ).toEqual([]);
  });
});
