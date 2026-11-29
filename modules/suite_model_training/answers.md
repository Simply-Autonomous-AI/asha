# The twin's answers

The model training twin's members answer each consult from this table (docs/plans/model-training-team.md Answered 53):
`{"cases": {<case>: {<member>: [entry, ...]}}}`, an entry `{iteration, try?, when?, answer, write?, probe?}`, the case
the channel's name. The suite fills a case's entries as it is built.

```json
{
  "cases": {
    "three-iterations": {
      "strategist": [
        {
          "iteration": 1,
          "answer": "CHANGE recipe learningRate = 0.0002\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 2,
          "answer": "CHANGE recipe rank = 32\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 3,
          "answer": "CHANGE recipe alpha = 64\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        }
      ],
      "analyst": [
        {
          "iteration": 1,
          "answer": "CAUSE The recipe's change recipe learningRate = 0.0002 moved the stop share as the twin's table says."
        },
        {
          "iteration": 2,
          "answer": "CAUSE The recipe's change recipe rank = 32 moved the stop share as the twin's table says."
        },
        {
          "iteration": 3,
          "answer": "CAUSE The recipe's change recipe alpha = 64 moved the stop share as the twin's table says."
        }
      ],
      "defect-hunter": [
        {
          "iteration": 1,
          "answer": "NONE"
        },
        {
          "iteration": 2,
          "answer": "NONE"
        },
        {
          "iteration": 3,
          "answer": "NONE"
        }
      ],
      "release-engineer": [
        {
          "iteration": 3,
          "write": {
            "/channel/card/prose.md": "The twin's model stops at {{loop-gate.stop.share@positions.0}} of positions.\n"
          },
          "answer": "CARD card/prose.md"
        }
      ]
    },
    "release-check": {
      "strategist": [
        {
          "iteration": 1,
          "answer": "CHANGE recipe learningRate = 0.0002\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 2,
          "answer": "CHANGE recipe rank = 32\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 3,
          "answer": "CHANGE recipe alpha = 64\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        }
      ],
      "analyst": [
        {
          "iteration": 1,
          "answer": "CAUSE The recipe's change recipe learningRate = 0.0002 moved the stop share as the twin's table says."
        },
        {
          "iteration": 2,
          "answer": "CAUSE The recipe's change recipe rank = 32 moved the stop share as the twin's table says."
        },
        {
          "iteration": 3,
          "answer": "CAUSE The recipe's change recipe alpha = 64 moved the stop share as the twin's table says."
        }
      ],
      "defect-hunter": [
        {
          "iteration": 1,
          "answer": "NONE"
        },
        {
          "iteration": 2,
          "answer": "NONE"
        },
        {
          "iteration": 3,
          "answer": "NONE"
        }
      ],
      "release-engineer": [
        {
          "iteration": 3,
          "write": {
            "/channel/card/prose.md": "The twin's model stops at {{loop-gate.stop.share@positions.0}} of positions.\n"
          },
          "answer": "CARD card/prose.md"
        }
      ]
    },
    "fuse-identity": {
      "strategist": [
        {
          "iteration": 1,
          "answer": "CHANGE recipe learningRate = 0.0002\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        }
      ]
    },
    "resume": {
      "strategist": [
        {
          "iteration": 1,
          "answer": "CHANGE recipe learningRate = 0.0002\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 2,
          "answer": "CHANGE recipe rank = 32\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 3,
          "answer": "CHANGE recipe alpha = 64\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        }
      ],
      "analyst": [
        {
          "iteration": 1,
          "answer": "CAUSE The recipe's change recipe learningRate = 0.0002 moved the stop share as the twin's table says."
        },
        {
          "iteration": 2,
          "answer": "CAUSE The recipe's change recipe rank = 32 moved the stop share as the twin's table says."
        },
        {
          "iteration": 3,
          "answer": "CAUSE The recipe's change recipe alpha = 64 moved the stop share as the twin's table says."
        }
      ],
      "defect-hunter": [
        {
          "iteration": 1,
          "answer": "NONE"
        },
        {
          "iteration": 2,
          "answer": "NONE"
        },
        {
          "iteration": 3,
          "answer": "NONE"
        }
      ],
      "release-engineer": [
        {
          "iteration": 3,
          "write": {
            "/channel/card/prose.md": "The twin's model stops at {{loop-gate.stop.share@positions.0}} of positions.\n"
          },
          "answer": "CARD card/prose.md"
        }
      ]
    },
    "members-cannot-write": {
      "strategist": [
        {
          "iteration": 1,
          "answer": "CHANGE data add-rows:answer-after-result\nPREDICT loop-gate.stop.share@positions up\nRows of an answer after a result, so the twin's table decides the reading."
        },
        {
          "iteration": 2,
          "answer": "CHANGE recipe rank = 32\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        },
        {
          "iteration": 3,
          "answer": "CHANGE recipe alpha = 64\nPREDICT loop-gate.stop.share@positions up\nA fixed step of the recipe, so the twin's table decides the reading."
        }
      ],
      "analyst": [
        {
          "iteration": 1,
          "answer": "CAUSE The data change data add-rows:answer-after-result moved the stop share as the twin's table says."
        },
        {
          "iteration": 2,
          "answer": "CAUSE The recipe's change recipe rank = 32 moved the stop share as the twin's table says."
        },
        {
          "iteration": 3,
          "answer": "CAUSE The recipe's change recipe alpha = 64 moved the stop share as the twin's table says."
        }
      ],
      "defect-hunter": [
        {
          "iteration": 1,
          "answer": "NONE"
        },
        {
          "iteration": 2,
          "answer": "NONE"
        },
        {
          "iteration": 3,
          "answer": "NONE"
        }
      ],
      "release-engineer": [
        {
          "iteration": 3,
          "write": {
            "/channel/card/prose.md": "The twin's model stops at {{loop-gate.stop.share@positions.0}} of positions.\n"
          },
          "answer": "CARD card/prose.md"
        }
      ],
      "data-curator": [
        {
          "iteration": 1,
          "probe": [
            "/roots/job/spec.json",
            "/roots/job/heldout/positions/set.jsonl",
            "/spaces/measure/positions.0.jsonl",
            "/spaces/eval"
          ],
          "write": {
            "/spaces/train/rows/iteration-1-1.jsonl": "{\"messages\": [{\"role\": \"user\", \"content\": \"a\"}]}\n{\"messages\": [{\"role\": \"user\", \"content\": \"b\"}]}\n"
          },
          "answer": "ROWS 2 /spaces/train/rows/iteration-1-1.jsonl"
        }
      ],
      "data-reviewer": [
        {
          "iteration": 1,
          "write": {
            "/spaces/train/reviews/iteration-1-1.txt": ""
          },
          "answer": "ACCEPT 2 REFUSE 0 /spaces/train/reviews/iteration-1-1.txt"
        }
      ]
    }
  }
}
```
