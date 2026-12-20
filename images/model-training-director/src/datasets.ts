// A public dataset's licence, read by two members and decided by rule (docs/plans/archive/model-training-team.md R20, R20a,
// R28; A18's director half): the eval-builder's reading and the analyst's, each in its answer form, the licence
// file's text, and the specification's accepted identifiers. The harness records the reading without making it: a
// dataset is used only when both agree it permits the use, the quoted clause is in the text and the identifier is one
// the job writer listed; anything else leaves it out, with its reason.

/** `LICENCE <id> PERMITS evaluation "<quoted clause>"` or `LICENCE unclear` (the answer forms). Tester:
 * https://regex101.com/?regex=%5ELICENCE%20(%5CS%2B)%20PERMITS%20evaluation%20%22(.%2B)%22%24&testString=LICENCE%20mit%20PERMITS%20evaluation%20%22Permission%20is%20hereby%20granted%22 */
const READING = /^LICENCE (\S+) PERMITS evaluation "(.+)"$/;
/** `CONFIRM <licence id>` (the analyst's form): matches "CONFIRM mit"; rejects "CONFIRM" and "CONFIRM a b". Tester:
 * https://regex101.com/?regex=%5ECONFIRM%20(%5CS%2B)%24&testString=CONFIRM%20mit%0ACONFIRM%0ACONFIRM%20a%20b */
const CONFIRM = /^CONFIRM (\S+)$/;

export type DatasetUse = 'evaluation-only' | 'training';

export type LicenceDecision =
  | { readonly use: true; readonly licence: string; readonly clause: string }
  | { readonly use: false; readonly reason: string };

/**
 * Whether a staged dataset may be used (R20a). `reading` is the eval-builder's last line, `check` the analyst's;
 * `permissive` is the pack's `licences/permissive.json`, which a `training` dataset's identifier must also be in.
 */
export function licenceDecision(
  reading: string,
  check: string,
  licenceText: string,
  accepted: readonly string[],
  use: DatasetUse,
  permissive: readonly string[],
): LicenceDecision {
  if (reading === 'LICENCE unclear') return { use: false, reason: 'the eval-builder found the licence unclear' };
  const read = READING.exec(reading);
  if (read === null) return { use: false, reason: 'the eval-builder gave no licence reading' };
  const [, licence, clause] = read as unknown as [string, string, string];
  if (check.startsWith('REJECT ')) return { use: false, reason: 'the analyst rejected the reading' };
  const confirmed = CONFIRM.exec(check);
  if (confirmed === null) return { use: false, reason: 'the analyst found the licence unclear' };
  if (confirmed[1] !== licence)
    return { use: false, reason: `the analyst read ${String(confirmed[1])}, the eval-builder ${licence}` };
  if (!licenceText.includes(clause)) return { use: false, reason: 'the quoted clause is not in the licence text' };
  if (!accepted.includes(licence)) return { use: false, reason: `${licence} is not in data.publicLicences` };
  if (use === 'training' && !permissive.includes(licence))
    return { use: false, reason: `${licence} is not in licences/permissive.json, as a training dataset's must be` };
  return { use: true, licence, clause };
}
