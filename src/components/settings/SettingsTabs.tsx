import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { translate } from '../../localization';

export type SettingsTabDefinition = {
  id: string;
  label: ReactNode;
  content: ReactNode;
  data?: Record<`data-${string}`, string>;
};

export type SettingsTabsProps = {
  tabs: readonly SettingsTabDefinition[];
  id?: string;
  defaultTabId?: string;
  label?: string;
  listClassName?: string;
  onTabChange?: (id: string) => void;
};

export function SettingsTabs({
  tabs,
  id = 'settings-tabs',
  defaultTabId,
  label = 'Settings sections',
  listClassName,
  onTabChange,
}: SettingsTabsProps) {
  const firstTabId = tabs[0]?.id ?? '';
  const [activeTabId, setActiveTabId] = useState(defaultTabId ?? firstTabId);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  useEffect(() => {
    if (!tabs.some((tab) => tab.id === activeTabId)) setActiveTabId(firstTabId);
  }, [activeTabId, firstTabId, tabs]);

  // Update panel subscriptions before a newly visible tab can receive input.
  useLayoutEffect(() => {
    if (activeTabId) onTabChange?.(activeTabId);
  }, [activeTabId, onTabChange]);

  if (!activeTab) return null;

  const focusTab = (index: number) => {
    const tab = tabs[index];
    if (!tab) return;
    setActiveTabId(tab.id);
    window.requestAnimationFrame(() => {
      document.getElementById(`${id}-tab-${tab.id}`)?.focus();
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (tabs.length < 2) return;
    const currentIndex = tabs.findIndex((tab) => tab.id === activeTabId);
    if (currentIndex < 0) return;

    let nextIndex: number | null = null;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    focusTab(nextIndex);
  };

  const panelId = `${id}-panel`;

  return (
    <div className="settings-tabs" id={id}>
      <div
        className={['settings-tab-list', listClassName].filter(Boolean).join(' ')}
        role="tablist"
        aria-label={translate(label)}
      >
        {tabs.map((tab) => {
          const selected = tab.id === activeTab.id;
          return (
            <button
              key={tab.id}
              {...tab.data}
              id={`${id}-tab-${tab.id}`}
              type="button"
              className={`settings-tab${selected ? ' active' : ''}`}
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTabId(tab.id)}
              onKeyDown={handleKeyDown}
            >
              <span>{typeof tab.label === 'string' ? translate(tab.label) : tab.label}</span>
            </button>
          );
        })}
      </div>
      <div
        key={activeTab.id}
        className="settings-tab-panel"
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${activeTab.id}`}
      >
        {activeTab.content}
      </div>
    </div>
  );
}
