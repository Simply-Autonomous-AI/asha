// Runs the colima VM's rule scripts (installScript) for real, under /bin/sh,
// against a fake `iptables` and `iptables-restore` that keep the filter table
// in a text file. The fake prints rules the way iptables -S does where the
// scripts depend on it: comments quoted, and a bare `-j REJECT` completed
// with its default `--reject-with icmp-port-unreachable`. Only the paths the
// scripts hard-code for the VM (/etc/hosts, the lock file, the mount table and
// the boot id) are redirected.

import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { present } from '../../src/shared/assert-present.js';

interface Rule {
  readonly chain: string;
  readonly spec: string;
}

export interface Table {
  readonly chains: readonly string[];
  readonly rules: readonly Rule[];
}

export interface ScriptRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Built-in chains and Docker's, as the VM has them before any asha rule. */
export const DOCKER_TABLE: Table = {
  chains: ['INPUT', 'FORWARD', 'OUTPUT', 'DOCKER', 'DOCKER-USER', 'DOCKER-FORWARD'],
  rules: [
    { chain: 'FORWARD', spec: '-j DOCKER-USER' },
    { chain: 'FORWARD', spec: '-j DOCKER-FORWARD' },
  ],
};

/**
 * The fake `iptables` and `iptables-restore`, one awk program: it learns which command it is from `name`. awk, not
 * Node.js: a test's scripts make 9–24 calls, and a Node.js start (29–48 ms here on 2026-10-23, against 3.5 ms for
 * /bin/sh exec'ing awk) made each test 0.35–1.2 s of work (R1-LAT-002). The table is FAKE_IPTABLES_STATE, one line
 * per chain (`chain NAME`) then one per rule (`rule CHAIN SPEC`), in order. A command that fails leaves the table as
 * it was: iptables-restore applies its whole block, or none of it.
 */
const FAKE = String.raw`
function fail(msg) { print msg > "/dev/stderr"; exit 1 }
# The one form rules are compared in: no quotes, no default reject type, single spaces.
function norm(s) {
  gsub(/"/, "", s)
  sub(/ --reject-with icmp-port-unreachable$/, "", s)
  gsub(/^[ \t\r\n\f\v]+/, "", s)
  gsub(/[ \t\r\n\f\v]+$/, "", s)
  gsub(/[ \t\r\n\f\v]+/, " ", s)
  return s
}
# As iptables -S prints a rule: its comment quoted, a bare -j REJECT completed with its default type.
function shown(s) {
  if (match(s, /--comment [^ \t]+/)) s = substr(s, 1, RSTART - 1) "--comment \"" substr(s, RSTART + 10, RLENGTH - 10) "\"" substr(s, RSTART + RLENGTH)
  if (s ~ / -j REJECT$/) s = s " --reject-with icmp-port-unreachable"
  return s
}
function joined(w, from, to,   s, i) {
  s = ""
  for (i = from; i <= to; i++) s = s (i > from ? " " : "") w[i]
  return s
}
function load(   line, r, n) {
  nchains = 0
  nrules = 0
  while ((r = (getline line < state)) > 0) {
    if (substr(line, 1, 6) == "chain ") chains[++nchains] = substr(line, 7)
    else if (substr(line, 1, 5) == "rule ") {
      line = substr(line, 6)
      n = index(line, " ")
      rchain[++nrules] = substr(line, 1, n - 1)
      rspec[nrules] = substr(line, n + 1)
    } else fail("fake iptables: not a table line: " line)
  }
  if (r < 0) fail("fake iptables: cannot read the table " state)
  close(state)
}
function save(   i) {
  printf "" > state
  for (i = 1; i <= nchains; i++) print "chain " chains[i] > state
  for (i = 1; i <= nrules; i++) print "rule " rchain[i] " " rspec[i] > state
  close(state)
}
function hasChain(c,   i) {
  for (i = 1; i <= nchains; i++) if (chains[i] == c) return 1
  return 0
}
function hasRule(c, spec,   i) {
  for (i = 1; i <= nrules; i++) if (rchain[i] == c && rspec[i] == spec) return i
  return 0
}
function insertAt(at, c, spec,   i) {
  for (i = nrules; i >= at; i--) {
    rchain[i + 1] = rchain[i]
    rspec[i + 1] = rspec[i]
  }
  rchain[at] = c
  rspec[at] = spec
  nrules++
}
function removeAt(at,   i) {
  for (i = at; i < nrules; i++) {
    rchain[i] = rchain[i + 1]
    rspec[i] = rspec[i + 1]
  }
  delete rchain[nrules]
  delete rspec[nrules]
  nrules--
}
# Applies one -A, -I or -D of chain c, its arguments w[from..to].
function apply(op, c, w, from, to,   position, seen, i, at, last, k) {
  if (!hasChain(c)) fail("iptables: No chain/target/match by that name: " c)
  if (op == "-A") {
    rchain[++nrules] = c
    rspec[nrules] = norm(joined(w, from, to))
  } else if (op == "-I") {
    # Before the chain's rule number w[from]; past its last rule, after that rule; in an empty chain, at the end.
    position = w[from] + 0
    seen = 0
    at = 0
    last = 0
    for (i = 1; i <= nrules; i++) if (rchain[i] == c) {
      seen++
      last = i
      if (seen == position) at = i
    }
    if (at == 0) at = last > 0 ? last + 1 : nrules + 1
    insertAt(at, c, norm(joined(w, from + 1, to)))
  } else if (op == "-D") {
    k = hasRule(c, norm(joined(w, from, to)))
    if (k == 0) fail("iptables: Bad rule (does a matching rule exist in that chain?): " joined(w, from, to))
    removeAt(k)
  } else fail("fake iptables: unsupported " op)
}
BEGIN {
  state = ENVIRON["FAKE_IPTABLES_STATE"]
  n = 0
  for (i = 1; i < ARGC; i++) if (ARGV[i] != "-w") a[++n] = ARGV[i]
  load()
  if (name == "iptables-restore") {
    if (n != 1 || a[1] != "--noflush") fail("fake iptables-restore: only --noflush is supported")
    drop = ENVIRON["FAKE_IPTABLES_DROP"]
    m = 0
    while ((r = (getline line < "/dev/stdin")) > 0) if (line ~ /[^ \t\r\n\f\v]/) lines[++m] = line
    if (r < 0) fail("fake iptables-restore: cannot read its input")
    if (m == 0 || lines[1] != "*filter" || lines[m] != "COMMIT") fail("fake iptables-restore: not one *filter ... COMMIT block")
    for (k = 2; k < m; k++) {
      line = lines[k]
      if (drop != "" && index(line, drop) > 0) continue
      gsub(/'/, "", line)
      nw = split(line, w, /[ \t\r\n\f\v]+/)
      apply(w[1], w[2], w, 3, nw)
    }
    save()
    exit 0
  }
  op = a[1]
  c = a[2]
  ignore = ENVIRON["FAKE_IPTABLES_IGNORE"]
  if (ignore != "" && joined(a, 1, n) == ignore) exit 0
  if (op == "-S") {
    print "-P INPUT ACCEPT"
    print "-P FORWARD ACCEPT"
    print "-P OUTPUT ACCEPT"
    for (i = 1; i <= nchains; i++) if (chains[i] != "INPUT" && chains[i] != "FORWARD" && chains[i] != "OUTPUT") print "-N " chains[i]
    for (i = 1; i <= nrules; i++) print "-A " rchain[i] " " shown(rspec[i])
  } else if (op == "-N") {
    if (hasChain(c)) fail("iptables: Chain already exists.")
    chains[++nchains] = c
    save()
  } else if (op == "-C") {
    if (!hasChain(c)) fail("iptables: No chain/target/match by that name.")
    if (!hasRule(c, norm(joined(a, 3, n)))) fail("iptables: Bad rule (does a matching rule exist in that chain?).")
  } else {
    apply(op, c, a, 3, n)
    save()
  }
  exit 0
}
`;

/** The table as the fake keeps it: its chains, then its rules, a line each. */
function tableText(table: Table): string {
  return [...table.chains.map((c) => `chain ${c}`), ...table.rules.map((r) => `rule ${r.chain} ${r.spec}`)]
    .map((line) => `${line}\n`)
    .join('');
}

/** Reads the fake's table back; a line it does not know fails loudly. */
function parseTable(text: string): Table {
  const chains: string[] = [];
  const rules: Rule[] = [];
  for (const line of text.split('\n').filter((l) => l !== '')) {
    const rule = /^rule (\S+) (.*)$/.exec(line);
    if (line.startsWith('chain ')) chains.push(line.slice('chain '.length));
    else if (rule !== null) rules.push({ chain: present(rule[1], 'its chain'), spec: present(rule[2], 'its spec') });
    else throw new Error(`fake iptables: not a table line: ${JSON.stringify(line)}`);
  }
  return { chains, rules };
}

/**
 * The fake `iptables`, `iptables-restore` and `flock`, written once per test process and shared by every VM: each takes
 * its VM's table from FAKE_IPTABLES_STATE. macOS assesses an executable file on its first run — about 1 s a file on
 * 2026-10-16, against 3 ms for `/bin/sh -c true` — so three new ones for each VM timed out tests that make two.
 */
let sharedBin: Promise<string> | undefined;

function fakeCommands(): Promise<string> {
  sharedBin ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-fake-iptables-'));
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const awkPath = join(dir, 'fake-iptables.awk');
    await writeFile(awkPath, FAKE);
    // One wrapper per command, naming the command to the one program; `--` ends awk's options, so `-w`, `-S` and
    // the rest reach the program as its arguments.
    for (const name of ['iptables', 'iptables-restore']) {
      await writeFile(join(bin, name), `#!/bin/sh\nexec awk -v name=${name} -f "${awkPath}" -- "$@"\n`);
      await chmod(join(bin, name), 0o755);
    }
    await writeFile(join(bin, 'flock'), '#!/bin/sh\nexit 0\n');
    await chmod(join(bin, 'flock'), 0o755);
    return bin;
  })();
  return sharedBin;
}

/**
 * Runs each shared fake once, so that macOS's first-run assessment of the three files falls in the caller's `beforeAll`,
 * under its own bound, not in the first test's 5 s. Each run's exit code is not looked at; a fake that cannot start fails.
 */
export async function warmFakeCommands(): Promise<void> {
  const bin = await fakeCommands();
  const state = join(bin, '..', 'warm-table.txt');
  await writeFile(state, tableText({ chains: ['INPUT'], rules: [] }));
  for (const [name, args] of [
    ['iptables', ['-S']],
    ['iptables-restore', ['--test']],
    ['flock', []],
  ] as const) {
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        join(bin, name),
        [...args],
        { env: { PATH: '/usr/bin:/bin', FAKE_IPTABLES_STATE: state }, timeout: 20_000 },
        (error) => {
          if (error !== null && typeof error.code !== 'number')
            reject(error instanceof Error ? error : new Error(JSON.stringify(error)));
          else resolve();
        },
      );
      child.stdin?.end('');
    });
  }
}

/** A fake VM's boot id, as `/proc/sys/kernel/random/boot_id` prints one. */
export const FAKE_VM_BOOT_ID = '3f2a9c1e-5b7d-4e8f-a012-6c9d8e7f1a2b';
/** A fake VM's mount table until a test replaces it: VM-local file systems only. */
export const FAKE_VM_MOUNTS =
  '/dev/root / ext4 rw,relatime 0 0\nproc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\ntmpfs /run tmpfs rw,nosuid,nodev 0 0\n';

export class FakeVm {
  private constructor(
    private readonly shared: string,
    private readonly dir: string,
    private readonly state: string,
  ) {}

  /** A VM whose filter table starts as `table` and whose /etc/hosts maps host.lima.internal to `hostAddress`. */
  static async create(table: Table, hostAddress = '192.168.5.2'): Promise<FakeVm> {
    const shared = await fakeCommands();
    const dir = await mkdtemp(join(tmpdir(), 'asha-fake-vm-'));
    // The VM's own commands (addCommand), first on its PATH.
    await mkdir(join(dir, 'bin'));
    await writeFile(join(dir, 'hosts'), `127.0.0.1 localhost\n${hostAddress} host.lima.internal\n`);
    // The VM's mount table and boot id, as asha's own VM has them (docs/plans/archive/asha-vm.md R6): no folder of the host.
    await writeFile(join(dir, 'mounts'), FAKE_VM_MOUNTS);
    await writeFile(join(dir, 'boot_id'), `${FAKE_VM_BOOT_ID}\n`);
    const state = join(dir, 'table.txt');
    await writeFile(state, tableText(table));
    return new FakeVm(shared, dir, state);
  }

  /** Adds a command to the VM's PATH (a fake `docker` for the reclaim's sweeps). */
  async addCommand(name: string, script: string): Promise<void> {
    await writeFile(join(this.dir, 'bin', name), script);
    await chmod(join(this.dir, 'bin', name), 0o755);
  }

  /** Replaces the VM's mount table, the text of its `/proc/mounts`. */
  async setMounts(table: string): Promise<void> {
    await writeFile(join(this.dir, 'mounts'), table);
  }

  async table(): Promise<Table> {
    return parseTable(await readFile(this.state, 'utf8'));
  }

  /** The rules of one chain, in order, as `iptables -S` would print their specs (unquoted). */
  async chain(name: string): Promise<string[]> {
    return (await this.table()).rules.filter((r) => r.chain === name).map((r) => r.spec);
  }

  /**
   * Runs a rule script under /bin/sh. `drop`, when set, makes iptables-restore
   * silently skip every line containing it — a rule change that did not land.
   * `ignore`, when set, makes a plain iptables call whose arguments (`-w` aside)
   * are exactly it exit 0 and change nothing — an append that did not land, with
   * no wrapper executable of the test's own (R1-LAT-001: a new file costs its
   * first run's assessment, fakeCommands below).
   */
  run(script: string, options: { readonly drop?: string; readonly ignore?: string } = {}): Promise<ScriptRun> {
    const redirected = script
      .replaceAll('/etc/hosts', join(this.dir, 'hosts'))
      .replaceAll('/proc/mounts', join(this.dir, 'mounts'))
      .replaceAll('/proc/sys/kernel/random/boot_id', join(this.dir, 'boot_id'))
      .replaceAll('/run/asha-iptables.lock', join(this.dir, 'lock'));
    const env: NodeJS.ProcessEnv = {
      PATH: `${join(this.dir, 'bin')}:${this.shared}:/usr/bin:/bin`,
      FAKE_IPTABLES_STATE: this.state,
      ...(options.drop === undefined ? {} : { FAKE_IPTABLES_DROP: options.drop }),
      ...(options.ignore === undefined ? {} : { FAKE_IPTABLES_IGNORE: options.ignore }),
    };
    return new Promise((resolve, reject) => {
      const child = execFile('/bin/sh', ['-s'], { env, timeout: 20_000 }, (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== 'number') {
          reject(error instanceof Error ? error : new Error(JSON.stringify(error)));
          return;
        }
        resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr });
      });
      child.stdin?.end(redirected);
    });
  }
}
