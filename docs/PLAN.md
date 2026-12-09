# Halftone v2 — Architecture & Implementation Plan

A ground-up rewrite of Halftone focused on **real-time performance**, **encoding efficiency (`HTV2`)**, **configurable output & color modes**, **industry-standard halftone screening**, and **vector SVG export**.

---

## 1. Core Objectives

### Implemented
1. **Zero-Stall Performance:** Packed GPU downsample FBOs + WebGL2 double-buffered PBO async readback (`fenceSync`), dedicated Web Worker codec offload with transferable ping-pong `ArrayBuffer`s, CPU-precomputed shader trig/gamma, and zero-work idle-frame redraw skipping.
2. **High-Efficiency `HTV2` Binary Codec:** Motion-adaptive temporal IIR pre-filter, JPEG-LS MED spatial keyframe prediction, `16×16` tiled skip-masks + spatial-predicted `±4` diamond block motion estimation (`TILE_MV_COPY` / `TILE_MV_DELTA`), luma-gated chroma with inherited luma MVs, and 32-bit table-driven **rANS** entropy coding.
3. **Configurable Encoding:** Live controls for grid resolution (`80×45` up to `1280×720`), Color (`YCbCr 4:2:0` / `4:4:4`) vs. B&W (`Mono`), independent luma/chroma bit depth (`5-bit Y / 4-bit C` default), temporal deadzone, keyframe interval, temporal IIR denoise toggle, and motion estimation toggle.
4. **Industry-Standard Halftone Masks & SVG Export:** Offset print screen angles (mono `45°`; CMYK `15°/75°/0°/45°` clear-centered rosette), area-calibrated PostScript/PDF spot functions (Euclidean, Round, Elliptical, Diamond, Line) plus phase-staggered Bayer 8×8, rendered via WebGL2 at **maximum native display resolution (viewport × DPR)**, plus print-ready multi-plate **`.svg`** vector export.
5. **Lightweight Pure Svelte 5 UI & `.htv` Clips:** Zero external UI libraries; live telemetry HUD (bitrate KB/s, compression ratio, sparkline, MV tile count, `IDLE SKIP` indicator, stage timings), Reset button, Split Compare, Δ Diff Heatmap, and in-memory Record/Replay + `.htv` export/import.

### Deferred to Later Phases
- Rust / WASM codec port (TypeScript `Uint8Array` codec keeps a strict, zero-DOM boundary so a WASM swap later is drop-in).
- Network transport (WebRTC DataChannel / WebSocket streaming).
- Audio capture/muxing and video container (MP4/WebM) export.

---

## 2. Git & Deployment Strategy

- **Preserve v1:** `legacy` branch from `master` (`c3b74cb`) holds the original Canvas 2D / ASCII-bitstring app.
- **Develop v2:** Built directly on `master`.
- **Hygiene:** `.gitignore` excludes `.DS_Store`, `dist/`, and local scratch artifacts.

---

## 3. High-Level Architecture

```mermaid
flowchart LR
    Cam["Webcam / Test Pattern<br/>requestVideoFrameCallback"] --> Sampler["WebGL2 Packed FBO Sampler<br/>4xY Mono / 4:2:0 GPU Atlas<br/>Double-Buffered PBO + fenceSync"]
    Sampler -->|"Zero-copy Transferable<br/>ArrayBuffer ping-pong"| Worker["Codec Web Worker<br/>HTV2 Encoder + Decoder<br/>IIR + MED + 16x16 ME + rANS"]
    Worker -->|"HTV2 Packet (Record/.htv)<br/>+ Recycled Planes / IDLE skip"| Render["WebGL2 Halftone Renderer<br/>1-pass precomputed trig/gamma<br/>(Skipped when Δ = 0)"]
    Render --> Canvas["Display Canvas<br/>(Always Max Native DPR)"]
    Worker -.->|"Multi-plate SVG snapshot"| Svg["Vector .svg Exporter"]
    Pipeline["Telemetry Collector<br/>(throttled ~8 Hz)"] -.-> UI["Svelte 5 HUD &amp; Controls"]
```

---

## 4. Industry-Standard Halftone Masks & Color Pipeline

### 4.1 Screen Angles (Offset Print Standards)

| Mode / Channel | Standard Angle | Rationale |
|---|---|---|
| **Monochrome (K)** | **45°** | Human eye is least sensitive to 45° diagonal grids |
| **Cyan (C)** | **15°** | 30° from Black, 60° from Magenta |
| **Magenta (M)** | **75°** | 30° from Black, 60° from Cyan |
| **Yellow (Y)** | **0°** | Lowest luminance contrast; assigned to the most visible axis |
| **Black (K)** | **45°** | Highest contrast; assigned to the least visible axis |

### 4.2 Spot Functions & Threshold Masks
Evaluated analytically in each rotated halftone cell `(u, v) ∈ [-1, 1]²` (area-calibrated with CPU-precomputed dot-gain gamma):

1. **Euclidean (PostScript / PDF Default):** Circular ink dots in highlights (`t < 0.5`), checkerboard join at 50%, circular paper holes in shadows (`t > 0.5`).
2. **Round Dot:** Exact `πr²/4 = t` up to `t = π/4`, then smoothly expanding to corners (`√2`) at `t = 1`.
3. **Elliptical (Chain):** Elongated dots joining along X at ~35% and Y at ~65% for smooth midtones.
4. **Diamond / Rhomboid:** Area-linear `|u| + |v|` diamond dots.
5. **Line Screen:** Area-linear parallel lines along the screen angle.
6. **Bayer 8×8:** Dispersed-dot FM ordered threshold mask with per-plate phase offsets `(0,0) / (4,0) / (0,4) / (4,4)`.

### 4.3 Color Pipeline (Neutral-Anchored YCbCr → Linear-Light CMYK)
- **Wire encoding:** `Mono` (`Y`), `YCbCr 4:2:0` (default), or `YCbCr 4:4:4`. Chroma quantizer anchors exact neutral gray `128 → center → 128` at all bit depths `2..8` to eliminate even-bit color tinting.
- **Shader separation:** Decoded `Y`, `Cb`, `Cr` planes are uploaded as separate `R8` textures. Each angled CMYK lattice snaps to its rotated dot center, converts `YCbCr → sRGB → optical linear (x*x) → CMYK` with Skeleton Black GCR, multiplies calibrated linear process inks onto paper stock, and converts back via `sqrt(x)`.

---

## 5. Intermediate Binary Format (`HTV2`)

### 5.1 Frame Packet Structure (16-Byte Header + Plane Payloads)

```text
Offset  Size   Field          Description
0       2      magic          0x48 0x54 ("HT")
2       1      versionFlags   bits 0..3: version (2)
                              bit 4: frameType (0 = I-frame, 1 = P-frame)
                              bits 5..6: colorMode (0 = Mono, 1 = YCbCr 4:2:0, 2 = YCbCr 4:4:4)
                              bit 7: reserved
3       1      quantMeta      bits 0..3: luma bitDepth (2..8, default 5)
                              bits 4..7: chroma bitDepth (2..8, default 4)
4       2      cols           uint16 LE — halftone grid width
6       2      rows           uint16 LE — halftone grid height
8       4      timestampMs    uint32 LE — capture timestamp relative to stream start
12      4      payloadBytes   uint32 LE — byte length of compressed plane payload
16      N      payload        Compressed Y (and Cb, Cr) planes
```

### 5.2 Per-Plane Coding Modes
Each plane starts with a 1-byte mode tag:
- `0x00` (`PLANE_ALL_SKIP`): Entire plane identical to previous frame (`1 byte` total; a static 720p color P-frame is `19 bytes`).
- `0x01` (`PLANE_RAW_PACKED`): Raw bit-packed fallback guaranteeing output never exceeds raw quantized size on adversarial random noise.
- `0x02` (`PLANE_IFRAME_MED_RANS`): JPEG-LS MED spatial prediction → ZigZag residuals → 32-symbol **rANS** bitstream + optional Exp-Golomb escape tail.
- `0x03` (`PLANE_PFRAME_TILED_RANS`): `16×16` luma / `8×8` (4:2:0) chroma tiles with 2-bit tile modes (`TILE_SKIP`, `TILE_DELTA`, `TILE_MV_DELTA`, `TILE_MV_COPY`), 1-byte `±4` luma MVs (inherited at 0 byte cost by chroma), and rANS-coded residuals for active tiles only.

### 5.3 `.htv` Clip Container

```text
Offset  Size   Field          Description
0       4      magic          "HTV1" (0x48 0x54 0x56 0x31)
4       2      version        uint16 LE (2)
6       2      flags          uint16 LE (0)
8       4      frameCount     uint32 LE
12      4      durationMs     uint32 LE
16      ...    frames         Concatenated HTV2 frame packets
```
