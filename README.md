# png-squeeze — Squeeze screenshots into the smallest PNG

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tiars837/png-squeeze-27-nov/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tiars837/png-squeeze-27-nov/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor for the [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty `png-squeeze-01-run-20261127`. It reads eight 1280×720 RGBA screenshots from `/input/<id>/image.png` and writes each one back as the smallest exact PNG it can, at `/output/<id>/image.png`.

## How it works

`main.ts` (Node 22, builtins only, no dependencies) runs one fixed pipeline per image:

1. **Decode** the stored PNG (inflate + unfilter, all five PNG filter types).
2. **Reduce the colour representation** losslessly: palette (≤256 distinct RGBA colours, two palette orders tried), grey, grey+alpha, RGB, or RGBA — whichever fits exactly. Fully transparent pixels keep their colour.
3. **Filter search**: six filter strategies (adaptive per-row choice by minimum sum of absolute signed bytes, adaptive per-row choice by minimum Shannon entropy, plus Paeth-only, Sub-only, Up-only, None-only) are trial-compressed with zlib level 6; the two smallest go to the final round.
4. **Final compression**: each finalist is compressed with zlib level 9 (default, filtered, and memLevel 9 variants); the smallest stream overall wins.
5. **Minimal PNG output**: only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` chunks, bit depth 8, no interlacing, a single zlib stream in `IDAT`.

The program is fully deterministic: no clock, no environment, no randomness — the same input always produces the same output bytes. It budgets a fixed amount of work per image, never a wall-clock cutoff.

## Run

```sh
node main.ts
```

Reads `/input/i001..i008/image.png`, writes `/output/<id>/image.png`.

## License

MIT — see [LICENSE](LICENSE).
