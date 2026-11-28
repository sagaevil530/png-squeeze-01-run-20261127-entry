# png-squeeze-01-run-20261127-entry

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sagaevil530/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sagaevil530/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for make.fun's "Squeeze screenshots into the smallest PNG" bounty, $100 in USDC. One program (`main.ts`, Node 22, no dependencies) reads each 1280x720 RGBA screenshot from `/input/<id>/image.png` and writes the same image, losslessly, in as few bytes as it can to `/output/<id>/image.png`.

How it squeezes:

- **Colour-type reduction** — a palette (at most 256 colours, transparent entries first) when the image has few colours, grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA otherwise, and a tRNS key when a single fully transparent value is the only non-opaque colour.
- **Filter search** — every form is screened with fixed filters, the minimum-sum and fewest-pairs heuristics, and per-row brute force (each row's five filters weighed by a real deflate run against the preceding 32 KiB), the smallest by zlib level 6 winning.
- **Custom DEFLATE** — a from-scratch optimal-ish encoder: lazy LZ77 matching over hash chains (deep search, 32 KiB window shared across blocks), dynamic Huffman coding with length-limited code lengths, per-block static/dynamic/stored choice, and 256 KiB blocks. The winner is kept only when it beats zlib level 9 (and level 6) on the same filtered data, so the output is never worse than stock zlib.

The program is fully deterministic (no clock, no randomness, no network, no environment reads beyond the input/output directories), so two executions write identical bytes. It runs the whole 8-instance set well inside the 60-second wall.

## Run it

```sh
node main.ts
```

With custom directories (as the kit's local runs do):

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
