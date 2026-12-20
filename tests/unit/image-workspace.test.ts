// docs/plans/archive/coding-team.md R11 (A11's image.json half): an image may say `"workspace": true` — a coding team's model
// member, which works in the team's workspace volume and never on the user's folder. The key is boolean (absent:
// false; parsed, like `folder`, as present only when true), refused true beside `"folder": true`, and admits a
// `container-command` loop tool as `"folder": true` does (coding-agent R15, widened by coding-team R12).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkMemberTask, DefinitionError } from '../../src/daemon/definitions/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ImageManifestInvalid, parseImageManifest, type ImageManifest } from '../../src/shared/tools.js';
import { thrownBy } from '../helpers/thrown.js';
import { pinnedBase } from '../helpers/base-images.js';

const FILE = 'images/coding-team-member/image.json';

function manifestRefusal(raw: unknown): string {
  const error = thrownBy(() => parseImageManifest(raw, FILE));
  expect((error as Error).constructor).toBe(ImageManifestInvalid);
  return (error as Error).message;
}

describe('workspace in image.json (coding-team R11)', () => {
  it('parses "workspace": true, with a container-command loop tool', () => {
    expect(
      parseImageManifest(
        { tools: [], workspace: true, loopTools: [{ name: 'bash', class: 'container-command' }] },
        FILE,
      ),
    ).toStrictEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
      workspace: true,
      loopTools: [{ name: 'bash', class: 'container-command' }],
    });
  });

  it('reads an image without the key, or with it false, as working in no workspace', () => {
    expect('workspace' in parseImageManifest({ tools: [] }, FILE)).toBe(false);
    expect('workspace' in parseImageManifest({ tools: [], workspace: false }, FILE)).toBe(false);
    expect('workspace' in parseImageManifest({ tools: [], folder: true, workspace: false }, FILE)).toBe(false);
  });

  it.each([
    ['a string', 'true'],
    ['a number', 1],
    ['null', null],
  ])('refuses workspace given as %s', (_, value) => {
    expect(manifestRefusal({ tools: [], workspace: value })).toBe(`${FILE}: workspace must be true or false`);
  });

  it('refuses a container-command loop tool in an image whose workspace is false', () => {
    expect(
      manifestRefusal({ tools: [], workspace: false, loopTools: [{ name: 'bash', class: 'container-command' }] }),
    ).toContain('is admitted only in an image that says "folder": true or "workspace": true');
  });

  it('refuses workspace and folder both true, naming both keys', () => {
    expect(manifestRefusal({ tools: [], folder: true, workspace: true })).toBe(
      `${FILE}: workspace and folder are both true: an image works on the user's folder ("folder") or in a team's workspace ("workspace"), never both (docs/plans/archive/coding-team.md R11)`,
    );
  });

  it('still refuses a container-command loop tool in an image that says neither', () => {
    expect(manifestRefusal({ tools: [], loopTools: [{ name: 'grep', class: 'container-command' }] })).toBe(
      `${FILE}: loopTools[0].class "container-command" is admitted only in an image that says "folder": true or "workspace": true (docs/plans/archive/coding-agent.md R15, docs/plans/archive/coding-team.md R12)`,
    );
  });
});

// R11 (A11's recipe half): a recipe whose image says "workspace": true runs only as a member of a team that declares
// `workspace`: launched alone, by a team with none, or by a member's launch grant, it is refused before any container
// starts, as coding-agent R14's folderTask is (the launch is where a recipe meets its image and its team).
describe('a "workspace": true image\'s recipe and its team (coding-team R11)', () => {
  const RECIPE_FILE = 'modules/coding_team/analyst.json';
  const TASK = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 };
  const member = {
    name: 'coding-team-member',
    manifest: parseImageManifest({ tools: [], workspace: true }, FILE),
  };
  const refusal = (inWorkspaceTeam: boolean, image = member): string | undefined => {
    let error: unknown;
    try {
      checkMemberTask({ recipe: { memberTask: TASK }, recipeFile: RECIPE_FILE, image, inWorkspaceTeam });
    } catch (e) {
      error = e;
    }
    if (error === undefined) return undefined;
    expect((error as Error).constructor).toBe(DefinitionError);
    return (error as Error).message;
  };

  it('refuses it outside a team that declares a workspace, naming the image', () => {
    expect(refusal(false)).toBe(
      `${RECIPE_FILE}: its image "coding-team-member" says "workspace": true, so it runs only as a member of a team that declares workspace, and this launch is not one (docs/plans/archive/coding-team.md R11)`,
    );
  });

  it('takes it as a member of a team that declares one', () => {
    expect(refusal(true)).toBeUndefined();
  });

  it('asks nothing of a team for an image without the key', () => {
    const plain = { name: 'default-image', manifest: parseImageManifest({ tools: [] }, FILE) };
    let error: unknown;
    try {
      checkMemberTask({ recipe: {}, recipeFile: RECIPE_FILE, image: plain, inWorkspaceTeam: false });
    } catch (e) {
      error = e;
    }
    expect(error).toBeUndefined();
  });
});

// R11 (A11's committed half): the coding team's two images as committed — the member's `"workspace": true` and
// coding-agent's seven loop tools, the director's `"folder": true` and none; each vendoring the build notes' 33 Alpine
// files (coding-agent's 17 and the team's 16) by their pinned sha256 and licence, the member also opencode and, for the
// harness's unit suite that its members run (debt D277), 45 more Alpine files and the gitleaks 8.30.1 release; the 16
// in THIRD_PARTY_LICENSES.md; none of them in the repository; and each Dockerfile's pinned base, offline install,
// folders and owners (the build notes' "The images' folders"). The built images' commands and stat lines are the agent
// suite's.
const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');
const committed = (name: string): ImageManifest =>
  parseImageManifest(JSON.parse(read(`images/${name}/image.json`)), `images/${name}/image.json`);
// The coding team's base, read from the member's Dockerfile; the director's must be the same (node:24-alpine since
// 2026-11-30, node-24-upgrade).
const BASE = `FROM ${pinnedBase('coding-team-member')}`;
/** The Alpine packages of the community repository the images vendor: ripgrep, and numpy's and Pillow's own files. */
const COMMUNITY = new Set([
  'libimagequant',
  'openblas',
  'py3-numpy',
  'py3-numpy-pyc',
  'py3-pillow',
  'py3-pillow-pyc',
  'ripgrep',
]);
/** The programs the harness's unit suite needs in the member image (debt D277), each by the Alpine package that has it. */
const UNIT_SUITE_PACKAGES = [
  'coreutils',
  'curl',
  'dash',
  'jq',
  'lsof',
  'openssl',
  'perl',
  'procps-ng',
  'py3-numpy',
  'py3-pillow',
  'python3',
  'tar',
  'zip',
  'zsh',
];
/** The gitleaks release the unit suite's secret scan runs: 8.30.1, linux arm64, Alpine having no package of it. */
const GITLEAKS = {
  name: 'gitleaks',
  version: '8.30.1',
  url: 'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_arm64.tar.gz',
  // The line of the release's own gitleaks_8.30.1_checksums.txt for this file, read 2026-11-29.
  sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
  file: 'gitleaks_8.30.1_linux_arm64.tar.gz',
  licence: { id: 'MIT', source: 'https://github.com/gitleaks/gitleaks/blob/v8.30.1/LICENSE' },
};

describe("the coding team's images as committed (coding-team R11, A11)", () => {
  // That both vendor the build notes' 33 Alpine files, and that THIRD_PARTY_LICENSES.md names the team's 16, read the
  // plans' pins: the internal tests/unit/image-workspace-plan.test.ts (the published tree holds no plan, R12).
  it("downloads each from Alpine v3.24's aarch64 repository, ripgrep and the unit suite's numpy and Pillow files from community and the rest from main", () => {
    for (const name of ['coding-team-member', 'coding-team-director'])
      for (const v of committed(name).vendor ?? []) {
        if (!v.file.endsWith('.apk')) continue;
        const repo = COMMUNITY.has(v.name) ? 'community' : 'main';
        expect(v.url, v.file).toBe(`https://dl-cdn.alpinelinux.org/alpine/v3.24/${repo}/aarch64/${v.file}`);
        expect(`${v.name}-${v.version}.apk`, v.file).toBe(v.file);
        expect(v.licence.source, v.file).toBe(
          `https://dl-cdn.alpinelinux.org/alpine/v3.24/${repo}/aarch64/APKINDEX.tar.gz`,
        );
      }
  });

  it("the member says workspace with coding-agent's seven loop tools and opencode 1.19.4 first; the director says folder and has none", () => {
    const member = committed('coding-team-member');
    const coding = committed('coding');
    expect([member.workspace, member.folder, member.tools, member.loopTools]).toEqual([
      true,
      undefined,
      [],
      coding.loopTools,
    ]);
    expect(member.vendor?.[0]).toEqual(coding.vendor?.[0]);
    expect(member.vendor?.[0]?.file).toBe('opencode-linux-arm64-musl-1.19.4.tgz');
    // opencode, the 33 files both images vendor, the 45 of the unit suite and gitleaks (debt D277).
    expect(member.vendor).toHaveLength(80);
    const director = committed('coding-team-director');
    // The 33, then the unit suite's 45 and gitleaks, which its commands of record run (D277, 2026-11-29).
    expect([director.folder, director.workspace, director.loopTools, director.vendor?.length]).toEqual([
      true,
      undefined,
      undefined,
      79,
    ]);
  });

  it("git ls-files holds none of the vendored files' names", () => {
    const tracked = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], { encoding: 'utf8', timeout: 30_000 })
      .split('\0')
      .map((p) => p.split('/').at(-1));
    const names = new Set((committed('coding-team-member').vendor ?? []).map((v) => v.file));
    expect(tracked.filter((p) => p !== undefined && names.has(p))).toEqual([]);
  });

  it("the member vendors the director's 33 Alpine files in the director's order, then the unit suite's 45 in file order, then gitleaks", () => {
    const member = committed('coding-team-member').vendor ?? [];
    const director = committed('coding-team-director').vendor ?? [];
    const apks = member.filter((v) => v.file.endsWith('.apk'));
    expect(apks.slice(0, 33)).toEqual(director.slice(0, 33));
    const suite = apks.slice(33);
    expect(suite).toHaveLength(45);
    expect(suite.map((v) => v.file)).toEqual(suite.map((v) => v.file).toSorted(byCodeUnit));
    expect(member.map((v) => v.file).filter((f) => !f.endsWith('.apk'))).toEqual([
      'opencode-linux-arm64-musl-1.19.4.tgz',
      GITLEAKS.file,
    ]);
    expect(member.at(-1)).toEqual(GITLEAKS);
  });

  it("the member vendors every Alpine package the harness's unit suite needs, and the director too", () => {
    const names = (name: string): Set<string> => new Set((committed(name).vendor ?? []).map((v) => v.name));
    const member = names('coding-team-member');
    expect(UNIT_SUITE_PACKAGES.filter((p) => !member.has(p))).toEqual([]);
    const director = names('coding-team-director');
    expect(UNIT_SUITE_PACKAGES.filter((p) => !director.has(p))).toEqual([]);
  });

  // D277's director half (2026-11-29): the director runs the commands of record (R13), so the harness's unit suite
  // runs in its image; it vendors the member's files but opencode, by the same entries in the same order.
  it("the director vendors the member's files but opencode, entry for entry, in the member's order", () => {
    const member = committed('coding-team-member').vendor ?? [];
    expect(committed('coding-team-director').vendor).toEqual(
      member.filter((v) => v.file !== 'opencode-linux-arm64-musl-1.19.4.tgz'),
    );
  });

  it("the member's opencode.json is the coding image's, every key coding-agent R8 lists", () => {
    expect(JSON.parse(read('images/coding-team-member/opencode.json'))).toEqual(
      JSON.parse(read('images/coding/opencode.json')),
    );
  });

  /** A Dockerfile's instructions: its lines with comments and blank lines dropped, a continued line joined. */
  const instructions = (name: string): string[] =>
    read(`images/${name}/Dockerfile`)
      .replaceAll(/\\\n/g, '')
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('#'));

  it("the member's Dockerfile: the pinned base, the offline install, opencode and gitleaks extracted, /bin/dash and uid 1001's passwd entry, /repo uid 1001's, no /work or /bundle, root", () => {
    expect(instructions('coding-team-member')).toEqual([
      BASE,
      'WORKDIR /app',
      'RUN printf \'{"type":"module"}\\n\' > /app/package.json && mkdir -p /workspace && chown node:node /workspace',
      'COPY vendor/ /tmp/vendor/',
      "RUN apk add --no-network /tmp/vendor/*.apk && mkdir -p /opt/opencode/bin  && tar -xzf /tmp/vendor/opencode-linux-arm64-musl-1.19.4.tgz -C /tmp/vendor package/bin/opencode  && mv /tmp/vendor/package/bin/opencode /opt/opencode/bin/opencode  && tar -xzf /tmp/vendor/gitleaks_8.30.1_linux_arm64.tar.gz --no-same-owner -C /usr/local/bin gitleaks  && rm -rf /tmp/vendor  && ln -s /usr/bin/dash /bin/dash  && printf 'opencode:x:1001:1001:opencode:/home/opencode:/bin/bash\\n' >> /etc/passwd && printf 'opencode:x:1001:\\n' >> /etc/group  && mkdir -p /repo /home/opencode/.config/opencode /workspace /etc/opencode  && chown 1001:1001 /repo && chown node:node /workspace && chmod 0755 /repo && chmod -R 0555 /home/opencode",
      'COPY opencode.json /etc/opencode/opencode.json',
      'RUN chmod 0444 /etc/opencode/opencode.json',
      'COPY app/ /app/',
      'ENTRYPOINT ["node", "/app/images/coding-team-member/src/main.js"]',
    ]);
  });

  it("the director's Dockerfile: the pinned base, the offline install, /repo and /packages uid 1001's, /director's folders, /bundle and /result root's, root", () => {
    expect(instructions('coding-team-director')).toEqual([
      BASE,
      'WORKDIR /app',
      'RUN printf \'{"type":"module"}\\n\' > /app/package.json && mkdir -p /workspace && chown node:node /workspace',
      'COPY vendor/ /tmp/vendor/',
      "RUN apk add --no-network /tmp/vendor/*.apk  && tar -xzf /tmp/vendor/gitleaks_8.30.1_linux_arm64.tar.gz --no-same-owner -C /usr/local/bin gitleaks  && rm -rf /tmp/vendor  && ln -s /usr/bin/dash /bin/dash  && printf 'runner:x:1001:1001:runner:/tmp:/bin/sh\\n' >> /etc/passwd && printf 'runner:x:1001:\\n' >> /etc/group  && mkdir -p /repo /packages /director/home /director/no-hooks /director/record /director/installed /bundle /result /changed  && chown 1001:1001 /repo /packages && chmod 0755 /repo /packages /bundle /changed  && chmod 0700 /director /director/home /director/no-hooks /director/record /director/installed /result",
      'COPY app/ /app/',
      'ENTRYPOINT ["node", "/app/images/coding-team-director/src/main.js"]',
    ]);
  });
});
