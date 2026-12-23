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

Total: 30,378 input tokens, 403 output tokens, ten attempts, zero reported cache-read/write tokens, no unknown usage. Input includes Pi's uncached input, cache reads, and cache writes. Routine median: 3,297.5 tokens; rollout target: no more than 2,308.25 tokens.

## Compact tool loop

Same command, model, and `pm-context-v1` scenario set. The benchmark uses the production prompt and loop with synthetic tool dispatch and pinned Git evidence. The integration tests exercise real durable mutations and the landing scheduler. One preliminary live run did not call the required clarification and verdict tools; after making these requirements explicit in the prompt the following run completed all ten scenarios.

| Scenario | Count | Input tokens (per interaction) | Output tokens (per interaction) | Attempts (per interaction) | Wall ms (per interaction) |
|---|---:|---|---|---|---|
| Routine | 6 | 1055, 1055, 1060, 1058, 1061, 1060 | 6, 8, 111, 121, 78, 17 | 1, 1, 1, 1, 1, 1 | 1210, 2135, 3754, 3670, 2778, 1194 |
| Status | 1 | 2170 | 36 | 2 | 2707 |
| Clarification | 1 | 1061 | 45 | 1 | 2003 |
| Answer | 1 | 2198 | 33 | 2 | 2842 |
| Review | 1 | 3124 | 104 | 3 | 5674 |

Total: 14,902 input tokens, 559 output tokens, 14 attempts, zero reported cache-read/write tokens, no unknown usage. Routine median: **1,059 tokens (67.9% lower)**. Pinned feature review cost more than the single-call legacy review (3,124 versus 398 input tokens) because it sent tool schemas on each call and fetched evidence on demand. The measured target applies to routine turns, not each scenario separately.

## Regression gate

`bun run verify:phase 6` exited 0 on the full retry: production build, 123 Node tests, and 17 browser tests. The first run failed the PBR missing-acceptance-evidence test, which passed in isolation and on the full retry. A final evidence-rendering follow-up was checked with a fresh build and the 15 focused PM context, conversation, and landing-review tests. The browser suite verifies server-side `/clear` in two tabs, preserved work, and an on-demand status lookup after clearing.
