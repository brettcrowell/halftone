# Halftone v2

A high-performance real-time halftone video encoder, binary intermediate codec (`HTV2`), WebGL2 halftone renderer, and multi-plate SVG exporter built with TypeScript, WebGL2, Web Workers, and Svelte 5.

> The original v1 Canvas 2D / ASCII-bitstring implementation is preserved on the `legacy` branch.

## Highlights

- **Zero-Stall GPU Capture & Rendering (WebGL2):**
  - **Packed GPU Downsample FBOs (`sample_packed.frag.glsl`):** Packs 4 horizontal luma cells per `RGBA8` texel (`4×` smaller readback in Mono) and uses a single `Y + 4:2:0 Cb/Cr` GPU-downsampled atlas (`2.67×` smaller readback in `YCbCr 4:2:0`, eliminating CPU chroma averaging).
  - **Double-Buffered PBO Async Readback:** Uses WebGL2 `PIXEL_PACK_BUFFER` + `gl.fenceSync` so GPU DMA transfers never stall the main thread.
  - **Fast Single-Pass Halftone Shader (`halftone.frag.glsl`):** CPU-precomputed screen `cos`/`sin` and dot-gain gamma, algebraic optical linear-light gamma (`x*x` / `sqrt(x)`), rendered at **maximum native display resolution** (`viewport × devicePixelRatio`).
  - **Idle-Frame Redraw Skip:** Static P-frames (`totalChangedCells === 0`) skip both WebGL texture uploads and fullscreen redraws (`0.00 ms` GPU render cost).
- **Off-Main-Thread Codec Execution (Web Worker):**
  - Runs `HTV2` encoding and round-trip decoding inside a dedicated module Web Worker (`src/pipeline/codecWorker.ts`) with transferable ping-pong `ArrayBuffer`s for zero per-frame garbage collection.
- **`HTV2` Binary Codec (`src/codec/`):**
  - Zero-DOM, WASM-ready TypeScript codec operating on reusable `Uint8Array` buffers.
  - **Motion-Adaptive Temporal IIR Pre-Filter:** Suppresses webcam ISO flicker below threshold while snapping instantaneously on real motion.
  - **I-Frames:** JPEG-LS Median Edge Detector (MED) spatial prediction + 32-bit table-driven **rANS** entropy coding.
  - **P-Frames:** `16×16` luma / `8×8` chroma tile skip-masks, spatial-predicted `±4` diamond block motion estimation (`TILE_SKIP`, `TILE_DELTA`, `TILE_MV_COPY`, `TILE_MV_DELTA`), luma-gated chroma inheriting luma MVs (0 extra MV bytes), and rANS coding with `PLANE_ALL_SKIP` (`19 B` static 720p frame!) and `PLANE_RAW_PACKED` worst-case fallback.
  - Neutral-anchored chroma LUTs (`128 → center → 128`) guaranteeing exact zero-chroma gray fidelity across 2–8 bit depths.
  - Record, replay, export, and import standalone `.htv` binary clips.
- **Industry-Standard Halftone Screening & Vector SVG Export:**
  - Offset print screen angles: **45°** monochrome; **15° C / 75° M / 0° Y / 45° K** CMYK rosette with clear-centered phase offsets.
  - Area-calibrated PostScript/PDF spot functions: **Euclidean**, **Round Dot**, **Elliptical (Chain)**, **Diamond (Rhomboid)**, **Line Screen**, and phase-staggered **Bayer 8×8**.
  - Linear-light Skeleton Black GCR, calibrated subtractive process inks, paper stock presets, and one-click multi-plate **`.svg`** vector export.
- **Live Telemetry & Inspection:**
  - Real-time bitrate (`KB/s`), compression ratio vs. raw bit-packed baseline, frame-size sparkline, `MV Tiles`, `IDLE SKIP` / `WORKER+PBO` status, per-stage timings (`ms`), **Split Compare**, and **Δ Diff Heatmap** views.

## Getting Started

Use Node.js 20.19+ or 22.12+.

```bash
npm install
npm run dev
```

Open the local URL printed by Vite and allow webcam access (or switch to the built-in animated **Pattern** source if no webcam is attached).

### Scripts

- `npm run dev` / `npm start` — Start Vite dev server
- `npm run check` — Type-check TypeScript and Svelte components (`svelte-check`)
- `npm test` — Run `HTV2` bitstream, rANS, codec, and SVG exporter unit tests (`vitest`)
- `npm run build` — Create production bundle + Web Worker chunk in `dist/`
- `npm run preview` — Preview production build locally

## Architecture

See [docs/PLAN.md](docs/PLAN.md) for the full pipeline architecture, `HTV2` wire format specification, and optimization details.

## License

MIT. See `LICENSE.txt`.
