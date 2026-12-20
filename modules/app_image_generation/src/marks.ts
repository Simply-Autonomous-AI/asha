// The page's marks (docs/plans/archive/low-text-round.md, P0): the parts of the page's context (dom.ts `PageContext`) that a
// view draws a request or a file with — who sent it and when, its file's Download in three forms, the line a failed
// save or share is said on, and Share outside the viewer. app.ts hands them the host, the conversations this page
// sent and the viewer's share; a test hands them the reader's offset, so no case depends on the machine's zone.

import type { ApplicationHost, Capability, FileRef } from '../../../src/app-kit/contract.js';
import { button, fileChip, saidLine, saveIcon, say, saveOrSaid, sentMark, whenPill, type PageContext } from './dom.js';
import { clockWords, initialOf, senderWords, whoOf, whoWords } from './sender.js';
import type { Viewer } from './viewer.js';

/** The Download button's words (Version 1.4, R112). */
export const DOWNLOAD = {
  label: 'Download',
  saving: 'Saving…',
  failed: 'Not saved:',
} as const;

/** The host's save. */
type Save = NonNullable<ApplicationHost['save']>;

/** The host's save, where the page may view files; null where a file cannot be saved (contract 1.0, or no view). */
export function saverOf(host: Pick<ApplicationHost, 'save'>, can: (capability: Capability) => boolean): Save | null {
  const save = host.save?.bind(host);
  return save === undefined || !can('files.view') ? null : save;
}

/** The reader's offset east of UTC at a time, which the browser's getTimezoneOffset gives west. */
export const readerOffset = (at: string): number => -new Date(at).getTimezoneOffset();

/** What the marks are made from. */
export interface MarksOf {
  readonly doc: Document;
  readonly host: Pick<ApplicationHost, 'user' | 'save'>;
  /** Whether the host states a capability now. */
  readonly can: (capability: Capability) => boolean;
  /** False once the page is unmounted. */
  readonly live: () => boolean;
  /** The conversations this page sent since it was opened. */
  readonly sentHere: ReadonlySet<string>;
  /** The viewer's Share for a picture outside it. */
  readonly share: Viewer['share'];
  /** The reader's offset east of UTC at a time; the browser's (`readerOffset`) unless a test hands one. */
  readonly offsetAt?: (at: string) => number;
}

/** The marks: the page context's members of these names. */
export type Marks = Pick<PageContext, 'said' | 'download' | 'sender' | 'clock' | 'who' | 'share'>;

export function pageMarks(of: MarksOf): Marks {
  const { doc, host, can, live, sentHere } = of;
  const offsetAt = of.offsetAt ?? readerOffset;
  /** The line a failed save or share of each file is said on, made once a file (low-text-round R3). */
  const saids = new Map<string, HTMLElement>();
  const said: Marks['said'] = (file) => {
    const key = `${file.sha256}\n${file.name}`;
    const line = saids.get(key) ?? saidLine(doc);
    saids.set(key, line);
    return line;
  };

  /**
   * R112: a Download for a returned file, which the host saves; its failure said beside it in the host's words. As an
   * icon or the file's chip (low-text-round R3, R7), the failure is said on the file's own line.
   */
  const download: Marks['download'] = (file: FileRef, form = 'button') => {
    const save = saverOf(host, can);
    if (form === 'chip' || form === 'chip-stem')
      return [fileChip(doc, file, { save, live, said: said(file) }, form === 'chip-stem')];
    if (save === null) return [];
    if (form === 'icon') return [saveIcon(doc, file, { save, live, said: said(file) })];
    const line = saidLine(doc);
    const saveNow = async (): Promise<void> => {
      control.disabled = true;
      control.textContent = DOWNLOAD.saving;
      say(line, '');
      const done = await saveOrSaid(save, file);
      if (!live()) return;
      control.disabled = false;
      control.textContent = DOWNLOAD.label;
      if (!done.ok) say(line, `${DOWNLOAD.failed} ${done.detail}`);
    };
    const control = button(doc, 'btn quiet dl', DOWNLOAD.label, () => {
      void saveNow();
    });
    control.setAttribute('aria-label', `${DOWNLOAD.label} ${file.name}`);
    return [control, line];
  };

  const sender: Marks['sender'] = (request) =>
    senderWords(request, host.user, sentHere.has(request.conversation), offsetAt(request.at));
  const clock: Marks['clock'] = (request) => {
    const words = clockWords(request.at, offsetAt(request.at));
    return words === '' ? null : whenPill(doc, request.at, words, sender(request));
  };
  const who: Marks['who'] = (request) => {
    const here = sentHere.has(request.conversation);
    const kind = whoOf(request, host.user, here);
    return sentMark(doc, kind, initialOf(kind, request.user), whoWords(request, host.user, here));
  };
  const share: Marks['share'] = (image, frame) =>
    of.share(image, frame, (words) => {
      say(said(image.file), words);
    });
  return { said, download, sender, clock, who, share };
}
