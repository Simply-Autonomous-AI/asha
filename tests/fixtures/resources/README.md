# Fixtures of the resource scheduler's reader

`studio-ps-0024Z.txt` is `ps -axww -o pid=,ppid=,rss=,lstart=,ucomm=` text built to the figures of the studio's
00:24:55Z sample (`evals/probes/resource-scheduler-2026-11-25/records/studio-processes-0024Z.txt`): the eight largest
processes' pids, parent pids and RSS in KiB as that record keeps them, the four it gives by size alone given the pids
2001–2004, every base name but `llama-server` and `com.apple.Virtua` replaced, one of them holding spaces, and each
start time made up, since the record keeps none (docs/plans/archive/resource-scheduler.md, "Tests to add"). The `vm_stat` text
of the same sample is the probe record's own, copied under `tests/fixtures/probes/` with its row in this folder's
parent README.
