// The licence agreement in the page (docs/plans/archive/licence-agreement.md R5). Wherever the page launches — the launch view,
// the watch view's Run demo and Run workflow, the send view (its files too) — the action runs through agreeing: a
// `licences_not_agreed` refusal shows one dialog listing each outstanding licence with its models and their sources,
// then each pack's notice in full, then R2's closing sentence. Agree and launch posts the yes to `POST /v1/licences`
// and repeats the action once, a second refusal shown as its failure; Cancel calls nothing. The refusal is never
// reported to the daemon as a page failure: it is an answer, not an error. Every text is set as text (dom.ts), and a
// source is a link only when it is an `https:` URL.

import { AGREEMENT_CLOSING, LICENCES_NOT_AGREED_LINE, errorLine, noticeOwner, type Out } from '../shared/lines.js';
import {
  Routes,
  type AgreementLicence,
  type AgreementNotice,
  type AgreementOffer,
  type LicencesNotAgreedEvent,
  type LicencesRequest,
} from '../shared/protocol.js';
import type { DaemonClient } from './client.js';
import { el } from './dom.js';
import { showFailure } from './view.js';

/** An action refused for licences not agreed (R3): what agreeing asks about. */
export class LicencesRefused {
  constructor(readonly refusal: LicencesNotAgreedEvent) {}
}

/** R4's answers the page takes as answers: agreed (200), or the lists changed or the file is invalid (409). */
const AGREED_STATUS = 200;
const CHANGED_STATUS = 409;
const AGREEMENT_ANSWERS: readonly number[] = [AGREED_STATUS, CHANGED_STATUS];

/** Whether `text` is an `https:` URL: only such a source is shown as a link (R5). */
export function isHttpsUrl(text: string): boolean {
  return URL.canParse(text) && new URL(text).protocol === 'https:';
}

/** A model's source: a link that opens apart from the page when it is an `https:` URL, else its text. */
function sourceOf(doc: Document, source: string): HTMLElement {
  if (!isHttpsUrl(source)) return el(doc, 'span', { class: 'source' }, source);
  return el(doc, 'a', { class: 'source', href: source, target: '_blank', rel: 'noopener noreferrer' }, source);
}

/** One licence of the dialog: its id, then each model under it with its source. */
function licenceSection(doc: Document, licence: AgreementLicence): HTMLElement {
  return el(
    doc,
    'section',
    { class: 'licence', 'data-licence': licence.id },
    el(doc, 'h3', {}, licence.id),
    el(
      doc,
      'ul',
      {},
      ...licence.models.map((m) =>
        el(doc, 'li', { 'data-model': m.id }, el(doc, 'span', { class: 'model' }, m.id), ' ', sourceOf(doc, m.source)),
      ),
    ),
  );
}

/** `text` with its first letter in capitals. */
function capitalised(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/** One pack's notice of the dialog, its text in full. */
function noticeSection(doc: Document, notice: AgreementNotice): HTMLElement {
  return el(
    doc,
    'section',
    { class: 'pack-notice', 'data-pack': notice.pack },
    el(doc, 'h3', {}, capitalised(noticeOwner(notice.pack))),
    el(doc, 'p', { class: 'notice-text' }, notice.text),
  );
}

/**
 * Shows the agreement's dialog, modal, over the page: true once Agree and launch is pressed; false for Cancel, or the
 * dialog closed any other way (Escape). The dialog is removed from the page once it closes.
 */
export function askAgreement(doc: Document, offer: AgreementOffer): Promise<boolean> {
  const agree = el(doc, 'button', { type: 'button', class: 'primary', 'data-answer': 'agree' }, 'Agree and launch');
  const cancel = el(doc, 'button', { type: 'button', 'data-answer': 'cancel' }, 'Cancel');
  const dialog = el(
    doc,
    'dialog',
    { class: 'licence-dialog', 'aria-labelledby': 'licence-dialog-title' },
    el(doc, 'h2', { id: 'licence-dialog-title' }, 'Agree to these licences to launch'),
    ...offer.licences.map((l) => licenceSection(doc, l)),
    ...offer.notices.map((n) => noticeSection(doc, n)),
    el(doc, 'p', { class: 'closing' }, AGREEMENT_CLOSING),
    el(doc, 'div', { class: 'actions' }, agree, cancel),
  );
  const answer = new Promise<boolean>((resolve) => {
    agree.addEventListener('click', () => {
      resolve(true);
      dialog.close();
    });
    cancel.addEventListener('click', () => {
      resolve(false);
      dialog.close();
    });
    // Escape closes a modal dialog: a Cancel. A button's answer came first, and stands.
    dialog.addEventListener('close', () => {
      resolve(false);
      dialog.remove();
    });
  });
  doc.body.append(dialog);
  dialog.showModal();
  return answer;
}

/** Where agreeing asks and says what it did: the client, the page, and the action's lines. */
export interface AgreeingProps {
  readonly client: DaemonClient;
  readonly doc: Document;
  readonly out: Out;
}

/**
 * How an agreed action ended without its outcome: `declined` for Cancel — nothing called, the action not started (R5)
 * — else what showFailure answered, or `failed` for the second refusal.
 */
export type NotLaunched = 'declined' | 'failed' | 'stopping';

/**
 * Runs `attempt` — a launching action, its outcome or its refusal — and, on a refusal, asks in the dialog and repeats
 * it once (R5): the action's outcome; `failed('declined')` for Cancel, said as nothing launched; `failed('failed')` for
 * the second refusal, said as the action's failure; `failed` with showFailure's answer when the agreement's post fails.
 */
export async function agreeing<T>(
  props: AgreeingProps,
  attempt: () => Promise<T | LicencesRefused>,
  failed: (state: NotLaunched) => T,
): Promise<T> {
  const first = await attempt();
  if (!(first instanceof LicencesRefused)) return first;
  if (!(await askAgreement(props.doc, first.refusal.agreement))) {
    props.out.stderr(LICENCES_NOT_AGREED_LINE);
    return failed('declined');
  }
  const body: LicencesRequest = { how: 'portal', agreement: first.refusal.agreement };
  try {
    // A 409 (the lists changed since they were shown, or the file is invalid) repeats too: the repeat says which.
    await props.client.json('POST', Routes.licences, body, AGREEMENT_ANSWERS);
  } catch (error) {
    return failed(await showFailure(props.client, error, props.out.stderr));
  }
  const second = await attempt();
  if (!(second instanceof LicencesRefused)) return second;
  props.out.stderr(errorLine(second.refusal));
  return failed('failed');
}
