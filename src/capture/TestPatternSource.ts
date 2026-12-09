/**
 * Deterministic animated test pattern rendered onto an offscreen canvas.
 * Adapts cleanly to both landscape (1280×720) and portrait (720×1280) viewports
 * for repeatable codec/compression testing across desktop and mobile devices.
 */
export class TestPatternSource {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(width = 1280, height = 720) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for test pattern');
    this.ctx = ctx;
  }

  resize(width: number, height: number): void {
    const w = Math.max(64, Math.round(width));
    const h = Math.max(64, Math.round(height));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  renderFrame(timeSec: number): HTMLCanvasElement {
    const { width: w, height: h } = this.canvas;
    const ctx = this.ctx;
    const minDim = Math.min(w, h);
    const pad = Math.round(minDim * 0.04);

    // Static tonal studio backdrop (great test of P-frame background compression!)
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#f4f1ea');
    bg.addColorStop(0.55, '#8c8a84');
    bg.addColorStop(1, '#1a1b20');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Static CMYK / RGB calibration patches along top (fits both landscape and portrait)
    const swatches = ['#00aeef', '#ec008c', '#fff200', '#231f20', '#ef4136', '#00a651', '#2e3192'];
    const gap = Math.max(4, Math.round(w * 0.006));
    const maxSwatchAreaW = w >= h ? w * 0.54 : w - pad * 2;
    const swW = Math.floor((maxSwatchAreaW - gap * (swatches.length - 1)) / swatches.length);
    const swH = Math.round(minDim * 0.11);
    for (let i = 0; i < swatches.length; i++) {
      ctx.fillStyle = swatches[i];
      ctx.fillRect(pad + i * (swW + gap), pad, swW, swH);
    }

    // Static grayscale ramp bar along bottom
    const rampH = Math.max(20, Math.round(minDim * 0.045));
    const rampY = h - pad - rampH;
    const rampW = w - pad * 2;
    const rampGrad = ctx.createLinearGradient(pad, 0, pad + rampW, 0);
    rampGrad.addColorStop(0, '#000000');
    rampGrad.addColorStop(1, '#ffffff');
    ctx.fillStyle = rampGrad;
    ctx.fillRect(pad, rampY, rampW, rampH);

    // Smoothly moving shaded sphere (simulates localized foreground subject motion)
    const cx = w * 0.5 + Math.cos(timeSec * 1.1) * (w * 0.22);
    const cy = h * 0.52 + Math.sin(timeSec * 1.6) * (h * 0.16);
    const radius = minDim * 0.2;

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
