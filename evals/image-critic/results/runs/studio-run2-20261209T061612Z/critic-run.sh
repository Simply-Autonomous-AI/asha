#!/bin/zsh
# The critic's ladder eval on the studio (image-generation R48 (l), A78). Run from its run folder:
#   ~/asha-work/image-critic/<run>/run.sh <base sha> <rung>...
# Waits (bounded, 10-minute polls, at most 4 h) until no agent suite lock and no GPU lock is held, takes the GPU lock
# by mkdir, clones the repository at <base sha>, makes the one local commit that switches critic.json to the ladder
# (and module.json's sha256 for it), builds, and runs the eval for each rung given, in order. Never touches
# ~/asha/harness or the studio's own model server.
set -uo pipefail
export PATH=/opt/homebrew/bin:$PATH
RUN=${0:A:h}
BASE=$1; shift
LOCK=$HOME/model-lab-logs/gpu.lock
SUITE=/tmp/asha-agent-suite.lock
ORIGIN=${CRITIC_EVAL_ORIGIN:?the repository to clone}  # the private origin, not recorded here
POLL_S=600
MAX_POLLS=24
say() { print -r -- "$(date -u +%FT%TZ) $*"; }

taken=0
release() { if (( taken )) && [[ "$(cut -d' ' -f1 $LOCK/owner 2>/dev/null)" == "$$" ]]; then rm -rf $LOCK; say "gpu lock released"; fi }
trap release EXIT INT TERM

cd $RUN
if [[ ! -d repo ]]; then
  say "clone at $BASE"
  timeout 600 git clone -q $ORIGIN repo || { say "clone failed"; exit 1; }
  (cd repo && git checkout -q $BASE) || { say "checkout failed"; exit 1; }
  (cd repo && timeout 1800 npm ci --no-audit --no-fund > $RUN/npm-ci.log 2>&1) || { say "npm ci failed"; exit 1; }
  if [[ -f $RUN/switch.mjs ]]; then
    (cd repo && node $RUN/switch.mjs && cp $RUN/image-critic.json ladders/image-critic.json && git add ladders/image-critic.json && git -c user.name=asha-eval -c user.email=eval@localhost commit -q -m "local: critic.json on the image-critic ladder (eval run only, never pushed)" -- modules/image_generation/critic.json modules/image_generation/module.json ladders/image-critic.json) || { say "switch failed"; exit 1; }
  fi
fi
for i in {1..$MAX_POLLS}; do
  if [[ ! -e $SUITE && ! -e $LOCK ]] && mkdir $LOCK 2>/dev/null; then
    print -r -- "$$ image-critic-eval $(date -u +%FT%TZ)" > $LOCK/owner; taken=1; break
  fi
  say "waiting: suite lock $([[ -e $SUITE ]] && print held || print free), gpu lock $(cat $LOCK/owner 2>/dev/null || print free)"
  sleep $POLL_S
done
(( taken )) || { say "locks still held after $MAX_POLLS polls; stopping"; exit 2; }
say "gpu lock taken; memory: $(memory_pressure | tail -1)"
cd repo
say "HEAD $(git rev-parse HEAD) parent $(git rev-parse HEAD~1); status: $(git status --porcelain | wc -l | tr -d ' ') lines"
timeout 1800 npm run -s build > $RUN/build.log 2>&1 || { say "build failed"; exit 1; }
for rung in "$@"; do
  say "eval $rung start"
  IMAGE_CRITIC_RUNG=$rung timeout 14400 npx vitest run --config vitest.studio.config.mts image-critic-eval > $RUN/eval-$rung.log 2>&1
  say "eval $rung exit $?"
done
say "done"
