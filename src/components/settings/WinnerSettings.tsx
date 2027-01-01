import { Trophy } from 'lucide-react';
import { translate } from '../../localization';
import { SegmentedControl } from './SegmentedControl';
import { SettingsRow } from './SettingsRow';

export type WinnerType = 'first' | 'last' | 'multi' | 'custom';
export type EditedRange = 'start' | 'end';

export type WinnerSettingsProps = {
  disabled?: boolean;
  winnerType: WinnerType;
  rank: string;
  rangeStart: string;
  rangeEnd: string;
  onSelect: (type: WinnerType) => void;
  onRankChange: (value: string) => void;
  onRangeChange: (field: EditedRange, value: string) => void;
  onRangeBlur: (field: EditedRange) => void;
};

export function WinnerSettings({
  disabled = false,
  winnerType,
  rank,
  rangeStart,
  rangeEnd,
  onSelect,
  onRankChange,
  onRangeChange,
  onRangeBlur,
}: WinnerSettingsProps) {
  return (
    <>
      <SettingsRow
        className="settings-row-winner"
        label={<span>{translate('The winner is')}</span>}
        htmlFor="in_winningRank"
        icon={Trophy}
      >
        <SegmentedControl className="settings-winner-control" label={translate('The winner is')}>
          <button
            type="button"
            className={`btn-winner btn-first-winner${winnerType === 'first' ? ' active' : ''}`}
            disabled={disabled}
            aria-pressed={winnerType === 'first'}
            onClick={() => onSelect('first')}
          >
            {translate('First')}
          </button>
          <button
            type="button"
            className={`btn-winner btn-last-winner${winnerType === 'last' ? ' active' : ''}`}
            disabled={disabled}
            aria-pressed={winnerType === 'last'}
            onClick={() => onSelect('last')}
          >
            {translate('Last')}
          </button>
          <input
            type="number"
            id="in_winningRank"
            className={winnerType === 'custom' ? 'active' : ''}
            value={rank}
            min="1"
            aria-label={translate('Custom winner rank')}
            disabled={disabled}
            onChange={(event) => onRankChange(event.currentTarget.value)}
            onBlur={() => onSelect('custom')}
          />
          <button
            type="button"
            className={`btn-winner btn-multi-winner${winnerType === 'multi' ? ' active' : ''}`}
            disabled={disabled}
            aria-pressed={winnerType === 'multi'}
            onClick={() => onSelect('multi')}
          >
            {translate('Multiple')}
          </button>
        </SegmentedControl>
      </SettingsRow>
      <SettingsRow
        className={`settings-row-range${winnerType === 'multi' ? ' active' : ''}`}
        label={<span className="sr-only">{translate('Range')}</span>}
        htmlFor="in_rangeStart"
      >
        <SegmentedControl className="settings-range-control" label={translate('Range')}>
          <input
            type="number"
            id="in_rangeStart"
            value={rangeStart}
            min="1"
            aria-label={translate('Range start')}
            disabled={disabled}
            onChange={(event) => onRangeChange('start', event.currentTarget.value)}
            onBlur={() => onRangeBlur('start')}
          />
          <span className="range-sep">~</span>
          <input
            type="number"
            id="in_rangeEnd"
            value={rangeEnd}
            min="1"
            aria-label={translate('Range end')}
            disabled={disabled}
            onChange={(event) => onRangeChange('end', event.currentTarget.value)}
            onBlur={() => onRangeBlur('end')}
          />
        </SegmentedControl>
      </SettingsRow>
    </>
  );
}
