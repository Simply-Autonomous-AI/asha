// The Homebrew formulas a release writes (tools/release/pack.mts), from the one template beside this file (asha.rb.in):
// the local tap's, whose url is the tarball on disk (docs/plans/archive/brew-install.md R7), and, since the owner's
// answer `console-public-tap-release` (a) of 2026-11-27 (docs/plans/archive/oss-release.md R31 as amended), the public tap's,
// whose url is the GitHub Release's asset. Both pin the same tarball's sha256, so the public formula is the one the
// release whose tarball is uploaded wrote: the release oss:check runs in the export's clone (Deployments § publish).

/** The published repository; package.json's `repository` names the same (tests/unit/release.test.ts holds the two equal). */
export const PUBLIC_REPOSITORY = 'https://github.com/Simply-Autonomous-AI/asha';

/** Where the public formula is written in the release's folder: the tap repository's own path under `tap/`. */
export const PUBLIC_FORMULA = 'tap/Formula/asha.rb';

/** A release version, exactly major.minor.patch: anything else names no tag and no asset. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/** The url of the Release asset asha-<version>.tar.gz on the tag v<version>; throws for any other version shape. */
export function publicTarballUrl(version: string): string {
  if (!RELEASE_VERSION.test(version))
    throw new Error(`the release version "${version}" is not major.minor.patch, so it names no Release asset`);
  return `${PUBLIC_REPOSITORY}/releases/download/v${version}/asha-${version}.tar.gz`;
}

/** `template` with each {{key}} replaced by `values[key]`; throws, naming `templatePath`, for a key not supplied. */
export function renderFormula(
  template: string,
  values: Readonly<Record<string, string>>,
  templatePath: string,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`${templatePath} names {{${key}}}, which the release does not supply`);
    return value;
  });
}
