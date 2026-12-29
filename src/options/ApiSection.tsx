// Settings → API: tasks from other programs, through the local bridge (bridge/). The worker keeps the connection; this
// page sets where it goes and what the tasks may do, and shows how it stands.
import { useState } from 'react';
import {
  BRIDGE_PORT,
  bridgeStatusStorage,
  bridgeStorage,
  DEFAULT_BRIDGE,
  portFromText,
  type BridgeSettings,
} from '@src/store/bridge';
import { AutoNotice } from '@src/ui/auto-notice';
import { Button, Input, Switch } from '@src/ui/components';
import { useStorage } from '@src/ui/hooks';
import { t } from '@src/ui/i18n';
import { ModeMenu } from '@src/ui/mode-menu';
import { SettingsCard, SettingsRow } from './SettingsCard';

const set = (patch: Partial<BridgeSettings>) => void bridgeStorage.set(s => ({ ...s, ...patch }));

/** A text field saved with a button, so the worker does not try each letter typed. */
function SavedField({
  label,
  value,
  type,
  className,
  parse,
  onSave,
  'aria-describedby': describedBy,
}: {
  label: string;
  value: string;
  type: 'text' | 'password';
  className: string;
  /** The value to save, or undefined when what is typed cannot be saved. */
  parse: (text: string) => string | undefined;
  onSave: (value: string) => void;
  'aria-describedby'?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const next = draft === null ? undefined : parse(draft);
  const changed = next !== undefined && next !== value;
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={e => {
        e.preventDefault();
        if (!changed) return;
        onSave(next);
        setDraft(null);
      }}>
      <Input
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={draft !== null && next === undefined}
        type={type}
        autoComplete="off"
        spellCheck={false}
        className={className}
        value={draft ?? value}
        onChange={e => setDraft(e.target.value)}
      />
      <Button type="submit" disabled={!changed}>
        {t('common.save')}
      </Button>
    </form>
  );
}

export function ApiSection() {
  const settings = useStorage(bridgeStorage, DEFAULT_BRIDGE);
  const status = useStorage(bridgeStatusStorage, 'off');
  const shown = !settings.enabled ? 'off' : !settings.token ? 'token' : status === 'off' ? 'connecting' : status;
  return (
    <div className="flex flex-col gap-6">
      <h2 className="sr-only">{t('settings.nav.api')}</h2>
      <SettingsCard title={t('api.title')} description={t('api.description')} className="flex flex-col gap-6">
        <SettingsRow label={t('api.enable')} description={t('api.enableHint')}>
          <Switch aria-label={t('api.enable')} checked={settings.enabled} onChange={enabled => set({ enabled })} />
        </SettingsRow>
        <p
          role="status"
          data-status={shown}
          className={`text-sm ${shown === 'connected' ? 'text-emerald-700 dark:text-emerald-300' : shown === 'refused' || shown === 'busy' ? 'text-red-700 dark:text-red-300' : 'text-nb-muted'}`}>
          {t(`api.status.${shown}`)}
        </p>
        <SettingsRow label={t('api.token')} description={t('api.tokenHint')}>
          <SavedField
            label={t('api.token')}
            type="password"
            className="w-48"
            value={settings.token}
            parse={text => text.trim()}
            onSave={token => set({ token })}
          />
        </SettingsRow>
        <SettingsRow label={t('api.port')} description={t('api.portHint', { port: BRIDGE_PORT })}>
          <SavedField
            label={t('api.port')}
            type="text"
            className="w-24"
            value={String(settings.port)}
            parse={text => portFromText(text)?.toString()}
            onSave={port => set({ port: Number(port) })}
          />
        </SettingsRow>
      </SettingsCard>
      <SettingsCard title={t('api.rules')} className="flex flex-col gap-6">
        <SettingsRow label={t('api.mode')} description={t('api.modeHint')}>
          <ModeMenu size="large" label={t('api.mode')} mode={settings.mode} onMode={mode => set({ mode })} />
        </SettingsRow>
        {settings.mode === 'auto' ? <AutoNotice dismissible={false} /> : null}
        <SettingsRow label={t('api.closeTabs')} description={t('api.closeTabsHint')}>
          <Switch
            aria-label={t('api.closeTabs')}
            checked={settings.closeTabs}
            onChange={closeTabs => set({ closeTabs })}
          />
        </SettingsRow>
      </SettingsCard>
    </div>
  );
}
