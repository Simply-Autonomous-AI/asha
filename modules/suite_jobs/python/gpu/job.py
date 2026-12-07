# The suite pack's GPU job (docs/plans/archive/resource-scheduler.md step 6, its last rule; the owner's answer (a) to
# `resource-scheduler-gpu-job-package`, 2026-11-27: MLX 0.32.5, this environment's lock's one pin of mlx and
# mlx-metal). Its own environment, `gpu`, so the `jobs` environment's lock, which pins nothing and which the model
# training twin's shares (model-training-team Answered 61), is unchanged. The daemon runs it as R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command gpu --dir <job folder> --attempt <n>
#
# It reads <job folder>/args.json, whose values are strings (an integer's its decimal form: run 1 on the studio,
# 20261127T212922Z, failed reading it as a number), and, for its `seconds` argument's seconds, runs a fixed loop of MLX matrix products
# on the GPU, each one evaluated, counting the products finished in each wall-clock second. Each second prints its step
# line (`gpu server: step <i>/<n>`, R23: the runner reads `<environment> server:`, so run 2 on the studio, which printed
# `jobs server:`, showed no progress) and `gpu second <i>: <n> products at <unix time>`, and `out/result.json` (R22)
# holds every second's count with the time it ended, so a test compares the rate in a window (beside a chat model) with
# the rate of a run alone. MLX's default device must be the GPU, or the job fails before its first product.

import argparse
import json
import os
import re
import sys
import time

# The products' operands: two fixed SIZE x SIZE float32 matrices (16 MiB each), drawn once from a fixed seed.
SIZE = 2048
SEED = 0


def say(line):
    print(line, file=sys.stderr, flush=True)


def write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, path)


def seconds_of(value):
    """The `seconds` argument as args.json holds it: every value the daemon writes there is a string, an integer's its
    decimal form (its range already checked against the manifest's 10..1800). Anything else is refused, naming it."""
    if not isinstance(value, str) or re.fullmatch(r"[1-9][0-9]*", value) is None:
        raise RuntimeError(
            f"the seconds argument must be the decimal string of a positive integer, not {json.dumps(value)}"
        )
    return int(value)


def load_mlx():
    """MLX's array module."""
    import mlx.core

    return mlx.core


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--command", required=True, choices=["gpu"])
    parser.add_argument("--dir", required=True)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--model", action="append", default=[])
    given = parser.parse_args(argv)
    with open(os.path.join(given.dir, "args.json"), encoding="utf-8") as f:
        seconds = seconds_of(json.load(f)["seconds"])
    mx = load_mlx()
    device = mx.default_device()
    if device != mx.gpu:
        raise RuntimeError(f"MLX's default device is {device}, not the GPU")
    mx.random.seed(SEED)
    a = mx.random.normal((SIZE, SIZE))
    b = mx.random.normal((SIZE, SIZE))
    mx.eval(a, b)
    say(f"job {given.job} attempt {given.attempt}: began {seconds} seconds of {SIZE}x{SIZE} products on {device}")
    per_second = []
    begun = time.monotonic()
    for second in range(1, seconds + 1):
        products = 0
        while time.monotonic() - begun < second:
            mx.eval(mx.matmul(a, b))
            products += 1
        at = round(time.time(), 3)
        per_second.append([at, products])
        say(f"gpu server: step {second}/{seconds}")
        say(f"gpu second {second}: {products} products at {at:.3f}")
    write_json(
        os.path.join(given.dir, "out", "result.json"),
        {
            "command": "gpu",
            "seconds": seconds,
            "size": SIZE,
            "device": str(device),
            "products": sum(n for _, n in per_second),
            "perSecond": per_second,
            "attempt": given.attempt,
        },
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
