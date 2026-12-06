/**
 * USB keyboard capture settings (the live half) — shared by the REST settings
 * route and the MCP tools.
 *
 * Two layers, per CLAUDE.md "Configuration conventions":
 *   - `keyboard.*` in the config file — install-time defaults, restart-required.
 *   - `keyboardCaptureEnabled` / `keyboardCaptureDevice` in the DB — live
 *     operator overrides; `null` means "inherit the file default".
 *
 * Applying a change calls `keyboardCapture.reconfigure()`, so it takes effect
 * immediately (open / close / switch device) without a restart.
 */

import { Dependencies } from '../types';
import {
  getKeyboardCaptureEnabled,
  setKeyboardCaptureEnabled,
  getKeyboardCaptureDevice,
  setKeyboardCaptureDevice,
} from './feature-flags';
import { ServiceError } from './service-error';
import {
  isValidDeviceSetting,
  listKeyboardDevices,
  KeyboardCaptureStatus,
  KeyboardDevice,
} from './keyboard-capture';

export interface KeyboardSettings {
  /** Live override of `keyboard.enabled`; null = inherit the file default. */
  keyboardCaptureEnabled: boolean | null;
  /** Live override of `keyboard.device`; null = inherit the file default. */
  keyboardCaptureDevice: string | null;
  /** Read-only: the install-time defaults from the config file. */
  keyboardDefaults: { enabled: boolean; device: string };
  /** Read-only: keyboards currently present under /dev/input/by-id. */
  keyboardDevices: KeyboardDevice[];
  /** Read-only: live capture status (null when the service isn't running). */
  keyboardStatus: KeyboardCaptureStatus | null;
}

export async function getKeyboardSettings(deps: Dependencies): Promise<KeyboardSettings> {
  const file = (deps.runtimeConfig?.keyboard ?? {}) as { enabled?: boolean; device?: string };
  return {
    keyboardCaptureEnabled: await getKeyboardCaptureEnabled(deps.database),
    keyboardCaptureDevice: await getKeyboardCaptureDevice(deps.database),
    keyboardDefaults: { enabled: file.enabled === true, device: file.device ?? 'auto' },
    keyboardDevices: deps.keyboardCapture?.listDevices() ?? listKeyboardDevices(),
    keyboardStatus: deps.keyboardCapture?.getStatus() ?? null,
  };
}

/**
 * Apply a partial change. Unknown keys are ignored (the caller merges this with
 * other settings services over one request body). Validates everything before
 * writing anything. Returns effective settings.
 */
export async function applyKeyboardSettings(
  deps: Dependencies,
  patch: { keyboardCaptureEnabled?: unknown; keyboardCaptureDevice?: unknown },
): Promise<KeyboardSettings> {
  const { keyboardCaptureEnabled, keyboardCaptureDevice } = patch;
  validateKeyboardPatch(patch);

  let changed = false;
  if (keyboardCaptureEnabled !== undefined) {
    await setKeyboardCaptureEnabled(deps.database, keyboardCaptureEnabled as boolean | null);
    changed = true;
  }
  if (keyboardCaptureDevice !== undefined) {
    await setKeyboardCaptureDevice(deps.database, keyboardCaptureDevice as string | null);
    changed = true;
  }
  if (changed) await deps.keyboardCapture?.reconfigure();
  return getKeyboardSettings(deps);
}

/** Throws a 400 ServiceError for a malformed patch; writes nothing. */
export function validateKeyboardPatch(patch: {
  keyboardCaptureEnabled?: unknown;
  keyboardCaptureDevice?: unknown;
}): void {
  const { keyboardCaptureEnabled: en, keyboardCaptureDevice: dev } = patch;
  if (en !== undefined && en !== null && typeof en !== 'boolean') {
    throw new ServiceError('keyboardCaptureEnabled must be a boolean or null', 400);
  }
  if (dev !== undefined && dev !== null) {
    if (typeof dev !== 'string' || !isValidDeviceSetting(dev)) {
      throw new ServiceError(
        "keyboardCaptureDevice must be 'auto', a path under /dev/input/, or null",
        400,
      );
    }
  }
}
