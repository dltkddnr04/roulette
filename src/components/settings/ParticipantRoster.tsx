import { Check, ChevronLeft, ChevronRight, Minus, Plus, Search, Trash2, UserRound, UsersRound, X } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { platforms } from '../../broadcast/platforms';
import { getLocale, translate } from '../../localization';
import type { MarblePhotos } from '../../marblePhotos';
import {
  type RoomParticipant,
  type RoomViewerEdit,
  roomMarbles,
  SHARED_ROOM_MAX_PARTICIPANTS,
} from '../../sharedRoomProtocol';
import { SegmentedControl } from './SegmentedControl';

const PAGE_SIZE = 30;

type Props = {
  participants: readonly RoomParticipant[];
  photos: MarblePhotos;
  locked: boolean;
  onEdit: (edit: RoomViewerEdit) => void;
};

function sourceLabel(member: RoomParticipant): string {
  if (!member.source) return 'QR';
  return member.source === 'legacy' ? translate('Legacy') : translate(platforms[member.source].label);
}

function Portrait({ photos, id }: { photos: MarblePhotos; id: string }) {
  const source = useSyncExternalStore(photos.subscribe, () => photos.forMember(id));
  const render = useCallback(
    (node: HTMLCanvasElement | null) => {
      if (node && source?.width) node.getContext('2d')?.drawImage(source, 0, 0, node.width, node.height);
    },
    [source]
  );
  return (
    <span className="roster-portrait" aria-hidden="true">
      {source ? <canvas width={64} height={64} ref={render} /> : <UserRound size={16} />}
    </span>
  );
}

function ViewerControls({
  member,
  maximum,
  locked,
  onEdit,
}: Pick<Props, 'locked' | 'onEdit'> & {
  member: RoomParticipant;
  maximum: number;
}) {
  const count = member.marbles ?? 1;
  const name = member.displayName;
  const [draft, setDraft] = useState(String(count));
  const [confirm, setConfirm] = useState(false);
  const changed = draft !== String(count);
  const valid = /^\d+$/.test(draft) && Number(draft) >= 1 && Number(draft) <= maximum;
  function edit(marbles: number) {
    if (locked || marbles === count || marbles < 0 || marbles > maximum) return;
    onEdit({ type: 'edit-broadcast', participantId: member.participantId, expected: count, marbles });
  }
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!locked && valid) {
      setDraft(String(Number(draft)));
      edit(Number(draft));
    }
  };
  if (confirm)
    return (
      <div className="roster-confirm" role="alert">
        <p>
          {translate('Remove {name} ({platform}) and {count} marbles?', { name, platform: sourceLabel(member), count })}
        </p>
        <button
          type="button"
          disabled={locked}
          onClick={() => {
            edit(0);
            setConfirm(false);
          }}
        >
          {translate('Confirm')}
        </button>
        <button type="button" onClick={() => setConfirm(false)}>
          {translate('Cancel')}
        </button>
      </div>
    );
  return (
    <form className="roster-tools" onSubmit={apply}>
      <SegmentedControl className="roster-stepper" label={translate('Marbles for {name}', { name })}>
        <button
          type="button"
          disabled={locked || changed || count <= 1}
          aria-label={translate('Decrease marbles for {name}', { name })}
          onClick={() => edit(count - 1)}
        >
          <Minus size={15} aria-hidden="true" />
        </button>
        <input
          type="number"
          min={1}
          max={maximum}
          step={1}
          inputMode="numeric"
          value={draft}
          disabled={locked}
          aria-invalid={!valid}
          aria-label={translate('Marbles for {name}', { name })}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setDraft(String(count));
          }}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        {changed ? (
          <button type="submit" className="roster-apply" disabled={locked || !valid} aria-label={translate('Apply')}>
            <Check size={16} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            disabled={locked || count >= maximum}
            aria-label={translate('Increase marbles for {name}', { name })}
            onClick={() => edit(count + 1)}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        )}
      </SegmentedControl>
      {changed ? (
        <button type="button" onClick={() => setDraft(String(count))} aria-label={translate('Cancel')}>
          <X size={15} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          className="roster-delete"
          disabled={locked}
          aria-label={translate('Remove {name}', { name })}
          onClick={() => setConfirm(true)}
        >
          <Trash2 size={15} aria-hidden="true" />
        </button>
      )}
    </form>
  );
}

export function ParticipantRoster({ participants, photos, locked, onEdit }: Props) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [searching, setSearching] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searching) search.current?.focus();
  }, [searching]);
  useEffect(() => {
    if (!participants.length) {
      setQuery('');
      setPage(0);
      setSearching(false);
    }
  }, [participants.length]);
  const viewport = useRef<HTMLUListElement>(null);
  const total = useMemo(() => roomMarbles(participants), [participants]);
  const locale = getLocale();
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase(locale);
    return term
      ? participants.filter((member) =>
          `${member.displayName} ${sourceLabel(member)} ${member.source ?? ''}`.toLocaleLowerCase(locale).includes(term)
        )
      : participants;
  }, [participants, query, locale]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  function goTo(next: number) {
    setPage(next);
    if (viewport.current) viewport.current.scrollTop = 0;
  }

  return (
    <section className="participant-roster" aria-labelledby="roster-title">
      <div className="roster-heading">
        <h3 id="roster-title" className={searching ? 'sr-only' : undefined}>
          <UsersRound className="settings-icon" aria-hidden="true" />
          {translate('Participant list')}
        </h3>
        {searching ? (
          <label className="roster-search">
            <Search size={15} aria-hidden="true" />
            <input
              ref={search}
              type="search"
              placeholder={translate('Search name or platform')}
              aria-label={translate('Search name or platform')}
              value={query}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setSearching(false);
                  setQuery('');
                  goTo(0);
                }
              }}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                goTo(0);
              }}
            />
          </label>
        ) : (
          <span className="roster-total">
            {translate('People {people} · Marbles {count}', { people: participants.length, count: total })}
          </span>
        )}
        {participants.length > 1 || searching ? (
          <button
            type="button"
            className="roster-search-toggle"
            aria-label={translate(searching ? 'Close' : 'Search participants')}
            aria-expanded={searching}
            onClick={() => {
              setSearching(!searching);
              setQuery('');
              goTo(0);
            }}
          >
            {searching ? <X size={16} aria-hidden="true" /> : <Search size={15} aria-hidden="true" />}
          </button>
        ) : null}
      </div>
      <ul ref={viewport} className="roster-list" aria-labelledby="roster-title">
        {visible.map((member) => (
          <li key={member.participantId} className="roster-row">
            <Portrait photos={photos} id={member.participantId} />
            <div className="roster-person">
              <span className="roster-name" title={member.displayName}>
                {member.displayName}
              </span>
              <span className="roster-source">{sourceLabel(member)}</span>
            </div>
            {member.source ? (
              <ViewerControls
                key={member.marbles}
                member={member}
                locked={locked}
                maximum={SHARED_ROOM_MAX_PARTICIPANTS - total + (member.marbles ?? 1)}
                onEdit={onEdit}
              />
            ) : (
              <span className="roster-single">×1</span>
            )}
          </li>
        ))}
        {!visible.length && (
          <li className="roster-empty">
            {translate(query.trim() ? 'No matching participants' : 'Waiting for participants…')}
          </li>
        )}
      </ul>
      {pages > 1 && (
        <nav className="roster-pages" aria-label={translate('Roster pages')}>
          <button
            type="button"
            disabled={current === 0}
            aria-label={translate('Previous page')}
            onClick={() => goTo(current - 1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <span>{translate('Page {page} of {pages}', { page: current + 1, pages })}</span>
          <button
            type="button"
            disabled={current === pages - 1}
            aria-label={translate('Next page')}
            onClick={() => goTo(current + 1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </nav>
      )}
    </section>
  );
}
