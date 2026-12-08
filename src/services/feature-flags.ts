/**
 * Operator-facing runtime feature flags, stored in the DB settings table (not
 * the config file) so they apply live and are managed from the UI. See
 * CLAUDE.md "Configuration conventions".
 */

import { Database } from '../database';
import { TerminalType, isTerminalType } from './terminal-dialect';

/** Gates the multi-client disk-serving capability (concurrent clients +
 *  per-client copy-on-write "splinter" images). Default OFF: the server
 *  behaves exactly as a single-client server until an operator enables it. */
export const MULTI_CLIENT_SERVING_KEY = 'multiClientServing';

export async function getMultiClientServing(db: Database): Promise<boolean> {
  return (await db.getSetting(MULTI_CLIENT_SERVING_KEY)) === 'true';
}

export async function setMultiClientServing(db: Database, enabled: boolean): Promise<void> {
  await db.setSetting(MULTI_CLIENT_SERVING_KEY, enabled ? 'true' : 'false');
}

/** Which client writes the base image directly (others splinter). A clientId,
 *  or 'serial' (the physical device, default), or 'none' (all splinter). */
export const WRITE_MASTER_KEY = 'writeMaster';

export async function getWriteMaster(db: Database): Promise<string> {
  return (await db.getSetting(WRITE_MASTER_KEY)) ?? 'serial';
}

export async function setWriteMaster(db: Database, value: string): Promise<void> {
  await db.setSetting(WRITE_MASTER_KEY, value);
}

/** Gates the Jev-backed advisory on machine-profile validation ("valid, but will
 *  it boot?"). Default OFF. Independent of `jev.enabled` in the config file: the
 *  config section says the daemon *may* call out and holds the credential, this
 *  flag says this particular feature *should*. Both must be true. */
export const JEV_PROFILE_ADVISOR_KEY = 'jevProfileAdvisor';

export async function getJevProfileAdvisor(db: Database): Promise<boolean> {
  return (await db.getSetting(JEV_PROFILE_ADVISOR_KEY)) === 'true';
}

export async function setJevProfileAdvisor(db: Database, enabled: boolean): Promise<void> {
  await db.setSetting(JEV_PROFILE_ADVISOR_KEY, enabled ? 'true' : 'false');
}

/** Gates the Jev-backed session postmortem (classify what happened from an
 *  instance's console transcript when it stops). Default OFF. */
export const JEV_POSTMORTEM_KEY = 'jevPostmortem';

export async function getJevPostmortem(db: Database): Promise<boolean> {
  return (await db.getSetting(JEV_POSTMORTEM_KEY)) === 'true';
}

export async function setJevPostmortem(db: Database, enabled: boolean): Promise<void> {
  await db.setSetting(JEV_POSTMORTEM_KEY, enabled ? 'true' : 'false');
}

/** Live override of the config file's `keyboard.enabled` (USB keyboard →
 *  serial terminal). Unset (null) means "inherit the install-time default". */
export const KEYBOARD_CAPTURE_ENABLED_KEY = 'keyboardCaptureEnabled';

export async function getKeyboardCaptureEnabled(db: Pick<Database, 'getSetting'>): Promise<boolean | null> {
  const v = await db.getSetting(KEYBOARD_CAPTURE_ENABLED_KEY);
  return v === 'true' ? true : v === 'false' ? false : null;
}

export async function setKeyboardCaptureEnabled(
  db: Pick<Database, 'setSetting'>,
  enabled: boolean | null,
): Promise<void> {
  await db.setSetting(KEYBOARD_CAPTURE_ENABLED_KEY, enabled === null ? '' : enabled ? 'true' : 'false');
}

/** Live override of the config file's `keyboard.device` ('auto' or a path under
 *  /dev/input/). Unset/empty means "inherit the install-time default". */
export const KEYBOARD_CAPTURE_DEVICE_KEY = 'keyboardCaptureDevice';

export async function getKeyboardCaptureDevice(db: Pick<Database, 'getSetting'>): Promise<string | null> {
  const v = await db.getSetting(KEYBOARD_CAPTURE_DEVICE_KEY);
  return v ? v : null;
}

export async function setKeyboardCaptureDevice(
  db: Pick<Database, 'setSetting'>,
  device: string | null,
): Promise<void> {
  await db.setSetting(KEYBOARD_CAPTURE_DEVICE_KEY, device ?? '');
}

/** Live override of the config file's `terminalType`: the dialect the hardware
 *  serial terminal speaks (vt102 | vt52 | adm3a). Unset means "inherit the
 *  install-time default". Virtual instances take theirs from the profile. */
export const TERMINAL_TYPE_KEY = 'terminalType';

export async function getTerminalTypeOverride(db: Pick<Database, 'getSetting'>): Promise<TerminalType | null> {
  const v = await db.getSetting(TERMINAL_TYPE_KEY);
  return isTerminalType(v) ? v : null;
}

export async function setTerminalTypeOverride(
  db: Pick<Database, 'setSetting'>,
  type: TerminalType | null,
): Promise<void> {
  await db.setSetting(TERMINAL_TYPE_KEY, type ?? '');
}
