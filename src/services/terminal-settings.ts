/**
 * Hardware serial terminal dialect — shared by the REST settings route, the
 * MCP tools and the USB keyboard capture.
 *
 * Two layers, per CLAUDE.md "Configuration conventions":
 *   - `terminalType` in the config file's terminal section — install-time default.
 *   - `terminalType` in the DB settings — live operator override; null inherits.
 *
 * A virtual instance's console takes its dialect from its machine profile
 * (`terminalType` on the profile), not from here.
 */

import { Dependencies } from '../types';
import type { Database } from '../database';
import { getTerminalTypeOverride, setTerminalTypeOverride } from './feature-flags';
import { ServiceError } from './service-error';
import { DEFAULT_TERMINAL_TYPE, TerminalType, isTerminalType } from './terminal-dialect';

export interface TerminalSettings {
  /** Live override; null = inherit `terminalTypeDefault`. */
  terminalType: TerminalType | null;
  /** Read-only: the install-time default from the config file (vt102 when unset). */
  terminalTypeDefault: TerminalType;
  /** Read-only: what the serial terminal speaks right now. */
  terminalTypeEffective: TerminalType;
}

/** Structural, so the keyboard capture's narrower deps satisfy it too. */
type Deps = { runtimeConfig: unknown; database: Pick<Database, 'getSetting'> };

function fileDefault(deps: Deps): TerminalType {
  const v = (deps.runtimeConfig as { terminalType?: unknown } | null)?.terminalType;
  return isTerminalType(v) ? v : DEFAULT_TERMINAL_TYPE;
}

/** The dialect the hardware serial terminal speaks right now. */
export async function resolveSerialTerminalType(deps: Deps): Promise<TerminalType> {
  return (await getTerminalTypeOverride(deps.database)) ?? fileDefault(deps);
}

export async function getTerminalSettings(deps: Deps): Promise<TerminalSettings> {
  const override = await getTerminalTypeOverride(deps.database);
  const def = fileDefault(deps);
  return { terminalType: override, terminalTypeDefault: def, terminalTypeEffective: override ?? def };
}

/** Throws a 400 ServiceError for a malformed patch; writes nothing. */
export function validateTerminalPatch(patch: { terminalType?: unknown }): void {
  const t = patch.terminalType;
  if (t !== undefined && t !== null && !isTerminalType(t)) {
    throw new ServiceError("terminalType must be 'vt102', 'vt52', 'adm3a' or null", 400);
  }
}

/**
 * Apply a partial change (unknown keys ignored — the caller merges several
 * settings services over one body). Re-keys the USB keyboard, whose arrow keys
 * are encoded for the serial terminal's dialect.
 */
export async function applyTerminalSettings(
  deps: Dependencies,
  patch: { terminalType?: unknown },
): Promise<TerminalSettings> {
  validateTerminalPatch(patch);
  if (patch.terminalType !== undefined) {
    const before = await resolveSerialTerminalType(deps);
    await setTerminalTypeOverride(deps.database, patch.terminalType as TerminalType | null);
    if ((await resolveSerialTerminalType(deps)) !== before) await deps.keyboardCapture?.reconfigure();
  }
  return getTerminalSettings(deps);
}
