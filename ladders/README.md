# Model ladders

A model ladder is one file here, `ladders/<id>.json`: an ordered list of catalogue chat models, best first, that a
recipe names with `modelLadder` in place of `model`; a launch takes the first rung that fits the machine and has passed
its team's eval (R1). The daemon reads only `<id>.json` files here, never this README. The rules are those of the
plan [model-ladder](../docs/plans/archive/model-ladder.md).
