import { QR_AVATAR_SIZE, type RoomAvatar } from './roomAvatar';
import type { RoomParticipant } from './sharedRoomProtocol';

type Slot = { name: string; canvas?: HTMLCanvasElement };
type Job = { slot: Slot; participantId: string; image: string };

// Each person, including a viewer with many marbles, owns one pre-cropped
// bitmap. Decoding, clipping and resizing never run inside the frame loop.
export class MarblePhotos {
  private readonly members = new Map<string, Slot>();
  private readonly images = new Map<string, HTMLCanvasElement>();
  private pending: Job[] = [];
  private active = 0;
  private readyForMore?: () => void;
  private enabled = true;
  private disposed = false;
  private readonly decoding = new Set<HTMLImageElement>();

  private readonly listeners = new Set<() => void>();
  constructor(private readonly redraw: () => void) {}

  readonly subscribe = (notify: () => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };

  private invalidate() {
    this.redraw();
    for (const notify of this.listeners) notify();
  }

  forMember(participantId: string) {
    return this.enabled ? this.members.get(participantId)?.canvas : undefined;
  }

  find(name: string): HTMLCanvasElement | undefined {
    return this.enabled ? this.images.get(name) : undefined;
  }

  show(enabled: boolean) {
    if (this.disposed || enabled === this.enabled) return;
    this.enabled = enabled;
    this.invalidate();
  }

  retain(participants: readonly RoomParticipant[]) {
    if (this.disposed || !this.members.size) return;
    const present = new Map(participants.map((member) => [member.participantId, member.displayName]));
    let dirty = false;
    for (const [id, slot] of this.members) {
      if (present.get(id) === slot.name) continue;
      this.members.delete(id);
      if (slot.canvas) {
        // Release backing stores eagerly on iOS when a large roster is reset.
        if (this.images.get(slot.name) === slot.canvas) this.images.delete(slot.name);
        slot.canvas.width = slot.canvas.height = 0;
        dirty = true;
      }
    }
    this.pending = this.pending.filter((job) => this.members.get(job.participantId) === job.slot);
    if (dirty) this.invalidate();
  }

  accept(participants: readonly RoomParticipant[], photos: readonly RoomAvatar[], nextPage?: () => void) {
    if (this.disposed) return;
    if (nextPage) this.readyForMore = nextPage;
    for (const { participantId, image } of photos) {
      if (this.members.has(participantId)) continue;
      const member = participants.find((candidate) => candidate.participantId === participantId);
      if (!member) continue;
      const slot: Slot = { name: member.displayName };
      this.members.set(participantId, slot);
      this.pending.push({ slot, participantId, image });
    }
    this.pump();
  }

  /** Release decoded canvases and stop pending image loads and page requests. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.readyForMore = undefined;
    this.pending = [];
    for (const image of this.decoding) {
      image.onload = image.onerror = null;
      image.removeAttribute('src');
    }
    this.decoding.clear();
    this.active = 0;
    for (const slot of this.members.values()) {
      if (slot.canvas) slot.canvas.width = slot.canvas.height = 0;
    }
    this.members.clear();
    this.images.clear();
    this.listeners.clear();
  }

  private pump() {
    if (this.disposed) return;
    // Backpressure for initial sync: a reconnect with many participants
    // must not buffer every encoded photo while the browser decodes three.
    if (!this.pending.length && this.active === 0 && this.readyForMore) {
      const nextPage = this.readyForMore;
      this.readyForMore = undefined;
      nextPage();
    }
    while (this.active < 3 && this.pending.length) {
      const job = this.pending.shift();
      if (!job || this.members.get(job.participantId) !== job.slot) continue;
      this.active++;
      const image = new Image();
      image.decoding = 'async';
      this.decoding.add(image);
      const done = () => {
        if (!this.decoding.delete(image)) return;
        image.onload = image.onerror = null;
        this.active--;
        this.pump();
      };
      image.onerror = done;
      image.onload = () => {
        try {
          const { participantId, slot } = job;
          if (this.disposed || this.members.get(participantId) !== slot) return;
          const edge = Math.min(image.naturalWidth, image.naturalHeight);
          if (edge <= 0) return;
          const canvas = document.createElement('canvas');
          const size = QR_AVATAR_SIZE;
          canvas.width = canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.beginPath();
          ctx.arc(size / 2, size / 2, size / 2, 0, 2 * Math.PI);
          ctx.clip();
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, size, size);
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(
            image,
            (image.naturalWidth - edge) / 2,
            (image.naturalHeight - edge) / 2,
            edge,
            edge,
            0,
            0,
            size,
            size
          );
          ctx.lineWidth = 4;
          ctx.strokeStyle = 'rgba(255,255,255,0.78)';
          ctx.stroke();
          slot.canvas = canvas;
          this.images.set(slot.name, canvas);
          this.invalidate();
        } catch {
          // Memory pressure or a corrupt photo should leave an ordinary marble.
        } finally {
          done();
        }
      };
      image.src = job.image;
    }
  }
}
