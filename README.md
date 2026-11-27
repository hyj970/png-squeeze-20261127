# png-squeeze-20261127

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/hyj970/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/hyj970/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG re-encoder that squeezes 1280x720 screenshots into the smallest
possible PNG. It decodes the stored RGBA input, reduces the colour type
(palette / grey / grey+alpha / RGB / RGBA with a tRNS key where possible),
picks per-row PNG filters (fixed, minimum-sum, brute-force by real deflate
cost), and compresses with both Node zlib level 9 and a custom optimal-parse
deflate (greedy lazy matching for the cost model, then an optimal-parse
dynamic-programming pass with multi-distance match candidates and dynamic
Huffman coding), keeping the smallest output. Deterministic: two runs write
byte-identical files, well inside the 60 second wall.

Built for make.fun — sign up with referral code xwk0pxbf.

## Run

```sh
node main.ts
```

Reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths, as in the
kit's starter). Node 22+, no dependencies, no network.
