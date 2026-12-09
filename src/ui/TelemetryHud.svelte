<script lang="ts">
  import type { PipelineTelemetry } from '../pipeline/metrics';

  let { telemetry }: { telemetry: PipelineTelemetry } = $props();

  const sparklinePath = $derived.by(() => {
    const pts = telemetry.recentFrameBytes;
    if (pts.length < 2) return '';
    const w = 164;
    const h = 28;
    let maxV = 1;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i] > maxV) maxV = pts[i];
    }
    const step = w / (pts.length - 1);
    let d = '';
    for (let i = 0; i < pts.length; i++) {
      const x = (i * step).toFixed(1);
      const y = (h - (pts[i] / maxV) * (h - 4) - 2).toFixed(1);
      d += i === 0 ? `M${x},${y}` : ` L${x},${y}`;
    }
    return d;
  });

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
</script>

<aside class="hud" aria-label="Codec Telemetry">
  <div class="row top">
    <div class="metric big">
      <span class="val">{telemetry.bitrateKBps.toFixed(1)}</span>
      <span class="unit">KB/s</span>
    </div>
    <div class="ratio-pill" title="Compression ratio vs raw bit-packed baseline">
      {telemetry.compressionRatio.toFixed(1)}×
    </div>
    <div
      class="frame-badge"
      class:key={telemetry.lastFrameType === 'I'}
      class:idle={telemetry.idleSkipped}
      title={telemetry.idleSkipped ? 'Static P-frame: WebGL upload & redraw skipped' : undefined}
    >
      {telemetry.idleSkipped ? '0' : telemetry.lastFrameType}
    </div>
  </div>

  <div class="spark-wrap">
    <svg viewBox="0 0 164 28" class="spark" aria-hidden="true">
      {#if sparklinePath}
        <path d={sparklinePath} fill="none" stroke="var(--cyan)" stroke-width="1.5" />
      {/if}
    </svg>
    <div class="spark-caption">
      <span>Frame: {formatBytes(telemetry.lastFrameBytes)}</span>
      <span>Raw: {formatBytes(telemetry.rawPackedBytes)}</span>
    </div>
  </div>

  <div class="grid">
    <div class="cell">
      <span class="label">FPS</span>
      <span class="num">{telemetry.fps.toFixed(1)}</span>
    </div>
    <div class="cell">
      <span class="label">Δ Cells</span>
      <span class="num">{telemetry.changedPct.toFixed(1)}%</span>
    </div>
    <div class="cell">
      <span class="label">MV Tiles</span>
      <span class="num">{telemetry.mvTiles}</span>
    </div>
    <div class="cell">
      <span class="label">Grid</span>
      <span class="num">{telemetry.gridCols}×{telemetry.gridRows}</span>
    </div>
  </div>

  <div class="stages">
    <span>Cap {telemetry.captureMs.toFixed(2)}</span>
    <span>Enc {telemetry.encodeMs.toFixed(2)}</span>
    <span>Dec {telemetry.decodeMs.toFixed(2)}</span>
    <span>GL {telemetry.renderMs.toFixed(2)}</span>
  </div>

  <div class="canvas-res">
    <span>Canvas {telemetry.canvasWidth}×{telemetry.canvasHeight}</span>
    <span>{telemetry.idleSkipped ? 'IDLE SKIP' : 'WORKER+PBO'}</span>
  </div>
</aside>

<style>
  .hud {
    position: fixed;
    top: calc(12px + env(safe-area-inset-top));
    left: calc(12px + env(safe-area-inset-left));
    z-index: 20;
    width: 228px;
    padding: 11px 12px;
    border-radius: 10px;
    background: var(--panel);
    border: 1px solid var(--panel-border);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    font-family: var(--mono);
    user-select: none;
    pointer-events: auto;
  }

  .row.top {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 6px;
  }

  .metric.big {
    display: flex;
    align-items: baseline;
    gap: 4px;
    margin-right: auto;
  }

  .val {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--text);
  }

  .unit {
    font-size: 11px;
    color: var(--muted);
  }

  .ratio-pill {
    font-size: 11px;
    font-weight: 600;
    color: var(--cyan);
    background: rgba(44, 197, 232, 0.14);
    padding: 2px 6px;
    border-radius: 5px;
  }

  .frame-badge {
    font-size: 11px;
    font-weight: 700;
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.09);
    color: var(--muted);
  }

  .frame-badge.key {
    background: var(--accent);
    color: #fff;
  }

  .frame-badge.idle {
    background: rgba(66, 214, 146, 0.22);
    color: #5ee6a8;
  }

  .spark-wrap {
    margin-bottom: 8px;
  }

  .spark {
    width: 100%;
    height: 28px;
    display: block;
    background: rgba(255, 255, 255, 0.03);
    border-radius: 4px;
  }

  .spark-caption {
    display: flex;
    justify-content: space-between;
    font-size: 10px;
    color: var(--muted);
    margin-top: 3px;
  }

  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 10px;
    padding-top: 6px;
    border-top: 1px solid var(--panel-border);
  }

  .cell {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
  }

  .label {
    color: var(--muted);
  }

  .num {
    color: var(--text);
    font-weight: 600;
  }

  .stages {
    display: flex;
    justify-content: space-between;
    margin-top: 7px;
    padding-top: 6px;
    border-top: 1px solid var(--panel-border);
    font-size: 10px;
    color: var(--muted);
  }

  .canvas-res {
    display: flex;
    justify-content: space-between;
    margin-top: 5px;
    font-size: 10px;
    color: var(--muted);
    opacity: 0.85;
  }

  @media (max-width: 767px) {
    .hud {
      top: calc(10px + env(safe-area-inset-top));
      left: calc(10px + env(safe-area-inset-left));
      width: 162px;
      padding: 7px 9px;
      border-radius: 8px;
    }

    .row.top {
      gap: 5px;
      margin-bottom: 5px;
    }

    .val {
      font-size: 15px;
    }

    .unit {
      font-size: 9px;
    }

    .ratio-pill {
      font-size: 10px;
      padding: 1px 4px;
    }

    .frame-badge {
      width: 18px;
      height: 18px;
      font-size: 10px;
    }

    .spark-wrap,
    .stages,
    .canvas-res {
      display: none;
    }

    .grid {
      gap: 3px 6px;
      padding-top: 5px;
    }

    .cell {
      font-size: 10px;
    }
  }
</style>
