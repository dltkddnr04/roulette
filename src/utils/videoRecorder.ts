import { pad } from './utils';

const RECORDING_MIME_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];

function downloadRecording(chunks: Blob[], mimeType: string): void {
  if (chunks.length === 0) return;
  const container = mimeType.split(';', 1)[0].toLowerCase();
  const extension = container === 'video/mp4' ? 'mp4' : container === 'video/ogg' ? 'ogv' : 'webm';
  const videoUrl = URL.createObjectURL(new Blob(chunks, { type: mimeType }));
  try {
    const link = document.createElement('a');
    const d = new Date();
    link.href = videoUrl;
    link.download = `marble_roulette_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${extension}`;
    link.click();
  } finally {
    // Give the browser time to start the download before releasing the data.
    setTimeout(() => URL.revokeObjectURL(videoUrl), 1000);
  }
}

// A recorder can fail before delivering either start or stop. It never
// owns the race or the room's preparation lock.
const START_TIMEOUT_MS = 10_000;
const RESULT_DURATION_MS = 1_000;

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Still release any remaining tracks if this one was already closed.
    }
  }
}

type Capture = {
  recorder: MediaRecorder;
  started: Promise<void>;
  stop: (error?: Error) => void;
  finishTimer: ReturnType<typeof setTimeout> | null;
};

export class VideoRecorder {
  private active: Capture | null = null;

  constructor(
    private readonly targetCanvas: HTMLCanvasElement,
    private readonly onRecordingError?: () => void
  ) {}

  public get isRecording() {
    return this.active?.recorder.state === 'recording';
  }

  public async start(): Promise<void> {
    if (this.active) return this.active.started;
    if (typeof MediaRecorder === 'undefined' || typeof this.targetCanvas.captureStream !== 'function') {
      throw new Error('Video recording is not supported');
    }
    const mimeType = RECORDING_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported?.(type));
    const stream = this.targetCanvas.captureStream();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { videoBitsPerSecond: 6000000, ...(mimeType && { mimeType }) });
    } catch (error) {
      stopTracks(stream);
      throw error;
    }
    const capture = this.createCapture(recorder, stream, mimeType);
    this.active = capture;
    try {
      recorder.start();
    } catch (error) {
      capture.stop(error instanceof Error ? error : new Error('Video recording failed'));
    }
    return capture.started;
  }

  /** A late stop or data event belongs to the stream that produced it.
   * Releasing a capture settles startup even if the browser sends no event. */
  private createCapture(recorder: MediaRecorder, stream: MediaStream, mimeType?: string): Capture {
    const chunks: Blob[] = [];
    let running = false;
    let failed = false;
    let released = false;
    let resolveStart!: () => void;
    let rejectStart!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const release = () => {
      if (released) return;
      released = true;
      if (this.active === capture) this.active = null;
      clearTimeout(startTimer);
      if (capture.finishTimer !== null) clearTimeout(capture.finishTimer);
      stopTracks(stream);
    };
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      chunks.length = 0;
      const notify = running && !released;
      release();
      rejectStart(error);
      if (notify) this.onRecordingError?.();
    };
    const stop = (error?: Error) => {
      if (released) return;
      if (!running || error) fail(error ?? new Error('Video recording stopped before it started'));
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        fail(new Error('Video recording failed'));
      } finally {
        release();
      }
    };
    const capture: Capture = { recorder, started, stop, finishTimer: null };
    const startTimer = setTimeout(() => stop(new Error('Video recording start timed out')), START_TIMEOUT_MS);
    recorder.onstart = () => {
      if (released) return;
      clearTimeout(startTimer);
      running = true;
      resolveStart();
    };
    recorder.ondataavailable = (event) => {
      if (!failed && event.data.size > 0) chunks.push(event.data);
    };
    recorder.onerror = () => fail(new Error('Video recording failed'));
    recorder.onstop = () => {
      if (!running) fail(new Error('Video recording stopped before it started'));
      release();
      if (!failed) {
        try {
          downloadRecording(chunks, recorder.mimeType || mimeType || 'video/webm');
        } catch {
          this.onRecordingError?.();
        } finally {
          chunks.length = 0;
        }
      }
    };
    return capture;
  }

  public finishRound(): void {
    const capture = this.active;
    if (!capture || !this.isRecording || capture.finishTimer !== null) return;
    capture.finishTimer = setTimeout(() => capture.stop(), RESULT_DURATION_MS);
  }

  public stopFinishingRound(): void {
    if (this.active?.finishTimer != null) this.stop();
  }

  public stop(): void {
    this.active?.stop();
  }
}
