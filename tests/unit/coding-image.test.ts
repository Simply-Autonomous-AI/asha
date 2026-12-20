// docs/plans/archive/coding-agent.md R5, R7, R8, R9 (A5's file checks, A8, A9's start refusal): the coding images as committed —
// their loop tools, their vendored files against the plan's pins and THIRD_PARTY_LICENSES.md, none of them in the
// repository, their Dockerfiles, opencode's managed configuration, a task's OPENCODE_CONFIG_CONTENT and the SDK's
// refusal to start when /channel or /workspace is writable by others. The plan's own pins are checked by the internal
// tests/unit/coding-image-plan.test.ts (the published tree holds no plan; docs/plans/archive/oss-release.md R2, R12).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import {
  COMPACTION_RESERVED_TOKENS,
  opencodeConfigContent,
  opencodeEnvironment,
  refuseWritableByOthers,
  TASK_FOLDERS,
  taskEnvironment,
  WritableByOthers,
} from '../../src/agent-sdk/folder-task.js';
import { folderTaskBounds } from '../../src/agent-sdk/folder-harness.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseImageManifest, type ImageManifest } from '../../src/shared/tools.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');
const manifest = (name: string): ImageManifest =>
  parseImageManifest(JSON.parse(read(`images/${name}/image.json`)), `images/${name}/image.json`);

/** The seven tools both opencode probes recorded it sending (coding-agent R7). */
const CODING_LOOP_TOOLS = [
  { name: 'bash', class: 'container-command' },
  { name: 'edit', class: 'files' },
  { name: 'glob', class: 'container-command' },
  { name: 'grep', class: 'container-command' },
  { name: 'read', class: 'files' },
  { name: 'todowrite', class: 'files' },
  { name: 'write', class: 'files' },
];

describe("the coding images' manifests (coding-agent R5, R7)", () => {
  it.each(['coding', 'suite-coding'])(
    'images/%s/image.json declares exactly the seven loop tools, folder true',
    (name) => {
      const m = manifest(name);
      expect([m.folder, m.tools, m.answerTools, m.loopTools]).toEqual([true, [], [], CODING_LOOP_TOOLS]);
    },
  );

  // That both vendor the build notes' 17 Alpine files by their pinned sha256 and licence reads the plan's text: the
  // internal tests/unit/coding-image-plan.test.ts.
  it('coding also vendors opencode 1.19.4, and suite-coding does not', () => {
    const opencode = (manifest('coding').vendor ?? []).filter((v) => !v.file.endsWith('.apk'));
    expect(opencode).toEqual([
      {
        name: 'opencode-linux-arm64-musl',
        version: '1.19.4',
        url: 'https://registry.npmjs.org/opencode-linux-arm64-musl/-/opencode-linux-arm64-musl-1.19.4.tgz',
        sha256: '23134af27357847251acb2687d9448d8235e4f778dd54b8e3808b24622eeef31',
        sha512: 'Sn41KddzgT+UBXtwuOR7/4X4ww8xOIEaw1bS74X0cO+BBgj7EY28gSRN4DNSJatXdDRJhDvhmNebWxly/cfYCw==',
        file: 'opencode-linux-arm64-musl-1.19.4.tgz',
        licence: { id: 'MIT', source: 'https://github.com/anomalyco/opencode/blob/v1.19.4/LICENSE' },
      },
    ]);
    expect((manifest('suite-coding').vendor ?? []).map((v) => v.file)).not.toContain(
      'opencode-linux-arm64-musl-1.19.4.tgz',
    );
  });

  it('downloads each Alpine file from v3.24 aarch64, ripgrep from community and the rest from main', () => {
    for (const v of manifest('coding').vendor ?? []) {
      if (!v.file.endsWith('.apk')) continue;
      const repo = v.name === 'ripgrep' ? 'community' : 'main';
      expect(v.url, v.file).toBe(`https://dl-cdn.alpinelinux.org/alpine/v3.24/${repo}/aarch64/${v.file}`);
    }
  });

  it('THIRD_PARTY_LICENSES.md names all 18 files, each with its licence', () => {
    // Its own section: the coding team's images list their 14 more in the next (coding-team R11).
    const whole = read('THIRD_PARTY_LICENSES.md');
    const start = whole.indexOf('## Files the coding images vendor');
    const text = whole.slice(start, whole.indexOf('\n## ', start + 1));
    const rows = [...text.matchAll(/^\| `([^`]+\.(?:apk|tgz))` \| \S+ \| \S+ \| (.+?) \| <[^>]+> \|$/gm)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(rows.toSorted((a, b) => byCodeUnit(a[0] ?? '', b[0] ?? ''))).toEqual(
      (manifest('coding').vendor ?? [])
        .map((v) => [v.file, v.licence.id])
        .toSorted((a, b) => byCodeUnit(a[0] ?? '', b[0] ?? '')),
    );
    expect(rows).toHaveLength(18);
  });

  it("git ls-files holds none of the vendored files' names", () => {
    const tracked = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], { encoding: 'utf8', timeout: 30_000 })
      .split('\0')
      .map((p) => p.split('/').at(-1));
    const names = new Set((manifest('coding').vendor ?? []).map((v) => v.file));
    expect(tracked.filter((p) => p !== undefined && names.has(p))).toEqual([]);
  });
});

describe("the coding images' Dockerfiles (coding-agent R5, R9, the lead's call of 2026-11-26)", () => {
  const defaultLines = read('images/default-image/Dockerfile').split('\n');
  it.each(['coding', 'suite-coding'])(
    'images/%s/Dockerfile installs with apk add --no-network, runs as root',
    (name) => {
      const lines = read(`images/${name}/Dockerfile`).split('\n');
      expect(lines.some((l) => l.startsWith('RUN apk add --no-network /tmp/vendor/*.apk'))).toBe(true);
      expect(lines.filter((l) => l.startsWith('USER'))).toEqual([]);
      // WORKDIR and the /app/package.json line, exactly as images/default-image/Dockerfile has them.
      for (const prefix of ['WORKDIR ', 'RUN printf \'{"type":"module"}'])
        expect(lines.filter((l) => l.startsWith(prefix))).toEqual(defaultLines.filter((l) => l.startsWith(prefix)));
      expect(lines.filter((l) => l.startsWith('COPY opencode.json'))).toEqual([
        'COPY opencode.json /etc/opencode/opencode.json',
      ]);
      expect(lines).toContain('RUN chmod 0444 /etc/opencode/opencode.json');
      expect(lines.at(-2)).toBe(`ENTRYPOINT ["node", "/app/images/${name}/src/main.js"]`);
    },
  );

  it('only the coding image extracts opencode', () => {
    expect(read('images/coding/Dockerfile')).toContain('/opt/opencode/bin/opencode');
    expect(read('images/suite-coding/Dockerfile')).not.toContain('opencode-linux-arm64-musl');
  });
});

describe("opencode's configuration (coding-agent R8, A8)", () => {
  it.each(['coding', 'suite-coding'])('images/%s/opencode.json holds every key R8 lists', (name) => {
    expect(JSON.parse(read(`images/${name}/opencode.json`))).toEqual({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      snapshot: false,
      lsp: false,
      formatter: false,
      enabled_providers: ['asha'],
      agent: { title: { disable: true } },
      permission: {
        '*': 'allow',
        webfetch: 'deny',
        websearch: 'deny',
        external_directory: 'deny',
        question: 'deny',
        task: 'deny',
        skill: 'deny',
        doom_loop: 'deny',
        lsp: 'deny',
      },
    });
  });

  it('a task with contextSize 32,768, no maxTokens, silence bounds 200,000 and 60,000 at a margin of 5,000 and model m-1: asha/m-1 twice, no whole-call timeout', () => {
    const bounds = folderTaskBounds({
      folderTask: { callLimit: 40, opencodeBoundMs: 1_800_000, memoryGiB: 4, cpus: 2 },
      contextSize: 32_768,
      firstChunkBoundMs: 200_000,
      idleBoundMs: 60_000,
      // The recipe names none: the context carries DEFAULT_MAX_TOKENS.
      maxTokens: 4_096,
    });
    expect(JSON.parse(opencodeConfigContent({ modelId: 'm-1', ...bounds }))).toStrictEqual({
      $schema: 'https://opencode.ai/config.json',
      provider: {
        asha: {
          npm: '@ai-sdk/openai-compatible',
          name: 'asha',
          options: {
            baseURL: 'http://127.0.0.1:41800/v1',
            apiKey: 'unused',
            timeout: false,
            headerTimeout: 205_000,
            chunkTimeout: 65_000,
          },
          models: { 'm-1': { name: 'm-1', tool_call: true, limit: { context: 32_768, input: 32_768, output: 4096 } } },
        },
      },
      model: 'asha/m-1',
      small_model: 'asha/m-1',
      // model-ladder R28 (c): three times E2's longest answer, 4,096.
      compaction: { reserved: 12_288 },
    });
  });

  it("takes the welcome's maxTokens as the output limit when the recipe names one", () => {
    const config = JSON.parse(
      opencodeConfigContent({
        modelId: 'm-2',
        headerTimeoutMs: 107_000,
        chunkTimeoutMs: 38_000,
        contextSize: 8192,
        maxTokens: 1024,
      }),
    ) as { provider: { asha: { models: Record<string, { limit: unknown }> } } };
    expect(config.provider.asha.models['m-2']?.limit).toEqual({ context: 8192, input: 8192, output: 1024 });
  });

  it("output figure (model-ladder R28, A27): a rung's 50,000 at a 65,536 window is limit.output, the window limit.input, and OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX", () => {
    const input = {
      modelId: 'm-3',
      headerTimeoutMs: 107_000,
      chunkTimeoutMs: 38_000,
      contextSize: 65_536,
      maxTokens: 50_000,
    };
    const env = opencodeEnvironment(input);
    const config = JSON.parse(String(env['OPENCODE_CONFIG_CONTENT'])) as {
      provider: { asha: { models: Record<string, { limit: unknown }> } };
      compaction: unknown;
    };
    expect(config.provider.asha.models['m-3']?.limit).toStrictEqual({ context: 65_536, input: 65_536, output: 50_000 });
    expect(config.compaction).toStrictEqual({ reserved: COMPACTION_RESERVED_TOKENS });
    expect([env['OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX'], COMPACTION_RESERVED_TOKENS]).toEqual(['50000', 12_288]);
  });
});

/** R8's environment of every program a task runs as uid 1001, exactly: the probe's own (runner-image.mjs). */
const TASK_ENV = {
  PATH: '/opt/opencode/bin:/usr/local/bin:/usr/bin:/bin',
  HOME: '/home/opencode',
  XDG_CONFIG_HOME: '/home/opencode/.config',
  XDG_DATA_HOME: '/tmp/opencode-task/data',
  XDG_STATE_HOME: '/tmp/opencode-task/state',
  XDG_CACHE_HOME: '/tmp/opencode-task/cache',
  TMPDIR: '/tmp/opencode-task/tmp',
  SHELL: '/bin/bash',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'asha coding agent',
  GIT_COMMITTER_NAME: 'asha coding agent',
  GIT_AUTHOR_EMAIL: 'coding-agent@asha.invalid',
  GIT_COMMITTER_EMAIL: 'coding-agent@asha.invalid',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  // npm's update check asks the registry for npm's own manifest on every run (E2's run2: the home's REJECT counter
  // rose 32, 20 and 20 across opencode 1.19.4's three sessions, one rise an `npm test`); off, npm makes no fetch.
  npm_config_update_notifier: 'false',
};

describe("a task's environment (coding-agent R8, A8)", () => {
  it("is exactly R8's keys for every program the task runs as uid 1001, and nothing of the SDK's own", () => {
    expect(taskEnvironment()).toStrictEqual(TASK_ENV);
  });

  it("is a fresh copy each time, so one spawn's change reaches no other", () => {
    const first = taskEnvironment();
    expect(first).not.toBe(taskEnvironment());
    expect(Object.isFrozen(first)).toBe(false);
  });

  it('adds, for opencode alone, OPENCODE_CONFIG_CONTENT (asha/m-1 twice, limit {32768, 32768, 4096}, its two silence timeouts) and the output figure', () => {
    const input = { modelId: 'm-1', headerTimeoutMs: 205_000, chunkTimeoutMs: 65_000, contextSize: 32_768 };
    const env = opencodeEnvironment(input);
    expect(Object.keys(env).sort(byCodeUnit)).toEqual(
      [...Object.keys(TASK_ENV), 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX'].sort(byCodeUnit),
    );
    expect({ ...env, OPENCODE_CONFIG_CONTENT: undefined }).toStrictEqual({
      ...TASK_ENV,
      OPENCODE_CONFIG_CONTENT: undefined,
      OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: '4096',
    });
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(opencodeConfigContent(input));
  });

  it('names the four task folders the task makes as uid 1001, one argument each, under /tmp/opencode-task', () => {
    expect(TASK_FOLDERS).toEqual([
      '/tmp/opencode-task/data',
      '/tmp/opencode-task/state',
      '/tmp/opencode-task/cache',
      '/tmp/opencode-task/tmp',
    ]);
  });
});

describe("the SDK's start refused when a shared path is writable by others (coding-agent R9, A9)", () => {
  /** Each test's own modes, and the paths it was asked for. */
  const reader = (modes: Readonly<Record<string, number>>) => {
    const asked: string[] = [];
    return {
      asked,
      modeOf: (path: string): Promise<number> => {
        asked.push(path);
        return Promise.resolve(present(modes[path], path));
      },
    };
  };
  const refusal = async (modes: Readonly<Record<string, number>>) => {
    const r = reader(modes);
    const error = await refuseWritableByOthers(['/channel', '/workspace'], r.modeOf).catch((e: unknown) => e);
    return { error: error as Error | undefined, asked: r.asked };
  };

  it('refuses /channel at mode 0777, naming it, before reading /workspace', async () => {
    const { error, asked } = await refusal({ '/channel': 0o40777, '/workspace': 0o40755 });
    expect([error?.constructor, error?.message, asked]).toEqual([
      WritableByOthers,
      '/channel is writable by others (mode 0777): the coding agent does not start (docs/plans/archive/coding-agent.md R9)',
      ['/channel'],
    ]);
  });

  it('refuses /workspace at mode 0777, naming it', async () => {
    const { error, asked } = await refusal({ '/channel': 0o40755, '/workspace': 0o40777 });
    expect([error?.constructor, error?.message, asked]).toEqual([
      WritableByOthers,
      '/workspace is writable by others (mode 0777): the coding agent does not start (docs/plans/archive/coding-agent.md R9)',
      ['/channel', '/workspace'],
    ]);
  });

  it('starts with /channel at 0775 and /workspace at 0755, having read both', async () => {
    const { error, asked } = await refusal({ '/channel': 0o40775, '/workspace': 0o40755 });
    expect([error, asked]).toEqual([undefined, ['/channel', '/workspace']]);
  });

  it("reads a real folder's mode by default: 0777 refused, 0755 not", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-r9-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o777);
    const error = await refuseWritableByOthers([dir]).catch((e: unknown) => e);
    expect([(error as Error).constructor, (error as Error).message]).toEqual([
      WritableByOthers,
      `${dir} is writable by others (mode 0777): the coding agent does not start (docs/plans/archive/coding-agent.md R9)`,
    ]);
    await chmod(dir, 0o755);
    await expect(refuseWritableByOthers([dir])).resolves.toBeUndefined();
  });
});
