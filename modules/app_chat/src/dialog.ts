// The Chat page's modal (docs/plans/chat.md, Part 3), which the delete confirmation and the licence agreement share, built
// as the approved mock builds its one dialog: a backdrop over the page, a titled and described dialog on it, Cancel
// and one more button. What it adds to the mock's markup is what a modal owes a person who cannot see it or does not
// point at it: the rest of the page out of reach while it is open, Tab kept inside, Escape and a press on the backdrop
// that close it, and focus that goes back to where it was.
//
// It is no native `dialog` element. A browser closes a native modal dialog on a second Escape whatever the page does to
// the first, so a page cannot keep one open, or say what closes it; this one is closed by the page's own code in every
// case. Once the person has confirmed and the dialog waits for the work (`wait`), nothing they press closes it or asks
// again: Escape and a press on the backdrop are taken and do nothing, both buttons are disabled, and it is closed when the
// work settles (by the page, or by the dialog that was given the work's promise). A person who pressed Escape would
// otherwise believe they had cancelled what goes on.
//
// The dialog's keys are heard on the document, in the capture phase, while it is open and only then: a handler on the
// dialog itself never hears a Tab that starts on the body once the focused button has been removed, and a capture
// handler hears an Escape before the page's own handlers (the menu's, the rename's, the drawer's), so that one key closes
// one thing. A dialog the page took out of the page without closing it ends itself at the next key and takes none of it.
// What is added to `root` after the dialog opened is not made inert; the page adds nothing while one is open.

import { el, trapTab } from './dom.js';

/** The button that goes on from the dialog, as the mock's `#modal-confirm`. */
interface ModalAction {
  readonly label: string;
  /** The mock's classes for it: `c-btn c-btn--danger` or `c-btn c-btn--primary`. */
  readonly className: string;
  /** Called by a press, with the dialog it is in. */
  readonly press: (modal: Modal) => void;
}

/** What a dialog is made of. */
export interface ModalSpec {
  /** The heading, as text. */
  readonly title: string;
  /** The sentence the dialog is described by: text, or the text and elements (a chat's title in its own `bdi`) that make it. */
  readonly message: string | readonly (Node | string)[];
  /** What lies between the message and the buttons (the agreement's licences), made by the caller as text. */
  readonly content?: readonly Node[];
  /** An extra class on the dialog (`c-modal--wide`). */
  readonly modifier?: string;
  readonly confirm: ModalAction;
  /** The other button's words: `Cancel`, unless a dialog that saves as it goes says `Close` (web search's setup). */
  readonly cancelLabel?: string;
  /**
   * Where focus goes when the element that had it as the dialog opened cannot take it back as the dialog closes: it is gone
   * from the page (the chat's row, once its chat is deleted), or hidden, or the body had the focus. The page names a place,
   * so that focus is never dropped on the body; asked at that moment, not when the dialog opens.
   */
  readonly focusWhenGone: () => HTMLElement;
}

/** An open dialog, as the pressed button and the page see it. */
export interface Modal {
  /** Closes it, gives the page back and returns focus to where it was; once, whoever asks and however often. */
  close(): void;
  /**
   * Shows that the work it asked for is going on, and that it cannot be taken back: `status` is said, both buttons are
   * disabled, the button that works is marked busy and the focus moves to the dialog, so that it neither falls to the body
   * nor stays on a disabled button. Escape and a press on the backdrop are taken and do nothing until `close` or `resume`.
   * Does nothing once the dialog is closed.
   */
  wait(status: string): void;
  /**
   * Takes `wait` back, the question as it was: the buttons work again, the focus is on Cancel, and `failure`, when given,
   * is what the status line says (why the work did not end). Does nothing once the dialog is closed.
   */
  resume(failure?: string): void;
}

/**
 * A press of the confirm button by a pointer that comes this soon after the dialog appeared is ignored: a double tap, or an
 * impatient second tap at the spot of the menu item that opened it, lands on what the dialog put there.
 */
const SECOND_TAP_MS = 400;
/** The `keyCode` of a key an input method took. */
const IME_KEY_CODE = 229;

/** A key event as the old DOM has it: `keyCode` is marked deprecated in the typings, and still the only word of the key WebKit sends once a composition has ended. */
interface LegacyKeyEvent {
  readonly keyCode: number;
}

/** Whether the key is the input method's: it is in a composition, or, in WebKit, it ended one (`keyCode` 229 with `isComposing` false). */
const isInputMethods = (event: KeyboardEvent): boolean =>
  event.isComposing || (event as unknown as LegacyKeyEvent).keyCode === IME_KEY_CODE;
/** The keys that press a button, which a person holding them down repeats. */
const HELD_KEYS: readonly string[] = ['Enter', ' '];

/** The ids the dialog's `aria-labelledby` and `aria-describedby` name: one dialog is open to a page, so they are one. */
const TITLE_ID = 'asha-chat-dialog-title';
const MESSAGE_ID = 'asha-chat-dialog-message';

/** The documents that have a dialog open. */
const OPEN = new WeakSet<Document>();

/** Opens the dialog in `root`; throws when the page already has one open. */
export function openModal(root: HTMLElement, spec: ModalSpec): Modal {
  const doc = root.ownerDocument;
  if (OPEN.has(doc)) throw new Error('openModal: a dialog is already open in this page; close it first');
  OPEN.add(doc);

  const backdrop = el(doc, 'div', 'c-modal-backdrop');
  const dialog = el(doc, 'div', spec.modifier === undefined ? 'c-modal' : `c-modal ${spec.modifier}`);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', TITLE_ID);
  dialog.setAttribute('aria-describedby', MESSAGE_ID);
  // A dialog takes focus itself while it waits (`wait`); the tabindex is -1 so that Tab never visits it.
  dialog.setAttribute('tabindex', '-1');
  const title = el(doc, 'h2', 'c-modal__title', spec.title);
  title.setAttribute('id', TITLE_ID);
  const message = el(doc, 'p', 'c-modal__message');
  message.append(...(typeof spec.message === 'string' ? [spec.message] : spec.message));
  message.setAttribute('id', MESSAGE_ID);
  // A live region that is there from the start, so that the words put in it later are said.
  const status = el(doc, 'p', 'c-modal__status');
  status.setAttribute('role', 'status');

  let closed = false;
  // True from `wait` to `resume`: the person has confirmed, and nothing they press ends the dialog or asks again.
  let waiting = false;
  // The clock a pointer's press is measured on: `event.timeStamp` and `performance.now()` count from the same origin.
  const view = doc.defaultView;
  const openedAt = view === null ? Number.NEGATIVE_INFINITY : view.performance.now();
  const modal: Modal = {
    close: () => {
      close();
    },
    wait: (words) => {
      if (closed) return;
      waiting = true;
      // The busy mark is on the button that works, not on the dialog: the dialog holds the live region the words go in.
      confirm.setAttribute('aria-busy', 'true');
      status.textContent = words;
      cancel.disabled = true;
      confirm.disabled = true;
      dialog.focus();
    },
    resume: (failure = '') => {
      if (closed) return;
      waiting = false;
      confirm.removeAttribute('aria-busy');
      status.textContent = failure;
      cancel.disabled = false;
      confirm.disabled = false;
      cancel.focus();
    },
  };
  const cancel = el(doc, 'button', 'c-btn', spec.cancelLabel ?? 'Cancel');
  cancel.setAttribute('type', 'button');
  cancel.addEventListener('click', () => {
    close();
  });
  const confirm = el(doc, 'button', spec.confirm.className, spec.confirm.label);
  confirm.setAttribute('type', 'button');
  confirm.addEventListener('click', (event) => {
    // Once is a property of the code: a second click event on the button a closed dialog left behind answers nothing. A
    // press by a pointer (a click that has a count) at once after the dialog appeared is a second tap, and a key (none) is not.
    if (closed || (event.detail > 0 && event.timeStamp - openedAt < SECOND_TAP_MS)) return;
    spec.confirm.press(modal);
  });
  const actions = el(doc, 'div', 'c-modal__actions');
  actions.append(cancel, confirm);
  dialog.append(title, message, ...(spec.content ?? []), status, actions);
  backdrop.append(dialog);

  // What had the focus goes back to it. Taken before the dialog takes the focus.
  const opener = doc.activeElement as HTMLElement | null;
  // The page behind is made inert: no script's `focus()` and no screen reader's cursor reaches it. What was inert before
  // stays so, and is not given back.
  const behind = Array.from(root.children)
    .filter((child): child is HTMLElement => 'inert' in child && !(child as HTMLElement).inert)
    .map((child) => {
      child.inert = true;
      return child;
    });

  const hears = (event: KeyboardEvent): void => {
    if (!dialog.isConnected) {
      // The page removed the dialog without closing it: it would hold Tab and Escape for nothing. End it, take no key.
      close();
      return;
    }
    // A held Enter or Space repeats: the repeat would press the button that has focus again and again.
    if (event.repeat && HELD_KEYS.includes(event.key)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      // An Escape that ends an input method's composition is the input method's.
      if (isInputMethods(event)) return;
      // Every Escape while the dialog is open is its own, so the page's handlers do not act on it as well.
      event.preventDefault();
      event.stopPropagation();
      if (!waiting) close();
      return;
    }
    trapTab(event, dialog);
  };
  // A press that starts on the backdrop itself and is completed there closes it: not one that starts in the dialog and ends
  // on the backdrop (selecting a licence's text and overshooting its edge), nor one that starts on the backdrop and ends in
  // the dialog (selecting it from the margin: a browser sends that press's click to the backdrop, their nearest common
  // ancestor), nor a right or middle press. It closes at the click, so that the click does not go on to what lies under the
  // backdrop once it is gone.
  let began = false;
  const pressed = (event: MouseEvent): void => {
    began = false;
    if (event.target !== backdrop) return;
    // The press's default is taken, also while the dialog waits: a browser would otherwise move the focus to the pressed
    // place after this handler, and out of the dialog.
    event.preventDefault();
    began = event.button === 0;
  };
  const released = (event: MouseEvent): void => {
    if (event.target !== backdrop) began = false;
  };
  const clicked = (event: MouseEvent): void => {
    const mine = began;
    began = false;
    if (mine && event.target === backdrop && !waiting) close();
  };

  function close(): void {
    if (closed) return;
    closed = true;
    OPEN.delete(doc);
    doc.removeEventListener('keydown', hears, true);
    behind.forEach((child) => {
      child.inert = false;
    });
    backdrop.remove();
    giveFocusBack();
  }

  /** Focus goes back to what had it, when that can take it, and else where the page says. */
  function giveFocusBack(): void {
    if (opener !== null && opener !== doc.body) {
      opener.focus();
      if (doc.activeElement === opener) return;
    }
    spec.focusWhenGone().focus();
    // The place the page names may not take focus either (a button of a drawer that is shut): the page's own room does, and
    // focus is never on the body. It can take it only with a tabindex, which it has only while it holds it: it is put back as
    // it was when focus leaves the room, so that a click on empty space in the console does not focus it for good.
    if (doc.activeElement === null || doc.activeElement === doc.body) {
      const before = root.getAttribute('tabindex');
      const putBack = (): void => {
        if (before === null) root.removeAttribute('tabindex');
        else root.setAttribute('tabindex', before);
      };
      root.setAttribute('tabindex', '-1');
      root.addEventListener('blur', putBack, { once: true });
      root.focus();
      if (doc.activeElement !== root) {
        root.removeEventListener('blur', putBack);
        putBack();
      }
    }
  }

  backdrop.addEventListener('mousedown', pressed);
  backdrop.addEventListener('mouseup', released);
  backdrop.addEventListener('click', clicked);
  doc.addEventListener('keydown', hears, true);
  root.append(backdrop);
  cancel.focus();
  return modal;
}
