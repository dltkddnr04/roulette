import { Scale } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import type { FairnessDrawSummary, FairnessState } from '../../fairness';
import { translate } from '../../localization';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type FairnessSettingsProps = {
  disabled?: boolean;
  state: FairnessState | null;
  onEnabled: (enabled: boolean) => void;
  onModeChange: (mode: FairnessState['mode']) => void;
  onProfileSelect: (profileId: string) => void;
  onProfileCreate: () => void;
  onProfileRename: () => void;
  onProfileDuplicate: () => void;
  onAddParticipant: (name: string) => void;
  onRename: (participantId: string, currentName: string) => void;
  onActive: (participantId: string, active: boolean) => void;
  onExcluded: (participantId: string, excluded: boolean) => void;
  onNewEpoch: () => void;
  onVoid: (drawId: string) => void;
  onExport: () => void;
  onImport: (file: File) => void;
  onDelete: () => void;
};

const PAGE_SIZE = 40;

type FairnessTableProps<T> = {
  section: 'participants' | 'history';
  label: string;
  rows: readonly T[];
  searchText: (row: T) => string;
  header: ReactNode;
  children: (row: T) => ReactNode;
};

function FairnessTable<T>({ section, label, rows, searchText, header, children }: FairnessTableProps<T>) {
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const paged = rows.length > PAGE_SIZE;
  const filter = paged ? query.trim().toLowerCase() : '';
  const matches = filter ? rows.filter((row) => searchText(row).toLowerCase().includes(filter)) : rows;
  const pages = Math.ceil(matches.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * PAGE_SIZE;
  const visible = matches.slice(start, start + PAGE_SIZE);

  return (
    <>
      {paged ? (
        <div className={`settings-fairness-pages settings-fairness-${section}-nav`}>
          <input
            className="fairness-search"
            type="search"
            value={query}
            aria-label={label}
            placeholder={label}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setPage(0);
            }}
          />
          <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>
            {translate('Previous')}
          </button>
          <output>
            {visible.length ? `${start + 1}–${start + visible.length} / ${matches.length}` : translate('No matches')}
          </output>
          <button type="button" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
            {translate('Next')}
          </button>
        </div>
      ) : null}
      <div className={`settings-table-wrapper settings-fairness-${section}`}>
        <table
          className={`settings-table settings-fairness-${section === 'participants' ? 'participant' : 'history'}-table`}
        >
          <thead>
            <tr>{header}</tr>
          </thead>
          <tbody>{visible.map(children)}</tbody>
        </table>
      </div>
    </>
  );
}

function DrawDetails({ draw }: { draw: FairnessDrawSummary }) {
  const [open, setOpen] = useState(false);
  const names = open ? new Map(draw.members.map((member) => [member.participantId, member.displayName])) : null;
  return (
    <details className="fairness-draw-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{translate('Details')}</summary>
      {names ? (
        <div className="fairness-draw-details-content">
          {translate(draw.mapTitle)} · {String(draw.seed)} · {draw.rawParticipantInputs.join(', ')} · {draw.policy.id} ·{' '}
          {draw.entries
            .map((entry) => `${entry.displayName} (${entry.memberIds.map((id) => names.get(id)).join(' + ')})`)
            .join(', ')}
        </div>
      ) : null}
    </details>
  );
}

export function FairnessSettings({
  disabled = false,
  state,
  onEnabled,
  onModeChange,
  onProfileSelect,
  onProfileCreate,
  onProfileRename,
  onProfileDuplicate,
  onAddParticipant,
  onRename,
  onActive,
  onExcluded,
  onNewEpoch,
  onVoid,
  onExport,
  onImport,
  onDelete,
}: FairnessSettingsProps) {
  const complete = state?.mode === 'complete';
  const [newParticipant, setNewParticipant] = useState('');
  const importInput = useRef<HTMLInputElement>(null);

  return (
    <div className="settings-fairness">
      <SettingsRow
        className="settings-row-fairness"
        htmlFor="chkFairness"
        label={<span>{translate('Cumulative fairness')}</span>}
        icon={Scale}
      >
        <SettingsToggle
          id="chkFairness"
          label={<span>{translate('Enabled')}</span>}
          checked={state?.enabled ?? false}
          disabled={disabled || !state?.available}
          onChange={onEnabled}
          className="settings-fairness-enabled"
        />
      </SettingsRow>
      {state?.enabled ? (
        <div className="settings-fairness-details">
          <SettingsRow
            className="settings-row-fairness-profile"
            htmlFor="sltFairnessProfile"
            label={<span>{translate('Profile')}</span>}
          >
            <select
              id="sltFairnessProfile"
              value={state.activeProfileId}
              disabled={disabled}
              onChange={(event) => onProfileSelect(event.currentTarget.value)}
            >
              {state.profiles.map((profile) => (
                <option value={profile.id} key={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
            <button type="button" onClick={onProfileCreate} disabled={disabled}>
              {translate('New')}
            </button>
            <button type="button" onClick={onProfileRename} disabled={disabled}>
              {translate('Rename')}
            </button>
            <button type="button" onClick={onProfileDuplicate} disabled={disabled}>
              {translate('Duplicate')}
            </button>
          </SettingsRow>
          <SettingsRow
            className="settings-row-fairness-mode"
            label={<span>{translate('Mode')}</span>}
            htmlFor="sltFairnessMode"
          >
            <select
              id="sltFairnessMode"
              value={state.mode}
              disabled={disabled}
              onChange={(event) => {
                if (event.currentTarget.value === 'simple' || event.currentTarget.value === 'complete') {
                  onModeChange(event.currentTarget.value);
                }
              }}
            >
              <option value="simple">{translate('Simple')}</option>
              <option value="complete">{translate('Complete')}</option>
            </select>
          </SettingsRow>
          {state.error ? <div className="fairness-error">{translate(state.error)}</div> : null}
          <div className="settings-fairness-actions">
            <button type="button" onClick={onNewEpoch} disabled={disabled}>
              {translate('Start a new fairness period')}
            </button>
            {complete ? (
              <>
                <button type="button" onClick={onExport} disabled={disabled}>
                  {translate('Export')}
                </button>
                <button type="button" onClick={() => importInput.current?.click()} disabled={disabled}>
                  {translate('Import')}
                </button>
                <input
                  type="file"
                  hidden
                  ref={importInput}
                  id="inFairnessImport"
                  accept="application/json,.json"
                  disabled={disabled}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) onImport(file);
                  }}
                />
                <button type="button" onClick={onDelete} disabled={disabled}>
                  {translate('Delete history')}
                </button>
              </>
            ) : null}
          </div>
          <h4 className="settings-section-heading">{translate('Participants')}</h4>
          <form
            className="settings-fairness-add-participant"
            onSubmit={(event) => {
              event.preventDefault();
              const name = newParticipant.trim();
              if (!name) return;
              onAddParticipant(name);
              setNewParticipant('');
            }}
          >
            <input
              value={newParticipant}
              disabled={disabled}
              onChange={(event) => setNewParticipant(event.currentTarget.value)}
              aria-label={translate('Add fairness participant')}
              placeholder={translate('Add participant')}
            />
            <button type="submit" disabled={disabled}>
              {translate('Add')}
            </button>
          </form>
          <FairnessTable
            key={state.activeProfileId}
            section="participants"
            label={translate('Search participants')}
            rows={state.participants}
            searchText={(participant) => `${participant.displayName} ${participant.id}`}
            header={
              <>
                <th scope="col">{translate('Participant')}</th>
                {complete ? (
                  <>
                    <th scope="col">{translate('Actual')}</th>
                    <th scope="col">{translate('Fairness')}</th>
                    <th scope="col">{translate('Credit')}</th>
                    <th scope="col">{translate('Effective')}</th>
                  </>
                ) : (
                  <th scope="col">{translate('Wins')}</th>
                )}
                <th scope="col">{translate('Active')}</th>
                <th scope="col">{translate('Excluded')}</th>
                <th scope="col">{translate('Action')}</th>
              </>
            }
          >
            {(participant) => (
              <tr className={`fairness-participant${participant.active ? '' : ' inactive'}`} key={participant.id}>
                <th scope="row" className="fairness-participant-name-cell">
                  <span className="fairness-participant-name">{participant.displayName}</span>
                  {complete ? (
                    <>
                      <code className="fairness-participant-id">{participant.id}</code>
                      <span className="fairness-status">
                        {translate(participant.active ? 'active' : 'inactive')} ·{' '}
                        {participant.participationHistory.length} {translate('status changes')}
                      </span>
                    </>
                  ) : null}
                </th>
                {complete ? (
                  <>
                    <td>{participant.actualWins}</td>
                    <td>{participant.fairnessCountedWins}</td>
                    <td>{participant.balanceCredit}</td>
                    <td>{participant.effectiveBalance}</td>
                  </>
                ) : (
                  <td>{participant.currentEpochWins}</td>
                )}
                <td>
                  <label htmlFor={`active-${participant.id}`}>
                    <input
                      type="checkbox"
                      id={`active-${participant.id}`}
                      aria-label={`${translate('Activate')} ${participant.displayName}`}
                      checked={participant.active}
                      disabled={disabled}
                      onChange={(event) => onActive(participant.id, event.currentTarget.checked)}
                    />
                  </label>
                </td>
                <td>
                  <label className="settings-fairness-excluded" htmlFor={`exclude-${participant.id}`}>
                    <input
                      type="checkbox"
                      id={`exclude-${participant.id}`}
                      aria-label={`${translate('Exclude')} ${participant.displayName}`}
                      checked={participant.excluded}
                      disabled={disabled}
                      onChange={(event) => onExcluded(participant.id, event.currentTarget.checked)}
                    />
                  </label>
                </td>
                <td>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`${translate('Rename')} ${participant.displayName}`}
                    onClick={() => onRename(participant.id, participant.displayName)}
                  >
                    {translate('Rename')}
                  </button>
                </td>
              </tr>
            )}
          </FairnessTable>
          {state.recentDraws.length > 0 ? (
            <>
              <h4 className="settings-section-heading">{translate('History')}</h4>
              <FairnessTable
                key={state.activeProfileId}
                section="history"
                label={translate('Search history')}
                rows={state.recentDraws}
                searchText={(draw) =>
                  [
                    translate(draw.mapTitle),
                    draw.seed,
                    translate(draw.status),
                    ...draw.winners.map((winner) => winner.entryDisplayName),
                    ...draw.rawParticipantInputs,
                  ].join(' ')
                }
                header={
                  <>
                    <th scope="col">{translate('Time')}</th>
                    <th scope="col">{translate('Winner')}</th>
                    <th scope="col">{translate('Status')}</th>
                    {complete ? (
                      <>
                        <th scope="col">{translate('Map')}</th>
                        <th scope="col">{translate('Seed')}</th>
                        <th scope="col">{translate('Action')}</th>
                      </>
                    ) : null}
                  </>
                }
              >
                {(draw) => (
                  <tr className="fairness-draw" key={draw.id}>
                    <td className="fairness-draw-time">
                      <time dateTime={new Date(draw.confirmedAt ?? draw.preparedAt).toISOString()}>
                        {new Date(draw.confirmedAt ?? draw.preparedAt).toLocaleString()}
                      </time>
                      {complete ? <DrawDetails draw={draw} /> : null}
                    </td>
                    <td>{draw.winners.map((winner) => winner.entryDisplayName).join(', ') || '—'}</td>
                    <td>{translate(draw.status)}</td>
                    {complete ? (
                      <>
                        <td>{translate(draw.mapTitle)}</td>
                        <td>{String(draw.seed)}</td>
                        <td>
                          {draw.status === 'confirmed' ? (
                            <button type="button" onClick={() => onVoid(draw.id)} disabled={disabled}>
                              {translate('Void')}
                            </button>
                          ) : null}
                        </td>
                      </>
                    ) : null}
                  </tr>
                )}
              </FairnessTable>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
