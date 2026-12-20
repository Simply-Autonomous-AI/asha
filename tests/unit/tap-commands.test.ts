// No published page gives a Homebrew tap command but the one public tap's (docs/plans/archive/oss-release.md R31, A24; debt
// D12): every Markdown file the export ships is read, and any other install from a tap, or a command that adds or
// creates a tap, fails, named by file and line.

// The header above is the Testing page's row (tools/docs/unit-table.mts), so it names no forbidden example; the detail:
//
// No published page gives a Homebrew tap command but the one public tap's (docs/plans/archive/oss-release.md R31, A24; debt
// D12): on a Mac without the tap a `brew install <account>/tap/<formula>` installs whatever holds that name on GitHub, so
// only a name the owner holds may be given. Since the owner's answer `console-public-tap-release` (a), 2026-11-27, that
// is exactly `brew install simply-autonomous-ai/tap/asha` (the organization Simply-Autonomous-AI, its repository
// homebrew-tap), and the Releases section of Deployments gives it. Every Markdown file the export ships
// (tools/oss/manifest.json; in a published clone, every tracked one) is read, and any other install from a tap,
// `brew tap` or `brew tap-new` fails, named by file and line. The maintainers' local tap procedure is in the internal
// brew-install plan.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readManifest, shipped } from '../../tools/oss/manifest.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const TAP_COMMAND = /\bbrew (?:install [^\s/`'"]+\/tap\/[^\s`'"]+|tap(?:-new)?\b)/g;
/** The one tap command a page may give: the public tap of the organization the owner holds (R31, amended 2026-11-27). */
const PUBLIC_INSTALL = 'brew install simply-autonomous-ai/tap/asha';

/** `file:line: command` for each tap command in `text`, the content of `file`, but the public tap's install. */
function tapCommands(file: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, i) =>
      [...line.matchAll(TAP_COMMAND)]
        .filter((m) => m[0] !== PUBLIC_INSTALL)
        .map((m) => `${file}:${String(i + 1)}: ${m[0]}`),
    );
}

/** The Releases section of Deployments: from its heading to the next second-level heading. */
function releasesSection(text: string): string {
  const start = text.indexOf('\n## Releases {#release}\n');
  if (start === -1) throw new Error('docs/deployments/index.md has no "## Releases {#release}" heading');
  const end = text.indexOf('\n## ', start + 1);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

describe('no published page gives a tap command (oss-release R31, A24)', () => {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f !== '');
  const pages = shipped(readManifest(ROOT), tracked);

  it('reads every shipped Markdown file: the README, the root files, the guidance and docs/ but the plans', () => {
    expect(pages).toEqual(
      expect.arrayContaining([
        'README.md',
        'AGENTS.md',
        'rules/project.md',
        'docs/deployments/index.md',
        'docs/cli/guide.md',
      ]),
    );
    expect(pages.filter((f) => f.startsWith('docs/plans/'))).toEqual([]);
  });

  it("finds no brew install <account>/tap/<formula> but the public tap's, and no brew tap or brew tap-new, in any of them", () => {
    expect(pages.flatMap((f) => tapCommands(f, readFileSync(join(ROOT, f), 'utf8')))).toEqual([]);
  });

  it('names a planted install from a tap and a planted tap-new by file and line, and leaves other brew commands alone', () => {
    const planted = [
      'brew install llama.cpp colima docker',
      '$ brew install someone/tap/asha',
      'run `brew tap-new x/y` first, then brew tap x/y',
      'brew trust --tap x/y; brew untap x/y',
    ].join('\n');
    expect(tapCommands('docs/x.md', planted)).toEqual([
      'docs/x.md:2: brew install someone/tap/asha',
      'docs/x.md:3: brew tap-new',
      'docs/x.md:3: brew tap',
    ]);
  });

  it("lets exactly the public tap's install through: another account, its case, another formula or a tap command fails", () => {
    const planted = [
      'brew install simply-autonomous-ai/tap/asha',
      'brew install simplyautonomous/tap/asha',
      'brew install Simply-Autonomous-AI/tap/asha',
      'brew install simply-autonomous-ai/tap/asha-engine',
      'brew install simplyautonomous-ai/tap/asha',
      'brew tap simply-autonomous-ai/tap',
    ].join('\n');
    expect(tapCommands('docs/x.md', planted)).toEqual([
      'docs/x.md:2: brew install simplyautonomous/tap/asha',
      'docs/x.md:3: brew install Simply-Autonomous-AI/tap/asha',
      'docs/x.md:4: brew install simply-autonomous-ai/tap/asha-engine',
      'docs/x.md:5: brew install simplyautonomous-ai/tap/asha',
      'docs/x.md:6: brew tap',
    ]);
  });

  it('the Releases section of Deployments gives the public install command, once, and no other tap command', () => {
    const section = releasesSection(readFileSync(join(ROOT, 'docs', 'deployments', 'index.md'), 'utf8'));
    expect({
      installs: [...section.matchAll(TAP_COMMAND)].map((m) => m[0]),
      others: tapCommands('docs/deployments/index.md', section),
    }).toEqual({ installs: [PUBLIC_INSTALL], others: [] });
  });
});
