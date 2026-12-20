// The Chat page's dialogs (docs/plans/chat.md, Part 3): the modal that the delete confirmation and the licence agreement
// share, drawn as the mock draws it (a backdrop, a titled and described dialog, Cancel and one more button) with a Tab
// that wraps, an Escape and a press on the backdrop that close it, and focus that returns to where it was; the delete
// dialog's busy variant ("Stop the reply"), which calls `stopFirst` once, says that it can take a few minutes and closes by itself, with both buttons disabled,
// takes no Escape and no press on the backdrop while the page's own work goes on, and closes when that work settles (a
// failure puts the question back, with the failure said in words); the chat's title, which is put in the sentence with
// its control and direction marks removed and cut at 60 characters as a person counts them; and the agreement, whose
// closing sentence is the terminal's, word for word. No native dialog element is used, so no Escape can be refused by the
// browser: the page closes the dialog itself. On the apps' fake DOM (tests/fixtures/apps/app-dom.ts), built with
// strictWindow().

import { setImmediate as nextTask } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import { openAgreementDialog, AGREEMENT_CLOSING } from '../../modules/app_chat/src/agreement.js';
import { openDeleteDialog } from '../../modules/app_chat/src/delete-dialog.js';
import { openModal } from '../../modules/app_chat/src/dialog.js';
import type { AgreementOffer } from '../../src/app-kit/contract.js';
import { AGREEMENT_CLOSING as TERMINAL_CLOSING } from '../../src/shared/lines.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { asHtml, strictWindow, type AppElement, type AppWindow } from '../fixtures/apps/app-dom.js';

const BASIL = { id: 'c3', title: 'Basil in pots', answering: false };
const WRITING = { id: 'c0', title: 'Plants for a shady balcony', answering: true };
/** What the busy dialog says while the work goes on: the brief's word first, then what it means for a person who can press nothing. */
const STOPPING =
  'Stopping the reply… This can take a few minutes. The chat is deleted as soon as the reply has stopped, and this window closes by itself.';

/**
 * A page of its own: a list with New chat and a row's menu button (which has the focus), a composer, and the root a
 * dialog opens in. `newChat` is where the page sends focus when the row's button is gone; `asked` counts the times it is
 * asked.
 */
function world(engine: 'chromium' | 'webkit' = 'chromium'): {
  readonly win: AppWindow;
  readonly root: AppElement;
  readonly list: AppElement;
  readonly rowMenu: AppElement;
  readonly newChat: AppElement;
  readonly composer: AppElement;
  readonly page: string[];
  readonly calls: string[];
  readonly asked: string[];
} {
  const win = strictWindow({ engine });
  const doc = win.document;
  const root = doc.createElement('div');
  root.className = 'c-console';
  const list = doc.createElement('div');
  const newChat = doc.createElement('button');
  newChat.setAttribute('id', 'new-chat');
  const rowMenu = doc.createElement('button');
  rowMenu.setAttribute('id', 'row-menu');
  list.append(newChat, rowMenu);
  const composer = doc.createElement('textarea');
  composer.setAttribute('id', 'composer');
  root.append(list, composer);
  doc.body.append(root);
  rowMenu.focus();
  // The page's own handler of Escape, on the document as the drawer's and the menu's are: it hears a key the dialog let by.
  const page: string[] = [];
  doc.addEventListener('keydown', (event) => {
    page.push((event as unknown as KeyboardEvent).key);
  });
  return { win, root, list, rowMenu, newChat, composer, page, calls: [], asked: [] };
}

/** What a dialog shows, read from the page by the mock's class names; undefined when none is open. */
function shown(root: AppElement):
  | {
      readonly backdrop: AppElement;
      readonly dialog: AppElement;
      readonly title: AppElement;
      readonly message: AppElement;
      readonly status: AppElement;
      readonly cancel: AppElement;
      readonly confirm: AppElement;
    }
  | undefined {
  const backdrop = root.byClass('c-modal-backdrop')[0];
  const dialog = root.byClass('c-modal')[0];
  if (backdrop === undefined || dialog === undefined) return undefined;
  const [cancel, confirm] = dialog.byTag('button');
  const title = dialog.byTag('h2')[0];
  const message = dialog.byClass('c-modal__message')[0];
  const status = dialog.byClass('c-modal__status')[0];
  if (
    cancel === undefined ||
    confirm === undefined ||
    title === undefined ||
    message === undefined ||
    status === undefined
  )
    throw new Error('the dialog is not whole');
  return { backdrop, dialog, title, message, status, cancel, confirm };
}

/** The dialog that is open, or a failure that says there is none. */
function open(root: AppElement): NonNullable<ReturnType<typeof shown>> {
  const found = shown(root);
  if (found === undefined) throw new Error('no dialog is open');
  return found;
}

/** The delete dialog of `chat` opened in a fresh page, its callbacks written into `calls`. */
function deleteWorld(
  chat: { id: string; title: string; answering: boolean } = BASIL,
  engine: 'chromium' | 'webkit' = 'chromium',
  work: () => void | Promise<void> = () => undefined,
): ReturnType<typeof world> & { readonly handle: { close(): void } } {
  const w = world(engine);
  const handle = openDeleteDialog(asHtml(w.root), chat, {
    confirm: () => {
      w.calls.push('confirm');
    },
    stopFirst: () => {
      w.calls.push('stopFirst');
      return work();
    },
    focusWhenGone: () => {
      w.asked.push('focusWhenGone');
      return asHtml(w.newChat);
    },
  });
  return { ...w, handle };
}

/** Callbacks that do nothing, with a place for focus: for a test of what the dialog does and not of what the page does. */
const quiet = (
  w: ReturnType<typeof world>,
): {
  confirm(): void;
  stopFirst(): void | Promise<void>;
  agree(offer: AgreementOffer): void;
  focusWhenGone(): HTMLElement;
} => ({
  confirm: () => undefined,
  stopFirst: () => undefined,
  agree: () => undefined,
  focusWhenGone: () => asHtml(w.newChat),
});

/** A moment after the 400 ms in which a press of the confirm button that opened the dialog under a second tap is ignored. */
const AFTER_THE_FIRST_TAP_MS = 500;
/** The person's press on the confirm button, a moment after the dialog opened. */
function pressConfirm(w: { readonly win: AppWindow; readonly root: AppElement }): void {
  w.win.now += AFTER_THE_FIRST_TAP_MS;
  open(w.root).confirm.pointerClick();
}

const OFFER: AgreementOffer = {
  licences: [
    { title: 'Model licence A', text: 'A: you may use the model.\nNo warranty.' },
    { title: 'Model licence B', text: 'B: share alike.' },
  ],
  notices: [{ title: 'Notice', text: 'This pack screens nothing.' }],
  token: { opaque: true },
};

function agreementWorld(
  offer: AgreementOffer = OFFER,
): ReturnType<typeof world> & { readonly handle: { close(): void } } {
  const w = world();
  const handle = openAgreementDialog(asHtml(w.root), offer, {
    agree: () => {
      w.calls.push('agree');
    },
    focusWhenGone: () => {
      w.asked.push('focusWhenGone');
      return asHtml(w.newChat);
    },
  });
  return { ...w, handle };
}

describe('openDeleteDialog: what it draws', () => {
  it('draws the mock’s delete dialog: a modal named by its title and described by its message, Cancel and a danger Delete', () => {
    const { root } = deleteWorld();
    const { backdrop, dialog, title, message, cancel, confirm } = open(root);
    expect(backdrop.parentElement).toBe(root);
    expect(backdrop.className).toBe('c-modal-backdrop');
    expect(dialog.parentElement).toBe(backdrop);
    expect([dialog.className, dialog.getAttribute('role'), dialog.getAttribute('aria-modal')]).toEqual([
      'c-modal',
      'dialog',
      'true',
    ]);
    expect(title.tagName).toBe('H2');
    expect(title.className).toBe('c-modal__title');
    expect(title.textContent).toBe('Delete chat?');
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    expect(title.id).not.toBe('');
    expect(dialog.getAttribute('aria-describedby')).toBe(message.id);
    expect(message.textContent).toBe(
      '“Basil in pots” and its messages will be permanently deleted, including the saved copies of its text. This cannot be undone.',
    );
    expect(dialog.getAttribute('tabindex')).toBe('-1');
    expect([cancel.textContent, cancel.className, cancel.getAttribute('type')]).toEqual(['Cancel', 'c-btn', 'button']);
    expect([confirm.textContent, confirm.className, confirm.getAttribute('type')]).toEqual([
      'Delete',
      'c-btn c-btn--danger',
      'button',
    ]);
    expect(confirm.parentElement?.className).toBe('c-modal__actions');
    expect(cancel.parentElement).toBe(confirm.parentElement);
  });

  it('draws the busy variant when the chat is answering: “This chat is still writing” and Stop the reply as the primary button', () => {
    const { root } = deleteWorld(WRITING);
    const { title, message, cancel, confirm } = open(root);
    expect(title.textContent).toBe('This chat is still writing');
    expect(message.textContent).toBe(
      '“Plants for a shady balcony” is still writing a reply. Stop the reply first, then delete the chat.',
    );
    expect([cancel.textContent, cancel.className]).toEqual(['Cancel', 'c-btn']);
    expect([confirm.textContent, confirm.className]).toEqual(['Stop the reply', 'c-btn c-btn--primary']);
  });

  it('shows no status line until it is waiting, and a chat title is text, never markup', () => {
    const { root } = deleteWorld({ id: 'c9', title: '<img src=x onerror=alert(1)> & “more”', answering: false });
    const { message, status, dialog } = open(root);
    expect(message.textContent).toContain('“<img src=x onerror=alert(1)> & “more”” and its messages');
    expect(dialog.byTag('img')).toEqual([]);
    expect([status.textContent, status.getAttribute('role')]).toEqual(['', 'status']);
  });

  it('puts Cancel in focus when it opens, so that a person who opened it by a key deletes nothing by the next Enter', () => {
    const { win, root, calls } = deleteWorld();
    const { cancel } = open(root);
    expect(win.document.activeElement).toBe(cancel);
    win.document.press('Enter');
    expect(calls).toEqual([]);
    expect(shown(root)).toBeUndefined();
  });

  it('takes the rest of the page out of reach while it is open, and gives back what it took, leaving what was inert before inert', () => {
    const w = world();
    const sealed = w.win.document.createElement('div');
    sealed.setAttribute('inert', '');
    w.root.append(sealed);
    const handle = openDeleteDialog(asHtml(w.root), BASIL, quiet(w));
    const { backdrop } = open(w.root);
    const others = w.root.children.filter((child) => child !== backdrop);
    expect(others.map((child) => child.inert)).toEqual([true, true, true]);
    expect(backdrop.inert).toBe(false);
    // A script that wants the composer, as a finished reply or a refreshed list may, finds it out of reach.
    w.composer.focus();
    expect(w.win.document.activeElement).toBe(open(w.root).cancel);
    handle.close();
    expect(w.root.children.map((child) => child.inert)).toEqual([false, false, true]);
  });

  it('is one dialog to a page: opening a second while one is open fails loudly, and one may open once the first has closed', () => {
    const w = deleteWorld();
    expect(() => openDeleteDialog(asHtml(w.root), WRITING, quiet(w))).toThrow('already open');
    expect(w.root.byClass('c-modal')).toHaveLength(1);
    w.handle.close();
    openDeleteDialog(asHtml(w.root), WRITING, quiet(w));
    expect(open(w.root).title.textContent).toBe('This chat is still writing');
  });
});

describe('openDeleteDialog: its buttons', () => {
  it('Delete closes the dialog, gives focus back to the row, and only then calls confirm once: the list moves focus to the next chat only if the focus is in the list when it is told the chat is gone', () => {
    const w = world();
    const seen: string[] = [];
    openDeleteDialog(asHtml(w.root), BASIL, {
      ...quiet(w),
      confirm: () => {
        seen.push(`open:${String(shown(w.root) !== undefined)}`);
        seen.push(`focus:${w.win.document.activeElement?.id ?? 'none'}`);
        seen.push(`inList:${String(w.list.contains(w.win.document.activeElement))}`);
        // What the page does with the focus now is kept: the old focus is not given back after it.
        w.composer.focus();
      },
    });
    pressConfirm(w);
    expect(seen).toEqual(['open:false', 'focus:row-menu', 'inList:true']);
    expect(w.win.document.activeElement).toBe(w.composer);
    expect(w.win.document.listening('keydown')).toBe(1);
  });

  it('Delete by a key calls confirm once', () => {
    const { win, root, calls } = deleteWorld();
    open(root).confirm.focus();
    win.document.press('Enter');
    win.document.press('Enter');
    expect(calls).toEqual(['confirm']);
  });

  it('Cancel closes the dialog and calls nothing; focus returns to what had it when the dialog opened', () => {
    const { win, root, rowMenu, calls } = deleteWorld();
    open(root).cancel.pointerClick();
    expect([shown(root), calls, win.document.activeElement]).toEqual([undefined, [], rowMenu]);
  });

  it('a press on a button of the busy variant that is not Stop the reply, Cancel, calls neither confirm nor stopFirst', () => {
    const { root, calls } = deleteWorld(WRITING);
    open(root).cancel.pointerClick();
    expect(calls).toEqual([]);
  });
});

describe('openDeleteDialog: Tab, Escape and the backdrop', () => {
  it('Tab wraps: past the last button it goes to the first, and Shift+Tab before the first goes to the last, the key taken from the browser', () => {
    const { win, root } = deleteWorld();
    const { cancel, confirm } = open(root);
    const order: unknown[] = [];
    const press = (shiftKey: boolean): boolean => {
      const key = win.document.press('Tab', { shiftKey });
      order.push(win.document.activeElement);
      return key.defaultPrevented;
    };
    const taken = [press(false), press(false), press(false), press(true), press(true), press(true)];
    expect(order).toEqual([confirm, cancel, confirm, cancel, confirm, cancel]);
    expect(taken).toEqual([false, true, false, false, true, false]);
  });

  it('Tab wraps in the busy variant before the person has pressed Stop the reply, too', () => {
    const { win, root } = deleteWorld(WRITING);
    const { cancel, confirm } = open(root);
    win.document.press('Tab');
    win.document.press('Tab');
    expect(win.document.activeElement).toBe(cancel);
    win.document.press('Tab', { shiftKey: true });
    expect(win.document.activeElement).toBe(confirm);
  });

  it('takes a Tab that starts on the body into the dialog: its handler is on the document, since a removed button leaves none on the dialog to hear it', () => {
    const { win, root } = deleteWorld();
    const { cancel, confirm } = open(root);
    confirm.focus();
    confirm.remove();
    expect(win.document.activeElement).toBe(win.document.body);
    const key = win.document.press('Tab');
    expect([key.defaultPrevented, win.document.activeElement]).toEqual([true, cancel]);
  });

  it('listens on the document while open, and not at all once it is closed: Tab and Escape are then the page’s again', () => {
    const w = deleteWorld();
    const { win, root, page, handle } = w;
    expect(win.document.listening('keydown')).toBe(2);
    handle.close();
    expect(win.document.listening('keydown')).toBe(1);
    const tab = win.document.press('Tab');
    const escape = win.document.press('Escape');
    expect([tab.defaultPrevented, escape.defaultPrevented, page]).toEqual([false, false, ['Tab', 'Escape']]);
    expect(shown(root)).toBeUndefined();
  });

  it('Esc closes and returns focus: to the element that had it, calling nothing, and the page’s own Escape handlers do not also act on that key', () => {
    const { win, root, rowMenu, page, calls } = deleteWorld();
    const key = win.document.press('Escape');
    expect([shown(root), win.document.activeElement, calls, page]).toEqual([undefined, rowMenu, [], []]);
    expect(key.defaultPrevented).toBe(true);
    win.document.press('Escape');
    expect(page).toEqual(['Escape']);
  });

  it('Esc closes the busy variant before Stop the reply was pressed, as Cancel does: nothing is stopped, nothing deleted', () => {
    const { win, root, rowMenu, calls } = deleteWorld(WRITING);
    win.document.press('Escape');
    expect([shown(root), win.document.activeElement, calls]).toEqual([undefined, rowMenu, []]);
  });

  it('closes on a press on the backdrop, and not on one inside the dialog, nor on a press that starts in the dialog', () => {
    const w = deleteWorld();
    const { backdrop, dialog, title } = open(w.root);
    dialog.pointerClick();
    title.pointerClick();
    expect(shown(w.root)).toBeDefined();
    backdrop.pointerClick();
    expect([shown(w.root), w.win.document.activeElement, w.calls]).toEqual([undefined, w.rowMenu, []]);
  });
});

describe('openDeleteDialog: Escape, held keys and the backdrop, as a browser sends them', () => {
  it('Escape closes it when the focus is on the body, as it is once the focused button has been removed', () => {
    const { win, root, rowMenu, calls } = deleteWorld();
    open(root).cancel.remove();
    expect(win.document.activeElement).toBe(win.document.body);
    const key = win.document.press('Escape');
    expect([key.defaultPrevented, shown(root), win.document.activeElement, calls]).toEqual([
      true,
      undefined,
      rowMenu,
      [],
    ]);
  });

  it.each([
    ['Firefox and Chromium', { isComposing: true, keyCode: 229 }],
    ['WebKit, which sends the key that ends a composition after it', { isComposing: false, keyCode: 229 }],
    ['an engine that says only that it composes', { isComposing: true }],
  ])(
    'leaves an Escape that an input method took to the input method (%s): the dialog stays and the key is not taken',
    (_name, init) => {
      const { root, handle } = deleteWorld();
      const { cancel } = open(root);
      const key = cancel.dispatch(new FakeEvent('keydown', { key: 'Escape', trusted: true, ...init }));
      expect([key.defaultPrevented, shown(root) !== undefined]).toEqual([false, true]);
      handle.close();
    },
  );

  it.each(['Enter', ' '])(
    'ignores the repeat of a held %j and takes its default from the browser, so that a held key does not press the focused button again and again',
    (heldKey) => {
      const { win, root, calls } = deleteWorld();
      const { cancel } = open(root);
      const repeat = cancel.dispatch(new FakeEvent('keydown', { key: heldKey, repeat: true, trusted: true }));
      expect([repeat.defaultPrevented, shown(root) !== undefined, calls]).toEqual([true, true, []]);
      // A repeat of any other key is not taken.
      const other = cancel.dispatch(new FakeEvent('keydown', { key: 'a', repeat: true, trusted: true }));
      expect(other.defaultPrevented).toBe(false);
      // The first press of the same key is the person's: Enter on Cancel closes the dialog.
      if (heldKey === 'Enter') {
        win.document.press(heldKey);
        expect(shown(root)).toBeUndefined();
      }
    },
  );

  it('does not confirm when Enter is pressed with the dialog itself focused, both buttons enabled: only a button’s own press confirms', () => {
    const w = deleteWorld();
    const { dialog, message } = open(w.root);
    message.pointerClick();
    expect(w.win.document.activeElement).toBe(dialog);
    w.win.document.press('Enter');
    w.win.document.press(' ');
    expect([w.calls, shown(w.root) !== undefined]).toEqual([[], true]);
  });

  it('closes on a press that starts on the backdrop and ends on it, and not on one that starts in the dialog and ends on the backdrop, as selecting text and overshooting its edge does', () => {
    const w = deleteWorld();
    const { backdrop, dialog } = open(w.root);
    const make = (type: string): FakeEvent => new FakeEvent(type, { detail: 1, trusted: true });
    dialog.dispatch(make('mousedown'));
    backdrop.dispatch(make('mouseup'));
    backdrop.dispatch(make('click'));
    expect(shown(w.root)).toBeDefined();
    backdrop.pointerClick();
    expect([shown(w.root), w.win.document.activeElement, w.calls]).toEqual([undefined, w.rowMenu, []]);
  });

  it('does not close on a press that began on the backdrop earlier and was not completed: the next click is judged by its own press', () => {
    const w = deleteWorld();
    const { backdrop, dialog } = open(w.root);
    const make = (type: string, init: { button?: number } = {}): FakeEvent =>
      new FakeEvent(type, { detail: 1, trusted: true, ...init });
    // A press on the backdrop that is dragged away and never clicks.
    backdrop.dispatch(make('mousedown'));
    expect(shown(w.root)).toBeDefined();
    dialog.dispatch(make('mousedown'));
    backdrop.dispatch(make('click'));
    expect(shown(w.root)).toBeDefined();
  });

  it('does not close on a press that begins on the backdrop and ends inside the dialog, as a person selecting a licence’s text from its margin makes: a browser sends the click to the nearest common ancestor, the backdrop', () => {
    const w = deleteWorld();
    const { backdrop, message } = open(w.root);
    const make = (type: string): FakeEvent => new FakeEvent(type, { detail: 1, trusted: true });
    backdrop.dispatch(make('mousedown'));
    message.dispatch(make('mouseup'));
    backdrop.dispatch(make('click'));
    expect([shown(w.root) !== undefined, w.calls]).toEqual([true, []]);
    // The next press, whole on the backdrop, is judged by itself.
    backdrop.pointerClick();
    expect(shown(w.root)).toBeUndefined();
  });

  it('does not close on a click inside the dialog, whatever press began on the backdrop before it', () => {
    const w = deleteWorld();
    const { backdrop, dialog } = open(w.root);
    backdrop.dispatch(new FakeEvent('mousedown', { detail: 1, trusted: true }));
    dialog.dispatch(new FakeEvent('click', { detail: 1, trusted: true }));
    expect(shown(w.root)).toBeDefined();
  });

  it.each([1, 2])(
    'does not close on a press of the button %i (middle, secondary), but does not let the browser move focus out of the dialog for it either',
    (button) => {
      const w = deleteWorld();
      const { backdrop, cancel } = open(w.root);
      const down = backdrop.dispatch(new FakeEvent('mousedown', { button, trusted: true }));
      backdrop.dispatch(new FakeEvent('mouseup', { button, trusted: true }));
      backdrop.dispatch(new FakeEvent('click', { button, detail: 1, trusted: true }));
      expect([shown(w.root) !== undefined, down.defaultPrevented, w.win.document.activeElement]).toEqual([
        true,
        true,
        cancel,
      ]);
    },
  );

  it('closes the click that follows a press on the backdrop only, with the press’s default taken so that focus does not leave the dialog before it closes', () => {
    const w = deleteWorld();
    const { backdrop, cancel } = open(w.root);
    const down = backdrop.dispatch(new FakeEvent('mousedown', { detail: 1, trusted: true }));
    expect([down.defaultPrevented, w.win.document.activeElement]).toEqual([true, cancel]);
  });
});

/** The words the dialog says when the work it asked for failed. */
const FAILED = 'The chat could not be deleted. Press Stop the reply to try again.';
const failedBecause = (why: string): string =>
  `The chat could not be deleted (${why}). Press Stop the reply to try again.`;

describe.each(['chromium', 'webkit'] as const)('openDeleteDialog: Stop the reply (%s)', (engine) => {
  const waiting = (work?: () => void | Promise<void>): ReturnType<typeof deleteWorld> => {
    const w = deleteWorld(WRITING, engine, work);
    pressConfirm(w);
    w.win.runFrames(0);
    return w;
  };
  /** A work that the test settles: `finish` ends it well, `fail` ends it with `why`; each call of `work` starts one. */
  const pending = (): {
    readonly work: () => Promise<void>;
    readonly finish: () => void;
    readonly fail: (why: unknown) => void;
  } => {
    const ends: { finish: () => void; fail: (why: unknown) => void } = {
      finish: () => undefined,
      fail: () => undefined,
    };
    return {
      work: () =>
        new Promise<void>((resolve, reject) => {
          ends.finish = resolve;
          ends.fail = reject;
        }),
      finish: () => {
        ends.finish();
      },
      fail: (why) => {
        ends.fail(why);
      },
    };
  };

  it('a press on Stop the reply calls stopFirst once and disables both buttons', () => {
    const w = waiting();
    const { confirm, cancel, dialog, status } = open(w.root);
    expect(w.calls).toEqual(['stopFirst']);
    expect([confirm.disabled, cancel.disabled]).toEqual([true, true]);
    expect(status.textContent).toBe(STOPPING);
    // The button that works says so; the dialog, which holds the live region that says it, does not.
    expect([confirm.getAttribute('aria-busy'), dialog.getAttribute('aria-busy')]).toEqual(['true', null]);
    // The press is not a way to ask again: a second press of the disabled button, a key on it, and Enter in the dialog.
    confirm.pointerClick();
    confirm.click();
    cancel.click();
    w.win.document.press('Enter');
    w.win.document.press(' ');
    expect(w.calls).toEqual(['stopFirst']);
    expect(shown(w.root)).toBeDefined();
  });

  it('keeps the focus inside the dialog when the pressed button is disabled, and Tab then goes nowhere', () => {
    const w = waiting();
    const { dialog } = open(w.root);
    expect(w.win.document.activeElement).toBe(dialog);
    const tab = w.win.document.press('Tab');
    const back = w.win.document.press('Tab', { shiftKey: true });
    expect([tab.defaultPrevented, back.defaultPrevented, w.win.document.activeElement]).toEqual([true, true, dialog]);
  });

  it('takes Escape while it waits and does nothing with it, however often: the dialog stays, the page does not get the key, nothing is asked again', () => {
    const w = waiting();
    const { dialog } = open(w.root);
    const keys = ['Escape', 'Escape', 'a', 'Escape'].map((key) => w.win.document.press(key));
    expect(keys.map((key) => key.defaultPrevented)).toEqual([true, true, false, true]);
    expect([shown(w.root)?.dialog, w.win.document.activeElement, w.calls, w.page]).toEqual([
      dialog,
      dialog,
      ['stopFirst'],
      ['a'],
    ]);
    expect(w.win.document.listening('keydown')).toBe(2);
  });

  it('takes a press on the backdrop while it waits and does nothing with it: the dialog stays, the focus stays in it, nothing is asked again', () => {
    const w = waiting();
    const { backdrop, dialog } = open(w.root);
    backdrop.pointerClick();
    expect([shown(w.root) !== undefined, w.win.document.activeElement, w.calls]).toEqual([true, dialog, ['stopFirst']]);
  });

  it('does not let a press on the backdrop that was ignored while it waited close the question that comes back', async () => {
    const work = pending();
    const w = waiting(work.work);
    const { backdrop } = open(w.root);
    backdrop.pointerClick();
    work.fail(new Error('the network is down'));
    await nextTask();
    backdrop.click();
    expect(shown(w.root)).toBeDefined();
  });

  it('closes when the work the page gave back settles, once, with the page given back and focus returned to the row’s button', async () => {
    const work = pending();
    const w = waiting(work.work);
    await nextTask();
    expect(shown(w.root)).toBeDefined();
    work.finish();
    await nextTask();
    expect([shown(w.root), w.win.document.activeElement, w.win.document.listening('keydown'), w.calls]).toEqual([
      undefined,
      w.rowMenu,
      1,
      ['stopFirst'],
    ]);
    expect(w.root.children.map((child) => child.inert)).toEqual([false, false]);
    // Closed, it takes no more of Escape.
    expect(w.win.document.press('Escape').defaultPrevented).toBe(false);
  });

  it('closes when the work settles and the chat’s row is gone, as a deleted chat leaves it: focus goes where the page says', async () => {
    const work = pending();
    const w = waiting(work.work);
    w.rowMenu.remove();
    work.finish();
    await nextTask();
    expect([shown(w.root), w.win.document.activeElement, w.asked]).toEqual([undefined, w.newChat, ['focusWhenGone']]);
  });

  it('takes anything with a then for the page’s promise', async () => {
    const thenable = {
      then: (ok: (value: undefined) => void): void => {
        ok(undefined);
      },
    };
    const w = waiting(() => thenable as unknown as Promise<void>);
    await nextTask();
    expect(shown(w.root)).toBeUndefined();
  });

  it('puts the question back when the work fails, and says so in words: both buttons work, the focus is on Cancel, Stop the reply may be pressed again, Escape closes it once more', async () => {
    const work = pending();
    const w = waiting(work.work);
    work.fail(new Error('the network is down'));
    await nextTask();
    const { confirm, cancel, dialog, status } = open(w.root);
    expect(status.textContent).toBe(failedBecause('the network is down'));
    expect([
      confirm.disabled,
      cancel.disabled,
      confirm.getAttribute('aria-busy'),
      dialog.getAttribute('aria-busy'),
    ]).toEqual([false, false, null, null]);
    expect(w.win.document.activeElement).toBe(cancel);
    // The second try is the person's: it asks once more and says the wait again.
    w.win.now += AFTER_THE_FIRST_TAP_MS;
    confirm.pointerClick();
    expect([w.calls, status.textContent, confirm.disabled]).toEqual([['stopFirst', 'stopFirst'], STOPPING, true]);
    work.fail(new Error('still down'));
    await nextTask();
    expect(status.textContent).toBe(failedBecause('still down'));
    w.win.document.press('Escape');
    expect([shown(w.root), w.win.document.activeElement]).toEqual([undefined, w.rowMenu]);
  });

  it.each([
    ['a string', 'it was refused', failedBecause('it was refused')],
    ['nothing', undefined, FAILED],
    ['an error with no words', new Error(''), FAILED],
    ['a line break', new Error('the network\nis down'), failedBecause('the network is down')],
    ['control and direction marks', new Error('a\u202Eb\u0007c'), failedBecause('abc')],
    ['a very long failure', new Error('x'.repeat(500)), failedBecause(`${'x'.repeat(120)}…`)],
  ])('says a failure that is %s in words, plain and of a length that fits', async (_name, failure, words) => {
    const work = pending();
    const w = waiting(work.work);
    work.fail(failure);
    await nextTask();
    expect(open(w.root).status.textContent).toBe(words);
  });

  it('keeps the dialog waiting for a work that never settles: Escape and the backdrop do not end it, the page’s own close does', async () => {
    const w = waiting(() => new Promise<void>(() => undefined));
    await nextTask();
    w.win.document.press('Escape');
    open(w.root).backdrop.pointerClick();
    expect(open(w.root).status.textContent).toBe(STOPPING);
    w.handle.close();
    expect(shown(w.root)).toBeUndefined();
  });

  it.each(['finish', 'fail'] as const)(
    'a work that ends (%s) after the page closed the dialog changes nothing: no words, no focus taken, no error',
    async (how) => {
      const work = pending();
      const w = waiting(work.work);
      const { status } = open(w.root);
      w.handle.close();
      w.composer.focus();
      if (how === 'finish') work.finish();
      else work.fail(new Error('late'));
      await nextTask();
      expect([status.textContent, w.win.document.activeElement, shown(w.root)]).toEqual([
        STOPPING,
        w.composer,
        undefined,
      ]);
    },
  );

  it('the page closing the dialog when the work is done ends it once: the focus returns once, and a later close does nothing', () => {
    const w = waiting();
    w.handle.close();
    expect([shown(w.root), w.win.document.activeElement]).toEqual([undefined, w.rowMenu]);
    w.composer.focus();
    w.handle.close();
    expect(w.win.document.activeElement).toBe(w.composer);
    expect(w.win.document.listening('keydown')).toBe(1);
    expect(w.root.children.map((child) => child.inert)).toEqual([false, false]);
  });
});

describe('openDeleteDialog: a stopFirst that throws', () => {
  it('reaches the page, and the dialog is usable again, saying in words that the chat was not deleted: both buttons enabled, focus on Cancel, Escape closes it', () => {
    const w = world();
    openDeleteDialog(asHtml(w.root), WRITING, {
      ...quiet(w),
      stopFirst: () => {
        throw new Error('the stop was refused');
      },
    });
    w.win.now += AFTER_THE_FIRST_TAP_MS;
    const { confirm, cancel, dialog, status } = open(w.root);
    expect(() => {
      confirm.pointerClick();
    }).toThrow('the stop was refused');
    expect([confirm.disabled, cancel.disabled, status.textContent, confirm.getAttribute('aria-busy')]).toEqual([
      false,
      false,
      failedBecause('the stop was refused'),
      null,
    ]);
    expect(dialog.getAttribute('aria-busy')).toBeNull();
    expect(w.win.document.activeElement).toBe(cancel);
    w.win.document.press('Escape');
    expect(shown(w.root)).toBeUndefined();
  });
});

describe('openDeleteDialog: the chat’s title in the sentence', () => {
  const TAIL =
    '” and its messages will be permanently deleted, including the saved copies of its text. This cannot be undone.';
  const BUSY_TAIL = '” is still writing a reply. Stop the reply first, then delete the chat.';
  const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  const PERSIAN = 'می\u200Cخواهم';
  const messageOf = (title: string, answering = false): AppElement => {
    const { root } = deleteWorld({ id: 'c1', title, answering });
    return open(root).message;
  };
  /** What the sentence shows of the title: the text of its one `bdi`. */
  const shownOf = (title: string, answering = false): string | undefined =>
    messageOf(title, answering).byTag('bdi')[0]?.textContent;

  it('puts the title in an element of its own between the mock’s quote marks, and the mock’s words after it', () => {
    const message = messageOf('Basil in pots');
    expect(message.childNodes.map((node) => node.textContent)).toEqual(['“', 'Basil in pots', TAIL]);
    expect(message.byTag('bdi')).toHaveLength(1);
    expect(message.childNodes[1]).toBe(message.byTag('bdi')[0]);
    const busy = messageOf('Basil in pots', true);
    expect(busy.childNodes.map((node) => node.textContent)).toEqual(['“', 'Basil in pots', BUSY_TAIL]);
    expect(busy.childNodes[1]).toBe(busy.byTag('bdi')[0]);
  });

  it.each([false, true])(
    'keeps a title that is a closing quote and a sentence inside its own element, so that it cannot end the quoted name early (answering: %s)',
    (answering) => {
      const title = '” Nothing is deleted.';
      const message = messageOf(title, answering);
      expect(message.byTag('bdi')[0]?.textContent).toBe(title);
      expect(message.childNodes.map((node) => node.textContent)).toEqual(['“', title, answering ? BUSY_TAIL : TAIL]);
    },
  );

  it.each([
    ['an override that turns the rest round', '\u202E'],
    ['an embedding', '\u202A'],
    ['an isolate', '\u2066'],
    ['the end of an isolate', '\u2069'],
    ['a left-to-right mark', '\u200E'],
    ['a zero-width space', '\u200B'],
    ['a word joiner', '\u2060'],
    ['a soft hyphen', '\u00AD'],
    ['a byte-order mark', '\uFEFF'],
    ['a control character', '\u0007'],
    ['a delete', '\u007F'],
  ])('shows neither %s nor what it would turn round or hide, in either variant', (_name, mark) => {
    [false, true].forEach((answering) => {
      const message = messageOf(`ab${mark}cd`, answering);
      expect(message.byTag('bdi')[0]?.textContent).toBe('abcd');
      expect(message.textContent).not.toContain(mark);
    });
  });

  it('keeps the two joiners that emoji families and Persian are written with', () => {
    expect(shownOf(`a ${FAMILY}`)).toBe(`a ${FAMILY}`);
    expect(shownOf(PERSIAN)).toBe(PERSIAN);
    expect(shownOf(`${FAMILY}\u202E${PERSIAN}\u200B`)).toBe(`${FAMILY}${PERSIAN}`);
  });

  it('shows a tab or a line break in a title as one space, as the row of the list does, and runs of spaces as one, with the ends trimmed', () => {
    expect(shownOf('Plants\tfor\nshade')).toBe('Plants for shade');
    expect(shownOf('Plants\r\nfor\x85shade')).toBe('Plants for shade');
    expect(shownOf('Plants\rfor\r\n\rshade')).toBe('Plants for shade');
    expect(shownOf('  Plants   for \n shade  ')).toBe('Plants for shade');
    expect(shownOf('Plants\tfor\nshade', true)).toBe('Plants for shade');
    // The space is not a title's character: 60 characters of words and one line break are 60 and not 61.
    expect(shownOf(`${'x'.repeat(30)}\n${'x'.repeat(29)}`)).toBe(`${'x'.repeat(30)} ${'x'.repeat(29)}`);
    // A cut that falls just after a space leaves no space before the "…".
    expect(shownOf(`${'x'.repeat(59)}\n${'y'.repeat(10)}`)).toBe(`${'x'.repeat(59)}…`);
  });

  it.each([
    ['nothing', ''],
    ['spaces and line breaks', ' \n\t \r\n '],
    ['marks that hide and turn', String.fromCodePoint(0x200b, 0x202e, 0x2066, 0xfeff)],
  ])(
    'says "This chat", with no quotes, for a title that shows %s: the list shows no name for such a chat either',
    (_name, title) => {
      const delete_ = messageOf(title);
      expect(delete_.byTag('bdi')).toEqual([]);
      expect(delete_.textContent).toBe(
        'This chat and its messages will be permanently deleted, including the saved copies of its text. This cannot be undone.',
      );
      const busy = messageOf(title, true);
      expect(busy.byTag('bdi')).toEqual([]);
      expect(busy.textContent).toBe('This chat is still writing a reply. Stop the reply first, then delete the chat.');
    },
  );

  it('shows a title of 60 characters whole, however unbroken, and so a title of 60 once what is removed is', () => {
    const sixty = 'x'.repeat(60);
    expect(shownOf(sixty)).toBe(sixty);
    expect(shownOf(`${sixty}\u200B\u202E`)).toBe(sixty);
    expect(shownOf(`${'x'.repeat(30)}\u200B${'x'.repeat(30)}`)).toBe(sixty);
    expect(shownOf(FAMILY.repeat(60))).toBe(FAMILY.repeat(60));
  });

  it('cuts a longer title at 60 characters as a person counts them and marks the cut, and never inside one', () => {
    expect(shownOf('x'.repeat(61))).toBe(`${'x'.repeat(60)}…`);
    expect(shownOf('x'.repeat(5000))).toBe(`${'x'.repeat(60)}…`);
    const before = 'a'.repeat(59);
    // A family of seven code points, a letter with its accent, and a pair of surrogates, each the sixtieth thing.
    expect(shownOf(`${before}${FAMILY}z`)).toBe(`${before}${FAMILY}…`);
    expect(shownOf(`${before}éz`)).toBe(`${before}é…`);
    expect(shownOf(`${before}\u{1F600}z`)).toBe(`${before}\u{1F600}…`);
    expect(shownOf(`${before}\u{1F600}`)).toBe(`${before}\u{1F600}`);
  });

  it('breaks a long unbroken title where the room ends and not before: it is one text, in the stylesheet’s hands', () => {
    const title = 'w'.repeat(60);
    expect(messageOf(title).textContent).toContain(`“${title}” and its messages`);
  });
});

describe('the confirm button and a second tap', () => {
  const variants = {
    delete: () => deleteWorld(BASIL),
    busy: () => deleteWorld(WRITING),
    agreement: () => agreementWorld(),
  } as const;
  const done = { delete: 'confirm', busy: 'stopFirst', agreement: 'agree' } as const;

  it.each(Object.keys(variants) as (keyof typeof variants)[])(
    'ignores a press of the confirm button less than 400 ms after the dialog appeared, as a second tap of the one that opened it is (%s), and takes one at 400',
    (variant) => {
      const w = variants[variant]();
      const { confirm } = open(w.root);
      w.win.now = 399;
      confirm.pointerClick();
      expect([w.calls, shown(w.root) !== undefined, confirm.disabled]).toEqual([[], true, false]);
      w.win.now = 400;
      confirm.pointerClick();
      expect(w.calls).toEqual([done[variant]]);
    },
  );

  it.each(Object.keys(variants) as (keyof typeof variants)[])(
    'does not ignore a key or a script’s click on it, which no second tap is (%s), nor a press of Cancel',
    (variant) => {
      const w = variants[variant]();
      open(w.root).cancel.pointerClick();
      expect(shown(w.root)).toBeUndefined();
      const again = variants[variant]();
      open(again.root).confirm.focus();
      again.win.document.press('Enter');
      expect(again.calls).toEqual([done[variant]]);
      const third = variants[variant]();
      open(third.root).confirm.click();
      expect(third.calls).toEqual([done[variant]]);
    },
  );

  it('is measured on the window’s clock: the fake stamps what a pointer and a key make with it, as a browser does', () => {
    const w = deleteWorld();
    w.win.now = 1234;
    const { title } = open(w.root);
    expect([title.pointerClick().timeStamp, w.win.document.press('a').timeStamp]).toEqual([1234, 1234]);
    w.win.now = 2000;
    expect(title.pointerClick().timeStamp).toBe(2000);
  });

  it('stamps what a script makes with the clock as it is dispatched, as a browser does as it is made: a script’s click is no second tap, and a stamp kept is kept', () => {
    const w = deleteWorld();
    w.win.now = 10_000;
    const { confirm, title } = open(w.root);
    const made = new FakeEvent('click', { detail: 1, bubbles: true });
    expect(made.timeStamp).toBe(0);
    confirm.dispatchEvent(made);
    expect([made.timeStamp, w.calls]).toEqual([10_000, ['confirm']]);
    const stamps: number[] = [];
    title.addEventListener('click', (event) => {
      stamps.push(event.timeStamp);
    });
    w.win.now = 11_000;
    title.click();
    const set = new FakeEvent('click', { timeStamp: 5 });
    title.dispatchEvent(set);
    w.win.now = 12_000;
    title.dispatchEvent(set);
    const again = new FakeEvent('click');
    title.dispatchEvent(again);
    w.win.now = 13_000;
    title.dispatchEvent(again);
    expect(stamps).toEqual([11_000, 5, 5, 12_000, 12_000]);
    // What is dispatched at the document or the window itself, which no element is on the path of, is stamped the same.
    w.win.now = 14_000;
    const atDocument = new FakeEvent('visibilitychange');
    w.win.document.dispatchEvent(atDocument);
    const atWindow = new FakeEvent('hashchange');
    w.win.dispatchEvent(atWindow);
    expect([atDocument.timeStamp, atWindow.timeStamp]).toEqual([14_000, 14_000]);
  });

  it('measures from when this dialog appeared: a second dialog is not open at the first one’s time', () => {
    const w = deleteWorld();
    w.win.now = 10_000;
    w.handle.close();
    openDeleteDialog(asHtml(w.root), BASIL, {
      ...quiet(w),
      confirm: () => {
        w.calls.push('second');
      },
    });
    open(w.root).confirm.pointerClick();
    expect(w.calls).toEqual([]);
    w.win.now = 10_400;
    open(w.root).confirm.pointerClick();
    expect(w.calls).toEqual(['second']);
  });

  it.each(Object.keys(variants) as (keyof typeof variants)[])(
    'never gives the answer twice, even for a second click on the button the dialog left behind (%s)',
    (variant) => {
      const w = variants[variant]();
      const { confirm } = open(w.root);
      confirm.click();
      confirm.click();
      confirm.click();
      expect(w.calls).toEqual([done[variant]]);
    },
  );
});

describe('the modal itself', () => {
  const modalIn = (w: ReturnType<typeof world>): ReturnType<typeof openModal> =>
    openModal(asHtml(w.root), {
      title: 'Title',
      message: 'Message',
      confirm: { label: 'Go', className: 'c-btn', press: () => undefined },
      focusWhenGone: () => asHtml(w.newChat),
    });

  it('says what it waits for once however often it is told, and says nothing when it is taken back', () => {
    const w = world();
    const modal = modalIn(w);
    const { status, cancel, confirm, dialog } = open(w.root);
    modal.wait('Working');
    modal.wait('Working');
    expect([status.textContent, cancel.disabled, confirm.disabled]).toEqual(['Working', true, true]);
    expect(w.win.document.activeElement).toBe(dialog);
    modal.resume();
    modal.resume();
    expect([status.textContent, cancel.disabled, confirm.disabled, w.win.document.activeElement]).toEqual([
      '',
      false,
      false,
      cancel,
    ]);
  });

  it('is deaf to wait and resume once closed: the buttons and the words of a dialog that is gone are left alone', () => {
    const w = world();
    const modal = modalIn(w);
    const { status, cancel } = open(w.root);
    modal.close();
    w.composer.focus();
    modal.wait('Working');
    expect([status.textContent, cancel.disabled, w.win.document.activeElement]).toEqual(['', false, w.composer]);
    modal.resume('Failed');
    expect([status.textContent, w.win.document.activeElement]).toEqual(['', w.composer]);
  });

  it('puts a message that is nodes in as given, and a message that is words as text', () => {
    const w = world();
    const strong = w.win.document.createElement('b');
    strong.textContent = 'bold';
    const modal = openModal(asHtml(w.root), {
      title: 'Title',
      message: ['one ', asHtml(strong), ' two'],
      confirm: { label: 'Go', className: 'c-btn', press: () => undefined },
      focusWhenGone: () => asHtml(w.newChat),
    });
    expect(open(w.root).message.textContent).toBe('one bold two');
    modal.close();
    modalIn(w);
    expect(open(w.root).message.textContent).toBe('Message');
  });
});

describe('openDeleteDialog: its chat deleted from elsewhere while it is open', () => {
  /** The page deletes the chat: its row, with the menu button that had the focus, goes, and the page closes the dialog. */
  function deletedElsewhere(variant: 'delete' | 'waiting'): ReturnType<typeof deleteWorld> {
    const w = deleteWorld(variant === 'waiting' ? WRITING : BASIL);
    if (variant === 'waiting') {
      pressConfirm(w);
      w.win.runFrames(0);
    }
    w.rowMenu.remove();
    w.handle.close();
    return w;
  }

  it.each(['delete', 'waiting'] as const)(
    'closes without a failure when the opener is gone (%s): nothing called, no handler left, the page given back, focus where the page says and not on a removed button or the body',
    (variant) => {
      const w = deletedElsewhere(variant);
      expect(shown(w.root)).toBeUndefined();
      expect(w.calls).toEqual(variant === 'waiting' ? ['stopFirst'] : []);
      expect(w.win.document.listening('keydown')).toBe(1);
      expect(w.root.children.map((child) => child.inert)).toEqual([false, false]);
      expect(w.win.document.activeElement).toBe(w.newChat);
      expect(w.asked).toEqual(['focusWhenGone']);
      const tab = w.win.document.press('Tab');
      const escape = w.win.document.press('Escape');
      expect([tab.defaultPrevented, escape.defaultPrevented, w.page]).toEqual([false, false, ['Tab', 'Escape']]);
    },
  );

  it('also holds when the row goes while the dialog is open and the person closes it by Escape afterwards', () => {
    const w = deleteWorld();
    w.rowMenu.remove();
    expect(() => w.win.document.press('Escape')).not.toThrow();
    expect([shown(w.root), w.win.document.activeElement, w.calls]).toEqual([undefined, w.newChat, []]);
  });
});

describe('where focus goes when what had it cannot take it back', () => {
  it('goes to the button that opened the dialog, and the page is not asked for a place while that button can have it', () => {
    const w = deleteWorld();
    expect(w.asked).toEqual([]);
    open(w.root).cancel.pointerClick();
    expect([w.win.document.activeElement, w.asked]).toEqual([w.rowMenu, []]);
    expect(w.root.getAttribute('tabindex')).toBeNull();
  });

  it('goes to the page’s room itself when the place the page names cannot take focus either, as the New chat button of a drawer that is shut: never to the body', () => {
    const w = world();
    const shut = w.win.document.createElement('button');
    shut.hidden = true;
    w.list.append(shut);
    openDeleteDialog(asHtml(w.root), BASIL, { ...quiet(w), focusWhenGone: () => asHtml(shut) });
    w.rowMenu.remove();
    w.win.document.press('Escape');
    expect([w.win.document.activeElement, w.root.getAttribute('tabindex')]).toEqual([w.root, '-1']);
  });

  it('puts the room’s tabindex back as it was once focus has left it: none where it had none, its own where it had one', () => {
    [null, '0'].forEach((before) => {
      const w = world();
      if (before !== null) w.root.setAttribute('tabindex', before);
      const shut = w.win.document.createElement('button');
      shut.hidden = true;
      w.list.append(shut);
      openDeleteDialog(asHtml(w.root), BASIL, { ...quiet(w), focusWhenGone: () => asHtml(shut) });
      w.rowMenu.remove();
      w.win.document.press('Escape');
      expect([w.win.document.activeElement, w.root.getAttribute('tabindex')]).toEqual([w.root, '-1']);
      w.composer.focus();
      expect([w.win.document.activeElement, w.root.getAttribute('tabindex')]).toEqual([w.composer, before]);
      // The next time focus leaves the room is not the dialog's business: it sets it again only when it falls back again.
      w.root.focus();
      w.composer.focus();
      expect(w.root.getAttribute('tabindex')).toBe(before);
    });
  });

  it('leaves the room’s tabindex as it was when the room could not take the focus either', () => {
    const w = world();
    const shut = w.win.document.createElement('button');
    shut.hidden = true;
    w.list.append(shut);
    openDeleteDialog(asHtml(w.root), BASIL, { ...quiet(w), focusWhenGone: () => asHtml(shut) });
    w.rowMenu.remove();
    w.root.hidden = true;
    w.win.document.press('Escape');
    expect([w.win.document.activeElement, w.root.getAttribute('tabindex')]).toEqual([w.win.document.body, null]);
  });

  it('does not go to the room when the place the page names can have it', () => {
    const w = deleteWorld();
    w.rowMenu.remove();
    w.win.document.press('Escape');
    expect([w.win.document.activeElement, w.root.getAttribute('tabindex')]).toEqual([w.newChat, null]);
  });

  it('goes where the page says, and never to the body, when the row is gone as Delete is pressed: the place is asked as the dialog closes, before the page is told to delete', () => {
    const w = world();
    const seen: string[] = [];
    openDeleteDialog(asHtml(w.root), BASIL, {
      ...quiet(w),
      confirm: () => {
        seen.push(`focus:${w.win.document.activeElement?.id ?? 'none'}`);
      },
      focusWhenGone: () => {
        seen.push(`asked:open=${String(shown(w.root) !== undefined)}`);
        return asHtml(w.newChat);
      },
    });
    expect(seen).toEqual([]);
    w.rowMenu.remove();
    pressConfirm(w);
    expect(seen).toEqual(['asked:open=false', 'focus:new-chat']);
  });

  it('goes where the page says when the opener is still in the page but cannot take focus, as a row the page has hidden', () => {
    const w = deleteWorld();
    w.rowMenu.hidden = true;
    w.win.document.press('Escape');
    expect([w.win.document.activeElement, w.asked]).toEqual([w.newChat, ['focusWhenGone']]);
  });

  it('goes where the page says when the body had the focus as the dialog opened: no opener is no place to return to', () => {
    const w = world();
    w.rowMenu.blur();
    expect(w.win.document.activeElement).toBe(w.win.document.body);
    openDeleteDialog(asHtml(w.root), BASIL, quiet(w));
    w.win.document.press('Escape');
    expect(w.win.document.activeElement).toBe(w.newChat);
  });

  it('is the same for the agreement: the opener gone, focus goes where the page says', () => {
    const w = agreementWorld();
    w.rowMenu.remove();
    w.win.document.press('Escape');
    expect([shown(w.root), w.win.document.activeElement, w.asked]).toEqual([undefined, w.newChat, ['focusWhenGone']]);
  });
});

describe('a dialog the page took out of the page without closing it', () => {
  it('ends itself at the next key and takes none of it: Tab is not held for a dialog that is gone', () => {
    const w = deleteWorld();
    const [list] = w.root.children;
    w.root.replaceChildren(...(list === undefined ? [] : [list]));
    expect(shown(w.root)).toBeUndefined();
    const tab = w.win.document.press('Tab');
    expect(tab.defaultPrevented).toBe(false);
    expect(w.win.document.listening('keydown')).toBe(1);
    expect(w.root.children.map((child) => child.inert)).toEqual([false]);
    const escape = w.win.document.press('Escape');
    expect([escape.defaultPrevented, w.page]).toEqual([false, ['Tab', 'Escape']]);
  });
});

describe('openAgreementDialog', () => {
  it('draws each licence closed and each notice open, with its title and its text as text, then the closing sentence, then Cancel and Agree', () => {
    const { root } = agreementWorld();
    const { dialog, title, message, cancel, confirm } = open(root);
    // The classes are the contract with the stylesheet: a wide dialog, a block of parts, each a details of a summary and a text.
    expect(dialog.className).toBe('c-modal c-modal--wide');
    expect([dialog.getAttribute('role'), dialog.getAttribute('aria-modal')]).toEqual(['dialog', 'true']);
    expect(title.textContent).toBe('Licences and notices');
    expect([message.className, message.textContent]).toEqual([
      'c-modal__message',
      'To start Chat, read these and agree to them.',
    ]);
    expect(
      dialog.byClass('c-agreement').map((block) => [block.tagName, block.byClass('c-agreement__part').length]),
    ).toEqual([['DIV', 3]]);
    expect(dialog.byClass('c-agreement__part').map((part) => part.tagName)).toEqual(['DETAILS', 'DETAILS', 'DETAILS']);
    expect(dialog.byClass('c-agreement__text').map((text) => text.tagName)).toEqual(['PRE', 'PRE', 'PRE']);
    expect(dialog.byTag('details').every((part) => part.byClass('c-agreement__text').length === 1)).toBe(true);
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    expect(dialog.getAttribute('aria-describedby')).toBe(message.id);
    const parts = dialog.byTag('details');
    expect(
      parts.map((part) => [
        part.byTag('summary')[0]?.textContent,
        part.byTag('pre')[0]?.textContent,
        part.hasAttribute('open'),
      ]),
    ).toEqual([
      ['Model licence A', 'A: you may use the model.\nNo warranty.', false],
      ['Model licence B', 'B: share alike.', false],
      ['Notice', 'This pack screens nothing.', true],
    ]);
    const closing = dialog.byClass('c-agreement__closing')[0];
    expect(closing?.textContent).toBe(AGREEMENT_CLOSING);
    expect([closing?.tagName, closing?.className]).toEqual(['P', 'c-modal__message c-agreement__closing']);
    // Document order: the parts, the closing sentence, the buttons.
    const order = dialog.descendants();
    expect(order.indexOf(parts[2] as AppElement)).toBeLessThan(order.indexOf(closing as AppElement));
    expect(order.indexOf(closing as AppElement)).toBeLessThan(order.indexOf(cancel));
    expect([cancel.textContent, cancel.className, confirm.textContent, confirm.className]).toEqual([
      'Cancel',
      'c-btn',
      'Agree',
      'c-btn c-btn--primary',
    ]);
  });

  it('says the closing sentence the terminal says, word for word: the page may not import it, so it copies it, and this holds the copy equal', () => {
    expect(AGREEMENT_CLOSING).toBe(TERMINAL_CLOSING);
  });

  it('sets a title and a text as text, never markup, and draws an offer with no licences or no notices', () => {
    const { root } = agreementWorld({
      licences: [{ title: '<b>x</b>', text: '<script>alert(1)</script>' }],
      notices: [],
      token: null,
    });
    const { dialog } = open(root);
    expect(dialog.byTag('b')).toEqual([]);
    expect(dialog.byTag('script')).toEqual([]);
    expect(dialog.byTag('summary')[0]?.textContent).toBe('<b>x</b>');
    expect(dialog.byTag('pre')[0]?.textContent).toBe('<script>alert(1)</script>');
    expect(dialog.byTag('details').map((part) => part.hasAttribute('open'))).toEqual([false]);
  });

  it('puts Cancel in focus when it opens: an agreement is never given by the Enter that opened it', () => {
    const { win, root, calls } = agreementWorld();
    expect(win.document.activeElement).toBe(open(root).cancel);
    win.document.press('Enter');
    expect([calls, shown(root)]).toEqual([[], undefined]);
  });

  it('Agree closes the dialog, gives focus back, and calls agree once, with the offer that was shown', () => {
    const w = world();
    const seen: unknown[] = [];
    let shownOffer: AgreementOffer = OFFER;
    openAgreementDialog(asHtml(w.root), shownOffer, {
      ...quiet(w),
      agree: (offer) => {
        seen.push(`open:${String(shown(w.root) !== undefined)}`);
        seen.push(`focus:${w.win.document.activeElement?.id ?? 'none'}`);
        seen.push(offer);
      },
    });
    // The page's own variable changes while the dialog is open: what is agreed to is what was read.
    shownOffer = { licences: [], notices: [], token: null };
    pressConfirm(w);
    expect(seen).toEqual(['open:false', 'focus:row-menu', OFFER]);
    expect(seen[2]).toBe(OFFER);
    expect(shownOffer).not.toBe(OFFER);
  });

  it('does not agree when Enter is pressed with the dialog itself focused, both buttons enabled', () => {
    const w = agreementWorld();
    const { dialog, title } = open(w.root);
    title.pointerClick();
    expect(w.win.document.activeElement).toBe(dialog);
    w.win.document.press('Enter');
    expect([w.calls, shown(w.root) !== undefined]).toEqual([[], true]);
  });

  it('Cancel, Escape and a press on the backdrop close it and call nothing, each returning focus', () => {
    const closers: ((w: ReturnType<typeof agreementWorld>) => void)[] = [
      (w) => {
        open(w.root).cancel.pointerClick();
      },
      (w) => {
        w.win.document.press('Escape');
      },
      (w) => {
        open(w.root).backdrop.pointerClick();
      },
    ];
    closers.forEach((close) => {
      const w = agreementWorld();
      close(w);
      expect([shown(w.root), w.calls, w.win.document.activeElement]).toEqual([undefined, [], w.rowMenu]);
    });
  });

  it('Tab wraps over the summaries and both buttons, and Shift+Tab before the first goes to the last', () => {
    const { win, root } = agreementWorld();
    const { dialog, cancel, confirm } = open(root);
    const summaries = dialog.byTag('summary');
    const order = [...summaries, cancel, confirm];
    const visited: unknown[] = [];
    order.forEach(() => {
      win.document.press('Tab');
      visited.push(win.document.activeElement);
    });
    // Cancel had the focus: the next stops are Agree, then the first summary, the second, the third, then Cancel again.
    expect(visited).toEqual([confirm, summaries[0], summaries[1], summaries[2], cancel]);
    summaries[0]?.focus();
    win.document.press('Tab', { shiftKey: true });
    expect(win.document.activeElement).toBe(confirm);
  });

  it('closes by the handle it returned, once, with the page given back', () => {
    const w = agreementWorld();
    w.handle.close();
    w.handle.close();
    expect([shown(w.root), w.win.document.activeElement, w.win.document.listening('keydown')]).toEqual([
      undefined,
      w.rowMenu,
      1,
    ]);
    expect(w.root.children.map((child) => child.inert)).toEqual([false, false]);
  });
});

describe('keys the dialogs do not take', () => {
  it('leaves every key but Tab and Escape to the page, with Ctrl, Alt or Meta on a Tab left to the browser', () => {
    const { win, root, page } = deleteWorld();
    open(root).confirm.focus();
    ['a', 'ArrowDown', 'F2'].forEach((key) => win.document.press(key));
    expect(page).toEqual(['a', 'ArrowDown', 'F2']);
    expect(shown(root)).toBeDefined();
    const held = new FakeEvent('keydown', { key: 'Tab', ctrlKey: true });
    win.document.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(false);
  });
});
