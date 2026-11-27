[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Humaedi95/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Humaedi95/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze

A lossless PNG re-encoder, written from scratch in plain Node.js: it reads
1280×720 RGBA screenshots and writes the same pixels back as PNGs as small as
it can — every pixel's red, green, blue and alpha decode exactly.

How it squeezes:

- **Colour-type reduction** — palette (≤256 colours, luminance-ordered so
  neighbouring colours get neighbouring indices), grey, grey+alpha, RGB or
  RGBA, whichever fits the image.
- **Filter search** — five row-filter strategies per image (no filter, Sub,
  Paeth, and two adaptive per-row strategies picked by entropy or by
  minimum absolute byte value); the smallest zlib output wins.
- **Deflate** — zlib level 9, best of the default and filtered strategies,
  one zlib stream in a single IDAT chunk.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png` for `i001`–`i008` and writes
`/output/<id>/image.png`, creating the output directories itself. Only Node
built-ins are used — nothing to install. One run takes about 10 seconds for
all 8 screenshots, and two runs write byte-identical files.
