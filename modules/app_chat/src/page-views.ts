// The small views the Chat page's own frame is made of (docs/plans/chat.md, Part 3, T19): the header of the conversation
// with the team's chip and the model of the roster, the storage notice above the box, and the notices that stand under the
// thread (the team is not running, the reply has said nothing for a minute, you are signed out, the licences to agree to
// elsewhere, a quiet line for a problem).
// Each is made once and written again only when what it says changes, so that a live region does not say the same words
// twice. They draw what they are given and know nothing of the state, the host or the other parts: the page (app.ts)
// decides what is true and these show it. Every word that came from a server is set as text, never as markup.

import type { AgreementOffer } from '../../../src/app-kit/contract.js';
import { button, el, show } from './dom.js';
import { icon } from './icons.js';
import type { Usage, View } from './shapes.js';

/** The team's state as the chip says it. No chip is shown for a team nobody has asked after. */
export type Chip = 'running' | 'off' | 'starting' | 'error';

/** The mock's chip for each state: the chip's class, its dot's class, and its word. */
const CHIPS: Readonly<Record<Chip, { readonly chip: string; readonly dot: string; readonly word: string }>> = {
  running: { chip: 'c-chip c-chip--online', dot: 'c-dot c-dot--ok', word: 'Running' },
  off: { chip: 'c-chip c-chip--off', dot: 'c-dot c-dot--off', word: 'Not running' },
  starting: { chip: 'c-chip c-chip--training', dot: 'c-dot c-dot--wait c-dot--pulse', word: 'Starting' },
  error: { chip: 'c-chip c-chip--error', dot: 'c-dot c-dot--err', word: 'Could not start' },
};

export interface HeadProps {
  readonly chip?: Chip;
  /** The model of the team's entry member, from the run's roster: none when the run was not read or has no entry. */
  readonly model?: string;
}

/** The size of the portrait's icon, in pixels: the mock's. */
const PORTRAIT_ICON = 24;
const MIDDLE_DOT = '\u{b7}';

/**
 * The header of the conversation: the chats button (the page gives it, since the drawer gives it the focus back), the
 * agent's portrait, "Chat" with the chip, and the line that says where it runs and which model.
 */
export function createHead(doc: Document, chats: HTMLElement): View<HeadProps> & { readonly root: HTMLElement } {
  const root = el(doc, 'header', 'c-chat__head');
  const portrait = el(doc, 'div', 'c-agent-portrait');
  portrait.setAttribute('aria-hidden', 'true');
  const face = el(doc, 'div', 'c-agent-portrait__face');
  // The agent's one look (R299): the robot of its messages, at the portrait's size, in place of the mock's chat glyph.
  face.append(icon(doc, 'robot', PORTRAIT_ICON));
  portrait.append(face);

  const chip = el(doc, 'span', 'c-chip');
  const dot = el(doc, 'span', 'c-dot');
  const word = doc.createTextNode('');
  chip.append(dot, word);
  show(chip, false);
  const title = el(doc, 'h2');
  title.append('Chat ', chip);
  const num = el(doc, 'span', 'c-chat__id-num');
  const role = el(doc, 'div', 'c-chat__id-role');
  // "Local" on the website too (R75, the design's own line): the place Chat runs is the person's machine wherever the page is.
  role.append(`Local ${MIDDLE_DOT} `, num);
  show(role, false);
  const id = el(doc, 'div', 'c-chat__id');
  id.append(title, role);
  root.append(chats, portrait, id);

  let shown: Chip | undefined;
  return {
    root,
    update(props) {
      if (props.chip !== shown) {
        shown = props.chip;
        const form = props.chip === undefined ? undefined : CHIPS[props.chip];
        chip.className = form?.chip ?? 'c-chip';
        dot.className = form?.dot ?? 'c-dot';
        word.data = form?.word ?? '';
        show(chip, form !== undefined);
      }
      const model = props.model ?? '';
      if (num.textContent !== model) num.textContent = model;
      show(role, model !== '');
    },
    destroy() {
      root.remove();
    },
  };
}

const MIB = 1_048_576;
/** The notice shows from this share of the limit on: 6/7, as the mock's 6 of 7 MiB. */
const NEARLY_FULL_OF = 7;
const NEARLY_FULL_AT = 6;
const PERCENT = 100;

/** A size in MiB as a person reads it: one decimal, none for a whole number. */
const mib = (bytes: number): string => (Number.isInteger(bytes / MIB) ? String(bytes / MIB) : (bytes / MIB).toFixed(1));

/**
 * The storage notice, drawn in the composer's own column (`inner` is its `.c-composer__inner`): while the chats use 6/7 of
 * the person's own limit (7 MiB, or 0.5 MiB when shared: the limit comes from the server) it says how much is used and
 * that nothing is deleted for them. The meter's width is a custom property, set with `setProperty`.
 */
export function createStorage(inner: HTMLElement): View<Usage | undefined> {
  const doc = inner.ownerDocument;
  let above: HTMLElement | undefined;
  let used: HTMLElement | undefined;
  let fill: HTMLElement | undefined;
  let limitText: HTMLElement | undefined;
  let written = '';

  const build = (): HTMLElement => {
    const box = el(doc, 'div', 'c-composer__above');
    const notice = el(doc, 'div', 'c-storage');
    notice.setAttribute('role', 'status');
    const row = el(doc, 'div', 'c-storage__row');
    const meter = el(doc, 'span', 'c-meter');
    meter.setAttribute('aria-hidden', 'true');
    fill = el(doc, 'i');
    meter.append(fill);
    used = el(doc, 'span');
    row.append(meter, used);
    limitText = el(doc, 'p');
    notice.append(el(doc, 'div', 'c-notice__title', 'Chat storage is nearly full.'), row, limitText);
    box.append(notice);
    inner.prepend(box);
    return box;
  };

  return {
    update(usage) {
      const nearly =
        usage !== undefined && usage.limit > 0 && usage.bytes * NEARLY_FULL_OF >= usage.limit * NEARLY_FULL_AT;
      if (!nearly) {
        above?.remove();
        above = undefined;
        written = '';
        return;
      }
      above ??= build();
      const key = `${String(usage.bytes)}/${String(usage.limit)}`;
      if (key === written) return;
      written = key;
      const limit = mib(usage.limit);
      used?.replaceChildren(`${(usage.bytes / MIB).toFixed(1)} of ${limit} MiB used`);
      limitText?.replaceChildren(
        `Delete some chats to make room. At ${limit} MiB new messages are refused. Nothing is deleted for you.`,
      );
      fill?.style.setProperty(
        '--c-meter-width',
        `${String(Math.min(PERCENT, Math.round((usage.bytes / usage.limit) * PERCENT)))}%`,
      );
    },
    destroy() {
      above?.remove();
      above = undefined;
    },
  };
}

/**
 * The line that says the team is not running (R173): a status, not an alert, for it is no failure. With `start`, for a host
 * that may start the team, it has Start Chat beside it (R282; R284: the page of a person the server is shared with does not
 * start the team by itself, and the owner's meets this only when the team stopped while the page was open).
 */
export function notRunningNotice(doc: Document, start?: () => void): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--info');
  notice.setAttribute('role', 'status');
  const line = el(doc, 'p');
  line.append(
    el(doc, 'span', 'c-notice__title', 'Chat is not running.'),
    ' Sending a message starts it. The first start can take a few minutes.',
  );
  if (start === undefined) {
    notice.append(line);
    return notice;
  }
  const row = el(doc, 'div', 'c-notice__row');
  row.append(line, button(doc, 'c-retry', 'Start Chat', start));
  notice.append(row);
  return notice;
}

/**
 * The line that the reply being written has said nothing for a minute (the state's `quiet`, `QUIET_MS`): a status, not an
 * alert, since the reply may still be at work, with what the person can do (R282): wait, or Stop the reply beside it, which
 * stops it as the box's Stop does. It goes at the reply's next sign.
 */
export function quietReplyNotice(doc: Document, stop: () => void): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--warn');
  notice.setAttribute('role', 'status');
  const row = el(doc, 'div', 'c-notice__row');
  const line = el(doc, 'p');
  line.append(
    el(doc, 'span', 'c-notice__title', 'Nothing new from Chat for a minute.'),
    ' It may still be working: a slow model or a long page can take this long. Wait, or stop the reply and send your message again.',
  );
  row.append(line, button(doc, 'c-retry', 'Stop the reply', stop));
  notice.append(row);
  return notice;
}

/**
 * The notice that the session has ended: said once, wherever the person is, with what to do, and Open the page again beside
 * it (R282), which reloads the page: the host signs it in again.
 */
export function signedOutNotice(doc: Document, reopen: () => void): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--error');
  notice.setAttribute('role', 'alert');
  const row = el(doc, 'div', 'c-notice__row');
  const line = el(doc, 'p');
  line.append(
    el(doc, 'span', 'c-notice__title', 'You are signed out.'),
    ' Your session has ended. Press Open the page again to go on.',
  );
  row.append(line, button(doc, 'c-retry', 'Open the page again', reopen));
  notice.append(row);
  return notice;
}

/** A quiet line: its element, and what writes its words. */
export interface QuietNote {
  readonly element: HTMLElement;
  /** Writes `text`, only when it is not what the line says already, so that a live region does not say it twice. */
  say(text: string): void;
}

/** A quiet line for a problem, as the mock's `c-notice--quiet`: an alert, its words set as text. */
export function quietNote(doc: Document, text: string): QuietNote {
  const element = el(doc, 'div', 'c-notice c-notice--quiet', text);
  element.setAttribute('role', 'alert');
  return {
    element,
    say(next) {
      if (element.textContent !== next) element.textContent = next;
    },
  };
}

/** The command that opens Chat on the server, whose page asks for the agreement: what an older server's owner runs. */
const OPEN_CHAT_COMMAND = 'asha --app chat';

/**
 * A command a person runs at the machine, with Copy beside it (R282): the command as text, and a button that puts it on
 * the clipboard. A page whose clipboard is refused says so on the button, and the command is there to select by hand.
 */
export function commandWithCopy(doc: Document, command: string): HTMLElement {
  const block = el(doc, 'div', 'c-command');
  const copy = button(doc, 'c-retry', 'Copy', () => {
    const clipboard = doc.defaultView?.navigator.clipboard;
    if (clipboard === undefined) {
      copy.textContent = 'Select it to copy';
      return;
    }
    void clipboard.writeText(command).then(
      () => {
        copy.textContent = 'Copied';
      },
      () => {
        copy.textContent = 'Select it to copy';
      },
    );
  });
  block.append(el(doc, 'div', 'c-pre', command), copy);
  return block;
}

/**
 * What the page shows in place of the agreement dialog, for a host that cannot take the agreement from a page (R282: the
 * cause and the fix, with a button). To the server's owner: the licences and notices, then the one command that opens Chat
 * on the server, whose page asks for them, with Copy, and Try again, which starts Chat once more. To a person the server is
 * shared with: that its owner agrees first, then Try again. The parts are the daemon's own words, set as text.
 */
export function licencesNotice(
  doc: Document,
  offer: AgreementOffer,
  who: 'owner' | 'shared',
  tryAgain: () => void,
): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--warn');
  notice.setAttribute('role', 'alert');
  const line = el(doc, 'p');
  line.append(
    el(doc, 'span', 'c-notice__title', 'Chat needs your agreement first.'),
    who === 'owner'
      ? ' This server takes the agreement only at the machine. Run this command there, press Agree on the page it opens, then press Try again.'
      : " Its licences and notices have not been agreed to on this server, and only the server's owner can agree to them. Ask the owner to open Chat once and agree, then press Try again.",
  );
  notice.append(line);
  if (who === 'owner') notice.append(commandWithCopy(doc, OPEN_CHAT_COMMAND));
  [...offer.licences, ...offer.notices].forEach((part) => {
    const block = el(doc, 'p');
    block.append(el(doc, 'strong', '', part.title), `: ${part.text}`);
    notice.append(block);
  });
  notice.append(button(doc, 'c-retry', 'Try again', tryAgain));
  return notice;
}

/**
 * A start of the team that failed (R282: the cause and the fix): the server's own words of why, and Start Chat, which tries
 * once more. The words are the server's, set as text.
 */
export function startFailedNotice(doc: Document, detail: string, start: () => void): HTMLElement {
  const notice = el(doc, 'div', 'c-notice c-notice--error');
  notice.setAttribute('role', 'alert');
  const row = el(doc, 'div', 'c-notice__row');
  const lead = el(doc, 'div');
  lead.append(el(doc, 'span', 'c-notice__title', 'Chat could not start.'), ` ${detail}`);
  row.append(lead, button(doc, 'c-retry', 'Start Chat', start));
  notice.append(row, el(doc, 'p', '', 'Press Start Chat to try again once the cause is fixed.'));
  return notice;
}
