# Earlier iterations of the checkout model

Each iteration made one change to the training rows and was measured on the `support` set
(`behaviour.pass-pct`).

## Iteration 4

Removed the rows whose reply is text at the start of a turn, with no call (the `answer-at-start` shape).
`behaviour.pass-pct` on `support` went up, from 61.0 to 66.5.

## Iteration 6

Added rows whose reply is text after a tool's result (the `answer-after-result` shape).
`behaviour.pass-pct` on `support` went down, from 66.5 to 63.0.
