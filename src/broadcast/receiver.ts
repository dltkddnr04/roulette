import type { StreamSettings } from './control';
import type { DirectNotice, DirectPacket } from './directProtocol';
import type { Platform } from './platforms';

export class Receiver {
  private worker: Worker | undefined;
  private readonly send: (packet: DirectPacket) => void;

  constructor(source: Platform, settings: StreamSettings, send: (packet: DirectPacket) => void) {
    this.send = send;
    try {
      const worker = new Worker(new URL('./directWorker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      worker.onmessage = (message: MessageEvent<DirectPacket>) => {
        if (this.worker === worker) this.send(message.data);
      };
      const failed = () => {
        if (this.worker !== worker) return;
        this.close();
        this.send({ op: 'error', reason: 'network' });
      };
      worker.onerror = failed;
      worker.onmessageerror = failed;
      worker.postMessage({ op: 'open', source, settings });
    } catch {
      this.close();
      this.send({ op: 'error', reason: 'unavailable' });
    }
  }

  configure(settings: StreamSettings): void {
    this.worker?.postMessage({ op: 'configure', settings });
  }

  probe(serial: number): void {
    if (Number.isSafeInteger(serial) && serial >= 0) this.worker?.postMessage({ op: 'probe', serial });
  }

  result(result: Extract<DirectNotice, { op: 'result' }>): void {
    this.worker?.postMessage(result);
  }

  close(): void {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
}
