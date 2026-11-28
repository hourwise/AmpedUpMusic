/**
 * AMP-R4 — camera plumbing for Door Mode check-in.
 *
 * Deliberately thin and forgiving: a spare Android phone in a doorway,
 * Chrome only, no new packages and no CDN. Decoding uses the built-in
 * `BarcodeDetector` (Chrome on Android ships it); if it or the camera is
 * missing or refused, `startDoorCamera` reports why and the page keeps
 * the text form. Nothing here decides admissions — each decoded value is
 * handed to `onValue`, and the page's scan gate + existing check-in
 * request do the rest.
 */

/** The slice of the BarcodeDetector API this page uses. */
interface DetectedBarcode {
  rawValue: string;
  format: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}

type BarcodeDetectorConstructor = new (options: { formats: string[] }) => BarcodeDetectorLike;

function getBarcodeDetector(): BarcodeDetectorConstructor | null {
  const candidate = (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  return typeof candidate === 'function' ? (candidate as BarcodeDetectorConstructor) : null;
}

export interface DoorCamera {
  /** True when the camera track reports a torch capability. */
  readonly torchSupported: boolean;
  setTorch(on: boolean): Promise<boolean>;
  /** Stops the camera, the detector loop and the wake lock. Idempotent. */
  stop(): Promise<void>;
}

export interface DoorCameraOptions {
  video: HTMLVideoElement;
  onValue: (value: string) => void;
  /** A short human sentence for why scanning is unavailable. */
  onError: (message: string) => void;
}

export const CAMERA_UNAVAILABLE_MESSAGE =
  'Camera scanning needs Chrome on Android. You can still type or paste the code below.';

/** Pause between detect passes — long enough to keep one hand steady. */
const DETECT_INTERVAL_MS = 350;

export async function startDoorCamera(options: DoorCameraOptions): Promise<DoorCamera | null> {
  const Detector = getBarcodeDetector();
  if (!Detector || !navigator.mediaDevices?.getUserMedia) {
    options.onError(CAMERA_UNAVAILABLE_MESSAGE);
    return null;
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  } catch {
    options.onError(CAMERA_UNAVAILABLE_MESSAGE);
    return null;
  }

  const video = options.video;
  video.srcObject = stream;
  try {
    await video.play();
  } catch {
    // Autoplay after a user gesture normally just works; a rejection here
    // still leaves the stream attached and the loop running.
  }

  const detector = new Detector({ formats: ['qr_code'] });
  const track = stream.getVideoTracks()[0] ?? null;
  const capabilities = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & {
    torch?: boolean;
  };
  const torchSupported = capabilities.torch === true;

  let active = true;
  let wakeLock: WakeLockSentinel | null = null;

  // Keep the screen on while scanning; a locked phone at the door is a
  // queue. Ignored entirely when the browser has no Wake Lock.
  try {
    wakeLock = (await navigator.wakeLock?.request('screen')) ?? null;
  } catch {
    wakeLock = null;
  }

  async function loop() {
    while (active) {
      await new Promise((resolve) => setTimeout(resolve, DETECT_INTERVAL_MS));
      if (!active || video.readyState < 2) continue;
      try {
        const codes = await detector.detect(video);
        const value = codes[0]?.rawValue?.trim();
        if (value && active) options.onValue(value);
      } catch {
        // A frame can fail to decode while people move; keep scanning.
      }
    }
  }
  void loop();

  return {
    torchSupported,
    async setTorch(on: boolean): Promise<boolean> {
      if (!track || !torchSupported) return false;
      try {
        await track.applyConstraints({
          advanced: [{ torch: on } as unknown as MediaTrackConstraintSet],
        });
        return true;
      } catch {
        return false;
      }
    },
    async stop(): Promise<void> {
      if (!active) return;
      active = false;
      try {
        await wakeLock?.release();
      } catch {
        // Already released by the browser — nothing to do.
      }
      wakeLock = null;
      for (const t of stream.getTracks()) t.stop();
      video.srcObject = null;
    },
  };
}
