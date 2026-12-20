// The Chat page's delete confirmation (docs/plans/chat.md, Part 3), as the mock draws its two dialogs (chat-v1.html,
// states 9b and 9c): "Delete chat?" with Cancel and a danger Delete, and, for a chat that is still writing, "This chat is
// still writing" with Cancel and Stop the reply. The dialog asks and draws; it holds no state of the chat and calls no
// client. What the page does with the answer is the page's: `confirm` is the person's yes to the deletion, and `stopFirst`
// the person's yes to stopping the reply and then deleting, which is one piece of work (the state's `remove` stops the
// reply, waits for it to end, and deletes) that the dialog asks for once, and whose promise it waits for: it closes when
// the promise settles, and when the promise fails it is the question again, with the failure said in words.
//
// The chat's title is a chat's own text, up to what the person typed or a model wrote, and it stands inside the one
// sentence that is the whole warning. It is put in its own `bdi`, so that nothing in it can end the quoted name or turn the
// words after it round; its control characters and the marks that turn text round or hide it are taken out, and it is cut
// at 60 characters as a person counts them.

import { openModal, type Modal } from './dialog.js';
import { el } from './dom.js';

/** The chat the dialog is about: its title is what the person reads; `answering` chooses the dialog. */
export interface DeleteTarget {
  readonly id: string;
  readonly title: string;
  readonly answering: boolean;
}

/** What the page does with the person's answer. */
export interface DeleteOn {
  /** A press on Delete: the dialog has closed and given focus back; the page deletes the chat. */
  confirm(): void;
  /**
   * A press on Stop the reply: called once, with the dialog at "Stopping..." and out of the person's hands (Escape and a
   * press on the backdrop do nothing). When it returns a promise, the dialog closes when it settles; when the promise
   * rejects, the dialog is the question again, saying the failure in words. A promise that never settles keeps the
   * dialog there for ever, so the page gives one that always does. When it returns nothing, the dialog stays until the
   * page closes it by the handle `openDeleteDialog` returned.
   */
  stopFirst(): void | Promise<void>;
  /**
   * Where focus goes as the dialog closes when the element that had it as the dialog opened (the row's menu button) cannot
   * take it back: the chat's row is gone, which is what a deleted chat leaves. The place is the page's choice, so that
   * focus is never dropped on the body; it is asked as the dialog closes, and not at all when the button can have it.
   */
  focusWhenGone(): HTMLElement;
}

/**
 * What the dialog shows while the page stops the reply: the brief's word first, then what the wait means for a person who can
 * press nothing in it. The state's worst case is about four minutes (docs/architecture/modules-app-chat.md#dialogs), and it
 * is said once, in a live region, so that a screen reader says it too.
 */
const STOPPING =
  'Stopping the reply… This can take a few minutes. The chat is deleted as soon as the reply has stopped, and this window closes by itself.';
/** How long a title is shown, in characters as a person counts them, and how long the words of a failure are. */
const TITLE_LIMIT = 60;
const FAILURE_LIMIT = 120;

// What hides or turns text round: a control character, or a format character (zero-width, bidirectional marks, embeddings,
// overrides and isolates, the soft hyphen, the byte-order mark), but not the two joiners that emoji families and Persian
// are written with.
// Accepts "\u{202e}", "\u{200b}", "\u{7}" and "\n"; rejects "a", "\u{200d}" and "\u{200c}".
// Tester: https://regex101.com/?flavor=javascript&regex=%28%3F%21%5B%5Cu200C%5Cu200D%5D%29%5B%5Cp%7BCc%7D%5Cp%7BCf%7D%5D&flags=gu&testString=a%E2%80%AEb%E2%80%8Bc%E2%80%8Dd%E2%80%8Ce%0A
const HIDES_OR_TURNS = /(?![\u200C\u200D])[\p{Cc}\p{Cf}]/gu;

// A tab, a line break or a next-line mark, which the row of the list shows as a space: a title is on one line.
// Accepts "\t", "\n", "\r" and "\x85"; rejects "a" and " ".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5Ct%5Cn%5Cr%5Cx85%5D&flags=g&testString=a%09b%0Ac%0Dd%C2%85e%20f
const LINE_BREAKS = /[\t\n\r\x85]/g;

// Two spaces or more, which a row shows as one.
// Accepts "a  b" and "a   b"; rejects "a b".
// Tester: https://regex101.com/?flavor=javascript&regex=%20%7B2%2C%7D&flags=g&testString=a%20b%20%20c%20%20%20d
const SPACE_RUNS = / {2,}/g;

/** `text` split into the characters a person counts: a family of emoji, or a letter with its accent, is one. */
function characters(text: string): string[] {
  if ('Segmenter' in Intl)
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
  return Array.from(text);
}

/**
 * `text` as the dialog shows it, as the row of the list shows a title: a tab or a line break a space, runs of spaces one,
 * the ends trimmed; what hides or turns text taken out; and cut at `limit` characters, with "…" where cut.
 */
function readable(text: string, limit: number): string {
  const clean = text.replaceAll(LINE_BREAKS, ' ').replaceAll(HIDES_OR_TURNS, '').replaceAll(SPACE_RUNS, ' ').trim();
  const letters = characters(clean);
  return letters.length <= limit ? clean : `${letters.slice(0, limit).join('').trimEnd()}…`;
}

/**
 * The sentence's nodes: the mock's words round the chat's title, which is an element of its own; `rest` is what follows the
 * closing quote. A title that shows nothing (the list shows no name for such a chat either) is not quoted: "This chat".
 */
function sentence(doc: Document, title: string, rest: string): readonly (Node | string)[] {
  const shown = readable(title, TITLE_LIMIT);
  if (shown === '') return [`This chat${rest}`];
  return ['“', el(doc, 'bdi', '', shown), `”${rest}`];
}

/** What a failure says of itself: its message, or the words it is. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

/** The words that say the work failed, with why when the failure says. */
function failedBecause(error: unknown): string {
  const why = readable(reasonOf(error), FAILURE_LIMIT);
  const because = why === '' ? '' : ` (${why})`;
  return `The chat could not be deleted${because}. Press Stop the reply to try again.`;
}

/** Whether `value` is a promise, or anything with a `then` that does what one does. */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';

/**
 * Opens the delete dialog for `chat` in `root` and returns the way to close it. The page closes it when the chat is gone
 * from elsewhere, when it unmounts, or when the work it started has ended without handing the dialog its promise; closing it
 * asks for nothing and stops nothing.
 */
export function openDeleteDialog(root: HTMLElement, chat: DeleteTarget, on: DeleteOn): { close(): void } {
  const doc = root.ownerDocument;
  const modal = chat.answering
    ? openModal(root, {
        focusWhenGone: () => on.focusWhenGone(),
        title: 'This chat is still writing',
        message: sentence(doc, chat.title, ' is still writing a reply. Stop the reply first, then delete the chat.'),
        confirm: {
          label: 'Stop the reply',
          className: 'c-btn c-btn--primary',
          press: (pressed) => {
            stop(pressed, on);
          },
        },
      })
    : openModal(root, {
        focusWhenGone: () => on.focusWhenGone(),
        title: 'Delete chat?',
        message: sentence(
          doc,
          chat.title,
          ' and its messages will be permanently deleted, including the saved copies of its text. This cannot be undone.',
        ),
        confirm: {
          label: 'Delete',
          className: 'c-btn c-btn--danger',
          press: (pressed) => {
            // Closed first, so that focus is on the row's button when the page deletes it: the list moves focus to the next
            // chat only if the focus is in the list when it is told that the chat is gone. What the page does with focus after
            // that is not undone by the return of the old one.
            pressed.close();
            on.confirm();
          },
        },
      });
  return {
    close: () => {
      modal.close();
    },
  };
}

/**
 * A press on Stop the reply: the dialog shows that it is stopping and cannot be pressed again or closed, then asks the page
 * once. The work's promise ends it: the dialog closes when it is kept, and is the question again, with the failure in words,
 * when it is broken. A page that throws leaves the dialog the question, with the failure in words, and the failure goes on
 * to the page's handler; a promise that rejects is the page's own, and the dialog does not raise it a second time.
 */
function stop(modal: Modal, on: DeleteOn): void {
  modal.wait(STOPPING);
  let work: void | Promise<void>;
  try {
    work = on.stopFirst();
  } catch (error) {
    modal.resume(failedBecause(error));
    throw error;
  }
  if (!isThenable(work)) return;
  void work.then(
    () => {
      modal.close();
    },
    (error: unknown) => {
      modal.resume(failedBecause(error));
    },
  );
}
