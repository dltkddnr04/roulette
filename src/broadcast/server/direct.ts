import type { DirectNotice, DirectPacket } from '../directProtocol';
import type { Platform } from '../platforms';
import { chzzkSession } from './chzzk';
import { reply } from './http';
import { toonationRpc } from './toonation';
import { twitchRpc } from './twitchStream';
import type { BroadcastConnection } from './types';

type Rpc = (options: BroadcastConnection, method: string, data: Record<string, unknown>) => Promise<Response>;
const providers: Record<Platform, Rpc> = {
  twitch: twitchRpc,
  toonation: toonationRpc,
  chzzk: (options, method, data) => {
    if (
      method === 'subscribe' &&
      !((data.event === 'chat' && options.chat) || (data.event === 'donation' && options.donation))
    )
      return Promise.resolve(reply(403));
    return chzzkSession(method, { ...data, accessToken: options.accessToken }, options.signal);
  },
};

// One epoch per socket attempt. Delayed replies cannot target a replacement.
export class DirectAttempt {
  readonly epoch = crypto.randomUUID().replace(/-/g, '');
  private requests: number[] = [];
  private ready = false;
  private issued = false;
  private session?: string;
  private readonly subscribed = new Set<string>();
  private authorized() {
    if (!this.issued) return false;
    if (this.source === 'toonation') return true;
    return (
      (!this.options.chat || this.subscribed.has('chat')) && (!this.options.donation || this.subscribed.has('donation'))
    );
  }
  private allowed(method: string, data: Record<string, unknown>) {
    if (method === 'validate') return this.source === 'twitch';
    if (this.ready) return false;
    if (method === 'socket') return this.source === 'toonation' && !this.issued;
    if (method === 'session') return this.source === 'chzzk' && !this.issued;
    if (method !== 'subscribe' || !this.issued || this.source === 'toonation') return false;
    const key = this.source === 'chzzk' ? data.sessionKey : data.sessionId;
    if (typeof key !== 'string') return false;
    this.session ??= key;
    return this.session === key;
  }
  private completed(method: string, data: Record<string, unknown>) {
    if (method !== 'subscribe') {
      this.issued = true;
      return;
    }
    const chat = this.source === 'twitch' ? data.type === 'channel.chat.message' : data.event === 'chat';
    this.subscribed.add(chat ? 'chat' : 'donation');
  }
  constructor(
    private source: Platform,
    private id: string,
    private options: BroadcastConnection,
    private notify: (notice: DirectNotice) => void
  ) {}
  open(refreshAfter?: number) {
    this.notify({
      type: 'broadcast.direct',
      source: this.source,
      id: this.id,
      epoch: this.epoch,
      op: 'open',
      ...(refreshAfter && { refreshAfter }),
    });
  }
  receive(packet: DirectPacket) {
    const options = this.options;
    if (options.signal.aborted) return;
    switch (packet.op) {
      case 'ready':
        if (!this.ready && this.authorized()) {
          this.ready = true;
          options.onReady();
        }
        break;
      case 'error':
        options.onError(packet.reason);
        break;
      case 'event':
        if (this.ready) options.onEvent(packet.event);
        break;
      case 'rpc':
        void this.request(packet);
        break;
    }
  }
  private async request({ method, data, seq }: Extract<DirectPacket, { op: 'rpc' }>) {
    const { source, id, epoch, options } = this;
    const now = Date.now();
    this.requests = this.requests.filter((at) => at > now - 60000);
    let status = 429,
      body = '';
    if (this.requests.length < 12 && this.allowed(method, data)) {
      this.requests.push(now);
      try {
        const response = await providers[source](options, method, data);
        status = response.status;
        body = await response.text();
        if (response.ok) this.completed(method, data);
      } catch {
        status = 502;
      }
    }
    if (!options.signal.aborted)
      this.notify({ type: 'broadcast.direct', op: 'result', source, id, epoch, seq, status, body });
  }
}
