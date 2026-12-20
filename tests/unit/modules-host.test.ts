// The module host (docs/plans/archive/extension-modules.md R5, R6 (a), R7, R19, R34, R35; A7, A32): one container per
// (module, channel), calls framed as NDJSON and matched by id, every bound on an injected clock, a failing container
// restarted within its budget, and every failure a reason from the caller's closed set.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  MAX_LINE_BYTES,
  ModuleHost,
  ModuleUnavailable,
  PROVIDER_IDLE_MS,
  PROVIDER_QUEUE_MS,
  type CallOutcome,
  type InstalledModule,
} from '../../src/daemon/modules/index.js';
import type { SecretStore } from '../../src/daemon/secrets/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { FakeRuntime, type FakeAttached } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  cloudToolManifest,
  pluginManifest,
  fixtureSecret,
  providerManifest,
  TestTimers,
  toolModuleManifest,
} from '../helpers/modules.js';

const NEVER = new AbortController().signal;

function installed(raw: Record<string, unknown>): InstalledModule {
  return { manifest: parseModuleManifest(raw, 'module.json', String(raw['id'])), dir: `/modules/${String(raw['id'])}` };
}

class MemorySecrets implements SecretStore {
  readonly values = new Map<string, Record<string, string>>();
  get(module: string): Promise<Readonly<Record<string, string>>> {
    return Promise.resolve({ ...(this.values.get(module) ?? {}) });
  }
  set(module: string, name: string, value: string): Promise<void> {
    this.values.set(module, { ...(this.values.get(module) ?? {}), [name]: value });
    return Promise.resolve();
  }
  names(module: string): Promise<readonly string[]> {
    return Promise.resolve(Object.keys(this.values.get(module) ?? {}).sort(byCodeUnit));
  }
  deleteModule(module: string): Promise<void> {
    this.values.delete(module);
    return Promise.resolve();
  }
  allValues(): Promise<readonly string[]> {
    return Promise.resolve([...this.values.values()].flatMap((v) => Object.values(v)));
  }
}

const TOOL = installed(toolModuleManifest());
const SEARCH = installed(cloudToolManifest());
const PROVIDER = installed(providerManifest());

function setup(
  modules: readonly InstalledModule[] = [TOOL],
  harnessImage: (name: string) => Promise<unknown> = (name) =>
    Promise.resolve({ tag: `asha-harness-${name}:t`, built: false }),
  homeId = 'h1',
) {
  const runtime = new FakeRuntime('127.0.0.1');
  const logger = new RecordingLogger();
  const timers = new TestTimers();
  const secrets = new MemorySecrets();
  for (const m of modules)
    for (const name of m.manifest.secrets)
      secrets.values.set(m.manifest.id, { ...(secrets.values.get(m.manifest.id) ?? {}), [name]: fixtureSecret(name) });
  const clock = { t: 1_000_000 };
  let ids = 0;
  const host = new ModuleHost({
    runtime,
    images: {
      harness: async (name) => (await harnessImage(name)) as never,
      module: (m) => Promise.resolve({ tag: `asha-module-${m.manifest.id}:t`, built: false } as never),
      plugin: (m) => Promise.resolve({ tag: `asha-plugin-${m.manifest.id}:t`, built: false } as never),
    },
    installed: new Map(modules.map((m) => [m.manifest.id, m])),
    secrets,
    logger,
    homeId,
    newId: () => `call${String(ids++).padStart(4, '0')}`,
    setTimer: timers.setTimer,
    now: () => clock.t,
  });
  /** Module containers started, in order (the proxy left out). */
  const modulesStarted = (): FakeAttached[] =>
    runtime.attached.filter((a) => a.spec.labels['asha.role'] !== 'egress-proxy');
  return { runtime, logger, timers, secrets, clock, host, modulesStarted };
}

/** Lets every queued microtask and the next macrotask run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const call = (host: ModuleHost, over: Partial<Parameters<ModuleHost['call']>[0]> = {}): Promise<CallOutcome> =>
  host.call({
    agent: 'hewo-1',
    module: 'fixture_tool',
    channel: 'a',
    tool: 'lookup',
    arguments: { word: 'x' },
    timeoutMs: 5_000,
    consequential: false,
    abandon: NEVER,
    ...over,
  });

/** A `module.failed` line of one call the host ended, naming its agent (R35; the cleanup review R2-DESIGN-007). */
function callFailed(agent: string, module: string, tool: string, reason: string, message: string, channel = 'a') {
  return {
    level: 'error',
    event: 'module.failed',
    fields: { agent, channel, module, tool, reason, error: new Error(message) },
  };
}

/** A `module.failed` line of a module container's own failure, naming no agent (R35; R2-DOCS-014). */
function containerFailed(module: string, container: string, message: string, channel = 'a') {
  return {
    level: 'error',
    event: 'module.failed',
    fields: { module, channel, container, reason: 'module_unavailable', error: new Error(message) },
  };
}

/** The `module.failed` line of the egress proxy's own failure — its setup's or its exit — naming no agent (R35). */
function proxyFailed(message: string) {
  return {
    level: 'error',
    event: 'module.failed',
    fields: { module: 'egress-proxy', reason: 'module_unavailable', error: new Error(message) },
  };
}

/** The line home h1's egress proxy logs once it says ready. */
const EGRESS_READY = {
  level: 'info',
  event: 'egress.ready',
  fields: { network: 'asha-egress-h1', bridge: 'ashaeh1', container: 'asha-egress-h1' },
};

/** The line a module container's start logs. */
function moduleStarted(module: string, container: string, channel = 'a') {
  return { level: 'info', event: 'module.started', fields: { module, channel, container } };
}

/** The line a (module, channel)'s teardown logs when it closed, disconnected and removed everything. */
function moduleReleased(module: string, channel = 'a') {
  return { level: 'info', event: 'module.released', fields: { module, channel } };
}

/** The runtime calls the first acquire of fixture_tool on channel a makes in home h1: the engine read, the egress set
 * up, the module's network made and the proxy connected to it, the rules verified, and its container run. */
const FIRST_ACQUIRE = [
  'engineVersion',
  'createNetwork asha-egress-h1',
  'installEgressRules ashaeh1',
  'verifyEgressRules ashaeh1',
  'runAttached asha-egress-h1 asha-harness-egress-proxy:t asha-egress-h1',
  'createNetwork asha-m-h1-fixture_tool-a internal',
  'connectNetwork asha-m-h1-fixture_tool-a asha-egress-h1 asha-egress',
  'verifyEgressRules ashaeh1',
  'runAttached asha-mod-fixture_tool-a-call0000 asha-module-fixture_tool:t asha-m-h1-fixture_tool-a',
];

/** The runtime calls a second egress setup makes after the first proxy exited: its container and network removed first. */
const EGRESS_AGAIN = [
  'removeAttached asha-egress-h1',
  'removeNetwork asha-egress-h1',
  'createNetwork asha-egress-h1',
  'installEgressRules ashaeh1',
  'verifyEgressRules ashaeh1',
  'runAttached asha-egress-h1 asha-harness-egress-proxy:t asha-egress-h1',
];

describe('one container per (module, channel) (R34)', () => {
  it("starts exactly two containers for two agents on a and one on b, and stops each when its channel's last granting agent leaves", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    await s.host.acquire('fixture_tool', 'a');
    await s.host.acquire('fixture_tool', 'b');
    // Each container runs the module's own image (R5) on its own channel's network, with no secret (it declares none).
    expect(
      s.modulesStarted().map(({ spec }) => ({
        name: spec.name,
        image: spec.image,
        network: spec.network,
        env: spec.env,
        labels: spec.labels,
      })),
    ).toEqual([
      {
        name: 'asha-mod-fixture_tool-a-call0000',
        image: 'asha-module-fixture_tool:t',
        network: 'asha-m-h1-fixture_tool-a',
        env: {},
        labels: { 'asha.module': 'fixture_tool', 'asha.channel': 'a' },
      },
      {
        name: 'asha-mod-fixture_tool-b-call0001',
        image: 'asha-module-fixture_tool:t',
        network: 'asha-m-h1-fixture_tool-b',
        env: {},
        labels: { 'asha.module': 'fixture_tool', 'asha.channel': 'b' },
      },
    ]);
    // Each module network internal, labelled; the egress network once, with its bridge.
    expect([...s.runtime.networks.entries()].map(([name, spec]) => [name, spec.internal])).toEqual([
      ['asha-egress-h1', false],
      ['asha-m-h1-fixture_tool-a', true],
      ['asha-m-h1-fixture_tool-b', true],
    ]);
    // The engine read, the egress set up and its rules installed once; the second agent on a starts nothing.
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE,
      'createNetwork asha-m-h1-fixture_tool-b internal',
      'connectNetwork asha-m-h1-fixture_tool-b asha-egress-h1 asha-egress',
      'verifyEgressRules ashaeh1',
      'runAttached asha-mod-fixture_tool-b-call0001 asha-module-fixture_tool:t asha-m-h1-fixture_tool-b',
    ]);
    const acquired = s.runtime.calls.length;

    await s.host.release('fixture_tool', 'a');
    expect(s.modulesStarted().map((c) => c.removed)).toEqual([false, false]);
    expect(s.runtime.calls.slice(acquired)).toEqual([]);
    await s.host.release('fixture_tool', 'a');
    expect(s.modulesStarted().map((c) => c.removed)).toEqual([true, false]);
    expect(s.runtime.networks.has('asha-m-h1-fixture_tool-a')).toBe(false);
    // The container removed; the proxy told to stop listening on a's network, then disconnected from it; the network
    // removed last.
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    expect(proxy.requests()).toEqual([
      { op: 'listen', address: '10.99.0.2', module: 'fixture_tool', hosts: [] },
      { op: 'listen', address: '10.99.1.2', module: 'fixture_tool', hosts: [] },
      { op: 'close', address: '10.99.0.2' },
    ]);
    expect(s.runtime.calls.slice(acquired)).toEqual([
      'removeAttached asha-mod-fixture_tool-a-call0000',
      'disconnectNetwork asha-m-h1-fixture_tool-a asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    // A second release of a channel with no agent left stops nothing more.
    await s.host.release('fixture_tool', 'a');
    expect(s.runtime.calls.slice(acquired + 3)).toEqual([]);
    await s.host.release('fixture_tool', 'b');
    expect(s.modulesStarted().map((c) => c.removed)).toEqual([true, true]);
    // The release of a with no agent left sent no order: the one after a's close is b's.
    expect(proxy.requests()).toEqual([
      { op: 'listen', address: '10.99.0.2', module: 'fixture_tool', hosts: [] },
      { op: 'listen', address: '10.99.1.2', module: 'fixture_tool', hosts: [] },
      { op: 'close', address: '10.99.0.2' },
      { op: 'close', address: '10.99.1.2' },
    ]);
    expect(s.runtime.calls.slice(acquired + 3)).toEqual([
      'removeAttached asha-mod-fixture_tool-b-call0001',
      'disconnectNetwork asha-m-h1-fixture_tool-b asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-b',
    ]);
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-b-call0001', 'b'),
      moduleReleased('fixture_tool'),
      moduleReleased('fixture_tool', 'b'),
    ]);
  });

  it("tells the proxy each module's own hosts on its own network (R6 (c))", async () => {
    const s = setup([TOOL, SEARCH]);
    await s.host.acquire('fixture_tool', 'a');
    await s.host.acquire('fixture_search', 'a');
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    expect(proxy.requests()).toEqual([
      { op: 'listen', address: '10.99.0.2', module: 'fixture_tool', hosts: [] },
      { op: 'listen', address: '10.99.1.2', module: 'fixture_search', hosts: ['api.search.example'] },
    ]);
    expect(proxy.spec.env).toEqual({});
  });
});

describe('secrets (R7, A7)', () => {
  it('passes each module only its own declared secrets, and the proxy none', async () => {
    const other = installed({ ...cloudToolManifest(), id: 'other_search', secrets: ['OTHER_KEY'] });
    const s = setup([SEARCH, other]);
    await s.host.acquire('fixture_search', 'a');
    await s.host.acquire('other_search', 'a');
    expect(s.runtime.attached.map((c) => [c.spec.name.replace(/-call\d+$/, ''), c.spec.env])).toEqual([
      ['asha-egress-h1', {}],
      ['asha-mod-fixture_search-a', { SEARCH_KEY: fixtureSecret('SEARCH_KEY') }],
      ['asha-mod-other_search-a', { OTHER_KEY: fixtureSecret('OTHER_KEY') }],
    ]);
  });

  it('fails the acquire, naming the secret and the command, when a declared secret is not set; nothing is started', async () => {
    const s = setup([SEARCH]);
    s.secrets.values.clear();
    const error = await s.host.acquire('fixture_search', 'a').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect((error as Error).message).toBe(
      'module fixture_search is unavailable: its secret SEARCH_KEY is not set: asha --set-secret module=fixture_search name=SEARCH_KEY',
    );
    expect(s.modulesStarted()).toEqual([]);
    expect(s.runtime.networks.has('asha-m-h1-fixture_search-a')).toBe(false);
  });

  it('never hands a module the reserved id cloud’s secrets, the binding’s key and token, nor starts it', async () => {
    // A manifest the parser refuses, built by hand as if one got past it.
    const parsed = installed({ ...cloudToolManifest(), id: 'cloudx', secrets: ['HOST_TOKEN'] });
    const s = setup([{ manifest: { ...parsed.manifest, id: 'cloud' }, dir: '/modules/cloud' }]);
    s.secrets.values.set('cloud', { HOST_TOKEN: 'host.token.value' });
    const error = await s.host.acquire('cloud', 'a').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect((error as Error).message).toBe(
      'module cloud is unavailable: "cloud" is reserved for the harness\'s own use (Cloud Connect\'s binding): no module may use it',
    );
    expect(s.modulesStarted()).toEqual([]);
  });

  it("redacts a module's secret from its stderr, and re-logs a JSON stderr line as module.record (R35)", async () => {
    const s = setup([SEARCH]);
    await s.host.acquire('fixture_search', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const secret = fixtureSecret('SEARCH_KEY');
    module.stderr(`oops ${secret} and ${secret.slice(0, 12)}`);
    module.stderr('{"event":"fetching","n":1}');
    const lines = s.logger.entries.filter((e) => e.event === 'module.stderr' || e.event === 'module.record');
    expect(lines.map((e) => [e.event, e.fields])).toEqual([
      ['module.stderr', { module: 'fixture_search', channel: 'a', line: 'oops [redacted] and [redacted]' }],
      ['module.record', { module: 'fixture_search', channel: 'a', record: { event: 'fetching', n: 1 } }],
    ]);
    expect(JSON.stringify(s.logger.entries)).not.toContain(secret.slice(0, 12));
  });
  it("redacts a module's secret from a JSON stderr line as its value, however the line escaped it, and a secret of many lines from each plain line (chat part 2, T7, security review 1)", async () => {
    const s = setup([SEARCH]);
    // A secret with a quote, a backslash, a newline and letters past ASCII: JSON text writes each of them escaped.
    const secret = 'pass"word\\with\nthe-middle-line\nnew-line-clé-über-長い';
    s.secrets.values.set('fixture_search', { SEARCH_KEY: secret });
    await s.host.acquire('fixture_search', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    module.stderr(JSON.stringify({ event: 'auth', said: `key ${secret} sent` }));
    // As Python's json.dumps writes it: every letter past printable ASCII (JSON text holds no other) as \uXXXX.
    const ascii = JSON.stringify({ event: 'auth', said: secret }).replace(
      /[^ -~]/gu,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    module.stderr(ascii);
    // A plain log of the secret as it is: one stderr line for each of its lines.
    for (const line of `the key: ${secret} (end)`.split('\n')) module.stderr(line);
    const logged = s.logger.entries.filter((e) => e.event === 'module.record' || e.event === 'module.stderr');
    expect(logged.map((e) => [e.event, e.fields['record'] ?? e.fields['line']])).toEqual([
      ['module.record', { event: 'auth', said: 'key [redacted] sent' }],
      ['module.record', { event: 'auth', said: '[redacted]' }],
      ['module.stderr', 'the key: [redacted]'],
      ['module.stderr', '[redacted]'],
      ['module.stderr', '[redacted] (end)'],
    ]);
    const text = JSON.stringify(s.logger.entries);
    for (const part of secret.split('\n')) expect(text).not.toContain(part.slice(2));
    expect(text).not.toContain('\\u00e9-\\u00fc');
  });

  it("redacts a module's secret escaped in a plain stderr line, as JSON or a Python repr writes it, and never logs a record too deep to redact (chat part 2, T7, security review 2)", async () => {
    const s = setup([SEARCH]);
    const secret = 'hunter"2\\pass-xyz';
    s.secrets.values.set('fixture_search', { SEARCH_KEY: secret });
    await s.host.acquire('fixture_search', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    module.stderr(`INFO payload=${JSON.stringify({ key: secret })}`);
    module.stderr(`INFO {'key': 'hunter"2\\\\pass-xyz'}`);
    let deep: unknown = { key: secret };
    for (let depth = 0; depth < 140; depth += 1) deep = { deeper: deep };
    module.stderr(JSON.stringify(deep));
    const logged = s.logger.entries.filter((e) => e.event === 'module.record' || e.event === 'module.stderr');
    expect(logged.map((e) => [e.event, e.fields['line']])).toEqual([
      ['module.stderr', 'INFO payload={"key":"[redacted]"}'],
      ['module.stderr', "INFO {'key': '[redacted]'}"],
      ['module.stderr', '(a record nested past 128 levels; not logged)'],
    ]);
    expect(JSON.stringify(s.logger.entries)).not.toMatch(/hunter|pass-xyz/u);
  });

  it("redacts a module's secret from its answers — a result, a refusal's detail, a stderr line split in the secret (review of 2026-10-02, B-8, B-13)", async () => {
    const s = setup([SEARCH]);
    await s.host.acquire('fixture_search', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const secret = fixtureSecret('SEARCH_KEY');
    const first = call(s.host, { module: 'fixture_search', tool: 'search', arguments: { query: 'x' } });
    const second = call(s.host, { module: 'fixture_search', tool: 'search', arguments: { query: 'y' } });
    await settle();
    const [a, b] = module.requests().map((r) => r['id'] as string);
    module.respond({ id: a, ok: true, result: { text: `key ${secret}`, [secret]: [secret.slice(0, 9)] } });
    module.respond({ id: b, ok: false, reason: 'module_unavailable', detail: `vendor said ${secret} is bad` });
    expect(await first).toEqual({ ok: true, result: { text: 'key [redacted]', '[redacted]': ['[redacted]'] } });
    expect(await second).toEqual({ ok: false, reason: 'module_unavailable', detail: 'vendor said [redacted] is bad' });
    module.stderr(`key ${secret.slice(0, 10)}`);
    module.stderr(`${secret.slice(10)} end`);
    const lines = s.logger.entries.filter((e) => e.event === 'module.stderr').map((e) => e.fields['line']);
    expect(lines).toEqual(['key [redacted]', '[redacted] end']);
    expect(JSON.stringify(s.logger.entries)).not.toContain(secret.slice(10));
  });

  it("redacts a module's secret from the usage it reports, keys included, as from its result (the cleanup review R2-SECURITY-003)", async () => {
    const s = setup([SEARCH]);
    await s.host.acquire('fixture_search', 'a');
    const module = present(s.modulesStarted()[0], 'the module container');
    const secret = fixtureSecret('SEARCH_KEY');
    const outcome = call(s.host, { module: 'fixture_search', tool: 'search', arguments: { query: 'x' } });
    await settle();
    module.respond({
      id: present(module.requests()[0], 'its request')['id'],
      ok: true,
      result: 1,
      usage: { units: 2, note: `billed to ${secret}`, [secret]: 3 },
    });
    expect(await outcome).toEqual({
      ok: true,
      result: 1,
      usage: { units: 2, note: 'billed to [redacted]', '[redacted]': 3 },
    });
  });
});

describe('the engine (R6 (a))', () => {
  /** The launch error of an engine `version` too old, or unread as a version (R6 (a)). */
  const tooOld = (version: string) =>
    new ModuleUnavailable(
      '(all)',
      `the colima VM's Docker Engine is ${version}, older than 26.0.0: from 26.0.0 a container on an internal network resolves no outside name (CVE-2024-29018), which a module's confinement needs`,
    );

  it('fails every granting acquire, naming the version, on a Docker Engine older than 26.0.0 — checked once', async () => {
    const s = setup();
    s.runtime.engine = '25.0.0';
    for (const channel of ['a', 'b']) {
      const error = await s.host.acquire('fixture_tool', channel).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModuleUnavailable);
      expect(error).toEqual(tooOld('25.0.0'));
    }
    // Read once; no network made — each failed acquire's teardown removes the network it never made, as `docker
    // network rm` of one not found succeeds.
    expect(s.runtime.calls).toEqual([
      'engineVersion',
      'removeNetwork asha-m-h1-fixture_tool-a',
      'removeNetwork asha-m-h1-fixture_tool-b',
    ]);
    expect(s.runtime.networks.size).toBe(0);
    expect(s.logger.entries).toEqual([
      { level: 'error', event: 'module.engine_too_old', fields: { version: '25.0.0', error: tooOld('25.0.0') } },
      moduleReleased('fixture_tool'),
      moduleReleased('fixture_tool', 'b'),
    ]);
  });

  it('accepts 26.0.0 and later, each part compared as a number, and refuses an older or unparsable version, naming it (R6 (a))', async () => {
    for (const version of ['26.0.0', '100.0.0', '26.0.1', '26.1.0']) {
      const s = setup();
      s.runtime.engine = version;
      await s.host.acquire('fixture_tool', 'a');
      expect(s.runtime.calls, version).toEqual(FIRST_ACQUIRE);
      expect(s.logger.entries, version).toEqual([
        EGRESS_READY,
        moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      ]);
    }
    for (const version of ['25.99.99', '9.0.0', '25.10.0', 'dev', '26.0']) {
      const s = setup();
      s.runtime.engine = version;
      const error = await s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
      expect(error, version).toBeInstanceOf(ModuleUnavailable);
      expect(error, version).toEqual(tooOld(version));
      expect(s.runtime.calls, version).toEqual(['engineVersion', 'removeNetwork asha-m-h1-fixture_tool-a']);
      expect(s.modulesStarted(), version).toEqual([]);
      expect(s.logger.entries, version).toEqual([
        { level: 'error', event: 'module.engine_too_old', fields: { version, error: tooOld(version) } },
        moduleReleased('fixture_tool'),
      ]);
    }
  });
});

describe('calls (R34)', () => {
  it('writes one request line per call and matches two answers given out of order by id', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const first = call(s.host, { arguments: { word: 'one' }, idempotencyKey: 'k1' });
    const second = call(s.host, { arguments: { word: 'two' } });
    await settle();
    expect(module.requests()).toEqual([
      { id: 'call0001', tool: 'lookup', arguments: { word: 'one' }, idempotencyKey: 'k1' },
      { id: 'call0002', tool: 'lookup', arguments: { word: 'two' } },
    ]);
    module.respond({ id: 'call0002', ok: true, result: 'second' });
    module.respond({ id: 'call0001', ok: false, reason: 'not_found', detail: 'no such word' });
    expect(await first).toEqual({ ok: false, reason: 'not_found', detail: 'no such word' });
    expect(await second).toEqual({ ok: true, result: 'second' });
    expect(s.timers.pending()).toBe(0);
  });

  it('carries the usage with the answer, and an answer split across chunks', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const outcome = call(s.host);
    await settle();
    module.stdout('{"id":"call0001","ok":tr');
    module.stdout('ue,"result":1,"usage":{"units":2}}\n');
    expect(await outcome).toEqual({ ok: true, result: 1, usage: { units: 2 } });
  });

  it('ends a call timeout at its timeoutMs, logged; a late answer to it is a warning, not a failure', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const outcome = call(s.host);
    await settle();
    expect(s.timers.fire(5_000)).toBe(1);
    expect(await outcome).toEqual({ ok: false, reason: 'timeout', detail: 'no answer within 5000 ms', logged: true });
    module.respond({ id: 'call0001', ok: true, result: 'late' });
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'timeout', 'no answer within 5000 ms'),
      { level: 'warn', event: 'module.late_answer', fields: { module: 'fixture_tool', channel: 'a', id: 'call0001' } },
    ]);
    expect(module.removed).toBe(false);
  });

  it('ends a consequential call unknown_outcome at its bound (R13)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host, { consequential: true });
    await settle();
    s.timers.fire(5_000);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      detail: 'no answer within 5000 ms',
      logged: true,
    });
  });

  it('ends every call in flight module_unavailable when the container exits, a consequential one unknown_outcome; the next call starts a new container', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const plain = call(s.host);
    const consequential = call(s.host, { consequential: true });
    await settle();
    module.exit(1);
    expect(await plain).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'its container exited with code 1',
      logged: true,
    });
    expect(await consequential).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      detail: 'its container exited with code 1',
      logged: true,
    });
    const next = call(s.host);
    await settle();
    expect(s.modulesStarted()).toHaveLength(2);
    const second = present(s.modulesStarted()[1], 's.modulesStarted()[1]');
    second.respond({ id: present(second.requests()[0], 'second.requests()[0]')['id'], ok: true, result: 'again' });
    expect(await next).toEqual({ ok: true, result: 'again' });
    // The container's own failure once, naming no agent (it serves every granting agent of its channel); then each
    // call in flight once, naming its agent. The host marks the outcomes logged, so the supervisor's
    // moduleCallFailure adds no second line per call (the s1 review's R1-DESIGN-010; the cleanup review R2-DESIGN-007
    // and R2-DOCS-014: the container's line was module.container_failed, which the documented query never found, and
    // no call's line named its agent).
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      containerFailed(
        'fixture_tool',
        'asha-mod-fixture_tool-a-call0000',
        'module fixture_tool on a: its container exited with code 1',
      ),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', 'its container exited with code 1'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'unknown_outcome', 'its container exited with code 1'),
      // The restart: the next draw of newId after the two calls'.
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0003'),
    ]);
  });

  it('fails the module on a line that is not JSON: the calls in flight end module_unavailable and the container is removed', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const outcome = call(s.host);
    await settle();
    module.stdout('this is not json\n');
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'it wrote a line that is not JSON',
      logged: true,
    });
    await settle();
    expect(module.removed).toBe(true);
  });

  it("fails the module on a reason outside the tool's closed set, and on an answer to a call it was never given", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host);
    await settle();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').respond({ id: 'call0001', ok: false, reason: 'made_up' });
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'it answered call0001 with neither {ok: true, result} nor {ok: false, reason} from its closed set',
      logged: true,
    });
    const again = call(s.host);
    await settle();
    present(s.modulesStarted()[1], 's.modulesStarted()[1]').respond({ id: 'nobody', ok: true, result: 1 });
    expect(await again).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'it answered a call it was never given (nobody)',
      logged: true,
    });
  });

  it("fails the module on decider_busy or decider_unavailable: tool failure reasons, but the decision model's alone (decider-tool R11)", async () => {
    const outside = 'it answered call0001 with neither {ok: true, result} nor {ok: false, reason} from its closed set';
    for (const reason of ['decider_busy', 'decider_unavailable']) {
      const s = setup();
      await s.host.acquire('fixture_tool', 'a');
      const outcome = call(s.host);
      await settle();
      const module = present(s.modulesStarted()[0], 'the module container');
      module.respond({ id: 'call0001', ok: false, reason, detail: 'busy deciding' });
      expect(await outcome, reason).toEqual({ ok: false, reason: 'module_unavailable', detail: outside, logged: true });
      expect(module.removed, reason).toBe(true);
      expect(s.logger.entries, reason).toEqual([
        EGRESS_READY,
        moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
        containerFailed('fixture_tool', 'asha-mod-fixture_tool-a-call0000', `module fixture_tool on a: ${outside}`),
        callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', outside),
      ]);
    }
  });

  it('reads a line of exactly 1 MiB, and fails the calls in flight on one of 1 MiB + 1 byte', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const exact = call(s.host);
    await settle();
    const head = '{"id":"call0001","ok":true,"result":"';
    const tail = '"}';
    const line = head + 'x'.repeat(MAX_LINE_BYTES - head.length - tail.length) + tail;
    expect(Buffer.byteLength(line)).toBe(MAX_LINE_BYTES);
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').stdout(`${line}\n`);
    expect(await exact).toEqual({ ok: true, result: 'x'.repeat(MAX_LINE_BYTES - head.length - tail.length) });
    const over = call(s.host);
    await settle();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').stdout(
      `${head.replace('call0001', 'call0002')}${'x'.repeat(MAX_LINE_BYTES - head.length - tail.length + 1)}${tail}\n`,
    );
    expect(await over).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `it wrote a line of ${String(MAX_LINE_BYTES + 1)} bytes, over ${String(MAX_LINE_BYTES)}`,
      logged: true,
    });
  });

  it('fails the calls when more than 1 MiB arrives with no newline', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host);
    await settle();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').stdout('x'.repeat(MAX_LINE_BYTES + 1));
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `it wrote a line of more than ${String(MAX_LINE_BYTES)} bytes`,
      logged: true,
    });
  });

  it('restarts a module that keeps exiting at most 3 times in 10 minutes, then answers module_unavailable with no fourth start', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const acquired = s.runtime.calls.length;
    for (let restart = 1; restart <= 3; restart += 1) {
      present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)').exit(1);
      await settle();
      const outcome = call(s.host);
      await settle();
      expect(s.modulesStarted()).toHaveLength(1 + restart);
      const started = present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)');
      started.respond({
        id: present(started.requests()[0], 'started.requests()[0]')['id'],
        ok: true,
        result: restart,
      });
      expect(await outcome).toEqual({ ok: true, result: restart });
      s.clock.t += 60_000;
    }
    present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)').exit(1);
    await settle();
    const spent = {
      ok: false,
      reason: 'module_unavailable',
      detail: 'module fixture_tool was restarted 3 times in 10 minutes; launch its agents again',
      logged: true,
    };
    expect(await call(s.host)).toEqual(spent);
    expect(s.modulesStarted()).toHaveLength(4);
    // R6 (d): the rules were verified right before each of the four starts — the acquire's (FIRST_ACQUIRE ends so)
    // and each restart's (review B-24) — and nothing else ran: no fourth restart. Each container's name takes newId's
    // next draw after the call before it.
    expect(s.runtime.calls.slice(0, acquired)).toEqual(FIRST_ACQUIRE);
    const restarted = (n: string) => [
      'verifyEgressRules ashaeh1',
      `runAttached asha-mod-fixture_tool-a-call${n} asha-module-fixture_tool:t asha-m-h1-fixture_tool-a`,
    ];
    expect(s.runtime.calls.slice(acquired)).toEqual([...restarted('0001'), ...restarted('0003'), ...restarted('0005')]);
    // Still exhausted later: only a new launch (a new acquire after the last release) starts it again.
    s.clock.t += 20 * 60_000;
    expect(await call(s.host)).toEqual(spent);
    expect(s.modulesStarted()).toHaveLength(4);
    expect(s.runtime.calls.slice(acquired + 6)).toEqual([]);
  });

  it('counts a restart within the 10 minutes before the next one: the oldest 599,999 ms old still spends the budget, 600,000 ms old it has left it (R34)', async () => {
    for (const [age, starts] of [
      [599_999, false],
      [600_000, true],
    ] as const) {
      const s = setup();
      await s.host.acquire('fixture_tool', 'a');
      const t0 = s.clock.t;
      // Three restarts, at t0, t0 + 1 min and t0 + 2 min.
      for (let restart = 1; restart <= 3; restart += 1) {
        present(s.modulesStarted().at(-1), 'the running container').exit(1);
        await settle();
        const outcome = call(s.host);
        await settle();
        const started = present(s.modulesStarted().at(-1), 'the restarted container');
        started.respond({ id: present(started.requests()[0], 'its request')['id'], ok: true, result: restart });
        expect(await outcome, String(age)).toEqual({ ok: true, result: restart });
        s.clock.t += 60_000;
      }
      present(s.modulesStarted().at(-1), 'the last container').exit(1);
      await settle();
      s.clock.t = t0 + age;
      const outcome = call(s.host);
      await settle();
      if (starts) {
        // The first restart has left the window: two remain in it, so a fourth start is within the budget.
        expect(s.modulesStarted(), String(age)).toHaveLength(5);
        const fifth = present(s.modulesStarted().at(-1), 'the fourth restart');
        fifth.respond({ id: present(fifth.requests()[0], 'its request')['id'], ok: true, result: 4 });
        expect(await outcome, String(age)).toEqual({ ok: true, result: 4 });
      } else {
        // All three restarts in the window: no fourth start, and the call refused.
        expect(s.modulesStarted(), String(age)).toHaveLength(4);
        expect(await outcome, String(age)).toEqual({
          ok: false,
          reason: 'module_unavailable',
          detail: 'module fixture_tool was restarted 3 times in 10 minutes; launch its agents again',
          logged: true,
        });
      }
    }
  });

  it('starts a module whose restarts are spent again once its last agent leaves and an agent is launched anew, with a restart budget of its own (R34)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    for (let restart = 1; restart <= 3; restart += 1) {
      present(s.modulesStarted().at(-1), 'the running container').exit(1);
      await settle();
      const outcome = call(s.host);
      await settle();
      const started = present(s.modulesStarted().at(-1), 'the restarted container');
      started.respond({ id: present(started.requests()[0], 'its request')['id'], ok: true, result: restart });
      expect(await outcome).toEqual({ ok: true, result: restart });
    }
    present(s.modulesStarted().at(-1), 'the last container').exit(1);
    await settle();
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'module fixture_tool was restarted 3 times in 10 minutes; launch its agents again',
      logged: true,
    });
    // The relaunch, at the same moment: the old slot torn down, a new one made with a budget of its own.
    await s.host.release('fixture_tool', 'a');
    const released = s.runtime.calls.length;
    await s.host.acquire('fixture_tool', 'a');
    expect(s.runtime.calls.slice(released)).toEqual([
      'createNetwork asha-m-h1-fixture_tool-a internal',
      'connectNetwork asha-m-h1-fixture_tool-a asha-egress-h1 asha-egress',
      'verifyEgressRules ashaeh1',
      'runAttached asha-mod-fixture_tool-a-call0007 asha-module-fixture_tool:t asha-m-h1-fixture_tool-a',
    ]);
    const outcome = call(s.host);
    await settle();
    const relaunched = present(s.modulesStarted()[4], 'the relaunched container');
    expect(relaunched.requests()).toEqual([{ id: 'call0008', tool: 'lookup', arguments: { word: 'x' } }]);
    relaunched.respond({ id: 'call0008', ok: true, result: 'back' });
    expect(await outcome).toEqual({ ok: true, result: 'back' });
    // Its budget is its own: when the relaunched container exits, still at the same moment, the next call restarts it.
    relaunched.exit(1);
    await settle();
    const again = call(s.host);
    await settle();
    expect(s.modulesStarted()).toHaveLength(6);
    const restarted = present(s.modulesStarted()[5], 'the relaunched container restarted');
    expect(restarted.spec.name).toBe('asha-mod-fixture_tool-a-call0009');
    expect(restarted.requests()).toEqual([{ id: 'call0010', tool: 'lookup', arguments: { word: 'x' } }]);
    restarted.respond({ id: 'call0010', ok: true, result: 'again' });
    expect(await again).toEqual({ ok: true, result: 'again' });
  });

  it('restarts again once a restart has left the 10-minute window', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    for (let restart = 1; restart <= 4; restart += 1) {
      present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)').exit(1);
      await settle();
      const outcome = call(s.host);
      await settle();
      const started = present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)');
      started.respond({
        id: present(started.requests()[0], 'started.requests()[0]')['id'],
        ok: true,
        result: restart,
      });
      expect(await outcome).toEqual({ ok: true, result: restart });
      s.clock.t += 4 * 60_000;
    }
    expect(s.modulesStarted()).toHaveLength(5);
  });

  it("logs each call refused once the restart budget is spent, one module.failed naming its agent, after the budget's own line (the cleanup review R2-DESIGN-006)", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    for (let restart = 1; restart <= 3; restart += 1) {
      present(s.modulesStarted().at(-1), 'the running container').exit(1);
      await settle();
      const outcome = call(s.host);
      await settle();
      const started = present(s.modulesStarted().at(-1), 'the restarted container');
      started.respond({ id: present(started.requests()[0], 'its request')['id'], ok: true, result: restart });
      expect(await outcome).toEqual({ ok: true, result: restart });
    }
    present(s.modulesStarted().at(-1), 'the last container').exit(1);
    await settle();
    const before = s.logger.entries.length;
    const spent = 'module fixture_tool was restarted 3 times in 10 minutes; launch its agents again';
    expect(await call(s.host)).toEqual({ ok: false, reason: 'module_unavailable', detail: spent, logged: true });
    expect(await call(s.host, { agent: 'hewo-2' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: spent,
      logged: true,
    });
    expect(s.logger.entries.slice(before)).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          module: 'fixture_tool',
          channel: 'a',
          reason: 'module_unavailable',
          error: new Error('restarted 3 times in 10 minutes; its calls fail until its agents are launched again'),
        },
      },
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', spent),
      callFailed('hewo-2', 'fixture_tool', 'lookup', 'module_unavailable', spent),
    ]);
    expect(s.modulesStarted()).toHaveLength(4);
  });

  it('logs each call whose request cannot be written, its container gone before its exit is seen, once: module.failed naming its agent (the cleanup review R2-DESIGN-006)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 'the module container');
    // Its stdin closed and its exit not yet seen: every write returns false.
    module.removed = true;
    const before = s.logger.entries.length;
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'its container had exited',
      logged: true,
    });
    expect(await call(s.host, { agent: 'hewo-2', consequential: true })).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      detail: 'its container had exited',
      logged: true,
    });
    expect(s.logger.entries.slice(before)).toEqual([
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', 'its container had exited'),
      callFailed('hewo-2', 'fixture_tool', 'lookup', 'unknown_outcome', 'its container had exited'),
    ]);
    expect(s.timers.pending()).toBe(0);
  });

  it('logs a call whose container could not be restarted once, module.failed naming its agent (the cleanup review R2-DESIGN-007)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 'the module container');
    module.exit(1);
    await settle();
    // The egress rejects gone: the restart's verify refuses to start the container (R6 (d)).
    s.runtime.egressRules.delete('ashaeh1');
    const before = s.logger.entries.length;
    const refused = 'container isolation failed: egress rule verify: the rejects from ashaeh1 are missing';
    expect(await call(s.host)).toEqual({ ok: false, reason: 'module_unavailable', detail: refused, logged: true });
    expect(s.logger.entries.slice(before)).toEqual([
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', refused),
    ]);
    expect(s.modulesStarted()).toHaveLength(1);
  });

  it("logs a module container's own failure with no call in flight as one module.failed naming its module, channel, container and cause, and no agent (the cleanup review R2-DOCS-014)", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 'the module container');
    module.exit(2);
    await settle();
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([
      containerFailed('fixture_tool', module.spec.name, 'module fixture_tool on a: its container exited with code 2'),
    ]);
  });

  it('answers a call on a channel where the module is not running module_unavailable, starting nothing', async () => {
    const s = setup();
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'module fixture_tool is not running on channel a',
    });
    expect(s.runtime.attached).toEqual([]);
  });
});

describe('agents leaving (R34)', () => {
  it('ends a call that is not consequential at once when its agent leaves, logged abandoned', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const controller = new AbortController();
    const outcome = call(s.host, { abandon: controller.signal });
    await settle();
    controller.abort();
    expect(await outcome).toEqual({ ok: false, reason: 'module_unavailable', detail: 'abandoned', logged: true });
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'abandoned', 'its agent left while the call was in flight'),
    ]);
    expect(s.timers.pending()).toBe(0);
  });

  it('lets a consequential call run on when its agent leaves, for its audit', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const controller = new AbortController();
    const outcome = call(s.host, { abandon: controller.signal, consequential: true });
    await settle();
    controller.abort();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').respond({ id: 'call0001', ok: true, result: 'done' });
    expect(await outcome).toEqual({ ok: true, result: 'done' });
  });

  it("ends a consequential call unknown_outcome when the channel's last agent leaves and the container stops first", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host, { consequential: true });
    await settle();
    await s.host.release('fixture_tool', 'a');
    expect(await outcome).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      detail: 'abandoned: the container was stopped',
      logged: true,
    });
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'abandoned', 'its last agent left while the call was in flight'),
      moduleReleased('fixture_tool'),
    ]);
  });

  it("once stopping, releases nothing one by one (the reclaim removes everything), and once the reclaim begins ends calls in flight with their containers, logging no failure of theirs or the proxy's", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host, { consequential: true });
    await settle();
    s.host.stop();
    await s.host.release('fixture_tool', 'a');
    expect(s.runtime.calls).toEqual(FIRST_ACQUIRE);
    s.host.reclaimBegins();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').exit(137);
    present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    ).exit(137);
    expect(await outcome).toEqual({ ok: false, reason: 'unknown_outcome', detail: 'the daemon stopped', logged: true });
    await settle();
    expect(s.logger.entries).toEqual([EGRESS_READY, moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000')]);
    expect(s.runtime.calls).toEqual(FIRST_ACQUIRE);
    expect(s.timers.pending()).toBe(0);
  });

  it("during the stop's drain, before the reclaim begins, a module's own failure and the proxy's exit are logged with their causes, and the calls in flight end with them (the s2 review R1-DESIGN-052)", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const plain = call(s.host);
    const consequential = call(s.host, { consequential: true });
    await settle();
    s.host.stop();
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    module.stdout('this is not json\n');
    expect(await plain).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'it wrote a line that is not JSON',
      logged: true,
    });
    expect(await consequential).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      detail: 'it wrote a line that is not JSON',
      logged: true,
    });
    present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    ).exit(1);
    await settle();
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([
      containerFailed('fixture_tool', module.spec.name, 'module fixture_tool on a: it wrote a line that is not JSON'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', 'it wrote a line that is not JSON'),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'unknown_outcome', 'it wrote a line that is not JSON'),
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          module: 'egress-proxy',
          reason: 'module_unavailable',
          error: new Error('the egress proxy exited with code 1'),
        },
      },
    ]);
  });
});

describe('a provider (R19)', () => {
  const chat = (host: ModuleHost, onDelta: (d: unknown) => void, abandon = NEVER) =>
    host.provider({
      agent: 'greet-1',
      module: 'fixture_provider',
      channel: 'a',
      tool: 'chat',
      arguments: { model: 'vendor.small-model-v1' },
      onDelta,
      abandon,
    });

  it('hands each delta on in order and keeps the call alive past the first-chunk bound while deltas come', async () => {
    const s = setup([PROVIDER]);
    await s.host.acquire('fixture_provider', 'a');
    const deltas: unknown[] = [];
    const outcome = chat(s.host, (d) => deltas.push(d));
    await settle();
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    module.respond({ id: 'call0001', delta: { part: 'text', text: 'a' } });
    // The first-chunk bound is cancelled by the delta; the idle bound runs from it.
    expect(s.timers.fire(PROVIDER_QUEUE_MS)).toBe(0);
    module.respond({ id: 'call0001', delta: { part: 'text', text: 'b' } });
    // Each delta restarts the idle bound (A32): every bound the host set, in order — the proxy's ready line and its
    // listen, both answered; the first chunk's, cancelled by a; a's idle bound, cancelled by b; and b's, the one live.
    expect(s.timers.live.map((t) => [t.ms, t.cancelled])).toEqual([
      [10_000, true],
      [10_000, true],
      [PROVIDER_QUEUE_MS, true],
      [PROVIDER_IDLE_MS, true],
      [PROVIDER_IDLE_MS, false],
    ]);
    module.respond({
      id: 'call0001',
      ok: true,
      result: { text: 'ab', toolCalls: [] },
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    expect(await outcome).toEqual({
      ok: true,
      result: { text: 'ab', toolCalls: [] },
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    expect(deltas).toEqual([
      { part: 'text', text: 'a' },
      { part: 'text', text: 'b' },
    ]);
    expect(s.timers.pending()).toBe(0);
  });

  it('ends timeout 22,000 ms after the last delta, and at 55,000 ms when no chunk came', async () => {
    const s = setup([PROVIDER]);
    await s.host.acquire('fixture_provider', 'a');
    const idle = chat(s.host, () => undefined);
    await settle();
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    module.respond({ id: 'call0001', delta: { part: 'text', text: 'a' } });
    module.respond({ id: 'call0001', delta: { part: 'text', text: 'b' } });
    // The bound is the last delta's: a's was cancelled by b, so one bound of 22,000 ms is live, b's (after the proxy's
    // two, answered, and the first chunk's, cancelled by a).
    expect(s.timers.live.map((t) => [t.ms, t.cancelled])).toEqual([
      [10_000, true],
      [10_000, true],
      [PROVIDER_QUEUE_MS, true],
      [PROVIDER_IDLE_MS, true],
      [PROVIDER_IDLE_MS, false],
    ]);
    expect(s.timers.fire(PROVIDER_IDLE_MS)).toBe(1);
    expect(await idle).toEqual({
      ok: false,
      reason: 'timeout',
      detail: `no chunk within ${String(PROVIDER_IDLE_MS)} ms`,
      logged: true,
    });
    const silent = chat(s.host, () => undefined);
    await settle();
    expect(s.timers.fire(PROVIDER_QUEUE_MS)).toBe(1);
    expect(await silent).toEqual({
      ok: false,
      reason: 'timeout',
      detail: `no first chunk within ${String(PROVIDER_QUEUE_MS)} ms`,
      logged: true,
    });
    // Each logged once by the host, naming the agent whose chat it was (the cleanup review R2-DESIGN-007).
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([
      callFailed('greet-1', 'fixture_provider', 'chat', 'timeout', 'no chunk within 22000 ms'),
      callFailed('greet-1', 'fixture_provider', 'chat', 'timeout', 'no first chunk within 55000 ms'),
    ]);
  });

  it("answers a provider's failures with ModelFailureReasons: unavailable when it is not running, and on exit", async () => {
    const s = setup([PROVIDER]);
    expect(await chat(s.host, () => undefined)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'module fixture_provider is not running on channel a',
    });
    await s.host.acquire('fixture_provider', 'a');
    const outcome = chat(s.host, () => undefined);
    await settle();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').respond({
      id: 'call0001',
      ok: false,
      reason: 'module_unavailable',
      logged: true,
    });
    // module_unavailable is a tool's reason, not a provider's: the module broke the contract.
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'it answered call0001 with neither {ok: true, result} nor {ok: false, reason} from its closed set',
      logged: true,
    });
  });

  it("passes a provider's insufficient_resources on as itself, with its detail (resource-scheduler R10, A10; the review of 6db51e04, R1-SEM-005)", async () => {
    const s = setup([PROVIDER]);
    await s.host.acquire('fixture_provider', 'a');
    const outcome = chat(s.host, () => undefined);
    await settle();
    const detail =
      "insufficient resources: demo-model needs 41 GiB and 5.0 GiB is free (168 GiB less the system's 4, colima's 64; 73.0 GiB measured available)";
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').respond({
      id: 'call0001',
      ok: false,
      reason: 'insufficient_resources',
      detail,
    });
    expect(await outcome).toEqual({ ok: false, reason: 'insufficient_resources', detail });
  });

  it("refuses a delta for a tool call: only a provider's chat streams", async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const outcome = call(s.host);
    await settle();
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').respond({
      id: 'call0001',
      delta: { part: 'text', text: 'a' },
    });
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: "it streamed a delta for a call that does not stream: only a provider's chat does",
      logged: true,
    });
  });

  it("fails the module, logged once per event, on a delta for a provider's embed, which is given no onDelta: an embed does not stream (R34)", async () => {
    const s = setup([PROVIDER]);
    await s.host.acquire('fixture_provider', 'a');
    const outcome = s.host.provider({
      agent: 'greet-1',
      module: 'fixture_provider',
      channel: 'a',
      tool: 'embed',
      arguments: { model: 'vendor.embed-v1', texts: ['a'], purpose: 'query' },
      abandon: NEVER,
    });
    await settle();
    const module = present(s.modulesStarted()[0], 's.modulesStarted()[0]');
    const before = s.logger.entries.length;
    module.respond({ id: 'call0001', delta: { part: 'text', text: 'a' } });
    const detail = "it streamed a delta for a call that does not stream: only a provider's chat does";
    expect(await outcome).toEqual({ ok: false, reason: 'module_unavailable', detail, logged: true });
    expect(s.logger.entries.slice(before)).toEqual([
      containerFailed(
        'fixture_provider',
        module.spec.name,
        "module fixture_provider on a: it streamed a delta for a call that does not stream: only a provider's chat does",
      ),
      callFailed('greet-1', 'fixture_provider', 'embed', 'module_unavailable', detail),
    ]);
    expect(module.removed).toBe(true);
  });
});

describe("the egress proxy's records", () => {
  it('re-logs each through the facade at its level: a connection info, a refusal warn, a failure inside a connection error (lint-format R11)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    const before = s.logger.entries.length;
    proxy.stderr(
      '{"event":"egress.connection","module":"fixture","host":"api.search.example","address":"203.0.113.7","durationMs":42,"bytesUp":310,"bytesDown":5120,"outcome":"closed"}',
    );
    proxy.stderr('{"event":"egress.refused","module":"fixture","host":"evil.test","rule":"not_allowed"}');
    proxy.stderr('{"event":"egress.handle_failed","module":"fixture","host":"","detail":"dial exploded"}');
    proxy.stderr('{"event":"something.else","n":1}');
    expect(s.logger.entries.slice(before)).toEqual([
      {
        level: 'info',
        event: 'egress.connection',
        fields: {
          module: 'fixture',
          host: 'api.search.example',
          address: '203.0.113.7',
          durationMs: 42,
          bytesUp: 310,
          bytesDown: 5120,
          outcome: 'closed',
        },
      },
      {
        level: 'warn',
        event: 'egress.refused',
        fields: { module: 'fixture', host: 'evil.test', rule: 'not_allowed' },
      },
      {
        level: 'error',
        event: 'egress.handle_failed',
        fields: { module: 'fixture', host: '', error: new Error('dial exploded') },
      },
      {
        level: 'info',
        event: 'module.record',
        fields: { module: 'egress-proxy', record: { event: 'something.else', n: 1 } },
      },
    ]);
  });
});

describe('the egress proxy exiting (review of 2026-10-02)', () => {
  it('sets the proxy up again on the next call — its old container and network removed first — and the call goes through', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    proxy.exit(1);
    await settle();
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      proxyFailed('the egress proxy exited with code 1'),
    ]);
    present(s.modulesStarted()[0], 's.modulesStarted()[0]').exit(1);
    await settle();
    // Nothing is set up again until a call needs it.
    expect(s.runtime.calls).toEqual(FIRST_ACQUIRE);
    const outcome = call(s.host);
    await settle();
    await settle();
    const next = present(s.modulesStarted().at(-1), 's.modulesStarted().at(-1)');
    next.respond({ id: present(next.requests()[0], 'next.requests()[0]')['id'], ok: true, result: 'again' });
    expect(await outcome).toEqual({ ok: true, result: 'again' });
    expect(s.runtime.attached.filter((c) => c.spec.labels['asha.role'] === 'egress-proxy')).toHaveLength(2);
    // The old proxy's container and its network removed before either is made again, then the new proxy connected
    // to the module's network and told to listen there, and the module's container started anew.
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE,
      ...EGRESS_AGAIN,
      'connectNetwork asha-m-h1-fixture_tool-a asha-egress-h1 asha-egress',
      'verifyEgressRules ashaeh1',
      'runAttached asha-mod-fixture_tool-a-call0001 asha-module-fixture_tool:t asha-m-h1-fixture_tool-a',
    ]);
    expect(proxyOf(s).requests()).toEqual([{ op: 'listen', address: '10.99.1.2', module: 'fixture_tool', hosts: [] }]);
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      proxyFailed('the egress proxy exited with code 1'),
      containerFailed(
        'fixture_tool',
        'asha-mod-fixture_tool-a-call0000',
        'module fixture_tool on a: its container exited with code 1',
      ),
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0001'),
    ]);
  });
});

describe("each module network's bridge named under asha (D53: the sandbox suite reached the VM's sshd at the bridge's gateway)", () => {
  it('names the bridge asham + 10 hex of sha256(home, module, channel): fixed per slot, distinct across slots and homes', async () => {
    // Each name worked out by hand from D53's formula: `printf 'h1\0fixture_tool\0a' | shasum -a 256` begins
    // dc0ea11747, `printf 'h1\0fixture_tool\0b' | …` c59afbf31a, and `printf 'h2\0fixture_tool\0a' | …` 5177313503.
    const bridges = (s: ReturnType<typeof setup>) =>
      [...s.runtime.networks.values()].filter((n) => n.internal).map((n) => [n.name, n.bridge]);
    const h1 = setup();
    await h1.host.acquire('fixture_tool', 'a');
    await h1.host.acquire('fixture_tool', 'b');
    expect(bridges(h1)).toEqual([
      ['asha-m-h1-fixture_tool-a', 'ashamdc0ea11747'],
      ['asha-m-h1-fixture_tool-b', 'ashamc59afbf31a'],
    ]);
    // Another home's daemon on the same VM: the same module on the same channel gets a bridge of its own.
    const h2 = setup([TOOL], undefined, 'h2');
    await h2.host.acquire('fixture_tool', 'a');
    expect(bridges(h2)).toEqual([['asha-m-h2-fixture_tool-a', 'asham5177313503']]);
  });
});

describe('the egress proxy starting (the gate at 360ac36: "No such container: asha-egress-…")', () => {
  it('connects no module network to the proxy before its program says ready, then listens and starts the module', async () => {
    const s = setup();
    s.runtime.proxyStart = 'manual';
    let done = false;
    const acquired = s.host.acquire('fixture_tool', 'a').then(() => (done = true));
    await settle();
    await settle();
    // The proxy run, and nothing after it: no module network made, nothing connected.
    expect(s.runtime.calls).toEqual(FIRST_ACQUIRE.slice(0, 5));
    expect(done).toBe(false);
    present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    ).ready();
    await acquired;
    expect(s.runtime.calls).toEqual(FIRST_ACQUIRE);
    expect(s.modulesStarted()).toHaveLength(1);
    expect(s.logger.entries).toEqual([EGRESS_READY, moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000')]);
  });

  it('fails the acquire when the proxy never says ready within 10,000 ms, removes its container and network, and sets it up anew next time', async () => {
    const s = setup();
    s.runtime.proxyStart = 'never';
    const failing = s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
    await settle();
    await settle();
    expect(s.runtime.calls.filter((c) => c === 'removeNetwork asha-egress-h1')).toEqual([]);
    expect(s.timers.live.filter((t) => !t.cancelled).map((t) => t.ms)).toEqual([10_000]);
    expect(s.timers.fire(10_000)).toBe(1);
    const error = await failing;
    const notReady = 'the egress proxy did not start: no ready line within 10000 ms';
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect(error).toEqual(new ModuleUnavailable('fixture_tool', notReady, { cause: new Error(notReady) }));
    // The proxy's container and network removed; the module's network, never made, removed by the acquire's
    // teardown (as `docker network rm` of one not found succeeds).
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE.slice(0, 5),
      'removeAttached asha-egress-h1',
      'removeNetwork asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    expect(s.runtime.networks.has('asha-egress-h1')).toBe(false);
    expect(s.modulesStarted()).toEqual([]);
    // One failure record, the setup's; the proxy's own exit, caused by that removal, is not a second.
    await settle();
    expect(s.logger.entries).toEqual([proxyFailed(notReady), moduleReleased('fixture_tool')]);
    s.runtime.proxyStart = 'auto';
    await s.host.acquire('fixture_tool', 'a');
    // Set up anew: the engine, read once and kept, not asked again.
    expect(s.runtime.calls.slice(8)).toEqual(FIRST_ACQUIRE.slice(1));
    expect(s.modulesStarted()).toHaveLength(1);
    expect(s.logger.entries.slice(2)).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
    ]);
  });

  it('removes the egress network when a later step of its setup fails (the proxy image), so the next acquire can create it', async () => {
    let failures = 1;
    const s = setup([TOOL], (name) => {
      if (failures-- > 0) return Promise.reject(new Error('docker build failed: no space left on device'));
      return Promise.resolve({ tag: `asha-harness-${name}:t`, built: false });
    });
    const error = await s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
    const noSpace = 'docker build failed: no space left on device';
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect(error).toEqual(new ModuleUnavailable('fixture_tool', noSpace, { cause: new Error(noSpace) }));
    expect(s.runtime.networks.has('asha-egress-h1')).toBe(false);
    // Nothing run: the egress network removed, and the module's, never made, by the acquire's teardown.
    expect(s.runtime.calls).toEqual([
      'engineVersion',
      'createNetwork asha-egress-h1',
      'installEgressRules ashaeh1',
      'removeNetwork asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    expect(s.logger.entries).toEqual([proxyFailed(noSpace), moduleReleased('fixture_tool')]);
    await s.host.acquire('fixture_tool', 'a');
    expect(s.runtime.calls.slice(5)).toEqual(FIRST_ACQUIRE.slice(1));
    expect(s.modulesStarted()).toHaveLength(1);
    expect(s.logger.entries.slice(2)).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
    ]);
  });

  it('a proxy that exits before its ready line fails the acquire with its exit, its container and network removed, and the next acquire starts it again', async () => {
    const s = setup();
    s.runtime.proxyStart = 'manual';
    const failing = s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
    await settle();
    await settle();
    present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    ).exit(125);
    const error = await failing;
    const exited = 'the egress proxy did not start: it exited with code 125';
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect(error).toEqual(new ModuleUnavailable('fixture_tool', exited, { cause: new Error(exited) }));
    expect(s.runtime.networks.has('asha-egress-h1')).toBe(false);
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE.slice(0, 5),
      'removeAttached asha-egress-h1',
      'removeNetwork asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    // Reported once, by the setup: proxyExited does not report the exit again.
    await settle();
    expect(s.logger.entries).toEqual([proxyFailed(exited), moduleReleased('fixture_tool')]);
    s.runtime.proxyStart = 'auto';
    const before = s.runtime.calls.length;
    await s.host.acquire('fixture_tool', 'a');
    expect(s.runtime.attached.filter((c) => c.spec.labels['asha.role'] === 'egress-proxy')).toHaveLength(2);
    // Its container and network already removed by the failed setup: the next makes them anew, removing nothing.
    expect(s.runtime.calls.slice(before)).toEqual(FIRST_ACQUIRE.slice(1));
    expect(s.modulesStarted()).toHaveLength(1);
  });
});

describe('an acquire while the last release is still tearing down (review of 2026-10-02, B-10)', () => {
  it('waits for the old network to be removed, then creates it again and starts a new container', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    let open!: () => void;
    s.runtime.removeNetworkGate = new Promise<void>((resolve) => (open = resolve));
    const released = s.host.release('fixture_tool', 'a');
    await settle();
    const acquired = s.host.acquire('fixture_tool', 'a');
    await settle();
    // The teardown at its network's removal, held; the acquire waits behind it, making nothing.
    const teardown = [
      'removeAttached asha-mod-fixture_tool-a-call0000',
      'disconnectNetwork asha-m-h1-fixture_tool-a asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ];
    expect(s.runtime.calls).toEqual([...FIRST_ACQUIRE, ...teardown]);
    s.runtime.removeNetworkGate = undefined;
    open();
    await released;
    await acquired;
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE,
      ...teardown,
      'createNetwork asha-m-h1-fixture_tool-a internal',
      'connectNetwork asha-m-h1-fixture_tool-a asha-egress-h1 asha-egress',
      'verifyEgressRules ashaeh1',
      'runAttached asha-mod-fixture_tool-a-call0001 asha-module-fixture_tool:t asha-m-h1-fixture_tool-a',
    ]);
    expect(s.runtime.networks.has('asha-m-h1-fixture_tool-a')).toBe(true);
    expect(s.modulesStarted()).toHaveLength(2);
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      moduleReleased('fixture_tool'),
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0001'),
    ]);
  });
});

/** The proxy now running: the last one started. */
function proxyOf(s: ReturnType<typeof setup>) {
  return present(
    s.runtime.attached.filter((c) => c.spec.labels['asha.role'] === 'egress-proxy').at(-1),
    'the egress proxy container',
  );
}

/** Scripts every proxy to answer a listen `failed` while `refuse()` says so, and every other order as the fake does. */
function refuseListens(s: ReturnType<typeof setup>, refuse: () => boolean): void {
  s.runtime.onAttached = (c) => {
    if (c.spec.labels['asha.role'] !== 'egress-proxy') return;
    c.onLine = (line) => {
      const order = JSON.parse(line) as { op: string; address: string };
      queueMicrotask(() => {
        if (order.op === 'listen' && refuse())
          c.respond({ op: 'failed', address: order.address, detail: 'listen EADDRNOTAVAIL' });
        else c.respond({ op: order.op === 'listen' ? 'listening' : 'closed', address: order.address });
      });
    };
  };
}

/** The proxy's connections to fixture_tool's network on a, and its disconnections from it, in order. */
const connections = (s: ReturnType<typeof setup>): string[] =>
  s.runtime.calls.filter((c) => /^(dis)?connectNetwork asha-m-h1-fixture_tool-a /.test(c));

const CONNECT = 'connectNetwork asha-m-h1-fixture_tool-a asha-egress-h1 asha-egress';
const DISCONNECT = 'disconnectNetwork asha-m-h1-fixture_tool-a asha-egress-h1';
const NOT_LISTENING = 'the egress proxy did not listen on asha-m-h1-fixture_tool-a: listen EADDRNOTAVAIL';

describe('a listen the proxy refuses (the cleanup review R2-DESIGN-008: the proxy stayed connected, so the network could not be removed and the (module, channel) stayed broken until a reclaim)', () => {
  it('disconnects the proxy before the acquire fails, so the teardown removes the network and the next acquire connects anew', async () => {
    const s = setup();
    let refuse = true;
    refuseListens(s, () => refuse);
    const error = await s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
    expect(error).toEqual(new ModuleUnavailable('fixture_tool', NOT_LISTENING));
    refuse = false;
    await s.host.acquire('fixture_tool', 'a');
    const module = present(s.modulesStarted()[0], 'the module container');
    expect(s.runtime.calls.filter((c) => c.includes('asha-m-h1-fixture_tool-a'))).toEqual([
      'createNetwork asha-m-h1-fixture_tool-a internal',
      CONNECT,
      DISCONNECT,
      'removeNetwork asha-m-h1-fixture_tool-a',
      'createNetwork asha-m-h1-fixture_tool-a internal',
      CONNECT,
      `runAttached ${module.spec.name} asha-module-fixture_tool:t asha-m-h1-fixture_tool-a`,
    ]);
    expect(s.logger.events('error')).toEqual([]);
  });

  it("disconnects the proxy after a listen it refused during a restart, that call's failure logged naming its agent; the next call's restart connects and listens anew", async () => {
    const s = setup();
    let refuse = false;
    refuseListens(s, () => refuse);
    await s.host.acquire('fixture_tool', 'a');
    // The proxy exits, then the module: the next call sets the proxy up again and listens on the network anew.
    proxyOf(s).exit(1);
    await settle();
    present(s.modulesStarted()[0], 'the module container').exit(1);
    await settle();
    refuse = true;
    const before = s.logger.entries.length;
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `module fixture_tool is unavailable: ${NOT_LISTENING}`,
      logged: true,
    });
    expect(s.logger.entries.slice(before).filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          agent: 'hewo-1',
          channel: 'a',
          module: 'fixture_tool',
          tool: 'lookup',
          reason: 'module_unavailable',
          error: new ModuleUnavailable('fixture_tool', NOT_LISTENING),
        },
      },
    ]);
    refuse = false;
    const next = call(s.host, { agent: 'hewo-2' });
    await settle();
    const restarted = present(s.modulesStarted()[1], 'the restarted container');
    restarted.respond({ id: present(restarted.requests()[0], 'its request')['id'], ok: true, result: 'again' });
    expect(await next).toEqual({ ok: true, result: 'again' });
    // The acquire's, on the first proxy; the refused restart's, on the second, and its disconnection; the next's.
    expect(connections(s)).toEqual([CONNECT, CONNECT, DISCONNECT, CONNECT]);
  });

  it('logs a disconnection that fails after a refused listen, keeps the connection, and disconnects it at the teardown though nothing listens', async () => {
    const s = setup();
    let refuse = false;
    refuseListens(s, () => refuse);
    await s.host.acquire('fixture_tool', 'a');
    proxyOf(s).exit(1);
    await settle();
    present(s.modulesStarted()[0], 'the module container').exit(1);
    await settle();
    refuse = true;
    const disconnect = s.runtime.disconnectNetwork.bind(s.runtime);
    let failures = 1;
    s.runtime.disconnectNetwork = (network: string, container: string): Promise<void> => {
      if (failures-- <= 0) return disconnect(network, container);
      s.runtime.calls.push(`disconnectNetwork ${network} ${container} refused`);
      return Promise.reject(new Error('docker network disconnect failed: busy'));
    };
    const before = s.logger.entries.length;
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `module fixture_tool is unavailable: ${NOT_LISTENING}`,
      logged: true,
    });
    expect(s.logger.entries.slice(before).filter((e) => e.level === 'error')).toEqual([
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          module: 'fixture_tool',
          channel: 'a',
          reason: 'module_unavailable',
          error: new Error(
            'the egress proxy did not listen on asha-m-h1-fixture_tool-a, and could not be disconnected from it',
            {
              cause: new Error('docker network disconnect failed: busy'),
            },
          ),
        },
      },
      {
        level: 'error',
        event: 'module.failed',
        fields: {
          agent: 'hewo-1',
          channel: 'a',
          module: 'fixture_tool',
          tool: 'lookup',
          reason: 'module_unavailable',
          error: new ModuleUnavailable('fixture_tool', NOT_LISTENING),
        },
      },
    ]);
    await s.host.release('fixture_tool', 'a');
    // No listener to close; the connection the refused listen left is disconnected, then the network removed.
    expect(
      proxyOf(s)
        .requests()
        .map((r) => r['op']),
    ).toEqual(['listen']);
    expect(s.runtime.calls.filter((c) => c.includes('asha-m-h1-fixture_tool-a')).slice(-4)).toEqual([
      CONNECT,
      `${DISCONNECT} refused`,
      DISCONNECT,
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    expect(s.runtime.networks.has('asha-m-h1-fixture_tool-a')).toBe(false);
    expect(s.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'module.released',
      fields: { module: 'fixture_tool', channel: 'a' },
    });
  });

  it('reuses the connection a failed disconnection kept at the next listen to the same proxy, never connecting it twice', async () => {
    const s = setup();
    let refuse = false;
    refuseListens(s, () => refuse);
    await s.host.acquire('fixture_tool', 'a');
    proxyOf(s).exit(1);
    await settle();
    present(s.modulesStarted()[0], 'the module container').exit(1);
    await settle();
    refuse = true;
    s.runtime.disconnectNetwork = (network: string, container: string): Promise<void> => {
      s.runtime.calls.push(`disconnectNetwork ${network} ${container} refused`);
      return Promise.reject(new Error('docker network disconnect failed: busy'));
    };
    expect(await call(s.host)).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: `module fixture_tool is unavailable: ${NOT_LISTENING}`,
      logged: true,
    });
    refuse = false;
    const next = call(s.host, { agent: 'hewo-2' });
    await settle();
    const restarted = present(s.modulesStarted()[1], 'the restarted container');
    restarted.respond({ id: present(restarted.requests()[0], 'its request')['id'], ok: true, result: 'again' });
    expect(await next).toEqual({ ok: true, result: 'again' });
    expect(connections(s)).toEqual([CONNECT, CONNECT, `${DISCONNECT} refused`]);
    // Both listens on the second proxy went to the one address it was given there.
    expect(proxyOf(s).requests()).toEqual([
      { op: 'listen', address: '10.99.1.2', module: 'fixture_tool', hosts: [] },
      { op: 'listen', address: '10.99.1.2', module: 'fixture_tool', hosts: [] },
    ]);
  });
});

describe('a release while a restart is in flight (the cleanup review R2-DESIGN-009: the restart ran its container on the released slot, left running)', () => {
  it('waits the restart out, then removes the container it ran, ends the call that began it abandoned naming its agent, and removes the network last', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    present(s.modulesStarted()[0], 'the first container').exit(1);
    await settle();
    // The restart's verify of the egress rules held, as a docker exec takes its time.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const verify = s.runtime.verifyEgressRules.bind(s.runtime);
    s.runtime.verifyEgressRules = async (bridge: string): Promise<void> => {
      await gate;
      return verify(bridge);
    };
    const outcome = call(s.host);
    await settle();
    let released = false;
    const releasing = s.host.release('fixture_tool', 'a').then(() => (released = true));
    await settle();
    expect(released).toBe(false);
    expect(s.runtime.calls.filter((c) => c.startsWith('removeNetwork asha-m-'))).toEqual([]);
    open();
    await releasing;
    await settle();
    const second = present(s.modulesStarted()[1], 'the restarted container');
    expect(second.removed).toBe(true);
    expect(
      s.runtime.calls.filter(
        (c) =>
          c.startsWith(`runAttached ${second.spec.name}`) ||
          c === `removeAttached ${second.spec.name}` ||
          c.includes('Network asha-m-'),
      ),
    ).toEqual([
      'createNetwork asha-m-h1-fixture_tool-a internal',
      CONNECT,
      `runAttached ${second.spec.name} asha-module-fixture_tool:t asha-m-h1-fixture_tool-a`,
      `removeAttached ${second.spec.name}`,
      DISCONNECT,
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'abandoned: the container was stopped',
      logged: true,
    });
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([
      containerFailed(
        'fixture_tool',
        present(s.modulesStarted()[0], 'the first container').spec.name,
        'module fixture_tool on a: its container exited with code 1',
      ),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'abandoned', 'its last agent left while the call was in flight'),
    ]);
    expect(s.timers.pending()).toBe(0);
  });

  it('waits out a restart that then fails, its call logged once naming its agent, and still removes the network', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    present(s.modulesStarted()[0], 'the first container').exit(1);
    await settle();
    // The restart's verify held, then refused: the egress rejects are missing (R6 (d)).
    let refuse!: () => void;
    const gate = new Promise<void>((resolve) => (refuse = resolve));
    const verify = s.runtime.verifyEgressRules.bind(s.runtime);
    s.runtime.verifyEgressRules = async (bridge: string): Promise<void> => {
      await gate;
      s.runtime.egressRules.delete(bridge);
      return verify(bridge);
    };
    const outcome = call(s.host);
    await settle();
    let released = false;
    const releasing = s.host.release('fixture_tool', 'a').then(() => (released = true));
    await settle();
    expect(released).toBe(false);
    refuse();
    await releasing;
    const refused = 'container isolation failed: egress rule verify: the rejects from ashaeh1 are missing';
    expect(await outcome).toEqual({ ok: false, reason: 'module_unavailable', detail: refused, logged: true });
    expect(s.modulesStarted()).toHaveLength(1);
    expect(s.runtime.calls.filter((c) => c.includes('Network asha-m-'))).toEqual([
      'createNetwork asha-m-h1-fixture_tool-a internal',
      CONNECT,
      DISCONNECT,
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([
      containerFailed(
        'fixture_tool',
        present(s.modulesStarted()[0], 'the first container').spec.name,
        'module fixture_tool on a: its container exited with code 1',
      ),
      callFailed('hewo-1', 'fixture_tool', 'lookup', 'module_unavailable', refused),
    ]);
    expect(s.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'module.released',
      fields: { module: 'fixture_tool', channel: 'a' },
    });
  });
});

describe("a plugin slot's listen after the proxy restarted (the pluginSlot race, found by the R2 host fixer: as R2-DESIGN-009's restart, a release did not wait it out, and two calls at once each connected the proxy)", () => {
  const CLI = installed(pluginManifest());
  const NETWORK = 'asha-m-h1-fixture_cli-a';
  const CLI_CONNECT = `connectNetwork ${NETWORK} asha-egress-h1 asha-egress`;
  const CLI_DISCONNECT = `disconnectNetwork ${NETWORK} asha-egress-h1`;
  const SLOT = {
    network: NETWORK,
    image: 'asha-plugin-fixture_cli:t',
    secrets: { PIPELINE_KEY: fixtureSecret('PIPELINE_KEY') },
  };
  const LISTEN = { op: 'listen', address: '10.99.1.2', module: 'fixture_cli', hosts: ['api.pipeline.example'] };
  const PROXY_EXITED = {
    level: 'error',
    event: 'module.failed',
    fields: {
      module: 'egress-proxy',
      reason: 'module_unavailable',
      error: new Error('the egress proxy exited with code 1'),
    },
  };

  it('a release waits out the listen in flight, then closes that listener, disconnects the proxy and removes the network', async () => {
    const s = setup([CLI]);
    await s.host.acquire('fixture_cli', 'a');
    proxyOf(s).exit(1);
    await settle();
    // The new proxy's connection to the plugin's network held, as a docker network connect takes its time.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const connect = s.runtime.connectNetwork.bind(s.runtime);
    s.runtime.connectNetwork = async (network: string, container: string, alias: string): Promise<string> => {
      await gate;
      return connect(network, container, alias);
    };
    const slot = s.host.pluginSlot('fixture_cli', 'a');
    await settle();
    let released = false;
    const releasing = s.host.release('fixture_cli', 'a').then(() => (released = true));
    await settle();
    expect(released).toBe(false);
    expect(s.runtime.calls.filter((c) => c.includes(NETWORK))).toEqual([
      `createNetwork ${NETWORK} internal`,
      CLI_CONNECT,
    ]);
    open();
    await releasing;
    expect(await slot).toEqual(SLOT);
    expect(s.runtime.calls.filter((c) => c.includes(NETWORK))).toEqual([
      `createNetwork ${NETWORK} internal`,
      CLI_CONNECT,
      CLI_CONNECT,
      CLI_DISCONNECT,
      `removeNetwork ${NETWORK}`,
    ]);
    expect(proxyOf(s).requests()).toEqual([LISTEN, { op: 'close', address: '10.99.1.2' }]);
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([PROXY_EXITED]);
    expect(s.logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'module.released',
      fields: { module: 'fixture_cli', channel: 'a' },
    });
    expect(s.timers.pending()).toBe(0);
  });

  it('two calls at once connect the proxy to the network once and listen once, and both get the slot; a later call connects nothing more', async () => {
    const s = setup([CLI]);
    await s.host.acquire('fixture_cli', 'a');
    proxyOf(s).exit(1);
    await settle();
    expect(await Promise.all([s.host.pluginSlot('fixture_cli', 'a'), s.host.pluginSlot('fixture_cli', 'a')])).toEqual([
      SLOT,
      SLOT,
    ]);
    expect(await s.host.pluginSlot('fixture_cli', 'a')).toEqual(SLOT);
    expect(s.runtime.calls.filter((c) => c.includes(NETWORK))).toEqual([
      `createNetwork ${NETWORK} internal`,
      CLI_CONNECT,
      CLI_CONNECT,
    ]);
    expect(proxyOf(s).requests()).toEqual([LISTEN]);
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([PROXY_EXITED]);
    expect(s.timers.pending()).toBe(0);
  });

  it('a listen the proxy refuses fails both calls that awaited it, disconnected once; the next call connects and listens anew', async () => {
    const s = setup([CLI]);
    let refuse = false;
    refuseListens(s, () => refuse);
    await s.host.acquire('fixture_cli', 'a');
    proxyOf(s).exit(1);
    await settle();
    refuse = true;
    const refused = new ModuleUnavailable(
      'fixture_cli',
      `the egress proxy did not listen on ${NETWORK}: listen EADDRNOTAVAIL`,
    );
    expect(
      await Promise.all(
        [s.host.pluginSlot('fixture_cli', 'a'), s.host.pluginSlot('fixture_cli', 'a')].map((p) =>
          p.catch((e: unknown) => e),
        ),
      ),
    ).toEqual([refused, refused]);
    refuse = false;
    expect(await s.host.pluginSlot('fixture_cli', 'a')).toEqual(SLOT);
    expect(s.runtime.calls.filter((c) => c.includes(NETWORK))).toEqual([
      `createNetwork ${NETWORK} internal`,
      CLI_CONNECT,
      CLI_CONNECT,
      CLI_DISCONNECT,
      CLI_CONNECT,
    ]);
    expect(proxyOf(s).requests()).toEqual([LISTEN, { ...LISTEN, address: '10.99.2.2' }]);
    expect(s.logger.entries.filter((e) => e.level === 'error')).toEqual([PROXY_EXITED]);
    expect(s.timers.pending()).toBe(0);
  });
});

describe('the engine version unread (review of 2026-10-02, B-21)', () => {
  it('fails that acquire, and asks again at the next, which goes on', async () => {
    const s = setup();
    s.runtime.engineFailures = 1;
    const error = await s.host.acquire('fixture_tool', 'a').catch((e: unknown) => e);
    const unread = 'docker version failed: Cannot connect to the Docker daemon';
    expect(error).toBeInstanceOf(ModuleUnavailable);
    expect(error).toEqual(new ModuleUnavailable('fixture_tool', unread, { cause: new Error(unread) }));
    await settle();
    expect(s.runtime.calls).toEqual(['engineVersion', 'removeNetwork asha-m-h1-fixture_tool-a']);
    await s.host.acquire('fixture_tool', 'a');
    expect(s.runtime.calls.slice(2)).toEqual(FIRST_ACQUIRE);
    expect(s.modulesStarted()).toHaveLength(1);
  });
});

describe('small surfaces of the host (the s2 review R1-COVERAGE-008)', () => {
  it('module(id) answers the installed module or undefined (the s2 review R1-COVERAGE-008)', () => {
    const s = setup([TOOL, installed(pluginManifest())]);
    expect(s.host.module('fixture_tool')?.manifest.id).toBe('fixture_tool');
    expect(s.host.module('nothing-named-this')).toBeUndefined();
  });

  it("an answer without an id, and one nested deeper than redaction's bound, fail the module naming it, and the call it answered with it, module_unavailable at once (the s2 review R1-COVERAGE-008; the cleanup review R2-SEM-018: the answered call was left to its own bound, and ended timeout)", async () => {
    const s = setup([SEARCH]);
    // A deep answer to two calls in flight: the second's redaction trips the bound. The calls' ids share the
    // newId counter with the container names, so they are the second and third draws.
    await s.host.acquire('fixture_search', 'a');
    let deep = '1';
    for (let i = 0; i < 2_000; i += 1) deep = `{"a":${deep}}`;
    const first = call(s.host, { module: 'fixture_search', tool: 'search', arguments: { query: 'x' } });
    const deepCall = call(s.host, { module: 'fixture_search', tool: 'search', arguments: { query: 'y' } });
    await settle();
    const module = present(s.modulesStarted()[0], 'the module container');
    expect(module.requests()).toEqual([
      { id: 'call0001', tool: 'search', arguments: { query: 'x' } },
      { id: 'call0002', tool: 'search', arguments: { query: 'y' } },
    ]);
    module.respond({ id: 'call0001', ok: true, result: 1 });
    module.respond({ id: 'call0002', ok: true, result: JSON.parse(deep) as unknown });
    // The deep answer is a line that is not a valid response (R34): the container removed, and the call it answered
    // ended with every other call in flight, its bound cancelled — no timer left to end it later as a timeout.
    expect(s.timers.pending()).toBe(0);
    expect(module.removed).toBe(true);
    expect(await first).toEqual({ ok: true, result: 1 });
    const nested = "it answered with a value nested deeper than redaction's bound";
    expect(await deepCall).toEqual({ ok: false, reason: 'module_unavailable', detail: nested, logged: true });
    // An answer line whose JSON is an array on a fresh slot: not an {id, …} answer.
    await s.host.acquire('fixture_search', 'b');
    const second = call(s.host, { module: 'fixture_search', channel: 'b', tool: 'search', arguments: { query: 'z' } });
    await settle();
    const moduleB = present(s.modulesStarted()[1], 'the module container of b');
    moduleB.stdout('[1,2,3]\n');
    const notAnAnswer = 'it wrote a line that is not an answer {id, …}';
    expect(await second).toEqual({ ok: false, reason: 'module_unavailable', detail: notAnAnswer, logged: true });
    expect(moduleB.removed).toBe(true);
    expect(s.timers.pending()).toBe(0);
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_search', 'asha-mod-fixture_search-a-call0000'),
      containerFailed('fixture_search', 'asha-mod-fixture_search-a-call0000', `module fixture_search on a: ${nested}`),
      callFailed('hewo-1', 'fixture_search', 'search', 'module_unavailable', nested),
      moduleStarted('fixture_search', 'asha-mod-fixture_search-b-call0003', 'b'),
      containerFailed(
        'fixture_search',
        'asha-mod-fixture_search-b-call0003',
        `module fixture_search on b: ${notAnAnswer}`,
        'b',
      ),
      callFailed('hewo-1', 'fixture_search', 'search', 'module_unavailable', notAnAnswer, 'b'),
    ]);
  });

  it('a garbage proxy answer, a plain proxy line, an order write to a removed proxy, and a release beside them each land where they should (the s2 review R1-COVERAGE-008)', async () => {
    const s = setup();
    await s.host.acquire('fixture_tool', 'a');
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    const before = s.logger.entries.length;
    // A garbage line on the proxy's stdout: egress.answer_invalid, with JSON.parse's own error (V8's message).
    proxy.stdout('not json at all\n');
    await settle();
    expect(s.logger.entries.slice(before)).toEqual([
      {
        level: 'error',
        event: 'egress.answer_invalid',
        fields: { error: new SyntaxError('Unexpected token \'o\', "not json at all" is not valid JSON') },
      },
    ]);
    // A plain line on its stderr: re-logged as the proxy's stderr.
    proxy.stderr('node: warning: something');
    await settle();
    expect(s.logger.entries.slice(before + 1)).toEqual([
      { level: 'info', event: 'module.stderr', fields: { module: 'egress-proxy', line: 'node: warning: something' } },
    ]);
    // An order written to a removed proxy: its write returns false, the order resolves 'the proxy has exited', a
    // failed release logged with it (R1-DESIGN-056), and the release takes the container, the connection and the
    // network down regardless.
    proxy.removed = true;
    await expect(s.host.release('fixture_tool', 'a')).resolves.toBeUndefined();
    expect(s.runtime.calls).toEqual([
      ...FIRST_ACQUIRE,
      'removeAttached asha-mod-fixture_tool-a-call0000',
      'disconnectNetwork asha-m-h1-fixture_tool-a asha-egress-h1',
      'removeNetwork asha-m-h1-fixture_tool-a',
    ]);
    // Nothing was written to the removed proxy: its only orders are the listen.
    expect(proxy.requests()).toEqual([{ op: 'listen', address: '10.99.0.2', module: 'fixture_tool', hosts: [] }]);
    expect(s.logger.entries.slice(before + 2)).toEqual([
      {
        level: 'error',
        event: 'module.release_failed',
        fields: {
          module: 'fixture_tool',
          channel: 'a',
          error: new Error(
            'the egress proxy did not close its listener on asha-m-h1-fixture_tool-a: the proxy has exited',
          ),
        },
      },
    ]);
    expect(s.logger.entries.slice(0, before)).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
    ]);
  });
});
describe('a plugin slot and a release when the proxy is gone (the s2 review R1-COVERAGE-008)', () => {
  it('pluginSlot sets the proxy up again when it has died, and verifies the egress rules (the s2 review R1-COVERAGE-008)', async () => {
    const s = setup([TOOL, installed(pluginManifest())]);
    await s.host.acquire('fixture_tool', 'a');
    await s.host.acquire(present(installed(pluginManifest()).manifest, 'the plugin manifest').id, 'a');
    // The proxy died after the slots were up: the next pluginSlot rebuilds its listener.
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    proxy.exit(1);
    await settle();
    const exited = s.runtime.calls.length;
    const slot = await s.host.pluginSlot('fixture_cli', 'a');
    expect(slot).toEqual({
      network: 'asha-m-h1-fixture_cli-a',
      image: 'asha-plugin-fixture_cli:t',
      secrets: { PIPELINE_KEY: fixtureSecret('PIPELINE_KEY') },
    });
    // A second proxy set up — the dead one's container and network removed first — connected to the plugin's
    // network and told to listen there, then the egress rules verified for the call.
    expect(s.runtime.attached.filter((c) => c.spec.labels['asha.role'] === 'egress-proxy')).toHaveLength(2);
    expect(s.runtime.calls.slice(exited)).toEqual([
      ...EGRESS_AGAIN,
      'connectNetwork asha-m-h1-fixture_cli-a asha-egress-h1 asha-egress',
      'verifyEgressRules ashaeh1',
    ]);
    expect(proxyOf(s).requests()).toEqual([
      { op: 'listen', address: '10.99.2.2', module: 'fixture_cli', hosts: ['api.pipeline.example'] },
    ]);
    // A slot of a module on a channel no agent grants, or not acquired, is undefined, and asks the runtime nothing.
    expect(await s.host.pluginSlot('fixture_tool', 'nobody')).toBeUndefined();
    expect(s.runtime.calls.slice(exited + EGRESS_AGAIN.length + 2)).toEqual([]);
  });

  it('a close the proxy does not answer, or answers otherwise than closed, is logged module.release_failed naming the network and its answer, never module.released; the network is still disconnected and removed (the s2 review R1-DESIGN-056)', async () => {
    for (const [answer, detail] of [
      [undefined, 'no answer within 10000 ms'],
      [{ op: 'failed', detail: 'no listener there' }, 'no listener there'],
      // An answer with no detail is named by its op.
      [{ op: 'listening' }, 'listening'],
    ] as const) {
      const s = setup([TOOL]);
      await s.host.acquire('fixture_tool', 'a');
      const proxy = present(
        s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
        'the egress proxy container',
      );
      const listens = proxy.onLine;
      proxy.onLine = (line) => {
        const order = JSON.parse(line) as { op: string; address: string };
        if (order.op !== 'close') {
          listens(line);
          return;
        }
        if (answer !== undefined)
          queueMicrotask(() => {
            proxy.respond({ ...answer, address: order.address });
          });
      };
      const released = s.host.release('fixture_tool', 'a');
      await settle();
      // Unanswered: the order's own bound, PROXY_ORDER_MS, ends it.
      if (answer === undefined) expect(s.timers.fire(10_000)).toBe(1);
      await released;
      expect(
        s.logger.entries.filter((e) => e.event.startsWith('module.rel')),
        detail,
      ).toEqual([
        {
          level: 'error',
          event: 'module.release_failed',
          fields: {
            module: 'fixture_tool',
            channel: 'a',
            error: new Error(`the egress proxy did not close its listener on asha-m-h1-fixture_tool-a: ${detail}`),
          },
        },
      ]);
      expect(
        s.runtime.calls.filter((c) => c.startsWith('disconnectNetwork') || c.startsWith('removeNetwork')),
        detail,
      ).toEqual([
        'disconnectNetwork asha-m-h1-fixture_tool-a asha-egress-h1',
        'removeNetwork asha-m-h1-fixture_tool-a',
      ]);
    }
  });

  it('release with the proxy dead ends in release_failed logged, the network left to the reclaim (the s2 review R1-COVERAGE-008)', async () => {
    const s = setup([TOOL]);
    await s.host.acquire('fixture_tool', 'a');
    const proxy = present(
      s.runtime.attached.find((c) => c.spec.labels['asha.role'] === 'egress-proxy'),
      'the egress proxy container',
    );
    proxy.exit(1);
    await settle();
    // The teardown's network removal is where the failure surfaces.
    (s.runtime as { removeNetwork: (n: string) => Promise<void> }).removeNetwork = (): Promise<void> =>
      Promise.reject(new Error('docker network rm failed: busy'));
    const exited = s.runtime.calls.length;
    await s.host.release('fixture_tool', 'a');
    // The container removed; no order to the dead proxy, and no disconnection from it (its exit took its connections).
    expect(s.runtime.calls.slice(exited)).toEqual(['removeAttached asha-mod-fixture_tool-a-call0000']);
    expect(s.runtime.networks.has('asha-m-h1-fixture_tool-a')).toBe(true);
    expect(s.logger.entries).toEqual([
      EGRESS_READY,
      moduleStarted('fixture_tool', 'asha-mod-fixture_tool-a-call0000'),
      proxyFailed('the egress proxy exited with code 1'),
      {
        level: 'error',
        event: 'module.release_failed',
        fields: { module: 'fixture_tool', channel: 'a', error: new Error('docker network rm failed: busy') },
      },
    ]);
  });
});

describe('a command plugin call (R6 (d); review of 2026-10-02, B-24)', () => {
  it('verifies the egress rules before every call, and starts no container of its own', async () => {
    const PLUGIN = installed(pluginManifest());
    const s = setup([PLUGIN]);
    await s.host.acquire(PLUGIN.manifest.id, 'a');
    const acquired = s.runtime.calls.length;
    for (let i = 0; i < 3; i += 1)
      expect(await s.host.pluginSlot(PLUGIN.manifest.id, 'a')).toEqual({
        network: 'asha-m-h1-fixture_cli-a',
        image: 'asha-plugin-fixture_cli:t',
        secrets: { PIPELINE_KEY: fixtureSecret('PIPELINE_KEY') },
      });
    // The acquire runs no container of the plugin's; each call verifies the rules, and does nothing else here.
    expect(s.runtime.calls.slice(0, acquired)).toEqual([
      ...FIRST_ACQUIRE.slice(0, 5),
      'createNetwork asha-m-h1-fixture_cli-a internal',
      'connectNetwork asha-m-h1-fixture_cli-a asha-egress-h1 asha-egress',
    ]);
    expect(s.runtime.calls.slice(acquired)).toEqual([
      'verifyEgressRules ashaeh1',
      'verifyEgressRules ashaeh1',
      'verifyEgressRules ashaeh1',
    ]);
    expect(s.modulesStarted()).toEqual([]);
  });
});

describe("a coding team's fetch network (docs/plans/archive/coding-team.md R36, R37; ModuleHost.openFetch, closeFetch)", () => {
  const RUN = '0123456789abcdef';
  const NETWORK = `asha-fetch-h1-${RUN}`;
  const REGISTRIES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
  /** A module network's bridge, as a module's is named: `asham` and 10 hex of the home's, the run's key. */
  const KEY = `h1\0\0${RUN}`;
  const BRIDGE = `asham${createHash('sha256').update(KEY).digest('hex').slice(0, 10)}`;
  const PROXY_ALIAS = 'asha-egress';
  const LISTEN = { op: 'listen', address: '10.99.0.2', module: `install-${RUN}`, hosts: REGISTRIES };

  it("makes an internal network fenced as a module's, the proxy listening on it with the pack's hosts alone, the rules verified, and removes it all at the close", async () => {
    const s = setup([]);
    expect(await s.host.openFetch(RUN, REGISTRIES)).toEqual({
      network: NETWORK,
      proxy: `http://${PROXY_ALIAS}:3128`,
    });
    expect(s.runtime.calls).toEqual([
      'engineVersion',
      'createNetwork asha-egress-h1',
      'installEgressRules ashaeh1',
      'verifyEgressRules ashaeh1',
      'runAttached asha-egress-h1 asha-harness-egress-proxy:t asha-egress-h1',
      `createNetwork ${NETWORK} internal`,
      `connectNetwork ${NETWORK} asha-egress-h1 asha-egress`,
      'verifyEgressRules ashaeh1',
    ]);
    expect(s.runtime.networks.get(NETWORK)).toEqual({
      name: NETWORK,
      internal: true,
      bridge: BRIDGE,
      labels: { 'asha.run': RUN, 'asha.role': 'install-fetch' },
    });
    expect(proxyOf(s).requests()).toEqual([LISTEN]);
    const opened = s.runtime.calls.length;
    await s.host.closeFetch(RUN);
    expect(proxyOf(s).requests()).toEqual([LISTEN, { op: 'close', address: '10.99.0.2' }]);
    expect(s.runtime.calls.slice(opened)).toEqual([
      `disconnectNetwork ${NETWORK} asha-egress-h1`,
      `removeNetwork ${NETWORK}`,
    ]);
    expect(s.runtime.networks.has(NETWORK)).toBe(false);
    // A second close, and a close of a run never opened, do nothing.
    await s.host.closeFetch(RUN);
    await s.host.closeFetch('feedfacefeedface');
    expect(s.runtime.calls.slice(opened + 2)).toEqual([]);
    expect(s.logger.entries).toEqual([EGRESS_READY]);
  });

  it('refuses a second open of one run, leaving the first open', async () => {
    const s = setup([]);
    await s.host.openFetch(RUN, REGISTRIES);
    await expect(s.host.openFetch(RUN, REGISTRIES)).rejects.toThrow(`the fetch network of run ${RUN} is open already`);
    expect(s.runtime.networks.has(NETWORK)).toBe(true);
  });

  it('a listen the proxy refuses disconnects it and removes the network before it throws', async () => {
    const s = setup([]);
    refuseListens(s, () => true);
    await expect(s.host.openFetch(RUN, REGISTRIES)).rejects.toThrow(
      `the egress proxy did not listen on ${NETWORK}: listen EADDRNOTAVAIL`,
    );
    expect(s.runtime.calls.slice(-2)).toEqual([
      `disconnectNetwork ${NETWORK} asha-egress-h1`,
      `removeNetwork ${NETWORK}`,
    ]);
    expect(s.runtime.networks.has(NETWORK)).toBe(false);
  });

  it('rules not verified fail the open, the network removed', async () => {
    const s = setup([]);
    await s.host.openFetch(RUN, REGISTRIES);
    await s.host.closeFetch(RUN);
    s.runtime.egressRules.delete('ashaeh1');
    await expect(s.host.openFetch(RUN, REGISTRIES)).rejects.toThrow(
      'container isolation failed: egress rule verify: the rejects from ashaeh1 are missing',
    );
    expect(s.runtime.networks.has(NETWORK)).toBe(false);
  });

  it('a removal that fails at the close is logged workspace.fetch_close_failed and thrown', async () => {
    const s = setup([]);
    await s.host.openFetch(RUN, REGISTRIES);
    s.runtime.removeNetwork = () => Promise.reject(new Error('network has active endpoints'));
    await expect(s.host.closeFetch(RUN)).rejects.toThrow('network has active endpoints');
    expect(s.logger.entries.at(-1)).toEqual({
      level: 'error',
      event: 'workspace.fetch_close_failed',
      fields: { run: RUN, network: NETWORK, error: new Error('network has active endpoints') },
    });
  });
});
