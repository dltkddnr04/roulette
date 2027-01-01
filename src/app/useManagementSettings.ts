import { useLayoutEffect, useMemo, useState } from 'react';
import type { BrandingSettingsProps } from '../components/settings/BrandingSettings';
import type { FairnessSettingsProps } from '../components/settings/FairnessSettings';
import type { FairnessState } from '../fairness';
import { translate } from '../localization';
import type { Roulette } from '../roulette';
import type { SponsorState } from '../sponsorStore';
import { PanelReader } from './panelReader';

export function useManagementSettings(roulette: Roulette, guestMode: boolean, showToast: (message: string) => void) {
  const [sponsorState, setSponsorState] = useState<SponsorState | null>(null);
  const [fairnessState, setFairnessState] = useState<FairnessState | null>(null);
  const [tab, handleSettingsTab] = useState('general');

  const sponsors = useMemo(
    () =>
      new PanelReader(
        () => roulette.getSponsorState(),
        setSponsorState,
        (error) => console.warn('Sponsor controls unavailable', error)
      ),
    [roulette]
  );
  const fairness = useMemo(
    () =>
      new PanelReader(
        () => roulette.getFairnessState({ deferDrawDetails: true }),
        setFairnessState,
        (error) => console.warn('Fairness controls unavailable', error)
      ),
    [roulette]
  );

  useLayoutEffect(() => {
    if (guestMode || tab !== 'fairness') setFairnessState(null);
    if (guestMode) return;
    if (tab === 'fairness') void fairness.open();
    if (tab === 'branding') void sponsors.open();
    return () => {
      fairness.close();
      sponsors.close();
    };
  }, [guestMode, tab, fairness, sponsors]);

  const handleSponsorUpload: BrandingSettingsProps['onUpload'] = async (event) => {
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
    await sponsors.refresh();
  };

  const handleSponsorSelect = async (assetId: string | null) => {
    try {
      await roulette.selectSponsorAsset(assetId);
      await sponsors.refresh();
    } catch (error) {
      console.warn('Sponsor selection failed', error);
    }
  };

  const handleSponsorEnabled = async (enabled: boolean) => {
    try {
      await roulette.setSponsorsEnabled(enabled);
      await sponsors.refresh();
    } catch (error) {
      console.warn('Sponsor setting failed', error);
      await sponsors.refresh();
    }
  };

  const handleSponsorDelete = async () => {
    const assetId = sponsorState?.selectedAssetId;
    if (!assetId) return;
    try {
      await roulette.deleteSponsorAsset(assetId);
      await sponsors.refresh();
    } catch (error) {
      console.warn('Sponsor deletion failed', error);
    }
  };

  const brandingSettings: BrandingSettingsProps = {
    state: sponsorState,
    onUpload: handleSponsorUpload,
    onSelect: handleSponsorSelect,
    onEnabled: handleSponsorEnabled,
    onDelete: handleSponsorDelete,
  };

  // Always reconcile after a write. An IndexedDB failure may be reported
  // after a different tab has already committed a newer profile revision.
  async function updateFairness(fallback: string, change: () => Promise<unknown>) {
    try {
      await change();
    } catch (error) {
      showToast(error instanceof Error ? error.message : fallback);
    } finally {
      await fairness.refresh();
    }
  }

  const profile = fairnessState?.profiles.find((candidate) => candidate.id === fairnessState.activeProfileId);
  const fairnessSettings: FairnessSettingsProps = {
    state: fairnessState,
    onEnabled: (enabled) => void updateFairness('Fairness is unavailable', () => roulette.setFairnessEnabled(enabled)),
    onModeChange: (mode) =>
      void updateFairness('Fairness mode could not be changed', () => roulette.setFairnessMode(mode)),
    onProfileSelect: (id) =>
      void updateFairness('Fairness profile could not be selected', () => roulette.selectFairnessProfile(id)),
    onProfileCreate: () => {
      const name = window.prompt(translate('New fairness profile name'), translate('New profile'));
      if (name === null) return;
      void updateFairness('Fairness profile could not be created', async () => {
        const created = await roulette.createFairnessProfile(name);
        await roulette.selectFairnessProfile(created.id);
      });
    },
    onProfileRename: () => {
      if (!profile) return;
      const name = window.prompt(translate('Rename fairness profile'), profile.name);
      if (name === null) return;
      void updateFairness('Fairness profile could not be renamed', () =>
        roulette.renameFairnessProfile(profile.id, name)
      );
    },
    onProfileDuplicate: () => {
      if (!profile) return;
      const name = window.prompt(translate('Duplicate fairness profile'), `${profile.name} copy`);
      if (name === null) return;
      void updateFairness('Fairness profile could not be duplicated', async () => {
        const duplicate = await roulette.duplicateFairnessProfile(profile.id, name);
        await roulette.selectFairnessProfile(duplicate.id);
      });
    },
    onAddParticipant: (name) =>
      void updateFairness('Participant could not be added', () => roulette.addFairnessParticipant(name)),
    onRename: (id, currentName) => {
      const next = window.prompt(translate('Rename fairness participant'), currentName);
      if (next === null) return;
      void updateFairness('Participant could not be renamed', () => roulette.renameFairParticipant(id, next));
    },
    onExcluded: (id, excluded) =>
      void updateFairness('Participant exclusion could not be changed', () =>
        roulette.setFairnessParticipantExcluded(id, excluded)
      ),
    onActive: (id, active) =>
      void updateFairness('Participant activity could not be changed', () =>
        roulette.setFairnessParticipantActive(id, active)
      ),
    onNewEpoch: () =>
      void updateFairness('Fairness epoch could not be started', () => roulette.startNewFairnessEpoch()),
    onVoid: (drawId) => {
      if (!window.confirm(translate('Void this fairness draw?'))) return;
      void updateFairness('Fairness draw could not be voided', () => roulette.voidFairnessDraw(drawId));
    },
    onExport: async () => {
      try {
        const data = await roulette.exportFairnessData();
        const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        try {
          const anchor = document.createElement('a');
          anchor.href = objectUrl;
          anchor.download = 'marble-roulette-fairness.json';
          anchor.click();
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        }
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Fairness data could not be exported');
      }
    },
    onImport: (file) => {
      if (!window.confirm(translate('Import this fairness data as a new profile?'))) return;
      void updateFairness('Fairness data could not be imported', async () =>
        roulette.importFairnessData(await file.text())
      );
    },
    onDelete: () => {
      if (!window.confirm(translate('Delete fairness history for this profile?'))) return;
      void updateFairness('Fairness history could not be deleted', () => roulette.deleteFairnessData());
    },
  };
  return { brandingSettings, fairnessSettings, refreshFairness: fairness.refresh, handleSettingsTab };
}
