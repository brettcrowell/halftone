<script lang="ts">
  import type { CameraFacing } from '../capture/WebcamSource';
  import { ColorMode, type EncoderConfig } from '../codec/types';
  import type { ClipStatus, SourceMode } from '../pipeline/HalftonePipeline';
  import {
    HalftoneMaskType,
    MASK_LABELS,
    PaperStyle,
    ViewMode,
    type AnglePresetId,
    type RenderConfig,
  } from '../renderer/types';

  interface Props {
    sourceMode: SourceMode;
    cameraFacing: CameraFacing;
    gridLongEdge: number;
    paused: boolean;
    targetFps: number;
    encoderConfig: EncoderConfig;
    renderConfig: RenderConfig;
    clipStatus: ClipStatus;
    onSourceMode: (mode: SourceMode) => void;
    onFlipCamera: () => void;
    onTogglePause: () => void;
    onForceKeyframe: () => void;
    onTargetFps: (fps: number) => void;
    onGridLongEdge: (longEdge: number) => void;
    onUpdateEncoder: (partial: Partial<EncoderConfig>) => void;
    onUpdateRender: (partial: Partial<RenderConfig>) => void;
    onToggleRecord: () => void;
    onExportClip: () => void;
    onImportClip: (file: File) => void;
    onExportSvg: () => void;
  }

  let {
    sourceMode,
    cameraFacing,
    gridLongEdge,
    paused,
    targetFps,
    encoderConfig,
    renderConfig,
    clipStatus,
    onSourceMode,
    onFlipCamera,
    onTogglePause,
    onForceKeyframe,
    onTargetFps,
    onGridLongEdge,
    onUpdateEncoder,
    onUpdateRender,
    onToggleRecord,
    onExportClip,
    onImportClip,
    onExportSvg,
  }: Props = $props();

  const GRID_PRESETS = [160, 240, 320, 480, 640, 960, 1280];

  const MASK_OPTIONS: HalftoneMaskType[] = [
    HalftoneMaskType.Euclidean,
    HalftoneMaskType.Round,
    HalftoneMaskType.Elliptical,
    HalftoneMaskType.Diamond,
    HalftoneMaskType.Line,
    HalftoneMaskType.Bayer8x8,
  ];

  let fileInput: HTMLInputElement | undefined = $state();

  function handleFileChange(e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      onImportClip(file);
      input.value = '';
    }
  }

  function formatKb(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
</script>

<div class="panel-body">
  <!-- Source & Clip -->
  <section class="group">
    <h3>Source &amp; Export</h3>
    <div class="seg">
      <button class:active={sourceMode === 'webcam'} onclick={() => onSourceMode('webcam')}>
        Webcam
      </button>
      <button class:active={sourceMode === 'pattern'} onclick={() => onSourceMode('pattern')}>
        Pattern
      </button>
      <button
        class:active={sourceMode === 'replay'}
        disabled={clipStatus.frameCount === 0}
        onclick={() => onSourceMode('replay')}
      >
        Replay
      </button>
    </div>

    {#if sourceMode === 'webcam'}
      <div class="actions">
        <button onclick={onFlipCamera} title="Switch between front and rear cameras">
          Camera: {cameraFacing === 'user' ? 'Front' : 'Rear'} (Flip)
        </button>
      </div>
    {/if}

    <div class="actions">
      <button onclick={onTogglePause}>{paused ? 'Resume' : 'Pause'}</button>
      <button onclick={onForceKeyframe} disabled={sourceMode === 'replay'}>Force I-Frame</button>
      <button onclick={onExportSvg} title="Export current halftone frame as multi-plate vector SVG">
        Export .svg
      </button>
    </div>

    <div class="actions clip-row">
      <button
        class:recording={clipStatus.recording}
        disabled={sourceMode === 'replay'}
        onclick={onToggleRecord}
      >
        {clipStatus.recording ? 'Stop Rec' : 'Record'}
      </button>
      <button disabled={clipStatus.frameCount === 0 || clipStatus.recording} onclick={onExportClip}>
        Export .htv
      </button>
      <button onclick={() => fileInput?.click()}>Load .htv</button>
      <input
        bind:this={fileInput}
        type="file"
        accept=".htv,application/octet-stream"
        onchange={handleFileChange}
        hidden
      />
    </div>

    {#if clipStatus.frameCount > 0}
      <div class="clip-meta">
        <span>{clipStatus.frameCount} frames</span>
        <span>{(clipStatus.durationMs / 1000).toFixed(1)}s</span>
        <span>{formatKb(clipStatus.totalBytes)}</span>
      </div>
    {/if}
  </section>

  <!-- Encoding Settings -->
  <section class="group">
    <h3>Encoding (HTV2 / rANS)</h3>

    <div class="field">
      <div class="field-head">
        <span>Halftone Grid</span>
        <span class="mono">{encoderConfig.cols}×{encoderConfig.rows}</span>
      </div>
      <div class="presets">
        {#each GRID_PRESETS as longEdge}
          <button
            class:active={gridLongEdge === longEdge}
            onclick={() => onGridLongEdge(longEdge)}
            title={`Set long-edge grid density to ${longEdge} cells (matches active framing)`}
          >
            {longEdge}
          </button>
        {/each}
      </div>
      <input
        type="range"
        min="80"
        max="1280"
        step="16"
        value={gridLongEdge}
        oninput={(e) => onGridLongEdge(Number(e.currentTarget.value))}
      />
    </div>

    <div class="field">
      <span class="field-label">Color Encoding</span>
      <div class="seg">
        <button
          class:active={encoderConfig.colorMode === ColorMode.Mono}
          onclick={() => onUpdateEncoder({ colorMode: ColorMode.Mono })}
        >
          B&amp;W
        </button>
        <button
          class:active={encoderConfig.colorMode === ColorMode.YCbCr420}
          onclick={() => onUpdateEncoder({ colorMode: ColorMode.YCbCr420 })}
        >
          YCbCr 4:2:0
        </button>
        <button
          class:active={encoderConfig.colorMode === ColorMode.YCbCr444}
          onclick={() => onUpdateEncoder({ colorMode: ColorMode.YCbCr444 })}
        >
          4:4:4
        </button>
      </div>
    </div>

    <div class="field">
      <div class="field-head">
        <span>Luma Depth</span>
        <span class="mono">{encoderConfig.bitDepth}-bit ({1 << encoderConfig.bitDepth} tones)</span>
      </div>
      <input
        type="range"
        min="2"
        max="6"
        step="1"
        value={encoderConfig.bitDepth}
        oninput={(e) => {
          const b = Number(e.currentTarget.value);
          onUpdateEncoder({
            bitDepth: b,
            chromaBitDepth: Math.min(encoderConfig.chromaBitDepth ?? Math.max(2, b - 1), b),
          });
        }}
      />
    </div>

    {#if encoderConfig.colorMode !== ColorMode.Mono}
      <div class="field">
        <div class="field-head">
          <span>Chroma Depth</span>
          <span class="mono">
            {encoderConfig.chromaBitDepth ?? 4}-bit ({1 << (encoderConfig.chromaBitDepth ?? 4)} levels)
          </span>
        </div>
        <input
          type="range"
          min="2"
          max="6"
          step="1"
          value={encoderConfig.chromaBitDepth ?? 4}
          oninput={(e) => onUpdateEncoder({ chromaBitDepth: Number(e.currentTarget.value) })}
        />
      </div>
    {/if}

    <div class="field">
      <div class="field-head">
        <span>Temporal Deadzone</span>
        <span class="mono">±{encoderConfig.deadzone}</span>
      </div>
      <input
        type="range"
        min="0"
        max="24"
        step="1"
        value={encoderConfig.deadzone}
        oninput={(e) => onUpdateEncoder({ deadzone: Number(e.currentTarget.value) })}
      />
    </div>

    <div class="field">
      <div class="field-head">
        <span>Keyframe Interval</span>
        <span class="mono">{encoderConfig.keyframeInterval} f</span>
      </div>
      <input
        type="range"
        min="15"
        max="240"
        step="15"
        value={encoderConfig.keyframeInterval}
        oninput={(e) => onUpdateEncoder({ keyframeInterval: Number(e.currentTarget.value) })}
      />
    </div>

    <div class="field">
      <span class="field-label">Target FPS</span>
      <div class="seg">
        {#each [15, 30, 60] as fps}
          <button class:active={targetFps === fps} onclick={() => onTargetFps(fps)}>
            {fps}
          </button>
        {/each}
      </div>
    </div>

    <div class="toggles">
      <label class="checkbox" title="Motion-adaptive IIR filter suppresses webcam sensor jitter before quantization">
        <input
          type="checkbox"
          checked={encoderConfig.temporalSmooth ?? true}
          onchange={(e) => onUpdateEncoder({ temporalSmooth: e.currentTarget.checked })}
        />
        <span>Temporal IIR denoise</span>
      </label>
      <label class="checkbox" title="16×16 diamond block motion compensation (±4 cells) with shared chroma MVs">
        <input
          type="checkbox"
          checked={encoderConfig.motionEstimation ?? true}
          onchange={(e) => onUpdateEncoder({ motionEstimation: e.currentTarget.checked })}
        />
        <span>Block motion vectors (±4)</span>
      </label>
    </div>
  </section>

  <!-- Halftone Mask & Press -->
  <section class="group">
    <h3>Halftone Mask &amp; Press</h3>

    <div class="field">
      <label class="field-label" for="mask-select">Spot Function / Mask</label>
      <select
        id="mask-select"
        value={renderConfig.maskType}
        onchange={(e) =>
          onUpdateRender({ maskType: Number(e.currentTarget.value) as HalftoneMaskType })}
      >
        {#each MASK_OPTIONS as m}
          <option value={m}>{MASK_LABELS[m]}</option>
        {/each}
      </select>
    </div>

    <div class="field">
      <label class="field-label" for="angle-select">Screen Angles (C / M / Y / K)</label>
      <select
        id="angle-select"
        value={renderConfig.anglePreset}
        onchange={(e) =>
          onUpdateRender({ anglePreset: e.currentTarget.value as AnglePresetId })}
      >
        <option value="offset-standard">Standard Offset (15° / 75° / 0° / 45°)</option>
        <option value="offset-alt">Commercial Alt (105° / 75° / 90° / 15°)</option>
        <option value="mono-45">Classic Mono (45°)</option>
        <option value="grid-0">Aligned Grid (0°)</option>
      </select>
    </div>

    <div class="field">
      <div class="field-head">
        <span>Screen Rotation Offset</span>
        <span class="mono">{renderConfig.angleOffsetDeg > 0 ? '+' : ''}{renderConfig.angleOffsetDeg}°</span>
      </div>
      <input
        type="range"
        min="-45"
        max="45"
        step="1"
        value={renderConfig.angleOffsetDeg}
        oninput={(e) => onUpdateRender({ angleOffsetDeg: Number(e.currentTarget.value) })}
      />
    </div>

    <div class="field">
      <span class="field-label">Paper Stock</span>
      <div class="seg">
        <button
          class:active={renderConfig.paperStyle === PaperStyle.White}
          onclick={() => onUpdateRender({ paperStyle: PaperStyle.White })}
        >
          White
        </button>
        <button
          class:active={renderConfig.paperStyle === PaperStyle.Newsprint}
          onclick={() => onUpdateRender({ paperStyle: PaperStyle.Newsprint })}
        >
          Newsprint
        </button>
        <button
          class:active={renderConfig.paperStyle === PaperStyle.Dark}
          onclick={() => onUpdateRender({ paperStyle: PaperStyle.Dark })}
        >
          Dark
        </button>
      </div>
    </div>

    <div class="field">
      <div class="field-head">
        <span>Dot Gain</span>
        <span class="mono">{renderConfig.dotGain >= 0 ? '+' : ''}{renderConfig.dotGain.toFixed(2)}</span>
      </div>
      <input
        type="range"
        min="-0.35"
        max="0.35"
        step="0.01"
        value={renderConfig.dotGain}
        oninput={(e) => onUpdateRender({ dotGain: Number(e.currentTarget.value) })}
      />
    </div>

    {#if encoderConfig.colorMode !== ColorMode.Mono}
      <div class="field">
        <div class="field-head">
          <span>GCR (Black Plate)</span>
          <span class="mono">{Math.round(renderConfig.gcr * 100)}%</span>
        </div>
        <input
          type="range"
          min="0"
          max="1"
          step="0.02"
          value={renderConfig.gcr}
          oninput={(e) => onUpdateRender({ gcr: Number(e.currentTarget.value) })}
        />
      </div>
    {/if}
  </section>

  <!-- Inspection View -->
  <section class="group">
    <h3>Inspection View</h3>
    <div class="seg">
      <button
        class:active={renderConfig.viewMode === ViewMode.Halftone}
        onclick={() => onUpdateRender({ viewMode: ViewMode.Halftone })}
      >
        Halftone
      </button>
      <button
        class:active={renderConfig.viewMode === ViewMode.SplitCompare}
        onclick={() => onUpdateRender({ viewMode: ViewMode.SplitCompare })}
      >
        Split
      </button>
      <button
        class:active={renderConfig.viewMode === ViewMode.DiffHeatmap}
        onclick={() => onUpdateRender({ viewMode: ViewMode.DiffHeatmap })}
      >
        Δ Heatmap
      </button>
    </div>

    <div class="field">
      <span class="field-label">Framing</span>
      <div class="seg">
        <button
          class:active={renderConfig.fillScreen}
          onclick={() => onUpdateRender({ fillScreen: true })}
          title="Fill entire screen edge-to-edge (center-cropped)"
        >
          Fill Screen
        </button>
        <button
          class:active={!renderConfig.fillScreen}
          onclick={() => onUpdateRender({ fillScreen: false })}
          title="Fit full native camera sensor aspect ratio with zero crop"
        >
          Fit Native
        </button>
      </div>
    </div>

    {#if renderConfig.viewMode === ViewMode.SplitCompare}
      <div class="field">
        <div class="field-head">
          <span>Split Divider</span>
          <span class="mono">{Math.round(renderConfig.splitPos * 100)}%</span>
        </div>
        <input
          type="range"
          min="0.05"
          max="0.95"
          step="0.01"
          value={renderConfig.splitPos}
          oninput={(e) => onUpdateRender({ splitPos: Number(e.currentTarget.value) })}
        />
      </div>
    {/if}

    {#if sourceMode === 'webcam'}
      <label class="checkbox">
        <input
          type="checkbox"
          checked={renderConfig.mirror}
          onchange={(e) => onUpdateRender({ mirror: e.currentTarget.checked })}
        />
        <span>Mirror webcam horizontally</span>
      </label>
    {/if}
  </section>
</div>

<style>
  .panel-body {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 12px 14px 18px;
  }

  .group {
    display: flex;
    flex-direction: column;
    gap: 9px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--panel-border);
  }

  .group:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }

  h3 {
    margin: 0;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--muted);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .field-head {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
  }

  .field-label {
    font-size: 12px;
    color: var(--text);
  }

  .mono {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--cyan);
  }

  .seg {
    display: flex;
    gap: 4px;
  }

  .seg button {
    flex: 1;
    padding: 5px 6px;
    border: 1px solid var(--panel-border);
    background: rgba(255, 255, 255, 0.04);
    border-radius: 6px;
    cursor: pointer;
    font-size: 11px;
    transition: background 0.12s, border-color 0.12s;
  }

  .seg button:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.09);
  }

  .seg button.active {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }

  .seg button:disabled,
  .actions button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 2px;
  }

  .presets button {
    padding: 3px 7px;
    border: 1px solid var(--panel-border);
    background: rgba(255, 255, 255, 0.04);
    border-radius: 5px;
    cursor: pointer;
    font-family: var(--mono);
    font-size: 10px;
  }

  .presets button.active {
    border-color: var(--cyan);
    background: rgba(44, 197, 232, 0.16);
    color: #fff;
  }

  .actions {
    display: flex;
    gap: 6px;
  }

  .actions button {
    flex: 1;
    padding: 6px 6px;
    border: 1px solid var(--panel-border);
    background: rgba(255, 255, 255, 0.06);
    border-radius: 6px;
    cursor: pointer;
    font-size: 11px;
    font-weight: 500;
    white-space: nowrap;
  }

  .actions button:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.12);
  }

  .actions button.recording {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
    font-weight: 700;
  }

  .clip-meta {
    display: flex;
    justify-content: space-between;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--cyan);
    background: rgba(44, 197, 232, 0.08);
    padding: 4px 8px;
    border-radius: 5px;
  }

  .toggles {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding-top: 2px;
  }

  select {
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--panel-border);
    background: #171a22;
    font-size: 12px;
    cursor: pointer;
  }

  input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
    cursor: pointer;
    margin: 0;
  }

  .checkbox {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
  }
</style>
