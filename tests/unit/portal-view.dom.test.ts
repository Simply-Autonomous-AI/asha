// What every portal view shares (src/portal/view.ts; docs/plans/archive/portal.md R6, R8; agent-files R12a; portal-scene-chat
// R9), against a fake DOM (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): the
// block of lines — stdout to its replies, stderr to its errors and details, progress to its details alone; a failure
// shown and reported as R6 says for each kind (a 401 and a stopping daemon never reported, a page exception reported by
// its name alone, a report that fails shown and not reported); a returned file saved through the browser, refused, or
// failing; and a checkbox restored from and written to the tab's session storage, the view following it first.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PortalFailure, UNREACHABLE_LINE } from '../../src/portal/client.js';
import { STOPPING_LINE, UNAUTHORIZED_LINE } from '../../src/portal/messages.js';
import { Lines, persistedCheckbox, report, saveReturnedFile, showFailure } from '../../src/portal/view.js';
import { FakeDaemonClient } from '../helpers/fake-daemon-client.js';
import { asElement, FakeDocument, FakeElement, FakeEvent, FakeWindow } from '../helpers/fake-dom.js';

const FILE = { id: 'f1', name: 'notes.md', size: 12, sha256: 'ab' } as const;

/** The lines each failure writes, in order. */
function written(): { readonly lines: string[]; readonly write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

const reportFailure = new PortalFailure(
  'report',
  '✗ bad_status: /v1/demos answered HTTP 500\n',
  'bad_status',
  '/v1/demos 500',
);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Lines: one command’s output as the CLI prints it', () => {
  it('is a div of the class given holding replies, errors and details, in that order', () => {
    const doc = new FakeDocument();
    const lines = new Lines(doc.asDocument(), 'lines watch-lines');
    const root = lines.root as unknown as FakeElement;
    expect([root.tagName, root.className, root.children.map((c) => `${c.tagName}.${c.className}`)]).toEqual([
      'DIV',
      'lines watch-lines',
      ['PRE.replies', 'PRE.errors', 'PRE.details'],
    ]);
  });

  it('writes stdout to replies, stderr to errors and details, progress to details alone; fail is stderr', () => {
    const lines = new Lines(new FakeDocument().asDocument(), 'lines');
    const out = lines.out();
    out.stdout('reply\n');
    out.progress('› step\n');
    out.stderr('⚠ careful\n');
    lines.fail('✗ broke\n');
    expect([lines.replies.textContent, lines.errors.textContent, lines.details.textContent]).toEqual([
      'reply\n',
      '⚠ careful\n✗ broke\n',
      '› step\n⚠ careful\n✗ broke\n',
    ]);
  });
});

describe('showFailure (R6)', () => {
  it('shows a 401 and does not report it: failed', async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    const shown = await showFailure(client.asClient(), new PortalFailure('unauthorized', UNAUTHORIZED_LINE), write);
    expect([shown, lines, client.report.mock.calls]).toEqual(['failed', [UNAUTHORIZED_LINE], []]);
  });

  it('shows a stopping daemon and does not report it: stopping', async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    const shown = await showFailure(client.asClient(), new PortalFailure('stopping', STOPPING_LINE), write);
    expect([shown, lines, client.report.mock.calls]).toEqual(['stopping', [STOPPING_LINE], []]);
  });

  it('shows any other PortalFailure and reports it once, with its reason and detail: failed', async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    const shown = await showFailure(client.asClient(), reportFailure, write);
    expect([shown, lines, client.report.mock.calls]).toEqual([
      'failed',
      ['✗ bad_status: /v1/demos answered HTTP 500\n'],
      [['bad_status', '/v1/demos 500']],
    ]);
  });

  it("shows the page's own exception with its message and reports it by its name alone", async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    const shown = await showFailure(client.asClient(), new SyntaxError('Unexpected token < in JSON'), write);
    expect([shown, lines, client.report.mock.calls]).toEqual([
      'failed',
      ['✗ exception: SyntaxError: Unexpected token < in JSON\n'],
      [['exception', 'SyntaxError']],
    ]);
  });

  it('shows a thrown value that is no Error by its type and its text', async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    expect(await showFailure(client.asClient(), 'just a string', write)).toBe('failed');
    expect([lines, client.report.mock.calls]).toEqual([
      ['✗ exception: string: just a string\n'],
      [['exception', 'string']],
    ]);
  });
});

describe('report (R6): once, never retried', () => {
  it('writes nothing once reported', async () => {
    const client = new FakeDaemonClient();
    const { lines, write } = written();
    await report(client.asClient(), 'timeout', '/v1/telemetry', write);
    expect([lines, client.report.mock.calls]).toEqual([[], [['timeout', '/v1/telemetry']]]);
  });

  it('says the daemon is unreachable when the report cannot connect', async () => {
    const client = new FakeDaemonClient();
    client.report.mockResolvedValueOnce('unreachable');
    const { lines, write } = written();
    await report(client.asClient(), 'stream_cut', '/v1/channel', write);
    expect([lines, client.report.mock.calls]).toEqual([[UNREACHABLE_LINE], [['stream_cut', '/v1/channel']]]);
  });

  it("shows the refused report's own line, and reports nothing more", async () => {
    const client = new FakeDaemonClient();
    client.report.mockResolvedValueOnce({ line: '✗ the failure could not be reported to the daemon: HTTP 500\n' });
    const { lines, write } = written();
    await report(client.asClient(), 'bad_status', '/v1/demos 500', write);
    expect([lines, client.report.mock.calls]).toEqual([
      ['✗ the failure could not be reported to the daemon: HTTP 500\n'],
      [['bad_status', '/v1/demos 500']],
    ]);
  });
});

describe('saveReturnedFile (agent-files R12a; portal R8)', () => {
  /** A document whose body's appends are recorded, the object URL calls mocked, and every click on an element. */
  function page() {
    const doc = new FakeDocument();
    const appended = vi.spyOn(doc.body, 'append');
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portal/1');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const clicked = vi.spyOn(FakeElement.prototype, 'click');
    return { doc, appended, created, revoked, clicked };
  }

  it('downloads the file, clicks a link to its object URL named as the file, then removes the link and revokes the URL', async () => {
    const { doc, appended, created, revoked, clicked } = page();
    const client = new FakeDaemonClient();
    const blob = new Blob(['hello world\n']);
    client.download.mockResolvedValueOnce({ ok: true, blob });
    const { lines, write } = written();
    expect(await saveReturnedFile(doc.asDocument(), client.asClient(), FILE, write)).toBe(true);
    const link: unknown = appended.mock.calls[0]?.[0];
    if (!(link instanceof FakeElement)) throw new Error('the page appended no link');
    expect([
      client.download.mock.calls,
      created.mock.calls,
      [link.tagName, link.getAttribute('href'), link.getAttribute('download')],
      clicked.mock.contexts,
      link.parentNode,
      doc.body.childNodes,
      revoked.mock.calls,
      lines,
    ]).toEqual([[[FILE]], [[blob]], ['A', 'blob:portal/1', 'notes.md'], [link], null, [], [['blob:portal/1']], []]);
  });

  it('writes a refused download’s rule and reports it when the refusal carries a report: false', async () => {
    const { doc, created } = page();
    const client = new FakeDaemonClient();
    client.download.mockResolvedValueOnce({
      ok: false,
      rule: 'the daemon answered HTTP 500: boom',
      report: { reason: 'bad_status', detail: '/v1/channel/files 500' },
    });
    const { lines, write } = written();
    expect(await saveReturnedFile(doc.asDocument(), client.asClient(), FILE, write)).toBe(false);
    expect([lines, client.report.mock.calls, created.mock.calls, doc.body.childNodes]).toEqual([
      ['✗ file notes.md: the daemon answered HTTP 500: boom\n'],
      [['bad_status', '/v1/channel/files 500']],
      [],
      [],
    ]);
  });

  it('writes a refusal without a report and reports nothing: false', async () => {
    const { doc } = page();
    const client = new FakeDaemonClient();
    client.download.mockResolvedValueOnce({ ok: false, rule: 'its sha256 is cd, not the ab the reply named' });
    const { lines, write } = written();
    expect(await saveReturnedFile(doc.asDocument(), client.asClient(), FILE, write)).toBe(false);
    expect([lines, client.report.mock.calls]).toEqual([
      ['✗ file notes.md: its sha256 is cd, not the ab the reply named\n'],
      [],
    ]);
  });

  it('shows and reports a download that throws, as showFailure does: false', async () => {
    const { doc } = page();
    const client = new FakeDaemonClient();
    client.download.mockRejectedValueOnce(reportFailure);
    const { lines, write } = written();
    expect(await saveReturnedFile(doc.asDocument(), client.asClient(), FILE, write)).toBe(false);
    expect([lines, client.report.mock.calls]).toEqual([
      ['✗ bad_status: /v1/demos answered HTTP 500\n'],
      [['bad_status', '/v1/demos 500']],
    ]);
  });
});

describe('persistedCheckbox (portal-scene-chat R9): the state lasts for the tab', () => {
  /** A checkbox, its window, and every state `apply` was given. */
  function box(stored?: string) {
    const win = new FakeWindow();
    if (stored !== undefined) win.sessionStorage.items.set('asha.portal.k', stored);
    const input = win.document.createElement('input');
    const applied: boolean[] = [];
    persistedCheckbox(win.asWindow(), asElement(input) as HTMLInputElement, 'asha.portal.k', (checked) => {
      applied.push(checked);
    });
    return { win, input, applied };
  }

  it('is restored checked from a stored 1, and applied at once', () => {
    const { input, applied } = box('1');
    expect([input.checked, applied]).toEqual([true, [true]]);
  });

  it('is unchecked with nothing stored, or anything stored but 1', () => {
    expect([box().input.checked, box().applied, box('0').input.checked, box('true').input.checked]).toEqual([
      false,
      [false],
      false,
      false,
    ]);
  });

  it('applies each change and writes it to session storage as 1 or 0', () => {
    const { win, input, applied } = box();
    input.checked = true;
    input.dispatch(new FakeEvent('change'));
    const afterOn = win.sessionStorage.getItem('asha.portal.k');
    input.checked = false;
    input.dispatch(new FakeEvent('change'));
    expect([applied, afterOn, win.sessionStorage.getItem('asha.portal.k')]).toEqual([[false, true, false], '1', '0']);
  });

  it('follows the box before a storage that refuses the write fails', () => {
    const { win, input, applied } = box();
    win.sessionStorage.refuse = true;
    input.checked = true;
    expect(() => input.dispatch(new FakeEvent('change'))).toThrow('QuotaExceededError: the storage refused the write');
    expect([applied, win.sessionStorage.items.size]).toEqual([[false, true], 0]);
  });
});
