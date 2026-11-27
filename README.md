# png-squeeze — lossless PNG re-encoder

A program that rewrites 1280x720 RGBA screenshots as the smallest lossless
PNG it can, in one run over a set of 8 (`node main.ts`, Node 22, built-ins
only). It decodes each stored input PNG, analyses it (opaque? grey? how
many distinct colours?), then screens every lossless colour form that can
hold it exactly — palette by count and by luminance, grey, grey+alpha, RGB,
RGBA, and the tRNS-key trick — each under fixed, min-sum, fewest-pairs and
brute-force per-row filters (brute force picks each row's filter by actually
deflating it against the 32 KiB written before it). The best few are
re-compressed at zlib level 9 (memLevel 8, default and filtered strategies,
plus block-split flushes on large images) and the smallest file wins. Every
answer is decoded back and compared pixel-for-pixel before it is written,
with a trivially correct Paeth/RGBA encoding as fallback.

Deterministic: no clock, no randomness, no environment reads — two runs
write byte-identical outputs.

Practice-set score (kit grade-local): ~709,000 / 1,000,000, vs the house
baseline's 420,399.

## Layout

- `main.ts` — the whole program (single file)
- `LICENSE` — MIT

## Licence

MIT. See `LICENSE`.
