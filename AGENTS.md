# AGENTS.md

Guidance for coding agents working in `/Users/brettcrowell/git/halftone` (**Halftone v2**).

## Project Overview

Halftone v2 is a real-time halftone video encoder, binary intermediate codec (`HTV2`), WebGL2 halftone renderer, multi-plate vector `.svg` exporter, and lightweight Svelte 5 UI.

- **Stack:** TypeScript (`^5.9.0`), Vite (`^8.2.2`), Svelte 5 (`^5.60.2`, runes mode), WebGL2 (`GLSL ES 3.00`), module Web Workers, Vitest (`^5.1.2`).
- **UI Rule:** Pure Svelte 5 + scoped CSS only. Do **not** add external UI component libraries or CSS frameworks.
- **Git Rule:** The original v1 implementation is preserved on the `legacy` branch (`c3b74cb`). Develop v2 on `master` and do not modify or rewrite `legacy`.

## Commands & Verification

Run these after every non-trivial change:

```bash
npm run check   # svelte-check --tsconfig ./tsconfig.json (must report 0 errors, 0 warnings)
npm test        # vitest run (bitstream, rANS, HTV2 codec, SVG exporter tests)
npm run build   # vite build (verifies main app bundle + dist/assets/codecWorker-*.js)
```

Local dev server: `npm run dev` (or `npm start`).

## Architecture & Directory Map

```text
src/
  capture/
    WebcamSource.ts           # getUserMedia + requestVideoFrameCallback loop
    TestPatternSource.ts      # 1280x720 animated calibration canvas (fallback / testing)
  codec/                      # ZERO-DOM pure TypeScript (Worker- & WASM-ready)
    types.ts                  # HTV2 header/constants, ColorMode, FrameType, EncoderConfig
    color.ts                  # Quant/dequant LUTs (neutral-anchored chroma LUTs)
    bitstream.ts              # BitWriter / BitReader, ZigZag, Exp-Golomb
    rans.ts                   # 32-bit byte-renormalizing rANS (32-symbol, 4096-slot table)
    encoder.ts                # HTV2 encoder: IIR denoise, MED I-frames, 16x16 tiled ME P-frames
    decoder.ts                # HTV2 decoder mirroring encoder state bit-for-bit
    container.ts              # .htv binary clip pack/unpack
  renderer/
    types.ts                  # RenderConfig, HalftoneMaskType, PaperStyle, ViewMode, ANGLE_PRESETS
    WebGLHalftoneEngine.ts    # Packed FBO sampler, double-buffered PBO readback, halftone pass
    svgExporter.ts            # Multi-plate print-ready vector .svg snapshot exporter
    shaders/
      fullscreen.vert.glsl    # 3-vertex fullscreen triangle (no VBO)
      sample_packed.frag.glsl # Packed GPU downsample (4xY Mono, Y+4:2:0 atlas, 4:4:4)
      halftone.frag.glsl      # Single-pass CMYK/Mono analytic spot renderer
  pipeline/
    codecWorkerTypes.ts       # Typed main <-> worker message protocol
    codecWorker.ts            # Module Web Worker running HalftoneEncoder + HalftoneDecoder
    HalftonePipeline.ts       # Orchestrates capture, PBO, Worker ping-pong, recording, replay
    metrics.ts                # Rolling telemetry (KB/s, ratio, FPS, MV tiles, stage timings)
  ui/
    App.svelte                # Root viewport, canvas stage, controls drawer, Reset & exports
    ControlsPanel.svelte      # Source/clip, HTV2 encoding, halftone mask/press, inspection UI
    TelemetryHud.svelte       # Live bitrate, sparkline, MV tiles, IDLE SKIP / WORKER+PBO HUD
tests/
  bitstream.test.ts
  rans.test.ts
  codec.test.ts
  svgExporter.test.ts
```

## Critical Invariants & Gotchas

1. **Zero-DOM Boundary in `src/codec/`:**
   - Never import DOM, Canvas, or WebGL APIs inside `src/codec/`. Everything operates on `Uint8Array` / `Int8Array` / `DataView` so it runs cleanly inside `codecWorker.ts` and stays ready for a future Rust/WASM swap.

2. **Chroma Neutral-Point Invariant (`128 → center → 128`):**
   - Uniform quantization lacks an exact `128` level at even bit depths (`2, 4, 6`), causing visible color tinting on grays.
   - Always use `buildChromaQuantLut` / `buildChromaDequantLut` in `src/codec/color.ts` and `CHROMA_ZERO = 128.0 / 255.0` in both GLSL shaders and `svgExporter.ts`.

3. **Encoder / Decoder Lockstep (`HTV2`):**
   - `HalftoneEncoder` and `HalftoneDecoder` maintain identical double-buffered reconstructed quantized planes (`prevRecon*` / `recon*`).
   - Chroma tiles (`8×8` in 4:2:0, `16×16` in 4:4:4) have an exact 1:1 tile-grid correspondence with `16×16` luma tiles for all dimensions (`ceil(ceil(n/2)/8) === ceil(n/16)`), and inherit luma motion vectors at zero extra wire bytes.
   - If luma falls back to `PLANE_RAW_PACKED` or `PLANE_ALL_SKIP`, both encoder and decoder **must** zero luma MVs before processing chroma planes.
   - Bump `HTV_FORMAT_VERSION` in `src/codec/types.ts` for any wire-breaking bitstream change.

4. **Zero-GC Buffer Ownership (PBO + Web Worker Transferables):**
   - `HalftoneDecoder.decode()` reuses its internal output typed arrays in-place (copy/assert before decoding the next frame in tests).
   - In `HalftonePipeline.ts`, `capturePool` (PBO → Worker → main) and `spareDecoded` (Worker → main → Worker) ping-pong ownership via `Transferable` lists. Never transfer `lastDecoded`'s buffers while they are active (needed at any instant by `rerenderLastFrame()` and `exportSvgSnapshot()`).
   - Call `engine.invalidatePbo()` and increment `configGeneration` on any structural resolution/colorMode/source change so stale in-flight PBO or Worker frames are discarded cleanly.

5. **Native Display Resolution & Idle-Frame Skip:**
   - Always size the display `<canvas>` to full physical pixels (`clientWidth * devicePixelRatio` × `clientHeight * devicePixelRatio`); resolution controls govern only the halftone grid (`cols × rows`).
   - `WebGLHalftoneEngine.renderDecoded()` skips both `texSubImage2D` and `gl.drawArrays` when `totalChangedCells === 0` and no render/resize state changed (except in `SplitCompare` or the first clearing frame of `DiffHeatmap`). Keep `svgExporter.ts` gamma (`toLinear = c * c`) and GCR curve (`smoothstep(0.12, 0.86, kBase)`) synchronized with `halftone.frag.glsl`.

6. **Texture Orientation:**
   - `UNPACK_FLIP_Y_WEBGL` is `false`. Row 0 of `<video>` (`v = 0`) maps to FBO row 0 (`gl.readPixels` row 0) → top-to-bottom row-major planes, matching `topLeftPx.y = uCanvasSize.y - gl_FragCoord.y` in `halftone.frag.glsl`.

7. **Toolchain Notes:**
   - Keep `typescript@^5.9.0` (do not upgrade to 7.x until `svelte-check` peer dependencies support it).
   - Under TypeScript 5.9+, explicitly annotate class fields initialized with `new Uint8Array(0)` as `: Uint8Array` if later reassigned from helpers returning `Uint8Array` (`Uint8Array<ArrayBufferLike>` vs `Uint8Array<ArrayBuffer>`).
