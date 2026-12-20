// The Chat page's licence agreement (docs/plans/chat.md, Part 3): the dialog the page shows when the server refuses a
// send until the licences and notices of the team it would start are agreed (`say`'s refusal `licences`, whose
// `offer` is an `AgreementOffer`). It has no mock; it is built in the delete dialog's style and holds what Image Generation's
// page shows of the same offer: each licence folded under its title and each notice open, the text of each as plain
// text, then the closing sentence, then the choice. The dialog holds no token and calls no host: `agree` is the page's,
// which hands the offer back to the host and sends again; it is given the offer that was shown, not what the page holds
// by then. The dialog is shown only for a host that can take an agreement (`licences.agree`): the page names what it shows
// in its place otherwise, and does not open this one. It has no link: an offer is a title and a text.

import { openModal } from './dialog.js';
import { el } from './dom.js';
import type { AgreementOffer } from '../../../src/app-kit/contract.js';

/**
 * The closing sentence of every agreement the terminal shows (`AGREEMENT_CLOSING` of src/shared/lines.ts), which a page may
 * not import: it is copied, and tests/unit/app-chat-dialogs.dom.test.ts holds the copy equal to the original.
 */
export const AGREEMENT_CLOSING =
  'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.';

/** What the page does with the person's answer. */
export interface AgreementOn {
  /**
   * A press on Agree: the dialog has closed and given focus back to what had it, which may be gone once the page sends again
   * (the notice that offered the agreement), so the page puts focus where it wants it in its own tail. `offer` is the one
   * the dialog showed: what was read is what is agreed to.
   */
  agree(offer: AgreementOffer): void;
  /** Where focus goes as the dialog closes when what had it as the dialog opened cannot take it back (see the delete dialog's). */
  focusWhenGone(): HTMLElement;
}

/** Opens the agreement dialog for `offer` in `root` and returns the way to close it. */
export function openAgreementDialog(root: HTMLElement, offer: AgreementOffer, on: AgreementOn): { close(): void } {
  const doc = root.ownerDocument;
  const parts = el(doc, 'div', 'c-agreement');
  parts.append(
    ...[
      ...offer.licences.map((part) => ({ ...part, open: false })),
      ...offer.notices.map((part) => ({ ...part, open: true })),
    ].map((part) => {
      const block = el(doc, 'details', 'c-agreement__part');
      if (part.open) block.setAttribute('open', '');
      block.append(el(doc, 'summary', '', part.title), el(doc, 'pre', 'c-agreement__text', part.text));
      return block;
    }),
  );
  const modal = openModal(root, {
    focusWhenGone: () => on.focusWhenGone(),
    title: 'Licences and notices',
    message: 'To start Chat, read these and agree to them.',
    modifier: 'c-modal--wide',
    content: [parts, el(doc, 'p', 'c-modal__message c-agreement__closing', AGREEMENT_CLOSING)],
    confirm: {
      label: 'Agree',
      className: 'c-btn c-btn--primary',
      press: (pressed) => {
        pressed.close();
        on.agree(offer);
      },
    },
  });
  return {
    close: () => {
      modal.close();
    },
  };
}
