// The names guard (docs/plans/chat.md, R7, step 12; A5): `src/` and `tools/` serve every application alike, so none of
// them may name one. Each `module.json` of kind Application (the modules' and the test-only fixtures') gives its names:
// the module id, `app-<slug>` (its channel), `/apps/<slug>` (its route), its title as a whole string, and its slug as a
// whole string beside the word `slug` or `app`, and, for an application with an API, each path and each operation id of
// its image's committed document as a whole string (R111). The guard fails when a file of `src/` or `tools/` holds one
// outside a comment: a new application must need no change there (R7).
//
// The forms are the application's own, not its words: a slug that is an ordinary word, as `chat` is (its fixture's slug
// here), is found as `slug: 'chat'` and not as `kind: 'chat'`, and a longer word that holds it (`chatty`, `app-chatter`) is
// not it. Comments are the one place a name may stand: they say what a thing was made for, and run nothing.

import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { applicationNameFindings, applicationsAt, framework } from '../helpers/application-names.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
/** Where an application's manifest is: the modules, and the test-only applications of the integration tests. */
const MANIFESTS = ['modules', 'tests/fixtures/apps'];
/** Where the framework's code is, and so where no application's name may be. */
const FRAMEWORK = ['src', 'tools'];

/**
 * The one file of tools/ that may name an application, by its path alone: the list of what is held back names the
 * modules it holds, `modules/app_chat/` among them, as paths to leave out of a release, and T28 empties it. Any other
 * file of tools/, whatever its name, is read as before.
 */
const HELD_LIST = 'tools/release/held-back.mts';
const exceptTheList = (findings: readonly string[]): string[] =>
  findings.filter((finding) => !finding.startsWith(`${HELD_LIST}:`));

let tree: string;

beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'asha-names-'));
});

afterEach(() => {
  rmSync(tree, { recursive: true, force: true });
});

/** A file of the temporary tree, made with the folders above it. */
function put(path: string, text: string): void {
  const full = join(tree, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

/** The manifest of an application whose slug is the ordinary word `chat`, as the guard's own fixture. */
function putChat(extra: Record<string, unknown> = {}): void {
  put(
    'modules/app_chat/module.json',
    JSON.stringify({
      id: 'app_chat',
      kind: 'Application',
      application: { slug: 'chat', title: 'Chat Fixture', ...extra },
    }),
  );
}

/** The guard's findings over the temporary tree, as `file:line form`. */
function found(): string[] {
  return applicationNameFindings(tree, applicationsAt(tree, MANIFESTS), FRAMEWORK);
}

describe('the list of what is held back is the one file of tools/ exempt, by its path alone (R157)', () => {
  const NAMING = "export const HELD = ['modules/app_chat/'];\nexport const id = join('modules', 'app_chat');\n";

  it('finds the module in the list, and in a file of another name or another folder, which are not exempt', () => {
    putChat();
    put('tools/release/held-back.mts', NAMING);
    put('tools/release/held-back-two.mts', NAMING);
    put('tools/held-back.mts', NAMING);
    put('tools/oss/held-back.mts', NAMING);
    put('tools/release/held-back.mts.bak', NAMING);
    const findings = found();
    expect(findings.filter((finding) => finding.startsWith(`${HELD_LIST}:`))).not.toEqual([]);
    expect([...new Set(exceptTheList(findings).map((finding) => finding.split(':')[0]))]).toEqual([
      'tools/held-back.mts',
      'tools/oss/held-back.mts',
      'tools/release/held-back-two.mts',
    ]);
  });
});

describe('the applications the guard reads', () => {
  it('are the manifests of kind Application under modules/ and tests/fixtures/apps/, and no other kind', () => {
    putChat();
    put('modules/a_plugin/module.json', JSON.stringify({ id: 'a_plugin', kind: 'Plugin', application: {} }));
    put(
      'tests/fixtures/apps/other/module.json',
      JSON.stringify({ id: 'app_other', kind: 'Application', application: { slug: 'other', title: 'Other' } }),
    );
    expect(applicationsAt(tree, MANIFESTS).map((each) => [each.id, each.slug, each.title])).toEqual([
      ['app_chat', 'chat', 'Chat Fixture'],
      ['app_other', 'other', 'Other'],
    ]);
  });

  it('are those of the repository itself: the Image Generation app, Counter and Notes', () => {
    const real = applicationsAt(ROOT, MANIFESTS).map((each) => [each.id, each.slug, each.title]);
    expect(real).toEqual(
      expect.arrayContaining([
        ['app_image_generation', 'image-generation', 'Image Generation'],
        ['app_suite_counter', 'suite-counter', 'Counter'],
        ['app_suite_notes', 'suite-notes', 'Notes'],
      ]),
    );
  });
});

describe('the names guard, on a tree of its own whose application has the ordinary word chat as its slug', () => {
  it('finds a slug as a whole string beside the word slug or app, and nothing else it says', () => {
    putChat();
    put('src/ok.ts', "export const kind = { kind: 'chat', channel: 'chat', other: ['chat'] };\n");
    put('src/slug.ts', "export const entry = { slug: 'chat' };\n");
    put('src/app.ts', "export const opened = app === 'chat';\n");
    put('tools/camel.mts', "export const appSlug = 'chat';\n");
    expect(found()).toEqual([
      'src/app.ts:1 the slug chat beside slug or app',
      'src/slug.ts:1 the slug chat beside slug or app',
      'tools/camel.mts:1 the slug chat beside slug or app',
    ]);
  });

  it('finds the module id, the channel app-chat, the route /apps/chat and the title as a whole string', () => {
    putChat();
    put('src/id.ts', "export const where = join('modules', 'app_chat');\n");
    put('src/channel.ts', 'export const channel = `app-chat`;\nexport const other = "app-chat";\n');
    put('src/route.ts', "export const route = '/v1/apps/chat/api';\n");
    put('src/title.ts', "export const title = 'Chat Fixture';\nexport const longer = 'Chat Fixture is a name';\n");
    expect(found()).toEqual([
      'src/channel.ts:1 the channel app-chat',
      'src/channel.ts:2 the channel app-chat',
      'src/id.ts:1 the module id app_chat',
      'src/route.ts:1 the route /apps/chat',
      'src/title.ts:1 the title Chat Fixture',
    ]);
  });

  it('does not find a longer word that holds a name, nor a name that is not whole', () => {
    putChat();
    put(
      'src/near.ts',
      [
        "export const a = 'app-chatter';",
        "export const b = '/v1/apps/chatty/api';",
        "export const c = 'app_chat_room';",
        "export const d = { slug: 'chatty' };",
        "export const e = { slug: 'a chat' };",
        "export const f = 'My Chat Fixture';",
        "export const g = { application: 'chat' };",
        "export const h = { slugs: 'chat' };",
        '',
      ].join('\n'),
    );
    expect(found()).toEqual([]);
  });

  it('does not find a name in a comment, a block comment or a doc comment, and finds one beside them', () => {
    putChat();
    put(
      'src/comments.ts',
      [
        "// The slug: 'chat' of app-chat at /apps/chat, titled 'Chat Fixture', in app_chat.",
        '/* slug: "chat", app_chat, app-chat, /apps/chat */',
        '/**',
        " * app: 'chat' is the channel app-chat.",
        ' */',
        "export const fine = 1; // slug: 'chat'",
        "export const text = 'not a // comment: app-chat';",
        '',
      ].join('\n'),
    );
    expect(found()).toEqual(['src/comments.ts:7 the channel app-chat']);
  });

  it('reads a file that is not TypeScript: a script, a manifest and a template, a # line of a script being a comment', () => {
    putChat();
    put('tools/run.sh', '# slug: chat, app-chat\nopen /apps/chat\n');
    put('tools/manifest.json', '{ "slug": "chat", "id": "app_chat" }\n');
    put('tools/readme.md', 'slug: "chat" is prose, and prose is not read\n');
    expect(found()).toEqual([
      'tools/manifest.json:1 the module id app_chat',
      'tools/manifest.json:1 the slug chat beside slug or app',
      'tools/run.sh:2 the route /apps/chat',
    ]);
  });

  it('reads the slug in each of its three spellings: lower case, a hump of camel case and capitals', () => {
    putChat();
    put(
      'src/spellings.ts',
      [
        "export const a = { slug: 'chat' };",
        "export const mySlug = 'chat';",
        "export const myApp = 'chat';",
        "export const APP_SLUG = 'chat';",
        "export const SLUG = 'chat';",
        "export const slugged = 'chat';",
        "export const MyApplication = 'chat';",
        "export const SLUGS = 'chat';",
        '',
      ].join('\n'),
    );
    expect(found()).toEqual(
      [1, 2, 3, 4, 5].map((line) => `src/spellings.ts:${String(line)} the slug chat beside slug or app`),
    );
  });

  it('reads each kind of file it is said to read, and no other: a script of any extension, a manifest, a page, a sheet', () => {
    putChat();
    const cases: [string, string, boolean][] = [
      ['a.ts', "const x = { slug: 'chat' };", true],
      ['a.mts', "const x = { slug: 'chat' };", true],
      ['a.cts', "const x = { slug: 'chat' };", true],
      ['a.tsx', "const x = <b slug={'chat'} />; const y = { slug: 'chat' };", true],
      ['a.js', "const x = { slug: 'chat' };", true],
      ['a.mjs', "const x = { slug: 'chat' };", true],
      ['a.cjs', "const x = { slug: 'chat' };", true],
      ['a.json', '{ "slug": "chat" }', true],
      ['a.html', '<a href="/v1/apps/chat/api">chat</a>', true],
      ['a.css', "a::before { content: 'app-chat'; }", true],
      ['a.sh', 'open /apps/chat', true],
      ['a.py', 'open("/apps/chat")', true],
      ['a.in', 'include app-chat', true],
      ['a.rb', 'open "/apps/chat"', true],
      ['a.yml', 'url: /apps/chat', true],
      ['a.yaml', 'url: /apps/chat', true],
      ['a.md', 'slug: "chat" /apps/chat app-chat', false],
      ['a.txt', 'slug: "chat" /apps/chat app-chat', false],
      ['a.svg', '<text>app-chat /apps/chat</text>', false],
      ['a', 'slug: "chat" /apps/chat app-chat', false],
    ];
    for (const [name, text] of cases) put(`src/kinds/${name}`, `${text}\n`);
    const read = new Set(found().map((finding) => finding.slice(0, finding.indexOf(':'))));
    expect([...read].toSorted(byCodeUnit)).toEqual(
      cases
        .filter(([, , readable]) => readable)
        .map(([name]) => `src/kinds/${name}`)
        .toSorted(byCodeUnit),
    );
  });

  it('does not read a folder of dependencies, however deep it is', () => {
    putChat();
    put('src/node_modules/dep/index.js', "export const x = { slug: 'chat' };\n");
    put('tools/a/b/node_modules/dep.js', "export const x = { slug: 'chat' };\n");
    put('src/near_node_modules/a.js', "export const x = { slug: 'chat' };\n");
    expect(found()).toEqual(['src/near_node_modules/a.js:1 the slug chat beside slug or app']);
  });

  it('does not read a comment of a page or a sheet, nor a whole line of # of a script; a # after code is code', () => {
    putChat();
    put('src/page.html', '<!-- app-chat -->\n<p>x</p><!-- a\n/apps/chat\n-->\n<b>/apps/chat</b>\n');
    put(
      'src/sheet.css',
      '/* app-chat */\na { color: red; } /* /apps/chat */\n/* a\napp-chat */\nb::after { content: "app-chat"; }\n',
    );
    put('tools/run.sh', '  # app-chat\necho ok # app-chat\n');
    expect(found()).toEqual([
      'src/page.html:5 the route /apps/chat',
      'src/sheet.css:5 the channel app-chat',
      'tools/run.sh:2 the channel app-chat',
    ]);
  });

  it('takes a page for HTML alone: a `/*` in its text opens no comment, and the names after it are read', () => {
    putChat();
    put('src/stray.html', '<p>a/*b</p>\n<a href="/apps/chat">x</a>\n<p>c*/d</p>\n<b>app-chat</b>\n');
    expect(found()).toEqual(['src/stray.html:2 the route /apps/chat', 'src/stray.html:4 the channel app-chat']);
  });

  it('reads only src/ and tools/: the same words in tests/, images/ or modules/ are not findings', () => {
    putChat();
    put('tests/unit/a.test.ts', "export const x = { slug: 'chat' };\n");
    put('images/chat/src/main.ts', "export const x = { slug: 'chat' };\n");
    put('modules/app_chat/src/app.ts', "export const x = { slug: 'chat' };\n");
    expect(found()).toEqual([]);
  });

  it('finds a name planted beside a real file of src/, which on its own it finds nothing in', () => {
    putChat();
    cpSync(join(ROOT, 'src', 'shared', 'protocol.ts'), join(tree, 'src', 'shared', 'protocol.ts'));
    expect(found()).toEqual([]);
    put('src/shared/planted.ts', "export const planted = { slug: 'chat' };\n");
    expect(found()).toEqual(['src/shared/planted.ts:1 the slug chat beside slug or app']);
  });
});

/** An application with an API on a tree of its own: its manifest, its team, its recipe and its image's document. */
function putChatApi(document: Record<string, unknown>, member = 'chat'): void {
  put(
    'modules/app_chat/module.json',
    JSON.stringify({
      id: 'app_chat',
      kind: 'Application',
      application: { slug: 'chat', title: 'Chat Fixture', teams: ['chat_team'], api: { member, major: 1 } },
    }),
  );
  put(
    'teams/chat_team/team.json',
    JSON.stringify({ id: 'chat_team', members: [{ name: 'chat', recipe: 'chat.json' }] }),
  );
  put('teams/chat_team/chat.json', JSON.stringify({ id: 'chat', image: 'chat-image' }));
  put('images/chat-image/openapi.json', JSON.stringify(document));
}

const CHAT_DOCUMENT = {
  openapi: '3.1.0',
  paths: {
    '/rooms/{room}/posts/{post}': { get: { operationId: 'readPost' }, delete: { operationId: 'dropPost' } },
    '/lobby': { get: { operationId: 'openLobby' } },
  },
};

describe("the names guard, on an application's own API (R111)", () => {
  it("finds each path and each operation id of the image's committed document as a whole string, and no other", () => {
    putChatApi(CHAT_DOCUMENT);
    put(
      'src/api.ts',
      [
        "export const a = '/rooms/{room}/posts/{post}';",
        "export const b = 'readPost';",
        'export const c = "dropPost";',
        'export const d = `openLobby`;',
        "export const e = '/lobby';",
        "export const longer = ['/lobby/other', 'readPosts', '/v1/lobby', 'a readPost b', '/rooms'];",
        "export const word = { lobby: 'lobby' };",
        "// '/lobby' and 'readPost' in a comment are not found",
        '',
      ].join('\n'),
    );
    expect(found()).toEqual([
      'src/api.ts:1 the API path /rooms/{room}/posts/{post}',
      'src/api.ts:2 the operation id readPost',
      'src/api.ts:3 the operation id dropPost',
      'src/api.ts:4 the operation id openLobby',
      'src/api.ts:5 the API path /lobby',
    ]);
  });

  it("finds the API member's image in a team pack at modules/<team>/ beside the page module at modules/app_<team>/: the layout of Chat's own application (design 6.1)", () => {
    put(
      'modules/app_chat/module.json',
      JSON.stringify({
        id: 'app_chat',
        kind: 'Application',
        application: { slug: 'chat', title: 'Chat Fixture', teams: ['chat'], api: { member: 'chat', major: 1 } },
      }),
    );
    put('modules/chat/module.json', JSON.stringify({ id: 'chat', kind: 'Team' }));
    put('modules/chat/team.json', JSON.stringify({ id: 'chat', members: [{ name: 'chat', recipe: 'chat.json' }] }));
    put('modules/chat/chat.json', JSON.stringify({ id: 'chat', image: 'chat-image' }));
    put('images/chat-image/openapi.json', JSON.stringify(CHAT_DOCUMENT));
    expect(found()).toEqual([]);
    put('src/api.ts', "export const a = '/lobby';\nexport const b = 'readPost';\n");
    expect(found()).toEqual(['src/api.ts:1 the API path /lobby', 'src/api.ts:2 the operation id readPost']);
  });

  it("refuses Counter's '/changes' and 'listCounters', read from its committed document, planted in src/ and tools/", () => {
    // Counter's own manifest, team, recipe and document, as they are committed, copied into the temporary tree.
    cpSync(join(ROOT, 'tests', 'fixtures', 'apps', 'counter'), join(tree, 'tests', 'fixtures', 'apps', 'counter'), {
      recursive: true,
    });
    cpSync(
      join(ROOT, 'images', 'suite-app-counter', 'openapi.json'),
      join(tree, 'images', 'suite-app-counter', 'openapi.json'),
    );
    put(
      'teams/suite_counter/team.json',
      readFileSync(join(ROOT, 'tests', 'fixtures', 'apps', 'counter', 'team', 'team.json'), 'utf8'),
    );
    expect(found()).toEqual([]);
    put('src/planted.ts', "export const feed = '/changes';\nexport const op = 'listCounters';\n");
    put('tools/planted.mts', "export const route = '/counters/{id}';\n");
    expect(found()).toEqual([
      'src/planted.ts:1 the API path /changes',
      'src/planted.ts:2 the operation id listCounters',
      'tools/planted.mts:1 the API path /counters/{id}',
    ]);
  });

  it("finds nothing of the API of an application whose manifest names none, and an API that is not one's is refused loudly", () => {
    putChat();
    put('images/chat-image/openapi.json', JSON.stringify(CHAT_DOCUMENT));
    put('src/api.ts', "export const a = '/lobby';\n");
    expect(found()).toEqual([]);
    putChatApi(CHAT_DOCUMENT, 'nobody');
    expect(() => found()).toThrow(/modules\/app_chat\/module\.json.*member nobody/u);
  });

  it('names the manifest that is not JSON, and the document of an image that is not', () => {
    put('modules/app_bad/module.json', '{ "id": ');
    expect(() => applicationsAt(tree, MANIFESTS)).toThrow(/modules\/app_bad\/module\.json/u);
    rmSync(join(tree, 'modules'), { recursive: true });
    putChatApi(CHAT_DOCUMENT);
    put('images/chat-image/openapi.json', '{ "paths": ');
    expect(() => applicationsAt(tree, MANIFESTS)).toThrow(/images\/chat-image\/openapi\.json/u);
  });
});

describe("the names guard, on this repository's own applications", () => {
  it('reads the API of Counter and of Notes from their images, and none of the Image Generation app', () => {
    const real = new Map(applicationsAt(ROOT, MANIFESTS).map((each) => [each.slug, each]));
    // By hand, because the names are what the guard reads from the committed documents: they are compared with the documents'
    // own words, which a list built from the same documents could not catch a reader that missed.
    expect(real.get('image-generation')).toMatchObject({ paths: [], operations: [] });
    expect(real.get('suite-counter')).toMatchObject({
      paths: expect.arrayContaining(['/counters', '/counters/{id}', '/threads/{thread}', '/changes']) as string[],
      operations: expect.arrayContaining(['listCounters', 'watchChanges']) as string[],
    });
    expect(real.get('suite-notes')?.paths).toEqual(expect.arrayContaining(['/notes', '/notes-feed']));
  });

  it('reads every file of src/ and tools/ of a kind it reads, and finds in none a name outside a comment (R7, R111)', () => {
    const applications = applicationsAt(ROOT, MANIFESTS);
    expect(applications.length).toBeGreaterThanOrEqual(3);
    // The files read are counted a second way, so that a walk that read nothing is not a tree with no findings.
    const readable = new Set([
      '.ts',
      '.mts',
      '.cts',
      '.tsx',
      '.js',
      '.mjs',
      '.cjs',
      '.sh',
      '.py',
      '.in',
      '.rb',
      '.yml',
      '.yaml',
      '.json',
      '.html',
      '.css',
    ]);
    const counted = FRAMEWORK.flatMap((folder) =>
      readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && readable.has(extname(entry.name)))
        .filter((entry) => !join(entry.parentPath, entry.name).includes(`${sep}node_modules${sep}`)),
    );
    const read = framework(ROOT, FRAMEWORK);
    expect(read).toHaveLength(counted.length);
    expect(read.length).toBeGreaterThan(300);
    expect(read).toEqual(expect.arrayContaining(['src/daemon/compose.ts', 'tools/apps/manifest-files.mts']));
    expect(exceptTheList(applicationNameFindings(ROOT, applications, FRAMEWORK))).toEqual([]);
  });
});
