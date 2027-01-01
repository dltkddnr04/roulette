import type { Roulette, SharedPreparedRound } from '../roulette';
import type { SharedRoomClient } from '../sharedRoomClient';
import type { RoomSnapshot, ScheduledRound } from '../sharedRoomProtocol';
import { sameReplayIdentity } from './replayIdentity';

type Attempt = {
  client: SharedRoomClient;
  prepared?: SharedPreparedRound;
  roundId?: string;
};

type Listeners = {
  preparing: (value: boolean) => void;
  scheduled: (round: ScheduledRound) => void;
  error: (message: string) => void;
};

/**
 * The roster lock, prepared physics world (possibly a claimed Fair draw) and
 * server schedule have different lifetimes. Only the attempt that obtained a
 * resource can release or activate it. React subscribes to visible changes.
 */
export class HostRound {
  private pending: Attempt | null = null;
  private active: { client: SharedRoomClient; roundId: string } | null = null;

  constructor(
    private readonly game: Pick<
      Roulette,
      'prepareRoundForSharedStart' | 'cancelPreparedRound' | 'activatePreparedRound' | 'getPlaybackState'
    >,
    private readonly listeners: Listeners
  ) {}

  get preparing() {
    return this.pending !== null;
  }

  isActive(client: SharedRoomClient, roundId: string): boolean {
    return this.active?.client === client && this.active.roundId === roundId;
  }

  async start(client: SharedRoomClient, applyRoster: (snapshot: RoomSnapshot) => void) {
    if (client.role !== 'host' || this.pending) return;
    const attempt: Attempt = { client };
    this.pending = attempt;
    this.listeners.preparing(true);
    let lock: string | undefined;
    try {
      const snapshot = await client.prepareRoster();
      lock = snapshot.preparation?.id;
      if (this.pending !== attempt) return;
      if (!lock || !snapshot.participants.length) throw new Error('The shared round could not be prepared');
      applyRoster(snapshot);
      const prepared = await this.game.prepareRoundForSharedStart();
      if (!prepared) throw new Error('The shared round could not be prepared');
      if (this.pending !== attempt) {
        await this.discard(prepared, 'Shared room stopped');
        return;
      }
      attempt.prepared = prepared;
      const round = await client.scheduleRound(prepared.replay, this.game.getPlaybackState(), lock);
      lock = undefined;
      // A running snapshot can activate the same world before the ack resolves.
      if (this.pending !== attempt) {
        if (!this.isActive(client, round.roundId)) client.cancelRound(round.roundId);
        return;
      }
      if (!sameReplayIdentity(prepared.replay, round.replay)) {
        client.cancelRound(round.roundId);
        throw new Error('The shared round could not be activated');
      }
      attempt.roundId = round.roundId;
      this.listeners.scheduled(round);
    } catch (error) {
      if (this.pending !== attempt) return;
      const cancellation = this.cancel('Shared round scheduling failed');
      this.listeners.error(error instanceof Error ? error.message : 'Shared round could not be scheduled');
      await cancellation;
    } finally {
      if (lock) client.releaseRoster(lock);
    }
  }

  activate(client: SharedRoomClient, round: ScheduledRound) {
    const attempt = this.pending;
    if (attempt?.client !== client || !attempt.prepared) return;
    if (attempt.roundId && attempt.roundId !== round.roundId) return;
    if (!sameReplayIdentity(attempt.prepared.replay, round.replay)) return;
    this.pending = null;
    this.listeners.preparing(false);
    if (this.game.activatePreparedRound(attempt.prepared.token)) {
      this.active = { client, roundId: round.roundId };
    } else {
      client.cancelRound(round.roundId);
      void this.discard(attempt.prepared, 'Shared round activation failed');
      this.listeners.error('The shared round could not be activated');
    }
  }

  reconcile(client: SharedRoomClient, round: ScheduledRound | undefined) {
    if (!round || (round.status !== 'running' && round.status !== 'scheduled')) return;
    if (this.isActive(client, round.roundId)) return;
    if (this.pending?.client === client) {
      if (round.status === 'running') this.activate(client, round);
      return;
    }
    // On reload, this host cannot activate a world that no longer exists.
    client.cancelRound(round.roundId);
    this.listeners.error('The previous shared round was cancelled after reconnect.');
  }

  cancel(reason: string): Promise<boolean> | null {
    const attempt = this.pending;
    if (!attempt) return null;
    this.pending = null;
    this.listeners.preparing(false);
    return attempt.prepared ? this.discard(attempt.prepared, reason) : null;
  }

  reset(reason: string) {
    this.active = null;
    return this.cancel(reason);
  }

  private discard(prepared: SharedPreparedRound, reason: string) {
    return this.game.cancelPreparedRound(prepared.token, reason).catch(() => false);
  }
}
