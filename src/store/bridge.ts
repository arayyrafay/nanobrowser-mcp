// The connection to the local bridge (bridge/), through which other programs on this computer give the agent tasks. The
// token sits under a key of its own, as the API keys do: it is never exported and never logged.
import { createStorage } from './storage';
import type { PermissionMode } from './types';

export interface BridgeSettings {
  enabled: boolean;
  /** The bridge's port on 127.0.0.1; the extension connects to no other address. */
  port: number;
  token: string;
  /** The mode of tasks from other programs. Only the user sets it: no program can ask for another. */
  mode: PermissionMode;
  /** Close the tabs a task opened once it succeeds. */
  closeTabs: boolean;
}

export const BRIDGE_PORT = 8798;

export const DEFAULT_BRIDGE: BridgeSettings = {
  enabled: false,
  port: BRIDGE_PORT,
  token: '',
  mode: 'ask',
  closeTabs: false,
};

export const BRIDGE_KEY = 'nb.bridge';
/** Names this browser profile to the bridge, which takes one browser at a time. */
export const BRIDGE_ID_KEY = 'nb.bridgeId';

export const bridgeStorage = createStorage<BridgeSettings>(BRIDGE_KEY, DEFAULT_BRIDGE, {
  liveUpdate: true,
  merge: stored => ({ ...DEFAULT_BRIDGE, ...(stored && typeof stored === 'object' ? stored : {}) }),
});

/** `refused`: the bridge did not take the token. `busy`: another browser is connected to it. */
export type BridgeStatus = 'off' | 'connecting' | 'connected' | 'refused' | 'busy';

/** Written by the worker, shown in Settings. */
export const bridgeStatusStorage = createStorage<BridgeStatus>('nb.bridgeStatus', 'off', {
  area: 'session',
  liveUpdate: true,
});

/** A port typed in Settings, or undefined for anything that is not one. */
export function portFromText(text: string): number | undefined {
  const n = /^\d{1,5}$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return n >= 1024 && n <= 65535 ? n : undefined;
}
