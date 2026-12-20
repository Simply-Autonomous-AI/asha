// No shipped file names a machine (docs/plans/archive/oss-release.md R11, A9): every file the export ships is read, and a real
// home folder, a path into a `.claude/` folder, a real macOS temporary folder, a path into a person's own files, a
// private IPv4 address, an AWS account id, or the owner's first name or the studio's hostname fails unless allowed
// below, named by file and line.

// The header above is the Testing page's row (tools/docs/unit-table.mts), so it names no forbidden example; the detail:
//
// No shipped file names a machine (docs/plans/archive/oss-release.md R11, A9): every file the export ships (tools/oss/
// manifest.json; in a published clone, every tracked file) is read, its bytes as Latin-1 so a binary file is read too,
// and fails on a home folder's path (`/Users/<name>/`, `/home/<name>/`) whose name is not a placeholder below, a path
// into a `.claude/` folder (where Claude Code keeps sessions, under a home folder) that is not a fabricated test value
// below, a macOS temporary folder of a real machine (`/var/folders/<2>/<20 or more>/`, the shape of `$TMPDIR`), a path
// into a home folder's Documents, Desktop or Downloads (`~/Documents/<…>`: a person's files; added 2026-10-16, after a
// probe copy held another project's model path there, PRINCIPLES §21), or a
// private IPv4 address (10/8, 172.16/12, 192.168/16) that is not allowed below in that file; and on the owner's first
// name or the studio's hostname (BUILT_IN_MARKERS in tools/oss/markers.mts, the marker scan's two values that need no
// markers file; the owner, 2026-11-29, after both had been written into tests, probe records and plans); and on an AWS
// account id where its context shows one — in an ARN, an ECR registry's host, or after the word "account" — that is
// not a documentation placeholder allowed below (2026-12-06, PRINCIPLES §21: the marker scan finds the company's
// account only with the private markers file, at `oss:check`; this needs none, and runs in `npm test`). Each
// allow-list entry carries its reason; this file may name every listed address, and builds its planted values from
// parts at run time, so it holds no offence itself. Each offence is named by file and line.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { readManifest, shipped } from '../../tools/oss/manifest.mjs';
import { BUILT_IN_MARKERS, matchLine, scanFile } from '../../tools/oss/markers.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const SELF = 'tests/unit/shipped-files.test.ts';

/** Home-folder names that are placeholders in docs and tests, never a person's login. */
const PLACEHOLDER_NAMES: Readonly<Record<string, string>> = {
  me: "the CLI page's and its tests' example user (`/Users/me/report.pdf`)",
  you: "the CLI page's example of a path in the reader's own home folder",
  someone: 'a fabricated home in the transcript and demo-selector tests',
  u: 'a fabricated home in the container, module, plugin and CLI tests',
  x: 'a fabricated home in the server-files tests',
  zora: 'a fabricated home in the demo-recorder and user-id tests',
  opencode:
    "the coding images' home for opencode inside the container, `/home/opencode` (docs/plans/archive/coding-agent.md R8)",
};

/** Paths into a `.claude/` folder that are fabricated test values. */
const FABRICATED_CLAUDE_PATHS: Readonly<Record<string, string>> = {
  '.claude/worktrees/agent-x/src/x.ts': "the lint test's file in a repository-local agent worktree, which ESLint skips",
};

/** Each private address allowed, the files it is allowed in (a trailing / names a folder), and why. */
const ALLOWED_ADDRESSES: Readonly<Record<string, { readonly in: readonly string[]; readonly why: string }>> = {
  '192.168.5.0': {
    in: ['src/daemon/container-runtime/', 'src/egress-proxy/', 'docs/architecture/'],
    why: "colima's VM network, 192.168.5.0/24, the same on every Mac",
  },
  '192.168.5.1': { in: ['docs/', 'tests/', 'src/'], why: "colima's VM on its host network (lima's user-mode network)" },
  '192.168.5.2': {
    in: ['docs/', 'tests/', 'src/', 'images/', 'harness-images/', 'modules/'],
    why: "the host as colima's VM routes to it (HOST_GATEWAY)",
  },
  '192.168.5.9': {
    in: ['tests/unit/container-runtime.test.ts'],
    why: 'an address on the colima network, a test value',
  },
  '172.17.0.1': { in: ['docs/testing/', 'tests/', 'src/'], why: "Docker's default bridge gateway in the VM" },
  '10.0.0.1': {
    in: ['docs/testing/', 'tests/'],
    why: "the module sandbox's unroutable target (modules-sandbox.test.ts)",
  },
  '172.16.0.1': {
    in: ['docs/testing/', 'tests/'],
    why: "the module sandbox's unroutable target (modules-sandbox.test.ts)",
  },
  '10.0.0.0': {
    in: ['src/daemon/container-runtime/index.ts', 'src/egress-proxy/proxy.ts'],
    why: 'the base of RFC 1918 range 10.0.0.0/8, which the egress rules refuse',
  },
  '172.16.0.0': {
    in: ['src/daemon/container-runtime/index.ts', 'src/egress-proxy/proxy.ts'],
    why: 'the base of RFC 1918 range 172.16.0.0/12',
  },
  '192.168.0.0': {
    in: ['src/daemon/container-runtime/index.ts', 'src/egress-proxy/proxy.ts'],
    why: 'the base of RFC 1918 range 192.168.0.0/16',
  },
  '172.18.0.0': { in: ['tests/unit/container-runtime.test.ts'], why: "a Docker network's subnet, a test value" },
  '172.18.0.1': { in: ['tests/unit/container-runtime.test.ts'], why: "a Docker network's gateway, a test value" },
  '10.9.0.0': { in: ['tests/unit/container-runtime.test.ts'], why: "a Docker network's subnet, a test value" },
  '172.20.0.0': {
    in: ['tests/agents/p20-a/run-1.json'],
    why: "the recorded run's Docker network, created in colima's VM",
  },
  '172.30.0.3': { in: ['tests/unit/module-runtime.test.ts'], why: "a module container's address, a test value" },
  '172.31.0.2': { in: ['tests/unit/module-runtime.test.ts'], why: "a module container's address, a test value" },
  '10.99.0.2': { in: ['tests/unit/modules-host.test.ts'], why: "a module container's address, a test value" },
  '10.99.1.2': { in: ['tests/unit/modules-host.test.ts'], why: "a module container's address, a test value" },
  '10.99.2.2': { in: ['tests/unit/modules-host.test.ts'], why: "a module container's address, a test value" },
  '10.1.2.3': { in: ['docs/quality/'], why: "the quality page's account of the agent-address guard's planted address" },
  '192.168.1.10': {
    in: ['docs/quality/'],
    why: "the quality page's account of the agent-address guard's planted LAN address",
  },
};

/** Each AWS account id allowed, the files it is allowed in (a trailing / names a folder), and why. */
const ALLOWED_ACCOUNTS: Readonly<Record<string, { readonly in: readonly string[]; readonly why: string }>> = {
  '123456789012': {
    in: ['tests/', 'docs/', 'src/daemon/cloud/relay-api.ts'],
    why: "AWS's own documentation's example account id, a test value, and the bucket host's example in relay-api.ts's doc comment",
  },
  '999999999999': {
    in: ['tests/unit/cloud-artifacts.test.ts'],
    why: 'a bucket host in another account, all nines: the pin refuses it (OTHER_ACCOUNT_BUCKET)',
  },
  '111122223333': {
    in: ['tests/unit/shipped-files.test.ts'],
    why: "AWS's documentation's other example account id, this file's planted value and its pattern's examples",
  },
  '000011112222': {
    in: ['tests/unit/marker-scan.test.ts'],
    why: "the marker scan's fabricated aws-account marker, planted to be found",
  },
};

/**
 * Each passwd entry allowed, exactly as its line reads, the files it is allowed in (a trailing / names a folder) and why.
 * An entry's home field ends at the colon after it, so HOME reads the home and that colon as one folder's name,
 * `opencode:`, which no placeholder names; the entry is an image's own account, whose home is the container's, not a
 * person's. Only the entry's exact text is taken out of a line, only in its files: a changed field, the same entry
 * elsewhere, or a real user's entry beside it is still read.
 */
const ALLOWED_PASSWD_ENTRIES: Readonly<Record<string, { readonly in: readonly string[]; readonly why: string }>> = {
  'opencode:x:1001:1001:opencode:/home/opencode:/bin/bash': {
    in: ['images/coding-team-member/Dockerfile', 'tests/unit/image-workspace.test.ts'],
    why: "the member image's account for uid 1001, which the SDK runs opencode and every command as, named for the HOME and SHELL coding-agent R8 gives its environment (debt D277), and the test that pins the image's text",
  },
};

const HOME = /\/(?:Users|home)\/([^/\s'"`<>)\]]+)\//g;
const CLAUDE = /\.claude\/[\w.-][^\s'"`<>)\]]*/g;
const TEMP = /\/var\/folders\/[^/\s]{2}\/[^/\s]{20,}\//g;
/** A path into a home folder's own documents, as `~/`: a person's files, never the product's (`~/.colima/` is). */
const PERSONAL = /~\/(?:Documents|Desktop|Downloads)\/[^\s'"`<>)\]]+/g;
/**
 * An AWS account id where its context shows one, each form its own pattern. In an ARN: it matches
 * "arn:aws:iam::111122223333:role/x" and rejects thirteen digits there.
 * https://regex101.com/?flags=g&regex=arn%3Aaws%5Ba-z-%5D*%3A%5Ba-z0-9-%5D*%3A%5Ba-z0-9-%5D*%3A(%5Cd%7B12%7D)(%3F!%5Cd)&testString=arn%3Aaws%3Aiam%3A%3A111122223333%3Arole%2Fx%0Aarn%3Aaws%3Aiam%3A%3A1111222233334%3Arole%2Fx
 */
const AWS_ARN = /arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12})(?!\d)/g;
/**
 * Before an ECR registry's host: it matches "111122223333.dkr.ecr.us-west-2.amazonaws.com" and rejects thirteen digits.
 * https://regex101.com/?flags=g&regex=(%3F%3C!%5Cd)(%5Cd%7B12%7D)%5C.dkr%5C.ecr%5C.&testString=111122223333.dkr.ecr.us-west-2.amazonaws.com%0A9111122223333.dkr.ecr.x
 */
const AWS_ECR = /(?<!\d)(\d{12})\.dkr\.ecr\./g;
/**
 * Before an S3 bucket's host (`sa-beta-data-<account>.s3.us-west-2.amazonaws.com`, as the cloud relay names a stage's
 * bucket), or its website host: it matches "sa-beta-data-111122223333.s3.us-west-2.amazonaws.com" and
 * "111122223333.s3-website-us-west-2", and rejects thirteen digits and "111122223333.s3x".
 * https://regex101.com/?flags=g&regex=(%3F%3C!%5Cd)(%5Cd%7B12%7D)%5C.s3%5B.-%5D&testString=sa-beta-data-111122223333.s3.us-west-2.amazonaws.com%0A111122223333.s3-website-us-west-2%0A9111122223333.s3.x%0A111122223333.s3x
 */
const AWS_S3 = /(?<!\d)(\d{12})\.s3[.-]/g;
/**
 * After the word "account": it matches "account 111122223333", "AWS_ACCOUNT_ID=111122223333" and
 * "'aws-account': '111122223333'", and rejects "bigaccount 111122223333" and a bare number ("time 202612061200").
 * https://regex101.com/?flags=gi&regex=(%3F%3C!%5Ba-z%5D)account(%3F%3A%5B%20_-%5D%3Fid)%3F%5B%5Cx27%22%5D%3F%5B%20%5Ct%5D%3F%5B%3A%3D%5D%3F%5B%20%5Ct%5D%3F%5B%5Cx27%22%5D%3F(%5Cd%7B12%7D)(%3F!%5Cd)&testString=account%20111122223333%0AAWS_ACCOUNT_ID%3D111122223333%0Abigaccount%20111122223333
 */
const AWS_NAMED = /(?<![a-z])account(?:[ _-]?id)?['"]?[ \t]?[:=]?[ \t]?['"]?(\d{12})(?!\d)/gi;

/** `file:line: an AWS account id: <id>` for each account id in `line` not allowed in `file`. */
function awsAccounts(file: string, at: string, line: string): string[] {
  return [AWS_ARN, AWS_ECR, AWS_S3, AWS_NAMED]
    .flatMap((pattern) => [...line.matchAll(pattern)].map((m) => present(m[1], 'an AWS account capture group 1')))
    .filter((account) => {
      const allowed = Object.hasOwn(ALLOWED_ACCOUNTS, account) ? ALLOWED_ACCOUNTS[account] : undefined;
      return allowed === undefined || !allowedIn(file, [...allowed.in, SELF]);
    })
    .map((account) => `${at}: an AWS account id: ${account}`);
}

const PRIVATE = /(?<![\d.])((?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3})(?![\d.]*\d)/g;

const allowedIn = (file: string, places: readonly string[]): boolean =>
  places.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));

/** `line` without the passwd entries allowed in `file`, each taken out as its exact text. */
const withoutAllowedEntries = (file: string, line: string): string =>
  Object.entries(ALLOWED_PASSWD_ENTRIES).reduce(
    (rest, [entry, { in: places }]) => (allowedIn(file, [...places, SELF]) ? rest.replaceAll(entry, ' ') : rest),
    line,
  );

/** `file:line: what: match` for each offence in `text`, the content of the shipped file `file`. */
function machineData(file: string, text: string): string[] {
  const found: string[] = [];
  text.split('\n').forEach((line, i) => {
    const at = `${file}:${String(i + 1)}`;
    for (const m of withoutAllowedEntries(file, line).matchAll(HOME))
      if (!Object.hasOwn(PLACEHOLDER_NAMES, present(m[1], 'HOME capture group 1')))
        found.push(`${at}: a home folder: ${m[0]}`);
    for (const m of line.matchAll(CLAUDE))
      if (!Object.hasOwn(FABRICATED_CLAUDE_PATHS, m[0])) found.push(`${at}: a .claude/ path: ${m[0]}`);
    for (const m of line.matchAll(TEMP)) found.push(`${at}: a machine's temporary folder: ${m[0]}`);
    for (const m of line.matchAll(PERSONAL)) found.push(`${at}: a path in a home folder's documents: ${m[0]}`);
    for (const m of line.matchAll(PRIVATE)) {
      const address = present(m[1], 'PRIVATE capture group 1');
      const allowed = Object.hasOwn(ALLOWED_ADDRESSES, address) ? ALLOWED_ADDRESSES[address] : undefined;
      if (allowed === undefined || !allowedIn(file, [...allowed.in, SELF]))
        found.push(`${at}: a private address: ${address}`);
    }
    found.push(...awsAccounts(file, at, line));
  });
  return found;
}

describe('no shipped file names a machine (oss-release R11, A9)', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f !== '');
  const files = shipped(readManifest(ROOT), tracked);
  // The two accounts the coding team's images add to /etc/passwd, as their Dockerfiles write them.
  const MEMBER_ENTRY = 'opencode:x:1001:1001:opencode:/home/opencode:/bin/bash';
  const DIRECTOR_ENTRY = 'runner:x:1001:1001:runner:/tmp:/bin/sh';
  // The member's home as an offence is named, built from parts so this file holds no offence of its own.
  const MEMBER_HOME = `${['', 'home', 'opencode'].join('/')}:/`;

  it('reads every shipped file, binaries included, and none of the excluded ones', () => {
    expect(files).toEqual(expect.arrayContaining(['docs/testing/agent-tests.html', 'assets/portal-watch.png', 'asha']));
    expect(files.filter((f) => f.startsWith('docs/plans/') || f.startsWith('evals/probes/'))).toEqual([]);
  });

  it('finds no home folder, .claude/ path, temporary folder, private address or AWS account id but the allowed ones', () => {
    expect(files.flatMap((f) => machineData(f, readFileSync(join(ROOT, f), 'latin1')))).toEqual([]);
  });

  it("finds neither the owner's first name nor the studio's hostname in any shipped file or path", () => {
    expect(files.flatMap((f) => scanFile(BUILT_IN_MARKERS, f, readFileSync(join(ROOT, f))).map(matchLine))).toEqual([]);
  });

  it('names a planted home path, .claude/ path, temporary folder, private address and AWS account id by file and line', () => {
    // Each planted value is built here from parts, so this file holds none of them.
    const users = ['', 'Users', 'pat', ''].join('/');
    const home = ['', 'home', 'kim', ''].join('/');
    const session = ['.claude', 'projects', '-Users-pat-repo', 'abc.jsonl'].join('/');
    const temp = ['', 'var', 'folders', '0q', `${'q'.repeat(28)}gn`, ''].join('/');
    const documents = ['~', 'Documents', 'Other', 'models', 'x.gguf'].join('/');
    const planted = [
      'ok: /Users/me/report.pdf and ~/.colima/ and /home/u/x',
      `log: ${users}Library/x and ${home}.ssh/`,
      `session: ~/${session}`,
      `tmp: ${temp}T/asha-x/ but not /var/folders/xy/abc/T/`,
      'lan: 192.168.1.10 and 10.0.0.1 and 192.0.2.1 and 1.10.0.0.1',
      `model: ${documents} but not macOS's protection of ~/Documents, ~/Desktop and ~/Downloads`,
    ].join('\n');
    expect(machineData('src/x.ts', planted)).toEqual([
      `src/x.ts:2: a home folder: ${users}`,
      `src/x.ts:2: a home folder: ${home}`,
      `src/x.ts:3: a .claude/ path: ${session}`,
      `src/x.ts:4: a machine's temporary folder: ${temp}`,
      'src/x.ts:5: a private address: 192.168.1.10',
      'src/x.ts:5: a private address: 10.0.0.1',
      `src/x.ts:6: a path in a home folder's documents: ${documents}`,
    ]);
    // An address allowed in one file is named in another.
    expect(machineData('tests/agents/egress.test.ts', "lan: '192.168.1.10'")).toEqual([
      'tests/agents/egress.test.ts:1: a private address: 192.168.1.10',
    ]);
    expect(machineData('docs/quality/index.md', "lan: '192.168.1.10'")).toEqual([]);
    // An AWS account id where its context shows one, built from parts; a bare twelve-digit number is none, and a
    // placeholder is allowed only where it is listed.
    const account = ['1111', '2222', '3333'].join('');
    expect(
      machineData(
        'src/x.ts',
        [
          `role: arn:aws:iam::${account}:role/deploy`,
          `image: ${account}.dkr.ecr.us-west-2.amazonaws.com/x`,
          `AWS_ACCOUNT_ID=${account} and the account ${account}`,
          `at ${account}0 or bigaccount ${account}, and the account ${['1234', '5678', '9012'].join('')}`,
          `bucket: sa-beta-data-${account}.s3.us-west-2.amazonaws.com, not 9${account}.s3.x or ${account}.s3x`,
          `site: ${account}.s3-website-us-west-2.amazonaws.com`,
        ].join('\n'),
      ),
    ).toEqual([
      `src/x.ts:1: an AWS account id: ${account}`,
      `src/x.ts:2: an AWS account id: ${account}`,
      `src/x.ts:3: an AWS account id: ${account}`,
      `src/x.ts:3: an AWS account id: ${account}`,
      `src/x.ts:4: an AWS account id: ${['1234', '5678', '9012'].join('')}`,
      `src/x.ts:5: an AWS account id: ${account}`,
      `src/x.ts:6: an AWS account id: ${account}`,
    ]);
    expect(machineData('tests/unit/x.test.ts', `account ${['1234', '5678', '9012'].join('')}`)).toEqual([]);
    // A name an object inherits is no placeholder.
    expect(machineData('src/x.ts', ['', 'Users', 'constructor', ''].join('/'))).toEqual([
      `src/x.ts:1: a home folder: ${['', 'Users', 'constructor', ''].join('/')}`,
    ]);
  });

  // A passwd entry's home field ends at the colon that follows it (`…:/home/<name>:/bin/sh`), so a real user's account
  // is a home folder in that form as much as in a path. Each planted entry is built from parts.
  it("names a real user's home in a passwd entry, as in a path, even in the file of an allowed entry", () => {
    const entry = (name: string, home: string): string => `${name}:x:1000:1000:${name}:${home}:/bin/bash`;
    const kim = ['', 'home', 'kim'].join('/');
    const pat = ['', 'Users', 'pat'].join('/');
    expect(machineData('src/x.ts', entry('kim', kim))).toEqual([`src/x.ts:1: a home folder: ${kim}:/`]);
    expect(machineData('images/coding-team-member/Dockerfile', entry('pat', pat))).toEqual([
      `images/coding-team-member/Dockerfile:1: a home folder: ${pat}:/`,
    ]);
    // Beside the image's own entry, on one line, a real one is still named.
    expect(machineData('images/coding-team-member/Dockerfile', `${MEMBER_ENTRY} && ${entry('kim', kim)}`)).toEqual([
      `images/coding-team-member/Dockerfile:1: a home folder: ${kim}:/`,
    ]);
  });

  it("accepts the images' own accounts' passwd entries, exactly and in their own files only", () => {
    const printf = (entry: string): string => `RUN printf '${entry}\\n' >> /etc/passwd`;
    // The member's account, uid 1001, with coding-agent R8's HOME and SHELL: in its Dockerfile and the test that pins it.
    expect(
      ['images/coding-team-member/Dockerfile', 'tests/unit/image-workspace.test.ts'].flatMap((file) =>
        machineData(file, printf(MEMBER_ENTRY)),
      ),
    ).toEqual([]);
    // The director's account, uid 1001, with /tmp for a home: no home folder at all.
    expect(machineData('images/coding-team-director/Dockerfile', printf(DIRECTOR_ENTRY))).toEqual([]);
    // Another file, or an entry that differs in any field, is named.
    expect(machineData('src/x.ts', printf(MEMBER_ENTRY))).toEqual([`src/x.ts:1: a home folder: ${MEMBER_HOME}`]);
    expect(
      machineData('images/coding-team-member/Dockerfile', printf(MEMBER_ENTRY.replace('/bin/bash', '/bin/sh'))),
    ).toEqual([`images/coding-team-member/Dockerfile:1: a home folder: ${MEMBER_HOME}`]);
    expect(machineData('images/coding-team-member/Dockerfile', printf(MEMBER_ENTRY.replace('1001', '1002')))).toEqual([
      `images/coding-team-member/Dockerfile:1: a home folder: ${MEMBER_HOME}`,
    ]);
  });

  it('gives every allow-list entry its reason', () => {
    for (const reasons of [Object.values(PLACEHOLDER_NAMES), Object.values(FABRICATED_CLAUDE_PATHS)])
      for (const why of reasons) expect(why.length).toBeGreaterThan(10);
    for (const [entry, { in: places, why }] of Object.entries(ALLOWED_PASSWD_ENTRIES)) {
      expect(places.length, entry).toBeGreaterThan(0);
      expect(why.length, entry).toBeGreaterThan(10);
    }
    for (const [address, { in: places, why }] of [
      ...Object.entries(ALLOWED_ADDRESSES),
      ...Object.entries(ALLOWED_ACCOUNTS),
    ]) {
      expect(places.length, address).toBeGreaterThan(0);
      expect(why.length, address).toBeGreaterThan(10);
    }
  });
});
