<script lang="ts">
  import { onMount } from 'svelte';
  import type { EncoderConfig } from '../codec/types';
  import {
    DEFAULT_ENCODER_CONFIG,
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

  let canvasEl: HTMLCanvasElement | undefined = $state();
  let pipeline: HalftonePipeline | null = null;

  let sourceMode = $state<SourceMode>('webcam');
  let paused = $state(false);
  let targetFps = $state(DEFAULT_TARGET_FPS);
  let drawerOpen = $state(true);
  let showHud = $state(true);
  let notice = $state<string | null>(null);
  let fatalError = $state<string | null>(null);

  let encoderConfig = $state<EncoderConfig>({ ...DEFAULT_ENCODER_CONFIG });
  let renderConfig = $state<RenderConfig>({ ...DEFAULT_RENDER_CONFIG });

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

  function handleUpdateEncoder(partial: Partial<EncoderConfig>): void {
    encoderConfig = { ...encoderConfig, ...partial };
    pipeline?.updateEncoderConfig(partial);
  }

  function handleUpdateRender(partial: Partial<RenderConfig>): void {
    renderConfig = { ...renderConfig, ...partial };
    pipeline?.updateRenderConfig(partial);
  }

  function handleResetControls(): void {
    const nextEnc: EncoderConfig = { ...DEFAULT_ENCODER_CONFIG };
    const nextRen: RenderConfig = { ...DEFAULT_RENDER_CONFIG };
    encoderConfig = nextEnc;
    renderConfig = nextRen;
    targetFps = DEFAULT_TARGET_FPS;
    pipeline?.updateEncoderConfig(nextEnc);
    pipeline?.updateRenderConfig(nextRen);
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
        updateSplitFromPointer(e);
      }
    }}
    onpointermove={(e) => {
      if (draggingSplit) updateSplitFromPointer(e);
    }}
    onpointerup={() => {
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
    <button class="pill-btn" onclick={() => (showHud = !showHud)}>
      {showHud ? 'Hide HUD' : 'HUD'}
    </button>
    <button class="pill-btn" onclick={() => (drawerOpen = !drawerOpen)}>
      {drawerOpen ? 'Hide Controls' : 'Controls'}
    </button>
  </div>

  {#if drawerOpen}
    <aside class="drawer" aria-label="Halftone Controls">
      <header class="drawer-head">
        <span class="brand">HALFTONE <span class="ver">v2 / HTV2</span></span>
        <button
          class="reset-btn"
          onclick={handleResetControls}
          title="Reset encoding, halftone mask, and FPS controls to defaults"
        >
          Reset
        </button>
      </header>
      <div class="drawer-scroll">
        <ControlsPanel
          {sourceMode}
          {paused}
          {targetFps}
          {encoderConfig}
          {renderConfig}
          {clipStatus}
          onSourceMode={handleSourceMode}
          onTogglePause={handleTogglePause}
          onForceKeyframe={handleForceKeyframe}
          onTargetFps={handleTargetFps}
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
    position: relative;
    width: 100vw;
    height: 100vh;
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
  }

  .top-right-toggles {
    position: fixed;
    top: 14px;
    right: 14px;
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
    cursor: pointer;
    font-size: 11px;
    font-weight: 600;
  }

  .pill-btn:hover {
    background: rgba(34, 38, 48, 0.92);
  }

  .drawer {
    position: fixed;
    top: 52px;
    right: 14px;
    bottom: 14px;
    width: 288px;
    z-index: 25;
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    backdrop-filter: blur(14px);
    overflow: hidden;
  }

  .drawer-head {
    padding: 10px 14px;
    border-bottom: 1px solid var(--panel-border);
    display: flex;
    align-items: center;
    justify-content: space-between;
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

  .drawer-scroll {
    flex: 1;
    overflow-y: auto;
  }

  .notice-pill {
    position: fixed;
    bottom: 16px;
    left: 16px;
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 420px;
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    backdrop-filter: blur(12px);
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
</style>
