<script lang="ts">
  import { onMount } from 'svelte';
  import type { CameraFacing } from '../capture/WebcamSource';
  import type { EncoderConfig } from '../codec/types';
  import {
    DEFAULT_ENCODER_CONFIG,
    DEFAULT_GRID_LONG_EDGE,
    DEFAULT_RENDER_CONFIG,
    HalftonePipeline,
    type ClipStatus,
    type SourceMode,
  } from '../pipeline/HalftonePipeline';
  import type { PipelineTelemetry } from '../pipeline/metrics';
  import { ViewMode, type RenderConfig } from '../renderer/types';
  import ControlsPanel from './ControlsPanel.svelte';
  import TelemetryHud from './TelemetryHud.svelte';

  const DEFAULT_TARGET_FPS = 30;
  const isInitialPortrait =
    typeof window !== 'undefined' && window.innerHeight > window.innerWidth;

  let canvasEl: HTMLCanvasElement | undefined = $state();
  let pipeline: HalftonePipeline | null = null;

  let sourceMode = $state<SourceMode>('webcam');
  let cameraFacing = $state<CameraFacing>('user');
  let gridLongEdge = $state(DEFAULT_GRID_LONG_EDGE);
  let paused = $state(false);
  let targetFps = $state(DEFAULT_TARGET_FPS);
  let drawerOpen = $state(typeof window !== 'undefined' ? window.innerWidth >= 768 : true);
  let showHud = $state(true);
  let notice = $state<string | null>(null);
  let fatalError = $state<string | null>(null);

  let encoderConfig = $state<EncoderConfig>({ ...DEFAULT_ENCODER_CONFIG });
  let renderConfig = $state<RenderConfig>({
    ...DEFAULT_RENDER_CONFIG,
    fillScreen: isInitialPortrait,
  });

  let clipStatus = $state<ClipStatus>({
    recording: false,
    frameCount: 0,
    totalBytes: 0,
    durationMs: 0,
  });

  let telemetry = $state<PipelineTelemetry>({
    fps: 0,
    captureMs: 0,
    encodeMs: 0,
    decodeMs: 0,
    renderMs: 0,
    totalMs: 0,
    lastFrameBytes: 0,
    lastFrameType: 'I',
    rawPackedBytes: 0,
    bitrateKBps: 0,
    compressionRatio: 1,
    changedPct: 0,
    mvTiles: 0,
    idleSkipped: false,
    canvasWidth: 0,
    canvasHeight: 0,
    gridCols: DEFAULT_ENCODER_CONFIG.cols,
    gridRows: DEFAULT_ENCODER_CONFIG.rows,
    recentFrameBytes: [],
  });

  onMount(() => {
    if (!canvasEl) return;
    try {
      pipeline = new HalftonePipeline(
        canvasEl,
        {
          onTelemetry: (t) => {
            telemetry = t;
          },
          onClipStatus: (c) => {
            clipStatus = c;
          },
          onSourceNotice: (msg) => {
            notice = msg;
          },
          onGridDimensionsChange: (cols, rows) => {
            encoderConfig = { ...encoderConfig, cols, rows };
            gridLongEdge = Math.max(cols, rows);
          },
          onRenderConfigSync: (partial) => {
            renderConfig = { ...renderConfig, ...partial };
          },
          onCameraFacingChange: (facing) => {
            cameraFacing = facing;
          },
        },
        encoderConfig,
        renderConfig,
      );
      pipeline.start('webcam').then((actual) => {
        sourceMode = actual;
      });
    } catch (err) {
      fatalError = err instanceof Error ? err.message : String(err);
    }

    return () => {
      pipeline?.destroy();
      pipeline = null;
    };
  });

  async function handleSourceMode(mode: SourceMode): Promise<void> {
    if (!pipeline) return;
    const actual = await pipeline.setSourceMode(mode);
    sourceMode = actual;
  }

  async function handleFlipCamera(): Promise<void> {
    if (!pipeline) return;
    cameraFacing = await pipeline.flipCamera();
  }

  function handleTogglePause(): void {
    paused = !paused;
    pipeline?.setPaused(paused);
  }

  function handleForceKeyframe(): void {
    pipeline?.forceKeyframe();
  }

  function handleTargetFps(fps: number): void {
    targetFps = fps;
    pipeline?.setTargetFps(fps);
  }

  function handleGridLongEdge(longEdge: number): void {
    gridLongEdge = longEdge;
    if (!pipeline) return;
    const { cols, rows } = pipeline.setGridLongEdge(longEdge);
    encoderConfig = { ...encoderConfig, cols, rows };
  }

  function handleUpdateEncoder(partial: Partial<EncoderConfig>): void {
    encoderConfig = { ...encoderConfig, ...partial };
    if (partial.cols !== undefined || partial.rows !== undefined) {
      gridLongEdge = Math.max(encoderConfig.cols, encoderConfig.rows);
    }
    pipeline?.updateEncoderConfig(partial);
  }

  function handleUpdateRender(partial: Partial<RenderConfig>): void {
    renderConfig = { ...renderConfig, ...partial };
    pipeline?.updateRenderConfig(partial);
  }

  function handleResetControls(): void {
    const isPortraitNow =
      typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
    const nextRen: RenderConfig = {
      ...DEFAULT_RENDER_CONFIG,
      fillScreen: isPortraitNow,
      mirror: sourceMode === 'webcam' ? cameraFacing === 'user' : DEFAULT_RENDER_CONFIG.mirror,
    };
    renderConfig = nextRen;
    pipeline?.updateRenderConfig(nextRen);

    gridLongEdge = DEFAULT_GRID_LONG_EDGE;
    const adapted = pipeline?.setGridLongEdge(DEFAULT_GRID_LONG_EDGE) ?? {
      cols: DEFAULT_ENCODER_CONFIG.cols,
      rows: DEFAULT_ENCODER_CONFIG.rows,
    };
    const nextEnc: EncoderConfig = {
      ...DEFAULT_ENCODER_CONFIG,
      cols: adapted.cols,
      rows: adapted.rows,
    };
    encoderConfig = nextEnc;
    targetFps = DEFAULT_TARGET_FPS;
    pipeline?.updateEncoderConfig(nextEnc);
    pipeline?.setTargetFps(DEFAULT_TARGET_FPS);
  }

  function handleToggleRecord(): void {
    if (!pipeline) return;
    if (clipStatus.recording) {
      pipeline.stopRecording();
    } else {
      pipeline.startRecording();
    }
  }

  function handleExportClip(): void {
    const bytes = pipeline?.exportClipBytes();
    if (!bytes) return;
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `halftone-${encoderConfig.cols}x${encoderConfig.rows}-${Date.now()}.htv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleExportSvg(): void {
    const svg = pipeline?.exportSvgSnapshot();
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `halftone-${encoderConfig.cols}x${encoderConfig.rows}-${Date.now()}.svg`;
    a.click();
    URL.revokeObjectURL(url);
    notice = `Exported vector SVG (${(blob.size / 1024).toFixed(0)} KB)`;
  }

  async function handleImportClip(file: File): Promise<void> {
    if (!pipeline) return;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      await pipeline.importClipBytes(buf);
      sourceMode = 'replay';
      notice = `Playing ${file.name} (${(buf.byteLength / 1024).toFixed(1)} KB)`;
    } catch (err) {
      notice = `Failed to load clip: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  let draggingSplit = false;
  function updateSplitFromPointer(e: PointerEvent): void {
    if (!canvasEl || renderConfig.viewMode !== ViewMode.SplitCompare) return;
    const rect = canvasEl.getBoundingClientRect();
    const frac = Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / rect.width));
    handleUpdateRender({ splitPos: frac });
  }
</script>

<main class="viewport">
  <canvas
    bind:this={canvasEl}
    class="stage"
    class:split-cursor={renderConfig.viewMode === ViewMode.SplitCompare}
    onpointerdown={(e) => {
      if (renderConfig.viewMode === ViewMode.SplitCompare) {
        draggingSplit = true;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        updateSplitFromPointer(e);
      }
    }}
    onpointermove={(e) => {
      if (draggingSplit) updateSplitFromPointer(e);
    }}
    onpointerup={() => {
      draggingSplit = false;
    }}
    onpointercancel={() => {
      draggingSplit = false;
    }}
  ></canvas>

  {#if fatalError}
    <div class="error-banner">{fatalError}</div>
  {/if}

  {#if showHud && !fatalError}
    <TelemetryHud {telemetry} />
  {/if}

  {#if notice}
    <div class="notice-pill">
      <span>{notice}</span>
      <button class="dismiss" onclick={() => (notice = null)} aria-label="Dismiss notice">×</button>
    </div>
  {/if}

  <div class="top-right-toggles">
    {#if sourceMode === 'webcam'}
      <button
        class="pill-btn"
        onclick={handleFlipCamera}
        title={`Switch camera (currently ${cameraFacing === 'user' ? 'front' : 'rear'})`}
      >
        Flip
      </button>
    {/if}
    <button
      class="pill-btn"
      class:active={renderConfig.fillScreen}
      onclick={() => handleUpdateRender({ fillScreen: !renderConfig.fillScreen })}
      title={renderConfig.fillScreen
        ? 'Fill mode (full screen) — tap for Fit (native uncropped camera FOV)'
        : 'Fit mode (native uncropped camera FOV) — tap for Fill (full screen)'}
    >
      {renderConfig.fillScreen ? 'Fill' : 'Fit'}
    </button>
    <button class="pill-btn" class:active={showHud} onclick={() => (showHud = !showHud)}>
      {#if showHud}<span class="hide-sm">Hide </span>HUD{:else}HUD{/if}
    </button>
    <button
      class="pill-btn"
      class:active={drawerOpen}
      onclick={() => (drawerOpen = !drawerOpen)}
    >
      {#if drawerOpen}<span class="hide-sm">Hide </span>Controls{:else}Controls{/if}
    </button>
  </div>

  {#if drawerOpen}
    <aside class="drawer" aria-label="Halftone Controls">
      <header class="drawer-head">
        <span class="brand">HALFTONE <span class="ver">v2 / HTV2</span></span>
        <div class="head-actions">
          <button
            class="reset-btn"
            onclick={handleResetControls}
            title="Reset encoding, halftone mask, and FPS controls to defaults"
          >
            Reset
          </button>
          <button
            class="close-sheet-btn"
            onclick={() => (drawerOpen = false)}
            aria-label="Close controls"
          >
            ×
          </button>
        </div>
      </header>
      <div class="drawer-scroll">
        <ControlsPanel
          {sourceMode}
          {cameraFacing}
          {gridLongEdge}
          {paused}
          {targetFps}
          {encoderConfig}
          {renderConfig}
          {clipStatus}
          onSourceMode={handleSourceMode}
          onFlipCamera={handleFlipCamera}
          onTogglePause={handleTogglePause}
          onForceKeyframe={handleForceKeyframe}
          onTargetFps={handleTargetFps}
          onGridLongEdge={handleGridLongEdge}
          onUpdateEncoder={handleUpdateEncoder}
          onUpdateRender={handleUpdateRender}
          onToggleRecord={handleToggleRecord}
          onExportClip={handleExportClip}
          onImportClip={handleImportClip}
          onExportSvg={handleExportSvg}
        />
      </div>
    </aside>
  {/if}
</main>

<style>
  .viewport {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
  }

  .stage {
    width: 100%;
    height: 100%;
    display: block;
  }

  .stage.split-cursor {
    cursor: ew-resize;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .top-right-toggles {
    position: fixed;
    top: calc(12px + env(safe-area-inset-top));
    right: calc(12px + env(safe-area-inset-right));
    z-index: 30;
    display: flex;
    gap: 6px;
  }

  .pill-btn {
    padding: 6px 11px;
    border-radius: 7px;
    border: 1px solid var(--panel-border);
    background: var(--panel);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    cursor: pointer;
    font-size: 11px;
    font-weight: 600;
  }

  .pill-btn:hover {
    background: rgba(34, 38, 48, 0.92);
  }

  .drawer {
    position: fixed;
    top: calc(50px + env(safe-area-inset-top));
    right: calc(12px + env(safe-area-inset-right));
    bottom: calc(12px + env(safe-area-inset-bottom));
    width: 288px;
    z-index: 25;
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    overflow: hidden;
  }

  .drawer-head {
    padding: 10px 14px;
    border-bottom: 1px solid var(--panel-border);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .brand {
    font-weight: 800;
    font-size: 12px;
    letter-spacing: 0.08em;
  }

  .ver {
    font-family: var(--mono);
    font-weight: 500;
    color: var(--accent);
    letter-spacing: 0;
  }

  .reset-btn {
    padding: 3px 8px;
    border-radius: 5px;
    border: 1px solid var(--panel-border);
    background: rgba(255, 255, 255, 0.06);
    color: var(--muted);
    cursor: pointer;
    font-size: 11px;
    font-weight: 500;
    transition: background 0.12s, color 0.12s, border-color 0.12s;
  }

  .reset-btn:hover {
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.25);
    color: var(--text);
  }

  .close-sheet-btn {
    display: none;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 5px;
    border: 1px solid var(--panel-border);
    background: rgba(255, 255, 255, 0.06);
    color: var(--muted);
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
  }

  .drawer-scroll {
    flex: 1;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
  }

  .notice-pill {
    position: fixed;
    bottom: calc(14px + env(safe-area-inset-bottom));
    left: calc(14px + env(safe-area-inset-left));
    right: auto;
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(420px, calc(100vw - 28px));
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    font-size: 12px;
  }

  .dismiss {
    background: none;
    border: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 0 2px;
  }

  .error-banner {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 24px;
    background: rgba(14, 15, 19, 0.92);
    color: #ff8066;
    font-family: var(--mono);
    z-index: 50;
  }

  @media (max-width: 767px) {
    .top-right-toggles {
      top: calc(10px + env(safe-area-inset-top));
      right: calc(10px + env(safe-area-inset-right));
      gap: 4px;
    }

    .pill-btn {
      padding: 5px 7px;
      font-size: 10.5px;
    }

    .pill-btn.active {
      border-color: rgba(242, 92, 59, 0.55);
    }

    .hide-sm {
      display: none;
    }

    .drawer {
      top: auto;
      left: 0;
      right: 0;
      bottom: 0;
      width: 100%;
      max-height: 62dvh;
      border-radius: 14px 14px 0 0;
      border-left: none;
      border-right: none;
      border-bottom: none;
      padding-bottom: env(safe-area-inset-bottom);
    }

    .close-sheet-btn {
      display: grid;
      place-items: center;
    }

    .notice-pill {
      left: calc(10px + env(safe-area-inset-left));
      right: calc(10px + env(safe-area-inset-right));
      max-width: none;
    }
  }
</style>
