export interface WebcamStatus {
  active: boolean;
  width: number;
  height: number;
  error: string | null;
}

/**
 * Manages live webcam capture via getUserMedia and delivers frames synced to
 * native camera presentation via requestVideoFrameCallback (with rAF fallback).
 */
export class WebcamSource {
  readonly video: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private running = false;
  private callbackId: number | null = null;
  private usesVfc = false;

  constructor() {
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
  }

  async start(preferredWidth = 1280, preferredHeight = 720): Promise<WebcamStatus> {
    this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        active: false,
        width: 0,
        height: 0,
        error: 'navigator.mediaDevices.getUserMedia is unavailable in this context (requires localhost or HTTPS).',
      };
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: preferredWidth },
          height: { ideal: preferredHeight },
          frameRate: { ideal: 30, max: 60 },
        },
      });
      this.stream = stream;
      this.video.srcObject = stream;
      await this.video.play();

      return {
        active: true,
        width: this.video.videoWidth || preferredWidth,
        height: this.video.videoHeight || preferredHeight,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { active: false, width: 0, height: 0, error: msg };
    }
  }

  isReady(): boolean {
    return this.stream !== null && this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }

  /** Subscribe to newly presented webcam frames. */
  startLoop(onFrame: (nowMs: number) => void): void {
    this.stopLoop();
    this.running = true;

    const videoWithVfc = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number) => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };

    if (typeof videoWithVfc.requestVideoFrameCallback === 'function') {
      this.usesVfc = true;
      const tick = (now: number) => {
        if (!this.running) return;
        if (this.isReady()) {
          onFrame(now);
        }
        this.callbackId = videoWithVfc.requestVideoFrameCallback!(tick);
      };
      this.callbackId = videoWithVfc.requestVideoFrameCallback(tick);
    } else {
      this.usesVfc = false;
      const tick = (now: number) => {
        if (!this.running) return;
        if (this.isReady()) {
          onFrame(now);
        }
        this.callbackId = requestAnimationFrame(tick);
      };
      this.callbackId = requestAnimationFrame(tick);
    }
  }

  stopLoop(): void {
    this.running = false;
    if (this.callbackId !== null) {
      if (this.usesVfc) {
        const videoWithVfc = this.video as HTMLVideoElement & {
          cancelVideoFrameCallback?: (handle: number) => void;
        };
        videoWithVfc.cancelVideoFrameCallback?.(this.callbackId);
      } else {
        cancelAnimationFrame(this.callbackId);
      }
      this.callbackId = null;
    }
  }

  stop(): void {
    this.stopLoop();
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    this.video.srcObject = null;
  }
}
