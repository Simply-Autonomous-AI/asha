// What Chat can do on this server, as the page shows it (docs/plans/chat.md, "Capabilities"; the owner, 2026-12-19: "The UX
// should make it clear what is and is not enabled and when user clicks one of the disabled features, then they get the
// dialog to input the required config and keys"). Everything here is drawn from the server's description of each
// capability (contract 1.6, `host.modules`): its title, the sentence of what it enables, its fields and its test. No word
// or number of any provider is in this file, so a new provider needs no new page.
//
// - THE PILLS. One in the header for each capability that is off ("Web search off"), or set up and waiting for Chat to start
//   again ("Web search: restart"); none for one that is on, the state that needs nothing done. Shown to everyone. Pressed,
//   it opens the settings for the server's owner, and tells a person the server is shared with that only its owner can
//   turn it on: who fixes it, never a dead end (R282).
// - THE CARD'S FIX. A call not made because its capability is off (a search, a read) carries the same: the owner's
//   "Set up <title>", or the sentence for a person the server is shared with. A host without `modules.setup` (an older
//   server) is given the two commands to run at the machine, each with Copy.
// - THE SETTINGS. The owner's dialog: one password field for each secret, never filled back (the server says only whether
//   one is stored) and emptied at Save; one slider for each limit, in the capability's own unit, with its most cost
//   beside it; Save; Restart Chat when the running team started before; and its test, whose words say what it costs.

import type { ApplicationHost, CapabilityField, CapabilityState } from '../../../src/app-kit/contract.js';
import { openModal, type Modal } from './dialog.js';
import { button, el, show } from './dom.js';
import { TAVILY_STEPS } from './not-sent.js';
import { commandWithCopy } from './page-views.js';

/** Dollars kept to the micro-dollar, so 1,000 × $0.008 is $8 and never $8.000000000000002. */
const MICRO = 1_000_000;
const usdOf = (units: number, unitUsd: number): number => Math.round(units * unitUsd * MICRO) / MICRO;
const CENTS = 2;
const MILLS = 3;
const money = (usd: number): string => `$${usd.toFixed(usd < 1 ? MILLS : CENTS)}`;

/** What a secret field says once one is stored: never the value. */
const STORED = 'One is stored. Paste a new one to replace it.';
const SAVE_FAILED = 'Not saved';

/** The sentence a person the server is shared with is told of a capability that is off. */
export const sharedWords = (title: string): string => `${title} is off on this server. Only its owner can turn it on.`;

/** The pill's words for a capability: off, set up and waiting for a start, or on (review I2: what is on is said too). */
export function pillWords(capability: CapabilityState): string {
  if (!capability.on) return `${capability.title} off`;
  return capability.restart ? `${capability.title}: restart` : `${capability.title} on`;
}

/** What a field of a kind this page does not know is: left out, never drawn as another kind (review m1). */
const KINDS: readonly string[] = ['secret', 'limit'];
// A newer server may send a kind the type of this page does not name: the field is read as the server sent it.
const drawable = (field: CapabilityField): boolean => KINDS.includes((field as { readonly kind: string }).kind);

/** A limit's line beside its slider: how many of the unit, and what they cost at most. */
export function limitWords(field: Extract<CapabilityField, { kind: 'limit' }>, value: number, unitUsd: number): string {
  const count = `${value.toLocaleString('en-US')} ${value === 1 ? field.unit : field.units}`;
  return unitUsd > 0 ? `${count} (at most ${money(usdOf(value, unitUsd))})` : count;
}

export interface CapabilitiesOn {
  /** Starts the team again: the running one gets a capability only when it starts. */
  readonly restart: () => void;
  /** Where focus goes when the dialog closes and what opened it is gone. */
  readonly focusWhenGone: () => HTMLElement;
}

export interface Capabilities {
  /** The pills, for the header: one element whose children are drawn again at each read. */
  readonly pills: HTMLElement;
  /** What a card of a call not made because `module`'s capability is off carries: its fix. */
  offAction(doc: Document, module: string): HTMLElement;
  /** Reads the state again and draws the pills. */
  refresh(): Promise<void>;
  /** Opens the settings of the capability `module` provides (the owner's), or tells a shared person who can. */
  open(module: string): void;
  destroy(): void;
}

/** One field drawn: its element, and the value it holds for a save (a typed secret, or a limit), undefined for none. */
interface DrawnField {
  readonly root: HTMLElement;
  readonly name: string;
  readonly value: () => string | number | undefined;
  /** Empties a secret's field: nothing on the page holds a secret after Save is pressed. */
  readonly clear: () => void;
}

/** A secret's field: a password field, never filled back, and its help line. */
function secretField(doc: Document, field: Extract<CapabilityField, { kind: 'secret' }>): DrawnField {
  const input = el(doc, 'input', 'c-capability__secret');
  input.setAttribute('type', 'password');
  input.setAttribute('autocomplete', 'new-password');
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('placeholder', field.stored ? STORED : `Paste your ${field.label}`);
  const root = el(doc, 'label', 'c-capability__field');
  root.append(
    el(doc, 'span', 'c-capability__label', field.label),
    input,
    el(doc, 'span', 'c-notice__meta', field.help),
  );
  return {
    root,
    name: field.name,
    value: () => {
      const typed = input.value.trim();
      return typed === '' ? undefined : typed;
    },
    clear: () => {
      input.value = '';
      input.setAttribute('placeholder', STORED);
    },
  };
}

/** A limit's field: a slider of the capability's unit, and what it comes to. */
function limitField(doc: Document, field: Extract<CapabilityField, { kind: 'limit' }>, unitUsd: number): DrawnField {
  const range = el(doc, 'input');
  // Attributes, which every engine reflects: the range is the attributes, and the value starts as the server's.
  range.setAttribute('type', 'range');
  range.setAttribute('min', String(field.min));
  range.setAttribute('max', String(field.max));
  range.setAttribute('step', String(field.step));
  range.setAttribute('data-cap', field.cap);
  range.value = String(field.value);
  const said = el(doc, 'output', 'c-capability__said');
  const write = (): void => {
    said.textContent = limitWords(field, Number(range.value), unitUsd);
  };
  range.addEventListener('input', write);
  write();
  const root = el(doc, 'label', 'c-capability__slider');
  root.append(el(doc, 'span', 'c-capability__label', field.label), range, said);
  return { root, name: field.cap, value: () => Number(range.value), clear: () => undefined };
}

export function createCapabilities(
  doc: Document,
  modalRoot: HTMLElement,
  host: ApplicationHost,
  on: CapabilitiesOn,
): Capabilities {
  let read: { readonly owner: boolean; readonly capabilities: readonly CapabilityState[] } | undefined;
  let closed = false;
  /** Whether the page closed: read through a call, since an await may have passed since it was last read. */
  const ended = (): boolean => closed;
  let modal: Modal | undefined;
  const pills = el(doc, 'span', 'c-capability__pills');

  const ofModule = (module: string): CapabilityState | undefined =>
    read?.capabilities.find((capability) => capability.module === module);

  const draw = (): void => {
    pills.replaceChildren(
      ...(read?.capabilities ?? []).map((capability) => {
        const words = pillWords(capability);
        const tone = capability.on && !capability.restart ? 'c-chip--online' : 'c-chip--off';
        // One that is on is the owner's way back to its settings; to a person the server is shared with it is a state alone.
        if (capability.on && read?.owner !== true) return el(doc, 'span', `c-chip ${tone} c-capability__pill`, words);
        const pill = button(doc, `c-chip ${tone} c-capability__pill`, words, () => {
          open(capability.module);
        });
        pill.setAttribute('aria-haspopup', 'dialog');
        return pill;
      }),
    );
  };

  async function refresh(): Promise<void> {
    const { modules } = host;
    if (modules === undefined || closed) return;
    const state = await modules.state();
    // A server that cannot say keeps the pills as they were: nothing is claimed that was not read.
    if (ended() || !state.ok) return;
    read = { owner: state.owner, capabilities: state.capabilities };
    draw();
  }

  /** A dialog with words and Close alone. */
  function tell(title: string, message: string, content: readonly Node[] = []): void {
    modal = openModal(modalRoot, {
      title,
      message,
      content,
      confirm: {
        label: 'Close',
        className: 'c-btn c-btn--primary',
        press: (m) => {
          m.close();
        },
      },
      focusWhenGone: on.focusWhenGone,
    });
  }

  /**
   * What a host that cannot set up a capability from the page is told: an older server, whose one capability is Tavily's
   * web search, gets its two commands with Copy; any other module, that the server's asha must be updated (review m7).
   */
  function tellCommands(module: string): void {
    if (module !== 'tavily') {
      tell(
        'Not set up',
        'This server cannot be set up from this page. Update asha on the server, then open Chat again.',
      );
      return;
    }
    const steps = TAVILY_STEPS.map((step) => {
      const block = el(doc, 'div');
      block.append(el(doc, 'div', '', step.what), commandWithCopy(doc, step.command));
      return block;
    });
    tell(
      'Web search is off',
      'This server cannot be set up from this page. Run these two commands at the machine:',
      steps,
    );
  }

  /** The owner's settings of one capability, drawn from its description. */
  function settings(described: CapabilityState): void {
    const read = { ...described, settings: (described.settings ?? []).filter(drawable) };
    const { modules } = host;
    if (modules === undefined) return;
    const unitUsd = read.unitUsd ?? 0;
    const fields = read.settings.map((field) =>
      field.kind === 'secret' ? secretField(doc, field) : limitField(doc, field, unitUsd),
    );
    const secrets = fields.filter((_, i) => read.settings[i]?.kind === 'secret');
    const limits = fields.filter((_, i) => read.settings[i]?.kind === 'limit');
    const fieldset = el(doc, 'fieldset', 'c-capability__limits');
    fieldset.append(el(doc, 'legend', '', 'Limits'), ...limits.map((field) => field.root));
    const spent =
      read.spent === undefined
        ? []
        : [
            el(
              doc,
              'p',
              'c-notice__meta',
              `Used so far: ${money(read.spent.day)} today, ${money(read.spent.month)} this month.`,
            ),
          ];
    const status = el(doc, 'div', 'c-capability__status');
    status.setAttribute('role', 'status');
    const lines = el(doc, 'ul', 'c-capability__lines');
    const restart = button(doc, 'c-retry', 'Restart Chat', () => {
      modal?.close();
      on.restart();
    });
    show(restart, read.restart);
    const say = (text: string, tone: '' | 'ok' | 'err', rest: readonly string[] = []): void => {
      status.className = tone === '' ? 'c-capability__status' : `c-capability__status ${tone}`;
      status.textContent = text;
      lines.replaceChildren(...rest.map((line) => el(doc, 'li', '', line)));
    };
    // A meter file that does not parse is no setting of the page's: its fix is said at once (review m4, R282).
    if (read.why === 'meter_broken')
      say(
        "This server's metering.json does not parse, so no limit can be set. At the machine, repair it or move it aside (it is in asha's home), then save again.",
        'err',
      );

    let testing = false;
    const runTest = async (): Promise<void> => {
      testing = true;
      tester.disabled = true;
      say('Testing\u{2026}', '');
      try {
        const done = await modules.test(read.module);
        if (ended()) return;
        if (!done.ok) {
          // The first test may build the module's image, longer than a call over the website waits (review m5).
          say(
            done.reason === 'timeout'
              ? 'No answer yet: the first test may still be getting ready on the server. Try again in a minute.'
              : `The test could not be run: ${done.detail}`,
            'err',
          );
          return;
        }
        if (!done.test.ok) {
          say(done.test.detail, 'err');
          return;
        }
        const [first, ...rest] = done.test.lines;
        say(first ?? '', 'ok', rest);
        await refresh();
      } catch (error) {
        say(`The test could not be run: ${error instanceof Error ? error.message : String(error)}`, 'err');
      } finally {
        testing = false;
        tester.disabled = false;
      }
    };
    const tester = button(doc, 'c-retry', read.test?.label ?? 'Test', () => {
      if (!testing && !closed) void runTest();
    });
    show(tester, read.test !== undefined);
    const tests = el(doc, 'div', 'c-capability__test');
    tests.append(tester, restart, el(doc, 'span', 'c-notice__meta', read.test?.says ?? ''));

    /** Saves what the fields hold, and says what came of it in the dialog. */
    const save = async (m: Modal, values: Readonly<Record<string, string | number>>): Promise<void> => {
      try {
        const done = await modules.save(read.module, values);
        if (ended()) return;
        m.resume(done.ok ? undefined : `${SAVE_FAILED}: ${done.detail}`);
        if (!done.ok) return;
        const then = read.test === undefined ? 'Saved.' : 'Saved. Test it to see that it works.';
        say(done.capability.restart ? 'Saved. It turns on when Chat starts again: press Restart Chat.' : then, 'ok');
        show(restart, done.capability.restart);
        await refresh();
      } catch (error) {
        if (!ended()) m.resume(`${SAVE_FAILED}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    modal = openModal(modalRoot, {
      title: read.title,
      message: read.enables ?? read.title,
      content: [
        ...secrets.map((field) => field.root),
        ...(limits.length === 0 ? [] : [fieldset]),
        ...spent,
        tests,
        status,
        lines,
      ],
      modifier: 'c-modal--wide',
      cancelLabel: 'Close',
      confirm: {
        label: 'Save',
        className: 'c-btn c-btn--primary',
        press: (m) => {
          const values = Object.fromEntries(
            fields.flatMap((field) => {
              const value = field.value();
              return value === undefined ? [] : [[field.name, value] as const];
            }),
          );
          // Every secret leaves its field at once, saved or not: nothing on the page holds one after this press.
          secrets.forEach((field) => {
            field.clear();
          });
          const missing = read.settings.find(
            (field) => field.kind === 'secret' && !field.stored && !(field.name in values),
          );
          if (missing !== undefined) {
            say(`Paste ${missing.label} first.`, 'err');
            return;
          }
          m.wait('Saving\u{2026}');
          void save(m, values);
        },
      },
      focusWhenGone: on.focusWhenGone,
    });
  }

  async function openAfterRead(module: string): Promise<void> {
    await refresh();
    if (ofModule(module) !== undefined) open(module);
  }

  function open(module: string): void {
    if (closed) return;
    if (host.modules === undefined) {
      tellCommands(module);
      return;
    }
    const capability = ofModule(module);
    if (read === undefined || capability === undefined) {
      // Not read yet, or a module the server did not describe: read, then open what it says.
      void openAfterRead(module);
      return;
    }
    if (!read.owner)
      tell(capability.title, capability.on ? `${capability.title} is on.` : sharedWords(capability.title));
    else settings(capability);
  }

  return {
    pills,
    offAction(d: Document, module: string): HTMLElement {
      const capability = ofModule(module);
      if (read !== undefined && !read.owner)
        return el(d, 'p', 'c-notice__meta', sharedWords(capability?.title ?? 'It'));
      return button(d, 'c-retry', `Set up ${capability?.title.toLowerCase() ?? 'this'}`, () => {
        open(module);
      });
    },
    refresh,
    open,
    destroy() {
      closed = true;
      modal?.close();
      pills.remove();
    },
  };
}
