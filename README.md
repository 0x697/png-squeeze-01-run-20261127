# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/0x697/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/0x697/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Built for the [PNG squeezer bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127).

One program (`main.ts`, Node builtins only) that re-writes 1280×720 RGBA
screenshots as the smallest lossless PNG it can: it screens palette,
palette-by-luminance, grey, RGB, grey+alpha and RGBA forms per instance,
picks per-row filters, and writes the winner with its own optimal-parse
DEFLATE (hash chains, Pareto-optimal match candidates, shortest-path DP,
package-merge Huffman, optimal block splitting). Deterministic, ~32 s CPU
for the 8-instance set on one core.

Practice-set score (kit grade-local): 722,630, 8/8 instances answered.
