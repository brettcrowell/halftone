/**
 * Deterministic animated test pattern rendered onto an offscreen canvas.
 * Useful when no webcam is attached and for repeatable codec/compression testing
 * (static background + localized moving shapes + full tonal/CMYK color bars).
 */
export class TestPatternSource {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(width = 960, height = 540) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for test pattern');
    this.ctx = ctx;
  }

  renderFrame(timeSec: number): HTMLCanvasElement {
    const { width: w, height: h } = this.canvas;
    const ctx = this.ctx;

    // Static tonal studio backdrop (great test of P-frame background compression!)
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#f4f1ea');
    bg.addColorStop(0.55, '#8c8a84');
    bg.addColorStop(1, '#1a1b20');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Static CMYK / RGB calibration patches at top-left
    const swatches = ['#00aeef', '#ec008c', '#fff200', '#231f20', '#ef4136', '#00a651', '#2e3192'];
    const swW = Math.round(w * 0.065);
    const swH = Math.round(h * 0.11);
    for (let i = 0; i < swatches.length; i++) {
      ctx.fillStyle = swatches[i];
      ctx.fillRect(28 + i * (swW + 6), 24, swW, swH);
    }

    // Static grayscale ramp bar along bottom
    const rampY = h - 54;
    const rampW = w - 56;
    const rampGrad = ctx.createLinearGradient(28, 0, 28 + rampW, 0);
    rampGrad.addColorStop(0, '#000000');
    rampGrad.addColorStop(1, '#ffffff');
    ctx.fillStyle = rampGrad;
    ctx.fillRect(28, rampY, rampW, 30);

    // Smoothly moving shaded sphere (simulates localized foreground subject motion)
    const cx = w * 0.5 + Math.cos(timeSec * 1.1) * (w * 0.24);
    const cy = h * 0.52 + Math.sin(timeSec * 1.6) * (h * 0.16);
    const radius = Math.min(w, h) * 0.18;

    const sphereGrad = ctx.createRadialGradient(
      cx - radius * 0.35,
      cy - radius * 0.35,
      radius * 0.06,
      cx,
      cy,
      radius,
    );
    sphereGrad.addColorStop(0, '#fff7ec');
    sphereGrad.addColorStop(0.35, '#ff7a45');
    sphereGrad.addColorStop(0.75, '#a8235a');
    sphereGrad.addColorStop(1, '#1a1126');

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = sphereGrad;
    ctx.fill();

    // Secondary orbiting cyan accent ring
    const ox = cx + Math.cos(-timeSec * 2.2) * (radius * 1.45);
    const oy = cy + Math.sin(-timeSec * 2.2) * (radius * 1.05);
    ctx.beginPath();
    ctx.arc(ox, oy, radius * 0.26, 0, Math.PI * 2);
    ctx.fillStyle = '#00b4d8';
    ctx.fill();

    return this.canvas;
  }
}
