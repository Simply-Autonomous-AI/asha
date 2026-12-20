// What a shipped test reads that the public export leaves out (tools/oss/manifest.json; docs/plans/archive/oss-release.md R12;
// PRINCIPLES §21). A clean clone of the export of 36f1385c1 failed 13 unit files, each reading a path the manifest
// excludes, and the export of 53a39eba3 failed the integration test cloud-relay-paths, which read an excluded pack as
// `join(REPO, 'modules', PACK)`: both were found only by `npm run oss:check`'s clone, slow and run only before a
// release. These are the cheap checks tests/unit/oss-test-reads.test.ts runs in `npm test` instead:
//
// - `recordedLeaks`: a unit test's reads as observed, from tests/unit/tree-reads.json (tests/helpers/tree-reads.setup.ts
//   fails a test that reads a path its line does not hold, so the record is never short of what the test read). A read
//   of a path the manifest excludes, or of one inside it, is named. A read of the whole tree (`.`, a test that runs git
//   in the checkout) or a walk of a folder that holds an excluded path (`modules`, `tests/unit`) is not: what such a
//   test reads is on disk in either tree, and whether it is robust to the excluded paths' absence is in its text.
// - `walkers`: those tests, the unit tests whose line holds `.` or such a folder.
// - `namedLeaks`: a file's text, for the walkers and for the tiers the record does not cover (integration, agents,
//   whose recording would mean running a real daemon, the portal's browsers and the agents' models). A path is made of
//   a string literal, a run of them separated by commas (`'modules', 'image_generation'`), or a name the same file
//   binds to a string literal (`const PACK = 'image_generation'`, `let`, `: string` or `as const` too, then
//   `'modules', PACK` or `` `modules/${PACK}` ``; a template's text after a name it does not bind is read as a run of
//   its own). A statement is read whole: a line ending in `(` or `,` is read with the next, as Prettier breaks a long
//   `join(` one argument a line; a comment line is not read. Every run counts (`anywhere`, a leading `../` dropped), or
//   only one that follows a folder of the repository (`rooted`): `import.meta.dirname` (or
//   `dirname(fileURLToPath(import.meta.url))`), `new URL('<relative>', import.meta.url)`, or a name the file binds to
//   one of those joined to string literals, as `const ROOT = join(import.meta.dirname, '..', '..')` or
//   `resolve(import.meta.dirname, '../..')`, then `join(ROOT, 'evals', 'probes', …)`, and so on from such a name
//   (`const MODS = join(ROOT, 'modules')`), or a name imported from a file of the tree that binds it so
//   (`import { ROOT } from '../helpers/chat-eval-scripted.js'`, the release 0.2.14's oss:check of 398589f55). The
//   walkers are read rooted: they name excluded paths as data — a manifest's table, a filter, a fixture's file — far
//   more often than they read one, and a read of the tree's own files is made from its root. A path the manifest ships
//   by an entry of its own (`evals/chat/results/<model>.json`) is none. Still unread (debt D356): a path built from a
//   function's parameter, a root taken from `process.cwd()`, and a template that spans lines.
// - `listedLeaks`: a tracked file the export leaves out, named whole in a shipped test that lists the tree with git,
//   whose listing the published tree never holds it in (suite-app-chat of 398589f55).
// - `existenceLeaks`: a shipped test giving test:affected's selection the real tree's inputs and an existence that holds
//   every path, which in the published tree reads a guard the export leaves out (test-affected of 398589f55).

import { dirname, posix } from 'node:path';

import { classify, type Manifest } from '../../tools/oss/manifest.mjs';
import { HELD_BACK, heldBackWithin } from '../../tools/release/held-back.mjs';
import { WHOLE_TREE, type TreeReads } from '../../tools/affected/tree-reads.mjs';

/** Whether the export leaves out `path`, a file or a folder written without its trailing `/`. */
function leftOut(manifest: Manifest, path: string): boolean {
  return classify(manifest, path) === 'exclude' || classify(manifest, `${path}/`) === 'exclude';
}

/** A path a test reads, or its text names, that the export leaves out: the file, its line (0 for a read) and the path. */
export interface Leak {
  readonly file: string;
  readonly line: number;
  readonly path: string;
}

/** Each read in a shipped unit test's line of `record` that the export leaves out, in the record's order. */
export function recordedLeaks(record: TreeReads, manifest: Manifest): Leak[] {
  return Object.entries(record)
    .filter(([test]) => classify(manifest, test) === 'ship')
    .flatMap(([test, reads]) =>
      reads
        .filter((read) => read !== WHOLE_TREE && leftOut(manifest, read))
        .map((path) => ({ file: test, line: 0, path })),
    );
}

/**
 * A relative module specifier in a source's text, its quote kept apart: `from '../x.js'`, `import '../x.js'`,
 * `import('../x.js')` and `export … from './x.js'`. It matches "from '../helpers/a.js'", "import('./b.mjs')" and
 * "import '../c.js'", and rejects "from 'node:fs'" and "from 'vitest'". Tester:
 * https://regex101.com/?regex=%5Cb(%3F%3Afrom%7Cimport)%5B%5Cs(%5D*(%5B%27%22%5D)(%5C.%5C.%3F%5C%2F%5B%5E%27%22%5D%2B)%5C1&testString=from%20%27..%2Fhelpers%2Fa.js%27%0Aimport(%27.%2Fb.mjs%27)%0Aimport%20%27..%2Fc.js%27%0Afrom%20%27node%3Afs%27%0Afrom%20%27vitest%27&flags=g
 */
const RELATIVE_IMPORT = /\b(?:from|import)[\s(]*(['"])(\.\.?\/[^'"]+)\1/g;

/** The files a relative specifier may name, in the order TypeScript and Node look: itself, then `.js` as `.ts`, `.tsx`
 * or `.mts`, `.mjs` as `.mts`. */
function candidates(path: string): string[] {
  if (path.endsWith('.mjs')) return [path, `${path.slice(0, -'.mjs'.length)}.mts`];
  if (path.endsWith('.js')) {
    const stem = path.slice(0, -'.js'.length);
    return [path, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`];
  }
  return [path];
}

/**
 * Each relative import in a shipped source's `text` whose file, among the tree's `tracked` files, the export leaves out
 * — a clone of the export cannot resolve it, so its lint and its tests fail there (the release 0.2.11's oss:check of
 * da68802db: the shipped tests/integration/daemon-exit.test.ts imported tests/helpers/loopback-appsync.ts and the
 * shipped tests/unit/suite-app-stage-tree.test.ts tools/stage-e2e/place-stub.mjs, both excluded, and none of the
 * readers above looks at an import). A comment line is not read; a specifier naming no tracked file is left to the
 * type check.
 */
export function importLeaks(file: string, text: string, manifest: Manifest, tracked: ReadonlySet<string>): Leak[] {
  if (classify(manifest, file) !== 'ship') return [];
  return text.split('\n').flatMap((line, i) => {
    const code = line.trimStart();
    if (code.startsWith('//') || code.startsWith('*')) return [];
    return [...line.matchAll(RELATIVE_IMPORT)].flatMap((m) => {
      const target = candidates(posix.normalize(posix.join(posix.dirname(file), m[2] ?? ''))).find((c) =>
        tracked.has(c),
      );
      return target !== undefined && classify(manifest, target) === 'exclude'
        ? [{ file, line: i + 1, path: target }]
        : [];
    });
  });
}

/**
 * The shipped unit tests whose line in `record` holds `.` or a folder that holds a path the export leaves out: one the
 * manifest excludes, or one the list of what is held back holds (tools/release/held-back.mts).
 */
export function walkers(record: TreeReads, manifest: Manifest): string[] {
  const walks = (read: string): boolean =>
    read === WHOLE_TREE ||
    manifest.exclude.some((entry) => entry.startsWith(`${read}/`)) ||
    heldBackWithin(HELD_BACK, read);
  return Object.entries(record)
    .filter(([test, reads]) => classify(manifest, test) === 'ship' && reads.some(walks))
    .map(([test]) => test);
}

/**
 * A comment's line: `//`, or a block comment's opening or middle (`/*`, `*`); it matches "  // a comment" and
 * " * a block line", and rejects "const x = 1;".
 * https://regex101.com/?regex=%5E%5Cs*(%3F%3A%5C%2F%5C%2F%7C%5C%2F%5C*%7C%5C*)&testString=%20%20%2F%2F%20a%20comment%0A%20*%20a%20block%20line%0Aconst%20x%20%3D%201%3B
 */
const COMMENT = /^\s*(?:\/\/|\/\*|\*)/;
/**
 * `const NAME = '<text>'` (exported or not, or `let`; a `: string` type and `as const` are taken out first, by
 * TYPED and AS_CONST), its name and text: it matches "const PACK = 'image_generation';" and "let P = 'x';", and rejects
 * "const REPO = join(a, b);".
 * https://regex101.com/?regex=%5Cb(%3F%3Aconst%7Clet)%5Cs%2B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5Cs*%3D%5Cs*(%5B%5Cx27%22%5Cx60%5D)(%5B%5E%5Cx27%22%5Cx60%5C%5C%5Cn%24%5D*)%5C2%5Cs*%3B&testString=const%20PACK%20%3D%20'image_generation'%3B%0Alet%20P%20%3D%20'x'%3B%0Aconst%20REPO%20%3D%20join(a%2C%20b)%3B
 */
const BOUND = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])([^'"`\\\n$]*)\2\s*;/g;
/**
 * A binding's `: string` type, taken out: it matches ": string" in "const P: string = 'x';".
 * https://regex101.com/?regex=%3A%5Cs*string(%3F%3D%5Cs*%3D)&testString=const%20P%3A%20string%20%3D%20'x'%3B
 */
const TYPED = /:\s*string(?=\s*=)/g;
/**
 * A literal's `as const`, taken out: it matches " as const" in "const P = 'x' as const;" (Prettier's one space).
 * https://regex101.com/?regex=%20as%20const%5Cb&testString=const%20P%20%3D%20%27x%27%20as%20const%3B
 */
const AS_CONST = / as const\b/g;
/**
 * `const NAME = join(<name>…)` (or `resolve`, `path.join`, `let`), its name, the name it starts from and the rest of
 * its arguments, which `rootsOf` takes only when they are string literals: it matches
 * "const ROOT = join($__dirname__, '..', '..');" and "const MODS = join(ROOT, 'modules');", and rejects
 * "const X = join(f(ROOT), 'a');".
 * https://regex101.com/?regex=%5Cb%28%3F%3Aconst%7Clet%29%5Cs%2B%28%5BA-Za-z_%24%5D%5B%5Cw%24%5D%2A%29%5Cs%2A%3D%5Cs%2A%28%3F%3Apath%5C.%29%3F%28%3F%3Ajoin%7Cresolve%29%5C%28%5Cs%2A%28%5BA-Za-z_%24%5D%5B%5Cw%24%5D%2A%29%28%28%3F%3A%5B%5E%5Cw%24%28%29%5Cn%5D%5B%5E%28%29%5Cn%5D%2A%29%3F%29%5C%29&testString=const%20ROOT%20%3D%20join%28%24__dirname__%2C%20%27..%27%2C%20%27..%27%29%3B%0Aconst%20MODS%20%3D%20join%28ROOT%2C%20%27modules%27%29%3B%0Aconst%20X%20%3D%20join%28f%28ROOT%29%2C%20%27a%27%29%3B
 */
const JOINED =
  /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:path\.)?(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)((?:[^\w$()\n][^()\n]*)?)\)/g;
/**
 * What is left of a JOINED match's arguments once its string literals are taken out, when they were nothing else:
 * commas and white space. It matches ", , " and rejects ", name".
 * https://regex101.com/?regex=%5E%5B%5Cs%2C%5D*%24&testString=%2C%20%2C%20
 */
const ONLY_LITERALS = /^[\s,]*$/;
/**
 * `const NAME = <name>;`, a root's other name: it matches "const UP = $__dirname__;" and rejects "const UP = f(x);".
 * https://regex101.com/?regex=%5Cb(%3F%3Aconst%7Clet)%5Cs%2B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5Cs*%3D%5Cs*(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5Cs*%3B&testString=const%20UP%20%3D%20%24__dirname__%3B%0Aconst%20UP%20%3D%20f(x)%3B
 */
const ALIAS = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*;/g;
/**
 * A quoted part of a JOINED match's list: it matches "'..'" and "'modules'" in ", '..', 'modules'".
 * https://regex101.com/?flags=g&regex=%5Cx27(%5B%5E%5Cx27%5Cn%5D*)%5Cx27&testString=%2C%20'..'%2C%20'modules'
 */
const QUOTED = /'([^'\n]*)'/g;
/**
 * `fileURLToPath(new URL('<relative>', import.meta.url))` or `new URL('<relative>', import.meta.url)`, read as
 * `join(import.meta.dirname, '<relative>')`: it matches "new URL('../../docs', import.meta.url)" and rejects
 * "new URL(href)".
 * https://regex101.com/?regex=(%3F%3AfileURLToPath%5C(%5Cs*)%3Fnew%20URL%5C(%5Cs*(%5B%5Cx27%22%5Cx60%5D)(%5B%5E%5Cx27%22%5Cx60%5Cn%24%5D*)%5C1%5Cs*%2C%5Cs*import%5C.meta%5C.url%5Cs*%5C)(%5Cs*%5C))%3F&testString=new%20URL('..%2F..%2Fdocs'%2C%20import.meta.url)%0Anew%20URL(href)
 */
const URL_HERE = /(?:fileURLToPath\(\s*)?new URL\(\s*(['"`])([^'"`\n$]*)\1\s*,\s*import\.meta\.url\s*\)(\s*\))?/g;
/**
 * `dirname(fileURLToPath(import.meta.url))`, read as `import.meta.dirname`.
 * https://regex101.com/?regex=%5Cbdirname%5C(%5Cs*fileURLToPath%5C(%5Cs*import%5C.meta%5C.url%5Cs*%5C)%5Cs*%5C)&testString=const%20UP%20%3D%20dirname(fileURLToPath(import.meta.url))%3B
 */
const DIRNAME_OF_URL = /\bdirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)/g;
/**
 * A line a statement goes on from: it ends in `(` or `,`. It matches "read(join(" and "  REPO," and rejects "));".
 * https://regex101.com/?regex=%5B(%2C%5D%5Cs*%24&testString=read(join(%0A%20%20REPO%2C%0A))%3B
 */
const GOES_ON = /[(,]\s*$/;
/**
 * Leading `../` and `./` parts, dropped in the anywhere reach: it matches "../../" in "../../modules/x".
 * https://regex101.com/?regex=%5E(%3F%3A%5C.%5C.%3F%5C%2F)%2B&testString=..%2F..%2Fmodules%2Fx
 */
const LEADING_UP = /^(?:\.\.?\/)+/;
/**
 * `import.meta.dirname`, read as one name: it matches "join(import.meta.dirname, '..')" and rejects
 * "import.meta.filename".
 * https://regex101.com/?regex=%5Cbimport%5C.meta%5C.dirname%5Cb&testString=join(import.meta.dirname%2C%20'..')%0Aimport.meta.filename
 */
const DIRNAME = /\bimport\.meta\.dirname\b/g;
/** The name `import.meta.dirname` is read as: no source names it, since `$` and `_` begin no name in the tree. */
const HERE = '$__dirname__';
/**
 * A line's tokens: a quoted string ('…', "…" or `…`, to the next of its own quote), a name, a comma or white space, or
 * any other one character, which ends a run. In "join(REPO, 'modules', PACK)" it reads join, (, REPO, the comma,
 * 'modules', the comma, PACK and ); every character is some token, so none is rejected.
 * https://regex101.com/?flags=g&regex=(%5B%5Cx27%22%5Cx60%5D)(.*%3F)%5C1%7C(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%7C(%2C%7C%5Cs%2B)%7C(.)&testString=join(REPO%2C%20'modules'%2C%20PACK)
 */
const TOKEN = /(['"`])(.*?)\1|([A-Za-z_$][\w$]*)|(,|\s+)|(.)/g;
/**
 * A template's `${NAME}`: it matches "${PACK}" in "`modules/${PACK}/x`" and rejects "${a.b}".
 * https://regex101.com/?regex=%5C%24%5C%7B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5C%7D&testString=%60modules%2F%24%7BPACK%7D%2Fx%60%20and%20%24%7Ba.b%7D
 */
const PLACE = /\$\{([A-Za-z_$][\w$]*)\}/g;
/**
 * A path's shape: parts of letters, digits and `._@+-`, joined by single slashes; it matches
 * "modules/image_generation/team.json" and rejects "tests/agents/results/gate.json: commit is HEAD" (a message).
 * https://regex101.com/?regex=%5E%5B%5Cw.%40%2B-%5D%2B(%3F%3A%5C%2F%5B%5Cw.%40%2B-%5D%2B)*%24&testString=modules%2Fimage_generation%2Fteam.json
 */
const PATH_SHAPE = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/;
/**
 * A trailing slash, dropped: it matches "modules/image_generation/" and rejects "modules/image_generation".
 * https://regex101.com/?regex=%5C%2F%24&testString=modules%2Fimage_generation%2F
 */
const TRAILING = /\/$/;
/** A piece of a template: its text, and the folder it starts in when it follows a root name (`${ROOT}/docs`). */
interface Piece {
  readonly from: string | undefined;
  readonly text: string;
}

/**
 * A template's pieces: its text with each `${NAME}` bound in the file put in, broken at each it does not bind; the
 * piece after a root's name starts in that root's folder, its leading `/` dropped.
 */
function pieces(
  template: string,
  bound: ReadonlyMap<string, string>,
  roots: ReadonlyMap<string, string>,
): readonly Piece[] {
  const out: Piece[] = [];
  let from: string | undefined;
  let text = '';
  let last = 0;
  for (const m of template.matchAll(PLACE)) {
    const name = m[1] ?? '';
    text += template.slice(last, m.index);
    last = m.index + m[0].length;
    const value = bound.get(name);
    if (value !== undefined) {
      text += value;
      continue;
    }
    out.push({ from, text });
    from = roots.get(name);
    text = '';
  }
  out.push({ from, text: text + template.slice(last) });
  return out.map((p, i) => (i === 0 ? p : { ...p, text: p.text.replace(/^\/+/, '') }));
}

/** A run of path parts, and the folder it starts in when it follows a root name (`ROOT, 'docs'`). */
interface Run {
  readonly from: string | undefined;
  readonly parts: readonly string[];
}

/** The runs read so far, the one being read, and whether a part may join it (at its start or after a comma). */
interface Reading {
  readonly done: readonly Run[];
  readonly run: Run;
  readonly open: boolean;
}

const NO_RUN: Run = { from: undefined, parts: [] };
const ended = (r: Reading): Reading => ({
  done: r.run.parts.length > 0 ? [...r.done, r.run] : r.done,
  run: NO_RUN,
  open: true,
});

/** Each run of a line's path parts: strings and bound names, separated by commas and nothing else. */
function runs(line: string, bound: ReadonlyMap<string, string>, roots: ReadonlyMap<string, string>): readonly Run[] {
  const start: Reading = { done: [], run: NO_RUN, open: true };
  const read = [...line.matchAll(TOKEN)].reduce<Reading>((r, m) => {
    const [, quote, quoted, name, between] = m;
    if (between !== undefined) return between === ',' ? { ...r, open: true } : r;
    const root = name === undefined ? undefined : roots.get(name);
    if (root !== undefined) return { ...ended(r), run: { from: root, parts: [] }, open: false };
    if (quote === '`' && quoted !== undefined) {
      const [first, ...rest] = pieces(quoted, bound, roots);
      const joined = r.open ? r : ended(r);
      const head: Reading = {
        done: joined.done,
        run: { from: joined.run.from, parts: [...joined.run.parts, first?.text ?? ''] },
        open: false,
      };
      return rest.reduce<Reading>(
        (acc, p) => ({ ...ended(acc), run: { from: p.from, parts: [p.text] }, open: false }),
        head,
      );
    }
    const part = quoted ?? bound.get(name ?? '');
    if (part === undefined) return ended(r);
    const from = r.open ? r : ended(r);
    return { done: from.done, run: { from: from.run.from, parts: [...from.run.parts, part] }, open: false };
  }, start);
  return ended(read).done;
}

/**
 * The shortest of `path`'s leading folders, or itself, that the export leaves out, when its shape is a path's and the
 * export does not ship it by an entry of its own (`evals/chat/results/<model>.json`, shipped from an excluded folder).
 */
function firstLeftOut(path: string, manifest: Manifest): string | undefined {
  if (!PATH_SHAPE.test(path) || manifest.ship.includes(path)) return undefined;
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/')).find((p) => leftOut(manifest, p));
}

/** A run's path from its root, normalised, or undefined when it climbs out of the repository. */
function rootedPath(run: Run): string | undefined {
  const path = posix.normalize(posix.join(run.from ?? '.', ...run.parts));
  return path === '..' || path.startsWith('../') ? undefined : path;
}

/** Each run's paths from each part on: its parts joined by `/`, with no doubled, leading `./` or `../`, or trailing `/`. */
function anywherePaths(run: Run): string[] {
  return run.parts.map((_, start) =>
    posix.normalize(run.parts.slice(start).join('/')).replace(LEADING_UP, '').replace(TRAILING, ''),
  );
}

/** Each statement of `text` and the line it starts on: a line ending in `(` or `,` goes on to the next; comments are left out. */
function statements(text: string): readonly { readonly line: number; readonly text: string }[] {
  const out: { line: number; text: string }[] = [];
  let open = false;
  text.split('\n').forEach((line, i) => {
    if (COMMENT.test(line)) return;
    const last = out.at(-1);
    if (open && last !== undefined) last.text += ` ${line.trim()}`;
    else out.push({ line: i + 1, text: line });
    open = GOES_ON.test(line);
  });
  return out;
}

/**
 * The roots `text` binds: `HERE` at `here`, each name it imports that is a root where it is bound (`imported`), and each
 * name joined from a root to string literals, or bound to a root's name, at that folder.
 */
function rootsOf(
  text: string,
  here: string,
  imported: ReadonlyMap<string, string> = new Map(),
): ReadonlyMap<string, string> {
  const roots = new Map([[HERE, here], ...imported]);
  const joins = [
    ...[...text.matchAll(JOINED)]
      .filter((m) => ONLY_LITERALS.test((m[3] ?? '').replace(QUOTED, '')))
      .map((m) => ({
        name: m[1] ?? '',
        base: m[2] ?? '',
        parts: [...(m[3] ?? '').matchAll(QUOTED)].map((q) => q[1] ?? ''),
      })),
    ...[...text.matchAll(ALIAS)].map((m) => ({ name: m[1] ?? '', base: m[2] ?? '', parts: [] })),
  ];
  // Each pass adds the names joined from a root found before it; a name is bound once, so this ends.
  for (let added = true; added;) {
    added = false;
    for (const j of joins) {
      const base = roots.get(j.base);
      if (base === undefined || roots.has(j.name)) continue;
      roots.set(j.name, posix.join(base, ...j.parts));
      added = true;
    }
  }
  return roots;
}

/** `text` with a binding's `: string` and `as const` taken out, and the forms of the file's own folder written as `import.meta.dirname`, which runs and roots read. */
const asDirname = (text: string): string =>
  text
    .replace(TYPED, '')
    .replace(AS_CONST, '')
    .replace(DIRNAME_OF_URL, 'import.meta.dirname')
    .replace(
      URL_HERE,
      (_whole, quote: string, relative: string) => `join(import.meta.dirname, ${quote}${relative}${quote})`,
    );

/** Which runs `namedLeaks` reads: every one, or only those that follow the repository's root. */
export type Reach = 'anywhere' | 'rooted';

/** `text` as the readers read it: its statements, comments left out, with the file's own folder written as `HERE`. */
const readable = (text: string): readonly { readonly line: number; readonly text: string }[] =>
  statements(text).map((s) => ({ ...s, text: asDirname(s.text).replace(DIRNAME, HERE) }));

/**
 * `import { A, B as C } from '<relative>'`, its names and specifier, across lines as Prettier breaks a long one: it
 * matches "import { ROOT } from '../helpers/a.js';" and "import {\n  ROOT as REPO,\n} from './b.js';", and rejects
 * "import { x } from 'node:fs';".
 * https://regex101.com/?regex=%5Cbimport%5Cs%2B(%3F%3Atype%5Cs%2B)%3F%5C%7B(%5B%5E%7D%5D*)%5C%7D%5Cs*from%5Cs*(%5B'%22%5D)(%5C.%5C.%3F%5C%2F%5B%5E'%22%5D%2B)%5C2&testString=import%20%7B%20ROOT%20%7D%20from%20'..%2Fhelpers%2Fa.js'%3B%0Aimport%20%7B%20x%20%7D%20from%20'node%3Afs'%3B
 */
const NAMED_IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])(\.\.?\/[^'"]+)\2/g;
/**
 * One imported name, and the name it is bound to here: it matches "ROOT" and "ROOT as REPO", and rejects "type X".
 * https://regex101.com/?regex=%5E%5Cs*(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)(%3F%3A%5Cs%2Bas%5Cs%2B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*))%3F%5Cs*%24&testString=ROOT%20as%20REPO
 */
const IMPORTED_NAME = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/;

/**
 * The roots `text`, the content of `file`, imports by name from a file of the tree, each at the folder that file binds it
 * to: `import { ROOT } from '../helpers/chat-eval-scripted.js'`, where that file binds `ROOT = join(import.meta.dirname,
 * '..', '..')`, is the repository's root (chat-eval-record of 398589f55 read the run folders the export leaves out as
 * `join(ROOT, RESULTS)`, its root imported). `read` gives a file's text, or undefined when the tree has no such file; the
 * imported file's own imports are not followed.
 */
function importedRoots(
  file: string,
  text: string,
  read: (path: string) => string | undefined,
): ReadonlyMap<string, string> {
  return new Map(
    [...text.matchAll(NAMED_IMPORT)].flatMap((m) => {
      const from = posix.normalize(posix.join(posix.dirname(file), m[3] ?? ''));
      const found = candidates(from)
        .map((path) => ({ path, text: read(path) }))
        .find((c) => c.text !== undefined);
      if (found?.text === undefined) return [];
      const roots = rootsOf(
        readable(found.text)
          .map((s) => s.text)
          .join('\n'),
        dirname(found.path),
      );
      return (m[1] ?? '').split(',').flatMap((part): [string, string][] => {
        const named = IMPORTED_NAME.exec(part);
        const root = named === null ? undefined : roots.get(named[1] ?? '');
        return named === null || root === undefined ? [] : [[named[2] ?? named[1] ?? '', root]];
      });
    }),
  );
}

/** Nothing of the tree: the reader of a file that imports no root. */
const NO_FILES = (): undefined => undefined;

/**
 * Each path into one the export leaves out that `text`, the content of `file`, names, in order, once a line. A root it
 * imports by name is read through `read`, the tree's files by path.
 */
export function namedLeaks(
  file: string,
  text: string,
  manifest: Manifest,
  reach: Reach,
  read: (path: string) => string | undefined = NO_FILES,
): Leak[] {
  const statementsRead = readable(text);
  const whole = statementsRead.map((s) => s.text).join('\n');
  const bound = new Map([...whole.matchAll(BOUND)].map((m) => [m[1] ?? '', m[3] ?? '']));
  const roots = rootsOf(whole, dirname(file), importedRoots(file, text, read));
  return statementsRead.flatMap((statement) => {
    const paths = runs(statement.text, bound, roots).flatMap((run): string[] => {
      if (run.from !== undefined) return [rootedPath(run)].filter((p) => p !== undefined);
      return reach === 'anywhere' ? anywherePaths(run) : [];
    });
    const left = paths.flatMap((p) => firstLeftOut(p, manifest) ?? []);
    return [...new Set(left)].map((path) => ({ file, line: statement.line, path }));
  });
}

/**
 * A string written whole, with no expression in it: its text. It matches "'tools/stage-e2e/place-twin.mts'" and
 * "`a/b.ts`", and rejects "`${a}/b.ts`".
 * https://regex101.com/?flags=g&regex=(%5B'%22%5Cx60%5D)(%5B%5E'%22%5Cx60%5C%5C%5Cn%24%5D%2B)%5C1&testString=expect(x).toContain('tools%2Fstage-e2e%2Fplace-twin.mts')%3B%20%60a%2Fb.ts%60%20%60%24%7Ba%7D%2Fb.ts%60
 */
const WHOLE_STRING = /(['"`])([^'"`\\\n$]+)\1/g;

/**
 * Each tracked file the export leaves out that `text`, the content of a shipped test that lists the tree with git (`.` in
 * its recorded reads), names as one whole string: the published tree's listing never holds it, so a table of the listing
 * holding it fails there (suite-app-chat of 398589f55 expected the twin's placer and tree test among the tracked files).
 * A file named as data (a manifest's table, a filter, a fixture) is one of the allowed. The path is given as its shortest
 * folder the export leaves out, as the other readers give it.
 */
export function listedLeaks(file: string, text: string, manifest: Manifest, tracked: ReadonlySet<string>): Leak[] {
  if (classify(manifest, file) !== 'ship') return [];
  return statements(text).flatMap((statement) => {
    const named = [...statement.text.matchAll(WHOLE_STRING)]
      .map((m) => m[2] ?? '')
      .filter((path) => tracked.has(path) && classify(manifest, path) === 'exclude')
      .flatMap((path) => firstLeftOut(path, manifest) ?? []);
    return [...new Set(named)].map((path) => ({ file, line: statement.line, path }));
  });
}

/**
 * `const NAME = (…) => true`, an existence that holds every path (a `: boolean` return type allowed): its name. It matches
 * "const exists = (): boolean => true;" and "const all = (_p: string) => true;", and rejects
 * "const exists = (p: string): boolean => present.has(p);".
 * https://regex101.com/?flags=g&regex=%5Cb(%3F%3Aconst%7Clet)%5Cs%2B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5Cs*%3D%5Cs*%5C(%5B%5E()%5D*%5C)%5Cs*(%3F%3A%3A%5Cs*boolean%5Cs*)%3F%3D%3E%5Cs*true%5Cb&testString=const%20exists%20%3D%20()%3A%20boolean%20%3D%3E%20true%3B%0Aconst%20exists%20%3D%20(p%3A%20string)%3A%20boolean%20%3D%3E%20present.has(p)%3B
 */
const ALWAYS_TRUE = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\([^()]*\)\s*(?::\s*boolean\s*)?=>\s*true\b/g;
/**
 * An arrow written in place that holds every path: it matches "() => true" and "(): boolean => true", and rejects
 * "() => false".
 * https://regex101.com/?regex=%5E%5C(%5B%5E()%5D*%5C)%5Cs*(%3F%3A%3A%5Cs*boolean%5Cs*)%3F%3D%3E%5Cs*true%24&testString=()%20%3D%3E%20true
 */
const TRUE_ARROW = /^\([^()]*\)\s*(?::\s*boolean\s*)?=>\s*true$/;
/**
 * `const NAME = affectedInputs(`, the real tree's inputs to the selection: its name. It matches
 * "const inputs = affectedInputs(ROOT);" and rejects "const inputs = { treeReads };".
 * https://regex101.com/?flags=g&regex=%5Cb(%3F%3Aconst%7Clet)%5Cs%2B(%5BA-Za-z_%24%5D%5B%5Cw%24%5D*)%5Cs*%3D%5Cs*affectedInputs%5C(&testString=const%20inputs%20%3D%20affectedInputs(ROOT)%3B
 */
const REAL_INPUTS = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*affectedInputs\(/g;
/** Where a call to the selection begins. */
const SELECTION_CALL = 'selection(';

/** The arguments of the call whose `(` is at `open` in `text`, split at its own commas, each trimmed. */
function callArguments(text: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i] ?? '';
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    if (depth === 0) {
      args.push(text.slice(start, i).trim());
      return args;
    }
    if (c === ',' && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

/**
 * Each call in `text`, the content of a shipped test, that gives test:affected's selection the real tree's inputs
 * (`affectedInputs(…)`, or a name bound to them) with an existence that holds every path: the published tree has none of
 * the paths the export leaves out, so a guard the selection then reads is not there (test-affected of 398589f55 read the
 * relay test that way, and failed only in the export's clone). Its path is the call's, `selection`.
 */
export function existenceLeaks(file: string, text: string, manifest: Manifest): Leak[] {
  if (classify(manifest, file) !== 'ship') return [];
  const read = readable(text);
  const whole = read.map((s) => s.text).join('\n');
  const always = new Set([...whole.matchAll(ALWAYS_TRUE)].map((m) => m[1] ?? ''));
  const real = new Set([...whole.matchAll(REAL_INPUTS)].map((m) => m[1] ?? ''));
  return read.flatMap((statement) => {
    const at = statement.text.indexOf(SELECTION_CALL);
    if (at < 0 || /[\w$.]$/.test(statement.text.slice(0, at))) return [];
    const [, exists = '', inputs = ''] = callArguments(statement.text, at + SELECTION_CALL.length - 1);
    const realTree = inputs.startsWith('affectedInputs(') || real.has(inputs);
    const everyPath = always.has(exists) || TRUE_ARROW.test(exists);
    return realTree && everyPath ? [{ file, line: statement.line, path: 'selection' }] : [];
  });
}
