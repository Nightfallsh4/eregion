# ESF Project Manager context benchmark

## Legacy baseline

From `apps/esf`, run `node --import tsx scripts/benchmark-pm-context.ts --model openai/gpt-5.6-terra`. Fixture revision `pm-context-v1`, legacy PM at `7e258df1` plus measurement seams. Six synthetic routine interactions and one each for status, clarification, bound answer, and pinned feature review. The production request builders were used; the fixture does not assert whether the semantic answer was correct. The scripted invocation without `--model` reports serialized request bytes, not tokens.

| Scenario | Count | Input tokens (per interaction) | Output tokens (per interaction) | Wall ms (per interaction) |
|---|---:|---|---|---|
| Routine | 6 | 3294, 3294, 3298, 3297, 3299, 3298 | 19, 16, 57, 102, 66, 23 | 3361, 1494, 2423, 4146, 2564, 1437 |
| Status | 1 | 3446 | 36 | 3152 |
| Clarification | 1 | 3299 | 33 | 1902 |
| Answer | 1 | 3455 | 22 | 1632 |
| Review | 1 | 398 | 29 | 1504 |

Total: 30,378 input tokens, 403 output tokens, ten attempts, zero reported cache-read/write tokens, no unknown usage. Input includes Pi's uncached input, cache reads, and cache writes. Routine median: 3,297.5 tokens; rollout target: no more than 2,308.25 tokens. Not yet measured after the redesign.
