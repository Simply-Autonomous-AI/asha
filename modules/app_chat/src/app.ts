// The Chat application's page (docs/plans/chat.md, Part 3, T19): the parts joined, so that a person can open a chat, send a
// message, watch the reply being written, stop it, rename and delete chats, and understand every state between (the team not
// running, starting, could not start, signed out, storage nearly full). It makes nothing the parts make: the state and the
// client (state.ts, client.ts) read and keep what the server says, the thread, the cards, the list, the drawer, the dialogs
// and the composer draw it, and `not-sent.ts` says what did not go. This file is their wiring, and the few things that are the
// page's alone (the header, the notices under the thread, the storage notice, the scroll, the minute), in `page-views.ts`.
//
// ONE RENDER. Everything that is drawn is drawn by `paint()` from the state's snapshot and a few variables of the page's own,
// each of them said here: the latest step of the team's start, whether a launch is running, whether the last start failed,
// the notices of sends that did not go, the words of the notes. A render is synchronous after each change (a thread that
// shows a person's words only a frame after Send is a page that loses them for a frame) and cannot re-enter itself.
//
// A PERSON'S WORDS. A send goes to the host once, from `deliver`, through the sender of the composer (composer.ts), which
// keeps the key of a send that did not go so that a repeat is never a second message. The page does four things with
// the result: it tells the state (`sendFailed`), it puts the words back in the box of their chat when they were not sent (never
// when the answer was lost: the notice shows them, to read and copy, for the message may have arrived), it draws the notice for
// the failure in the chat's view (`not-sent.ts`), and it reads the run again. A notice is shown in the view of the chat it
// belongs to and nowhere else; the words a refusal put back are in that chat's box only. An older notice for the same chat and
// the same words of a lost answer is taken away when a newer one is drawn, and a lost answer's notice is taken away when the
// page learns that the message arrived: a saved user message of the chat with the same words, numbered above everything the
// chat held when the words were sent (a saved message does not carry the key it was sent under, only the daemon's own
// conversation, which the page never learns of a send whose answer was lost; so the number is what tells it from an older
// message with the same words), or when the person dismisses it. What the daemon holds of an earlier page (a prompt it holds
// for a start, one it did not send) is in front of the person again: in the chat's view when the chat is listed, and in the
// new chat's view when it is not. A session's end is learned from the host (any call refused `unauthenticated`), never from
// the sender's answer to a repeat of a lost send. A reply being written is drawn only below the message it answers: in a chat
// opened while its reply runs, whose messages are still being read, it waits for them, even under a prompt sent meanwhile,
// which is not its question; so no frame shows an answer alone or under another's question. A read that fails leaves the
// reply waiting, with the failure said, until a later read (the reply's next saved row, or its end) shows both.
//
// CLOSING. `mount` returns the cleanup. After it nothing runs: every continuation of a call in flight finds `closed` and ends,
// the state is destroyed (its feed and its watch end), the dialog closes, the notices are retired, and every listener and frame
// of the page is removed.

import type {
  AgreementOffer,
  ApplicationHost,
  Done,
  HeldPrompt,
  LaunchStep,
  Mount,
  NotSentReason,
  RunState,
} from '../../../src/app-kit/contract.js';
import { openAgreementDialog } from './agreement.js';
import { readCard, readingCard, searchCard } from './cards.js';
import { createChatClient } from './client.js';
import {
  createComposer,
  createSender,
  newMessageKey,
  withTimeZone,
  type Composer,
  type SendResult,
} from './composer.js';
import { openDeleteDialog } from './delete-dialog.js';
import { createChatsButton, createDrawer } from './drawer.js';
import { el } from './dom.js';
import { createList } from './list.js';
import { notSentNotice, retireNotice, startFailed, type NotSentFailure } from './not-sent.js';
import {
  createHead,
  createStorage,
  licencesNotice,
  notRunningNotice,
  quietReplyNotice,
  startFailedNotice,
  quietNote,
  signedOutNotice,
  type Chip,
  type QuietNote,
} from './page-views.js';
import { watchRoom } from './room.js';
import type { Message, PutBack, Session, View, Waiting } from './shapes.js';
import { textOf } from './shapes.js';
import { sourcesRow } from './sources-row.js';
import { browserEnv, createChatState, type ChatState, type Snapshot } from './state.js';
import { startingBlock } from './starting.js';
import { createThread } from './thread.js';
import { createCapabilities } from './capabilities.js';

/** The code a host's refusal has when the person's session ended, on any call. */
const SIGNED_OUT = 'unauthenticated';
/**
 * A shared person's user on a shared server: `c` and 31 lower-case hexadecimal characters. It is the daemon's own rule for whose
 * a user is (`isSharedUser` of src/shared/shared-user.ts, which a page may not import; `tests/unit/app-chat-page.dom.test.ts`
 * holds the two equal), and the owner's user is never of this form: the daemon refuses one. Accepts
 * "c0123456789abcdef0123456789abcde"; rejects thirty or thirty-two characters after the c, and an upper-case digit.
 * Tester: https://regex101.com/?regex=%5Ec%5B0-9a-f%5D%7B31%7D%24&testString=c0123456789abcdef0123456789abcde
 */
const SHARED_USER = /^c[0-9a-f]{31}$/u;

/** A chat's id as the page makes one for a new chat: a label the daemon accepts. */
const ID_BYTES = 12;
const HEX = 16;
const HEX_WIDTH = 2;
/** A minute, for the list's times. */
const MINUTE_MS = 60_000;
/** How near the end of the thread the person must be for it to follow what arrives, and how near the top for older messages. */
const NEAR_END_PX = 24;
const AT_TOP_PX = 8;
/** How long after a hand moved the log (the wheel, a touch, a key, a press on its bar, the focus) a scroll is still taken for the hand's. */
const HAND_MS = 600;
/** How long after a press the focus it gave is the press's, which moves nothing: a mouse focuses what it presses. */
const PRESS_MS = 250;
/** What a hand does on the log itself, whatever it is over. */
const HAND_EVENTS = ['wheel', 'touchmove'] as const;
/** The presses that are on the log's own bar and not on what is in it. */
const PRESS_EVENTS = ['pointerdown', 'mousedown'] as const;
/** The keys that scroll a page that has the focus, or move the focus to what is off screen: Tab is heard as the focus it moves. */
const SCROLL_KEYS: ReadonlySet<string> = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

/** A chat's id for a chat that has none yet: `c-` and 24 hex digits, a label of the daemon's own rule. */
function newChatId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ID_BYTES));
  return `c-${Array.from(bytes, (byte) => byte.toString(HEX).padStart(HEX_WIDTH, '0')).join('')}`;
}

/** The words of a failure, when a host's refusal or an error says one. */
const whyOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether a refusal of the host is the end of the person's session. */
const endsSession = (done: Done<object>): boolean =>
  !done.ok && 'failure' in done && done.failure !== undefined && done.failure.code === SIGNED_OUT;

/**
 * What a prompt not sent for `reason` says of a team that is not up (`refusal` of the page): nothing when the team is up, or
 * when the answer was lost (`unconfirmed`), the session ended or the send cannot be tried again (`unsent`); that its start
 * failed, or only that this prompt was refused.
 */
function refusedWhileDown(
  reason: NotSentReason | 'unconfirmed',
  snapshot: Snapshot,
  unsent: boolean,
): 'failed' | 'refused' | undefined {
  if (reason === 'unconfirmed' || unsent || snapshot.team === 'up') return undefined;
  return startFailed(reason) ? 'failed' : 'refused';
}

/** A failed send as the page keeps it: its notice, and what it takes to take the notice away when it is no more true. */
interface Notice {
  readonly element: HTMLElement;
  readonly text: string;
  /** The chat the send was made to: a chat that has no id yet has one the page made. */
  readonly thread: string;
  /**
   * The chat whose view shows the notice, and whose box the words went back to: none for a chat the page has not seen made, whose
   * views are the new chat's. A lost answer's notice moves to its chat's view when the chat is known.
   */
  boxChat: string | undefined;
  readonly key: string;
  /** The answer was lost: the words are in the notice alone, and the message may have arrived. */
  readonly lost: boolean;
  /** The notice says that the session ended (and so says it for the page). */
  readonly signedOut: boolean;
  /** The number of the put-back whose words are in the box, when they were put back. */
  back: number | undefined;
  /** The newest saved message of the chat when the words were sent: a user message after it with the words is them. */
  readonly baseSeq: number;
  /** The notice is of a prompt the daemon held and did not send, not of a send of this page. */
  readonly adopted: boolean;
  /** The send was refused for the licences: once they are agreed to, the page sends it again by itself. */
  readonly licences: boolean;
  /** Try again, as its button does it: the words go out a second time under the key they had. */
  readonly retry: () => void;
}

/** How the page is mounted: whether it starts the team on opening (it does; a test of another behaviour may leave it out). */
export interface ChatPageOptions {
  readonly startOnOpening: boolean;
}

/** The Chat page with `options`; {@link mount}, the page the hosts mount, starts the team on opening. */
export const mountChat =
  (options: ChatPageOptions): Mount =>
  (element, host) => {
    const doc = element.ownerDocument;
    const win = doc.defaultView;
    if (win === null) throw new Error('the Chat page needs the document of a window');
    element.classList.add('asha-app');

    // ---- what the page knows besides the state ---------------------------------------------------------------------------
    let closed = false;
    let ready = false;
    let rendering = false;
    let again = false;
    /** Reads of the flags that a closure sets, after a call or an await, which a reader of the flow would take for what they were. */
    const gone = (): boolean => closed;
    const wantsAgain = (): boolean => again && !closed;
    /** The latest run read: the roster's model, the prompts the daemon holds. None until one was read. */
    let run: RunState | undefined;
    /** The session ended: the last run read, or a launch, said so. */
    let signedOutByHost = false;
    /** The latest step of a start that a send began, shown under the waiting words (O6); none when no start is running. */
    let startStep: LaunchStep | undefined;
    /** A launch (Show my chats, or the page's own start on opening) is running. */
    let launching = false;
    /**
     * The page has started the team on opening (the owner, 2026-12-19: "any time I click on the Chat application just as with
     * any application and it is not running, it should start automatically on the server"): once, at the first read of the run
     * that says the team is stopped, for a host that may start it. A team that stops later while the page is open is not
     * started again by itself.
     */
    let autoStarted = false;
    /** A start that failed, with its cause and Start Chat (R282); none while nothing failed or a start runs. */
    let startProblem: HTMLElement | undefined;
    /**
     * What the last refusal says of the team that is not up, from a send of this page, a prompt an earlier page sent, or a launch:
     * `failed` when its start did not come about (the head says Could not start), `refused` when it says why nothing was sent and
     * says nothing of the start (the website's switch is off, too many prompts wait, the start was stopped: the head says Not
     * running); none when nothing was refused, a lost answer, a session's end and a send that cannot be tried again included.
     * Either way the refusal's own notice is the one that says what to do, and the notice that the team is not running is not
     * drawn beside it (one cause, one notice).
     */
    let refusal: 'failed' | 'refused' | undefined;
    let collapsed = false;
    let drawerOpen = false;
    let stoppingTeam = false;
    // The scroll: whether the thread follows its end, whether it is to be taken there at the next frame, whether older messages
    // are being read, and whether reading them brought nothing (so that a thread that is too short asks no more).
    let following = true;
    let wantsEnd = true;
    let olderBusy = false;
    let fillBlocked = false;
    /** The notes of the page's own: a launch that failed, a stop that was refused, an agreement that was not saved. */
    const own = new Map<string, string>();
    /** The words of a problem the state holds that another place said already (a rename the list says, a delete the dialog says). */
    const told = new Map<string, string>();
    const quiet = new Map<string, QuietNote>();
    const notices: Notice[] = [];
    /** Every key a send of this page was made under: the daemon's prompt of such a key is the page's, said by its notice. */
    const sentKeys = new Set<string>();
    /** The keys of the sends of this page whose `say` has not answered yet. */
    const inFlight = new Set<string>();
    /** The ids this page gave to the new chats it began, and those of them a send made: the server has them, the list may not say so yet. */
    const made = new Set<string>();
    const created = new Set<string>();
    /** The keys of the daemon's prompts the page drew a notice for. */
    const adoptedKeys = new Set<string>();
    /** The key each send was made under, by chat and text: `sendFailed` needs it when the sender answers. */
    const keyOf = new Map<string, string>();
    let nextKey: string | undefined;
    let backCount = 0;
    let putBack: PutBack | undefined;
    let licences: HTMLElement | undefined;
    let dialog: { close(): void } | undefined;
    let dialogChat: string | undefined;
    const deleting = new Set<string>();
    let shownOpen: string | undefined;
    let licencesFor: AgreementOffer | undefined;

    // ---- the frame ---------------------------------------------------------------------------------------------------------
    const consoleElement = el(doc, 'div', 'c-console');
    const body = el(doc, 'div', 'c-body');
    const listRoot = el(doc, 'aside');
    const panel = el(doc, 'section', 'c-panel c-panel--chat');
    panel.setAttribute('aria-label', 'Conversation');
    const scroller = el(doc, 'div', 'c-chat__scroll');
    const threadRoot = el(doc, 'div');
    const notesRoot = el(doc, 'div', 'c-thread');
    scroller.append(threadRoot, notesRoot);
    const composerRoot = el(doc, 'div');
    const chatsButton = createChatsButton(doc, () => {
      drawerOpen = true;
      render();
    });
    const head = createHead(doc, chatsButton);
    panel.append(head.root, scroller, composerRoot);
    body.append(listRoot, panel);
    consoleElement.append(body);
    element.append(consoleElement);

    // Start Chat beside it for a host that may start the team (R282, R284); `showChats` is declared below, called at the press.
    const notRunning = notRunningNotice(
      doc,
      host.capabilities.includes('run.launch')
        ? () => {
            showChats();
          }
        : undefined,
    );
    /** Open the page again (R282): a reload, which the host opens signed in again, or asks the person to sign in. */
    const reopenPage = (): void => {
      win.location.reload();
    };
    const signedOutElement = signedOutNotice(doc, reopenPage);
    /** Stop of the box, and of the notice that the reply has said nothing for a minute: once, for a reply that is not stopping. */
    const stopReply = (): void => {
      const snapshot = state.snapshot();
      if (snapshot.answering && !snapshot.stopping) void state.stop();
    };
    const quietReply = quietReplyNotice(doc, stopReply);

    // What Chat can do here (docs/plans/chat.md, "Capabilities"): a pill in the header for each capability that is off, the
    // settings it opens, and the fix a card of a call not made carries, all drawn from the server's description. Restart
    // Chat stops the team and starts it again, so that it is launched with what was set up.
    const capabilities = createCapabilities(doc, consoleElement, host, {
      restart: () => {
        restartTeam();
      },
      focusWhenGone: () => boxElement(),
    });
    // Beside the heading, never in it: the heading's name is "Chat" and the chip's word alone, which a reader is told.
    head.root.append(capabilities.pills);

    /** The box's own textarea: where focus goes when what had it is gone. */
    const boxElement = (): HTMLTextAreaElement => {
      const found = composerRoot.querySelector<HTMLTextAreaElement>('textarea');
      if (found === null) throw new Error('the composer has no box');
      return found;
    };

    // ---- the run, as the page reads it -------------------------------------------------------------------------------
    /** What a read of the run, or a launch, said: the run (its model, its prompts) or that the session ended. */
    const noteDone = (done: Done<object>): void => {
      if (closed) return;
      if (done.ok) {
        if ('run' in done) {
          const next = done.run as RunState;
          // A launch's run names no prompts (only a read of the run does): the prompts the page knows stay until the next
          // read, so that a prompt not sent is not taken for gone the moment a start answers (the browser case 5b, 2026-12-19).
          run = next.prompts === undefined && run?.prompts !== undefined ? { ...next, prompts: run.prompts } : next;
          signedOutByHost = false;
        }
        return;
      }
      if (endsSession(done)) signedOutByHost = true;
    };
    const stateHost = {
      user: host.user,
      watch: (listener: Parameters<ApplicationHost['watch']>[0]): (() => void) => host.watch(listener),
      run: async (): Promise<Done<{ readonly run: RunState }>> => {
        const done = await host.run();
        noteDone(done);
        render();
        return done;
      },
    };

    // ---- the state and the client ------------------------------------------------------------------------------------
    const state: ChatState = createChatState(createChatClient(host), stateHost, browserEnv(win));

    // ---- sending ------------------------------------------------------------------------------------------------------
    /** `say` of the host, after the state is told: the words are in the thread in the same tick the host has them. */
    const sayHost: Pick<ApplicationHost, 'say'> = {
      say: (text, attached, options) => {
        const thread = options?.thread;
        const key = options?.key;
        if (thread !== undefined && key !== undefined) {
          sentKeys.add(key);
          inFlight.add(key);
          keyOf.set(JSON.stringify([thread, text]), key);
          state.sending({ chat: thread, key, text, ...(made.has(thread) ? { fresh: true as const } : {}) });
        }
        const answer = host.say(text, attached, withTimeZone(host, options));
        if (key !== undefined) {
          const answered = (): void => {
            inFlight.delete(key);
          };
          void answer.then(answered, answered);
        }
        return answer;
      },
    };

    const onStart = (step: LaunchStep): void => {
      if (closed) return;
      const first = startStep === undefined;
      startStep = step;
      // The team is starting: what it holds and whether it is up are asked once, at the first step (R182).
      if (first) void state.refresh();
      render();
    };

    const sender = createSender(
      sayHost,
      () => state.snapshot().openId,
      () => {
        const key = nextKey ?? newMessageKey();
        nextKey = undefined;
        return key;
      },
      onStart,
    );

    const removeNotice = (notice: Notice): void => {
      const at = notices.indexOf(notice);
      if (at >= 0) notices.splice(at, 1);
      retireNotice(notice.element);
      notice.element.remove();
    };

    /**
     * A lost answer's notice that goes for good: its message arrived, the person let it go, or its chat is gone. The sender
     * forgets the key it kept for the words, so that the same words sent again are a new message: the daemon saves nothing for
     * a key it has, and a message sent under the key of one that arrived would never be seen. (A notice that is taken away
     * for another, or by Try again, keeps its key: the message may not have arrived.)
     */
    const letGo = (notice: Notice): void => {
      if (notice.lost) {
        sender.forget(notice.thread, notice.text);
        keyOf.delete(JSON.stringify([notice.thread, notice.text]));
      }
      removeNotice(notice);
    };

    /**
     * Whether a saved message of the open chat is the words of `notice`, and so the message arrived: a message of the person's
     * with the same words (trimmed, as the daemon saves them) that is numbered above everything the chat held at the press. A
     * message of the same words from before the press is no sign of it, however the chat was read. The one way this can take
     * another message for the send's is the person's own, with the same words, sent in the same chat from another window in
     * the moments before the press that the row had not yet counted; the words are then in the chat, saved, and nothing is lost.
     */
    const arrived = (notice: Notice, snapshot: Snapshot): boolean => {
      if (notice.boxChat === undefined || snapshot.openId !== notice.thread) return false;
      return snapshot.messages.some(
        (message) =>
          message.role === 'user' &&
          message.seq > notice.baseSeq &&
          textOf(message.parts).trim() === notice.text.trim(),
      );
    };

    /**
     * Once the licences are agreed to: every send refused for them goes again by itself, under the key it had; with none, the
     * team is started (docs/plans/chat.md, "First run on the website": the held prompt then goes out).
     */
    const afterAgreed = (): void => {
      const refused = notices.filter((notice) => notice.licences);
      if (refused.length === 0) {
        showChats();
        return;
      }
      refused.forEach((notice) => {
        notice.retry();
      });
    };

    /**
     * The page's agreement dialog; for a host that cannot take the agreement from a page, the words of the licences with the
     * fix (R282): the owner is given the command that opens Chat at the machine, a shared person told that the owner agrees.
     */
    const offerAgreement = (offer: AgreementOffer): void => {
      if (closed) return;
      if (!host.capabilities.includes('licences.agree')) {
        licencesFor = offer;
        licences?.remove();
        licences = licencesNotice(doc, offer, ownerSession() ? 'owner' : 'shared', () => {
          licences?.remove();
          licences = undefined;
          licencesFor = undefined;
          afterAgreed();
        });
        render();
        return;
      }
      closeDialog();
      dialog = openAgreementDialog(consoleElement, offer, {
        agree: (agreed) => {
          dialog = undefined;
          composer.focus();
          void host.agree(agreed).then(
            (done) => {
              if (closed) return;
              noteDone(done);
              if (done.ok) {
                own.set('agree', '');
                afterAgreed();
              } else startFailed(`The agreement could not be saved (${done.detail}).`);
              composer.focus();
              render();
            },
            (error: unknown) => {
              if (closed) return;
              startFailed(`The agreement could not be saved (${whyOf(error)}).`);
              render();
            },
          );
        },
        focusWhenGone: boxElement,
      });
    };

    /** Read the agreement of a notice: its agreement, or, for one that carried none, a start that asks for it again. */
    const agreeFor = (offer: AgreementOffer | undefined): void => {
      if (offer === undefined) showChats();
      else offerAgreement(offer);
    };

    /**
     * Whether this is the owner's session, the one that may stop the team, which stops it for every person who uses the server
     * (leftover 41). The host's capabilities do not say: the relay states the owner and a shared person the same ones. The user
     * the host gives the page does, by the daemon's own rule ({@link SHARED_USER}). A host that has given none cannot be known to
     * be the owner's, and is not taken for it.
     */
    const ownerSession = (): boolean => host.user !== '' && !SHARED_USER.test(host.user);

    /** Stops the team (Stop Chat of a notice), once at a time. */
    const stopTeam = (): void => {
      if (stoppingTeam || closed) return;
      stoppingTeam = true;
      own.set('stop', '');
      void host.stop().then(
        (done) => {
          stoppingTeam = false;
          if (closed) return;
          noteDone(done);
          if (!done.ok) own.set('stop', `The team could not be stopped (${done.detail})`);
          void state.refresh();
          render();
        },
        (error: unknown) => {
          stoppingTeam = false;
          if (closed) return;
          own.set('stop', `The team could not be stopped (${whyOf(error)})`);
          render();
        },
      );
    };

    /** Restart Chat for web search: the owner's stop, then the start, as Stop Chat and Start Chat do one after the other. */
    const restartTeam = (): void => {
      if (closed) return;
      void host.stop().then(
        (stopped) => {
          if (closed) return;
          noteDone(stopped);
          if (stopped.ok) {
            showChats();
            return;
          }
          own.set('stop', `The team could not be stopped (${stopped.detail})`);
          render();
        },
        (error: unknown) => {
          if (closed) return;
          own.set('stop', `The team could not be stopped (${whyOf(error)})`);
          render();
        },
      );
    };

    /** Whether the list shows a chat. (The list of a team that is not running is empty, and says nothing of chats.) */
    const listed = (thread: string): boolean => state.snapshot().sessions.some((session) => session.id === thread);

    /**
     * Whether a chat exists as far as the page can tell: every chat but one this page began and has not seen made, which is in
     * the list or was made by a send that went.
     */
    const known = (thread: string): boolean => !made.has(thread) || created.has(thread) || listed(thread);

    /**
     * The newest message a chat had when a send was pressed: the number of the latest message the page holds of it, or what its
     * row counts, whichever is greater. A chat's messages are numbered one after the other from 1 and none is ever taken away
     * (a chat goes whole), so the row counts as many as the greatest number, and a message numbered above this one was saved
     * after the press. A chat the page has not seen has none (0): what it holds, it holds from the send.
     */
    const baseOf = (thread: string, snapshot: Snapshot): number => {
      const row = snapshot.sessions.find((session) => session.id === thread);
      const loaded = snapshot.openId === thread ? snapshot.messages.map((message) => message.seq) : [];
      return Math.max(0, row?.messages ?? 0, ...loaded);
    };

    /** Draws the notice of a send that did not go, in the view of its chat, and puts its words back unless they may have arrived. */
    const drawFailure = (
      text: string,
      failure: NotSentFailure & { readonly thread: string },
      over: { readonly key: string; readonly baseSeq: number; readonly adopted: boolean },
    ): Notice => {
      const lost = failure.reason === 'unconfirmed';
      // A prompt of an earlier page belongs to its chat when the list shows it, and else to the new chat's view (its chat may
      // never have been made: a start that failed); a send of this page, to its chat once the chat is known.
      const home = over.adopted ? listed(failure.thread) : known(failure.thread);
      const boxChat = home ? failure.thread : undefined;
      // A newer notice for the same chat and the same lost words stands in the place of the older: one place to try again from.
      if (lost)
        notices
          .filter((older) => older.lost && older.boxChat === boxChat && older.text === text)
          .forEach((older) => {
            removeNotice(older);
          });
      const back = lost ? undefined : ++backCount;
      const record: { current?: Notice } = {};
      const tryAgain = (words: string, thread?: string): void => {
        const own_ = record.current;
        if (own_ !== undefined) removeNotice(own_);
        if (own_?.back !== undefined) {
          putBack = {
            ...(own_.boxChat === undefined ? {} : { chat: own_.boxChat }),
            text: words,
            n: ++backCount,
            take: true,
          };
          paintComposer(state.snapshot());
        }
        nextKey = own_?.adopted === true ? own_.key : undefined;
        // A chat of an earlier page that the list does not show is, for this page, a chat it begins.
        if (own_?.adopted === true && own_.boxChat === undefined) made.add(thread ?? failure.thread);
        deliver(words, thread ?? failure.thread, own_?.lost === true ? own_.baseSeq : undefined);
        nextKey = undefined;
        composer.focus();
      };
      // Read the agreement: the one the refusal carried; for an earlier page's prompt, which carries none, the owner's start
      // asks for it again (a shared person is told to ask the owner, and Try again).
      const agreeable = failure.offer !== undefined || (ownerSession() && host.capabilities.includes('run.launch'));
      const element = notSentNotice(doc, text, failure, {
        tryAgain,
        ...(failure.reason === 'licences' && agreeable ? { agree: agreeFor } : {}),
        ...(host.capabilities.includes('run.launch') && ownerSession() ? { stopTeam } : {}),
        owner: ownerSession(),
        reopen: reopenPage,
        // Dismiss lets a lost answer's words go: by the person's choice, the one way they are not kept (the notice says so).
        dismiss: () => {
          const own_ = record.current;
          if (own_ !== undefined) letGo(own_);
          composer.focus();
          render();
        },
      });
      const notice: Notice = {
        element,
        text,
        thread: failure.thread,
        boxChat,
        key: over.key,
        lost,
        signedOut: failure.reopen === true,
        back,
        baseSeq: over.baseSeq,
        adopted: over.adopted,
        licences: failure.reason === 'licences',
        retry: () => {
          if (!notices.includes(notice)) return;
          retireNotice(element);
          tryAgain(text, failure.thread);
        },
      };
      record.current = notice;
      notices.push(notice);
      if (back !== undefined) putBack = { ...(boxChat === undefined ? {} : { chat: boxChat }), text, n: back };
      return notice;
    };

    /** What the sender answered: the state told, the words put back or kept in their notice, the run read again. */
    const afterSend = (text: string, thread: string, baseSeq: number, result: SendResult): void => {
      if (closed || result.joined === true) return;
      const key = keyOf.get(JSON.stringify([thread, text])) ?? '';
      void state.refresh();
      if (result.sent) {
        created.add(thread);
        startStep = undefined;
        notices
          .filter((notice) => notice.lost && notice.thread === thread && notice.text === text)
          .forEach(removeNotice);
        render();
        return;
      }
      state.sendFailed(key);
      startStep = undefined;
      const snapshot = state.snapshot();
      const { reason, detail, offer, reopen, final } = result;
      // A start that failed is shown as such when the team is not up; a lost answer, a session's end and a send that cannot be
      // tried again say nothing of the start.
      refusal = refusedWhileDown(reason, snapshot, reopen === true || final === true);
      const notice = drawFailure(
        text,
        {
          reason,
          thread,
          ...(detail === undefined ? {} : { detail }),
          ...(offer === undefined ? {} : { offer }),
          ...(reopen === undefined ? {} : { reopen }),
          ...(final === undefined ? {} : { final }),
        },
        { key, baseSeq, adopted: false },
      );
      // A chat the page has not seen made is not where the person is looking: the new chat's view is, with its box and its notice.
      if (notice.boxChat === undefined && state.snapshot().openId === thread) state.open(undefined);
      render();
    };

    /** One send of `text` to `thread`: the sender makes it once, under a key it keeps while the message is not known to have gone. */
    const deliver = (text: string, thread: string, carriedBase?: number): void => {
      refusal = undefined;
      startProblem?.remove();
      startProblem = undefined;
      // A send is a request to see the end of the chat: the person's words and the reply to them are there.
      following = true;
      wantsEnd = true;
      const baseSeq = carriedBase ?? baseOf(thread, state.snapshot());
      void sender(text, thread).then(
        (result) => {
          afterSend(text, thread, baseSeq, result);
        },
        (error: unknown) => {
          if (closed) return;
          own.set('send', `Your message could not be sent (${whyOf(error)})`);
          render();
        },
      );
    };

    // ---- the daemon's own prompts that did not go --------------------------------------------------------------------
    /**
     * A prompt the daemon holds as not sent, that this page did not send (an earlier page did): it is drawn as the notice of a
     * send that did not go, its words put back, and Try again sends it again under its own key. It needs no chat read: it is a
     * fact of the run, and its chat may not exist (a start that failed made none). It is in its chat's view when the list shows
     * the chat, and in the new chat's view when it does not.
     */
    const adoptPrompts = (): void => {
      const prompts: readonly HeldPrompt[] = run?.prompts ?? [];
      const keys = new Set(prompts.map((prompt) => prompt.key));
      notices
        .filter((notice) => notice.adopted && !keys.has(notice.key))
        .forEach((notice) => {
          removeNotice(notice);
        });
      prompts
        .filter((prompt) => prompt.state === 'not_sent' && prompt.thread !== undefined)
        .filter((prompt) => !sentKeys.has(prompt.key) && !adoptedKeys.has(prompt.key))
        .forEach((prompt) => {
          adoptedKeys.add(prompt.key);
          if (prompt.thread === undefined) return;
          drawFailure(
            prompt.text,
            {
              reason: prompt.reason ?? 'failed',
              thread: prompt.thread,
              ...(prompt.detail === undefined ? {} : { detail: prompt.detail }),
            },
            { key: prompt.key, baseSeq: 0, adopted: true },
          );
          // As for a send of this page that was refused: one cause, said by the refusal's own notice (what the person can do, Try
          // again), and not again by a notice that the team is not running. The chip says Could not start only for a start that
          // failed (leftover 37): a prompt the website's switch turned away, or a start that was stopped, left the team as it was.
          refusal = refusedWhileDown(prompt.reason ?? 'failed', state.snapshot(), false);
        });
    };

    /**
     * One item of the state's waiting messages as the thread draws it. A prompt the daemon holds as not sent for a key this
     * page sent, or drew a notice for, is said by that notice, and the thread does not say it again; but while a Try again of
     * it is open, the notice is gone and the words are on their way, so they wait in the thread.
     */
    const waitingOf = (item: Waiting): Waiting[] => {
      const said =
        item.state === 'not_sent' &&
        item.refusal === undefined &&
        (sentKeys.has(item.key) || adoptedKeys.has(item.key));
      if (!said) return [item];
      return inFlight.has(item.key) ? [{ key: item.key, text: item.text, state: 'held' }] : [];
    };

    /**
     * The prompts the daemon holds for the team to start that belong to no chat the list shows, in the new chat's view: what a
     * reload in the middle of a first message's start leaves, which a person must see waiting. A prompt of a chat the list shows
     * is that chat's (the state shows it there), and one this page sent is its chat's too.
     */
    const strangerPrompts = (snapshot: Snapshot): HeldPrompt[] =>
      snapshot.openId !== undefined
        ? []
        : (run?.prompts ?? []).filter(
            (prompt) =>
              prompt.state === 'held' &&
              prompt.thread !== undefined &&
              !sentKeys.has(prompt.key) &&
              !listed(prompt.thread),
          );
    const strangersHeld = (snapshot: Snapshot): Waiting[] =>
      strangerPrompts(snapshot).map((prompt) => ({ key: prompt.key, text: prompt.text, state: 'held' }));

    /**
     * A reload in the middle of a start (leftover 42, R252): the prompts the daemon holds for it are in the new chat's view, and
     * the page takes the person to their chat when the list shows it, which it does once the team is up and the prompt is
     * posted, so that their words and the reply come where they were looking and not into a greeting that the chat has to be
     * opened from the list to leave. Only at the page's first sight of the run, and only when that says the team is not up (a
     * team that is up lists its chats, and a prompt it holds is posted at once); for the prompts of one chat (two chats' are not
     * told apart, and both stay in the new chat's view); and never over what the person has done since: a chat they opened, a
     * message they sent, words they are writing. It happens once.
     */
    let metRun = false;
    let landingFor: string | undefined;
    const landIfDue = (): void => {
      const snapshot = state.snapshot();
      if (run === undefined) return;
      if (!metRun) {
        metRun = true;
        const chats = [...new Set(strangerPrompts(snapshot).map((prompt) => prompt.thread))];
        if (!run.up && chats.length === 1) landingFor = chats[0];
        return;
      }
      if (landingFor === undefined) return;
      const chat = landingFor;
      if (snapshot.openId !== undefined) landingFor = undefined;
      else if (listed(chat)) {
        landingFor = undefined;
        if (boxElement().value === '') state.open(chat);
      }
    };

    /** The team is being started for a prompt that waits: one in the view, or one the daemon holds that this page did not send. */
    const holdsPrompt = (snapshot: Snapshot): boolean =>
      snapshot.team === 'stopped' &&
      (snapshot.waiting.some((waiting) => waiting.state === 'held') ||
        (run?.prompts ?? []).some((prompt) => prompt.state === 'held' && !sentKeys.has(prompt.key)));

    /**
     * The team is starting as far as the person should be told: a step was reported, a launch runs, or a prompt waits for it; or
     * the prompt was posted (the step is over) and the page has not yet read that the team is up, with the reply it is to write
     * still to come. Until the run is read the page says Starting, not Not running, and Running when it has read it.
     */
    const startingNow = (snapshot: Snapshot): boolean =>
      startStep !== undefined ||
      launching ||
      holdsPrompt(snapshot) ||
      (snapshot.team === 'stopped' && snapshot.answering);

    // ---- the parts ----------------------------------------------------------------------------------------------------

    /** A start that failed, said with its cause and Start Chat (R282), in place of any earlier one. */
    function startFailed(detail: string): void {
      refusal = 'failed';
      startProblem?.remove();
      startProblem = startFailedNotice(doc, detail, () => {
        showChats();
      });
    }

    /**
     * Starts the team (Show my chats, Start Chat, the page's own start on opening, a start after the agreement), once at a time,
     * and shows its steps. A refusal for the licences shows the agreement first.
     */
    function showChats(): void {
      if (launching || closed) return;
      launching = true;
      refusal = undefined;
      startProblem?.remove();
      startProblem = undefined;
      startStep = undefined;
      render();
      void host
        .launch((step) => {
          onStart(step);
        })
        .then(
          (done) => {
            launching = false;
            startStep = undefined;
            if (closed) return;
            noteDone(done);
            // A start reads what the team can now do: the pills say so.
            void capabilities.refresh();
            if (!done.ok && done.reason === 'licences') offerAgreement(done.offer);
            else if (!done.ok && endsSession(done)) refusal = undefined;
            else if (!done.ok) startFailed(done.detail);
            void state.refresh();
            render();
          },
          (error: unknown) => {
            launching = false;
            startStep = undefined;
            if (closed) return;
            startFailed(whyOf(error));
            render();
          },
        );
    }

    /** A chat that was deleted takes its notices with it: the words of a lost answer of a chat that is gone are nowhere to go. */
    const forget = (id: string): void => {
      if (listed(id)) return;
      notices.filter((notice) => notice.thread === id || notice.boxChat === id).forEach(letGo);
    };

    /** A delete: asked in the dialog, then done by the state. A chat that is writing is stopped first, in the dialog. */
    const askDelete = (id: string): void => {
      const session = state.snapshot().sessions.find((candidate) => candidate.id === id);
      if (session === undefined || deleting.has(id) || closed) return;
      closeDialog();
      dialogChat = id;
      dialog = openDeleteDialog(
        consoleElement,
        { id, title: session.title, answering: session.answering },
        {
          confirm: () => {
            dialog = undefined;
            dialogChat = undefined;
            deleting.add(id);
            void state.remove(id).finally(() => {
              deleting.delete(id);
              if (closed) return;
              forget(id);
              render();
            });
          },
          stopFirst: async () => {
            deleting.add(id);
            try {
              await state.remove(id);
              const after = state.snapshot();
              // `remove` never rejects: a chat still there is a delete that failed, and its words are for the dialog to say.
              if (!closed && after.sessions.some((candidate) => candidate.id === id)) {
                const problem = after.problems.find((candidate) => candidate.about === 'action');
                if (problem !== undefined) told.set('action', problem.text);
                throw new Error(problem?.text ?? 'the chat is still there');
              }
              if (!closed) forget(id);
            } finally {
              deleting.delete(id);
              if (!closed) render();
            }
          },
          focusWhenGone: boxElement,
        },
      );
    };

    function closeDialog(): void {
      const open = dialog;
      dialog = undefined;
      dialogChat = undefined;
      open?.close();
    }

    const drawer: View<{ room: 'wide' | 'mid' | 'narrow'; open: boolean }> = createDrawer(
      { page: element, frame: consoleElement, panel: listRoot, chat: panel, opener: chatsButton },
      { room: 'wide', open: false },
      () => {
        drawerOpen = false;
        render();
      },
    );
    const roomWatch = watchRoom(consoleElement, () => {
      render();
    });

    const list = createList(
      listRoot,
      {
        sessions: [],
        collapsed,
        room: roomWatch.room(),
        drawerOpen,
      },
      {
        open: (id) => {
          state.open(id);
        },
        newChat: () => {
          state.open(undefined);
        },
        rename: async (id, title) => {
          const ok = await state.rename(id, title);
          if (!ok && !closed) {
            const problem = state.snapshot().problems.find((candidate) => candidate.about === 'action');
            if (problem !== undefined) told.set('action', problem.text);
            render();
          }
          return ok;
        },
        remove: askDelete,
        collapse: (on) => {
          collapsed = on;
          render();
        },
        showChats,
        closeDrawer: () => {
          drawerOpen = false;
          render();
        },
      },
    );

    const thread = createThread(
      threadRoot,
      { messages: [], waiting: [], olderLeftOut: false },
      {
        search: (d, s, running) => searchCard(d, s, running, (at, module) => capabilities.offAction(at, module)),
        read: (d, r, running) => readCard(d, r, running, (at, module) => capabilities.offAction(at, module)),
        reading: readingCard,
        sources: sourcesRow,
        starting: startingBlock,
      },
    );

    const composer: Composer = createComposer(
      composerRoot,
      { busy: false },
      {
        send: (text, chat) => {
          if (closed) return;
          if (chat === undefined) {
            const id = newChatId();
            made.add(id);
            composer.named(id);
            deliver(text, id);
          } else deliver(text, chat);
        },
        stop: stopReply,
        retire: (n) => {
          notices.filter((notice) => notice.back === n).forEach(removeNotice);
          render();
        },
      },
    );
    const inner = composerRoot.querySelector('.c-composer__inner');
    if (inner === null) throw new Error('the composer has no column to put the storage notice in');
    const storage = createStorage(inner as HTMLElement);

    // ---- the scroll ---------------------------------------------------------------------------------------------------
    /** Where the log stood, and how tall the thread was, at the last scroll event or at the page's own last scroll. */
    let lastTop = 0;
    let lastHeight: number | undefined;
    const noteScroll = (): void => {
      lastTop = scroller.scrollTop;
      lastHeight = scroller.scrollHeight;
    };
    const loadOlder = async (): Promise<void> => {
      if (closed || olderBusy || !state.snapshot().hasOlder) return;
      olderBusy = true;
      const height = scroller.scrollHeight;
      const top = scroller.scrollTop;
      const before = state.snapshot().messages.length;
      try {
        await state.older();
      } finally {
        olderBusy = false;
      }
      if (gone()) return;
      // The reading place stays where it was: what was added above pushes the old top down by its own height.
      scroller.scrollTop = top + (scroller.scrollHeight - height);
      noteScroll();
      if (state.snapshot().messages.length <= before) fillBlocked = true;
    };
    /** When a hand last moved the log, and when a press last was (the focus a press gives is not a hand). */
    let handAt = -Infinity;
    let pressAt = -Infinity;
    const onHand = (): void => {
      handAt = Date.now();
    };
    // A press counts when it is on the log's own bar (the target is the log's scroller, not what is in it: a card's button, a
    // notice's Try again, a link); a key when it scrolls and the person is not writing; the focus moving into the log (Tab to a link,
    // a screen reader's cursor) when no press gave it. The presses are heard on the console and the keys on the document, both in
    // the capture phase: a key starts wherever the focus was, even on the body, and no handler of the page's own can hide it.
    const onPress = (event: Event): void => {
      pressAt = Date.now();
      if (event.target === scroller) onHand();
    };
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const writing = target !== null && ['TEXTAREA', 'INPUT', 'SELECT'].includes(target.tagName);
      const pressing = target !== null && ['BUTTON', 'A', 'SUMMARY'].includes(target.tagName);
      // Space scrolls a page and activates a button or a link: it is the hand's only when it is on neither.
      if (SCROLL_KEYS.has(event.key) && !writing && !(event.key === ' ' && pressing)) onHand();
    };
    const onFocus = (): void => {
      if (Date.now() - pressAt > PRESS_MS) onHand();
    };
    HAND_EVENTS.forEach((type) => {
      scroller.addEventListener(type, onHand, { passive: true });
    });
    PRESS_EVENTS.forEach((type) => {
      consoleElement.addEventListener(type, onPress, true);
    });
    doc.addEventListener('keydown', onKey, true);
    scroller.addEventListener('focusin', onFocus);
    const onScroll = (): void => {
      if (closed) return;
      const top = scroller.scrollTop;
      // A browser tells of a scroll a frame after it was made, and the thread may have grown or shrunk since: the page's own scroll
      // to the end heard after it grew finds the log short of the new end, and a log the browser moved when the thread shrank finds
      // it short of the end the thread has again. Neither is the person's move. So the person has left the end when the log is off
      // it and a hand has just moved it; or when it has moved while the thread stood as it did at the last look. It is at the end
      // again when it is within a line.
      const changed = lastHeight !== undefined && scroller.scrollHeight !== lastHeight;
      const moved = Math.abs(top - lastTop) >= 1;
      const byHand = Date.now() - handAt <= HAND_MS;
      if (scroller.scrollHeight - top - scroller.clientHeight <= NEAR_END_PX) following = true;
      else if (moved && (byHand || !changed)) following = false;
      noteScroll();
      if (scroller.scrollTop <= AT_TOP_PX) void loadOlder();
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });

    // ---- the minute, and the frame of the scroll ---------------------------------------------------------------------
    let frame: number | undefined;
    let minute = Math.floor(Date.now() / MINUTE_MS);
    const visible = (): boolean => doc.visibilityState === 'visible';
    const tick = (): void => {
      frame = undefined;
      if (closed || !visible()) return;
      const now = Math.floor(Date.now() / MINUTE_MS);
      if (now !== minute) {
        minute = now;
        render();
      }
      if (wantsEnd && following) {
        wantsEnd = false;
        scroller.scrollTop = scroller.scrollHeight;
        noteScroll();
      }
      // A thread that does not fill its room has no top to scroll to: older messages are read until it does, or until none come.
      if (!fillBlocked && scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight) void loadOlder();
      frame = win.requestAnimationFrame(tick);
    };
    const startClock = (): void => {
      if (frame === undefined && !closed && visible()) frame = win.requestAnimationFrame(tick);
    };
    const onVisible = (): void => {
      if (closed || !visible()) return;
      void state.refresh();
      minute = Math.floor(Date.now() / MINUTE_MS);
      render();
      startClock();
    };
    doc.addEventListener('visibilitychange', onVisible);

    // ---- one render ---------------------------------------------------------------------------------------------------
    /** The words of a problem the state holds, as the page says them: not what another place said, nor a session's end twice. */
    const problemsToShow = (snapshot: Snapshot, signedOut: boolean): Map<string, string> => {
      const shown = new Map<string, string>();
      snapshot.problems.forEach((problem) => {
        if (told.get(problem.about) === problem.text) return;
        if (signedOut && (problem.about === 'team' || problem.text.includes(`(${SIGNED_OUT}:`))) return;
        shown.set(`problem:${problem.about}`, problem.text);
      });
      [...told].forEach(([about, text]) => {
        if (!snapshot.problems.some((problem) => problem.about === about && problem.text === text)) told.delete(about);
      });
      own.forEach((text, key) => {
        if (text !== '') shown.set(`own:${key}`, text);
      });
      return shown;
    };

    const syncChildren = (parent: HTMLElement, wanted: readonly HTMLElement[]): void => {
      wanted.forEach((node, index) => {
        if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null);
      });
      Array.from(parent.children)
        .filter((child) => !wanted.includes(child as HTMLElement))
        .forEach((child) => {
          child.remove();
        });
    };

    const paintComposer = (snapshot: Snapshot): void => {
      const locked = lockOf(snapshot);
      composer.update({
        // While the start holds the person's message there is no reply to stop, and nothing on this page stops the team, which is
        // the team's for everyone: Stop shows once a reply can be written. That is not while the team is starting, nor while a send
        // of this page is on its way and the team is not known to be up (the page's belief, until its first read of the run lands).
        busy: snapshot.answering && !startingNow(snapshot) && !(inFlight.size > 0 && snapshot.team !== 'up'),
        ...(snapshot.openId === undefined ? {} : { chat: snapshot.openId }),
        ...(putBack === undefined ? {} : { putBack }),
        ...(locked === undefined ? {} : { locked }),
        ...(snapshot.stopping ? { notice: 'Stopping the reply\u{2026}' } : {}),
      });
    };

    const lockOf = (snapshot: Snapshot): 'starting' | 'stopped' | undefined => {
      if (startingNow(snapshot)) return 'starting';
      return snapshot.team === 'stopped' ? 'stopped' : undefined;
    };

    /** The chip of the head: what the team is, as far as the page knows; none while that is not known. */
    const chipOf = (snapshot: Snapshot): Chip | undefined => {
      if (startingNow(snapshot)) return 'starting';
      if (snapshot.team === 'up') return 'running';
      if (refusal === 'failed') return 'error';
      return snapshot.team === 'stopped' ? 'off' : undefined;
    };

    /**
     * A notice that was in the new chat's view goes to its chat's: its words, when the box holds them as they were put back,
     * go from the new chat's box to the chat's, so that what the notice says (they are in the box below) is true where it is.
     */
    const moveHome = (notice: Notice): void => {
      const before = notice.back;
      notice.boxChat = notice.thread;
      if (before === undefined) return;
      const takeN = ++backCount;
      const putN = ++backCount;
      // The take retires the words that were put back, and the page takes away the notice of a put-back that is retired.
      notice.back = putN;
      putBack = { text: notice.text, n: takeN, take: true };
      paintComposer(state.snapshot());
      putBack = { chat: notice.thread, text: notice.text, n: putN };
      paintComposer(state.snapshot());
    };

    /** What the page learns of its notices from the snapshot: where a lost answer's notice belongs, and which have arrived. */
    const settleNotices = (snapshot: Snapshot): void => {
      // A notice of a chat that was not known moves to the chat's view once the chat is (a lost answer's, for the words are about
      // it) or once the list shows it (a prompt of an earlier page): never back.
      notices
        .filter(
          (notice) =>
            notice.boxChat === undefined &&
            (notice.adopted ? listed(notice.thread) : notice.lost && known(notice.thread)),
        )
        .forEach(moveHome);
      notices.filter((notice) => notice.lost && arrived(notice, snapshot)).forEach(letGo);
    };

    /**
     * Whether the log holds the message of the person's that a reply being written answers: the last saved message is theirs,
     * or is the reply itself (saved as `answering`, after the message it answers), or a prompt that was sent waits for it.
     */
    const asksIt = (messages: readonly Message[], waiting: readonly Waiting[]): boolean => {
      const last = messages.at(-1);
      return (
        last?.role === 'user' ||
        (last?.role === 'assistant' && last.state === 'answering') ||
        waiting.some((item) => item.state === 'held')
      );
    };

    /** The head, the list with its drawer, the thread and the composer, from the snapshot. */
    const paintViews = (snapshot: Snapshot): void => {
      const chip = chipOf(snapshot);
      const locked = lockOf(snapshot);
      const room = roomWatch.room();
      // Each change of room: the drawer first, then the list (T15, 2.3).
      drawer.update({ room, open: drawerOpen });
      list.update({
        sessions: snapshot.sessions,
        ...(snapshot.openId === undefined ? {} : { openId: snapshot.openId }),
        collapsed,
        room,
        drawerOpen,
        ...(locked === undefined ? {} : { locked }),
        // The chats are read, or are not to be: a list that has not been read is not a list with no chats.
        ...(snapshot.usage === undefined && snapshot.team !== 'stopped' ? { reading: true as const } : {}),
      });
      const model = run?.roster.find((member) => member.entry)?.model;
      head.update({ ...(chip === undefined ? {} : { chip }), ...(model === undefined ? {} : { model }) });

      // What the daemon holds as not sent and a notice of the page's says is said by the notice: the thread does not say it again.
      const waiting: Waiting[] = [...snapshot.waiting.flatMap(waitingOf), ...strangersHeld(snapshot)];
      // The start is under the waiting words while it lasts: its step when it reported one, else only that it begins.
      const starting = waiting.some((item) => item.state === 'held') && startingNow(snapshot);
      // The messages of an open chat that the list counts and the page has not read are on their way: it is not empty.
      const counted = snapshot.sessions.find((session) => session.id === snapshot.openId)?.messages ?? 0;
      const reading = snapshot.openId !== undefined && snapshot.messages.length === 0 && counted > 0;
      // The reply being written is drawn after the person's message it answers, and never without it: a chat opened while its
      // reply runs (the chat a reload in the middle of a start takes the person to, R252) is told the reply's words before its
      // saved messages are read, and until they are there is no question in the log for the reply to stand after. A prompt
      // sent meanwhile is not that question (the reply is an earlier message's): while the chat is read, nothing waiting counts.
      const asked = asksIt(snapshot.messages, reading ? [] : waiting);
      const live = asked ? snapshot.live : undefined;
      thread.update({
        messages: snapshot.messages,
        ...(live === undefined ? {} : { live }),
        waiting,
        olderLeftOut: snapshot.olderLeftOut,
        ...(starting ? { starting: startStep ?? (true as const) } : {}),
        ...(reading ? { reading: true as const } : {}),
      });
      paintComposer(snapshot);
      storage.update(snapshot.usage);
    };

    /** The quiet lines of the problems that are to be said, each kept while its words are the same; the elements to show. */
    const quietLines = (shown: ReadonlyMap<string, string>): HTMLElement[] => {
      [...quiet.keys()]
        .filter((key) => !shown.has(key))
        .forEach((key) => {
          quiet.get(key)?.element.remove();
          quiet.delete(key);
        });
      return [...shown].map(([key, text]) => {
        const existing = quiet.get(key);
        if (existing !== undefined) {
          existing.say(text);
          return existing.element;
        }
        const made = quietNote(doc, text);
        quiet.set(key, made);
        return made.element;
      });
    };

    /** The notices under the thread, in the order a person reads them: the team's state, what did not go, what is wrong. */
    const paintNotes = (snapshot: Snapshot, signedOut: boolean): void => {
      const starting = startingNow(snapshot);
      const mine = notices.filter((notice) => notice.boxChat === snapshot.openId);
      const sessionEndedHere = mine.some((notice) => notice.signedOut);
      const wanted: HTMLElement[] = [];
      // The reply above has said nothing for a minute: said first, under it, while the team writes it and no Stop is on its way.
      if (snapshot.quiet === true && snapshot.team === 'up' && !starting && !snapshot.stopping) wanted.push(quietReply);
      if (
        snapshot.team === 'stopped' &&
        !starting &&
        snapshot.live === undefined &&
        refusal === undefined &&
        !signedOut
      )
        wanted.push(notRunning);
      if (startProblem !== undefined) wanted.push(startProblem);
      if (licences !== undefined && licencesFor !== undefined) wanted.push(licences);
      wanted.push(...mine.map((notice) => notice.element));
      if (signedOut && !sessionEndedHere) wanted.push(signedOutElement);
      wanted.push(...quietLines(problemsToShow(snapshot, signedOut)));
      syncChildren(notesRoot, wanted);
    };

    /**
     * The page's own start on opening (R285, the owner's instruction of 2026-12-19, docs/plans/chat.md, "First run on the
     * website"): at the first read of the run that says the team is stopped, once, for a host that may start it, a session
     * that is signed in, and the server's owner alone (R284: a person the server is shared with is shown Start Chat in the
     * notice that the team is not running instead). It goes after this paint, so that the paint that saw the stopped team
     * is not re-entered.
     */
    const startOnOpening = (snapshot: Snapshot, signedOut: boolean): void => {
      if (autoStarted || snapshot.team === 'unknown' || !options.startOnOpening) return;
      autoStarted = true;
      if (snapshot.team !== 'stopped' || signedOut || !ownerSession() || !host.capabilities.includes('run.launch'))
        return;
      // A start is under way already (the daemon holds a prompt for it, as after a reload in the middle of a start): the page
      // shows it waiting, as it was told it (R247), and asks for no second start.
      if (startingNow(snapshot)) return;
      queueMicrotask(() => {
        if (!closed && state.snapshot().team === 'stopped') showChats();
      });
    };

    function paint(): void {
      landIfDue();
      const snapshot = state.snapshot();
      if (snapshot.openId !== shownOpen) {
        shownOpen = snapshot.openId;
        following = true;
        wantsEnd = true;
        fillBlocked = false;
      }
      adoptPrompts();
      settleNotices(snapshot);
      if (snapshot.team === 'up') {
        refusal = undefined;
        // A start that failed here is no more true once the team is up, whoever started it (another tab, the owner).
        startProblem?.remove();
        startProblem = undefined;
      }
      // The first words of the reply end the start's step: nothing is starting that is writing.
      if (startStep !== undefined && snapshot.live !== undefined && snapshot.live.parts.length > 0)
        startStep = undefined;

      const signedOut =
        signedOutByHost || snapshot.problems.some((problem) => problem.text.includes(`(${SIGNED_OUT}:`));
      paintViews(snapshot);
      startOnOpening(snapshot, signedOut);
      if (dialogChat !== undefined && !snapshot.sessions.some((session: Session) => session.id === dialogChat))
        closeDialog();
      paintNotes(snapshot, signedOut);
      wantsEnd = true;
    }

    function render(): void {
      if (closed || !ready) return;
      if (rendering) {
        again = true;
        return;
      }
      rendering = true;
      try {
        do {
          again = false;
          paint();
        } while (wantsAgain());
      } finally {
        rendering = false;
      }
    }

    const unsubscribe = state.subscribe(render);
    ready = true;
    render();
    startClock();
    void capabilities.refresh();

    // ---- closing ------------------------------------------------------------------------------------------------------
    return () => {
      if (closed) return;
      closed = true;
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      frame = undefined;
      doc.removeEventListener('visibilitychange', onVisible);
      scroller.removeEventListener('scroll', onScroll);
      HAND_EVENTS.forEach((type) => {
        scroller.removeEventListener(type, onHand);
      });
      PRESS_EVENTS.forEach((type) => {
        consoleElement.removeEventListener(type, onPress, true);
      });
      doc.removeEventListener('keydown', onKey, true);
      scroller.removeEventListener('focusin', onFocus);
      unsubscribe();
      state.destroy();
      closeDialog();
      [...notices].forEach(removeNotice);
      composer.destroy();
      thread.destroy();
      list.destroy();
      drawer.destroy();
      roomWatch.destroy();
      storage.destroy();
      capabilities.destroy();
      head.destroy();
      consoleElement.remove();
      element.classList.toggle('asha-app', false);
    };
  };

/** The Chat page (the contract's `mount`): it starts the team on opening. */
export const mount: Mount = mountChat({ startOnOpening: true });
