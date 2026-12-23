# Third-Party Notices

ACC contains independently adapted policy code and data-format compatibility based on the following MIT-licensed open-source projects. The original copyright notices and license terms are reproduced below.

## dsh-active-compression upstream

- Upstream project: <https://github.com/a1398394385/dsh-active-compression>
- Copyright (c) 2026 帅麾 (GitHub: [a1398394385](https://github.com/a1398394385); commits also authored as Mr.XYS).
- License: MIT (as declared by the upstream project).
- This local fork is derived from that upstream codebase. Upstream fixes and documentation retained here remain the work of their original authors. In particular, 0.7.1 aligns its milestone state guard, configuration hot-reload design, evidence against automatic micro cuts, and pricing/baseline lessons with the upstream review.

## Research attribution (ideas only)

- **dsh-context-compression-improved** — Copyright (c) 2026 WilliamShi666 (original selector) and fork additions by drscrewdriver; MIT. Its fresh tool-result reducer taxonomy and read-only shadow evaluation approach informed this fork's research notes and default-off Fresh shadow. No CCI code or tokenizer assets are bundled.
- **dsh-prime-memory** — Copyright (c) 2026 drscrewdriver; MIT. Studied only as an orthogonal long-term-memory system; no code is included.
- **Warm-cache / multimodal research** — The opt-in 0.9.0 warm-handoff and image-reference features are independent implementations informed by the published ideas of pi-prefix-cache-compaction, hermes-warm-compaction, pi-kvc, pi-context-logbook and context-attachment-manager. Their code is not copied or bundled; the survey report records each project and license.

## context-tomb-stone

- `src/tombstone.ts` (minimal lossless tool-result archive, SQLite ledger schema, zstd blob storage, tombstone marker format and retrieval compatibility) is independently adapted from **context-tomb-stone**:
  - <https://github.com/Lng-ux/context-tomb-stone>
  - version referenced during development: `0.5.1` (MIT)

Copyright notice from the upstream license:

```text
MIT License

Copyright (c) 2026 Lng-ux

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

These notices apply to the adapted portions only. The rest of ACC remains under its own MIT license. The automatic small-knife module and its dsh-live-compact-x derivative were completely removed in 0.7.1; no such code is distributed in this release, and prior releases' notices remain available in git history.
