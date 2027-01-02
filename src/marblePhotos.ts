import { QR_AVATAR_SIZE, type RoomAvatar } from './roomAvatar';
import type { RoomParticipant } from './sharedRoomProtocol';

type Original = (signal: AbortSignal) => Promise<Blob>;
type Slot = { name: string; large?: Blob; controller?: AbortController; canvas?: HTMLImageElement };
type Job = { slot: Slot; participantId: string; image: string };

// Each person, including a viewer with many marbles, owns one pre-cropped
// bitmap. Decoding, clipping and resizing never run inside the frame loop.
export class MarblePhotos {
  private readonly members = new Map<string, Slot>();
  private readonly images = new Map<string, HTMLImageElement>();
  private pending: Job[] = [];
  private upgrades: { id: string; slot: Slot; load: Original }[] = [];
  private active = 0;
  private winnerId?: string;

  upgrade(id: string, load: Original) {
    const slot = this.members.get(id);
    if (!slot || slot.controller || slot.large || this.disposed) return;
    slot.controller = new AbortController();
    this.upgrades.push({ id, slot, load });
    this.pumpOriginals();
  }

  private pumpOriginals() {
    while (!this.disposed && this.active < 2 && this.upgrades.length) {
      const task = this.upgrades.shift();
      if (!task || this.members.get(task.id) !== task.slot) continue;
      const { slot, id, load } = task;
      const controller = slot.controller;
      if (!controller) continue;
      this.active++;
      void load(controller.signal)
        .then(async (blob) => {
          if (controller.signal.aborted) return;
          const { prepareWinnerPhoto } = await import('./prepareAvatar');
          const large = await prepareWinnerPhoto(new File([blob], 'photo', { type: blob.type }));
          if (this.members.get(id) !== slot || controller.signal.aborted) return;
          slot.large = large;
          if (this.winnerId === id) this.setWinner(id, large);
          const reader = new FileReader();
          reader.onload = () => {
            if (this.members.get(id) !== slot || typeof reader.result !== 'string') return;
            const upgraded: Slot = { ...slot };
            this.members.set(id, upgraded);
            this.pending.push({ slot: upgraded, participantId: id, image: reader.result });
            this.pump();
          };
          reader.readAsDataURL(large);
        })
        .catch(() => {
          /* Keep the bounded provider thumbnail. */
        })
        .finally(() => {
          this.active--;
          this.pumpOriginals();
        });
    }
  }

  selectWinner(id: string) {
    this.winnerId = id;
    const blob = this.members.get(id)?.large;
    if (blob) this.setWinner(id, blob);
  }
  private readyForMore?: () => void;
  private enabled = true;
  private disposed = false;
  private readonly decoding = new Map<HTMLImageElement, Job>();
  // One scratch canvas avoids exhausting Safari's canvas backing-store limit
  // on large rosters. Each retained thumbnail is a compact 256px raster image.
  private scratch?: HTMLCanvasElement;
  private winner?: { id: string; url?: string; image: HTMLImageElement; canvas?: HTMLCanvasElement };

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

  find(name: string): HTMLImageElement | undefined {
    return this.enabled ? this.images.get(name) : undefined;
  }

  forWinner(name: string): HTMLCanvasElement | undefined {
    const winner = this.winner;
    return this.enabled && winner && this.members.get(winner.id)?.name === name ? winner.canvas : undefined;
  }

  setWinner(participantId: string, blob: Blob): void {
    if (this.disposed) return;
    this.clearWinner();
    const image = new Image();
    const url = URL.createObjectURL(blob);
    const winner = { id: participantId, url, image } as NonNullable<MarblePhotos['winner']>;
    this.winner = winner;
    const release = () => {
      if (winner.url) URL.revokeObjectURL(winner.url);
      winner.url = undefined;
      image.onload = image.onerror = null;
      image.removeAttribute('src');
    };
    image.onload = () => {
      if (this.winner !== winner || this.disposed) return;
      try {
        const edge = Math.min(image.naturalWidth, image.naturalHeight);
        if (edge <= 0) return;
        const size = Math.min(512, edge);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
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
        winner.canvas = canvas;
        this.invalidate();
      } catch {
        // Keep the ordinary thumbnail as the fallback.
      } finally {
        release();
      }
    };
    image.onerror = release;
    image.src = url;
  }

  clearWinner(): void {
    this.winnerId = undefined;
    const winner = this.winner;
    if (!winner) return;
    this.winner = undefined;
    winner.image.onload = winner.image.onerror = null;
    winner.image.removeAttribute('src');
    if (winner.url) URL.revokeObjectURL(winner.url);
    if (winner.canvas) winner.canvas.width = winner.canvas.height = 0;
    if (!this.disposed) this.invalidate();
  }

  show(enabled: boolean) {
    if (this.disposed || enabled === this.enabled) return;
    this.enabled = enabled;
    this.invalidate();
  }

  retain(participants: readonly RoomParticipant[]) {
    if (this.disposed) return;
    if (!participants.length) this.readyForMore = undefined;
    const present = new Map<string, string>();
    for (const member of participants) present.set(member.participantId, member.displayName);
    if (this.winner && !present.has(this.winner.id)) this.clearWinner();
    if (!this.members.size) return;
    let dirty = false;
    for (const [id, slot] of this.members) {
      if (present.get(id) === slot.name) continue;
      slot.controller?.abort();
      this.members.delete(id);
      if (slot.canvas) {
        // Release backing stores eagerly on iOS when a large roster is reset.
        if (this.images.get(slot.name) === slot.canvas) this.images.delete(slot.name);
        slot.canvas.removeAttribute('src');
        dirty = true;
      }
    }
    if (this.pending.length) this.pending = this.pending.filter((job) => this.isCurrent(job));
    // Removed members must release a decode slot even if the browser never
    // completes the original request. A new participant can reuse the ID.
    for (const [image, job] of this.decoding) if (!this.isCurrent(job)) this.stopDecoding(image);
    if (dirty) this.invalidate();
    this.pump();
  }

  accept(participants: readonly RoomParticipant[], photos: readonly RoomAvatar[], nextPage?: () => void) {
    if (this.disposed) return;
    if (nextPage && participants.length) this.readyForMore = nextPage;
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
    this.clearWinner();
    this.readyForMore = undefined;
    this.pending = [];
    this.upgrades = [];
    for (const image of this.decoding.keys()) this.stopDecoding(image);
    for (const slot of this.members.values()) {
      slot.controller?.abort();
      slot.canvas?.removeAttribute('src');
    }
    this.members.clear();
    this.images.clear();
    if (this.scratch) this.scratch.width = this.scratch.height = 0;
    this.scratch = undefined;
    this.listeners.clear();
  }

  private isCurrent(job: Job) {
    return this.members.get(job.participantId) === job.slot;
  }

  private stopDecoding(image: HTMLImageElement) {
    this.decoding.delete(image);
    image.onload = image.onerror = null;
    image.removeAttribute('src');
  }

  private pump() {
    if (this.disposed) return;
    // Backpressure for initial sync: a reconnect with many participants
    // must not buffer every encoded photo while the browser decodes three.
    if (!this.pending.length && !this.decoding.size && this.readyForMore) {
      const nextPage = this.readyForMore;
      this.readyForMore = undefined;
      nextPage();
    }
    while (this.decoding.size < 3 && this.pending.length) {
      const job = this.pending.shift();
      if (!job || !this.isCurrent(job)) continue;
      const image = new Image();
      image.decoding = 'async';
      this.decoding.set(image, job);
      const done = () => {
        if (!this.decoding.delete(image)) return;
        image.onload = image.onerror = null;
        // A corrupt or failed delivery must not suppress a later valid photo.
        if (!job.slot.canvas && this.isCurrent(job)) this.members.delete(job.participantId);
        this.pump();
      };
      image.onerror = done;
      image.onload = () => {
        try {
          const { slot } = job;
          if (this.disposed || !this.isCurrent(job)) return done();
          const edge = Math.min(image.naturalWidth, image.naturalHeight);
          if (edge <= 0) return done();
          const canvas = (this.scratch ??= document.createElement('canvas'));
          const size = QR_AVATAR_SIZE;
          if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) return done();
          ctx.clearRect(0, 0, size, size);
          ctx.save();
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
          ctx.restore();
          const raster = canvas.toDataURL('image/webp', 0.92);
          // Keep the decode slot occupied until the normalized raster is ready.
          image.onload = () => {
            if (!this.disposed && this.isCurrent(job)) {
              slot.canvas = image;
              this.images.set(slot.name, image);
              this.invalidate();
            }
            done();
          };
          image.src = raster;
          return;
        } catch {
          // Memory pressure or a corrupt photo should leave an ordinary marble.
          if (this.scratch) this.scratch.width = this.scratch.width;
        }
        done();
      };
      image.src = job.image;
    }
  }
}
