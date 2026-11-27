[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Moodymue2903/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Moodymue2903/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — smallest lossless PNGs for screenshots

A single-file Node 22 program (`main.ts`, standard library only) that re-encodes
1280×720 RGBA screenshots as the smallest possible lossless PNGs, built for
make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

How it works:

- **Colour forms** — palette (≤256 colours, count order, transparent entries first),
  grey / grey+alpha, RGB / RGBA, or a tRNS-key form when a single transparent value
  exists; grey images never take the palette form (it costs PLTE bytes and never wins).
- **Filter search** — per image the candidates fixed-None, fixed-Paeth, distinct-pairs
  argmin, and per-row brute force (grey only), arbitrated by real zlib-9 size.
- **DEFLATE** — a pure-JS optimal-parsing encoder (zopfli core loop: hash-chain match
  search, forward DP with exact bit costs, two-queue length-limited Huffman, 256 KiB
  row-aligned blocks) alongside a lazy encoder and zlib-9 best-of
  (memLevel 8/9 × default/filtered); per block and per image the smallest stream wins.
- **Deterministic** — fixed work budgets only, no clock, no randomness; the program
  runs twice on the server and must write byte-identical outputs. 60 s wall for all
  eight images, 1 CPU, 512 MB.

Measured on the kit's practice set (kit scorer): **718,651 / 1,000,000**
(667,000 = matching make.fun's scale compressor; ~420,000 = the fixed-Paeth house
baseline). Held-out sets drawn from fresh seeds: 715,607 and 717,089, all 8/8 answered.

https://make.fun/bounty/png-squeeze-01-run-20261127
