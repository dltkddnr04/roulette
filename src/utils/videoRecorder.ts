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

export class VideoRecorder {
  private active: { recorder: MediaRecorder; release: () => void; started: Promise<void> } | null = null;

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

    const supportedMimeType = RECORDING_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported?.(type));
    const stream = this.targetCanvas.captureStream();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.active?.release === release) this.active = null;
      for (const track of stream.getTracks()) track.stop();
    };

    try {
      const recorder = new MediaRecorder(stream, {
        videoBitsPerSecond: 6000000,
        ...(supportedMimeType && { mimeType: supportedMimeType }),
      });
      // The previous stop event can arrive after the next recording has started.
      const chunks: Blob[] = [];
      const started = new Promise<void>((resolve, reject) => {
        let failed = false;
        let running = false;
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) chunks.push(event.data);
        };
        recorder.onerror = () => {
          if (failed) return;
          failed = true;
          const notify = running && !released;
          release();
          if (notify) this.onRecordingError?.();
          reject(new Error('Video recording failed'));
        };
        recorder.onstop = () => {
          release();
          reject(new Error('Video recording stopped before it started'));
          if (!failed) downloadRecording(chunks, recorder.mimeType || supportedMimeType || 'video/webm');
        };
        recorder.onstart = () => {
          running = true;
          resolve();
        };
      });
      this.active = { recorder, release, started };
      recorder.start();
      return started;
    } catch (error) {
      release();
      throw error;
    }
  }

  public stop() {
    const active = this.active;
    if (!active) return;
    try {
      if (active.recorder.state !== 'inactive') active.recorder.stop();
    } finally {
      active.release();
    }
  }
}
