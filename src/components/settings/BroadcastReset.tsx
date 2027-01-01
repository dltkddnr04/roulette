import { useState } from 'react';
import { translate } from '../../localization';
import { type RoomRosterAction, type RoomSnapshot, roomMarbles } from '../../sharedRoomProtocol';

type ClearAction = 'clear-all' | 'clear-broadcast';

export function BroadcastReset({
  snapshot,
  locked,
  onRosterAction,
}: {
  snapshot: RoomSnapshot;
  locked: boolean;
  onRosterAction: (action: RoomRosterAction) => void;
}) {
  const [confirm, setConfirm] = useState<ClearAction | null>(null);
  const all = snapshot.participants;
  const viewers = all.filter((member) => member.source);
  const targets = confirm === 'clear-all' ? all : viewers;
  return (
    <div className="broadcast-reset-actions">
      <div className="broadcast-roster-clears">
        <button type="button" disabled={locked || !all.length} onClick={() => setConfirm('clear-all')}>
          {translate('Clear entire roster')}
        </button>
        <button type="button" disabled={locked || !viewers.length} onClick={() => setConfirm('clear-broadcast')}>
          {translate('Clear broadcast participants')}
        </button>
      </div>
      {confirm && targets.length > 0 ? (
        <div className="roster-confirm" role="alert">
          <p>
            {translate(
              confirm === 'clear-all'
                ? 'Clear all {people} participants and {count} marbles?'
                : 'Clear {people} broadcast participants and {count} marbles?',
              { people: targets.length, count: roomMarbles(targets) }
            )}
          </p>
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              onRosterAction(confirm);
              setConfirm(null);
            }}
          >
            {translate('Confirm')}
          </button>
          <button type="button" onClick={() => setConfirm(null)}>
            {translate('Cancel')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
