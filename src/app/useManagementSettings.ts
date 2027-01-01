import type { ChangeEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FairnessState } from '../fairness';
import { translate } from '../localization';
import type { Roulette } from '../roulette';
import type { SponsorState } from '../sponsorStore';
import { useStableEvent } from './useStableEvent';

export function useManagementSettings(roulette: Roulette, guestMode: boolean, showToast: (message: string) => void) {
  const [sponsorState, setSponsorState] = useState<SponsorState | null>(null);
  const [fairnessState, setFairnessState] = useState<FairnessState | null>(null);
  const mounted = useRef(false);
  const sponsorRefresh = useRef(0);
  const refreshSponsors = useStableEvent(async () => {
    if (!mounted.current) return;
    const request = ++sponsorRefresh.current;
    try {
      const next = await roulette.getSponsorState();
      if (mounted.current && request === sponsorRefresh.current) setSponsorState(next);
    } catch (error) {
      console.warn('Sponsor controls unavailable', error);
    }
  });

  const settingsTab = useRef('general');
  const fairnessRefresh = useRef(0);
  const refreshFairness = useStableEvent(async () => {
    if (!mounted.current || guestMode || settingsTab.current !== 'fairness') return;
    const request = ++fairnessRefresh.current;
    try {
      const next = await roulette.getFairnessState({ deferDrawDetails: true });
      if (request === fairnessRefresh.current) setFairnessState(next);
    } catch (error) {
      console.warn('Fairness controls unavailable', error);
    }
  });

  // A full history snapshot can include many rounds and member lists.
  // Only the open settings tab needs a UI copy of this data.
  const handleSettingsTab = useCallback(
    (id: string) => {
      settingsTab.current = id;
      if (id === 'fairness') {
        void refreshFairness();
      } else {
        fairnessRefresh.current++;
        setFairnessState(null);
      }
      if (id === 'branding') void refreshSponsors();
    },
    [refreshFairness, refreshSponsors]
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      fairnessRefresh.current++;
      sponsorRefresh.current++;
    };
  }, []);

  useEffect(() => {
    if (guestMode) setFairnessState(null);
    return () => {
      fairnessRefresh.current++;
    };
  }, [guestMode]);

  const handleSponsorUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.currentTarget.files ? Array.from(event.currentTarget.files) : [];
    event.currentTarget.value = '';
    for (const file of files) {
      try {
        await roulette.addSponsorAsset(file);
      } catch (error) {
        console.warn('Sponsor upload failed', error);
        showToast('Unable to save sponsor image');
      }
    }
    await refreshSponsors();
  };

  const handleSponsorSelect = async (assetId: string | null) => {
    try {
      await roulette.selectSponsorAsset(assetId);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor selection failed', error);
    }
  };

  const handleSponsorEnabled = async (enabled: boolean) => {
    try {
      await roulette.setSponsorsEnabled(enabled);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor setting failed', error);
      await refreshSponsors();
    }
  };

  const handleSponsorDelete = async () => {
    const assetId = sponsorState?.selectedAssetId;
    if (!assetId) return;
    try {
      await roulette.deleteSponsorAsset(assetId);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor deletion failed', error);
    }
  };

  const handleFairnessEnabled = async (enabled: boolean) => {
    try {
      await roulette.setFairnessEnabled(enabled);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness is unavailable');
      await refreshFairness();
    }
  };

  const handleFairnessMode = async (mode: FairnessState['mode']) => {
    try {
      await roulette.setFairnessMode(mode);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness mode could not be changed');
    }
  };

  const handleFairnessProfileSelect = async (profileId: string) => {
    try {
      await roulette.selectFairnessProfile(profileId);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be selected');
      await refreshFairness();
    }
  };

  const handleFairnessProfileCreate = async () => {
    const name = window.prompt(translate('New fairness profile name'), translate('New profile'));
    if (name === null) return;
    try {
      const profile = await roulette.createFairnessProfile(name);
      await roulette.selectFairnessProfile(profile.id);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be created');
    }
  };

  const handleFairnessProfileRename = async () => {
    const profile = fairnessState?.profiles.find((candidate) => candidate.id === fairnessState.activeProfileId);
    if (!profile) return;
    const name = window.prompt(translate('Rename fairness profile'), profile.name);
    if (name === null) return;
    try {
      await roulette.renameFairnessProfile(profile.id, name);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be renamed');
    }
  };

  const handleFairnessProfileDuplicate = async () => {
    const profile = fairnessState?.profiles.find((candidate) => candidate.id === fairnessState.activeProfileId);
    if (!profile) return;
    const name = window.prompt(translate('Duplicate fairness profile'), `${profile.name} copy`);
    if (name === null) return;
    try {
      const duplicate = await roulette.duplicateFairnessProfile(profile.id, name);
      await roulette.selectFairnessProfile(duplicate.id);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be duplicated');
    }
  };

  const handleFairnessAddParticipant = async (name: string) => {
    try {
      await roulette.addFairnessParticipant(name);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant could not be added');
    }
  };

  const handleFairnessRename = async (participantId: string, currentName: string) => {
    const nextName = window.prompt(translate('Rename fairness participant'), currentName);
    if (nextName === null) return;
    try {
      await roulette.renameFairParticipant(participantId, nextName);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant could not be renamed');
    }
  };

  const handleFairnessExcluded = async (participantId: string, excluded: boolean) => {
    try {
      await roulette.setFairnessParticipantExcluded(participantId, excluded);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant exclusion could not be changed');
      await refreshFairness();
    }
  };

  const handleFairnessActive = async (participantId: string, active: boolean) => {
    try {
      await roulette.setFairnessParticipantActive(participantId, active);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant activity could not be changed');
      await refreshFairness();
    }
  };

  const handleFairnessNewEpoch = async () => {
    try {
      await roulette.startNewFairnessEpoch();
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness epoch could not be started');
    }
  };

  const handleFairnessVoid = async (drawId: string) => {
    if (!window.confirm(translate('Void this fairness draw?'))) return;
    try {
      await roulette.voidFairnessDraw(drawId);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness draw could not be voided');
    }
  };

  const handleFairnessExport = async () => {
    try {
      const data = await roulette.exportFairnessData();
      const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = 'marble-roulette-fairness.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be exported');
    }
  };

  const handleFairnessImport = async (file: File) => {
    if (!window.confirm(translate('Import this fairness data as a new profile?'))) return;
    try {
      await roulette.importFairnessData(await file.text());
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be imported');
    }
  };

  const handleFairnessDelete = async () => {
    if (!window.confirm(translate('Delete fairness history for this profile?'))) return;
    try {
      await roulette.deleteFairnessData();
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness history could not be deleted');
    }
  };

  return {
    sponsorState,
    fairnessState,
    refreshFairness,
    handleSettingsTab,
    handleSponsorUpload,
    handleSponsorSelect,
    handleSponsorEnabled,
    handleSponsorDelete,
    handleFairnessEnabled,
    handleFairnessMode,
    handleFairnessProfileSelect,
    handleFairnessProfileCreate,
    handleFairnessProfileRename,
    handleFairnessProfileDuplicate,
    handleFairnessAddParticipant,
    handleFairnessRename,
    handleFairnessExcluded,
    handleFairnessActive,
    handleFairnessNewEpoch,
    handleFairnessVoid,
    handleFairnessExport,
    handleFairnessImport,
    handleFairnessDelete,
  };
}
