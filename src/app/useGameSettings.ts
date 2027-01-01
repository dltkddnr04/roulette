import { useCallback, useEffect, useRef, useState } from 'react';
import type { BroadcastHost } from '../broadcast/host';
import type { SettingsPanelProps } from '../components/settings/SettingsPanel';
import type { EditedRange, WinnerType } from '../components/settings/WinnerSettings';
import type { Roulette } from '../roulette';
import { type GamePreferences, normalizeWinnerPreferences, preferredMapIndex } from '../utils/gamePreferences';
import { writeLocalStorage } from '../utils/storage';

const RENDER_SCALE_STORAGE_KEY = 'mbr_render_scale';

export function useGameSettings(
  roulette: Roulette,
  ready: boolean,
  initialPreferences: GamePreferences,
  savePreferences: (patch: Partial<GamePreferences>) => void,
  broadcast: BroadcastHost | null,
  guestMode: boolean
) {
  const initialized = useRef(false);
  useEffect(() => {
    if (!ready || guestMode || initialized.current) return;
    initialized.current = true;
    roulette.setAutoRecording(initialPreferences.autoRecording);
    roulette.setSkillsEnabled(initialPreferences.skills);
    roulette.setMap(preferredMapIndex(initialPreferences.mapTitle, roulette.getMaps()));
    roulette.setTheme(initialPreferences.theme);
    document.documentElement.classList.toggle('light', initialPreferences.theme === 'light');
  }, [guestMode, initialPreferences, ready, roulette]);

  const [showPhotos, setShowPhotos] = useState(initialPreferences.showPhotos);
  const [notifications, setNotifications] = useState(initialPreferences.notifications);
  const [winnerType, setWinnerType] = useState<WinnerType>(initialPreferences.winner.type);
  const [rank, setRank] = useState(String(initialPreferences.winner.rank));
  const [rangeStart, setRangeStart] = useState(String(initialPreferences.winner.start));
  const [rangeEnd, setRangeEnd] = useState(String(initialPreferences.winner.end));
  const [mapIndex, setMapIndex] = useState(() => preferredMapIndex(initialPreferences.mapTitle, roulette.getMaps()));
  const [renderScale, setRenderScale] = useState(roulette.getRenderScale());
  const [autoRecording, setAutoRecording] = useState(initialPreferences.autoRecording);
  const [useSkills, setUseSkills] = useState(initialPreferences.skills);
  const [darkMode, setDarkMode] = useState(initialPreferences.theme === 'dark');
  const applyWinnerSetting = useCallback(
    (nextType: WinnerType = winnerType, edited?: EditedRange, fairnessPrecomputeDelay?: number) => {
      const winner = normalizeWinnerPreferences(nextType, rank, rangeStart, rangeEnd, edited);
      let start: number;
      let end: number;
      switch (nextType) {
        case 'first':
          start = end = 1;
          break;
        case 'last':
          start = end = roulette.getCount();
          break;
        case 'multi':
          start = winner.start;
          end = winner.end;
          break;
        case 'custom':
          start = end = winner.rank;
          break;
      }

      // The session clips against the current roster. Keep the requested
      // values in the editor so a later, larger roster can use them.
      roulette.setWinnerRange(Math.max(1, start) - 1, Math.max(1, end) - 1, fairnessPrecomputeDelay);
    },
    [rangeEnd, rangeStart, rank, roulette, winnerType]
  );

  const handleWinnerType = (type: WinnerType) => {
    const winner = normalizeWinnerPreferences(type, rank, rangeStart, rangeEnd);
    setRank(String(winner.rank));
    setRangeStart(String(winner.start));
    setRangeEnd(String(winner.end));
    setWinnerType(type);
    savePreferences({ winner });
    applyWinnerSetting(type);
  };

  const handleRangeChange = (field: EditedRange, value: string) => {
    if (field === 'start') setRangeStart(value);
    else setRangeEnd(value);
    if (winnerType === 'multi' && value !== '') {
      const winner = normalizeWinnerPreferences(
        'multi',
        rank,
        field === 'start' ? value : rangeStart,
        field === 'end' ? value : rangeEnd,
        field
      );
      savePreferences({ winner });
    }
  };

  const handleRangeBlur = (field: EditedRange) => {
    if (winnerType !== 'multi') return;
    const winner = normalizeWinnerPreferences('multi', rank, rangeStart, rangeEnd, field);
    setRangeStart(String(winner.start));
    setRangeEnd(String(winner.end));
    savePreferences({ winner });
    applyWinnerSetting('multi', field);
  };

  const changeShowPhotos = (value: boolean) => {
    setShowPhotos(value);
    savePreferences({ showPhotos: value });
  };

  const maps = roulette.getMaps();
  const generalSettings: SettingsPanelProps['generalSettings'] = {
    disabled: false,
    maps,
    mapIndex,
    onMapChange: (index) => {
      const map = maps.find((entry) => entry.index === index);
      if (!ready || !map) return;
      roulette.setMap(index);
      setMapIndex(index);
      savePreferences({ mapTitle: map.title });
    },
    autoRecording,
    onAutoRecordingChange: (value) => {
      roulette.setAutoRecording(value);
      setAutoRecording(value);
      savePreferences({ autoRecording: value });
    },
    useSkills,
    onSkillsChange: (value) => {
      roulette.setSkillsEnabled(value);
      setUseSkills(value);
      savePreferences({ skills: value });
    },
    winnerSettings: {
      winnerType,
      rank,
      rangeStart,
      rangeEnd,
      onSelect: handleWinnerType,
      onRankChange: (value) => {
        setRank(value);
        setWinnerType('custom');
        if (value !== '')
          savePreferences({ winner: normalizeWinnerPreferences('custom', value, rangeStart, rangeEnd) });
      },
      onRangeChange: handleRangeChange,
      onRangeBlur: handleRangeBlur,
    },
  };
  const environmentSettings: SettingsPanelProps['environmentSettings'] = {
    disabled: false,
    renderScale,
    onRenderScaleChange: (value) => {
      writeLocalStorage(RENDER_SCALE_STORAGE_KEY, String(value));
      roulette.setRenderScale(value);
      setRenderScale(value);
    },
    notifications,
    onNotificationsChange: (enabled) => {
      setNotifications(enabled);
      savePreferences({ notifications: enabled });
      broadcast?.setNotifications(enabled);
    },
    darkMode,
    onDarkModeChange: (value) => {
      roulette.setTheme(value ? 'dark' : 'light');
      document.documentElement.classList.toggle('light', !value);
      setDarkMode(value);
      savePreferences({ theme: value ? 'dark' : 'light' });
    },
  };

  return { applyWinnerSetting, generalSettings, environmentSettings, showPhotos, changeShowPhotos, notifications };
}
