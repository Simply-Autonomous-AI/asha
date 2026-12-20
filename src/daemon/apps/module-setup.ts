// An application's capabilities (docs/plans/chat.md, "Capabilities"; the owner, 2026-12-19: "different people will enable
// different 3rd party API providers ... The UX should make it clear what is and is not enabled and when user clicks one of
// the disabled features, then they get the dialog to input the required config and keys ... easily extensible"). A
// capability is what one optional module of the application's team makes possible, declared in that module's manifest
// (`capability`: its id, title, the sentence of what it enables, the settings it needs and an optional test). This file
// answers three routes for every such capability alike, naming the application as `?app=<slug>` so the relay picks the
// session's key for it, as `POST /v1/licences` does:
//
// - `GET /v1/modules/setup?app=`: each capability with its state (on, or off and why, and whether the team now running
//   must start again to get it). The server's owner is also given its declaration (the fields a page draws its settings
//   from, each secret only as `stored: true|false`, each limit with its value now in the capability's own unit), the
//   price of one unit, the spend this day and month, and the test's words. A person the server is shared with is told
//   its id, title and state alone.
// - `POST /v1/modules/setup?app=` (the owner's): `{capability, values: {<secret name>: string, <cap>: number}}`. A secret
//   is stored with the store's own writer, as `asha --set-secret` stores it; the limits, in the capability's unit, become
//   the meter's three caps in USD, as `asha --enable-module` sets them (a limit not given keeps its value, or its default).
//   No value of a secret is ever answered, logged or kept anywhere else.
// - `POST /v1/modules/test?app=` (the owner's): `{capability}`. The manifest's test: one call of one of its tools with its
//   fixed arguments, made and metered as an agent's call is; its first results' titles and addresses, or the failure in
//   words with its fix. One at a time on the server, and at most one every TEST_GAP_MS.
//
// The routes' callers are held by the daemon's one check first (key-routes.ts): an application key names only its own
// application, and a shared person's key is refused both POSTs before their bodies are read (`ownerOnlySetup`).

import type { Caps, EnableRefusal } from '../modules/meter.js';
import type { CallOutcome } from '../modules/host.js';
import type { CapabilityDeclaration, CapabilityField, ModuleManifest } from '../../shared/modules.js';

/** The least time between two tests on the server: a test may spend money. */
export const TEST_GAP_MS = 10_000;
/** The longest secret stored: no API key is a page of text. */
export const MAX_SECRET_CHARS = 512;
/** The most results of a test shown, and the most characters of a title, an address or a module's own words. */
const TEST_RESULTS = 5;
const MAX_SHOWN = 300;
const MS_PER_SECOND = 1000;
/** The most characters of a field's name a refusal repeats. */
const MAX_NAME_SHOWN = 64;
/** Dollars kept to the nano-dollar, as the meter keeps them. */
const NANO = 1e9;

/** The statuses the routes answer. */
const HTTP = { ok: 200, bad: 400, notFound: 404, conflict: 409, tooMany: 429 } as const;

/**
 * The HTTP statuses of a provider a test tells apart: a key refused (401, 403); too many requests (429); a plan's, a
 * key's or a pay-as-you-go limit passed (402, and Tavily's 432 and 433, read 2026-12-19 from
 * docs.tavily.com/documentation/api-reference/endpoint/search).
 */
const KEY_REFUSED: readonly number[] = [401, 403];
const TOO_MANY: readonly number[] = [429];
const QUOTA: readonly number[] = [402, 432, 433];

/**
 * A secret as it may be stored: one run of visible ASCII characters, no space. Accepts "tvly-dev-AbC123"; rejects "",
 * "a b", "a\n" and "é".
 * https://regex101.com/?flavor=javascript&regex=%5E%5B%5Cx21-%5Cx7e%5D%2B%24&testString=tvly-dev-AbC123
 */
const SECRET_FORM = /^[\x21-\x7e]+$/;

/** What a save says while the meter's file does not parse: its fix, at the machine. */
const METER_BROKEN =
  "This server's metering.json does not parse, so no limit can be set and nothing metered runs. At the machine, repair it or move it aside (it is in asha's home), then save again.";

/** Why a capability is off: a secret not stored, not enabled on the meter, or the meter's file does not parse. */
type OffReason = 'no_key' | 'not_enabled' | 'meter_broken';

/** One capability as a person the server is shared with is told it. */
export interface CapabilityShared {
  readonly id: string;
  /** The module that provides it: a page's card of one of its tools names it. */
  readonly module: string;
  readonly title: string;
  readonly on: boolean;
  /** It is set up, and the team now running was started before: it gets it when it starts again. */
  readonly restart: boolean;
}

/** A field as the owner is told it: a secret only as stored or not, a limit with its value now. */
type FieldState =
  | (Extract<CapabilityField, { kind: 'secret' }> & { readonly stored: boolean })
  | (Extract<CapabilityField, { kind: 'limit' }> & { readonly value: number });

/** One capability as the owner is told it: everything a page needs to draw its settings, and no secret's value. */
export interface CapabilityOwned extends CapabilityShared {
  readonly enables: string;
  readonly why?: OffReason;
  readonly settings: readonly FieldState[];
  /** What one unit of its limits costs at most, in USD. */
  readonly unitUsd: number;
  readonly spent?: { readonly day: number; readonly month: number };
  readonly test?: { readonly label: string; readonly says: string };
}

/** Why a test failed, in the page's closed set. */
type TestFailure =
  'invalid_key' | 'quota' | 'rate_limited' | 'network' | 'timeout' | 'budget' | 'not_set_up' | 'unavailable';

/** A test's answer: the lines to show, or the failure in words with its fix. */
export type TestAnswer =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly failure: TestFailure; readonly detail: string };

/** An answer of a route: its status and body. */
export interface SetupAnswer {
  readonly status: number;
  readonly body: unknown;
  /** Seconds to wait, for a 429. */
  readonly retryAfter?: number;
}

export interface ModuleSetupDeps {
  /** The manifest of an installed module, or undefined. */
  readonly manifest: (module: string) => ModuleManifest | undefined;
  /** The modules an application's team lists in `optionalModules`, from every member's recipe; [] for none. */
  readonly optionalOf: (slug: string) => Promise<readonly string[]>;
  /** The names of a module's stored secrets (never a value). */
  readonly secretNames: (module: string) => Promise<readonly string[]>;
  /** Stores one secret, as `asha --set-secret` does. */
  readonly storeSecret: (module: string, name: string, value: string) => Promise<void>;
  readonly meterState: (module: string) => 'enabled' | 'disabled' | 'unavailable';
  readonly caps: (module: string) => Caps | undefined;
  readonly spent: (module: string) => { readonly day: number; readonly month: number } | undefined;
  /** Enables the module with these caps, as `POST /v1/modules/enable` does. */
  readonly enable: (
    module: string,
    caps: Caps,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: EnableRefusal; readonly detail: string }>;
  /** Whether the application's team now running was started with the module off. */
  readonly launchedWithout: (slug: string, module: string) => boolean;
  /** One call of one of the module's tools, made and metered as an agent's (AgentSupervisor.moduleSetupCall). */
  readonly call: (module: string, tool: string, args: Readonly<Record<string, unknown>>) => Promise<CallOutcome>;
  readonly now: () => number;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
}

/** A capability as found: its module, the manifest's declaration, and what one unit costs. */
interface Found {
  readonly module: string;
  readonly manifest: ModuleManifest;
  readonly capability: CapabilityDeclaration;
  readonly unitUsd: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A 400 answer. */
const bad = (error: string): SetupAnswer => ({ status: HTTP.bad, body: { error, reason: 'bad_request' } });

const failureOf = (failure: TestFailure, detail: string): TestAnswer => ({ ok: false, failure, detail });

/** The HTTP status a provider answered, when the module's words name one ("Tavily answered HTTP 401"). */
function vendorStatus(detail: string): number | undefined {
  // The module's words for a status: matches "Tavily answered HTTP 401"; rejects "Tavily answered HTTP 4011" and "HTTP x".
  // https://regex101.com/?flavor=javascript&regex=HTTP%20(%5Cd%7B3%7D)%5Cb&testString=Tavily%20answered%20HTTP%20401
  const found = /HTTP (\d{3})\b/.exec(detail);
  return found === null ? undefined : Number(found[1]);
}

/** A failed test call in the page's closed set, with its fix, from the call's reason and the module's words. */
export function testFailure(outcome: CallOutcome & { readonly ok: false }): TestAnswer {
  if (outcome.reason === 'budget_exceeded')
    return failureOf('budget', `This server's own limit is used up (${outcome.detail}). Raise it here.`);
  if (outcome.reason === 'not_enabled' || outcome.reason === 'budget_meter_unavailable')
    return failureOf('not_set_up', 'It is not set up yet. Save its key and limits first.');
  if (outcome.reason === 'timeout')
    return failureOf('timeout', 'The provider did not answer in time. Try again in a minute.');
  const status = vendorStatus(outcome.detail);
  if (status !== undefined && KEY_REFUSED.includes(status))
    return failureOf(
      'invalid_key',
      'The provider refused the key. Copy it again from your account there, and save it.',
    );
  if (status !== undefined && QUOTA.includes(status))
    return failureOf(
      'quota',
      "The key's credits or plan limit are used up. Raise the limit or add credits with the provider.",
    );
  if (status !== undefined && TOO_MANY.includes(status))
    return failureOf('rate_limited', 'The provider asked to slow down. Try again in a minute.');
  if (status !== undefined)
    return failureOf('unavailable', `The provider answered HTTP ${String(status)}. Try again later.`);
  if (outcome.detail.includes('could not be reached'))
    return failureOf('network', "This server could not reach the provider. Check the server's internet connection.");
  return failureOf(
    'unavailable',
    `The test could not be made on this server: ${outcome.detail.slice(0, MAX_SHOWN)}. Its owner can see why in its log.`,
  );
}

/** A host as a line shows it, or the address itself when it is no URL. */
function hostOf(address: string): string {
  return URL.canParse(address) ? new URL(address).host : address;
}

/**
 * What a test that worked shows: the first results' titles and their sites, when its answer is a list of `results` with
 * a `title` or a `url` (a search's), else that it worked. Text of the provider's, cut, shown as text.
 */
/** One result as a line: its title and its site, or whichever of the two it has; none for an entry with neither. */
function lineOf(each: unknown): string[] {
  if (!isRecord(each)) return [];
  const title = typeof each['title'] === 'string' ? each['title'].slice(0, MAX_SHOWN) : '';
  const url = typeof each['url'] === 'string' ? each['url'].slice(0, MAX_SHOWN) : '';
  if (url === '') return title === '' ? [] : [title];
  return [`${title === '' ? url : title} \u{2014} ${hostOf(url)}`];
}

export function testLines(result: unknown): readonly string[] {
  const list = isRecord(result) ? result['results'] : undefined;
  const rows = Array.isArray(list) ? list.slice(0, TEST_RESULTS).flatMap(lineOf) : [];
  if (rows.length === 0) return ['The key works.'];
  return ['The key works. The first results:', ...rows];
}

/** `units` of a limit as USD, to the nano-dollar. */
const usdOf = (units: number, unitUsd: number): number => Math.round(units * unitUsd * NANO) / NANO;

/** A secret's value as given: one run of visible characters, or undefined. */
const secretOk = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_SECRET_CHARS && SECRET_FORM.test(value);

/** A limit's value as given: a whole number from the field's min to its max, in its steps. */
const limitOk = (value: unknown, field: Extract<CapabilityField, { kind: 'limit' }>): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= field.min &&
  value <= field.max &&
  (value - field.min) % field.step === 0;

/** The `values` of a save, checked against the capability's fields: the secrets and the limits, or the 400. */
function valuesOf(
  found: Found,
  raw: unknown,
): { readonly secrets: ReadonlyMap<string, string>; readonly limits: ReadonlyMap<string, number> } | SetupAnswer {
  if (!isRecord(raw) || Object.keys(raw).length === 0) return bad('values must be an object naming at least one field');
  const fields = found.capability.settings;
  const entries = Object.entries(raw).map(([name, value]) => ({
    name,
    value,
    field: fields.find((each) => (each.kind === 'secret' ? each.name : each.cap) === name),
  }));
  const unknown = entries.find((entry) => entry.field === undefined);
  if (unknown !== undefined)
    return bad(`${found.capability.id} has no field ${JSON.stringify(unknown.name.slice(0, MAX_NAME_SHOWN))}`);
  // Never the value itself, nor its length: a refusal says what a field must be.
  const refused = entries.find(({ field, value }) =>
    field?.kind === 'secret' ? !secretOk(value) : field !== undefined && !limitOk(value, field),
  )?.field;
  if (refused?.kind === 'secret')
    return bad(`${refused.label} is one line of 1 to ${String(MAX_SECRET_CHARS)} visible characters, with no space`);
  if (refused?.kind === 'limit')
    return bad(
      `${refused.label} is a whole number of ${refused.units} from ${String(refused.min)} to ${String(refused.max)}, in steps of ${String(refused.step)}`,
    );
  const of = (kind: CapabilityField['kind']) =>
    entries.filter((entry) => entry.field?.kind === kind).map((entry) => [entry.name, entry.value] as const);
  return {
    secrets: new Map(of('secret') as (readonly [string, string])[]),
    limits: new Map(of('limit') as (readonly [string, number])[]),
  };
}

export class ModuleSetup {
  /** The test in flight, so that one runs at a time. */
  private testing = false;
  /** When the last test began. */
  private lastTest = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ModuleSetupDeps) {}

  /** Every capability of the application's team: each optional module that declares one. */
  private async capabilities(slug: string): Promise<readonly Found[]> {
    const optional = await this.deps.optionalOf(slug);
    return optional.flatMap((module) => {
      const manifest = this.deps.manifest(module);
      if (manifest?.kind !== 'ToolModule' || manifest.capability === undefined) return [];
      const perCall = manifest.cost.model === 'metered' ? manifest.cost.perCall : undefined;
      const unitUsd = perCall === undefined ? 0 : perCall.units * perCall.unitUsd;
      return [{ module, manifest, capability: manifest.capability, unitUsd }];
    });
  }

  /**
   * The capability a body names, by the module that provides it (`CapabilityState.module`), when the application has it;
   * else the 404. By module and not by capability id: two providers of one capability (two web searches) are two entries.
   */
  private async named(slug: string, module: unknown): Promise<Found | SetupAnswer> {
    const found = (await this.capabilities(slug)).find((each) => each.module === module);
    return (
      found ?? {
        status: HTTP.notFound,
        body: { error: `the application ${slug} has no capability by that name`, reason: 'unknown_capability' },
      }
    );
  }

  /** One capability's state, as the owner or a shared person is told it. */
  private async stateOf(slug: string, found: Found, owner: boolean): Promise<CapabilityShared | CapabilityOwned> {
    const { module, manifest, capability } = found;
    const names = await this.deps.secretNames(module);
    const keySet = manifest.secrets.every((name) => names.includes(name));
    const meter = manifest.cost.model === 'metered' ? this.deps.meterState(module) : 'enabled';
    let why: OffReason | undefined;
    if (meter === 'unavailable') why = 'meter_broken';
    else if (!keySet) why = 'no_key';
    else if (meter === 'disabled') why = 'not_enabled';
    const on = why === undefined;
    const shared: CapabilityShared = {
      id: capability.id,
      module,
      title: capability.title,
      on,
      restart: on && this.deps.launchedWithout(slug, module),
    };
    if (!owner) return shared;
    const caps = this.deps.caps(module);
    const spent = this.deps.spent(module);
    const settings = capability.settings.map((field): FieldState => {
      if (field.kind === 'secret') return { ...field, stored: names.includes(field.name) };
      const usd = caps?.[field.cap];
      const value = usd === undefined || found.unitUsd <= 0 ? field.default : Math.round(usd / found.unitUsd);
      return { ...field, value };
    });
    return {
      ...shared,
      enables: capability.enables,
      ...(why === undefined ? {} : { why }),
      settings,
      unitUsd: found.unitUsd,
      ...(spent === undefined ? {} : { spent }),
      ...(capability.test === undefined ? {} : { test: { label: capability.test.label, says: capability.test.says } }),
    };
  }

  /** `GET /v1/modules/setup?app=`: every capability of the application's team. */
  async status(slug: string, owner: boolean): Promise<SetupAnswer> {
    const found = await this.capabilities(slug);
    const capabilities = await Promise.all(found.map((each) => this.stateOf(slug, each, owner)));
    return { status: HTTP.ok, body: { owner, capabilities } };
  }

  /** The meter's caps after a save: each limit given, else its value now, else its default; in USD. */
  private capsAfter(found: Found, limits: ReadonlyMap<string, number>): Caps {
    const now = this.deps.caps(found.module);
    const usd = (cap: keyof Caps): number => {
      const given = limits.get(cap);
      if (given !== undefined) return usdOf(given, found.unitUsd);
      const held = now?.[cap];
      if (held !== undefined) return held;
      const field = found.capability.settings.find((each) => each.kind === 'limit' && each.cap === cap);
      return usdOf(field?.kind === 'limit' ? field.default : 0, found.unitUsd);
    };
    return { conversation: usd('conversation'), day: usd('day'), month: usd('month') };
  }

  /** `POST /v1/modules/setup?app=` (the owner's): secrets, limits, or both; answered with the capability's state. */
  async save(slug: string, body: unknown): Promise<SetupAnswer> {
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'capability' && k !== 'values'))
      return bad('the body must be {capability, values}');
    const found = await this.named(slug, body['capability']);
    if ('status' in found) return found;
    const values = valuesOf(found, body['values']);
    if ('status' in values) return values;
    // A meter file that does not parse is refused with its repair (review m4), never a failure of the route.
    if (found.manifest.cost.model === 'metered' && this.deps.meterState(found.module) === 'unavailable')
      return { status: HTTP.conflict, body: { error: METER_BROKEN, reason: 'meter_broken' } };
    // The limits first: a refusal of them stores nothing, so a key is never stored with limits the owner did not get.
    const metered = found.manifest.cost.model === 'metered';
    if (metered && (values.limits.size > 0 || this.deps.meterState(found.module) === 'disabled')) {
      const caps = this.capsAfter(found, values.limits);
      const enabled = await this.deps.enable(found.module, caps);
      if (!enabled.ok) return { status: HTTP.conflict, body: { error: enabled.detail, reason: enabled.reason } };
    }
    // One after another: the store holds one lock, and a second writer at once would be refused.
    await [...values.secrets].reduce(
      (before, [name, value]) => before.then(() => this.deps.storeSecret(found.module, name, value)),
      Promise.resolve(),
    );
    this.deps.log('modules.setup_saved', {
      app: slug,
      capability: found.capability.id,
      module: found.module,
      secrets: [...values.secrets.keys()],
      limits: Object.fromEntries(values.limits),
    });
    return { status: HTTP.ok, body: await this.stateOf(slug, found, true) };
  }

  /** A test call's outcome in the page's words. */
  private static answerOf(outcome: CallOutcome): TestAnswer {
    return outcome.ok ? { ok: true, lines: testLines(outcome.result) } : testFailure(outcome);
  }

  /** `POST /v1/modules/test?app=` (the owner's): the manifest's test, at most one at a time and one every TEST_GAP_MS. */
  async test(slug: string, body: unknown): Promise<SetupAnswer> {
    if (!isRecord(body) || Object.keys(body).join(',') !== 'capability') return bad('the body must be {capability}');
    const found = await this.named(slug, body['capability']);
    if ('status' in found) return found;
    const { test } = found.capability;
    if (test === undefined)
      return { status: HTTP.notFound, body: { error: `${found.capability.id} has no test`, reason: 'no_test' } };
    const wait = this.lastTest + TEST_GAP_MS - this.deps.now();
    if (this.testing || wait > 0)
      return {
        status: HTTP.tooMany,
        body: { error: 'a test ran a moment ago; try again in a few seconds', reason: 'busy' },
        retryAfter: Math.max(1, Math.ceil(wait / MS_PER_SECOND)),
      };
    // Claimed before any await, so that a second request that arrives meanwhile finds it taken (review I1).
    const before = this.lastTest;
    this.testing = true;
    this.lastTest = this.deps.now();
    try {
      const state = await this.stateOf(slug, found, true);
      if (!state.on) {
        // Nothing was called: the gap is not spent.
        this.lastTest = before;
        return {
          status: HTTP.ok,
          body: failureOf('not_set_up', 'It is not set up yet. Save its key and limits first.'),
        };
      }
      const answer = ModuleSetup.answerOf(await this.deps.call(found.module, test.tool, test.arguments));
      this.deps.log('modules.setup_tested', {
        app: slug,
        capability: found.capability.id,
        ok: answer.ok,
        ...(answer.ok ? {} : { failure: answer.failure }),
      });
      return { status: HTTP.ok, body: answer };
    } finally {
      this.testing = false;
    }
  }
}
