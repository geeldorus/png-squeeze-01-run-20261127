# PNG Squeeze — Squeeze screenshots into the smallest PNG

[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/geeldorus/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/geeldorus/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for 1280×720 RGBA screenshots. It decodes each
screenshot, picks the smallest colour form and the best per-scanline filters,
then compresses the filtered data with zlib level 9 and with its own
optimal-parsing DEFLATE encoder, keeping whichever stream is smallest.
Everything is deterministic: two runs on the same inputs produce byte-identical
outputs, and the program never reads the clock, the environment, or any file
outside `/input`, `/output`, `/bot` and `/tmp`.

## How it works

- **Decode** (`main.ts`): full PNG decode to RGBA — all colour types (0, 2, 3,
  4, 6), 8-bit, non-interlaced, with PLTE/tRNS handling and CRC checks.
- **Analyse**: per image, detect opacity, greyness, and whether it uses at
  most 256 distinct colours.
- **Forms**: palette forms (colour type 3) in count, luminance and
  first-appearance order, plus grey/RGB/RGBA channel forms (types 0/2/4/6)
  with a tRNS transparency key when exactly one fully-transparent colour
  exists and no opaque pixel uses it.
- **Filters**: for each form, try fixed filters (None/Sub/Up/Average/Paeth),
  a minimum-absolute-sum heuristic, a distinct-byte-pair heuristic, and a
  brute-force per-row search that scores each of the 5 filters with a
  level-4 deflate over the preceding 32 KiB as dictionary.
- **Screening**: every (form, filter) candidate is compressed once with zlib
  level 6; the best two candidates go to the final round.
- **Final encode**: the best candidate is re-encoded with zlib level 9 and
  with the custom deflate in `deflate.mjs`; the runner-up is re-encoded with
  zlib level 9 only. The smallest stream wins.
- **Custom deflate** (`deflate.mjs`, written from the DEFLATE spec): hash-chain
  LZ77 match finding (15-bit hash, 128-entry chains), shortest-path (DP)
  optimal parsing with a bit-cost model refined over 3 iterations, length-
  limited Huffman codes via package-merge, and a per-block choice of fixed vs
  dynamic Huffman. Output is a standard zlib stream (0x78 0x9C + Adler-32).
- **Output**: only IHDR, PLTE, tRNS, IDAT and IEND chunks, 8-bit, not
  interlaced, each file at most 4 MiB.

## Verification (practice set, official kit scorer)

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat  | 12,496 | 13,547 | 718.37 |
| i002 | rich  | 51,852 | 55,063 | 705.54 |
| i003 | alpha | 99,905 | 107,892 | 716.02 |
| i004 | grey  | 101,176 | 110,521 | 723.03 |
| i005 | flat  | 16,552 | 18,669 | 742.25 |
| i006 | rich  | 171,765 | 185,295 | 715.35 |
| i007 | alpha | 60,935 | 64,285 | 701.40 |
| i008 | grey  | 24,851 | 26,807 | 715.30 |

**Total score 717,158** (all 8 instances exact/lossless, all answered). The
house fixed-Paeth baseline scores 420,399 on the same set, and answering at
exactly the scale compressor's size scores 666.67 per instance — this entry
beats the scale size on every instance. Two runs are byte-identical. Edge
cases (1×1 opaque/transparent, 2×2, flat, grey gradient, alpha stripes,
all-transparent, and incompressible noise) all encode and decode pixel-exact
under the kit's own decoder. Local runtime for the full 8-image set is about
45 s, inside the 60 s wall. The repository (sources + LICENSE + README) is
far below the 1 MiB repo limit.

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

`main.ts` (Node 22, no dependencies beyond Node's built-ins) reads
`$MAKEFUN_INPUT_DIR/<id>/image.png` for each `<id>` and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png`. Defaults are `/input` and `/output`.

## Files

- `main.ts` — PNG decode, analysis, form/filter search, screening, driver.
- `deflate.mjs` — own optimal-parsing DEFLATE encoder.
- `LICENSE` — MIT.
- `.makefun/freshness.json` — kit init anchor.

Built for the make.fun bounty
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/c/png-squeeze-01-run-20261127)
($100, top 25 paid). Referral: https://make.fun/r/wrkfr1gn
