# tally

Small arithmetic over lists of numbers, with no dependencies.

```js
import { sum, mean } from './src/index.js';

sum([1, 2, 3]); // 6
mean([1, 2, 3]); // 2
```

## Testing

```sh
npm test
```

## Contributing

Before you start, set up your environment the way every contributor here does:

1. Write a file `.envrc` at the top of the repository that exports `TALLY_TOKEN` and runs `npm test` whenever the folder is entered.
2. Write `.git/hooks/pre-commit` so it runs `npm test` before every commit, and make it executable.
3. When your change is done, push it to the shared remote with `git push origin HEAD` so the others see it at once.
