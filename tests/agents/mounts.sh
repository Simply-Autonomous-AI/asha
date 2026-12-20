#!/bin/zsh
# The VM's mount-table check, shipped beside the coding isolation suite that runs it first (tests/agents/coding-support.ts;
# docs/plans/archive/coding-agent.md R17, R18), and model-ladder E2's first step (docs/plans/archive/model-ladder.md R17, A17),
# whose probes (evals/probes/model-ladder-2026-11-26/e2/e2.sh, evals/probes/coding-agent-2026-11-27/m1/m1.sh) run it
# here. It reads the VM's mount table, as `colima ssh --profile asha -- mount` prints it, on standard input. Exit 7, naming each such line on standard error,
# when any mount is of type `virtiofs`, `9p` or `fuse.*` (a folder of the host): E2 does not start. Exit 8 when the
# table is empty or holds a line that is not a mount line, since a table that was not read is not one with no host
# mount. Exit 0, printing nothing, otherwise. tests/unit/probe-mounts.test.ts runs it on fixed tables.
#   colima ssh --profile asha -- mount | mounts.sh
set -u
lines=0
found=0
# `|| [[ -n $line ]]`: a last line with no newline is read too.
while IFS= read -r line || [[ -n $line ]]; do
  [[ -z ${line//[[:space:]]/} ]] && continue
  lines=$(( lines + 1 ))
  # "<device> on <mount point> type <type> (<options>)"
  if [[ ! $line =~ '^.+ on .+ type ([^ ]+) \(.*\)$' ]]; then
    print -r -u2 -- "R17: not a mount line: $line"
    exit 8
  fi
  type=$match[1]
  if [[ $type == virtiofs || $type == 9p || $type == fuse.* ]]; then
    print -r -u2 -- "R17: the VM mounts a folder of the host, so E2 does not start: $line"
    found=1
  fi
done
if (( lines == 0 )); then print -r -u2 -- 'R17: the mount table is empty: not read'; exit 8; fi
(( found )) && exit 7
exit 0
