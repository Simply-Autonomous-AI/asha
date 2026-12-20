// An application's capabilities (docs/plans/chat.md, "Capabilities"; src/daemon/apps/module-setup.ts): every optional
// module of the team that declares one in its manifest, the tree's Tavily (web search) and a second provider made of a
// manifest alone (stock quotes), served alike. The state as the owner and a shared person are told it, never a secret's
// value; the owner's secrets stored with the store's writer and the limits, in the capability's own unit, made the meter's
// caps, the limits first so a refused cap stores no secret; a value refused without being echoed; the manifest's test, one
// at a time and one every 10 s, through a scripted call (no provider is reached), each failure in words with its fix.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MAX_SECRET_CHARS,
  ModuleSetup,
  TEST_GAP_MS,
  testFailure,
  testLines,
  type ModuleSetupDeps,
} from '../../src/daemon/apps/module-setup.js';
import type { CallOutcome } from '../../src/daemon/modules/host.js';
import type { Caps } from '../../src/daemon/modules/meter.js';
import { parseModuleManifest, type ModuleManifest } from '../../src/shared/modules.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const TAVILY_RAW = JSON.parse(readFileSync(resolve(REPO, 'modules/tavily/module.json'), 'utf8')) as Record<
  string,
  unknown
>;
/** The tree's own Tavily manifest: its secret, its price, its approved cap and its capability. */
const TAVILY = parseModuleManifest(TAVILY_RAW, 'modules/tavily/module.json', 'tavily');
/** A limit of the second provider, in quotes. */
const quoteLimit = (cap: string, label: string, max: number, step: number, start: number) => ({
  kind: 'limit',
  cap,
  label,
  unit: 'quote',
  units: 'quotes',
  min: 0,
  max,
  step,
  default: start,
});
/**
 * A second provider, made of a manifest alone: Tavily's files and cost, its own id, secret, tool and capability. Nothing
 * else of the daemon or the page knows it.
 */
const QUOTES = parseModuleManifest(
  {
    ...TAVILY_RAW,
    id: 'quotes',
    hosts: ['quotes.example'],
    secrets: ['QUOTES_API_KEY'],
    tools: [
      {
        name: 'quote',
        description: 'The latest price of a stock, by its symbol.',
        classes: ['untrusted-input', 'egress'],
        timeoutMs: 30_000,
        parameters: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
      },
    ],
    capability: {
      id: 'stock-quotes',
      title: 'Stock quotes',
      enables: 'Look up the latest price of a stock.',
      offWords: 'Stock quotes are off on this server.',
      settings: [
        { kind: 'secret', name: 'QUOTES_API_KEY', label: 'Quotes API key', help: 'From your quotes account.' },
        quoteLimit('conversation', 'Per chat', 100, 1, 20),
        quoteLimit('day', 'Per day', 500, 10, 100),
        quoteLimit('month', 'Per month', 3_000, 50, 1_000),
      ],
      test: { tool: 'quote', arguments: { symbol: 'SPY' }, label: 'Get one quote', says: 'Uses one quote.' },
    },
  },
  'quotes/module.json',
  'quotes',
);
const MANIFESTS: Readonly<Record<string, ModuleManifest>> = { tavily: TAVILY, quotes: QUOTES };
const KEY = 'tvly-test-not-a-real-key';
const OK_STATUS = 200;
const BAD_STATUS = 400;
const NOT_FOUND_STATUS = 404;
const CONFLICT_STATUS = 409;
const TOO_MANY_STATUS = 429;
/** The approved cap, a month: no limit passes it. */
const APPROVED_USD = 25;
const LOW_APPROVED_USD = 10;
const START_MS = 1_000_000;
const MS_PER_SECOND = 1000;
/** Tavily's searches at a credit of $0.008: 50, 125 and 1,000 are $0.40, $1 and $8. */
const CREDIT_USD = 0.008;
const DEFAULT_CAPS: Caps = { conversation: 0.4, day: 1, month: 8 };
/** The second provider's defaults, 20, 200 (given) and 1,000 quotes, at a credit each. */
const QUOTES_CAPS: Caps = { conversation: 0.16, day: 1.6, month: 8 };
const QUOTES_DAY = 200;
const MONTH_2000 = 2_000;
const MONTH_2000_USD = 16;
const OVER_MAX = 3_126;
const NOT_A_STRING = 7;
const NOT_WHOLE = 1.5;
const SEVEN = 7;
const FIVE_AND_HEAD = 6;

interface World {
  readonly setup: ModuleSetup;
  readonly stored: Map<string, string>;
  readonly enabled: { module: string; caps: Caps }[];
  readonly calls: { module: string; tool: string; args: unknown }[];
  readonly logged: { event: string; fields: Record<string, unknown> }[];
  readonly clock: { now: number };
}

const HEADLINE: CallOutcome = {
  ok: true,
  result: { results: [{ title: 'A headline', url: 'https://news.example/a', content: 'x' }] },
};

function world(
  over: {
    readonly call?: () => Promise<CallOutcome>;
    readonly launchedWithout?: boolean;
    readonly meter?: 'enabled' | 'disabled' | 'unavailable';
    readonly approvedUsd?: number;
  } = {},
): World {
  const stored = new Map<string, string>();
  const enabled: { module: string; caps: Caps }[] = [];
  const calls: { module: string; tool: string; args: unknown }[] = [];
  const logged: { event: string; fields: Record<string, unknown> }[] = [];
  const clock = { now: START_MS };
  const caps = new Map<string, Caps>();
  const deps: ModuleSetupDeps = {
    manifest: (id) => MANIFESTS[id],
    optionalOf: (slug) => Promise.resolve(slug === 'chat' ? ['tavily', 'quotes'] : []),
    secretNames: (module) =>
      Promise.resolve(
        [...stored.keys()].filter((k) => k.startsWith(`${module}/`)).map((k) => k.slice(module.length + 1)),
      ),
    storeSecret: (module, name, value) => {
      stored.set(`${module}/${name}`, value);
      return Promise.resolve();
    },
    meterState: (module) => over.meter ?? (caps.has(module) ? 'enabled' : 'disabled'),
    caps: (module) => caps.get(module),
    spent: (module) => (caps.has(module) ? { day: 0, month: 0 } : undefined),
    enable: (module, given) => {
      if (given.month > (over.approvedUsd ?? APPROVED_USD))
        return Promise.resolve({ ok: false, reason: 'over_cap', detail: `month=${String(given.month)} over the cap` });
      enabled.push({ module, caps: given });
      caps.set(module, given);
      return Promise.resolve({ ok: true });
    },
    launchedWithout: () => over.launchedWithout ?? false,
    call: (module, tool, args) => {
      calls.push({ module, tool, args });
      return (over.call ?? (() => Promise.resolve(HEADLINE)))();
    },
    now: () => clock.now,
    log: (event, fields) => {
      logged.push({ event, fields });
    },
  };
  return { setup: new ModuleSetup(deps), stored, enabled, calls, logged, clock };
}

const save = (w: World, values: Record<string, unknown>, capability = 'tavily') =>
  w.setup.save('chat', { capability, values });
const test = (w: World, capability = 'tavily') => w.setup.test('chat', { capability });

describe('the state', () => {
  it('lists each capability of the team from its manifest alone, the second provider as the first', async () => {
    const owner = (await world().setup.status('chat', true)).body as { capabilities: { id: string; title: string }[] };
    expect(owner.capabilities.map((c) => [c.id, c.title])).toEqual([
      ['web-search', 'Web search'],
      ['stock-quotes', 'Stock quotes'],
    ]);
  });

  it('tells the owner the fields to draw, each secret only as stored or not, and a shared person id, title and state alone', async () => {
    const w = world();
    const owned = (await w.setup.status('chat', true)).body as { capabilities: Record<string, unknown>[] };
    expect(owned.capabilities[0]).toMatchObject({
      id: 'web-search',
      on: false,
      why: 'no_key',
      restart: false,
      unitUsd: CREDIT_USD,
      test: { label: 'Test the key' },
      settings: [
        { kind: 'secret', name: 'TAVILY_API_KEY', stored: false },
        { kind: 'limit', cap: 'conversation', value: 50, max: 200 },
        { kind: 'limit', cap: 'day', value: 125 },
        { kind: 'limit', cap: 'month', value: 1_000, max: 3_125 },
      ],
    });
    expect(await w.setup.status('chat', false)).toEqual({
      status: OK_STATUS,
      body: {
        owner: false,
        capabilities: [
          { id: 'web-search', module: 'tavily', title: 'Web search', on: false, restart: false },
          { id: 'stock-quotes', module: 'quotes', title: 'Stock quotes', on: false, restart: false },
        ],
      },
    });
    await save(w, { TAVILY_API_KEY: KEY });
    const told = JSON.stringify(await w.setup.status('chat', true));
    expect(told).not.toContain(KEY);
    expect(JSON.parse(told)).toMatchObject({
      body: {
        capabilities: [{ on: true, settings: [{ stored: true }, { value: 50 }, { value: 125 }, { value: 1_000 }] }, {}],
      },
    });
  });

  it('says a capability set up needs a restart while the running team was started without it', async () => {
    const w = world({ launchedWithout: true });
    await save(w, { TAVILY_API_KEY: KEY });
    expect(await w.setup.status('chat', false)).toMatchObject({
      body: { capabilities: [{ on: true, restart: true }, {}] },
    });
  });

  it('says the meter file is broken before anything else', async () => {
    const w = world({ meter: 'unavailable' });
    expect(await w.setup.status('chat', true)).toMatchObject({
      body: { capabilities: [{ on: false, why: 'meter_broken' }, {}] },
    });
  });

  it('lists nothing for an application whose team has no optional module', async () => {
    expect(await world().setup.status('notes', true)).toEqual({
      status: OK_STATUS,
      body: { owner: true, capabilities: [] },
    });
  });
});

describe("the owner's save", () => {
  it('stores the secret and enables the meter at the defaults, logging the field names and never a value or a length', async () => {
    const w = world();
    const answer = await save(w, { TAVILY_API_KEY: KEY });
    expect(answer.status).toBe(OK_STATUS);
    expect([...w.stored]).toEqual([['tavily/TAVILY_API_KEY', KEY]]);
    expect(w.enabled).toEqual([{ module: 'tavily', caps: DEFAULT_CAPS }]);
    expect(JSON.stringify(answer.body)).not.toContain(KEY);
    expect(w.logged).toEqual([
      {
        event: 'modules.setup_saved',
        fields: { app: 'chat', capability: 'web-search', module: 'tavily', secrets: ['TAVILY_API_KEY'], limits: {} },
      },
    ]);
    expect(JSON.stringify(w.logged)).not.toContain(KEY);
  });

  it("makes a limit in the capability's unit the meter's cap in USD, keeping the other caps", async () => {
    const w = world();
    await save(w, { TAVILY_API_KEY: KEY });
    await save(w, { month: MONTH_2000 });
    expect(w.enabled.at(-1)).toEqual({ module: 'tavily', caps: { ...DEFAULT_CAPS, month: MONTH_2000_USD } });
  });

  it('sets the second provider with its own fields, from its manifest alone', async () => {
    const w = world();
    await save(w, { QUOTES_API_KEY: 'q-test-key', day: QUOTES_DAY }, 'quotes');
    expect([...w.stored]).toEqual([['quotes/QUOTES_API_KEY', 'q-test-key']]);
    expect(w.enabled).toEqual([{ module: 'quotes', caps: QUOTES_CAPS }]);
  });

  it('refuses a save while the meter file does not parse, with its fix, storing nothing (review m4)', async () => {
    const w = world({ meter: 'unavailable' });
    const answer = await save(w, { TAVILY_API_KEY: KEY });
    expect(answer).toMatchObject({ status: CONFLICT_STATUS, body: { reason: 'meter_broken' } });
    expect(JSON.stringify(answer.body)).toContain('repair it or move it aside');
    expect([...w.stored, ...w.enabled]).toEqual([]);
  });

  it('refuses limits over the approved cap, and then stores no secret', async () => {
    const w = world({ approvedUsd: LOW_APPROVED_USD });
    const answer = await save(w, { TAVILY_API_KEY: KEY, month: MONTH_2000 });
    expect(answer).toMatchObject({ status: CONFLICT_STATUS, body: { reason: 'over_cap' } });
    expect([...w.stored]).toEqual([]);
  });

  it.each([
    ['a key with a space', { TAVILY_API_KEY: 'tvly abc' }],
    ['a key of two lines', { TAVILY_API_KEY: 'tvly\nabc' }],
    ['an empty key', { TAVILY_API_KEY: '' }],
    ['a key that is no string', { TAVILY_API_KEY: NOT_A_STRING }],
    ['a key over the most', { TAVILY_API_KEY: 'k'.repeat(MAX_SECRET_CHARS + 1) }],
    ['nothing', {}],
    ['a limit over its max', { month: OVER_MAX }],
    ['a limit that is no whole number', { day: NOT_WHOLE }],
    ['a limit between its steps', { day: 126 }],
    ['a field it does not have', { QUOTES_API_KEY: 'tvly-x' }],
  ])('refuses %s with 400, storing nothing and echoing no value', async (_, values) => {
    const w = world();
    const answer = await save(w, values);
    expect(answer.status).toBe(BAD_STATUS);
    expect(JSON.stringify(answer.body)).not.toContain('tvly');
    expect([...w.stored, ...w.enabled]).toEqual([]);
  });

  it('refuses a capability the application does not have, 404', async () => {
    const w = world();
    expect((await save(w, { TAVILY_API_KEY: KEY }, 'maps')).status).toBe(NOT_FOUND_STATUS);
    // By the module that provides it, never by the capability's id, which two providers may share.
    expect((await save(w, { TAVILY_API_KEY: KEY }, 'web-search')).status).toBe(NOT_FOUND_STATUS);
    expect((await w.setup.save('notes', { capability: 'tavily', values: { TAVILY_API_KEY: KEY } })).status).toBe(
      NOT_FOUND_STATUS,
    );
    expect([...w.stored]).toEqual([]);
  });
});

describe("the owner's test", () => {
  it("is the manifest's own call, today's news headlines for web search, answered with the first results' titles and sites", async () => {
    const w = world();
    await save(w, { TAVILY_API_KEY: KEY });
    expect(await test(w)).toEqual({
      status: OK_STATUS,
      body: { ok: true, lines: ['The key works. The first results:', 'A headline \u{2014} news.example'] },
    });
    expect(w.calls).toEqual([
      { module: 'tavily', tool: 'search', args: { query: "today's news headlines", max_results: 5 } },
    ]);
  });

  it("calls the second provider's own test tool", async () => {
    const w = world({ call: () => Promise.resolve({ ok: true, result: { symbol: 'SPY', price: 1 } }) });
    await save(w, { QUOTES_API_KEY: 'q-test-key' }, 'quotes');
    expect((await test(w, 'quotes')).body).toEqual({ ok: true, lines: ['The key works.'] });
    expect(w.calls).toEqual([{ module: 'quotes', tool: 'quote', args: { symbol: 'SPY' } }]);
  });

  it('says to set it up first, and calls nothing, while it is off', async () => {
    const w = world();
    expect(await test(w)).toMatchObject({ body: { ok: false, failure: 'not_set_up' } });
    expect(w.calls).toEqual([]);
  });

  it('runs at most one every 10 seconds, saying when to try again', async () => {
    const w = world();
    await save(w, { TAVILY_API_KEY: KEY });
    await test(w);
    const again = await test(w);
    expect([again.status, again.retryAfter]).toEqual([TOO_MANY_STATUS, TEST_GAP_MS / MS_PER_SECOND]);
    w.clock.now += TEST_GAP_MS;
    expect((await test(w)).status).toBe(OK_STATUS);
    expect(w.calls.map((c) => c.tool)).toEqual(['search', 'search']);
  });

  it('lets one of two tests asked at the same moment run, and refuses the other (review I1)', async () => {
    const w = world();
    await save(w, { TAVILY_API_KEY: KEY });
    const both = await Promise.all([test(w), test(w)]);
    expect(both.map((answer) => answer.status).sort((a, b) => a - b)).toEqual([OK_STATUS, TOO_MANY_STATUS]);
    expect(w.calls).toHaveLength(1);
  });

  it('does not spend the gap on a test refused because it is not set up', async () => {
    const w = world();
    expect(await test(w)).toMatchObject({ body: { failure: 'not_set_up' } });
    await save(w, { TAVILY_API_KEY: KEY });
    expect((await test(w)).status).toBe(OK_STATUS);
  });

  it('runs one at a time: a second asked while the first runs is refused', async () => {
    const held: { finish?: (outcome: CallOutcome) => void } = {};
    const w = world({
      call: () =>
        new Promise((done) => {
          held.finish = done;
        }),
    });
    await save(w, { TAVILY_API_KEY: KEY });
    const first = test(w);
    await new Promise((next) => setImmediate(next));
    w.clock.now += TEST_GAP_MS;
    expect((await test(w)).status).toBe(TOO_MANY_STATUS);
    held.finish?.({ ok: true, result: { results: [] } });
    expect(await first).toMatchObject({ body: { ok: true } });
  });
});

describe("a failed test in words, with its fix (Tavily's statuses, read 2026-12-19)", () => {
  const failed = (reason: string, detail: string) => testFailure({ ok: false, reason, detail });
  it.each([
    ['Tavily answered HTTP 401', 'invalid_key'],
    ['Tavily answered HTTP 432', 'quota'],
    ['Tavily answered HTTP 433', 'quota'],
    ['Tavily answered HTTP 429', 'rate_limited'],
    ['Tavily answered HTTP 500', 'unavailable'],
    ['Tavily could not be reached (TypeError)', 'network'],
  ])('%s is %s', (detail, failure) => {
    expect(failed('module_unavailable', detail)).toMatchObject({ ok: false, failure });
  });

  it('names a timeout, a passed cap and a module that could not be made ready, each with what to do', () => {
    expect(failed('timeout', 'Tavily did not answer within 25000 ms')).toMatchObject({ failure: 'timeout' });
    expect(failed('budget_exceeded', 'the day cap of 1 USD would be passed')).toEqual({
      ok: false,
      failure: 'budget',
      detail: "This server's own limit is used up (the day cap of 1 USD would be passed). Raise it here.",
    });
    expect(failed('module_unavailable', 'module tavily is unavailable: the container engine is not running')).toEqual({
      ok: false,
      failure: 'unavailable',
      detail:
        'The test could not be made on this server: module tavily is unavailable: the container engine is not running. Its owner can see why in its log.',
    });
  });

  it('shows at most five results, each its title and site, and an answer of no list as working', () => {
    const many = Array.from({ length: SEVEN }, (_, i) => ({
      title: `T${String(i)}`,
      url: `https://s${String(i)}.example/`,
    }));
    expect(testLines({ results: many })).toHaveLength(FIVE_AND_HEAD);
    expect(testLines('anything')).toEqual(['The key works.']);
  });
});
