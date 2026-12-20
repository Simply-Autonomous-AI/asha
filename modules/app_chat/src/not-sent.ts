// What the Chat page says when a prompt was not sent (docs/plans/chat.md, Part 3, 6.4 and 5.16): the nine reasons the
// daemon gives (`NOT_SENT` of the contract), each with its words and what the person can do about it, and the notice
// that shows them. A prompt is sent once and a failure ends the send: nothing here sends again by itself, and the
// person's text is never lost: the page puts it back in its chat's box (composer.ts, the put-back) and the notice's
// Try again sends it a second time under the key it had.
//
// WORDS THAT DID NOT GO ARE SENT FROM ONE PLACE. The words are in the box, put back, or in the notice alone. While they
// are in the box as they were put back the notice keeps its Try again; the first edit, or a send from the box, ends it
// (the composer tells the page, `on.retire`, and the page calls `retireNotice`). Try again ends its own notice at the press,
// and a second press does nothing, also in the same tick; if the send fails again a new notice is drawn.
//
// Three more cases have words of their own. A send whose answer was lost (`unconfirmed`: the request left and no answer
// came) says that it is not known whether the message was sent and that Try again sends it once only; its words are NOT
// put back into the box (a send from the box would be a second message), so the notice shows them, to read and copy, and
// it goes when the page learns that the message did arrive (`retireNotice`), or when the person presses Dismiss (the page
// gives a handler, and the words are then nowhere, by the person's own choice: the notice says they are kept only on the
// page). A repeat of such a send that is refused, for any
// reason, is still a lost answer (the sender says so, composer.ts: the first attempt may have arrived), and gets this notice
// again, with the same words and Try again. A send that cannot be tried again (`final`: the server does not offer
// sending from this page) says so and offers no Try again. A send that failed because the session ended (`reopen`)
// asks the person to open the page again and offers no Try again either, since the same key would meet the same end.
// No sentence names a button the notice does not show: the agreement and Stop Chat have words for the page that gave no
// handler. Only `module_off` shows commands: Chat grants one module that needs a person's setup, Tavily, and the two
// commands are the CLI's own (src/cli/modules.ts, held equal by tests/unit/app-chat-composer.dom.test.ts). Every word that
// came from a server is set as text, never as markup. The host's own line (its `detail`, in the meta style) is drawn only
// for a failure whose words do not name the reason: a `failed` one, for which the words are the generic ones and the
// daemon's is the only account of it; every other case names its reason in its own words (R230).

import { NOT_SENT, type AgreementOffer, type NotSentReason, type Refusal } from '../../../src/app-kit/contract.js';
import { button, el } from './dom.js';
import { commandWithCopy } from './page-views.js';

/**
 * A send that did not go, as the sender answers it: the reason (one of the nine, or `unconfirmed` when the answer was
 * lost, or when a repeat of such a send was refused: it may have arrived), the host's own words when it gave any, the agreement a licence refusal carried (for the page's dialog), `reopen`
 * when the session ended, `final` when trying again would meet the same answer, and the chat the send was made for.
 */
export interface NotSentFailure {
  readonly reason: NotSentReason | 'unconfirmed';
  readonly detail?: string;
  readonly offer?: AgreementOffer;
  readonly reopen?: true;
  readonly final?: true;
  readonly thread?: string;
}

/** What the page does when a person presses a button of the notice. */
export interface NotSentOn {
  /** Try again: the text goes out a second time, under the key it had, to the chat it was written for. */
  tryAgain: (text: string, thread?: string) => void;
  /**
   * Read the agreement of a `licences` failure: the agreement it carried, shown in the page's dialog, or none when it
   * carried none (a prompt an earlier page sent), for the page to ask for it again by starting the team; no handler, and
   * no button is shown.
   */
  agree?: (offer: AgreementOffer | undefined) => void;
  /** Stops the team, which `partly_up` asks first; none, and no button is shown. */
  stopTeam?: () => void;
  /** Dismiss, beside Try again, on a lost answer's notice: the words are let go; none, and no button is shown. */
  dismiss?: () => void;
  /**
   * Whether the person is the server's owner, who can run the commands that switch the website's access on (R282): they are
   * shown for `switch_off`; anyone else is told to ask the owner.
   */
  owner?: boolean;
  /** Open the page again, on a session that ended (R282): reloads it; none, and the words say to open it again. */
  reopen?: () => void;
}

/**
 * The words of one case: how the notice is toned, its title, what happened, and what to do (a paragraph of its own).
 * `without` is what to do when the page gave no handler for the button that `then` names.
 */
interface Words {
  readonly tone: 'error' | 'warn';
  readonly title: string;
  readonly text: string;
  readonly then: string;
  readonly without?: string;
}

const BACK = 'Your message is back in the box below.';

/**
 * The words of each reason, in the order of the contract. `module_off` is the mock's own notice ("Chat did not start.
 * Tavily is not set up…"); the others are built in its style. A sentence says what was not done and never that nothing
 * changed: a team may have started.
 */
export const NOT_SENT_WORDS = {
  switch_off: {
    tone: 'error',
    title: 'Chat is switched off.',
    text: 'The website may not start Chat on this machine, because the switch for it is off.',
    then: `${BACK} On the machine, run these two commands, then press Try again.`,
    without: `${BACK} Ask the owner of the machine to switch it on, then press Try again.`,
  },
  licences: {
    tone: 'warn',
    title: 'Chat needs your agreement first.',
    text: 'A licence or notice has not been agreed to yet, so Chat did not start.',
    then: `${BACK} Press Read the agreement and agree to it, then press Try again.`,
    without: `${BACK} Ask the owner of the machine to agree to it, then press Try again.`,
  },
  module_off: {
    tone: 'error',
    title: 'Chat did not start.',
    text: 'Tavily is not set up, and Chat needs it to search the web.',
    then: `${BACK} At the machine, run these two commands, then press Try again.`,
  },
  no_memory: {
    tone: 'error',
    title: 'Chat did not start.',
    text: 'There is not enough free memory on the machine to start it.',
    then: `${BACK} Close something that is using memory, then press Try again.`,
  },
  too_many: {
    tone: 'warn',
    title: 'Too many messages are waiting.',
    text: 'Too many of your messages are already waiting for Chat to start, so this one was not sent.',
    then: `${BACK} Wait until one of them is sent, or an hour has passed, then press Try again.`,
  },
  partly_up: {
    tone: 'warn',
    title: 'Chat is only partly running.',
    text: 'Only part of the team is running, so nothing was started.',
    then: `${BACK} Press Stop Chat, then press Try again: sending starts it afresh.`,
    without: `${BACK} Stop the team at the machine, then press Try again: sending starts it afresh.`,
  },
  stopped: {
    tone: 'warn',
    title: 'The start was stopped.',
    text: 'The start was cancelled before your message could be sent.',
    then: `${BACK} Press Try again to start Chat and send it.`,
  },
  timeout: {
    tone: 'warn',
    title: 'Chat took too long to start.',
    text: 'It did not come up within 15 minutes, so your message was not sent. It may still be starting.',
    then: `${BACK} Wait a little, then press Try again.`,
  },
  failed: {
    tone: 'error',
    title: 'Your message was not sent.',
    text: 'Something went wrong on the way to Chat.',
    then: `${BACK} Press Try again.`,
  },
} as const satisfies Readonly<Record<NotSentReason, Words>>;

/**
 * Which of the nine reasons say that the team's start itself did not come about, so that the head says Could not start:
 * the licence not agreed, a module refused or not ready, no memory, only part of the team running, fifteen minutes gone, and
 * any other failure of the start. The other three say why nothing was sent and say nothing of the start: the website's switch
 * is off (no start was asked), the person has too many prompts waiting (refused at the door), and the start was stopped (it
 * was cancelled, nothing failed). Typed by reason, so that a reason added to the contract has to be put on one side.
 */
const STARTS_FAILED = {
  switch_off: false,
  licences: true,
  module_off: true,
  no_memory: true,
  too_many: false,
  partly_up: true,
  stopped: false,
  timeout: true,
  failed: true,
} as const satisfies Readonly<Record<NotSentReason, boolean>>;

/** Whether a prompt not sent for `reason` is a start that failed: false for a lost answer, which says nothing of the team. */
export const startFailed = (reason: NotSentReason | 'unconfirmed'): boolean =>
  reason !== 'unconfirmed' && STARTS_FAILED[reason];

/**
 * The words of a send whose answer was lost: it is not known whether the message was sent, so they do not say it was
 * not, nor that it is back in the box as unsent (it is not: the notice shows it); Try again goes under the key it had, so
 * it is sent once only.
 */
export const UNCONFIRMED_WORDS: Words = {
  tone: 'warn',
  title: 'Chat did not confirm your message.',
  text: 'The answer was lost on the way, so it is not known whether the message was sent.',
  then: 'Your message is shown below, to read or copy. It is kept only on this page. Press Try again: it goes once only, even if Chat already has it.',
};

/** What a lost answer's notice says of its Dismiss, when it has one (no sentence names a button that is not shown). */
const DISMISS_WORDS = 'Dismiss throws this copy away.';

/** The words of a send that cannot be tried again: the server does not offer sending a message from this page. */
export const FINAL_WORDS: Words = {
  tone: 'error',
  title: 'Your message was not sent.',
  text: 'This server does not offer sending a message from this page.',
  then: `${BACK} It cannot be sent from this page.`,
};

/** The words of a send that failed because the session ended: the person opens the page again. */
export const SIGNED_OUT_WORDS: Words = {
  tone: 'error',
  title: 'You are signed out.',
  text: 'Your session has ended, so your message was not sent.',
  then: 'Your message is in the box below. Copy it if you want to keep it, then open this page again.',
};

/** The words of a session that ended, beside Open the page again. */
const SIGNED_OUT_REOPEN =
  'Your message is in the box below. Copy it if you want to keep it, then press Open the page again.';

/** The words of `switch_off` to a person who is not the owner, who cannot run the commands. */
const SWITCH_OFF_ASK: Words = { ...NOT_SENT_WORDS.switch_off, then: NOT_SENT_WORDS.switch_off.without };

/**
 * The two commands that switch the website's access to Chat on at the machine (R282): the channels, which the website's
 * messages go through, and the switch that lets the website start an application's team.
 */
const SWITCH_STEPS = [
  { what: "1. Let the website read and write this server's channels.", command: 'asha --cloud channels on' },
  { what: '2. Let applications opened in the website start their teams.', command: 'asha --cloud apps on' },
] as const;

/** The two commands that set Tavily up, as the mock shows them: what each does, and the command itself. */
export const TAVILY_STEPS = [
  {
    what: '1. Store your Tavily key. Copy it first; it is read from the clipboard.',
    command: 'pbpaste | asha --set-secret module=tavily name=TAVILY_API_KEY',
  },
  {
    what: '2. Turn the module on, with the spending limits you choose.',
    command: 'asha --enable-module id=tavily conversation=<usd> day=<usd> month=25',
  },
] as const;

/** The most characters of a server's detail the notice shows. */
const DETAIL_MAX = 600;

/** `detail` cut to what the notice shows, by characters, so that no pair of a letter is split. */
function cut(detail: string): string {
  const letters = Array.from(detail);
  return letters.length > DETAIL_MAX ? `${letters.slice(0, DETAIL_MAX - 1).join('')}\u{2026}` : detail;
}

/**
 * The reason of a refusal that is none of the nine: `licences` for a licence refusal, `unconfirmed` for a failure or a
 * timeout of the transport (no `notSent` and no `failure` of the server's: the request left, and the answer was lost or
 * cut, so the daemon may hold or have posted the prompt), and `failed` for the rest, which are the daemon's own words.
 */
function reasonOf(refusal: Refusal): NotSentReason | 'unconfirmed' {
  const named = NOT_SENT.find((reason) => reason === refusal.notSent);
  if (named !== undefined) return named;
  if (refusal.reason === 'licences') return 'licences';
  // A failure of the server's own (`failure`) is an answer, not a lost one: the server refused.
  const answered = 'failure' in refusal && refusal.failure !== undefined;
  const lost =
    refusal.notSent === undefined && !answered && (refusal.reason === 'failed' || refusal.reason === 'timeout');
  return lost ? 'unconfirmed' : 'failed';
}

/**
 * A refusal of `say` as the sender hands it on. A refusal whose `failure.code` is `unauthenticated` is a session that
 * ended (`reopen`); one of a host that lacks the capability cannot be tried again (`final`). The reason is the daemon's
 * `notSent` when it is one of the nine, else `licences`, `unconfirmed` or `failed` (see `reasonOf`). The detail is the
 * host's words, left out when empty. The agreement of a licence refusal goes with it.
 */
export function failureOf(refusal: Refusal): NotSentFailure {
  const signedOut = 'failure' in refusal && refusal.failure?.code === 'unauthenticated';
  return {
    reason: reasonOf(refusal),
    ...(refusal.detail === '' ? {} : { detail: refusal.detail }),
    ...(refusal.reason === 'licences' ? { offer: refusal.offer } : {}),
    ...(signedOut ? { reopen: true as const } : {}),
    ...(refusal.reason === 'no-capability' ? { final: true as const } : {}),
  };
}

/** One of the two commands: what it does, and the command in a block the person can copy, with Copy (R282). */
function commandBlock(doc: Document, step: { readonly what: string; readonly command: string }): HTMLElement {
  const block = el(doc, 'div');
  block.append(el(doc, 'div', '', step.what), commandWithCopy(doc, step.command));
  return block;
}

/** Whether the notice's own words say why it was not sent: all of them do, but those of a `failed` one that has no case of its own. */
const namesReason = (failure: NotSentFailure): boolean =>
  failure.reopen === true || failure.final === true || failure.reason !== 'failed';

/** The buttons that fix a failure before it is tried again, when the page can do the fixing: the agreement, or Stop Chat. */
function fixes(doc: Document, failure: NotSentFailure, on: NotSentOn): HTMLElement[] {
  const { agree, stopTeam } = on;
  const { offer } = failure;
  if (failure.reason === 'licences' && agree !== undefined)
    return [
      button(doc, 'c-retry', 'Read the agreement', () => {
        agree(offer);
      }),
    ];
  if (failure.reason === 'partly_up' && stopTeam !== undefined)
    return [
      button(doc, 'c-retry', 'Stop Chat', () => {
        stopTeam();
      }),
    ];
  return [];
}

/** The words of a failure: those of its case, and what to do for the page that gave no handler for the fix they name. */
function wordsOf(failure: NotSentFailure, fixed: boolean, on: NotSentOn): Words {
  if (failure.reopen === true)
    return on.reopen === undefined ? SIGNED_OUT_WORDS : { ...SIGNED_OUT_WORDS, then: SIGNED_OUT_REOPEN };
  if (failure.reason === 'switch_off') return on.owner === true ? NOT_SENT_WORDS.switch_off : SWITCH_OFF_ASK;
  if (failure.final === true) return FINAL_WORDS;
  if (failure.reason === 'unconfirmed') return UNCONFIRMED_WORDS;
  const words: Words = NOT_SENT_WORDS[failure.reason];
  return fixed || words.without === undefined ? words : { ...words, then: words.without };
}

/** Open the page again, for a session that ended where the page gave the handler (R282). */
function reopening(doc: Document, failure: NotSentFailure, on: NotSentOn): HTMLElement[] {
  return failure.reopen === true && on.reopen !== undefined
    ? [button(doc, 'c-retry', 'Open the page again', on.reopen)]
    : [];
}

/** The commands a notice shows: Tavily's for `module_off`, and to the owner the switch's for `switch_off` (R282). */
function commandsOf(
  failure: NotSentFailure,
  on: NotSentOn,
): readonly { readonly what: string; readonly command: string }[] {
  if (failure.reason === 'module_off') return TAVILY_STEPS;
  return failure.reason === 'switch_off' && on.owner === true ? SWITCH_STEPS : [];
}

/** The notices taken away for good: what is pressed on one of them does nothing. */
const retired = new WeakSet<HTMLElement>();

/**
 * The notice for `failure`, the mock's `c-notice` with its title and words, what the person can do, Try again (which
 * hands `text` and the chat it was written for back to `on.tryAgain`; none for a session that ended, nor for a send that
 * cannot be tried again), for `unconfirmed` the words themselves (they are in no box) and, for `module_off`, the two
 * commands. The page puts it where the transcript shows a notice, and puts `text` back in the box of that chat (but for
 * `unconfirmed`, whose words stay in the notice alone). It is the one alert of its failure: the page shows no other for it.
 * Try again takes the notice away at the press and a second press does nothing; `retireNotice` takes it away for good.
 */
export function notSentNotice(doc: Document, text: string, failure: NotSentFailure, on: NotSentOn): HTMLElement {
  const stays = failure.reopen !== true && failure.final !== true;
  const fix = stays ? fixes(doc, failure, on) : [];
  const words = wordsOf(failure, fix.length > 0, on);
  const notice = el(doc, 'div', `c-notice c-notice--${words.tone}`);
  notice.setAttribute('role', 'alert');
  const lead = el(doc, 'div');
  lead.append(el(doc, 'span', 'c-notice__title', words.title), ` ${words.text}`);
  const { dismiss } = on;
  const dismissible = stays && failure.reason === 'unconfirmed' && dismiss !== undefined;
  // Two buttons or more beside the text would squeeze it on a phone: the class lets the stylesheet put them under it there.
  const buttons = fix.length + (stays ? 1 : 0) + (dismissible ? 1 : 0);
  const row = el(doc, 'div', buttons > 1 ? 'c-notice__row c-notice__row--buttons' : 'c-notice__row');
  row.append(lead, ...fix, ...reopening(doc, failure, on));
  if (stays)
    row.append(
      button(doc, 'c-retry', 'Try again', () => {
        if (retired.has(notice)) return;
        retireNotice(notice);
        on.tryAgain(text, failure.thread);
      }),
    );
  if (dismissible)
    row.append(
      button(doc, 'c-retry', 'Dismiss', () => {
        if (retired.has(notice)) return;
        retireNotice(notice);
        dismiss();
      }),
    );
  notice.append(row, el(doc, 'p', '', dismissible ? `${words.then} ${DISMISS_WORDS}` : words.then));
  if (failure.reason === 'unconfirmed') notice.append(el(doc, 'div', 'c-pre', text));
  if (stays) notice.append(...commandsOf(failure, on).map((step) => commandBlock(doc, step)));
  if (failure.detail !== undefined && !namesReason(failure))
    notice.append(el(doc, 'p', 'c-notice__meta', cut(failure.detail)));
  return notice;
}

/**
 * Takes a notice away for good, and its Try again with it, even if the page keeps the element and puts it on a page
 * again. The page calls it when the composer says the words are no longer in the box as they were put back
 * (`ComposerOn.retire`), and when it learns that an `unconfirmed` message did arrive: a re-read of the chat shows it, or a
 * send of the same words to the same chat went.
 */
export function retireNotice(notice: HTMLElement): void {
  retired.add(notice);
  notice.remove();
}
