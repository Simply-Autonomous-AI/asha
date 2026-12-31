// The project files a public repository carries (docs/plans/archive/oss-release.md R22–R24, R26, R27, R29, R38; A18, A20–A22):
// CONTRIBUTING.md with the contributor licence agreement's sentence, verbatim, and no link to CLA.md before gate G3;
// SECURITY.md's one channel and policy; the Code of Conduct as the Contributor Covenant 2.1 fetched, but its contact;
// the issue and pull-request templates; CLA.md absent until G3 records it; the CI workflow's every required property,
// each break named; package.json's fields; and THIRD_PARTY_LICENSES.md's packages and models against the lockfile and
// the catalogue.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { statusRows } from '../../tools/oss/pre-push.mjs';
import { INSTALL_STEP } from '../helpers/browser.js';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const PLAN = join(ROOT, 'docs', 'plans', 'archive', 'oss-release.md');
/** Gate G3's row, when the plans are here (the internal repository); a published clone has none to read. */
const g3 = (): string[] | undefined =>
  existsSync(PLAN) ? statusRows(readFileSync(PLAN, 'utf8')).find((r) => r[0] === 'gate G3') : undefined;

/** R22's sentence, verbatim. */
const CLA_SENTENCE =
  'Code, tests and documentation from outside SimplyAutonomous.AI, LLC are merged only after their author has signed the contributor licence agreement, which grants SimplyAutonomous.AI, LLC the right to license the contribution, commercially included.';
/** The Contributor Covenant 2.1 as fetched on 2026-10-16 from its site's Markdown, its sha256 (5,480 bytes). */
const COVENANT_SOURCE = 'https://www.contributor-covenant.org/version/2/1/code_of_conduct/code_of_conduct.md';
const COVENANT_SHA256 = '977d781349351fd7c1f076e4c7dc7de2a05b40e12c773542c3815dd4ce7f37ba';

describe('the files a public repository carries (oss-release R22–R24, R38; A18)', () => {
  it('has each of them', () => {
    const files = [
      'CONTRIBUTING.md',
      'SECURITY.md',
      'CODE_OF_CONDUCT.md',
      'THIRD_PARTY_LICENSES.md',
      'TERMS.md',
      'PRIVACY.md',
      '.github/ISSUE_TEMPLATE/bug_report.md',
      '.github/ISSUE_TEMPLATE/feature_request.md',
      '.github/pull_request_template.md',
      '.github/workflows/check.yml',
    ];
    expect(files.filter((f) => !existsSync(join(ROOT, f)))).toEqual([]);
  });

  it("CONTRIBUTING.md's agreement section holds the sentence verbatim, and from gate G3 on the link to CLA.md and the How to sign: and Where signatures are kept: paragraphs, and nothing else", () => {
    const text = read('CONTRIBUTING.md');
    const start = text.indexOf('\n## The contributor licence agreement\n');
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf('\n## ', start + 1);
    const section = end === -1 ? text.slice(start) : text.slice(start, end);
    // Its paragraphs, the two R22 names by their opening words alone (step 8 wrote them from what G3 settled).
    const paragraphs = section
      .split('\n\n')
      .slice(1)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph !== '')
      .map((paragraph) => /^(How to sign:|Where signatures are kept:) /.exec(paragraph)?.[1] ?? paragraph);
    const recorded = g3() !== undefined || existsSync(join(ROOT, 'CLA.md'));
    expect(paragraphs).toEqual(
      recorded
        ? [CLA_SENTENCE, 'The agreement is [CLA.md](./CLA.md).', 'How to sign:', 'Where signatures are kept:']
        : [CLA_SENTENCE],
    );
    for (const what of [
      'npm run docs',
      'npm run check',
      'gitleaks',
      'npm run decisions',
      'No key, credential or personal data',
    ])
      expect(text, what).toContain(what);
  });

  it('CLA.md is absent before gate G3 is recorded, and from it on has the sha256 its row records (R38)', () => {
    if (g3() === undefined && existsSync(PLAN)) expect(existsSync(join(ROOT, 'CLA.md'))).toBe(false);
    const row = g3();
    if (row !== undefined)
      expect(row.join(' ')).toContain(
        createHash('sha256')
          .update(readFileSync(join(ROOT, 'CLA.md')))
          .digest('hex'),
      );
    expect(existsSync(PLAN) || existsSync(join(ROOT, 'CLA.md')) === read('CONTRIBUTING.md').includes('CLA.md')).toBe(
      true,
    );
  });

  it('SECURITY.md gives one channel and "the latest release only", links what asha guards, and gives neither GitHub\'s private reporting nor a time to answer', () => {
    const text = read('SECURITY.md');
    expect(text).toContain('**admin@SimplyAutonomous.AI**');
    expect(text).toContain('Please do not open a public issue');
    expect(text).toContain('The latest release only.');
    expect(text.toLowerCase()).not.toContain('private vulnerability reporting');
    expect(text).not.toMatch(/\b\d+\s*(?:hours?|days?|weeks?|business days)\b/i);
    for (const guard of ['`127.0.0.1`', 'needs a credential', "reach no port of your Mac but the daemon's"])
      expect(text, guard).toContain(guard);
    // R23: what asha guards, "with links", each to a page the tree holds.
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => present(m[1], "a link's target"));
    expect({ links, missing: links.filter((link) => !existsSync(join(ROOT, link))) }).toEqual({
      links: ['./docs/architecture/index.md', './docs/testing/index.md'],
      missing: [],
    });
  });

  it('CODE_OF_CONDUCT.md is the Contributor Covenant 2.1 as fetched, but for its contact, admin@SimplyAutonomous.AI', () => {
    const text = read('CODE_OF_CONDUCT.md');
    expect(text.split('admin@SimplyAutonomous.AI')).toHaveLength(2);
    const fetched = text.replace('admin@SimplyAutonomous.AI', '[INSERT CONTACT METHOD]');
    expect([COVENANT_SOURCE, createHash('sha256').update(fetched).digest('hex')]).toEqual([
      COVENANT_SOURCE,
      COVENANT_SHA256,
    ]);
  });

  it('the bug template asks for the status, the Mac and the commands, and warns about keys; the pull-request template is the definition of done', () => {
    const bug = read('.github/ISSUE_TEMPLATE/bug_report.md');
    for (const what of ['asha --status', 'macOS version', 'Chip', 'The commands you ran', 'Never paste a key'])
      expect(bug, what).toContain(what);
    const pr = read('.github/pull_request_template.md');
    expect(pr).toContain('- [ ] I have signed the contributor licence agreement (CONTRIBUTING.md).');
    for (const what of ['Tests', 'npm run docs', 'npm run check']) expect(pr, what).toContain(what);
    expect(pr.toLowerCase()).not.toMatch(/signed-off-by|sign-off|\bdco\b/);
  });
});

/**
 * Each checkout step of `workflow` that keeps the job's token for git in every later step, named (the cleanup review's
 * R2-SECURITY-002: no later step needs it).
 */
function checkoutProblems(workflow: string): string[] {
  return [...workflow.matchAll(/^ {6}- uses: actions\/checkout@\S+\n((?: {8}.*\n)*)/gm)]
    .map((m) => m[1] ?? '')
    .filter((step) => !step.includes('        with:\n') || !step.includes('          persist-credentials: false\n'))
    .map(() => "actions/checkout keeps the job's token for every later step: no persist-credentials: false");
}

/** Each property R26 requires that `workflow` lacks, named; and each checkout that keeps the job's token. */
function workflowProblems(workflow: string): string[] {
  const problems: string[] = [];
  // Not on a tag: a release pushes main and its tag at one commit, and the tag's run only repeated main's (2026-12-30).
  if (!/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n\n/m.test(workflow))
    problems.push('not on push to main alone and pull_request');
  if (!/^permissions:\n {2}contents: read$/m.test(workflow)) problems.push('no permissions: contents: read');
  const jobs = [...workflow.matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n?)*)/gm)].filter((m) =>
    (m[2] ?? '').includes('runs-on:'),
  );
  if (jobs.length === 0) problems.push('no job');
  for (const job of jobs) {
    const body = job[2] ?? '';
    if (!body.includes('if: ${{ !github.event.repository.private }}'))
      problems.push(`${String(job[1])}: runs in a private repository`);
    if (!/runs-on: macos-15$/m.test(body)) problems.push(`${String(job[1])}: not on macos-15`);
  }
  problems.push(...checkoutProblems(workflow));
  for (const m of workflow.matchAll(/uses: ([^\s@]+)@(\S+)/g))
    if (!/^[0-9a-f]{40}$/.test(m[2] ?? ''))
      problems.push(`${String(m[1])} pinned by ${String(m[2])}, not a full commit sha`);
  problems.push(...stepProblems(workflow));
  return problems;
}

/**
 * The steps R26 allows, in order: the checks that do not depend on the machine (the owner, 2026-11-29: the unit and
 * integration tests, which GitHub's runner failed on its own memory, home folder, speed and installed tools, run only
 * in the full gate before a publish).
 */
const CI_STEPS = [
  'npm ci',
  'npm run lint',
  'npm run lint:unused',
  'npm run format:check',
  'npm run typecheck',
  'brew install gitleaks',
  'npm run scan:secrets',
];

/** Each step R26 requires that `workflow` lacks, and each it does not allow, named; the scan runs after gitleaks. */
function stepProblems(workflow: string): string[] {
  const steps = [...workflow.matchAll(/^ {6}- run: (.*)$/gm)].map((m) => present(m[1], 'a step'));
  const problems = [
    ...CI_STEPS.filter((step) => !steps.includes(step)).map((step) => `no step: ${step}`),
    ...steps.filter((step) => !CI_STEPS.includes(step)).map((step) => `a step R26 does not allow: ${step}`),
  ];
  const gitleaks = steps.indexOf('brew install gitleaks');
  const scan = steps.indexOf('npm run scan:secrets');
  if (gitleaks !== -1 && scan !== -1 && gitleaks > scan)
    problems.push('npm run scan:secrets runs before gitleaks is installed');
  return problems;
}

describe('the CI workflow (oss-release R26, A20)', () => {
  const workflow = read('.github/workflows/check.yml');

  it('has every property R26 requires', () => {
    expect(workflowProblems(workflow)).toEqual([]);
    expect([...workflow.matchAll(/^ {6}- run: (.*)$/gm)].map((m) => m[1])).toEqual(CI_STEPS);
  });

  it("names each break: the private guard, the permissions, an action pinned by a tag, checkout's kept token and gitleaks' install", () => {
    expect(workflowProblems(workflow.replace('    if: ${{ !github.event.repository.private }}\n', ''))).toEqual([
      'check: runs in a private repository',
    ]);
    expect(workflowProblems(workflow.replace('permissions:\n  contents: read\n', ''))).toEqual([
      'no permissions: contents: read',
    ]);
    expect(workflowProblems(workflow.replace(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v7'))).toEqual([
      'actions/checkout pinned by v7, not a full commit sha',
    ]);
    expect(workflowProblems(workflow.replace('          persist-credentials: false\n', ''))).toEqual([
      "actions/checkout keeps the job's token for every later step: no persist-credentials: false",
    ]);
    expect(workflowProblems(workflow.replace('      - run: brew install gitleaks\n', ''))).toEqual([
      'no step: brew install gitleaks',
    ]);
  });

  // The rest of R26's properties, each broken alone (the cleanup review's R2-SEM-118).
  it.each([
    ['no pull_request trigger', '  pull_request:\n', '', ['not on push to main alone and pull_request']],
    ['no push trigger', '  push:\n    branches: [main]\n', '', ['not on push to main alone and pull_request']],
    ['a push of any branch or tag', '    branches: [main]\n', '', ['not on push to main alone and pull_request']],
    [
      'a push of a tag',
      '    branches: [main]\n',
      "    branches: [main]\n    tags: ['v*']\n",
      ['not on push to main alone and pull_request'],
    ],
    ['another runner', 'runs-on: macos-15\n', 'runs-on: macos-14\n', ['check: not on macos-15']],
    ['no job with a runner', '    runs-on: macos-15\n', '', ['no job']],
    ...CI_STEPS.filter((step) => step !== 'brew install gitleaks').map((step): [string, string, string, string[]] => [
      `no ${step} step`,
      `      - run: ${step}\n`,
      '',
      [`no step: ${step}`],
    ]),
    [
      'the secret scan before gitleaks is installed',
      '      - run: brew install gitleaks\n      - run: npm run scan:secrets\n',
      '      - run: npm run scan:secrets\n      - run: brew install gitleaks\n',
      ['npm run scan:secrets runs before gitleaks is installed'],
    ],
  ])('names %s', (_, from, to, problems) => {
    const broken = workflow.replace(from, to);
    expect(broken, `${from}: nothing to break`).not.toBe(workflow);
    expect(workflowProblems(broken)).toEqual(problems);
  });

  // The owner, 2026-11-29: GitHub's macos-15 runner (3 CPUs, 7 GiB, a fresh home, no Homebrew Python packages) failed
  // 37 to 48 unit tests of 0.2.8 on the machine's own figures. Those suites run in the gate, not there.
  it.each([
    'npm test',
    'npm run test:integration',
    'brew install python@3.14',
    'brew install numpy pillow',
    INSTALL_STEP,
    'npx playwright install chromium',
  ])('names a step that depends on the machine: %s', (step) => {
    expect(workflowProblems(`${workflow}      - run: ${step}\n`)).toEqual([`a step R26 does not allow: ${step}`]);
  });

  it("tells a contributor to install the browsers the browser tests check for, README.md's and CONTRIBUTING.md's `npx playwright-core install` line, not `npx playwright install`", () => {
    // v0.2.2's CI ran `npx playwright install chromium`: the latest playwright's full Chromium, not playwright-core's
    // pinned headless shell and Firefox, so every browser test failed (2026-10-18). The workflow no longer runs the
    // browser tests; the two files still tell a contributor how to install what they need.
    for (const file of ['README.md', 'CONTRIBUTING.md']) {
      const text = read(file).replace(/\n\s*/g, ' ');
      expect(text, file).toContain(`(\`${INSTALL_STEP}\`)`);
      expect(text, file).not.toMatch(/npx playwright install/);
    }
  });
});

describe('package.json (oss-release R27, A21)', () => {
  const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
  const gate = (name: string): string[] | undefined =>
    existsSync(PLAN) ? statusRows(readFileSync(PLAN, 'utf8')).find((r) => r[0] === name) : undefined;

  it('is named asha, private, under LICENSE, by the company, with a description and keywords', () => {
    expect([pkg['name'], pkg['private'], pkg['license']]).toEqual(['asha', true, 'SEE LICENSE IN LICENSE']);
    // R27: the company's name now (the owner, 2026-10-11), and from gate G1 on its name as filed, which G1's row gives.
    const g1 = gate('gate G1');
    const filed = g1 === undefined ? undefined : /^The company is filed: \*([^*]+)\*/.exec(g1[2] ?? '')?.[1];
    expect({ author: pkg['author'], filed }).toEqual({
      author: 'SimplyAutonomous.AI, LLC <admin@simplyautonomous.ai>',
      filed: g1 === undefined ? undefined : 'SimplyAutonomous.AI, LLC',
    });
    expect(typeof pkg['description']).toBe('string');
    expect(pkg['keywords']).toEqual(expect.arrayContaining(['agents', 'multi-agent']));
  });

  // R27: none of the three before gate G2, and from it on the organization's repository. G2 is recorded, and the
  // published tree, which holds no plans, is the organization's: there, as here, the three are asserted. The
  // repository moved to the organization Simply-Autonomous-AI on 2026-10-18 (the plan's status row of that day);
  // each named the old account's address until then, whose redirects end if an asha is made there again.
  it("carries no repository, homepage or bugs before gate G2, and from it on the organization's, which the README clones", () => {
    const fields = Object.fromEntries(
      ['repository', 'homepage', 'bugs'].filter((k) => k in pkg).map((k) => [k, pkg[k]]),
    );
    const recorded = gate('gate G2') !== undefined || !existsSync(PLAN);
    expect(fields).toEqual(
      recorded
        ? {
            repository: 'https://github.com/Simply-Autonomous-AI/asha',
            homepage: 'https://github.com/Simply-Autonomous-AI/asha#readme',
            bugs: 'https://github.com/Simply-Autonomous-AI/asha/issues',
          }
        : {},
    );
    expect(
      read('README.md')
        .split('\n')
        .filter((line) => line.startsWith('git clone ')),
    ).toEqual(['git clone https://github.com/Simply-Autonomous-AI/asha.git']);
  });
});

describe('THIRD_PARTY_LICENSES.md (oss-release R29, A22)', () => {
  const text = read('THIRD_PARTY_LICENSES.md');
  const lock = JSON.parse(read('package-lock.json')) as {
    packages: Record<string, { version?: string; license?: string; dev?: boolean }>;
  };
  const rowsOf = (heading: string): string[][] => {
    const start = text.indexOf(`\n## ${heading}\n`);
    const end = text.indexOf('\n## ', start + 1);
    return text
      .slice(start, end)
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('|---'))
      .slice(1)
      .map((l) => l.slice(2, -2).split(' | '));
  };

  it('lists every production package of the lockfile with its version and licence, and no other', () => {
    const want = Object.entries(lock.packages)
      .filter(([path, p]) => path !== '' && p.dev !== true)
      .map(([path, p]) => [`\`${path.replace(/^node_modules\//, '')}\``, String(p.version), String(p.license)])
      .sort((a, b) => byCodeUnit(String(a[0]), String(b[0])));
    expect(rowsOf('Packages asha runs with').sort((a, b) => byCodeUnit(String(a[0]), String(b[0])))).toEqual(want);
  });

  it('counts every development package under its licence, and names each of them once', () => {
    // Per licence, the lockfile's paths and their distinct names: a package installed at two paths
    // (eslint-visitor-keys) is counted twice and named once.
    const byLicence = new Map<string, { paths: number; names: Set<string> }>();
    for (const [path, p] of Object.entries(lock.packages))
      if (path !== '' && p.dev === true) {
        const licence = p.license ?? 'none declared';
        const row = byLicence.get(licence) ?? { paths: 0, names: new Set<string>() };
        row.paths += 1;
        row.names.add(path.replace(/^.*node_modules\//, ''));
        byLicence.set(licence, row);
      }
    const want = [...byLicence]
      .sort(([a], [b]) => byCodeUnit(a, b))
      .map(([licence, { paths, names }]) => [
        licence,
        `${String(paths)}: ${[...names]
          .sort(byCodeUnit)
          .map((name) => `\`${name}\``)
          .join(', ')}`,
      ]);
    expect(rowsOf('Packages used only to build and test')).toEqual(want);
  });

  it("lists every catalogue model with its repository, revision, licence, the licence file's address and the catalogue's check of it", () => {
    const catalogue = readdirSync(join(ROOT, 'catalogue'))
      .filter((f) => f.endsWith('.json'))
      .sort(byCodeUnit)
      .map(
        (f) =>
          JSON.parse(read(join('catalogue', f))) as {
            id: string;
            repo: string;
            revision: string;
            license: { id: string; source: string; verified: string };
          },
      );
    expect(catalogue.length).toBeGreaterThan(5);
    // Every column but the licence file's copyright line, which only the file at Hugging Face holds; of the Read
    // column, the catalogue's date of its own licence check (license.verified), the date the file was read only by
    // its form.
    expect(
      rowsOf('Models').map((r) => [r.length, ...r.slice(0, 5), r[6]?.replace(/^\d{4}-\d{2}-\d{2} \(/, '<read> (')]),
    ).toEqual(
      catalogue.map((c) => [
        7,
        `\`${c.id}\``,
        `\`${c.repo}\``,
        `\`${c.revision}\``,
        c.license.id,
        `<${c.license.source}>`,
        `<read> (catalogue ${c.license.verified})`,
      ]),
    );
  });
});
