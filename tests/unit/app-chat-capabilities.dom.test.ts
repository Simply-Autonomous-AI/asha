// What Chat can do on a server, on the page (docs/plans/chat.md, "Capabilities"; the owner, 2026-12-19): a pill for each
// capability that is off, to everyone, and none for one that is on; the owner's settings drawn from the server's
// description alone (a password field for each secret, never filled back and emptied at Save, a slider for each limit in
// its own unit with its cost, Save, Restart Chat, and its test, whose answer is shown); a shared person told who can turn
// it on; an older host given the commands with Copy; and a card of a call not made because its capability is off, with
// the same fix under its head. Two capabilities, web search and a second provider the page has no word of (stock quotes),
// are drawn alike. On the apps' fake DOM (tests/fixtures/apps/app-dom.ts) in its strict window, with a scripted host.

import { describe, expect, it } from 'vitest';

import type {
  ApplicationHost,
  CapabilityState,
  CapabilityTest,
  Done,
  ModuleSetupApi,
} from '../../src/app-kit/contract.js';
import {
  createCapabilities,
  limitWords,
  pillWords,
  sharedWords,
  type Capabilities,
} from '../../modules/app_chat/src/capabilities.js';
import { readCard, searchCard } from '../../modules/app_chat/src/cards.js';
import { readMessage } from '../../modules/app_chat/src/shapes.js';
import { asFake, asHtml, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';
import { FakeEvent } from '../helpers/fake-dom.js';

/** A credit's price, and the most of a month: Tavily's manifest's. */
const CREDIT_USD = 0.008;
const MONTH_MAX = 3_125;
const MONTH_2000 = 2_000;
const TURNS = 10;
const AT = '2026-12-19T10:00:00.000Z';

const limit = (cap: string, label: string, max: number, value: number, unit = 'search', units = 'searches') =>
  ({ kind: 'limit', cap, label, unit, units, min: 0, max, step: 1, default: value, value }) as const;

const WEB_OFF: CapabilityState = {
  id: 'web-search',
  module: 'tavily',
  title: 'Web search',
  on: false,
  restart: false,
  why: 'no_key',
  enables: 'Search the web with Tavily.',
  unitUsd: CREDIT_USD,
  settings: [
    { kind: 'secret', name: 'TAVILY_API_KEY', label: 'Tavily API key', help: 'From app.tavily.com.', stored: false },
    limit('conversation', 'Per chat', 200, 50),
    limit('day', 'Per day', 1_000, 125),
    limit('month', 'Per month', MONTH_MAX, 1_000),
  ],
  test: { label: 'Test the key', says: 'Uses one Tavily credit.' },
};
const WEB_ON: CapabilityState = {
  ...WEB_OFF,
  on: true,
  settings: (WEB_OFF.settings ?? []).map((f) => (f.kind === 'secret' ? { ...f, stored: true } : f)),
};
delete (WEB_ON as { why?: unknown }).why;
const QUOTES_OFF: CapabilityState = {
  id: 'stock-quotes',
  module: 'quotes',
  title: 'Stock quotes',
  on: false,
  restart: false,
  why: 'no_key',
  enables: 'Look up the latest price of a stock.',
  unitUsd: CREDIT_USD,
  settings: [
    {
      kind: 'secret',
      name: 'QUOTES_API_KEY',
      label: 'Quotes API key',
      help: 'From your quotes account.',
      stored: false,
    },
    limit('day', 'Per day', 500, 100, 'quote', 'quotes'),
  ],
};
const shared = (state: CapabilityState): CapabilityState => ({
  id: state.id,
  module: state.module,
  title: state.title,
  on: state.on,
  restart: state.restart,
});

/** A scripted `modules.setup`: what `state` answers, and every save and test it was asked for. */
function scripted(initial: { owner: boolean; capabilities: CapabilityState[] }, test?: CapabilityTest) {
  const state = { ...initial };
  const saves: { capability: string; values: unknown }[] = [];
  const tests: string[] = [];
  const api: ModuleSetupApi = {
    state: () => Promise.resolve({ ok: true, ...state }),
    save: (capability, values) => {
      saves.push({ capability, values });
      const saved: CapabilityState = { ...WEB_ON, restart: true };
      state.capabilities = [saved, ...state.capabilities.slice(1)];
      return Promise.resolve<Done<{ capability: CapabilityState }>>({ ok: true, capability: saved });
    },
    test: (capability) => {
      tests.push(capability);
      return Promise.resolve<Done<{ test: CapabilityTest }>>({
        ok: true,
        test: test ?? { ok: true, lines: ['The key works. The first results:', 'Headline one \u{2014} news.example'] },
      });
    },
  };
  return { api, saves, tests };
}

async function rig(modules: ModuleSetupApi | undefined) {
  const win = strictWindow();
  const doc = win.document.asDocument();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const host = { capabilities: [], ...(modules === undefined ? {} : { modules }) } as unknown as ApplicationHost;
  const restarts: string[] = [];
  const view: Capabilities = createCapabilities(doc, asHtml(root), host, {
    restart: () => {
      restarts.push('restart');
    },
    focusWhenGone: () => asHtml(root),
  });
  root.append(view.pills as unknown as AppElement);
  await view.refresh();
  return { win, doc, root, view, restarts };
}

const settle = (): Promise<void> =>
  Array.from({ length: TURNS }).reduce<Promise<void>>((turn) => turn.then(() => undefined), Promise.resolve());
const buttonNamed = (root: AppElement, text: string): AppElement => {
  const found = root.byTag('button').find((b) => b.textContent === text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};
const pillsOf = (r: Awaited<ReturnType<typeof rig>>): string[] =>
  asFake(r.view.pills)
    .byTag('button')
    .map((b) => b.textContent);

describe('the pills', () => {
  it('say "<title> off", "<title>: restart" once set and the team is older, and on while on', () => {
    expect(pillWords(WEB_OFF)).toBe('Web search off');
    expect(pillWords({ ...WEB_ON, restart: true })).toBe('Web search: restart');
    expect(pillWords(WEB_ON)).toBe('Web search on');
  });

  it('show one pill for each capability that is off, to the owner and a shared person alike, and on for one that is on', async () => {
    const owner = await rig(scripted({ owner: true, capabilities: [WEB_OFF, QUOTES_OFF] }).api);
    expect(pillsOf(owner)).toEqual(['Web search off', 'Stock quotes off']);
    const theirs = await rig(scripted({ owner: false, capabilities: [shared(WEB_OFF), shared(QUOTES_OFF)] }).api);
    expect(pillsOf(theirs)).toEqual(['Web search off', 'Stock quotes off']);
    const on = await rig(scripted({ owner: true, capabilities: [WEB_ON, QUOTES_OFF] }).api);
    expect(pillsOf(on)).toEqual(['Web search on', 'Stock quotes off']);
    // To a person the server is shared with, one that is on is a state, not a button.
    const theirsOn = await rig(scripted({ owner: false, capabilities: [shared(WEB_ON)] }).api);
    expect(pillsOf(theirsOn)).toEqual([]);
    expect(asFake(theirsOn.view.pills).textContent).toBe('Web search on');
  });
});

describe("the owner's settings, drawn from the description", () => {
  it('opens from a pill with an empty password field for each secret and a slider for each limit, in its own unit', async () => {
    const r = await rig(scripted({ owner: true, capabilities: [WEB_ON, QUOTES_OFF] }).api);
    buttonNamed(asFake(r.view.pills), 'Stock quotes off').click();
    const [secret] = r.root.byClass('c-capability__secret');
    expect(secret?.getAttribute('autocomplete')).toBe('new-password');
    expect([secret?.getAttribute('type'), secret?.value, secret?.getAttribute('placeholder')]).toEqual([
      'password',
      '',
      'Paste your Quotes API key',
    ]);
    expect(r.root.byClass('c-capability__said').map((said) => said.textContent)).toEqual([
      '100 quotes (at most $0.800)',
    ]);
    expect(r.root.textContent).toContain('Look up the latest price of a stock.');
    // It has no test: no test button is shown.
    expect(buttonNamed(r.root, 'Test').hidden).toBe(true);
  });

  it("keeps the settings of one that is on within the owner's reach: its pill opens them (review I2)", async () => {
    const r = await rig(scripted({ owner: true, capabilities: [WEB_ON] }).api);
    buttonNamed(asFake(r.view.pills), 'Web search on').click();
    expect(r.root.byClass('c-capability__said')).toHaveLength(3);
    expect(buttonNamed(r.root, 'Test the key').hidden).toBe(false);
  });

  it('leaves out a field of a kind this page does not know, and draws the rest (review m1)', async () => {
    const odd = {
      ...WEB_ON,
      settings: [...(WEB_ON.settings ?? []), { kind: 'choice', name: 'region' }],
    } as unknown as CapabilityState;
    const r = await rig(scripted({ owner: true, capabilities: [odd] }).api);
    r.view.open('tavily');
    expect(r.root.byClass('c-capability__said')).toHaveLength(3);
    expect(r.root.byTag('input').map((input) => input.getAttribute('type'))).toEqual([
      'password',
      'range',
      'range',
      'range',
    ]);
  });

  it('never fills a stored secret back: the field says one is stored', async () => {
    const r = await rig(scripted({ owner: true, capabilities: [WEB_ON] }).api);
    r.view.open('tavily');
    const [secret] = r.root.byClass('c-capability__secret');
    expect([secret?.value, secret?.getAttribute('placeholder')]).toEqual([
      '',
      'One is stored. Paste a new one to replace it.',
    ]);
  });

  it('saves the typed secret and every limit once, empties the field at the press, and offers Restart Chat', async () => {
    const s = scripted({ owner: true, capabilities: [WEB_OFF] });
    const r = await rig(s.api);
    buttonNamed(asFake(r.view.pills), 'Web search off').click();
    const [secret] = r.root.byClass('c-capability__secret');
    if (secret === undefined) throw new Error('no secret field');
    secret.value = 'tvly-test-not-a-real-key';
    const [month] = r.root.byTag('input').filter((input) => input.getAttribute('data-cap') === 'month');
    if (month === undefined) throw new Error('no month slider');
    month.value = String(MONTH_2000);
    month.dispatch(new FakeEvent('input'));
    expect(r.root.byClass('c-capability__said').at(-1)?.textContent).toBe('2,000 searches (at most $16.00)');
    buttonNamed(r.root, 'Save').click();
    expect(secret.value).toBe('');
    await settle();
    expect(s.saves).toEqual([
      {
        capability: 'tavily',
        values: { TAVILY_API_KEY: 'tvly-test-not-a-real-key', conversation: 50, day: 125, month: MONTH_2000 },
      },
    ]);
    expect(r.root.byClass('c-capability__status')[0]?.textContent).toBe(
      'Saved. It turns on when Chat starts again: press Restart Chat.',
    );
    expect(pillsOf(r)).toEqual(['Web search: restart']);
    buttonNamed(r.root, 'Restart Chat').click();
    expect(r.restarts).toEqual(['restart']);
  });

  it('asks for a secret that is not stored before a save, and sends nothing', async () => {
    const s = scripted({ owner: true, capabilities: [WEB_OFF] });
    const r = await rig(s.api);
    r.view.open('tavily');
    buttonNamed(r.root, 'Save').click();
    await settle();
    expect(s.saves).toEqual([]);
    expect(r.root.byClass('c-capability__status')[0]?.textContent).toBe('Paste Tavily API key first.');
  });

  it("runs its test with the description's words, and shows the lines or the failure's fix", async () => {
    const s = scripted({ owner: true, capabilities: [WEB_ON] });
    const r = await rig(s.api);
    r.view.open('tavily');
    expect(r.root.textContent).toContain('Uses one Tavily credit.');
    buttonNamed(r.root, 'Test the key').click();
    await settle();
    expect(s.tests).toEqual(['tavily']);
    expect(r.root.byClass('c-capability__status')[0]?.textContent).toBe('The key works. The first results:');
    expect(r.root.byClass('c-capability__lines')[0]?.textContent).toBe('Headline one \u{2014} news.example');

    const detail = 'The provider refused the key. Copy it again from your account there, and save it.';
    const b = await rig(
      scripted({ owner: true, capabilities: [WEB_ON] }, { ok: false, failure: 'invalid_key', detail }).api,
    );
    b.view.open('tavily');
    buttonNamed(b.root, 'Test the key').click();
    await settle();
    const status = b.root.byClass('c-capability__status')[0];
    expect([status?.textContent, status?.classList.contains('err')]).toEqual([detail, true]);
  });

  it('writes a limit in its unit, singular for one, with its cost only when it has a price', () => {
    const day = limit('day', 'Per day', 10, 1, 'quote', 'quotes');
    expect([limitWords(day, 1, CREDIT_USD), limitWords(day, 2, 0)]).toEqual(['1 quote (at most $0.008)', '2 quotes']);
  });
});

describe('a shared person and an older host', () => {
  it('tells a shared person who can turn it on, with no field and no Save', async () => {
    const r = await rig(scripted({ owner: false, capabilities: [shared(WEB_OFF)] }).api);
    buttonNamed(asFake(r.view.pills), 'Web search off').click();
    expect(r.root.textContent).toContain(sharedWords('Web search'));
    expect(r.root.byClass('c-capability__secret')).toEqual([]);
    expect(r.root.byTag('button').map((b) => b.textContent)).not.toContain('Save');
  });

  it('gives a host without modules.setup the two commands with Copy (R282)', async () => {
    const r = await rig(undefined);
    r.view.open('tavily');
    expect(r.root.textContent).toContain('pbpaste | asha --set-secret module=tavily name=TAVILY_API_KEY');
    expect(
      r.root
        .byTag('button')
        .filter((b) => b.textContent === 'Copy')
        .map((b) => b.textContent),
    ).toEqual(['Copy', 'Copy']);
  });
});

describe('a card of a call not made because its capability is off', () => {
  it('reads `off: true` from the server, and nothing else as off', () => {
    const base = { query: 'news', at: AT, ok: false, results: 0, sites: 0 };
    const message = (searches: unknown[]) =>
      readMessage({
        id: 'r1',
        seq: 2,
        role: 'assistant',
        state: 'done',
        at: AT,
        parts: [],
        sources: [],
        searches,
        reads: [],
      });
    expect(message([{ ...base, off: true }])?.searches).toEqual([{ ...base, off: true }]);
    expect(message([{ ...base, off: 'yes' }])?.searches).toEqual([base]);
  });

  it("carries the owner's Set up <title> for the card's module, or the shared sentence, under its head", async () => {
    const owner = await rig(scripted({ owner: true, capabilities: [WEB_OFF] }).api);
    const card = asFake(
      searchCard(owner.doc, { query: 'news', at: AT, ok: false, results: 0, sites: 0, off: true }, false, (d, m) =>
        owner.view.offAction(d, m),
      ),
    );
    expect(card.byClass('c-toolcall__state')[0]?.textContent).toContain('off');
    const fix = card.byClass('c-toolcall__fix')[0];
    expect(fix?.textContent).toBe('Set up web search');
    fix?.click();
    await settle();
    expect(owner.root.byClass('c-capability__secret')).toHaveLength(1);

    const theirs = await rig(scripted({ owner: false, capabilities: [shared(WEB_OFF)] }).api);
    const read = asFake(
      readCard(
        theirs.doc,
        { urls: ['https://a.example/x'], at: AT, ok: false, chars: 0, failed: 1, off: true },
        false,
        (d, m) => theirs.view.offAction(d, m),
      ),
    );
    expect(read.byClass('c-toolcall__fix')[0]?.textContent).toBe(sharedWords('Web search'));
  });

  it('draws a failed search with no off mark as before: no fix', () => {
    const win = strictWindow();
    const card = asFake(
      searchCard(win.document.asDocument(), { query: 'news', at: AT, ok: false, results: 0, sites: 0 }, false, () => {
        throw new Error('no fix is asked of a search that was made');
      }),
    );
    expect(card.byClass('c-toolcall__fix')).toEqual([]);
    expect(card.textContent).toContain('failed');
  });
});
