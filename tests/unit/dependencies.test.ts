// The dependency guard (docs/plans/archive/otel-traces.md R8, A5): the harness's only
// runtime dependencies are the four OpenTelemetry packages the owner approved
// (2026-09-27), and every package they bring is pinned, hashed, free of
// install scripts, permissively licensed, and has its licence on record in
// the durable docs. The agent images never run npm or reach the network.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { committedDockerfiles } from '../helpers/tree-tables.js';
import { hostPython314 } from '../helpers/host-platform.js';

const REPO = resolve(import.meta.dirname, '..', '..');

/** R8: exactly these direct dependencies, at these versions. */
const APPROVED: Readonly<Record<string, string>> = {
  '@opentelemetry/api': '1.9.1',
  '@opentelemetry/core': '2.11.0',
  '@opentelemetry/exporter-trace-otlp-http': '0.222.0',
  '@opentelemetry/sdk-trace': '2.11.0',
};

/** The eleven installed packages of the plan's Justification table (docs/plans/archive/otel-traces.md), as lockfile paths. */
const ELEVEN = [
  'api',
  'api-logs',
  'core',
  'exporter-trace-otlp-http',
  'otlp-exporter-base',
  'otlp-transformer',
  'resources',
  'sdk-logs',
  'sdk-metrics',
  'sdk-trace',
  'semantic-conventions',
].map((n) => `node_modules/@opentelemetry/${n}`);

/** The permissive licences the owner set for modules (extension-modules R26). */
const PERMISSIVE = ['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD'];

/** Where each package's licence is recorded: a table row on the Architecture page's logs section. */
const LICENCE_PAGE = 'docs/architecture/index.md';
const LICENCE_ROW =
  /^\| `(@[a-z0-9-]+\/[a-z0-9.-]+|[a-z0-9.-]+)` \| (\S+) \| (\S+) \| \[LICENSE\]\((https:\/\/\S+)\) \| (\d{4}-\d{2}-\d{2}) \|.*$/gm;

interface LockEntry {
  version?: string;
  integrity?: string;
  license?: string;
  dev?: boolean;
  hasInstallScript?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface Inputs {
  readonly manifest: { dependencies?: Record<string, string> };
  readonly lock: { packages: Record<string, LockEntry> };
  readonly licencePage: string;
  readonly dockerfiles: Readonly<Record<string, string>>;
}

function readInputs(): Inputs {
  return {
    manifest: JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as Inputs['manifest'],
    lock: JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')) as Inputs['lock'],
    licencePage: readFileSync(join(REPO, LICENCE_PAGE), 'utf8'),
    dockerfiles: committedDockerfiles(REPO),
  };
}

/** The direct dependencies: none unapproved, and every approved one pinned exactly. */
function directDependencyProblems(manifest: Inputs['manifest']): string[] {
  const problems: string[] = [];
  const direct = manifest.dependencies ?? {};
  for (const name of Object.keys(direct))
    if (!(name in APPROVED)) problems.push(`${name}: a dependency R8 does not approve`);
  for (const [name, version] of Object.entries(APPROVED)) {
    if (direct[name] !== version)
      problems.push(`${name}: package.json must pin exactly ${version}, not ${JSON.stringify(direct[name])}`);
  }
  return problems;
}

/**
 * What installing a package brings with it: its dependencies, and its peers not marked optional — the edges the
 * images' staging walk follows (agentPackagePaths, src/daemon/images/index.ts), so the guard checks what they get.
 */
function installedWith(entry: LockEntry): string[] {
  const peers = Object.keys(entry.peerDependencies ?? {}).filter(
    (name) => entry.peerDependenciesMeta?.[name]?.optional !== true,
  );
  return [...Object.keys(entry.dependencies ?? {}), ...peers];
}

/**
 * Where the lockfile installs `name` for the package at `from`: the nearest `node_modules/<name>` up the tree — under
 * `from`, then under each package enclosing it, then at the top level — as Node's require looks (Module._nodeModulePaths,
 * run on Node v22.13.1 on 2026-10-23: `…/a/node_modules/b/node_modules`, `…/a/node_modules`, `…/node_modules` for
 * `…/node_modules/a/node_modules/b`) and as agentPackagePaths resolves. Node also tries `node_modules/@scope/node_modules`
 * for a scoped package, a folder npm never installs into; the staging walk does not, nor does this. Undefined when the
 * lockfile holds none of them.
 */
function resolveDependency(packages: Record<string, LockEntry>, from: string, name: string): string | undefined {
  let base = from;
  while (base !== '') {
    const candidate = `${base}/node_modules/${name}`;
    if (packages[candidate] !== undefined) return candidate;
    const cut = base.lastIndexOf('/node_modules/');
    base = cut < 0 ? '' : base.slice(0, cut);
  }
  const top = `node_modules/${name}`;
  return packages[top] === undefined ? undefined : top;
}

/**
 * The closure: every package under node_modules/@opentelemetry/, and every package those reach, however deep, through
 * {@link installedWith}, each resolved by {@link resolveDependency}; and the one problem the walk itself finds, a
 * dependency missing from package-lock.json.
 */
function expandClosure(packages: Record<string, LockEntry>): { closure: Set<string>; problems: string[] } {
  const problems: string[] = [];
  const closure = new Set(Object.keys(packages).filter((p) => p.startsWith('node_modules/@opentelemetry/')));
  // A Set's iterator visits the members added while it runs (ECMAScript's Set iterator), so every package reached is
  // walked in its turn; a copy of the seeds walked them one level only (the cleanup unit-test review's R1-SEM-027).
  for (const path of closure) {
    for (const name of installedWith(present(packages[path], path))) {
      const found = resolveDependency(packages, path, name);
      if (found === undefined) problems.push(`${name}: needed by ${path} but not in package-lock.json`);
      else closure.add(found);
    }
  }
  return { closure, problems };
}

/** Every licence row of the Architecture page's logs section, by `<name>@<version>`. */
function licenceRows(licencePage: string): Map<string, { version: string; licence: string; url: string }> {
  const rows = new Map<string, { version: string; licence: string; url: string }>();
  for (const m of licencePage.matchAll(LICENCE_ROW)) {
    const name = present(m[1], 'the licence row name');
    const version = present(m[2], 'the licence row version');
    const licence = present(m[3], 'the licence row licence');
    const url = present(m[4], 'the licence row URL');
    rows.set(`${name}@${version}`, { version, licence, url });
  }
  return rows;
}

/** The problems of one closure member: an inexact version, a missing hash, an install script, dev, licence, or its row. */
function closureEntryProblems(
  path: string,
  packages: Record<string, LockEntry>,
  rows: Map<string, { version: string; licence: string; url: string }>,
): string[] {
  const problems: string[] = [];
  const entry = present(packages[path], path);
  const name = path.replace(/^.*node_modules\//, '');
  const id = `${name}@${String(entry.version)}`;
  if (!/^\d+\.\d+\.\d+$/.test(entry.version ?? ''))
    problems.push(`${name}: version ${JSON.stringify(entry.version)} in package-lock.json is not exact`);
  if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-'))
    problems.push(`${id}: no sha512 integrity hash in package-lock.json`);
  if (entry.hasInstallScript === true) problems.push(`${id}: has an install script`);
  if (entry.dev === true) problems.push(`${id}: marked dev, but it is in the agents' production closure`);
  if (!PERMISSIVE.includes(entry.license ?? ''))
    problems.push(`${id}: licence ${JSON.stringify(entry.license)} is not on the permissive list`);
  const row = rows.get(id);
  if (row === undefined) problems.push(`${id}: no licence row on ${LICENCE_PAGE}`);
  else if (row.licence !== entry.license)
    problems.push(`${id}: ${LICENCE_PAGE} records ${row.licence}, package-lock.json ${String(entry.license)}`);
  return problems;
}

/** The spaces Go's unicode.IsSpace counts, which BuildKit trims a line's leading blanks by: JavaScript's \s less U+FEFF, plus U+0085. */
const GO_SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LEADING_SPACE = new RegExp(`^[${GO_SPACE}]+`);
/** BuildKit's line continuation for its default escape, `\` (setEscapeToken): one escape ending the line, blanks after it allowed. */
const CONTINUATION = /([^\\])\\[ \t]*$|^\\[ \t]*$/;
/** A parser directive, of a line with its leading blanks trimmed: `#`, blanks, then directives.go's directiveRegexp (RE2's \s is [\t\n\f\r ]). */
const DIRECTIVE = new RegExp(
  `^#[${GO_SPACE}]*([a-zA-Z][a-zA-Z0-9]*)[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(.+?)[\\t\\n\\f\\r ]*$`,
);

/** A line without the CRs that end it, as BuildKit's trimNewline leaves it (parser.go). */
function withoutTrailingCRs(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === '\r') end -= 1;
  return line.slice(0, end);
}

/** A Dockerfile's instructions as BuildKit reads them, or why the guard will not read it. */
type DockerfileReading =
  { readonly refusal: string } | { readonly refusal?: undefined; readonly instructions: readonly string[] };

/**
 * The parser directive that would make BuildKit read the file otherwise than the guard does, or undefined. Directives
 * are read only on the file's first lines, up to the first that is not one (directives.go, DirectiveParser.ParseLine):
 * `escape` changes the continuation character from `\`, and `syntax` names another frontend, which BuildKit pulls from
 * a registry and reads the file with; `check` changes neither.
 */
function directiveRefusal(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const name = DIRECTIVE.exec(line.replace(LEADING_SPACE, ''))?.[1]?.toLowerCase();
    if (name !== 'check' && name !== 'escape' && name !== 'syntax') return undefined;
    if (name !== 'check')
      return `it has the parser directive "${line.trim()}": the guard reads a Dockerfile only as BuildKit's own frontend does, with \\ as its escape`;
  }
  return undefined;
}

/**
 * The instruction that starts at `lines[start]`, its leading blanks trimmed, with the index of its last line: while a
 * line ends in the escape, the escape (and any blanks after it) is dropped and the next line joined with no separator,
 * its own leading blanks kept; a comment line or an empty one inside it is skipped, and the instruction goes on past it
 * (parser.go, Parse).
 */
function continuedInstruction(lines: readonly string[], start: number): { text: string; last: number } {
  const first = present(lines[start], 'the first line of the instruction (start < lines.length)').replace(
    LEADING_SPACE,
    '',
  );
  let text = first.replace(CONTINUATION, '$1');
  let continues = CONTINUATION.test(first);
  let last = start;
  while (continues && last + 1 < lines.length) {
    last += 1;
    const line = present(lines[last], 'a continued line (last < lines.length)');
    const lead = line.replace(LEADING_SPACE, '');
    if (lead === '' || lead.startsWith('#')) continue;
    continues = CONTINUATION.test(line);
    text += line.replace(CONTINUATION, '$1');
  }
  return { text, last };
}

/** An instruction's command, lower-cased as BuildKit dispatches it (split_command.go), and ONBUILD's own for an ONBUILD (line_parsers.go, parseSubCommand). */
function commandOf(instruction: string): string {
  const [word = '', next = ''] = instruction.split(/[\t\v\f\r ]+/);
  return (word.toLowerCase() === 'onbuild' ? next : word).toLowerCase();
}

/**
 * A Dockerfile's instructions as BuildKit reads them (moby/buildkit frontend/dockerfile/parser: parser.go's Parse,
 * directives.go, split_command.go and line_parsers.go at v0.27.1, the BuildKit colima's Docker 29.2.1 vendors
 * (src/daemon/modules/install.ts), read 2026-10-23 — the cleanup unit-test review's R1-SEM-028): its byte-order mark
 * dropped; a line ends at LF, its trailing CRs trimmed; a comment line (`#` after blanks) is skipped, and never
 * continues; an instruction starts after its leading blanks, in any case, and runs on over its continued lines
 * ({@link continuedInstruction}). Refused where the guard's reading would not be BuildKit's: a parser directive that
 * changes it ({@link directiveRefusal}), and a RUN, COPY or ADD, or an ONBUILD of one, holding `<<`, which may open a
 * here-document whose following lines BuildKit reads as that instruction's own text (parser.go:
 * `child.canContainHeredoc() && strings.Contains(line, "<<")`) — in any form, its JSON form included.
 */
function readDockerfile(text: string): DockerfileReading {
  const lines = (text.startsWith('\ufeff') ? text.slice(1) : text).split('\n').map(withoutTrailingCRs);
  const directive = directiveRefusal(lines);
  if (directive !== undefined) return { refusal: directive };
  const instructions: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = present(lines[i], 'a line of the Dockerfile (i < lines.length)');
    if (line.replace(LEADING_SPACE, '').startsWith('#')) {
      i += 1;
      continue;
    }
    const { text: instruction, last } = continuedInstruction(lines, i);
    i = last + 1;
    if (instruction === '') continue;
    if (['run', 'copy', 'add'].includes(commandOf(instruction)) && instruction.includes('<<'))
      return {
        refusal: `its "${instruction}" may open a here-document (<<), whose lines BuildKit reads as that instruction's own text: the guard reads none`,
      };
    instructions.push(instruction);
  }
  return { instructions };
}

/**
 * A source BuildKit fetches over the network for an ADD (moby/buildkit v0.27.1, read 2026-10-26:
 * frontend/dockerfile/dockerfile2llb/convert.go's dispatchCopy, isHTTPSource and isGitSource;
 * frontend/dockerfile/dfgitutil/git_ref.go's ParseGitRef; util/gitutil/git_url.go's ParseURL and protoRegexp
 * `^[a-zA-Z0-9]+://`; util/sshutil/scpurl.go's gitSSHRegex): a URL with any scheme (http and https are fetched, a
 * `.git` one, or git or ssh, cloned; an unsupported scheme fails the build), or an scp-style git remote
 * (`user@host:path`). `github.com/…` alone BuildKit reads as a local path (IndistinguishableFromLocal), and so does
 * the guard.
 */
const REMOTE_SOURCE = /^(?:[a-zA-Z0-9]+:\/\/|[a-zA-Z0-9_-]+@[a-zA-Z0-9.-]+:)/;

/**
 * The sources of an ADD, or an ONBUILD ADD, as BuildKit reads its arguments (parser.go's extractBuilderFlags, then
 * line_parsers.go's parseMaybeJSONToList, v0.27.1): the text after the command word and its leading `--flag`s, in
 * JSON form when it parses as a JSON array of strings, else split at blanks; the last argument, the destination,
 * left out.
 */
function addSources(instruction: string): string[] {
  const rest = instruction.replace(/^(?:onbuild[\t\v\f\r ]+)?add(?:[\t\v\f\r ]+--\S*)*[\t\v\f\r ]*/i, '');
  if (rest.startsWith('[')) {
    const parsed = jsonOrUndefined(rest);
    if (Array.isArray(parsed) && parsed.every((a) => typeof a === 'string')) return parsed.slice(0, -1);
  }
  return rest
    .split(/[\t\v\f\r ]+/)
    .filter((w) => w !== '')
    .slice(0, -1);
}

/** JSON.parse of a text, or undefined where it is not JSON — which BuildKit then reads in shell form. */
function jsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Every build that runs npm or reaches the network, read as BuildKit reads it: a RUN, or an ONBUILD RUN, naming npm,
 * npx, curl or wget; an ADD, or an ONBUILD ADD, of a source BuildKit fetches ({@link REMOTE_SOURCE}); an ADD naming a
 * source by a variable, which the guard cannot resolve to a path or a URL; and every Dockerfile the guard will not
 * read ({@link readDockerfile}). The daemon's builds also run with `--network=none`, which bounds RUN steps only:
 * BuildKit fetches an ADD's source itself.
 */
function dockerfileProblems(dockerfiles: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  for (const [file, text] of Object.entries(dockerfiles)) {
    const reading = readDockerfile(text);
    if (reading.refusal !== undefined) problems.push(`${file}: ${reading.refusal}`);
    else
      for (const instruction of reading.instructions) {
        const problem = instructionProblem(instruction);
        if (problem !== undefined) problems.push(`${file}: ${problem}`);
      }
  }
  return problems;
}

/** What is wrong with one instruction of a Dockerfile the guard reads ({@link dockerfileProblems}), or undefined. */
function instructionProblem(instruction: string): string | undefined {
  const command = commandOf(instruction);
  const sources = command === 'add' ? addSources(instruction) : [];
  if (
    (command === 'run' && /\b(npm|npx|curl|wget)\b/.test(instruction)) ||
    sources.some((source) => REMOTE_SOURCE.test(source))
  )
    return `an image build must not run npm or reach the network: ${instruction}`;
  if (sources.some((source) => source.includes('$')))
    return `its "${instruction}" names a source by a variable, which may be a URL BuildKit fetches: the guard reads none`;
  return undefined;
}

/** Every rule of the guard; each problem names the package or file. */
function dependencyProblems(inputs: Inputs): string[] {
  const packages = inputs.lock.packages;
  const { closure, problems: closureWalkProblems } = expandClosure(packages);
  const rows = licenceRows(inputs.licencePage);
  return [
    ...directDependencyProblems(inputs.manifest),
    ...closureWalkProblems,
    ...[...closure].sort(byCodeUnit).flatMap((path) => closureEntryProblems(path, packages, rows)),
    ...dockerfileProblems(inputs.dockerfiles),
  ];
}

describe('the decider launcher parses (R1-STATIC-001)', () => {
  // The decider's own interpreter (layout's DECIDER_PYTHON, Homebrew's python3.14 on the Mac; the python3.14 of the PATH
  // in a Linux container, where `hostPython314` throws naming the install), so the check proves the file compiles on
  // the python that runs it, not just any; compiling is syntax only — no linter lives here without a new
  // dependency, which needs the owner's approval first (PRINCIPLES §7; the s2 review's R1-STATIC-001). That
  // interpreter is a prerequisite of the unit suite on every machine, beside gitleaks (rules/gate-and-tests.md): the
  // product installs it only with the decision model, so the failure names the install, never a skip.
  it('decider/launch.py compiles under the interpreter that runs it', () => {
    const python = hostPython314();
    expect(
      existsSync(python),
      `${python} is missing: the unit suite needs Python 3.14 (brew install python@3.14 on the Mac, apk add python3 in the Coding Team's image; rules/gate-and-tests.md)`,
    ).toBe(true);
    // Compiled in memory: py_compile would write decider/__pycache__/ into the repository on every run.
    const compile = "import sys; compile(open(sys.argv[1], 'rb').read(), sys.argv[1], 'exec')";
    expect(() =>
      execFileSync(python, ['-I', '-c', compile, join(REPO, 'decider', 'launch.py')], {
        timeout: 30_000,
      }),
    ).not.toThrow();
  });
});

describe('the dependency guard (R8)', () => {
  it('finds no problem in this repo', () => {
    expect(dependencyProblems(readInputs())).toEqual([]);
  });

  it("reads a pack's agent image's Dockerfile, modules/<pack>/images/<name>/Dockerfile, and only committed ones (R1-SEM-006, R1-REL-003)", () => {
    // A repository of its own: a pack image running npm and reaching the network, committed; a Dockerfile under tests/
    // that breaks the rule, committed, which is the tests' own and left out; and, untracked, a folder under images/
    // with no Dockerfile and one with a Dockerfile that breaks the rule, neither of which the guard reads or fails on.
    const root = mkdtempSync(join(tmpdir(), 'asha-dockerfiles-'));
    // Every git of this fixture, and the guard's listing of it, in one pinned environment (the unit-test review of
    // 85e3bf18, R1-REL-001; as tests/unit/demo-selector.test.ts pins its own): no inherited GIT_* variable, so no
    // GIT_DIR or GIT_INDEX_FILE points a command at another repository, and no system or global configuration and a
    // HOME of its own, so no user's signing, hooks or templates change what the fixture commits.
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
      HOME: mkdtempSync(join(tmpdir(), 'asha-dockerfiles-home-')),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30_000, env });
    git('init', '-q');
    const files: Record<string, string> = {
      'images/agent/Dockerfile': 'FROM scratch\n',
      'modules/pack/Dockerfile': 'FROM scratch\n',
      'modules/pack/images/maker/Dockerfile': 'FROM scratch\nRUN npm ci\nADD https://example.com/x /x\n',
      'harness-images/base/Dockerfile': 'FROM scratch\n',
    };
    const write = (path: string, text: string): void => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const [path, text] of Object.entries(files)) write(path, text);
    // The tests' own, committed and never read: were it read, its `RUN npm ci` would be a third problem below.
    write('tests/fixture/Dockerfile', 'FROM scratch\nRUN npm ci\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'images');
    mkdirSync(join(root, 'images', 'left-behind'));
    // Untracked, and never read: the guard reads the index, not the working tree.
    write('images/never-added/Dockerfile', 'FROM scratch\nRUN npm ci\n');
    const dockerfiles = committedDockerfiles(root, env);
    expect(Object.keys(dockerfiles).sort(byCodeUnit)).toEqual(Object.keys(files).sort(byCodeUnit));
    expect(dockerfileProblems(dockerfiles)).toEqual([
      'modules/pack/images/maker/Dockerfile: an image build must not run npm or reach the network: RUN npm ci',
      'modules/pack/images/maker/Dockerfile: an image build must not run npm or reach the network: ADD https://example.com/x /x',
    ]);
  });

  // The guard's own coverage, its seeds and its walk together (the cleanup unit-test review's R1-SEM-004).
  it("covers exactly the eleven installed packages of the plan's Justification table", () => {
    const { closure, problems } = expandClosure(readInputs().lock.packages);
    expect({ closure: [...closure].sort(byCodeUnit), problems }).toEqual({ closure: ELEVEN, problems: [] });
  });

  it('reads a lockfile holding exactly the eleven @opentelemetry packages of the Justification table, so no sdk-trace-base (A5, R8)', () => {
    const { lock } = readInputs();
    expect(
      Object.keys(lock.packages)
        .filter((p) => p.startsWith('node_modules/@opentelemetry/'))
        .sort(byCodeUnit),
    ).toEqual(ELEVEN);
  });

  it("reads every committed Dockerfile outside tests/ the public export ships: the agents' images, the module plugins' and the harness images'", () => {
    // Chat's and its scripted twin's ship since Chat's hold was emptied (docs/plans/chat.md T28). The ones the export leaves
    // out, the film crew's image and a dated probe's pack image, are tests/unit/dependencies-tree.test.ts's (docs/plans/archive/oss-release.md R12; the owner's answer to oss-0-2-8-film-crew).
    expect(Object.keys(readInputs().dockerfiles).filter(shipsPublicly).sort(byCodeUnit)).toEqual([
      'harness-images/egress-proxy/Dockerfile',
      'harness-images/module-base/Dockerfile',
      'harness-images/plugin-base/Dockerfile',
      'harness-images/python-base-3.13/Dockerfile',
      'harness-images/python-base-3.14/Dockerfile',
      'images/chat/Dockerfile',
      'images/coding-team-director/Dockerfile',
      'images/coding-team-member/Dockerfile',
      'images/coding/Dockerfile',
      'images/default-image/Dockerfile',
      'images/image-generation-director/Dockerfile',
      'images/memory/Dockerfile',
      'images/model-training-director/Dockerfile',
      'images/suite-app-chat/Dockerfile',
      'images/suite-app-counter/Dockerfile',
      'images/suite-app-notes/Dockerfile',
      'images/suite-app-stage/Dockerfile',
      'images/suite-coding-team-member/Dockerfile',
      'images/suite-coding/Dockerfile',
      'images/suite-erase-fails/Dockerfile',
      'images/suite-files/Dockerfile',
      'images/suite-jobs/Dockerfile',
      'images/suite-model-training-members/Dockerfile',
      'images/thumbnailer/Dockerfile',
      'modules/aws_cli/Dockerfile',
    ]);
  });

  it("reads modules/aws_cli/Dockerfile's continued RUN as the one instruction BuildKit reads", () => {
    const text = present(readInputs().dockerfiles['modules/aws_cli/Dockerfile'], 'modules/aws_cli/Dockerfile');
    expect(readDockerfile(text)).toEqual({
      instructions: [
        'ARG ASHA_PLUGIN_BASE',
        'FROM ${ASHA_PLUGIN_BASE}',
        'ARG ASHA_ARCHIVE',
        'COPY ${ASHA_ARCHIVE} /tmp/awscli.zip',
        'RUN node /usr/local/lib/asha/unzip.mjs /tmp/awscli.zip /tmp/awscli  && /tmp/awscli/aws/install --install-dir /usr/local/aws-cli --bin-dir /usr/local/bin  && rm -rf /tmp/awscli /tmp/awscli.zip',
        'USER 1000:1000',
      ],
    });
  });

  it('reads a check directive as a comment, which changes nothing the guard reads, and fails no file for it', () => {
    expect(readDockerfile('# check=skip=all\nFROM x\nRUN echo\n')).toEqual({ instructions: ['FROM x', 'RUN echo'] });
    const inputs = structuredClone(readInputs());
    const dockerfiles = inputs.dockerfiles as Record<string, string>;
    dockerfiles['images/default-image/Dockerfile'] = `# check=skip=all\n${present(
      dockerfiles['images/default-image/Dockerfile'],
      'images/default-image/Dockerfile',
    )}`;
    expect(dependencyProblems(inputs)).toEqual([]);
  });

  it('reads past a byte-order mark and CRLF line ends, and a directive-shaped comment after the first line as a comment', () => {
    expect(readDockerfile('\ufeffFROM x\r\n# escape=`\r\nRUN echo \\\r\n && npx y\r\n')).toEqual({
      instructions: ['FROM x', 'RUN echo  && npx y'],
    });
  });

  // The walk on its own, over lockfiles made for it (R1-SEM-027): in the real one every dependency of an
  // @opentelemetry entry is itself one, and anything under node_modules/@opentelemetry/ is a seed, so only a chain
  // through other packages shows how deep it walks and where it resolves.
  const walk = (packages: Record<string, LockEntry>): { closure: string[]; problems: string[] } => {
    const { closure, problems } = expandClosure(packages);
    return { closure: [...closure].sort(byCodeUnit), problems };
  };

  it("walks every package it reaches, however deep, not only the @opentelemetry entries' own dependencies", () => {
    expect(
      walk({
        'node_modules/@opentelemetry/x': { dependencies: { a: '1.0.0' } },
        'node_modules/a': { dependencies: { b: '1.0.0' } },
        'node_modules/b': {},
        'node_modules/unreached': {},
      }),
    ).toEqual({ closure: ['node_modules/@opentelemetry/x', 'node_modules/a', 'node_modules/b'], problems: [] });
  });

  it("resolves each dependency at the nearest node_modules up the tree, as Node and the images' staging do", () => {
    expect(
      walk({
        'node_modules/@opentelemetry/x': { dependencies: { a: '1.0.0' } },
        'node_modules/a': { dependencies: { b: '2.0.0' } },
        'node_modules/a/node_modules/b': { dependencies: { c: '2.0.0' } },
        'node_modules/a/node_modules/c': {},
        'node_modules/b': {},
        'node_modules/c': {},
      }),
    ).toEqual({
      closure: [
        'node_modules/@opentelemetry/x',
        'node_modules/a',
        'node_modules/a/node_modules/b',
        'node_modules/a/node_modules/c',
      ],
      problems: [],
    });
  });

  it("follows a peer dependency not marked optional, as the images' staging does, and no optional one", () => {
    expect(
      walk({
        'node_modules/@opentelemetry/x': {
          peerDependencies: { p: '1.0.0', q: '1.0.0' },
          peerDependenciesMeta: { q: { optional: true } },
        },
        'node_modules/p': {},
        'node_modules/q': {},
      }),
    ).toEqual({ closure: ['node_modules/@opentelemetry/x', 'node_modules/p'], problems: [] });
  });

  it('names a dependency the lockfile does not hold, and the package that needs it', () => {
    expect(
      walk({
        'node_modules/@opentelemetry/x': { dependencies: { a: '1.0.0' } },
        'node_modules/a': { dependencies: { b: '1.0.0' } },
      }),
    ).toEqual({
      closure: ['node_modules/@opentelemetry/x', 'node_modules/a'],
      problems: ['b: needed by node_modules/a but not in package-lock.json'],
    });
  });

  // Each way the guard must fail, run against a copy of the real inputs with one thing broken (PRINCIPLES §3), and
  // every problem it then finds, in its order (R1-ASR-008).
  const broken = (change: (inputs: Inputs) => unknown): string[] => {
    const inputs = structuredClone(readInputs());
    change(inputs);
    return dependencyProblems(inputs);
  };
  /** A change to one Dockerfile of the inputs. */
  const dockerfile =
    (file: string, edit: (text: string) => string) =>
    (i: Inputs): unknown => {
      const dockerfiles = i.dockerfiles as Record<string, string>;
      dockerfiles[file] = edit(present(dockerfiles[file], file));
      return undefined;
    };
  const OTEL_API = 'node_modules/@opentelemetry/api';
  const NO_NPM = 'an image build must not run npm or reach the network';

  it.each([
    [
      'a range on a direct dependency',
      (i: Inputs): unknown =>
        (present(i.manifest.dependencies, 'manifest.dependencies')['@opentelemetry/sdk-trace'] = '^2.11.0'),
      ['@opentelemetry/sdk-trace: package.json must pin exactly 2.11.0, not "^2.11.0"'],
    ],
    [
      'a missing integrity',
      (i: Inputs): unknown =>
        delete present(
          i.lock.packages['node_modules/@opentelemetry/resources'],
          'node_modules/@opentelemetry/resources',
        ).integrity,
      ['@opentelemetry/resources@2.11.0: no sha512 integrity hash in package-lock.json'],
    ],
    [
      'an integrity hash that is not sha512',
      (i: Inputs): unknown =>
        (present(
          i.lock.packages['node_modules/@opentelemetry/resources'],
          'node_modules/@opentelemetry/resources',
        ).integrity = 'sha1-AAAA'),
      ['@opentelemetry/resources@2.11.0: no sha512 integrity hash in package-lock.json'],
    ],
    [
      'an approved direct dependency missing',
      (i: Inputs): unknown => delete present(i.manifest.dependencies, 'manifest.dependencies')['@opentelemetry/api'],
      ['@opentelemetry/api: package.json must pin exactly 1.9.1, not undefined'],
    ],
    [
      'an install script',
      (i: Inputs): unknown =>
        (present(
          i.lock.packages['node_modules/@opentelemetry/otlp-transformer'],
          'node_modules/@opentelemetry/otlp-transformer',
        ).hasInstallScript = true),
      ['@opentelemetry/otlp-transformer@0.222.0: has an install script'],
    ],
    [
      'a GPL licence',
      (i: Inputs): unknown =>
        (present(
          i.lock.packages['node_modules/@opentelemetry/sdk-logs'],
          'node_modules/@opentelemetry/sdk-logs',
        ).license = 'GPL-3.0'),
      [
        '@opentelemetry/sdk-logs@0.222.0: licence "GPL-3.0" is not on the permissive list',
        '@opentelemetry/sdk-logs@0.222.0: docs/architecture/index.md records Apache-2.0, package-lock.json GPL-3.0',
      ],
    ],
    [
      'a deleted licence row',
      (i: Inputs): unknown =>
        ((i as { licencePage: string }).licencePage = i.licencePage.replace(/^\| `@opentelemetry\/api-logs` .*$/m, '')),
      ['@opentelemetry/api-logs@0.222.0: no licence row on docs/architecture/index.md'],
    ],
    [
      'a range in the lockfile',
      (i: Inputs): unknown =>
        (present(i.lock.packages['node_modules/@opentelemetry/core'], 'node_modules/@opentelemetry/core').version =
          '^2.11.0'),
      [
        '@opentelemetry/core: version "^2.11.0" in package-lock.json is not exact',
        '@opentelemetry/core@^2.11.0: no licence row on docs/architecture/index.md',
      ],
    ],
    [
      'a dev entry in the closure',
      (i: Inputs): unknown =>
        (present(
          i.lock.packages['node_modules/@opentelemetry/semantic-conventions'],
          'node_modules/@opentelemetry/semantic-conventions',
        ).dev = true),
      ["@opentelemetry/semantic-conventions@1.43.0: marked dev, but it is in the agents' production closure"],
    ],
    [
      'an unapproved dependency',
      (i: Inputs): unknown => (present(i.manifest.dependencies, 'manifest.dependencies')['left-pad'] = '1.3.0'),
      ['left-pad: a dependency R8 does not approve'],
    ],
    [
      'a licence row that disagrees',
      (i: Inputs): unknown =>
        ((i as { licencePage: string }).licencePage = i.licencePage.replace(
          /^(\| `@opentelemetry\/core` \| 2\.11\.0 \| )Apache-2\.0/m,
          '$1MIT',
        )),
      ['@opentelemetry/core@2.11.0: docs/architecture/index.md records MIT, package-lock.json Apache-2.0'],
    ],
    [
      'a package reached through dependencies with a licence off the list',
      (i: Inputs): unknown => {
        present(i.lock.packages[OTEL_API], OTEL_API).dependencies = { 'left-pad': '1.3.0' };
        i.lock.packages['node_modules/left-pad'] = { version: '1.3.0', integrity: 'sha512-AAAA', license: 'WTFPL' };
        return undefined;
      },
      [
        'left-pad@1.3.0: licence "WTFPL" is not on the permissive list',
        'left-pad@1.3.0: no licence row on docs/architecture/index.md',
      ],
    ],
    [
      'a dependency missing from the lockfile',
      (i: Inputs): unknown => (present(i.lock.packages[OTEL_API], OTEL_API).dependencies = { 'left-pad': '1.3.0' }),
      ['left-pad: needed by node_modules/@opentelemetry/api but not in package-lock.json'],
    ],
    [
      'an image that runs npm',
      dockerfile('images/default-image/Dockerfile', (t) => `${t}RUN npm install\n`),
      [`images/default-image/Dockerfile: ${NO_NPM}: RUN npm install`],
    ],
    [
      "npm on a continued line of a module plugin's RUN",
      dockerfile('modules/aws_cli/Dockerfile', (t) =>
        t.replace(
          ' && rm -rf /tmp/awscli /tmp/awscli.zip\n',
          ' && rm -rf /tmp/awscli /tmp/awscli.zip \\\n && npm ci\n',
        ),
      ),
      [
        `modules/aws_cli/Dockerfile: ${NO_NPM}: RUN node /usr/local/lib/asha/unzip.mjs /tmp/awscli.zip /tmp/awscli  && /tmp/awscli/aws/install --install-dir /usr/local/aws-cli --bin-dir /usr/local/bin  && rm -rf /tmp/awscli /tmp/awscli.zip  && npm ci`,
      ],
    ],
    [
      'a lowercase run of npx in a harness image',
      dockerfile('harness-images/module-base/Dockerfile', (t) => `${t}run npx tsc\n`),
      [`harness-images/module-base/Dockerfile: ${NO_NPM}: run npx tsc`],
    ],
    [
      'an indented RUN of curl',
      dockerfile('harness-images/plugin-base/Dockerfile', (t) => `${t}  RUN curl -fsSL https://example.com/x\n`),
      [`harness-images/plugin-base/Dockerfile: ${NO_NPM}: RUN curl -fsSL https://example.com/x`],
    ],
    [
      'wget past a comment line and an empty line inside a continuation',
      dockerfile(
        'images/memory/Dockerfile',
        (t) => `${t}RUN mkdir -p /x \\\n# fetched next\n\n && wget https://example.com/y\n`,
      ),
      [`images/memory/Dockerfile: ${NO_NPM}: RUN mkdir -p /x  && wget https://example.com/y`],
    ],
    [
      'an ONBUILD RUN of npm',
      dockerfile('images/suite-files/Dockerfile', (t) => `${t}ONBUILD RUN npm ci\n`),
      [`images/suite-files/Dockerfile: ${NO_NPM}: ONBUILD RUN npm ci`],
    ],
    [
      'a RUN after a comment line ending in an escape, which never continues',
      dockerfile('images/suite-erase-fails/Dockerfile', (t) => `${t}# a note \\\nRUN npm ci\n`),
      [`images/suite-erase-fails/Dockerfile: ${NO_NPM}: RUN npm ci`],
    ],
    [
      'an ADD of a URL, which BuildKit fetches itself past --network=none',
      dockerfile('harness-images/python-base-3.14/Dockerfile', (t) => `${t}ADD https://example.com/x.tgz /x.tgz\n`),
      [`harness-images/python-base-3.14/Dockerfile: ${NO_NPM}: ADD https://example.com/x.tgz /x.tgz`],
    ],
    [
      'an ADD of an scp-style git remote, past its flag',
      dockerfile(
        'harness-images/plugin-base/Dockerfile',
        (t) => `${t}ADD --keep-git-dir git@example.com:org/r.git /r\n`,
      ),
      [`harness-images/plugin-base/Dockerfile: ${NO_NPM}: ADD --keep-git-dir git@example.com:org/r.git /r`],
    ],
    [
      "a lowercase ONBUILD ADD of a git:// ref in JSON form, the source not the ADD's first",
      dockerfile(
        'images/memory/Dockerfile',
        (t) => `${t}onbuild add ["local.tgz", "git://example.com/r.git", "/r/"]\n`,
      ),
      [`images/memory/Dockerfile: ${NO_NPM}: onbuild add ["local.tgz", "git://example.com/r.git", "/r/"]`],
    ],
    [
      'an ADD naming its source by a variable',
      dockerfile('modules/aws_cli/Dockerfile', (t) => `${t}ADD \${ASHA_ARCHIVE} /tmp/a.zip\n`),
      [
        'modules/aws_cli/Dockerfile: its "ADD ${ASHA_ARCHIVE} /tmp/a.zip" names a source by a variable, which may be a URL BuildKit fetches: the guard reads none',
      ],
    ],
    [
      'no problem for an ADD of local files, a URL-like destination in JSON or shell form, or a COPY of a variable',
      dockerfile(
        'images/default-image/Dockerfile',
        (t) =>
          `${t}ADD --chmod=644 app.tgz github.com/x /opt/\nADD ["a  b.txt", "http://not-a-source"]\nADD [x] https://y\nCOPY \${X} /x\n`,
      ),
      [],
    ],
    [
      'a here-document',
      dockerfile('harness-images/egress-proxy/Dockerfile', (t) => `${t}RUN <<EOF\nnpm ci\nEOF\n`),
      [
        `harness-images/egress-proxy/Dockerfile: its "RUN <<EOF" may open a here-document (<<), whose lines BuildKit reads as that instruction's own text: the guard reads none`,
      ],
    ],
    [
      'a COPY here-document',
      dockerfile('images/default-image/Dockerfile', (t) => `${t}COPY <<EOF /x\nnpm ci\nEOF\n`),
      [
        `images/default-image/Dockerfile: its "COPY <<EOF /x" may open a here-document (<<), whose lines BuildKit reads as that instruction's own text: the guard reads none`,
      ],
    ],
    [
      'an ADD here-document',
      dockerfile('images/memory/Dockerfile', (t) => `${t}ADD <<EOF /x\nnpm ci\nEOF\n`),
      [
        `images/memory/Dockerfile: its "ADD <<EOF /x" may open a here-document (<<), whose lines BuildKit reads as that instruction's own text: the guard reads none`,
      ],
    ],
    [
      'an ONBUILD RUN here-document',
      dockerfile('harness-images/module-base/Dockerfile', (t) => `${t}ONBUILD RUN <<EOF\nnpm ci\nEOF\n`),
      [
        `harness-images/module-base/Dockerfile: its "ONBUILD RUN <<EOF" may open a here-document (<<), whose lines BuildKit reads as that instruction's own text: the guard reads none`,
      ],
    ],
    [
      'an escape directive after a check directive, which is read past',
      dockerfile('harness-images/plugin-base/Dockerfile', (t) => `# check=skip=all\n# escape=\`\n${t}`),
      [
        'harness-images/plugin-base/Dockerfile: it has the parser directive "# escape=`": the guard reads a Dockerfile only as BuildKit\'s own frontend does, with \\ as its escape',
      ],
    ],
    [
      'an escape directive',
      dockerfile('images/default-image/Dockerfile', (t) => `# escape=\`\n${t}`),
      [
        'images/default-image/Dockerfile: it has the parser directive "# escape=`": the guard reads a Dockerfile only as BuildKit\'s own frontend does, with \\ as its escape',
      ],
    ],
    [
      'a syntax directive',
      dockerfile('modules/aws_cli/Dockerfile', (t) => `# syntax=docker/dockerfile:1\n${t}`),
      [
        'modules/aws_cli/Dockerfile: it has the parser directive "# syntax=docker/dockerfile:1": the guard reads a Dockerfile only as BuildKit\'s own frontend does, with \\ as its escape',
      ],
    ],
  ] as const)('fails on %s, naming the package or file', (_, change, problems) => {
    expect(broken(change)).toEqual(problems);
  });
});
