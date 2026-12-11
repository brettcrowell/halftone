export type CameraFacing = 'user' | 'environment';

export interface WebcamStatus {
  active: boolean;
  width: number;
  height: number;
  facingMode: CameraFacing;
  error: string | null;
}

/**
 * Manages live webcam capture via getUserMedia and delivers frames synced to
 * native camera presentation via requestVideoFrameCallback (with rAF fallback).
 * Requests native 3:4 portrait sensor resolution on vertical devices (widest FOV
 * without iOS 9:16 pre-cropping) and supports front/rear camera flipping.
 */
export class WebcamSource {
  readonly video: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private running = false;
  private callbackId: number | null = null;
  private usesVfc = false;
  private currentFacing: CameraFacing = 'user';

  constructor() {
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('webkit-playsinline', '');
  }

  getFacingMode(): CameraFacing {
    return this.currentFacing;
  }

  async start(facingMode: CameraFacing = this.currentFacing): Promise<WebcamStatus> {
    this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        active: false,
        width: 0,
        height: 0,
        facingMode,
        error:
          'navigator.mediaDevices.getUserMedia is unavailable in this context (requires localhost or HTTPS).',
      };
    }

    // Request native 3:4 (960x1280) on portrait mobile so iOS delivers the full
    // uncropped 4:3 sensor FOV instead of pre-cropping down to 9:16 video mode.
    const isPortrait =
      typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
    const preferredWidth = isPortrait ? 960 : 1280;
    const preferredHeight = isPortrait ? 1280 : 720;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: preferredWidth },
          height: { ideal: preferredHeight },
          frameRate: { ideal: 30, max: 60 },
        },
      });
      this.stream = stream;
      this.currentFacing = facingMode;
      this.video.srcObject = stream;
      await this.video.play();

      // iOS Safari may resolve play() slightly before videoWidth/videoHeight populate
      if (this.video.videoWidth === 0 || this.video.videoHeight === 0) {
        await new Promise<void>((resolve) => {
          const onMeta = () => {
            this.video.removeEventListener('loadedmetadata', onMeta);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            this.video.removeEventListener('loadedmetadata', onMeta);
            resolve();
          }, 1200);
          this.video.addEventListener('loadedmetadata', onMeta, { once: true });
        });
      }

      return {
        active: true,
        width: this.video.videoWidth || preferredWidth,
        height: this.video.videoHeight || preferredHeight,
        facingMode: this.currentFacing,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { active: false, width: 0, height: 0, facingMode, error: msg };
    }
  }

  isReady(): boolean {
    return (
      this.stream !== null &&
      this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      this.video.videoWidth > 0 &&
      this.video.videoHeight > 0
    );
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
