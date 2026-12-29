// The Chat page's composer and what it shows when a message could not be sent (docs/plans/chat.md, Part 3): the box
// that grows to 140 px, where Enter sends and Shift+Enter is a line and the Enter that confirms a composition sends
// nothing, in the order of each engine; a message of invisible characters alone is blank; Send and Stop; the refusal in
// words of a text over 32,768 bytes, or over 40,000 once written as JSON; one text in the box for each chat for the life of
// the page, a new chat that has no id yet included, and a text put back as an event (a counter) that goes to its own chat,
// in front of what the box holds there, and waits for the end of a composition; the sender, which names the chat it sent
// for, keeps a key for a send that failed or whose answer was lost and takes a new one for any other, passes `start: true`
// and `onStart` to `say`, and settles only after `say` has answered; the nine reasons a prompt was not sent, a lost answer
// (`unconfirmed`), a send that cannot be tried again and a session that ended, each with its words written out here and
// no word for a button that is not there; the real host's refusals (a refused sign-in, a cut stream) read through the
// sender and the notice; the two Tavily commands for `module_off` alone (held equal to the CLI's flags); for every way a
// send can fail, that the person's words are still in their chat's box or come back to it, except the words of a lost
// answer, which stay in their notice alone; that words which did not go are sent from one place only (the composer says,
// with `retire`, when words put back are no longer in the box as they were put back, and the notice of a Try again goes
// at the press), counted in calls of `say` through the real composer, sender and notice; that a lost answer stays a lost
// answer when its repeat is refused, for any reason, until the message went (the sender remembers it with the key, and the
// same notice comes back with the same words and Try again); and random walks (a fixed seed, 400 walks) that count lost
// words, double sends and a message that may have arrived told as not sent, shown to see each by a stand-in page that has
// the fault. On the apps' fake DOM, a strict window each time (tests/fixtures/apps/app-dom.ts).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  CAPABILITIES,
  NOT_SENT,
  SEND_LABEL,
  type AgreementOffer,
  type ApplicationHost,
  type Attached,
  type Done,
  type LaunchStep,
  type NotSentReason,
  type Refusal,
  type SayOptions,
} from '../../src/app-kit/contract.js';
import { LocalHost } from '../../src/app-shell/local-host.js';
import { DaemonClient, PortalFailure } from '../../src/portal/client.js';
import {
  createComposer,
  createSender,
  newMessageKey,
  sizeProblem,
  type Composer,
  type SendResult,
  withTimeZone,
} from '../../modules/app_chat/src/composer.js';
import { MAX_TEXT_BYTES, MAX_TEXT_JSON_BYTES } from '../../modules/app_chat/src/dom.js';
import {
  FINAL_WORDS,
  NOT_SENT_WORDS,
  SIGNED_OUT_WORDS,
  TAVILY_STEPS,
  UNCONFIRMED_WORDS,
  failureOf,
  notSentNotice,
  retireNotice,
  type NotSentFailure,
  type NotSentOn,
} from '../../modules/app_chat/src/not-sent.js';
import type { ComposerOn, ComposerProps, PutBack } from '../../modules/app_chat/src/shapes.js';
import { FakeEvent, type FakeElement, type FakeEngine } from '../helpers/fake-dom.js';
import { FakeDaemonClient, streamOf } from '../helpers/fake-daemon-client.js';
import { asHtml, strictWindow, type AppWindow } from '../fixtures/apps/app-dom.js';

const ROOT = join(import.meta.dirname, '..', '..');
const ELLIPSIS = '\u{2026}';
const ENGINES: readonly FakeEngine[] = ['chromium', 'firefox', 'webkit'];

/** The element a query found, or a failure naming what was looked for. */
function found(node: FakeElement | null, what: string): FakeElement {
  if (node === null) throw new Error(`the composer has no ${what}`);
  return node;
}

/** The put-backs of one test, each with the next number, as the page counts them. */
function counter(): (text: string, chat?: string, take?: true) => PutBack {
  let n = 0;
  return (text, chat, take) => {
    n += 1;
    return { text, n, ...(chat === undefined ? {} : { chat }), ...(take === undefined ? {} : { take }) };
  };
}

interface Rig {
  readonly win: AppWindow;
  readonly root: FakeElement;
  readonly view: Composer;
  /** What `on.send` was given, in order, with the chat each was written for. */
  readonly sent: string[];
  readonly sentFor: (string | undefined)[];
  /** One entry for each `on.stop`. */
  readonly stopped: string[];
  /** The numbers `on.retire` was given, in order. */
  readonly retired: number[];
  readonly field: FakeElement;
  readonly sendButton: FakeElement;
  readonly stopButton: FakeElement;
  /** The props handed to `update`: the quiet ones but for `props`. */
  readonly set: (props?: Partial<ComposerProps>) => void;
  /** Whether a node and everything above it up to the root is shown. */
  readonly shown: (node: FakeElement) => boolean;
}

/** A composer in a strict window of `engine`, its props the quiet ones but for `props`, its handlers recording. */
function mount(props: Partial<ComposerProps> = {}, engine: FakeEngine = 'chromium', send?: ComposerOn['send']): Rig {
  const win = strictWindow({ engine });
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const sent: string[] = [];
  const sentFor: (string | undefined)[] = [];
  const stopped: string[] = [];
  const retired: number[] = [];
  const on: ComposerOn = {
    send:
      send ??
      ((text, chat) => {
        sent.push(text);
        sentFor.push(chat);
      }),
    stop: () => {
      stopped.push('stop');
    },
    retire: (n) => {
      retired.push(n);
    },
  };
  const view = createComposer(asHtml(root), { busy: false, ...props }, on);
  return {
    win,
    root,
    view,
    sent,
    sentFor,
    stopped,
    retired,
    field: found(root.querySelector('textarea'), 'box'),
    sendButton: found(root.querySelector('.c-send'), 'Send button'),
    stopButton: found(root.querySelector('.c-stop'), 'Stop button'),
    set: (next = {}) => {
      view.update({ busy: false, ...next });
    },
    shown: (node) => {
      for (let at: FakeElement | null = node; at !== null && at !== root; at = at.parentElement)
        if (at.hidden) return false;
      return true;
    },
  };
}

/** A person's typing: focus in the box, then the text. */
function type(rig: Rig, text: string): void {
  rig.field.focus();
  rig.field.insertText(text);
}

/** The words of a node's own text and every child's, as one string. */
const words = (node: FakeElement): string => node.textContent;

describe('the composer: what it draws', () => {
  it('is the mock’s box: a named textarea, a Send button with its icon, and a Stop button hidden until a reply is written', () => {
    const rig = mount();
    expect(rig.root.classList.contains('c-composer')).toBe(true);
    const inner = found(rig.root.querySelector('.c-composer__inner'), 'inner');
    const box = found(inner.querySelector('.c-composer__box'), 'box row');
    expect(box.children.map((child) => [child.tagName, child.className])).toEqual([
      ['TEXTAREA', ''],
      ['BUTTON', 'c-stop'],
      ['BUTTON', 'c-send'],
    ]);
    expect([
      rig.field.getAttribute('rows'),
      rig.field.getAttribute('aria-label'),
      rig.field.getAttribute('placeholder'),
    ]).toEqual(['1', 'Message Chat', `Message Chat${ELLIPSIS}`]);
    expect([
      rig.sendButton.getAttribute('type'),
      rig.sendButton.getAttribute('aria-label'),
      rig.sendButton.getAttribute('title'),
      rig.sendButton.children.map((child) => [child.tagName, child.getAttribute('aria-hidden')]),
    ]).toEqual(['button', 'Send', 'Send', [['svg', 'true']]]);
    expect([
      rig.stopButton.getAttribute('type'),
      rig.stopButton.getAttribute('aria-label'),
      rig.stopButton.hidden,
      rig.stopButton.children.map((child) => [child.tagName, child.getAttribute('aria-hidden'), child.textContent]),
    ]).toEqual([
      'button',
      'Stop',
      true,
      [
        ['I', 'true', ''],
        ['SPAN', null, 'Stop'],
      ],
    ]);
  });

  it('shows Stop while a reply is being written and Send always, and Stop presses once and gives the focus back to the box', () => {
    const rig = mount({ busy: true });
    expect([rig.stopButton.hidden, rig.sendButton.hidden]).toEqual([false, false]);
    rig.stopButton.pointerClick();
    expect(rig.stopped).toEqual(['stop']);
    expect(rig.win.document.activeElement).toBe(rig.field);
    rig.set();
    expect(rig.stopButton.hidden).toBe(true);
    rig.set({ busy: true });
    expect(rig.stopButton.hidden).toBe(false);
  });

  it('gives the focus to the box when the reply ends while Stop has it, since a hidden button would drop it', () => {
    const rig = mount({ busy: true });
    rig.stopButton.focus();
    expect(rig.win.document.activeElement).toBe(rig.stopButton);
    rig.set();
    expect([rig.stopButton.hidden, rig.win.document.activeElement]).toEqual([true, rig.field]);
    const elsewhere = mount({ busy: true });
    const other = elsewhere.win.document.createElement('button');
    elsewhere.win.document.body.append(other);
    other.focus();
    elsewhere.set();
    expect(elsewhere.win.document.activeElement).toBe(other);
  });

  it('gives its box the focus when it is asked to, for the page that redraws what had it', () => {
    const rig = mount();
    expect(rig.win.document.activeElement).not.toBe(rig.field);
    rig.view.focus();
    expect(rig.win.document.activeElement).toBe(rig.field);
  });

  it('stays usable whatever `locked` says: a send starts the team, so neither box nor Send is disabled', () => {
    (['stopped', 'starting'] as const).forEach((locked) => {
      const rig = mount({ locked });
      expect([rig.field.disabled, rig.sendButton.disabled, rig.field.hasAttribute('readonly')]).toEqual([
        false,
        false,
        false,
      ]);
      type(rig, 'hello');
      rig.sendButton.pointerClick();
      expect(rig.sent).toEqual(['hello']);
    });
  });

  it('keeps the places for its words rendered and fills only their text, so that a screen reader hears each change', () => {
    const rig = mount();
    const status = found(rig.root.querySelector('[role="status"]'), 'status place');
    const alert = found(rig.root.querySelector('[role="alert"]'), 'alert place');
    expect([rig.shown(status), rig.shown(alert), words(status), words(alert)]).toEqual([true, true, '', '']);
    const above = found(status.parentElement, 'above');
    expect(above.classList.contains('c-composer__above')).toBe(false);
    rig.set({ notice: 'Chat is not running. Sending starts it.' });
    expect(above.classList.contains('c-composer__above')).toBe(true);
    expect([words(status), rig.shown(status), rig.shown(alert)]).toEqual([
      'Chat is not running. Sending starts it.',
      true,
      true,
    ]);
    expect(found(status.querySelector('.c-storage'), 'block').hidden).toBe(false);
    rig.set();
    expect([words(status), found(status.querySelector('.c-storage'), 'block').hidden]).toEqual(['', true]);
    expect(above.classList.contains('c-composer__above')).toBe(false);
  });

  it('writes its words only when they change: the same notice again is the same node, not one more announcement', () => {
    const rig = mount({ notice: 'Chat is not running.' });
    const line = found(rig.root.querySelector('[role="status"] p'), 'status line');
    const node = line.childNodes[0];
    rig.set({ notice: 'Chat is not running.' });
    rig.set({ notice: 'Chat is not running.', busy: true });
    expect(line.childNodes[0]).toBe(node);
    rig.set({ notice: 'Chat is starting.', busy: true });
    expect(line.textContent).toBe('Chat is starting.');
  });

  it('removes what it drew, its class on the root and nothing the page put beside it, when it is destroyed', () => {
    const rig = mount();
    const beside = rig.win.document.createElement('p');
    rig.root.append(beside);
    rig.view.destroy();
    expect(rig.root.children).toEqual([beside]);
    expect(rig.root.classList.contains('c-composer')).toBe(false);
  });

  it('does nothing once it is destroyed: an update leaves what it drew untouched', () => {
    const rig = mount({ chat: 'a' });
    type(rig, 'kept');
    const back = counter();
    rig.view.destroy();
    rig.set({ chat: 'a', notice: 'late', putBack: back('later', 'a') });
    expect(rig.field.value).toBe('kept');
    expect(words(rig.root)).toBe('');
  });
});

describe('the composer: Enter, Shift+Enter, and a composition', () => {
  it.each(['chromium', 'webkit'] as const)('Enter sends and Shift+Enter does not, in %s', (engine) => {
    const rig = mount({}, engine);
    type(rig, 'hello');
    const shifted = rig.win.document.press('Enter', { shiftKey: true });
    expect([shifted.defaultPrevented, rig.field.value, rig.sent]).toEqual([false, 'hello\n', []]);
    rig.field.insertText('there');
    const plain = rig.win.document.press('Enter');
    expect([plain.defaultPrevented, rig.sent, rig.field.value]).toEqual([true, ['hello\nthere'], '']);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }])(
    'Enter with %o sends the text, as Enter does',
    (modifiers) => {
      const rig = mount();
      type(rig, 'sent with a chord');
      const pressed = rig.win.document.press('Enter', modifiers);
      expect([pressed.defaultPrevented, rig.sent, rig.field.value]).toEqual([true, ['sent with a chord'], '']);
    },
  );

  it.each(ENGINES)('the Enter that confirms a composition sends nothing, and the next Enter sends, in %s', (engine) => {
    const rig = mount({}, engine);
    rig.field.focus();
    rig.win.document.compose('\u{304B}', { confirmWith: 'Enter' });
    expect([rig.sent, rig.field.value]).toEqual([[], '\u{304B}']);
    const later = rig.win.document.press('Enter');
    expect([later.defaultPrevented, rig.sent, rig.field.value]).toEqual([true, ['\u{304B}'], '']);
  });

  it('sends nothing for a key pressed while a composition is open, and the composition goes on', () => {
    const rig = mount();
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.win.document.press('Enter');
    expect([rig.sent, rig.win.document.composing]).toEqual([[], true]);
    rig.win.document.confirmComposition();
    rig.win.document.press('Enter');
    expect(rig.sent).toEqual(['\u{304B}']);
  });

  it('reads keyCode 229 as the IME’s even when isComposing says false, as Safari’s order gives it', () => {
    const rig = mount({}, 'webkit');
    type(rig, 'text');
    // What WebKit sends for the confirming Enter: after compositionend, isComposing false, keyCode 229.
    const confirming = rig.field.dispatch(new FakeEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 }));
    expect(confirming.defaultPrevented).toBe(false);
    expect(rig.sent).toEqual([]);
  });

  it('reads isComposing alone as the input method’s too, whatever keyCode an engine gives', () => {
    const rig = mount();
    type(rig, 'text');
    const confirming = rig.field.dispatch(new FakeEvent('keydown', { key: 'Enter', isComposing: true }));
    expect([confirming.defaultPrevented, rig.sent]).toEqual([false, []]);
  });

  it('sends nothing for an empty box or a box of white space, and puts no new line in it', () => {
    const rig = mount();
    rig.field.focus();
    const empty = rig.win.document.press('Enter');
    expect([empty.defaultPrevented, rig.field.value]).toEqual([true, '']);
    rig.field.insertText('  \n ');
    rig.win.document.press('Enter');
    rig.sendButton.pointerClick();
    expect(rig.sent).toEqual([]);
    expect(rig.field.value).toBe('  \n ');
  });

  it.each([
    ['a zero-width space', '\u{200B}'],
    ['a zero-width joiner', '\u{200D}'],
    ['a word joiner', '\u{2060}'],
    ['a Hangul filler', '\u{3164}'],
    ['a blank braille pattern', '\u{2800}'],
    ['a byte order mark', '\u{FEFF}'],
    ['a soft hyphen among spaces', ' \u{00AD}\n '],
  ])('sends nothing for a box of %s alone: the message is blank', (_name, blank) => {
    const rig = mount();
    type(rig, blank.repeat(3));
    rig.win.document.press('Enter');
    rig.sendButton.pointerClick();
    expect([rig.sent, rig.field.value]).toEqual([[], blank.repeat(3)]);
  });

  it('sends a message that holds an invisible character beside words, as it was written', () => {
    const rig = mount();
    type(rig, 'a\u{200B}b');
    rig.sendButton.click();
    expect(rig.sent).toEqual(['a\u{200B}b']);
  });
});

describe('the composer: Send', () => {
  it.each(['chromium', 'webkit'] as const)(
    'sends the trimmed text, empties the box and focuses it, in %s',
    (engine) => {
      const rig = mount({}, engine);
      rig.field.value = '  hello there \n';
      expect(rig.win.document.activeElement).not.toBe(rig.field);
      rig.sendButton.pointerClick();
      expect([rig.sent, rig.field.value, rig.win.document.activeElement]).toEqual([['hello there'], '', rig.field]);
    },
  );

  it('hands the chat the text was written for with it: the open chat, or none for a new chat with no id', () => {
    const named = mount({ chat: 'chat-3' });
    type(named, 'for chat three');
    named.sendButton.click();
    const fresh = mount();
    type(fresh, 'for a new chat');
    fresh.sendButton.click();
    expect([named.sentFor, fresh.sentFor]).toEqual([['chat-3'], [undefined]]);
  });

  it('sends once for two presses: the second finds the box empty, so a text is never sent twice', () => {
    const rig = mount();
    type(rig, 'only once');
    rig.sendButton.pointerClick();
    rig.sendButton.pointerClick();
    rig.win.document.press('Enter');
    expect(rig.sent).toEqual(['only once']);
  });

  it('keeps the text in the box, as it was written, when what it hands the text to throws, and lets the error through', () => {
    const rig = mount({}, 'chromium', () => {
      throw new Error('the page could not take it');
    });
    type(rig, '  keep me \n');
    expect(() => {
      rig.sendButton.click();
    }).toThrow('the page could not take it');
    expect(rig.field.value).toBe('  keep me \n');
  });

  it('puts a text that could not be handed over in front of what was typed meanwhile, never over it', () => {
    const later: { rig?: Rig } = {};
    const rig = mount({}, 'chromium', () => {
      later.rig?.field.insertText('typed meanwhile');
      throw new Error('no');
    });
    later.rig = rig;
    type(rig, 'the first');
    expect(() => {
      rig.sendButton.click();
    }).toThrow('no');
    expect(rig.field.value).toBe('the first\n\ntyped meanwhile');
  });

  it('is not undone by a put-back handed inside the call: the box is emptied before it is told', () => {
    const back = counter();
    const later: { rig?: Rig } = {};
    const rig = mount({}, 'chromium', (text) => {
      later.rig?.set({ putBack: back(text) });
    });
    later.rig = rig;
    type(rig, 'handed back at once');
    rig.sendButton.click();
    expect(rig.field.value).toBe('handed back at once');
  });
});

describe('the composer: its height', () => {
  it('grows with the text to 140 px and no further, and measures again when the box is emptied', () => {
    const rig = mount();
    const heights = (): string[] => rig.field.style.heights;
    rig.field.scrollHeight = 66;
    type(rig, 'a few lines');
    expect(heights().slice(-2)).toEqual(['auto', '66px']);
    rig.field.scrollHeight = 300;
    rig.field.insertText(' and many more');
    expect(heights().slice(-2)).toEqual(['auto', '140px']);
    rig.field.scrollHeight = 24;
    rig.sendButton.click();
    expect(heights().slice(-2)).toEqual(['auto', '24px']);
  });
});

describe('the composer: a text that is too long', () => {
  it('a text over 32,768 bytes is refused in words, and stays in the box', () => {
    const rig = mount();
    const text = 'a'.repeat(MAX_TEXT_BYTES + 1);
    type(rig, text);
    rig.win.document.press('Enter');
    expect(rig.sent).toEqual([]);
    expect(rig.field.value).toBe(text);
    const refusal = found(rig.root.querySelector('[role="alert"]'), 'refusal');
    expect(rig.shown(found(refusal.querySelector('p'), 'line'))).toBe(true);
    expect(refusal.textContent).toBe(
      'This message is too long to send: it holds 32,769 bytes of text, and a message may hold at most 32,768. ' +
        'Shorten it or send it in two; it is still in the box.',
    );
    expect(refusal.parentElement?.classList.contains('c-composer__above')).toBe(true);
  });

  it('counts bytes, not letters, in the number it gives: 16,385 letters of two bytes hold 32,770', () => {
    const over = mount();
    type(over, '\u{E9}'.repeat(16_385));
    over.sendButton.click();
    const fits = mount();
    type(fits, '\u{E9}'.repeat(16_384));
    fits.sendButton.click();
    expect([over.sent, fits.sent.map((text) => text.length)]).toEqual([[], [16_384]]);
    expect(found(over.root.querySelector('[role="alert"]'), 'refusal').textContent).toContain('holds 32,770 bytes');
  });

  it('a text of 32,000 quotes is refused in words: it is under 32,768 bytes and over 40,000 once written as JSON', () => {
    const rig = mount();
    const text = '"'.repeat(32_000);
    type(rig, text);
    rig.win.document.press('Enter');
    expect(rig.sent).toEqual([]);
    expect(rig.field.value).toBe(text);
    expect(found(rig.root.querySelector('[role="alert"]'), 'refusal').textContent).toBe(
      'This message has too many quotation marks, backslashes and line breaks: written out it takes 64,000 bytes, ' +
        'and a message may take at most 40,000. Shorten it or send it in two; it is still in the box.',
    );
  });

  it('sends the text that is exactly at each limit, and refuses the one a character over', () => {
    const at = mount();
    type(at, '"'.repeat(MAX_TEXT_JSON_BYTES / 2));
    at.sendButton.click();
    const over = mount();
    type(over, '"'.repeat(MAX_TEXT_JSON_BYTES / 2 + 1));
    over.sendButton.click();
    const bytes = mount();
    type(bytes, 'a'.repeat(MAX_TEXT_BYTES));
    bytes.sendButton.click();
    expect([at.sent.length, over.sent.length, bytes.sent.length]).toEqual([1, 0, 1]);
  });

  it('measures the trimmed text: a text at the limit with blanks around it is sent, and is not refused for them', () => {
    const rig = mount();
    type(rig, `\n  ${'a'.repeat(MAX_TEXT_BYTES)}   \n\n`);
    rig.sendButton.click();
    expect(rig.sent.map((text) => text.length)).toEqual([MAX_TEXT_BYTES]);
    expect(rig.shown(found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block'))).toBe(false);
  });

  it('puts the focus in the box after a refusal, as after a send, since the person must go on writing', () => {
    const rig = mount({}, 'webkit');
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.pointerClick();
    expect(rig.win.document.activeElement).toBe(rig.field);
    const chromium = mount();
    type(chromium, 'a'.repeat(MAX_TEXT_BYTES + 1));
    chromium.sendButton.pointerClick();
    expect(chromium.win.document.activeElement).toBe(chromium.field);
  });

  it('takes the refusal away as soon as the text fits again, and keeps what is left of the text', () => {
    const rig = mount();
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.click();
    const block = found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block');
    expect(block.hidden).toBe(false);
    rig.field.insertText('a');
    expect(block.hidden).toBe(false);
    rig.field.deleteBackward();
    rig.field.deleteBackward();
    expect([block.hidden, rig.sent, rig.field.value.length]).toEqual([true, [], MAX_TEXT_BYTES]);
    rig.sendButton.click();
    expect(rig.sent.map((text) => text.length)).toEqual([MAX_TEXT_BYTES]);
  });

  it('judges the refusal on the trimmed text when it clears: blanks at the end do not keep it', () => {
    const rig = mount();
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.click();
    const block = found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block');
    expect(block.hidden).toBe(false);
    rig.field.value = `${'a'.repeat(MAX_TEXT_BYTES)}   `;
    rig.field.dispatch(new FakeEvent('input'));
    expect(rig.field.value).toHaveLength(MAX_TEXT_BYTES + 3);
    expect(block.hidden).toBe(true);
  });

  it('gives the numbers of the text as it is while it is still over, not those it first refused', () => {
    const rig = mount();
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.click();
    const line = found(rig.root.querySelector('[role="alert"] p'), 'refusal line');
    expect(line.textContent).toContain('holds 32,769 bytes');
    rig.field.insertText('bbb');
    expect(line.textContent).toContain('holds 32,772 bytes');
  });

  it('names the refusal of a size by `sizeProblem`, and none for a text that fits', () => {
    expect([sizeProblem('hello'), sizeProblem('a'.repeat(MAX_TEXT_BYTES))]).toEqual([undefined, undefined]);
    expect(sizeProblem('a'.repeat(MAX_TEXT_BYTES + 1))).toContain('32,769 bytes');
    expect(sizeProblem('"'.repeat(32_000))).toContain('64,000 bytes');
  });
});

describe('the composer: one text in the box for each chat', () => {
  it('keeps what was typed in a chat when another is opened, and gives it back when it is opened again', () => {
    const rig = mount({ chat: 'a' });
    type(rig, 'half of a thought for A');
    rig.set({ chat: 'b' });
    expect(rig.field.value).toBe('');
    type(rig, 'something for B');
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('half of a thought for A');
    rig.set({ chat: 'b' });
    expect(rig.field.value).toBe('something for B');
  });

  it('keeps each chat’s text for the life of the page, however many chats are opened between', () => {
    const rig = mount({ chat: 'c0' });
    for (let i = 0; i < 30; i += 1) {
      rig.set({ chat: `c${String(i)}` });
      rig.field.value = `text ${String(i)}`;
    }
    rig.set({ chat: 'c0' });
    expect(rig.field.value).toBe('text 0');
    rig.set({ chat: 'c29' });
    expect(rig.field.value).toBe('text 29');
  });

  it('empties a chat’s box when its text is sent, so that it is empty when the chat is opened again', () => {
    const rig = mount({ chat: 'a' });
    type(rig, 'sent from A');
    rig.sendButton.click();
    rig.set({ chat: 'b' });
    rig.set({ chat: 'a' });
    expect([rig.field.value, rig.sent, rig.sentFor]).toEqual(['', ['sent from A'], ['a']]);
  });

  it('holds the text of a new chat that has no id yet, apart from the chats that have one', () => {
    const rig = mount();
    type(rig, 'the first words of a new chat');
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('');
    rig.set();
    expect(rig.field.value).toBe('the first words of a new chat');
  });

  it('moves the text of a new chat to its id when it gets one, and the box goes on holding it', () => {
    const rig = mount();
    type(rig, 'words typed before the chat had an id');
    rig.view.named('c9');
    rig.set({ chat: 'c9' });
    expect(rig.field.value).toBe('words typed before the chat had an id');
    rig.set({ chat: 'b' });
    rig.set({ chat: 'c9' });
    expect(rig.field.value).toBe('words typed before the chat had an id');
    rig.set();
    expect(rig.field.value).toBe('');
  });

  it('moves the text of a new chat to its id when another chat is open, in front of what that id holds', () => {
    const back = counter();
    const rig = mount();
    type(rig, 'typed in the new chat');
    rig.set({ chat: 'a' });
    rig.view.named('c9');
    rig.set({ chat: 'c9' });
    expect(rig.field.value).toBe('typed in the new chat');
    rig.set({ chat: 'a', putBack: back('for A', 'a') });
    rig.set();
    expect(rig.field.value).toBe('');
  });

  it('puts a text back into the box of the chat it names, and leaves the open chat’s box alone', () => {
    const back = counter();
    const rig = mount({ chat: 'b' });
    type(rig, 'typing in B');
    rig.set({ chat: 'b', putBack: back('the failed words of A', 'a') });
    expect(rig.field.value).toBe('typing in B');
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('the failed words of A');
    rig.set({ chat: 'b' });
    expect(rig.field.value).toBe('typing in B');
  });

  it('keeps a failed text put back for a chat that is not open through the changes of chat that follow', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'b' });
    rig.set({ chat: 'b', putBack: back('words of A', 'a') });
    rig.set({ chat: 'c' });
    rig.set({ chat: 'b' });
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('words of A');
  });

  it('puts a text back into the new chat’s box when it names no chat', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('words for no chat yet') });
    expect(rig.field.value).toBe('');
    rig.set();
    expect(rig.field.value).toBe('words for no chat yet');
  });

  it('shows the refusal of the chat that is open, not the one that was left', () => {
    const rig = mount({ chat: 'a' });
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.click();
    const block = found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block');
    expect(block.hidden).toBe(false);
    rig.set({ chat: 'b' });
    expect(block.hidden).toBe(true);
    rig.set({ chat: 'a' });
    expect(block.hidden).toBe(false);
  });

  it('hands the open chat’s own id with a text sent after a change of chat', () => {
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'b' });
    type(rig, 'for B');
    rig.sendButton.click();
    expect(rig.sentFor).toEqual(['b']);
  });
});

describe('the composer: a text put back, as an event', () => {
  it('puts a text in an empty box, grows the box for it, and puts it only once for each number', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.field.scrollHeight = 90;
    const event = back('not sent', 'a');
    rig.set({ chat: 'a', putBack: event });
    expect(rig.field.value).toBe('not sent');
    expect(rig.field.style.heights.slice(-1)).toEqual(['90px']);
    rig.field.insertText(' and more');
    rig.set({ chat: 'a', putBack: event, busy: true });
    rig.set({ chat: 'a', putBack: event });
    expect(rig.field.value).toBe('not sent and more');
  });

  it('puts the same words back again when the event has a new number, as a second failure of them does', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('the same words', 'a') });
    expect(rig.field.value).toBe('the same words');
    rig.sendButton.click();
    expect([rig.field.value, rig.sent]).toEqual(['', ['the same words']]);
    rig.set({ chat: 'a', putBack: back('the same words', 'a') });
    expect(rig.field.value).toBe('the same words');
  });

  it('applies the put-back it was created with', () => {
    const back = counter();
    const rig = mount({ chat: 'a', putBack: back('there at the start', 'a') });
    expect(rig.field.value).toBe('there at the start');
  });

  it('puts the failed words first, then a blank line, then what was typed, and loses neither', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'a new thought');
    rig.set({ chat: 'a', putBack: back('the one that failed', 'a') });
    expect(rig.field.value).toBe('the one that failed\n\na new thought');
  });

  it('keeps both of two failures, the later in front, when the first was not touched: its notice still says it is there', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('first failure', 'a') });
    rig.set({ chat: 'a', putBack: back('second failure', 'a') });
    expect(rig.field.value).toBe('second failure\n\nfirst failure');
    rig.set({ chat: 'a', putBack: back('third failure', 'a') });
    expect(rig.field.value).toBe('third failure\n\nsecond failure\n\nfirst failure');
  });

  it('does not put words in front of themselves: a text the box already holds is left as it is', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'same');
    rig.set({ chat: 'a', putBack: back('same', 'a') });
    expect(rig.field.value).toBe('same');
  });

  it('takes the words out of the box again when they are sent a second time: all of the box, or their part of it', () => {
    const back = counter();
    const only = mount({ chat: 'a' });
    only.set({ chat: 'a', putBack: back('back in the box', 'a') });
    only.set({ chat: 'a', putBack: back('back in the box', 'a', true) });
    expect(only.field.value).toBe('');
    const front = mount({ chat: 'a' });
    front.set({ chat: 'a', putBack: back('the failed one', 'a') });
    front.field.insertText('\n\nand the new one');
    front.set({ chat: 'a', putBack: back('the failed one', 'a', true) });
    expect(front.field.value).toBe('and the new one');
    const behind = mount({ chat: 'a' });
    type(behind, 'typed first');
    behind.set({ chat: 'a', putBack: back('the failed one', 'a') });
    behind.set({ chat: 'a', putBack: back('the failed one', 'a', true) });
    expect(behind.field.value).toBe('typed first');
  });

  it('takes nothing out of a box that no longer holds the words, and takes them out of the box of the chat it names', () => {
    const back = counter();
    const edited = mount({ chat: 'a' });
    edited.set({ chat: 'a', putBack: back('words', 'a') });
    edited.field.value = 'words, edited';
    edited.set({ chat: 'a', putBack: back('words', 'a', true) });
    expect(edited.field.value).toBe('words, edited');
    const elsewhere = mount({ chat: 'b' });
    elsewhere.set({ chat: 'b', putBack: back('words of A', 'a') });
    elsewhere.set({ chat: 'b', putBack: back('words of A', 'a', true) });
    elsewhere.set({ chat: 'a' });
    expect(elsewhere.field.value).toBe('');
  });

  it('shows the refusal at once when the text put back is over the limit, since it would be refused at Send', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'b'.repeat(MAX_TEXT_BYTES));
    rig.set({ chat: 'a', putBack: back('the failed words', 'a') });
    expect(found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block').hidden).toBe(false);
    expect(found(rig.root.querySelector('[role="alert"] p'), 'refusal line').textContent).toContain('too long to send');
  });

  it('takes a refusal away when what is put back leaves a text that fits', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'a'.repeat(MAX_TEXT_BYTES + 1));
    rig.sendButton.click();
    rig.field.value = '';
    rig.set({ chat: 'a', putBack: back('short', 'a') });
    expect(found(rig.root.querySelector('[role="alert"] .c-storage'), 'refusal block').hidden).toBe(true);
  });
});

describe('the composer: a box is not rewritten in the middle of a composition', () => {
  it('waits for the end of the composition to put a text back in the open chat’s box', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'a', putBack: back('failed text', 'a') });
    expect([rig.field.value, rig.win.document.composing]).toEqual(['\u{304B}', true]);
    rig.win.document.confirmComposition();
    expect(rig.field.value).toBe('failed text\n\n\u{304B}');
  });

  it('waits for the end of the composition to open another chat, and then keeps the composed text for the first', () => {
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'b' });
    expect(rig.field.value).toBe('\u{304B}');
    rig.win.document.confirmComposition();
    expect(rig.field.value).toBe('');
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('\u{304B}');
  });

  it('applies a put-back for the open chat that came first, then the change of chat, in the order they came', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'a', putBack: back('failed in A', 'a') });
    rig.set({ chat: 'b' });
    rig.win.document.confirmComposition();
    expect(rig.field.value).toBe('');
    rig.set({ chat: 'a' });
    expect(rig.field.value).toBe('failed in A\n\n\u{304B}');
  });

  it('puts a text back at once into a chat that is not the one being composed in', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'a', putBack: back('words of B', 'b') });
    rig.win.document.confirmComposition();
    rig.set({ chat: 'b' });
    expect(rig.field.value).toBe('words of B');
  });

  it('waits for the end of the composition to take words out too, after the put-back that came before it, and says so once', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'a', putBack: back('failed words', 'a') });
    rig.set({ chat: 'a', putBack: back('failed words', 'a', true) });
    expect([rig.field.value, rig.retired]).toEqual(['\u{304B}', []]);
    rig.win.document.confirmComposition();
    expect([rig.field.value, rig.retired]).toEqual(['\u{304B}', [1]]);
  });

  it('applies the chat the page last asked for when the composition ends, not each in between', () => {
    const rig = mount({ chat: 'a' });
    rig.field.focus();
    rig.win.document.compose('\u{304B}');
    rig.set({ chat: 'b' });
    rig.set({ chat: 'a' });
    rig.win.document.confirmComposition();
    expect(rig.field.value).toBe('\u{304B}');
  });
});

describe('the composer: it says when words put back are no longer in the box as they were put back', () => {
  it('says so once, at the first edit of the words, and not again for any later edit', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    expect(rig.retired).toEqual([]);
    rig.field.insertText(' please');
    expect(rig.retired).toEqual([1]);
    rig.field.insertText(' and eggs');
    rig.field.value = 'milk';
    rig.field.insertText('!');
    expect(rig.retired).toEqual([1]);
  });

  it('says so for an edit made in front of the words, and for a cut of part of them', () => {
    const back = counter();
    const front = mount({ chat: 'a' });
    front.set({ chat: 'a', putBack: back('milk and eggs', 'a') });
    front.field.selectionStart = 0;
    front.field.selectionEnd = 0;
    front.field.insertText('some ');
    expect(front.retired).toEqual([1]);
    const cut = mount({ chat: 'a' });
    cut.set({ chat: 'a', putBack: back('milk and eggs', 'a') });
    cut.field.selectionStart = 4;
    cut.field.selectionEnd = 13;
    cut.field.deleteBackward();
    expect(cut.retired).toEqual([2]);
  });

  it('says so when the words are sent from the box, before the page is told of the send', () => {
    const back = counter();
    const order: string[] = [];
    const rig = mount({ chat: 'a' }, 'chromium', (text) => {
      order.push(`send ${text}`);
    });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    const first = rig.retired;
    rig.sendButton.click();
    order.push(`retired ${first.join(',')}`);
    expect(order).toEqual(['send milk', 'retired 1']);
    const before: string[] = [];
    const other = mount({ chat: 'a' }, 'chromium', () => {
      before.push(`retired so far: ${other.retired.join(',')}`);
    });
    other.set({ chat: 'a', putBack: back('milk', 'a') });
    other.sendButton.click();
    expect(before).toEqual(['retired so far: 2']);
  });

  it('says so when the words are taken out, once', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    rig.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect([rig.field.value, rig.retired]).toEqual(['', [1]]);
    rig.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect(rig.retired).toEqual([1]);
  });

  it('does not say so for an edit of what was typed beside the words, in front of them or behind them', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'typed behind');
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    expect(rig.field.value).toBe('milk\n\ntyped behind');
    rig.field.insertText(' and more');
    expect(rig.retired).toEqual([]);
    const front = mount({ chat: 'a' });
    front.set({ chat: 'a', putBack: back('eggs', 'a') });
    front.field.insertText('\n\ntyped after');
    front.field.insertText(' and more');
    expect(front.retired).toEqual([]);
  });

  it('keeps three put-backs apart: an edit of the middle ones words ends that one alone, and a take of it leaves the others', () => {
    const back = counter();
    const edited = mount({ chat: 'a' });
    edited.set({ chat: 'a', putBack: back('first', 'a') });
    edited.set({ chat: 'a', putBack: back('second', 'a') });
    edited.set({ chat: 'a', putBack: back('third', 'a') });
    expect(edited.field.value).toBe('third\n\nsecond\n\nfirst');
    edited.field.value = 'third\n\nsecond!\n\nfirst';
    expect(edited.retired).toEqual([]);
    edited.field.dispatch(new FakeEvent('input'));
    expect(edited.retired).toEqual([2]);
    const taken = mount({ chat: 'a' });
    taken.set({ chat: 'a', putBack: back('first', 'a') });
    taken.set({ chat: 'a', putBack: back('second', 'a') });
    taken.set({ chat: 'a', putBack: back('third', 'a') });
    taken.set({ chat: 'a', putBack: back('second', 'a', true) });
    expect([taken.field.value, taken.retired]).toEqual(['third\n\nfirst', [5]]);
  });

  it('says so for words put back into a chat that is not open, when that chat is opened and they are edited, sent or taken', () => {
    const back = counter();
    const edited = mount({ chat: 'a' });
    edited.set({ chat: 'a', putBack: back('words of B', 'b') });
    edited.set({ chat: 'b' });
    expect(edited.retired).toEqual([]);
    edited.field.insertText('!');
    expect(edited.retired).toEqual([1]);
    const taken = mount({ chat: 'a' });
    taken.set({ chat: 'a', putBack: back('words of B', 'b') });
    taken.set({ chat: 'a', putBack: back('words of B', 'b', true) });
    expect(taken.retired).toEqual([2]);
    taken.set({ chat: 'b' });
    expect(taken.field.value).toBe('');
  });

  it('follows the words of a new chat to the id it gets, in either order of the page', () => {
    const back = counter();
    const named = mount({});
    named.set({ putBack: back('words of a new chat') });
    named.view.named('c1');
    named.set({ chat: 'c1' });
    expect(named.retired).toEqual([]);
    named.field.insertText('!');
    expect(named.retired).toEqual([1]);
    const later = mount({ chat: 'x' });
    later.set({ chat: 'x', putBack: back('words of a new chat') });
    later.view.named('c2');
    later.set({ chat: 'c2' });
    later.set({ chat: 'c2', putBack: back('words of a new chat', 'c2', true) });
    expect([later.field.value, later.retired]).toEqual(['', [2]]);
  });

  it('takes out only words that were put back: what a person typed, even the same words, is never taken', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'milk');
    rig.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect([rig.field.value, rig.retired]).toEqual(['milk', []]);
    const edited = mount({ chat: 'a' });
    edited.set({ chat: 'a', putBack: back('milk', 'a') });
    edited.field.insertText(' please');
    edited.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect(edited.field.value).toBe('milk please');
    const elsewhere = mount({ chat: 'a' });
    type(elsewhere, 'milk');
    elsewhere.set({ chat: 'a', putBack: back('milk', 'b') });
    elsewhere.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect([elsewhere.field.value, elsewhere.retired]).toEqual(['milk', []]);
  });

  it('keeps the words as put back when the box held them already, and says so when they are sent from the box', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    type(rig, 'milk');
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    expect([rig.field.value, rig.retired]).toEqual(['milk', []]);
    rig.sendButton.click();
    expect([rig.sent, rig.retired]).toEqual([['milk'], [1]]);
  });

  it('says so once for two put-backs of the same words when the one copy in the box goes', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    rig.set({ chat: 'a', putBack: back('milk', 'a', true) });
    expect([rig.field.value, rig.retired]).toEqual(['', [1, 2]]);
  });

  it('has told the page of the words before a send that throws, which are back in the box', () => {
    const back = counter();
    const rig = mount({ chat: 'a' }, 'chromium', () => {
      throw new Error('the page is broken');
    });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    expect(() => {
      rig.sendButton.click();
    }).toThrow('the page is broken');
    expect([rig.field.value, rig.retired]).toEqual(['milk', [1]]);
  });

  it('says nothing once it is destroyed', () => {
    const back = counter();
    const rig = mount({ chat: 'a' });
    rig.set({ chat: 'a', putBack: back('milk', 'a') });
    rig.view.destroy();
    rig.set({ chat: 'a', putBack: back('milk', 'a', true) });
    rig.field.insertText('!');
    expect(rig.retired).toEqual([]);
  });
});

/** A `say` call as the host was given it. */
interface SayCall {
  readonly text: string;
  readonly attached: Attached | undefined;
  readonly options: SayOptions | undefined;
}

/** A host whose `say` answers as `answer` says for each call (its number from 1), and records the calls. */
function hostSaying(answer: (call: SayCall, n: number) => Promise<Done<object>> | Done<object>): {
  readonly host: Pick<ApplicationHost, 'say'>;
  readonly calls: SayCall[];
} {
  const calls: SayCall[] = [];
  return {
    calls,
    host: {
      say: (text, attached, options) => {
        const call = { text, attached, options };
        calls.push(call);
        return Promise.resolve(answer(call, calls.length));
      },
    },
  };
}

/** The keys a test's `newKey` makes, each of the shape the page's own are, and a count of how many were made. */
function keyMaker(): { readonly newKey: () => string; readonly made: () => number } {
  let n = 0;
  return {
    newKey: () => {
      n += 1;
      return `m-${String(n).padStart(24, '0')}`;
    },
    made: () => n,
  };
}

const OK: Done<object> = { ok: true };
const refusal = (notSent: NotSentReason, detail = `${notSent} detail`): Done<object> => ({
  ok: false,
  reason: notSent === 'partly_up' ? 'partly-up' : 'failed',
  detail,
  notSent,
});
const OFFER: AgreementOffer = {
  licences: [{ title: 'A licence', text: 'its text' }],
  notices: [],
  token: { digest: 'abc' },
};
const SIGNED_OUT: Done<object> = {
  ok: false,
  reason: 'failed',
  detail: 'the key ended',
  failure: { code: 'unauthenticated', message: 'the key ended', retryable: false },
};
const LOST: Done<object> = {
  ok: false,
  reason: 'failed',
  detail: 'the message stream ended before the message was posted',
};
const noStart = (): void => undefined;

// chat-vera R3: the zone is added to a send's options for a host that states 1.7 or later, read at the send, and never a locale.
describe('withTimeZone: the person’s zone for a host that has contract 1.7', () => {
  const at = (minor: number) => ({ contract: { major: 1, minor } });

  it('adds the resolved zone to the options of a host of 1.7 or later, keeping what they hold', () => {
    const options = { thread: 'c1', key: 'k1', start: true as const };
    expect(withTimeZone(at(7), options, () => 'America/Chicago')).toEqual({ ...options, timeZone: 'America/Chicago' });
    expect(withTimeZone(at(8), undefined, () => 'Asia/Tokyo')).toEqual({ timeZone: 'Asia/Tokyo' });
  });

  it('leaves the options as they are for a host of 1.6 or earlier', () => {
    const options = { thread: 'c1' };
    expect(withTimeZone(at(6), options, () => 'America/Chicago')).toBe(options);
    expect(withTimeZone(at(5), undefined, () => 'America/Chicago')).toBeUndefined();
  });

  it('sends none when the browser resolves none', () => {
    expect(withTimeZone(at(7), { key: 'k' }, () => undefined)).toEqual({ key: 'k' });
    expect(withTimeZone(at(7), { key: 'k' }, () => '')).toEqual({ key: 'k' });
  });

  it('with no reader given reads the zone the browser’s Intl resolves, a value the test sets, and no locale', () => {
    const intl = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      return { resolvedOptions: () => ({ timeZone: 'Pacific/Auckland', locale: 'en-NZ' }) } as Intl.DateTimeFormat;
    });
    try {
      const sent = withTimeZone(at(7), { key: 'k' });
      expect(sent).toEqual({ key: 'k', timeZone: 'Pacific/Auckland' });
      expect(Object.keys(sent ?? {})).toEqual(['key', 'timeZone']);
      expect(intl.mock.calls).toEqual([[]]);
    } finally {
      intl.mockRestore();
    }
  });

  it('reads the zone at each call, so a person who travels is sent the zone they are in', () => {
    let zone = 'America/Chicago';
    expect(withTimeZone(at(7), undefined, () => zone)).toEqual({ timeZone: 'America/Chicago' });
    zone = 'Europe/Paris';
    expect(withTimeZone(at(7), undefined, () => zone)).toEqual({ timeZone: 'Europe/Paris' });
  });
});

describe('the sender: what it hands to say', () => {
  it('start: true is passed, with the chat as the thread, a key, and no attachment', async () => {
    const { host, calls } = hostSaying(() => OK);
    const { newKey } = keyMaker();
    const result = await createSender(host, () => 'chat-7', newKey, noStart)('what is a good book?');
    expect(result).toEqual({ sent: true, thread: 'chat-7' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe('what is a good book?');
    expect(calls[0]?.attached).toBeUndefined();
    expect(calls[0]?.options).toMatchObject({ thread: 'chat-7', key: 'm-000000000000000000000001', start: true });
  });

  it('sends for the chat it is given, whichever is open, and names it in the answer', async () => {
    const { host, calls } = hostSaying(() => OK);
    const send = createSender(host, () => 'open-chat', keyMaker().newKey, noStart);
    const result = await send('hello', 'the-other');
    expect([calls[0]?.options?.thread, result]).toEqual(['the-other', { sent: true, thread: 'the-other' }]);
  });

  it('names the chat it sent for even when another is open by the time the answer comes', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const { host } = hostSaying(() => answer.promise);
    let open = 'a';
    const sending = createSender(host, () => open, keyMaker().newKey, noStart)('hello');
    open = 'b';
    answer.resolve(refusal('failed'));
    expect(await sending).toMatchObject({ sent: false, thread: 'a' });
  });

  it('onStart is passed to say, as the one the sender was given, and a step it is told reaches the page', async () => {
    const { host, calls } = hostSaying(() => OK);
    const steps: LaunchStep[] = [];
    const onStart = (step: LaunchStep): void => {
      steps.push(step);
    };
    await createSender(host, () => 'chat-7', keyMaker().newKey, onStart)('hello');
    const given = calls[0]?.options?.onStart;
    expect(given).toBe(onStart);
    given?.({ member: 'chat', phase: 'loading the model' });
    expect(steps).toEqual([{ member: 'chat', phase: 'loading the model' }]);
  });

  it('the promise createSender returns settles only after say has answered, and the sender reads no run', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const reads: string[] = [];
    const host = new Proxy(
      { say: () => answer.promise },
      {
        get(target, name, receiver) {
          reads.push(String(name));
          return Reflect.get(target, name, receiver) as unknown;
        },
      },
    );
    let settled: SendResult | undefined;
    const sending = createSender(
      host,
      () => 'chat-1',
      keyMaker().newKey,
      noStart,
    )('hello').then((result) => {
      settled = result;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBeUndefined();
    answer.resolve(OK);
    await sending;
    expect(settled).toEqual({ sent: true, thread: 'chat-1' });
    expect(reads).toEqual(['say']);
  });

  it('reaches say in the tick it was called in, so two sends leave in the order they were made', async () => {
    const { host, calls } = hostSaying(() => OK);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const both = Promise.all([send('first'), send('second')]);
    expect(calls.map((call) => call.text)).toEqual(['first', 'second']);
    await both;
  });

  it('sends nothing more for the same text in the same chat while the first is open, and says the second joined it', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const { host, calls } = hostSaying(() => answer.promise);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const first = send('hello');
    const second = send('hello');
    const other = send('another');
    answer.resolve(OK);
    expect(await Promise.all([first, second, other])).toEqual([
      { sent: true, thread: 'chat-1' },
      { sent: true, thread: 'chat-1', joined: true },
      { sent: true, thread: 'chat-1' },
    ]);
    expect(calls.map((call) => call.text)).toEqual(['hello', 'another']);
  });

  it('says a failure joined as such too, so the page draws one notice for the words and not two', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const { host } = hostSaying(() => answer.promise);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const first = send('hello');
    const second = send('hello');
    answer.resolve(refusal('module_off'));
    expect(await Promise.all([first, second])).toEqual([
      { sent: false, reason: 'module_off', detail: 'module_off detail', thread: 'chat-1' },
      { sent: false, reason: 'module_off', detail: 'module_off detail', thread: 'chat-1', joined: true },
    ]);
  });

  it('sends the same text in two chats at once as two sends', async () => {
    const { host, calls } = hostSaying(() => OK);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await Promise.all([send('hello', 'a'), send('hello', 'b')]);
    expect(calls.map((call) => call.options?.thread)).toEqual(['a', 'b']);
  });
});

describe('the sender: its keys', () => {
  it('a retry keeps the key: the same text in the same chat after a failure is sent under the key it had', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal('timeout') : OK));
    const { newKey, made } = keyMaker();
    const send = createSender(host, () => 'chat-1', newKey, noStart);
    expect((await send('hello')).sent).toBe(false);
    expect((await send('hello')).sent).toBe(true);
    expect(calls.map((call) => call.options?.key)).toEqual([
      'm-000000000000000000000001',
      'm-000000000000000000000001',
    ]);
    expect(made()).toBe(1);
  });

  it('keeps the key of a send whose answer was lost, whether say rejected, threw or answered with a cut stream', async () => {
    const keys: (string | undefined)[][] = [];
    const lost: [string, (call: SayCall, n: number) => Promise<Done<object>> | Done<object>][] = [
      ['rejected', (_call, n) => (n === 1 ? Promise.reject(new Error('the stream broke')) : OK)],
      [
        'threw',
        (_call, n) => {
          if (n === 1) throw new Error('say is broken');
          return OK;
        },
      ],
      ['a cut stream', (_call, n) => (n === 1 ? LOST : OK)],
    ];
    for (const [, answer] of lost) {
      const { host, calls } = hostSaying(answer);
      const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
      expect((await send('a message that may have been posted')).sent).toBe(false);
      expect((await send('a message that may have been posted')).sent).toBe(true);
      keys.push(calls.map((call) => call.options?.key));
    }
    expect(keys).toEqual(lost.map(() => ['m-000000000000000000000001', 'm-000000000000000000000001']));
  });

  it('another text takes a new key, and so does another chat: the same key with other text or thread is a 409', async () => {
    const { host, calls } = hostSaying(() => refusal('failed'));
    let chat = 'chat-1';
    const send = createSender(host, () => chat, keyMaker().newKey, noStart);
    await send('hello');
    await send('another text');
    chat = 'chat-2';
    await send('hello');
    const keys = calls.map((call) => call.options?.key);
    expect(new Set(keys).size).toBe(3);
  });

  it('keeps each failed text’s own key: A fails, B fails, and A again is sent under A’s key', async () => {
    const { host, calls } = hostSaying((call, n) => (n > 2 && call.text === 'A' ? OK : refusal('failed')));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('A');
    await send('B');
    await send('A');
    await send('B');
    const keys = calls.map((call) => call.options?.key);
    expect([keys[2], keys[3]]).toEqual([keys[0], keys[1]]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a text sent again after it was sent is a new message and takes a new key, or it would never be posted', async () => {
    const { host, calls } = hostSaying(() => OK);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('yes');
    await send('yes');
    expect(new Set(calls.map((call) => call.options?.key)).size).toBe(2);
  });

  it('forget(thread, text) takes the key of a send that failed: the same words sent after it are a new message under a new key', async () => {
    const { host, calls } = hostSaying(() => LOST);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    expect((await send('yes')).sent).toBe(false);
    send.forget('chat-1', 'yes');
    expect((await send('yes')).sent).toBe(false);
    expect(new Set(calls.map((call) => call.options?.key)).size).toBe(2);
  });

  it('forget leaves the key of other words and of the same words in another chat, and forgetting what is not kept does nothing', async () => {
    const { host, calls } = hostSaying(() => LOST);
    let chat = 'chat-1';
    const send = createSender(host, () => chat, keyMaker().newKey, noStart);
    await send('yes');
    await send('no');
    chat = 'chat-2';
    await send('yes');
    send.forget('chat-1', 'yes');
    send.forget('chat-3', 'never sent');
    chat = 'chat-1';
    await send('no');
    chat = 'chat-2';
    await send('yes');
    const keys = calls.map((call) => call.options?.key);
    // chat-1 "no" and chat-2 "yes" go again under the keys they had.
    expect([keys[3], keys[4]]).toEqual([keys[1], keys[2]]);
  });

  it('forget of words whose send is open does not end it, and its answer is still the answer', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const { host, calls } = hostSaying(() => answer.promise);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const sending = send('yes');
    send.forget('chat-1', 'yes');
    answer.resolve(OK);
    expect(await sending).toEqual({ sent: true, thread: 'chat-1' });
    expect(calls).toHaveLength(1);
  });

  it('keeps the keys of the twenty most recent failures, and forgets the one before them', async () => {
    const { host, calls } = hostSaying(() => refusal('failed'));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const texts = Array.from({ length: 21 }, (_unused, i) => `text ${String(i)}`);
    for (const text of texts) await send(text);
    await send('text 20');
    await send('text 0');
    const keys = calls.map((call) => call.options?.key);
    expect(keys[21]).toBe(keys[20]);
    expect(keys[22]).not.toBe(keys[0]);
  });

  it('keeps all twenty when exactly twenty have failed: the cap holds twenty, not nineteen', async () => {
    const { host, calls } = hostSaying(() => refusal('failed'));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    for (let i = 0; i < 20; i += 1) await send(`text ${String(i)}`);
    await send('text 0');
    const keys = calls.map((call) => call.options?.key);
    expect(keys[20]).toBe(keys[0]);
  });

  it('puts a text that failed again at the end of the order of forgetting, not where its key first was', async () => {
    const { host, calls } = hostSaying(() => refusal('failed'));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    for (let i = 0; i < 20; i += 1) await send(`text ${String(i)}`);
    await send('text 0');
    await send('text 20');
    await send('text 0');
    await send('text 1');
    const keys = calls.map((call) => call.options?.key);
    expect(keys[22]).toBe(keys[0]);
    expect(keys[23]).not.toBe(keys[1]);
  });

  it('a key never starts with w-: it is m- and 24 hex digits, a label the daemon accepts, and a new one each time', () => {
    const keys = Array.from({ length: 2_000 }, () => newMessageKey());
    expect(keys.every((key) => key.length === 26 && key.startsWith('m-') && /^[0-9a-f]+$/.test(key.slice(2)))).toBe(
      true,
    );
    expect(keys.every((key) => SEND_LABEL.test(key))).toBe(true);
    expect(keys.some((key) => key.startsWith('w-'))).toBe(false);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

/**
 * Every way a repeat of a send may be refused: each of the nine reasons, a session that ended, a host without the
 * capability, a licence refusal with its agreement, a failure of the server's own, and a refusal in the daemon's words.
 */
const REPEAT_REFUSED: readonly (readonly [string, Done<object>])[] = [
  ...NOT_SENT.map((reason) => [reason, refusal(reason)] as const),
  ['a session that ended', SIGNED_OUT],
  ['a host without the capability', { ok: false, reason: 'no-capability', detail: 'this server does not offer say' }],
  ['a licence refusal with its agreement', { ok: false, reason: 'licences', detail: 'agree first', offer: OFFER }],
  [
    'a failure of the server',
    {
      ok: false,
      reason: 'failed',
      detail: 'slow down',
      failure: { code: 'rate_limited', message: 'slow down', retryable: true },
    },
  ],
  ['a refusal in the daemon’s words', { ok: false, reason: 'refused', detail: 'key_reused' }],
];

/** What `say` answers for a detail that a refusal may not have. */
const detailOf = (answer: Done<object>): string | undefined => ('detail' in answer ? answer.detail : undefined);

describe('the sender: a lost answer stays a lost answer until the message went', () => {
  it.each(REPEAT_REFUSED)(
    'a repeat refused with %s is still a lost answer: the host’s words go on, the key is the same, and nothing says not sent',
    async (_name, refused) => {
      const { host, calls } = hostSaying((_call, n) => [LOST, refused][n - 1] ?? OK);
      const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
      expect(await send('hello')).toMatchObject({ sent: false, reason: 'unconfirmed' });
      const again = await send('hello');
      const detail = detailOf(refused);
      expect(again).toEqual({
        sent: false,
        reason: 'unconfirmed',
        ...(detail === undefined || detail === '' ? {} : { detail }),
        thread: 'chat-1',
      });
      expect(await send('hello')).toEqual({ sent: true, thread: 'chat-1' });
      expect(new Set(calls.map((call) => call.options?.key)).size).toBe(1);
      expect(calls).toHaveLength(3);
    },
  );

  it('says nothing of a session that ended, a missing capability or an agreement for a repeat of a lost answer', async () => {
    const answers = [SIGNED_OUT, REPEAT_REFUSED[10]?.[1], REPEAT_REFUSED[11]?.[1]].filter((one) => one !== undefined);
    expect(answers).toHaveLength(3);
    for (const refused of answers) {
      const { host } = hostSaying((_call, n) => (n === 1 ? LOST : refused));
      const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
      await send('hello');
      const again = await send('hello');
      expect(Object.keys(again).sort((one, other) => one.localeCompare(other))).toEqual([
        'detail',
        'reason',
        'sent',
        'thread',
      ]);
    }
  });

  it.each([
    [
      'say rejected',
      (_call: SayCall, n: number) => (n === 1 ? Promise.reject(new Error('the stream broke')) : refusal('stopped')),
    ],
    [
      'say threw',
      (_call: SayCall, n: number) => {
        if (n === 1) throw new Error('say is broken');
        return refusal('stopped');
      },
    ],
    ['the stream was cut', (_call: SayCall, n: number) => (n === 1 ? LOST : refusal('stopped'))],
  ])('%s: the refusal of its repeat is a lost answer too', async (_name, answer) => {
    const { host } = hostSaying(answer);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('hello');
    expect(await send('hello')).toMatchObject({ sent: false, reason: 'unconfirmed', detail: 'stopped detail' });
  });

  it('stays lost through any number of refused repeats, and stops being lost once the message went', async () => {
    const answers = [
      LOST,
      refusal('switch_off'),
      SIGNED_OUT,
      refusal('failed'),
      refusal('stopped'),
      OK,
      refusal('failed'),
    ];
    const { host, calls } = hostSaying((_call, n) => answers[n - 1] ?? OK);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const reasons: string[] = [];
    for (let n = 0; n < answers.length; n += 1) {
      const result = await send('hello');
      reasons.push(result.sent ? 'sent' : result.reason);
    }
    expect(reasons).toEqual([
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'sent',
      'failed',
    ]);
    const keys = calls.map((call) => call.options?.key);
    expect(new Set(keys.slice(0, 6)).size).toBe(1);
    expect(keys[6]).not.toBe(keys[0]);
  });

  it('a send that went is a new message the next time: a refusal then reads as its own reason, under a new key', async () => {
    const { host, calls } = hostSaying((_call, n) => [LOST, OK, refusal('no_memory')][n - 1] ?? OK);
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('hello');
    await send('hello');
    expect(await send('hello')).toMatchObject({ sent: false, reason: 'no_memory' });
    const keys = calls.map((call) => call.options?.key);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('other words, or another chat, are another message: a refusal of it reads as its own reason', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : refusal('too_many')));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('hello');
    const other = await send('another text');
    const elsewhere = await send('hello', 'chat-2');
    expect([other, elsewhere].map((result) => (result.sent ? 'sent' : result.reason))).toEqual([
      'too_many',
      'too_many',
    ]);
    expect(new Set(calls.map((call) => call.options?.key)).size).toBe(3);
  });

  it('a refusal that was not a lost answer stays what it was, and a lost answer after it makes the words lost from then on', async () => {
    const { host } = hostSaying(
      (_call, n) => [refusal('switch_off'), refusal('failed'), LOST, refusal('stopped')][n - 1] ?? OK,
    );
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    const reasons: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      const result = await send('hello');
      reasons.push(result.sent ? 'sent' : result.reason);
    }
    expect(reasons).toEqual(['switch_off', 'failed', 'unconfirmed', 'unconfirmed']);
  });

  it('is forgotten with the key: when the twenty most recent failures push the words out, a refusal reads as its own reason', async () => {
    const { host, calls } = hostSaying((call, n) => (n === 1 && call.text === 'first' ? LOST : refusal('failed')));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('first');
    for (let i = 0; i < 20; i += 1) await send(`other ${String(i)}`);
    const again = await send('first');
    expect(again).toMatchObject({ sent: false, reason: 'failed' });
    const keys = calls.map((call) => call.options?.key);
    expect(keys[21]).not.toBe(keys[0]);
  });

  it('is kept while the key is: twenty failures in all are not enough to push lost words out, and a repeat keeps them the newest', async () => {
    const { host, calls } = hostSaying((call, n) => (n === 1 && call.text === 'first' ? LOST : refusal('failed')));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('first');
    for (let i = 0; i < 19; i += 1) await send(`other ${String(i)}`);
    expect(await send('first')).toMatchObject({ sent: false, reason: 'unconfirmed' });
    await send('other 19');
    expect(await send('first')).toMatchObject({ sent: false, reason: 'unconfirmed' });
    const keys = calls.map((call) => call.options?.key);
    expect([keys[20], keys[22]]).toEqual([keys[0], keys[0]]);
  });

  it('a repeat made while the first is open joins it, and a lost answer that is refused is told to both as lost', async () => {
    const first = Promise.withResolvers<Done<object>>();
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : first.promise));
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    await send('hello');
    const one = send('hello');
    const two = send('hello');
    first.resolve(refusal('switch_off'));
    expect(await Promise.all([one, two])).toEqual([
      { sent: false, reason: 'unconfirmed', detail: 'switch_off detail', thread: 'chat-1' },
      { sent: false, reason: 'unconfirmed', detail: 'switch_off detail', thread: 'chat-1', joined: true },
    ]);
    expect(calls).toHaveLength(2);
  });
});

describe('the sender: how a send that did not go reads', () => {
  it.each(NOT_SENT)('%s: the reason and the daemon’s words are handed on as they came', async (reason) => {
    const { host } = hostSaying(() => refusal(reason, `the daemon says ${reason}`));
    const result = await createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({ sent: false, reason, detail: `the daemon says ${reason}`, thread: 'chat-1' });
  });

  it('carries the agreement a licence refusal brings, for the dialog the page already has', async () => {
    const { host } = hostSaying(() => ({
      ok: false,
      reason: 'licences',
      detail: 'a licence is not agreed',
      offer: OFFER,
      notSent: 'licences',
    }));
    const result = await createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({
      sent: false,
      reason: 'licences',
      detail: 'a licence is not agreed',
      offer: OFFER,
      thread: 'chat-1',
    });
  });

  it('reads a licence refusal that names no reason as `licences`, with its agreement', async () => {
    const { host } = hostSaying(() => ({ ok: false, reason: 'licences', detail: 'agree first', offer: OFFER }));
    const result = await createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({ sent: false, reason: 'licences', detail: 'agree first', offer: OFFER, thread: 'chat-1' });
  });

  it('reads a failure that says the session has ended as one to open the page again for, not as a failed start', async () => {
    const { host } = hostSaying(() => SIGNED_OUT);
    const result = await createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({ sent: false, reason: 'failed', detail: 'the key ended', reopen: true, thread: 'chat-1' });
  });

  it('says `unconfirmed` for a refusal that names no reason and is a failure or a timeout: the answer was lost', async () => {
    const results = await Promise.all(
      (['failed', 'timeout'] as const).map((reason) => {
        const { host } = hostSaying(() => ({ ok: false, reason, detail: `no answer: ${reason}` }));
        return createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
      }),
    );
    expect(results).toEqual([
      { sent: false, reason: 'unconfirmed', detail: 'no answer: failed', thread: 'chat-1' },
      { sent: false, reason: 'unconfirmed', detail: 'no answer: timeout', thread: 'chat-1' },
    ]);
  });

  it('says `failed` for a refusal the daemon made in words, and none to try again for a host without the capability', async () => {
    const refused = hostSaying(() => ({ ok: false, reason: 'refused', detail: 'key_reused' }));
    const lacking = hostSaying(() => ({
      ok: false,
      reason: 'no-capability',
      detail: 'this server does not offer channels.say',
    }));
    const partly = hostSaying(() => ({ ok: false, reason: 'partly-up', detail: 'only part of the team is up' }));
    const results = await Promise.all(
      [refused, lacking, partly].map(({ host }) =>
        createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello'),
      ),
    );
    expect(results).toEqual([
      { sent: false, reason: 'failed', detail: 'key_reused', thread: 'chat-1' },
      {
        sent: false,
        reason: 'failed',
        detail: 'this server does not offer channels.say',
        final: true,
        thread: 'chat-1',
      },
      { sent: false, reason: 'failed', detail: 'only part of the team is up', thread: 'chat-1' },
    ]);
  });

  it('is `failed` for a reason this page does not know, and leaves out an empty detail', async () => {
    const { host } = hostSaying(() => ({
      ok: false,
      reason: 'failed',
      detail: '',
      notSent: 'a_later_reason' as NotSentReason,
    }));
    const result = await createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({ sent: false, reason: 'failed', thread: 'chat-1' });
  });

  it('is `unconfirmed`, with the error’s own words, when say rejects or throws, and still sends once', async () => {
    const rejecting = hostSaying(() => Promise.reject(new Error('the stream broke')));
    const throwing: Pick<ApplicationHost, 'say'> = {
      say: () => {
        throw new TypeError('say is broken');
      },
    };
    // A promise that rejects with a plain string: a thenable, since `Promise.reject` is held to Errors by the linter.
    const plain = {
      then: (_resolve: unknown, reject: (reason: unknown) => void): void => {
        reject('plain text');
      },
    };
    const odd = hostSaying(() => plain as unknown as Promise<Done<object>>);
    const results = await Promise.all([
      createSender(rejecting.host, () => 'chat-1', keyMaker().newKey, noStart)('hello'),
      createSender(throwing, () => 'chat-1', keyMaker().newKey, noStart)('hello'),
      createSender(odd.host, () => 'chat-1', keyMaker().newKey, noStart)('hello'),
    ]);
    expect(results).toEqual([
      { sent: false, reason: 'unconfirmed', detail: 'the stream broke', thread: 'chat-1' },
      { sent: false, reason: 'unconfirmed', detail: 'say is broken', thread: 'chat-1' },
      { sent: false, reason: 'unconfirmed', detail: 'plain text', thread: 'chat-1' },
    ]);
    expect(rejecting.calls).toHaveLength(1);
  });

  it('sends nothing, and says so as a plain failure with no chat, when no chat is open to send to', async () => {
    const { host, calls } = hostSaying(() => OK);
    const result = await createSender(host, () => undefined, keyMaker().newKey, noStart)('hello');
    expect(result).toEqual({ sent: false, reason: 'failed', detail: 'No chat is open to send this message to.' });
    expect(calls).toEqual([]);
  });

  it('reads the refusal of failureOf the same way, apart from the chat', () => {
    expect(failureOf({ ok: false, reason: 'timeout', detail: 'x' })).toEqual({ reason: 'unconfirmed', detail: 'x' });
    expect(failureOf({ ok: false, reason: 'timeout', detail: 'x', notSent: 'timeout' })).toEqual({
      reason: 'timeout',
      detail: 'x',
    });
    expect(failureOf(SIGNED_OUT as never)).toEqual({ reason: 'failed', detail: 'the key ended', reopen: true });
  });
});

/** A notice of the fake DOM as the element `retireNotice` takes. */
const retiring = (notice: FakeElement): HTMLElement => notice as unknown as HTMLElement;

/** The Try again button of a notice. */
const tryAgainOf = (shown: FakeElement): FakeElement =>
  found(shown.querySelectorAll('button').find((node) => node.textContent === 'Try again') ?? null, 'Try again');

/** A notice on a page of its own, so that taking it away can be seen. */
function onAPage(failure: NotSentFailure, on: NotSentOn, text = 'my question') {
  const win = strictWindow();
  const log = win.document.createElement('div');
  win.document.body.append(log);
  const shown = notSentNotice(win.document.asDocument(), text, failure, on) as unknown as FakeElement;
  log.append(shown);
  return { log, shown, standing: () => log.children.includes(shown) };
}

/** The Dismiss button of a notice. */
const dismissOf = (shown: FakeElement): FakeElement =>
  found(shown.querySelectorAll('button').find((node) => node.textContent === 'Dismiss') ?? null, 'Dismiss');

/** The buttons of a notice, by their words. */
const pressable = (notice: FakeElement): string[] => notice.querySelectorAll('button').map((node) => node.textContent);

/** What a notice's handlers were told. */
function recorder(): { readonly on: NotSentOn; readonly told: unknown[][] } {
  const told: unknown[][] = [];
  return {
    told,
    on: {
      tryAgain: (text, thread) => {
        told.push(['tryAgain', text, thread]);
      },
      agree: (offer) => {
        told.push(['agree', offer]);
      },
      owner: true,
      stopTeam: () => {
        told.push(['stopTeam']);
      },
      dismiss: () => {
        told.push(['dismiss']);
      },
    },
  };
}

const notice = (failure: NotSentFailure, on: NotSentOn, text = 'my question'): FakeElement =>
  notSentNotice(strictWindow().document.asDocument(), text, failure, on) as unknown as FakeElement;

interface Literal {
  readonly tone: 'error' | 'warn';
  readonly title: string;
  readonly text: string;
  readonly then: string;
}

/** The words of each reason as a person reads them, written out here: a change of a sentence is a change of this table. */
const LITERAL: Readonly<Record<NotSentReason, Literal>> = {
  switch_off: {
    tone: 'error',
    title: 'Chat is switched off.',
    text: 'The website may not start Chat on this machine, because the switch for it is off.',
    then: 'Your message is back in the box below. On the machine, run these two commands, then press Try again.',
  },
  licences: {
    tone: 'warn',
    title: 'Chat needs your agreement first.',
    text: 'A licence or notice has not been agreed to yet, so Chat did not start.',
    then: 'Your message is back in the box below. Press Read the agreement and agree to it, then press Try again.',
  },
  module_off: {
    tone: 'error',
    title: 'Chat did not start.',
    text: 'Tavily is not set up, and Chat needs it to search the web.',
    then: 'Your message is back in the box below. At the machine, run these two commands, then press Try again.',
  },
  no_memory: {
    tone: 'error',
    title: 'Chat did not start.',
    text: 'There is not enough free memory on the machine to start it.',
    then: 'Your message is back in the box below. Close something that is using memory, then press Try again.',
  },
  too_many: {
    tone: 'warn',
    title: 'Too many messages are waiting.',
    text: 'Too many of your messages are already waiting for Chat to start, so this one was not sent.',
    then: 'Your message is back in the box below. Wait until one of them is sent, or an hour has passed, then press Try again.',
  },
  partly_up: {
    tone: 'warn',
    title: 'Chat is only partly running.',
    text: 'Only part of the team is running, so nothing was started.',
    then: 'Your message is back in the box below. Press Stop Chat, then press Try again: sending starts it afresh.',
  },
  stopped: {
    tone: 'warn',
    title: 'The start was stopped.',
    text: 'The start was cancelled before your message could be sent.',
    then: 'Your message is back in the box below. Press Try again to start Chat and send it.',
  },
  timeout: {
    tone: 'warn',
    title: 'Chat took too long to start.',
    text: 'It did not come up within 15 minutes, so your message was not sent. It may still be starting.',
    then: 'Your message is back in the box below. Wait a little, then press Try again.',
  },
  failed: {
    tone: 'error',
    title: 'Your message was not sent.',
    text: 'Something went wrong on the way to Chat.',
    then: 'Your message is back in the box below. Press Try again.',
  },
};

/** The words of the reasons that name a button of their own, for the page that did not give it. */
const WITHOUT: Readonly<Record<'licences' | 'partly_up' | 'switch_off', string>> = {
  switch_off:
    'Your message is back in the box below. Ask the owner of the machine to switch it on, then press Try again.',
  licences: 'Your message is back in the box below. Ask the owner of the machine to agree to it, then press Try again.',
  partly_up:
    'Your message is back in the box below. Stop the team at the machine, then press Try again: sending starts it afresh.',
};

/** What a lost answer's notice says of Dismiss, and only when it has one: no sentence names a button that is not shown. */
const DISMISS_SENTENCE = 'Dismiss throws this copy away.';

const UNCONFIRMED: Literal = {
  tone: 'warn',
  title: 'Chat did not confirm your message.',
  text: 'The answer was lost on the way, so it is not known whether the message was sent.',
  then: 'Your message is shown below, to read or copy. It is kept only on this page. Press Try again: it goes once only, even if Chat already has it.',
};
const FINAL: Literal = {
  tone: 'error',
  title: 'Your message was not sent.',
  text: 'This server does not offer sending a message from this page.',
  then: 'Your message is back in the box below. It cannot be sent from this page.',
};
const SIGNED_OUT_LITERAL: Literal = {
  tone: 'error',
  title: 'You are signed out.',
  text: 'Your session has ended, so your message was not sent.',
  then: 'Your message is in the box below. Copy it if you want to keep it, then open this page again.',
};

/** What a notice shows, as a person reads it: its tone, the title and the words after it, and what to do. */
function read(shown: FakeElement): Literal & { readonly lead: string } {
  const row = found(shown.querySelector('.c-notice__row'), 'row');
  const lead = found(row.children[0] ?? null, 'lead').textContent;
  const title = found(shown.querySelector('.c-notice__title'), 'title').textContent;
  const paragraphs = shown.children.filter((child) => child.tagName === 'P' && child.className === '');
  return {
    tone: shown.className.includes('c-notice--warn') ? 'warn' : 'error',
    title,
    text: lead.slice(title.length + 1),
    then: paragraphs.map((paragraph) => paragraph.textContent).join(' '),
    lead,
  };
}

describe('what is shown when a prompt was not sent: the nine reasons', () => {
  it.each(NOT_SENT)(
    '%s: an alert with its words as they are written here, and Try again, which hands the text back',
    (reason) => {
      const { on, told } = recorder();
      const failure = {
        reason,
        detail: `the daemon says ${reason}`,
        thread: 'chat-4',
        ...(reason === 'licences' ? { offer: OFFER } : {}),
      };
      const shown = notice(failure, on, 'what the person wrote');
      const expected = LITERAL[reason];
      expect(shown.getAttribute('role')).toBe('alert');
      const seen = read(shown);
      expect([seen.tone, seen.title, seen.text, seen.then, seen.lead]).toEqual([
        expected.tone,
        expected.title,
        expected.text,
        expected.then,
        `${expected.title} ${expected.text}`,
      ]);
      // R230 item 4: the raw line is for a reason the notice's words do not name: `failed` alone.
      if (reason === 'failed')
        expect(found(shown.querySelector('.c-notice__meta'), 'detail').textContent).toBe(`the daemon says ${reason}`);
      else expect(shown.querySelector('.c-notice__meta')).toBeNull();
      expect(pressable(shown)).not.toContain('Dismiss');
      const retry = tryAgainOf(shown);
      expect(retry.className).toBe('c-retry');
      retry.click();
      expect(told).toEqual([['tryAgain', 'what the person wrote', 'chat-4']]);
    },
  );

  it('hands Try again no chat when the failure names none', () => {
    const { on, told } = recorder();
    tryAgainOf(notice({ reason: 'failed' }, on, 'words')).click();
    expect(told).toEqual([['tryAgain', 'words', undefined]]);
  });

  it('has words for the nine reasons of the contract, in its order, and for no other', () => {
    expect(Object.keys(NOT_SENT_WORDS)).toEqual([...NOT_SENT]);
    NOT_SENT.forEach((reason) => {
      const entry = NOT_SENT_WORDS[reason];
      expect([entry.tone, entry.title, entry.text, entry.then]).toEqual([
        LITERAL[reason].tone,
        LITERAL[reason].title,
        LITERAL[reason].text,
        LITERAL[reason].then,
      ]);
    });
    expect(
      Object.keys(NOT_SENT_WORDS).filter((reason) => 'without' in NOT_SENT_WORDS[reason as NotSentReason]),
    ).toEqual(['switch_off', 'licences', 'partly_up']);
    expect([
      NOT_SENT_WORDS.licences.without,
      NOT_SENT_WORDS.partly_up.without,
      UNCONFIRMED_WORDS.then,
      FINAL_WORDS.then,
      SIGNED_OUT_WORDS.then,
    ]).toEqual([WITHOUT.licences, WITHOUT.partly_up, UNCONFIRMED.then, FINAL.then, SIGNED_OUT_LITERAL.then]);
    expect(new Set(Object.values(NOT_SENT_WORDS).map((entry) => entry.text)).size).toBe(NOT_SENT.length);
  });

  it('module_off is the mock’s notice: Tavily is not set up, and the two commands are shown, one in each block', () => {
    const shown = notice({ reason: 'module_off' }, recorder().on);
    expect(shown.className).toBe('c-notice c-notice--error');
    expect(found(shown.querySelector('.c-notice__title'), 'title').textContent).toBe('Chat did not start.');
    expect(shown.textContent).toContain('Tavily is not set up, and Chat needs it to search the web.');
    expect(shown.textContent).toContain(
      'Your message is back in the box below. At the machine, run these two commands, then press Try again.',
    );
    expect(shown.querySelectorAll('.c-pre').map((block) => block.textContent)).toEqual([
      'pbpaste | asha --set-secret module=tavily name=TAVILY_API_KEY',
      'asha --enable-module id=tavily conversation=<usd> day=<usd> month=25',
    ]);
    expect(TAVILY_STEPS.map((step) => step.command)).toEqual(
      shown.querySelectorAll('.c-pre').map((b) => b.textContent),
    );
    expect(shown.textContent).toContain('1. Store your Tavily key. Copy it first; it is read from the clipboard.');
    expect(shown.textContent).toContain('2. Turn the module on, with the spending limits you choose.');
  });

  it('shows commands for module_off and, to the owner, switch_off only: no other reason has a command block', () => {
    NOT_SENT.filter((reason) => reason !== 'module_off' && reason !== 'switch_off').forEach((reason) => {
      const shown = notice({ reason, detail: 'x' }, recorder().on);
      expect([reason, shown.querySelectorAll('.c-pre').length]).toEqual([reason, 0]);
      expect(shown.textContent).not.toContain('asha --');
      expect(shown.textContent).not.toContain('Tavily');
    });
  });

  it('licences offers the agreement through the handler the page gave, with the offer it carried or none for the page to ask again (R282)', () => {
    const { on, told } = recorder();
    const withOffer = notice({ reason: 'licences', offer: OFFER }, on);
    expect(pressable(withOffer)).toEqual(['Read the agreement', 'Try again']);
    expect(withOffer.querySelectorAll('button').map((node) => node.className)).toEqual(['c-retry', 'c-retry']);
    expect(read(withOffer).then).toBe(LITERAL.licences.then);
    found(withOffer.querySelectorAll('button')[0] ?? null, 'agreement button').click();
    expect(told).toEqual([['agree', OFFER]]);
    // A prompt an earlier page sent carries no agreement: the button is still there, for the page to ask for it again.
    const without = notice({ reason: 'licences' }, on);
    expect(pressable(without)).toEqual(['Read the agreement', 'Try again']);
    expect(read(without).then).toBe(LITERAL.licences.then);
    found(without.querySelectorAll('button')[0] ?? null, 'agreement button').click();
    expect(told).toEqual([
      ['agree', OFFER],
      ['agree', undefined],
    ]);
    const noHandler = notice({ reason: 'licences', offer: OFFER }, { tryAgain: () => undefined });
    expect([pressable(noHandler), read(noHandler).then]).toEqual([['Try again'], WITHOUT.licences]);
  });

  it("switch_off gives the owner the two commands that switch the website's access on, each with Copy, and anyone else words to ask the owner (R282)", () => {
    const shown = notice({ reason: 'switch_off' }, recorder().on);
    expect(shown.querySelectorAll('.c-pre').map((node) => node.textContent)).toEqual([
      'asha --cloud channels on',
      'asha --cloud apps on',
    ]);
    const asked = notice({ reason: 'switch_off' }, { tryAgain: () => undefined });
    expect([pressable(asked), read(asked).then, asked.querySelectorAll('.c-pre').length]).toEqual([
      ['Try again'],
      WITHOUT.switch_off,
      0,
    ]);
  });

  it('a session that ended has Open the page again where the page gave it, and says to press it (R282)', () => {
    const opened: string[] = [];
    const shown = notice(
      { reason: 'failed', reopen: true },
      { tryAgain: () => undefined, reopen: () => opened.push('reopen') },
    );
    expect(pressable(shown)).toEqual(['Open the page again']);
    expect(read(shown).then).toBe(
      'Your message is in the box below. Copy it if you want to keep it, then press Open the page again.',
    );
    found(shown.querySelectorAll('button')[0] ?? null, 'the button').click();
    expect(opened).toEqual(['reopen']);
    expect(pressable(notice({ reason: 'failed', reopen: true }, { tryAgain: () => undefined }))).toEqual([]);
  });

  it('partly_up offers to stop the team through the handler the page gave, and says what to do when it gave none', () => {
    const { on, told } = recorder();
    const shown = notice({ reason: 'partly_up' }, on);
    expect(pressable(shown)).toEqual(['Stop Chat', 'Try again']);
    expect(read(shown).then).toBe(LITERAL.partly_up.then);
    found(shown.querySelectorAll('button')[0] ?? null, 'stop button').click();
    expect(told).toEqual([['stopTeam']]);
    const without = notice({ reason: 'partly_up' }, { tryAgain: () => undefined });
    expect([pressable(without), read(without).then]).toEqual([['Try again'], WITHOUT.partly_up]);
  });

  it('offers no agreement and no stop for any other reason, whatever handlers it was given', () => {
    NOT_SENT.filter((reason) => reason !== 'licences' && reason !== 'partly_up').forEach((reason) => {
      // module_off's two commands each have their Copy (R282), which fixes nothing on the page.
      const copies = reason === 'module_off' || reason === 'switch_off' ? ['Copy', 'Copy'] : [];
      expect(pressable(notice({ reason, offer: OFFER }, recorder().on))).toEqual(['Try again', ...copies]);
    });
  });

  it('names no button in its words that it does not show, for any reason, offer or handler', () => {
    const labels = ['Read the agreement', 'Stop Chat', 'Try again'];
    const failures: NotSentFailure[] = [
      ...NOT_SENT.flatMap((reason) => [{ reason }, { reason, offer: OFFER }]),
      { reason: 'unconfirmed' },
      { reason: 'failed', final: true },
      { reason: 'failed', reopen: true },
    ];
    const handlers: NotSentOn[] = [
      recorder().on,
      { tryAgain: () => undefined },
      { tryAgain: () => undefined, agree: () => undefined },
      { tryAgain: () => undefined, stopTeam: () => undefined },
    ];
    let checked = 0;
    for (const failure of failures) {
      for (const on of handlers) {
        const shown = notice(failure, on);
        const spoken = [
          found(shown.querySelector('.c-notice__row'), 'row').children[0]?.textContent ?? '',
          ...shown.children.filter((child) => child.tagName === 'P').map((paragraph) => paragraph.textContent),
        ].join(' ');
        const buttons = pressable(shown);
        labels
          .filter((label) => spoken.includes(label))
          .forEach((label) => {
            expect([failure, label, buttons.includes(label)]).toEqual([failure, label, true]);
          });
        checked += 1;
      }
    }
    expect(checked).toBe(failures.length * handlers.length);
  });

  it('shows a detail as text: markup in it is words, and a long one is cut at 600 characters', () => {
    const hostile = '<img src=x onerror=alert(1)> & <script>go()</script>';
    const shown = notice({ reason: 'failed', detail: hostile }, recorder().on);
    const meta = found(shown.querySelector('.c-notice__meta'), 'detail');
    expect([meta.textContent, meta.children.length, shown.querySelectorAll('img').length]).toEqual([hostile, 0, 0]);
    const long = notice({ reason: 'failed', detail: 'w'.repeat(1_000) }, recorder().on);
    expect(found(long.querySelector('.c-notice__meta'), 'detail').textContent).toBe(`${'w'.repeat(599)}${ELLIPSIS}`);
  });

  it('cuts a detail by characters, so that a pair of code units is never split', () => {
    const face = '\u{1F600}';
    const shown = notice({ reason: 'failed', detail: `${'w'.repeat(598)}${face.repeat(5)}` }, recorder().on);
    expect(found(shown.querySelector('.c-notice__meta'), 'detail').textContent).toBe(
      `${'w'.repeat(598)}${face}${ELLIPSIS}`,
    );
  });

  it('shows no detail when it has none', () => {
    expect(notice({ reason: 'failed' }, recorder().on).querySelector('.c-notice__meta')).toBeNull();
  });
});

describe('what is shown when the answer was lost, when a send cannot be tried again, and when the session has ended', () => {
  it('an unconfirmed send says it is not known whether the message was sent, and that Try again sends it once only', () => {
    const { on, told } = recorder();
    const shown = notice({ reason: 'unconfirmed', detail: 'the stream broke', thread: 'chat-2' }, on, 'was it sent?');
    const seen = read(shown);
    expect([seen.tone, seen.title, seen.text, seen.then]).toEqual([
      UNCONFIRMED.tone,
      UNCONFIRMED.title,
      UNCONFIRMED.text,
      `${UNCONFIRMED.then} ${DISMISS_SENTENCE}`,
    ]);
    expect(shown.getAttribute('role')).toBe('alert');
    expect(shown.textContent).not.toContain('back in the box');
    expect(shown.textContent).not.toContain('not sent');
    // R230 item 4: the words name the reason (the answer was lost): the host's own line under them is not drawn.
    expect(shown.querySelector('.c-notice__meta')).toBeNull();
    expect(shown.textContent).not.toContain('the stream broke');
    expect(pressable(shown)).toEqual(['Try again', 'Dismiss']);
    tryAgainOf(shown).click();
    expect(told).toEqual([['tryAgain', 'was it sent?', 'chat-2']]);
  });

  it('R229 item 5: says in one short sentence that the words are kept only on this page', () => {
    const shown = notice({ reason: 'unconfirmed', thread: 'chat-2' }, recorder().on, 'was it sent?');
    expect(shown.textContent.split('It is kept only on this page.')).toHaveLength(2);
    expect(read(shown).then).toContain('It is kept only on this page.');
    expect(UNCONFIRMED_WORDS.then).toContain('It is kept only on this page.');
  });

  it('R229 item 5: has a Dismiss beside Try again, in the same button style, that retires the notice and hands nothing back', () => {
    const { on, told } = recorder();
    const { shown, standing } = onAPage({ reason: 'unconfirmed', thread: 'chat-2' }, on, 'was it sent?');
    const buttonsOf = shown.querySelectorAll('button');
    expect(buttonsOf.map((b) => [b.textContent, b.className])).toEqual([
      ['Try again', 'c-retry'],
      ['Dismiss', 'c-retry'],
    ]);
    expect(buttonsOf[0]?.parentElement).toBe(buttonsOf[1]?.parentElement);
    const dismiss = dismissOf(shown);
    dismiss.click();
    dismiss.click();
    expect(told).toEqual([['dismiss']]);
    expect(standing()).toBe(false);
    // A retired notice does nothing when it is pressed on, whatever the button.
    tryAgainOf(shown).click();
    expect(told).toEqual([['dismiss']]);
  });

  it('R229 item 5: Try again takes the Dismiss away with its notice, and neither tells the page twice', () => {
    const { on, told } = recorder();
    const { shown, standing } = onAPage({ reason: 'unconfirmed', thread: 'chat-2' }, on, 'was it sent?');
    tryAgainOf(shown).click();
    dismissOf(shown).click();
    expect([standing(), told]).toEqual([false, [['tryAgain', 'was it sent?', 'chat-2']]]);
  });

  it('fix round 2: the notice says what Dismiss does when it has one, and says nothing of it when it has none', () => {
    const { on } = recorder();
    const without: NotSentOn = { tryAgain: on.tryAgain };
    const withIt = notice({ reason: 'unconfirmed', thread: 'chat-2' }, on, 'was it sent?');
    expect(read(withIt).then).toBe(`${UNCONFIRMED.then} ${DISMISS_SENTENCE}`);
    expect(withIt.textContent.split(DISMISS_SENTENCE)).toHaveLength(2);
    const lacking = notice({ reason: 'unconfirmed', thread: 'chat-2' }, without, 'was it sent?');
    expect(read(lacking).then).toBe(UNCONFIRMED.then);
    expect(lacking.textContent).not.toContain('Dismiss');
    // Every other failure, with every handler, names no Dismiss.
    for (const reason of NOT_SENT) expect(notice({ reason, offer: OFFER }, on).textContent).not.toContain('Dismiss');
  });

  it('fix round 3: a notice with two buttons or more says so in the class of its row, so that the stylesheet can put them under the text; one with one or none does not', () => {
    const { on } = recorder();
    const rowClass = (shown: FakeElement): string => found(shown.querySelector('.c-notice__row'), 'row').className;
    const PAIR = 'c-notice__row c-notice__row--buttons';
    const ONE = 'c-notice__row';
    // Try again and Dismiss; Read the agreement and Try again; Stop Chat and Try again.
    expect(rowClass(notice({ reason: 'unconfirmed', thread: 'chat-2' }, on))).toBe(PAIR);
    expect(rowClass(notice({ reason: 'licences', offer: OFFER }, on))).toBe(PAIR);
    expect(rowClass(notice({ reason: 'partly_up' }, on))).toBe(PAIR);
    // Try again alone, as the design draws it: the layout is the design's. The same lost answer with no Dismiss.
    for (const reason of NOT_SENT.filter((name) => name !== 'licences' && name !== 'partly_up'))
      expect(rowClass(notice({ reason }, on))).toBe(ONE);
    expect(rowClass(notice({ reason: 'unconfirmed' }, { tryAgain: on.tryAgain }))).toBe(ONE);
    // No button at all.
    expect(rowClass(notice({ reason: 'failed', reopen: true }, on))).toBe(ONE);
    expect(rowClass(notice({ reason: 'failed', final: true }, on))).toBe(ONE);
    // The class is the count of buttons the row holds: two or more.
    for (const failure of [
      { reason: 'unconfirmed' },
      { reason: 'licences', offer: OFFER },
      { reason: 'failed' },
    ] as const) {
      const shown = notice(failure, on);
      const row = found(shown.querySelector('.c-notice__row'), 'row');
      expect(row.className.includes('--buttons')).toBe(row.querySelectorAll('button').length > 1);
    }
  });

  it('R229 item 5: shows no Dismiss when the page gave none, and none on any other failure', () => {
    const { on } = recorder();
    const without: NotSentOn = { tryAgain: on.tryAgain };
    expect(pressable(notice({ reason: 'unconfirmed' }, without))).toEqual(['Try again']);
    for (const reason of NOT_SENT) expect(pressable(notice({ reason, offer: OFFER }, on))).not.toContain('Dismiss');
    expect(pressable(notice({ reason: 'failed', final: true }, on))).toEqual([]);
    expect(pressable(notice({ reason: 'failed', reopen: true }, on))).toEqual([]);
  });

  it('R230 item 4: the raw line is drawn for a reason the words do not name, and for none of the others', () => {
    const { on } = recorder();
    const failed = notice({ reason: 'failed', detail: 'key_reused' }, on);
    expect(found(failed.querySelector('.c-notice__meta'), 'detail').textContent).toBe('key_reused');
    for (const reason of NOT_SENT.filter((one) => one !== 'failed'))
      expect(notice({ reason, detail: `refused: ${reason}` }, on).querySelector('.c-notice__meta')).toBeNull();
    expect(
      notice({ reason: 'unconfirmed', detail: 'the connection was cut' }, on).querySelector('.c-notice__meta'),
    ).toBeNull();
    expect(notice({ reason: 'failed', detail: 'x', final: true }, on).querySelector('.c-notice__meta')).toBeNull();
    expect(notice({ reason: 'failed', detail: 'x', reopen: true }, on).querySelector('.c-notice__meta')).toBeNull();
  });

  it('a send that cannot be tried again says so, shows no Try again, and keeps the words in the box', () => {
    const shown = notice(
      { reason: 'failed', final: true, detail: 'this server does not offer channels.say' },
      recorder().on,
    );
    const seen = read(shown);
    expect([seen.tone, seen.title, seen.text, seen.then]).toEqual([FINAL.tone, FINAL.title, FINAL.text, FINAL.then]);
    expect(pressable(shown)).toEqual([]);
  });

  it('asks the person to open the page again, keeps the words in the box, and offers no Try again', () => {
    const { on } = recorder();
    const shown = notice({ reason: 'failed', detail: 'the key ended', reopen: true }, on);
    expect(shown.getAttribute('role')).toBe('alert');
    const seen = read(shown);
    expect([seen.tone, seen.title, seen.text, seen.then]).toEqual([
      SIGNED_OUT_LITERAL.tone,
      SIGNED_OUT_LITERAL.title,
      SIGNED_OUT_LITERAL.text,
      SIGNED_OUT_LITERAL.then,
    ]);
    expect(pressable(shown)).toEqual([]);
    expect(shown.querySelectorAll('.c-pre')).toEqual([]);
  });

  it('shows no commands for a module_off that could not be tried again or that ended the session', () => {
    expect(notice({ reason: 'module_off', reopen: true }, recorder().on).querySelectorAll('.c-pre')).toEqual([]);
    expect(notice({ reason: 'module_off', final: true }, recorder().on).querySelectorAll('.c-pre')).toEqual([]);
  });

  it('shows the words of a lost answer as text, so that they can be read and copied, and the words of no other failure', () => {
    const words = '<img src=x onerror=alert(1)> **not** markup\nand a second line';
    const shown = notice({ reason: 'unconfirmed', thread: 'chat-1' }, recorder().on, words);
    const block = found(shown.querySelector('.c-pre'), 'the words');
    expect([block.textContent, block.children.length]).toEqual([words, 0]);
    for (const reason of NOT_SENT.filter((one) => one !== 'module_off' && one !== 'switch_off'))
      expect(notice({ reason, thread: 'chat-1' }, recorder().on, words).querySelectorAll('.c-pre')).toEqual([]);
    for (const failure of [{ reopen: true as const }, { final: true as const }])
      expect(notice({ reason: 'failed', ...failure }, recorder().on, words).querySelectorAll('.c-pre')).toEqual([]);
  });
});

describe('what Try again does to its own notice, and what retireNotice does to any', () => {
  it('takes its notice away at the press, and a second press does nothing, in the same tick too', () => {
    const { on, told } = recorder();
    const { shown, standing } = onAPage({ reason: 'failed', thread: 'chat-1' }, on);
    expect(standing()).toBe(true);
    const pressed = tryAgainOf(shown);
    pressed.click();
    pressed.click();
    expect([standing(), told]).toEqual([false, [['tryAgain', 'my question', 'chat-1']]]);
    pressed.click();
    expect(told).toHaveLength(1);
  });

  it.each(['switch_off', 'licences', 'module_off', 'partly_up', 'unconfirmed'] as const)(
    '%s: the same, whatever the other buttons of the notice are',
    (reason) => {
      const { on, told } = recorder();
      const { shown, standing } = onAPage(
        { reason, offer: OFFER, thread: 'chat-9' },
        { ...on, agree: on.agree, stopTeam: on.stopTeam },
      );
      const pressed = tryAgainOf(shown);
      pressed.click();
      pressed.click();
      expect([standing(), told]).toEqual([false, [['tryAgain', 'my question', 'chat-9']]]);
    },
  );

  it('leaves the notice while the agreement or Stop Chat is pressed, which send nothing', () => {
    const { on, told } = recorder();
    const agreeing = onAPage({ reason: 'licences', offer: OFFER }, on);
    agreeing.shown
      .querySelectorAll('button')
      .find((node) => node.textContent === 'Read the agreement')
      ?.click();
    const stopping = onAPage({ reason: 'partly_up' }, on);
    stopping.shown
      .querySelectorAll('button')
      .find((node) => node.textContent === 'Stop Chat')
      ?.click();
    expect([agreeing.standing(), stopping.standing(), told]).toEqual([true, true, [['agree', OFFER], ['stopTeam']]]);
  });

  it('retireNotice takes a notice away for good: its Try again does nothing even when the page puts the element back', () => {
    const { on, told } = recorder();
    const { log, shown, standing } = onAPage({ reason: 'unconfirmed', thread: 'chat-1' }, on);
    retireNotice(shown as unknown as HTMLElement);
    expect(standing()).toBe(false);
    log.append(shown);
    tryAgainOf(shown).click();
    expect([standing(), told]).toEqual([true, []]);
  });
});

describe("the commands equal the CLI's flag names", () => {
  const cli = readFileSync(join(ROOT, 'src', 'cli', 'modules.ts'), 'utf8');
  const tavily = JSON.parse(readFileSync(join(ROOT, 'modules', 'tavily', 'module.json'), 'utf8')) as {
    readonly id: string;
    readonly secrets: readonly string[];
  };

  /** A command as words: its flag, and the names of its arguments in order. */
  const readCommand = (
    command: string,
  ): { readonly flag: string; readonly names: string[]; readonly values: string[] } => {
    const parts = command.split(' ').filter((part) => part !== '');
    const flag = parts.find((part) => part.startsWith('--')) ?? '';
    const pairs = parts.filter((part) => part.includes('=')).map((part) => part.split('='));
    return { flag, names: pairs.map(([name]) => name ?? ''), values: pairs.map(([, value]) => value ?? '') };
  };

  /** The usage the CLI's own comment gives a flag: the text between the backticks that follow "asha <flag> ". */
  const usageOf = (flag: string): string | undefined =>
    cli
      .split('\n')
      .map((line) => line.split('`'))
      .find((pieces) => pieces[1]?.startsWith(`asha ${flag} `) === true)?.[1];

  it('names each flag, and each argument of it, as the CLI’s usage and its argument list do', () => {
    const [setSecret, enable] = TAVILY_STEPS.map((step) => readCommand(step.command));
    expect([setSecret?.flag, enable?.flag]).toEqual(['--set-secret', '--enable-module']);
    expect(setSecret?.names).toEqual(readCommand(usageOf('--set-secret') ?? '').names);
    expect(enable?.names).toEqual(readCommand(usageOf('--enable-module') ?? '').names);
    expect(setSecret?.names).toEqual(['module', 'name']);
    expect(enable?.names).toEqual(['id', 'conversation', 'day', 'month']);
    expect(cli).toContain("parseModuleArgs(argv, ['module', 'name']");
    expect(cli).toContain("parseModuleArgs(argv, ['id', 'conversation', 'day', 'month']");
  });

  it('names the module and its secret as the Tavily module does', () => {
    const [setSecret, enable] = TAVILY_STEPS.map((step) => readCommand(step.command));
    expect(setSecret?.values).toEqual([tavily.id, tavily.secrets[0]]);
    expect(enable?.values[0]).toBe(tavily.id);
    expect(tavily.secrets).toHaveLength(1);
  });

  it('reads the key from the clipboard and pipes it in, since --set-secret takes its value on standard input alone', () => {
    expect(TAVILY_STEPS[0].command.startsWith('pbpaste | asha --set-secret ')).toBe(true);
    expect(cli).toContain('pbpaste | asha --set-secret');
  });
});

/** The real local host over a scripted daemon client: what the page's `say` is given when the key ended or a stream is cut. */
function realHost(arrange: (client: FakeDaemonClient) => void): Pick<ApplicationHost, 'say'> {
  const fake = new FakeDaemonClient();
  arrange(fake);
  const client = Object.assign(Object.create(DaemonClient.prototype) as DaemonClient, {
    json: fake.json,
    stream: fake.stream,
    report: fake.report,
    download: fake.download,
    upload: fake.upload,
    apiCall: fake.apiCall,
    cut: (path: string) => fake.cut(path),
  });
  return new LocalHost({
    client,
    app: 'chat',
    user: 'user-1',
    capabilities: CAPABILITIES,
    serverMinor: 7,
    objectUrl: () => 'blob:x',
    saveBlob: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
}

describe('the sender over the real local host: what a person is told of what the host really answers', () => {
  const SIGNED_OUT_LINE = '✗ run asha --app again';
  const sendOver = (host: Pick<ApplicationHost, 'say'>): Promise<SendResult> =>
    createSender(host, () => 'chat-1', keyMaker().newKey, noStart)('a question');

  it('a refused sign-in is a session that ended: the page is asked to be opened again, and Try again is not offered', async () => {
    const host = realHost((client) => {
      client.streams.push(() => Promise.reject(new PortalFailure('unauthorized', `${SIGNED_OUT_LINE}\n`)));
    });
    const result = await sendOver(host);
    expect(result).toEqual({ sent: false, reason: 'failed', detail: SIGNED_OUT_LINE, reopen: true, thread: 'chat-1' });
    const shown = notice(result as NotSentFailure & { sent: false }, recorder().on);
    expect([read(shown).title, pressable(shown)]).toEqual(['You are signed out.', []]);
    // R230 item 4: the notice's own words name the reason (the session ended), so the host's raw line is not drawn under it.
    expect(shown.textContent).not.toContain(SIGNED_OUT_LINE);
  });

  it.each([
    [
      'a request that timed out',
      (client: FakeDaemonClient): void => {
        client.streams.push(() =>
          Promise.reject(new PortalFailure('report', '✗ timeout: x\n', 'timeout', '/v1/conversations')),
        );
      },
    ],
    [
      'a request that could not be made',
      (client: FakeDaemonClient): void => {
        client.streams.push(() =>
          Promise.reject(new PortalFailure('report', '✗ request_failed: x\n', 'request_failed', 'POST TypeError')),
        );
      },
    ],
    [
      'a stream that ends before the message was posted',
      (client: FakeDaemonClient): void => {
        client.streams.push(streamOf([]));
      },
    ],
    [
      'an error the daemon sent in the stream',
      (client: FakeDaemonClient): void => {
        client.streams.push(streamOf([{ type: 'error', reason: 'conversation_failed', detail: 'the post failed' }]));
      },
    ],
  ])(
    '%s is a lost answer: it is not known whether the message was sent, and Try again sends it once',
    async (_name, arrange) => {
      const host = realHost(arrange);
      const result = await sendOver(host);
      expect(result).toMatchObject({ sent: false, reason: 'unconfirmed', thread: 'chat-1' });
      const shown = notice(result as NotSentFailure & { sent: false }, recorder().on);
      expect([read(shown).title, pressable(shown)]).toEqual([UNCONFIRMED.title, ['Try again', 'Dismiss']]);
    },
  );

  it('a refusal in the daemon’s words, and a reason it names, are not told as a lost answer', async () => {
    const refused = realHost((client) => {
      client.streams.push(() => Promise.resolve({ status: 409, text: JSON.stringify({ error: 'key_reused' }) }));
    });
    const named = realHost((client) => {
      client.streams.push(streamOf([{ type: 'not_sent', reason: 'module_off', detail: 'Tavily is off' }]));
    });
    expect(await sendOver(refused)).toMatchObject({ sent: false, reason: 'failed', detail: 'key_reused' });
    expect(await sendOver(named)).toMatchObject({ sent: false, reason: 'module_off', detail: 'Tavily is off' });
  });

  it('a lost answer, and then a refused sign-in on its repeat: still a lost answer, under the same key, with no word of a session that ended', async () => {
    const keys: unknown[] = [];
    const host = realHost((client) => {
      client.streams.push(
        (call) => {
          keys.push((call.init.body as { key?: string }).key);
          return Promise.reject(new PortalFailure('report', '✗ timeout: x\n', 'timeout', '/v1/conversations'));
        },
        (call) => {
          keys.push((call.init.body as { key?: string }).key);
          return Promise.reject(new PortalFailure('unauthorized', `${SIGNED_OUT_LINE}\n`));
        },
      );
    });
    const send = createSender(host, () => 'chat-1', keyMaker().newKey, noStart);
    expect(await send('a question')).toMatchObject({ sent: false, reason: 'unconfirmed' });
    const again = await send('a question');
    expect(again).toEqual({ sent: false, reason: 'unconfirmed', detail: SIGNED_OUT_LINE, thread: 'chat-1' });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    const shown = notice(again as NotSentFailure & { sent: false }, recorder().on);
    expect([read(shown).title, pressable(shown)]).toEqual([UNCONFIRMED.title, ['Try again', 'Dismiss']]);
    expect(shown.textContent).not.toContain('signed out');
  });
});

/**
 * What a stand-in page may get wrong, each one a duty the report gives the page: a check that cannot see a fault is no check,
 * so the tests that count lost words and double sends are run once with each fault and must fail.
 */
type PageFault =
  /** The words of a failure are not put back into the box. */
  | 'never-puts-back'
  /** A notice stays when the composer says that its words are no longer in the box as they were put back. */
  | 'ignores-retire'
  /** The words of a lost answer are put back into the box as well as shown in the notice. */
  | 'puts-back-lost-answers'
  /** A lost-answer notice stays when the same words to the same chat were sent and went. */
  | 'keeps-notice-of-a-sent-message'
  /** The page makes a new sender for each send, so that no key and no lost answer is remembered. */
  | 'forgets-the-sender';

interface PageOptions {
  readonly fault?: PageFault;
  /** Makes the id of a new chat when a text is sent from one, as the page does before it sends. */
  readonly mint?: () => string;
  /** Whether the message of these words to this chat may have arrived: an attempt of it was lost, and none went since. */
  readonly mayHaveArrived?: (thread: string, text: string) => boolean;
}

interface PageNotice {
  readonly shown: FakeElement;
  readonly text: string;
  readonly failure: NotSentFailure;
  /** Whether the message may have arrived when this notice was drawn (see `PageOptions.mayHaveArrived`). */
  readonly mayHaveArrived: boolean;
}

/**
 * A stand-in for the page's wiring, as the report gives it to the page: the composer with the open chat, a sender, a
 * counter for the put-backs, and a notice drawn in a log for each failure. The words of a failure go back into the box
 * unless the answer was lost (those stay in the notice alone); the notice goes when the composer says its words are no
 * longer in the box as they were put back, and when the same words to the same chat went; Try again takes the words
 * out of the box and sends them again.
 */
function page(host: Pick<ApplicationHost, 'say'>, first: string | null = 'chat-1', options: PageOptions = {}) {
  const win = strictWindow();
  const root = win.document.createElement('div');
  const log = win.document.createElement('div');
  win.document.body.append(root, log);
  let open: string | undefined = first ?? undefined;
  let putBack: PutBack | undefined;
  let n = 0;
  const keys = keyMaker();
  const sender = createSender(host, () => open, keys.newKey, noStart);
  const outcomes: Promise<SendResult>[] = [];
  const notices: PageNotice[] = [];
  const byNumber = new Map<number, FakeElement>();
  const props = (): ComposerProps => ({
    busy: false,
    ...(open === undefined ? {} : { chat: open }),
    ...(putBack === undefined ? {} : { putBack }),
  });
  /** One event for the composer: the words put back into a chat's box (for `shown`'s notice), or taken out of it. */
  const give = (text: string, chat: string | undefined, shown?: FakeElement, take?: true): void => {
    n += 1;
    if (shown !== undefined) byNumber.set(n, shown);
    putBack = { text, n, ...(chat === undefined ? {} : { chat }), ...(take === undefined ? {} : { take }) };
    view.update(props());
  };
  const go = async (text: string, chat: string | undefined): Promise<SendResult> => {
    const sending =
      options.fault === 'forgets-the-sender' ? createSender(host, () => open, keys.newKey, noStart) : sender;
    const result = await sending(text, chat);
    if (result.sent) {
      if (options.fault !== 'keeps-notice-of-a-sent-message')
        for (const entry of notices)
          if (entry.failure.reason === 'unconfirmed' && entry.failure.thread === result.thread && entry.text === text)
            retireNotice(retiring(entry.shown));
      return result;
    }
    if (result.joined === true) return result;
    const failure: NotSentFailure = result;
    const shown = notSentNotice(win.document.asDocument(), text, failure, {
      tryAgain: (again, thread) => {
        give(again, thread, undefined, true);
        outcomes.push(go(again, thread));
        view.focus();
      },
    }) as unknown as FakeElement;
    notices.push({
      shown,
      text,
      failure,
      mayHaveArrived: options.mayHaveArrived?.(result.thread ?? '', text) === true,
    });
    log.append(shown);
    const goesBack =
      options.fault !== 'never-puts-back' &&
      (failure.reason !== 'unconfirmed' || options.fault === 'puts-back-lost-answers');
    if (goesBack) give(text, result.thread, shown);
    return result;
  };
  const view = createComposer(asHtml(root), props(), {
    send: (text, chat) => {
      let to = chat;
      if (to === undefined && options.mint !== undefined) {
        to = options.mint();
        view.named(to);
        open = to;
        view.update(props());
      }
      outcomes.push(go(text, to));
    },
    stop: noStart,
    retire: (number) => {
      const shown = byNumber.get(number);
      if (shown !== undefined && options.fault !== 'ignores-retire') retireNotice(retiring(shown));
    },
  });
  const field = found(root.querySelector('textarea'), 'box');
  return {
    win,
    root,
    log,
    field,
    view,
    outcomes,
    notices,
    /** The chat that is open: none is a new chat that has no id. */
    openChat(chat: string | undefined): void {
      open = chat;
      view.update(props());
    },
    /** The chat that is open now (a new chat has its id once a text was sent from it). */
    get current(): string | undefined {
      return open;
    },
    /** Types `text` and presses Enter, and waits for the send to be answered. */
    async sends(text: string): Promise<SendResult> {
      field.focus();
      field.insertText(text);
      win.document.press('Enter');
      const outcome = outcomes.at(-1);
      if (outcome === undefined) throw new Error('nothing was sent');
      return outcome;
    },
    /** Presses Try again of the `which`th notice drawn. */
    tryAgain(which: number): void {
      tryAgainOf(found(notices[which]?.shown ?? null, `notice ${String(which)}`)).click();
    },
    /** Whether the `which`th notice drawn is still on the page. */
    standing(which: number): boolean {
      return log.children.includes(found(notices[which]?.shown ?? null, `notice ${String(which)}`));
    },
  };
}

describe('a text that could not be sent is never lost, and goes back to its own chat', () => {
  it.each(NOT_SENT)(
    '%s: the words are in the box again, and Try again takes them out and sends them under the key they had',
    async (reason) => {
      const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal(reason) : OK));
      const wired = page(host);
      const result = await wired.sends('a long question I do not want to type again');
      expect(result.sent).toBe(false);
      expect(wired.field.value).toBe('a long question I do not want to type again');
      const [only] = wired.notices;
      tryAgainOf(found(only?.shown ?? null, 'notice')).click();
      expect(wired.field.value).toBe('');
      expect((await Promise.all(wired.outcomes)).map((outcome) => outcome.sent)).toEqual([false, true]);
      expect(calls.map((call) => [call.options?.key, call.options?.thread])).toEqual([
        ['m-000000000000000000000001', 'chat-1'],
        ['m-000000000000000000000001', 'chat-1'],
      ]);
    },
  );

  it('an answer that was lost: the words stay in the notice alone, the box is empty, and Try again sends them once, under the same key', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : OK));
    const wired = page(host);
    await wired.sends('did it go?');
    expect(wired.field.value).toBe('');
    expect(wired.notices.map((entry) => entry.failure.reason)).toEqual(['unconfirmed']);
    expect(found(wired.notices[0]?.shown.querySelector('.c-pre') ?? null, 'the words').textContent).toBe('did it go?');
    tryAgainOf(found(wired.notices[0]?.shown ?? null, 'notice')).click();
    expect((await Promise.all(wired.outcomes)).map((outcome) => outcome.sent)).toEqual([false, true]);
    expect([wired.field.value, calls.map((call) => call.options?.key)]).toEqual([
      '',
      ['m-000000000000000000000001', 'm-000000000000000000000001'],
    ]);
  });

  it('a say that rejects, or throws: the words stay in the notice alone, and a repeat is sent under the same key', async () => {
    const rejecting = hostSaying((_call, n) => (n === 1 ? Promise.reject(new Error('the stream broke')) : OK));
    const throwing = {
      calls: [] as (string | undefined)[],
      host: {
        say: (_text: string, _attached?: Attached, options?: SayOptions): Promise<Done<object>> => {
          throwing.calls.push(options?.key);
          if (throwing.calls.length === 1) throw new Error('say is broken');
          return Promise.resolve(OK);
        },
      },
    };
    const first = page(rejecting.host);
    const second = page(throwing.host);
    await first.sends('first words');
    await second.sends('second words');
    expect([first.field.value, second.field.value]).toEqual(['', '']);
    expect(
      [first, second].map(
        (wired) => found(wired.notices[0]?.shown.querySelector('.c-pre') ?? null, 'words').textContent,
      ),
    ).toEqual(['first words', 'second words']);
    tryAgainOf(found(first.notices[0]?.shown ?? null, 'notice')).click();
    tryAgainOf(found(second.notices[0]?.shown ?? null, 'notice')).click();
    await Promise.all([...first.outcomes, ...second.outcomes]);
    expect([rejecting.calls.map((call) => call.options?.key), throwing.calls]).toEqual([
      ['m-000000000000000000000001', 'm-000000000000000000000001'],
      ['m-000000000000000000000001', 'm-000000000000000000000001'],
    ]);
  });

  it('a session that ended: the words are in the box again, to be copied before the page is opened again, with no Try again', async () => {
    const wired = page(hostSaying(() => SIGNED_OUT).host);
    const result = await wired.sends('copy me first');
    expect([result.sent, wired.field.value, wired.notices.map((entry) => pressable(entry.shown))]).toEqual([
      false,
      'copy me first',
      [[]],
    ]);
  });

  it('a send that cannot be tried again: the words are in the box again, and the notice has no Try again', async () => {
    const wired = page(
      hostSaying(() => ({ ok: false, reason: 'no-capability', detail: 'this server does not offer channels.say' }))
        .host,
    );
    await wired.sends('words that cannot go from here');
    expect([wired.field.value, wired.notices.map((entry) => pressable(entry.shown))]).toEqual([
      'words that cannot go from here',
      [[]],
    ]);
  });

  it('no chat to send to: the words are in the box of the new chat, and nothing was sent', async () => {
    const { host, calls } = hostSaying(() => OK);
    const wired = page(host, null);
    await wired.sends('words with nowhere to go');
    expect([wired.field.value, calls.length]).toEqual(['words with nowhere to go', 0]);
    wired.openChat('chat-1');
    expect(wired.field.value).toBe('');
    wired.openChat(undefined);
    expect(wired.field.value).toBe('words with nowhere to go');
  });

  it('a text too long to send: the words never left the box', () => {
    const { host, calls } = hostSaying(() => OK);
    const wired = page(host);
    const text = 'b'.repeat(MAX_TEXT_BYTES + 1);
    wired.field.focus();
    wired.field.insertText(text);
    wired.win.document.press('Enter');
    expect([wired.field.value === text, calls.length, wired.outcomes.length]).toEqual([true, 0, 0]);
  });

  it('a failure while the person has typed something else: both are in the box, the failed words first', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const wired = page(hostSaying(() => answer.promise).host);
    wired.field.focus();
    wired.field.insertText('the first message');
    wired.win.document.press('Enter');
    wired.field.insertText('a second thought');
    answer.resolve(refusal('module_off'));
    await Promise.all(wired.outcomes);
    expect(wired.field.value).toBe('the first message\n\na second thought');
  });

  it('two messages sent during a start that both fail: both texts are in the box, the later in front, as each notice says', async () => {
    const answers = [Promise.withResolvers<Done<object>>(), Promise.withResolvers<Done<object>>()];
    const { host } = hostSaying((_call, n) => answers[n - 1]?.promise ?? Promise.resolve(OK));
    const wired = page(host);
    wired.field.focus();
    wired.field.insertText('first message');
    wired.win.document.press('Enter');
    wired.field.insertText('second message');
    wired.win.document.press('Enter');
    expect(wired.field.value).toBe('');
    answers[0]?.resolve(refusal('switch_off'));
    await wired.outcomes[0];
    expect(wired.field.value).toBe('first message');
    answers[1]?.resolve(refusal('switch_off'));
    await Promise.all(wired.outcomes);
    expect(wired.field.value).toBe('second message\n\nfirst message');
    tryAgainOf(found(wired.notices[0]?.shown ?? null, 'first notice')).click();
    expect(wired.field.value).toBe('second message');
  });

  it('a send that went: the box is empty, and a failure of another text brings back only that text', async () => {
    const { host } = hostSaying((call) => (call.text === 'works' ? OK : refusal('failed')));
    const wired = page(host);
    await wired.sends('works');
    expect(wired.field.value).toBe('');
    await wired.sends('does not');
    expect(wired.field.value).toBe('does not');
  });

  it('the failure of a chat that is no longer open: its words go to its own box, never to the open chat’s, and Try again is for it', async () => {
    const answer = Promise.withResolvers<Done<object>>();
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? answer.promise : OK));
    const wired = page(host, 'chat-a');
    wired.field.focus();
    wired.field.insertText('slow words for A');
    wired.win.document.press('Enter');
    wired.openChat('chat-b');
    wired.field.focus();
    wired.field.insertText('half of a thought for B');
    answer.resolve(refusal('timeout'));
    await Promise.all(wired.outcomes);
    expect(wired.field.value).toBe('half of a thought for B');
    expect(wired.notices[0]?.failure.thread).toBe('chat-a');
    tryAgainOf(found(wired.notices[0]?.shown ?? null, 'notice')).click();
    await Promise.all(wired.outcomes);
    expect(calls.map((call) => call.options?.thread)).toEqual(['chat-a', 'chat-a']);
    expect(wired.field.value).toBe('half of a thought for B');
    wired.openChat('chat-a');
    expect(wired.field.value).toBe('');
  });

  it('opening another chat does not take the failed words of the first from its box, which is the only place they are kept', async () => {
    const { host } = hostSaying(() => refusal('failed'));
    const wired = page(host, 'chat-a');
    await wired.sends('words that failed in A');
    wired.openChat('chat-b');
    expect(wired.field.value).toBe('');
    wired.openChat('chat-a');
    expect(wired.field.value).toBe('words that failed in A');
  });
});

describe('words that did not go are sent from one place: counted in calls of say, through the real composer, sender and notice', () => {
  const texts = (calls: readonly SayCall[]): string[] => calls.map((call) => call.text);
  const keys = (calls: readonly SayCall[]): (string | undefined)[] => calls.map((call) => call.options?.key);

  it('P1: the person adds to the words that came back and sends them from the box: the notice is gone, and its Try again sends nothing', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal('failed') : OK));
    const wired = page(host);
    await wired.sends('milk');
    expect([wired.field.value, wired.standing(0)]).toEqual(['milk', true]);
    wired.field.insertText(' and eggs');
    expect(wired.standing(0)).toBe(false);
    wired.win.document.press('Enter');
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk and eggs']);
    expect(wired.field.value).toBe('');
  });

  it('P1: the words sent from the box as they came back: the notice is gone, and its Try again sends nothing', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal('failed') : OK));
    const wired = page(host);
    await wired.sends('milk');
    wired.win.document.press('Enter');
    expect(wired.standing(0)).toBe(false);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk']);
  });

  it('P2: the person edits the words, then presses Try again of the notice: nothing is sent by it, and the box sends the edited words once', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal('failed') : OK));
    const wired = page(host);
    await wired.sends('milk');
    wired.field.insertText(' please');
    wired.tryAgain(0);
    expect([texts(calls), wired.field.value]).toEqual([['milk'], 'milk please']);
    wired.win.document.press('Enter');
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk please']);
  });

  it.each(NOT_SENT)(
    'P3: %s: a second press of Try again sends nothing, pressed at once or after the answer',
    async (reason) => {
      const { host, calls } = hostSaying((_call, n) => (n === 1 ? refusal(reason) : OK));
      const wired = page(host);
      await wired.sends('milk');
      wired.tryAgain(0);
      wired.tryAgain(0);
      await Promise.all(wired.outcomes);
      wired.tryAgain(0);
      await Promise.all(wired.outcomes);
      expect(texts(calls)).toEqual(['milk', 'milk']);
      expect(keys(calls)[0]).toBe(keys(calls)[1]);
      expect([wired.standing(0), wired.field.value]).toEqual([false, '']);
    },
  );

  it('P3: a Try again that fails again draws a new notice with its own Try again, and the old one stays gone', async () => {
    const { host, calls } = hostSaying((_call, n) => (n < 3 ? refusal('failed') : OK));
    const wired = page(host);
    await wired.sends('milk');
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect([wired.notices.length, wired.standing(0), wired.standing(1), wired.field.value]).toEqual([
      2,
      false,
      true,
      'milk',
    ]);
    wired.tryAgain(0);
    wired.tryAgain(1);
    wired.tryAgain(1);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk', 'milk']);
    expect(new Set(keys(calls)).size).toBe(1);
    expect(wired.field.value).toBe('');
  });

  it('P4: a lost answer after the post: the words are not in the box, the notice shows them, and Try again goes under the same key', async () => {
    const posted = new Map<string, string>();
    const { host, calls } = hostSaying((call, n) => {
      posted.set(call.options?.key ?? '', call.text);
      return n === 1 ? LOST : OK;
    });
    const wired = page(host);
    await wired.sends('milk');
    expect([wired.field.value, wired.notices[0]?.failure.reason]).toEqual(['', 'unconfirmed']);
    expect(found(wired.notices[0]?.shown.querySelector('.c-pre') ?? null, 'the words').textContent).toBe('milk');
    await wired.sends('and eggs');
    expect(texts(calls)).toEqual(['milk', 'and eggs']);
    wired.tryAgain(0);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'and eggs', 'milk']);
    expect(keys(calls)[2]).toBe(keys(calls)[0]);
    expect([...posted.values()].sort((one, other) => one.localeCompare(other))).toEqual(['and eggs', 'milk']);
  });

  it('P4: Try again of a lost answer does not take what the person typed, the same words included, out of the box', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : OK));
    const wired = page(host);
    await wired.sends('milk');
    wired.field.insertText('milk');
    wired.tryAgain(0);
    expect(wired.field.value).toBe('milk');
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk']);
  });

  it('P4: the same words typed again and sent from the box go under the key of the lost answer, and then the notice is gone', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : OK));
    const wired = page(host);
    await wired.sends('milk');
    await wired.sends('milk');
    expect([wired.standing(0), keys(calls)[1]]).toEqual([false, keys(calls)[0]]);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk']);
  });

  it('P4: a page that keeps the notice of a lost answer after the same words went sends them twice, which this test sees', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : OK));
    const wired = page(host, 'chat-1', { fault: 'keeps-notice-of-a-sent-message' });
    await wired.sends('milk');
    await wired.sends('milk');
    expect(wired.standing(0)).toBe(true);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk', 'milk']);
    expect(new Set(keys(calls)).size).toBe(2);
  });

  it('a lost answer that the page learns did arrive: its notice is taken away with the one call, and its Try again sends nothing', async () => {
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? LOST : OK));
    const wired = page(host);
    await wired.sends('did it go?');
    retireNotice(retiring(found(wired.notices[0]?.shown ?? null, 'notice')));
    expect(wired.standing(0)).toBe(false);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['did it go?']);
  });

  it.each(REPEAT_REFUSED)(
    'a Try again of a lost answer refused with %s: the same notice comes back, with the same words and Try again, and nothing goes into the box',
    async (_name, refused) => {
      const { host, calls } = hostSaying((_call, n) => [LOST, refused][n - 1] ?? OK);
      const wired = page(host);
      await wired.sends('milk');
      wired.tryAgain(0);
      await Promise.all(wired.outcomes);
      expect(wired.notices.map((entry) => entry.failure.reason)).toEqual(['unconfirmed', 'unconfirmed']);
      expect([wired.standing(0), wired.standing(1), wired.field.value]).toEqual([false, true, '']);
      const [first, second] = wired.notices;
      const again = read(found(second?.shown ?? null, 'the new notice'));
      expect([again.tone, again.title, again.text, again.then]).toEqual([
        UNCONFIRMED.tone,
        UNCONFIRMED.title,
        UNCONFIRMED.text,
        UNCONFIRMED.then,
      ]);
      expect(again.then).toBe(read(found(first?.shown ?? null, 'the first notice')).then);
      expect(`${again.title} ${again.text} ${again.then}`).not.toMatch(
        /not sent|back in the box|signed out|did not start|agreement/i,
      );
      expect(pressable(found(second?.shown ?? null, 'the new notice'))).toEqual(['Try again']);
      expect(found(second?.shown.querySelector('.c-pre') ?? null, 'the words').textContent).toBe('milk');
      wired.tryAgain(1);
      wired.tryAgain(1);
      await Promise.all(wired.outcomes);
      expect(texts(calls)).toEqual(['milk', 'milk', 'milk']);
      expect(new Set(keys(calls)).size).toBe(1);
      expect([wired.standing(1), wired.field.value, wired.notices.length]).toEqual([false, '', 2]);
    },
  );

  it('a refused Try again of a lost answer takes nothing from the box and puts nothing in it: what the person typed stays', async () => {
    const { host, calls } = hostSaying((_call, n) => [LOST, refusal('switch_off')][n - 1] ?? OK);
    const wired = page(host);
    await wired.sends('milk');
    wired.field.insertText('and some eggs');
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect([wired.field.value, wired.notices.map((entry) => entry.failure.reason)]).toEqual([
      'and some eggs',
      ['unconfirmed', 'unconfirmed'],
    ]);
    wired.win.document.press('Enter');
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk', 'and some eggs']);
  });

  it('a lost answer, a refused Try again, and then the same words typed and sent from the box: the key is the same, and the notice goes when they went', async () => {
    const { host, calls } = hostSaying((_call, n) => [LOST, refusal('switch_off')][n - 1] ?? OK);
    const wired = page(host);
    await wired.sends('milk');
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    await wired.sends('milk');
    expect([wired.standing(1), new Set(keys(calls)).size]).toEqual([false, 1]);
    wired.tryAgain(1);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk', 'milk']);
  });

  it('once the message went, the same words are a new message: a refusal of it is told as the reason it is, and its words go back into the box', async () => {
    const { host, calls } = hostSaying((_call, n) => [LOST, OK, refusal('no_memory')][n - 1] ?? OK);
    const wired = page(host);
    await wired.sends('milk');
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    await wired.sends('milk');
    expect([wired.notices.map((entry) => entry.failure.reason), wired.field.value]).toEqual([
      ['unconfirmed', 'no_memory'],
      'milk',
    ]);
    expect(new Set(keys(calls)).size).toBe(2);
  });

  it('Y2: a refusal that carries a failure of the server other than a session that ended is no end of the session, and offers Try again', async () => {
    const slow: Done<object> = {
      ok: false,
      reason: 'failed',
      detail: 'slow down',
      failure: { code: 'rate_limited', message: 'slow down', retryable: true },
    };
    expect(failureOf(slow as Refusal)).toEqual({ reason: 'failed', detail: 'slow down' });
    const { host, calls } = hostSaying((_call, n) => (n === 1 ? slow : OK));
    const wired = page(host);
    await wired.sends('milk');
    expect([
      wired.field.value,
      wired.notices[0]?.failure.reopen,
      pressable(found(wired.notices[0]?.shown ?? null, 'notice')),
    ]).toEqual(['milk', undefined, ['Try again']]);
    wired.tryAgain(0);
    await Promise.all(wired.outcomes);
    expect(texts(calls)).toEqual(['milk', 'milk']);
  });
});

/** How a daemon may answer a `say`: it went, it went and the answer was lost, it did not go, or it refused for a reason. */
type Outcome = 'ok' | 'lost-after-post' | 'lost-before-post' | 'rejected-after-post' | 'signed-out' | NotSentReason;

/** The outcomes a walk draws from, with the ones that matter most more often. */
const OUTCOMES: readonly Outcome[] = [
  'ok',
  'ok',
  'ok',
  'lost-after-post',
  'lost-after-post',
  'lost-before-post',
  'rejected-after-post',
  'signed-out',
  ...NOT_SENT,
];

/** A `say` the daemon model has not answered. */
interface Waiting {
  readonly text: string;
  readonly key: string;
  readonly thread: string;
  answer(outcome: Outcome): void;
}

/**
 * A model of the daemon for a walk: each `say` waits until the walk answers it, in any order and at any time. A message
 * is posted under its key once; a key reused for other words is a violation. A session that ended stays ended: the
 * sign-in is refused by the authorizer before the daemon looks at a key, so every later answer is that refusal. Any
 * other answer may come for any send, a repeat of a message whose answer was lost included, and it may be one that
 * refuses it for any reason: the page cannot tell a refusal of a message that arrived from one of a message that did not.
 * The model keeps which messages may have arrived (an attempt was lost and none went since), and how many times a
 * repeat of such a message was refused.
 */
function daemonModel() {
  const posted = new Map<string, string>();
  const pending: Waiting[] = [];
  const violations: string[] = [];
  const maybe = new Set<string>();
  let corner = 0;
  let ended = false;
  const host: Pick<ApplicationHost, 'say'> = {
    say: (text, _attached, options) =>
      new Promise<Done<object>>((resolve, reject) => {
        const key = options?.key ?? '';
        const thread = options?.thread ?? '';
        const entry: Waiting = {
          text,
          key,
          thread,
          answer: (chosen) => {
            pending.splice(pending.indexOf(entry), 1);
            if (chosen === 'signed-out') ended = true;
            const outcome = ended ? 'signed-out' : chosen;
            const id = JSON.stringify([thread, text]);
            const lost =
              outcome === 'lost-after-post' || outcome === 'lost-before-post' || outcome === 'rejected-after-post';
            if (lost) maybe.add(id);
            else if (outcome === 'ok') maybe.delete(id);
            else if (maybe.has(id)) corner += 1;
            if (outcome === 'ok' || outcome === 'lost-after-post' || outcome === 'rejected-after-post') {
              const had = posted.get(key);
              const now = JSON.stringify([thread, text]);
              if (had === undefined) posted.set(key, now);
              else if (had !== now) violations.push(`the key ${key} was reused for other words`);
            }
            if (outcome === 'ok') resolve(OK);
            else if (outcome === 'lost-after-post' || outcome === 'lost-before-post') resolve(LOST);
            else if (outcome === 'rejected-after-post') reject(new Error('the stream broke'));
            else if (outcome === 'signed-out') resolve(SIGNED_OUT);
            else resolve(refusal(outcome));
          },
        };
        pending.push(entry);
      }),
  };
  return {
    host,
    posted,
    pending,
    violations,
    mayHaveArrived: (thread: string, text: string): boolean => maybe.has(JSON.stringify([thread, text])),
    /** How many repeats of a message that may have arrived were refused. */
    corner: (): number => corner,
  };
}

/** A seeded generator (a linear congruential one): the same walks on every run. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

/** Lets the promises of a send and of the page's wiring run to their end. */
async function flush(): Promise<void> {
  for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
}

/**
 * What a walk found: the words that were lost, the words sent twice, the words sent to another chat, the keys reused, the
 * messages that may have arrived and were told as not sent, and how often a repeat of a message that may have arrived was
 * refused (the walk reached the case).
 */
interface Found {
  readonly lost: string[];
  readonly doubled: string[];
  readonly misdirected: string[];
  readonly reused: string[];
  readonly told: string[];
  readonly corner: number;
  /** What the walk did and the daemon answered, in order: for the one who reads a failure. */
  readonly trace: string[];
}

const CHATS: readonly (string | undefined)[] = ['a', 'b', undefined];
const STEPS = 40;

/** What a walk works on: the page, the daemon, the person's words and what was done. */
interface World {
  readonly wired: ReturnType<typeof page>;
  readonly model: ReturnType<typeof daemonModel>;
  readonly rnd: () => number;
  readonly typedIn: Map<string, string | undefined>;
  readonly trace: string[];
  words: number;
  minted: number;
}

const pickOf = <T>(world: World, list: readonly T[]): T => list[Math.floor(world.rnd() * list.length)] as T;

/** The daemon answers one open send, as the walk chooses. */
function answerOne(world: World): void {
  const waiting = pickOf(world, world.model.pending);
  const outcome = pickOf(world, OUTCOMES);
  world.trace.push(
    `the daemon answers ${JSON.stringify(waiting.text)} for ${waiting.thread} (${waiting.key.slice(-3)}): ${outcome}`,
  );
  waiting.answer(outcome);
}

function typeWord(world: World): void {
  const { wired } = world;
  world.words += 1;
  const word = `w${String(world.words)}`;
  world.typedIn.set(word, wired.current);
  world.trace.push(`types ${word} in ${String(wired.current)}`);
  wired.field.focus();
  wired.field.insertText(wired.field.value.trim() === '' ? word : ` ${word}`);
}

function pressEnter(world: World): void {
  const { wired } = world;
  world.trace.push(`presses Enter in ${String(wired.current)} with ${JSON.stringify(wired.field.value)}`);
  wired.win.document.press('Enter');
}

function pressSend(world: World): void {
  const { wired } = world;
  world.trace.push(`presses Send in ${String(wired.current)} with ${JSON.stringify(wired.field.value)}`);
  found(wired.root.querySelector('.c-send'), 'Send').click();
}

function openOther(world: World): void {
  const chat = pickOf(world, CHATS);
  world.trace.push(`opens ${String(chat)}`);
  world.wired.openChat(chat);
}

/** Any notice drawn is pressed, one that has gone too, and one that has no Try again: pressing is a person's. */
function pressTryAgain(world: World): void {
  const { notices } = world.wired;
  if (notices.length === 0) return;
  const one = pickOf(world, notices);
  world.trace.push(`presses Try again of the notice of ${JSON.stringify(one.text)} (${one.failure.reason})`);
  one.shown
    .querySelectorAll('button')
    .find((node) => node.textContent === 'Try again')
    ?.click();
}

/** The words of a lost answer, read from a notice that still shows them, typed again in their own chat into an empty box. */
function typeAgain(world: World): void {
  const { wired } = world;
  const shown = wired.notices.filter((entry, at) => entry.failure.reason === 'unconfirmed' && wired.standing(at));
  if (shown.length === 0) return;
  const again = pickOf(world, shown);
  if (again.failure.thread !== wired.current || wired.field.value.trim() !== '') return;
  wired.field.focus();
  wired.field.insertText(again.text);
  world.trace.push(`types again the words of a lost answer: ${JSON.stringify(again.text)}`);
  pressEnter(world);
}

/** A re-read of the chat: the page learns which lost answers did arrive. */
function reread(world: World): void {
  const { wired, model } = world;
  for (const entry of wired.notices) {
    const arrived = [...model.posted.values()].includes(JSON.stringify([entry.failure.thread, entry.text]));
    if (entry.failure.reason === 'unconfirmed' && arrived) {
      world.trace.push(`a re-read shows ${JSON.stringify(entry.text)}`);
      retireNotice(retiring(entry.shown));
    }
  }
}

/** One step of the person, or of the daemon. */
async function act(world: World): Promise<void> {
  const choice = world.rnd();
  if (choice < 0.3) typeWord(world);
  else if (choice < 0.42) pressEnter(world);
  else if (choice < 0.46) pressSend(world);
  else if (choice < 0.54) openOther(world);
  else if (choice < 0.74) {
    if (world.model.pending.length > 0) answerOne(world);
  } else if (choice < 0.86) pressTryAgain(world);
  else if (choice < 0.93) typeAgain(world);
  else reread(world);
  await flush();
}

/** What the walk found at its end: every word typed must be posted, or in some box, or in a notice that shows it. */
function account(world: World): Found {
  const { wired, model, typedIn, trace } = world;
  const places: string[] = [];
  const ids = Array.from({ length: world.minted }, (_, at) => `n${String(at + 1)}`);
  for (const chat of [...CHATS, ...ids]) {
    wired.openChat(chat);
    places.push(wired.field.value);
  }
  wired.notices.forEach((entry, at) => {
    if (entry.failure.reason === 'unconfirmed' && wired.standing(at)) places.push(entry.text);
  });
  const wordsOf = (text: string): string[] => text.split(/\s+/).filter((word) => word !== '');
  const kept = new Set(places.flatMap(wordsOf));
  const keysOf = new Map<string, Set<string>>();
  const misdirected: string[] = [];
  for (const [key, entry] of model.posted) {
    const [thread, text] = JSON.parse(entry) as [string, string];
    for (const word of wordsOf(text)) {
      keysOf.set(word, (keysOf.get(word) ?? new Set<string>()).add(key));
      const home = typedIn.get(word);
      if (home !== undefined && home !== thread) misdirected.push(word);
    }
  }
  return {
    lost: [...typedIn.keys()].filter((word) => !keysOf.has(word) && !kept.has(word)),
    doubled: [...keysOf].filter(([, keys]) => keys.size > 1).map(([word]) => word),
    misdirected,
    reused: model.violations,
    told: wired.notices
      .filter((entry) => entry.mayHaveArrived && entry.failure.reason !== 'unconfirmed')
      .map((entry) => `${JSON.stringify(entry.text)} as ${entry.failure.reason}`),
    corner: model.corner(),
    trace,
  };
}

/**
 * One walk: a person who types words of their own (each a word nobody types twice), presses Enter or Send, changes chat
 * (a new one that has no id included), presses Try again of a notice, even of one that has gone, and types again the
 * words of a lost answer; and a daemon that answers each open send, in any order, with any outcome. At the end every word
 * the person typed must have been posted, or be in some box, or be in a notice of a lost answer; and no word may have been
 * posted under two keys, nor to a chat it was not typed in.
 */
async function walk(seed: number, fault?: PageFault): Promise<Found> {
  const model = daemonModel();
  const world: World = {
    wired: page(model.host, 'a', {
      ...(fault === undefined ? {} : { fault }),
      mayHaveArrived: model.mayHaveArrived,
      mint: () => {
        world.minted += 1;
        return `n${String(world.minted)}`;
      },
    }),
    model,
    rnd: seeded(seed),
    typedIn: new Map<string, string | undefined>(),
    trace: [],
    words: 0,
    minted: 0,
  };
  for (let step = 0; step < STEPS; step += 1) await act(world);
  while (model.pending.length > 0) {
    answerOne(world);
    await flush();
  }
  return account(world);
}

/** The walks of one run, with a fault or without: what they found in all, and the first walk that found any, in words. */
async function walks(fault?: PageFault): Promise<{
  lost: number;
  doubled: number;
  misdirected: number;
  reused: number;
  told: number;
  corner: number;
  first: string;
}> {
  const total = { lost: 0, doubled: 0, misdirected: 0, reused: 0, told: 0, corner: 0, first: '' };
  for (let seed = 1; seed <= WALKS; seed += 1) {
    const result = await walk(seed, fault);
    const bad =
      result.lost.length +
      result.doubled.length +
      result.misdirected.length +
      result.reused.length +
      result.told.length;
    if (bad > 0 && total.first === '')
      total.first = `walk ${String(seed)}: lost ${result.lost.join(',')}, doubled ${result.doubled.join(',')}, misdirected ${result.misdirected.join(',')}, told not sent ${result.told.join(',')}, ${result.reused.join(',')}\n${result.trace.join('\n')}`;
    total.lost += result.lost.length;
    total.doubled += result.doubled.length;
    total.misdirected += result.misdirected.length;
    total.reused += result.reused.length;
    total.told += result.told.length;
    total.corner += result.corner;
  }
  return total;
}

const WALKS = 400;

describe('random walks: no word is lost, no word is sent twice, and a message that may have arrived is never called not sent', () => {
  it(`${String(WALKS)} walks of ${String(STEPS)} steps, the same on every run: nothing lost, nothing doubled, nothing misdirected, nothing told as not sent that may have arrived`, async () => {
    const { first, corner, ...counts } = await walks();
    expect(counts, first).toEqual({ lost: 0, doubled: 0, misdirected: 0, reused: 0, told: 0 });
    expect(
      corner,
      'the walks never refused a repeat of a message whose answer was lost: they measure nothing',
    ).toBeGreaterThan(0);
  });

  it('sees a message that may have arrived told as not sent: a page that forgets its sender after each send tells some so', async () => {
    expect((await walks('forgets-the-sender')).told).toBeGreaterThan(0);
  });

  it('sees lost words: a page that does not put the words of a failure back loses some', async () => {
    expect((await walks('never-puts-back')).lost).toBeGreaterThan(0);
  });

  it.each(['ignores-retire', 'puts-back-lost-answers'] as const)(
    'sees double sends: a page with the fault %s sends some words twice',
    async (fault) => {
      expect((await walks(fault)).doubled).toBeGreaterThan(0);
    },
  );
});

describe('a text that could not be sent through the real local host', () => {
  it('a refused sign-in: the words are in the box, and the notice asks to open the page again with no Try again', async () => {
    const wired = page(
      realHost((client) => {
        client.streams.push(() => Promise.reject(new PortalFailure('unauthorized', '✗ run asha --app again\n')));
      }),
    );
    await wired.sends('write this down');
    expect([
      wired.field.value,
      wired.notices.map((entry) => [read(entry.shown).title, pressable(entry.shown)]),
    ]).toEqual(['write this down', [['You are signed out.', []]]]);
  });

  it('a lost answer: the words stay in the notice alone, and Try again sends them under the key they had', async () => {
    const keys: unknown[] = [];
    const wired = page(
      realHost((client) => {
        client.streams.push(
          (call) => {
            keys.push((call.init.body as { key?: string }).key);
            return Promise.reject(new PortalFailure('report', '✗ timeout: x\n', 'timeout', '/v1/conversations'));
          },
          (call, onEvent) => {
            keys.push((call.init.body as { key?: string }).key);
            return streamOf([{ type: 'posted', message: {}, working: [] }])(call, onEvent);
          },
        );
      }),
    );
    await wired.sends('did this go?');
    expect(wired.field.value).toBe('');
    expect(found(wired.notices[0]?.shown.querySelector('.c-pre') ?? null, 'words').textContent).toBe('did this go?');
    tryAgainOf(found(wired.notices[0]?.shown ?? null, 'notice')).click();
    await Promise.all(wired.outcomes);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(wired.field.value).toBe('');
  });
});
