/**
 * Jev feature settings (the live half of the Jev gate) — shared by the REST
 * settings route and the MCP settings tools.
 *
 * Two layers decide whether a Jev-backed feature runs, and they answer different
 * questions (see CLAUDE.md "Configuration conventions"):
 *
 *   - `jev.*` in the config file — *may* the daemon call out at all, and with
 *     which credential. Install-time, restart-required, holds a secret.
 *   - these flags, in the DB `settings` table — *should* this particular feature
 *     use it. Live, operator-facing, toggled from the UI.
 *
 * Both must be true; `isJevAvailable` in `jev-client.ts` is the single place that
 * ANDs them together. Keeping them separate means an operator can turn a feature
 * off instantly without touching a provisioned credential or restarting.
 */

import { Dependencies } from '../types';
import {
  getJevProfileAdvisor,
  setJevProfileAdvisor,
  getJevPostmortem,
  setJevPostmortem,
} from './feature-flags';
import { ServiceError } from './service-error';
import { getJevUsage, JevUsageStats } from './jev-client';

export interface JevSettings {
  jevProfileAdvisor: boolean;
  jevPostmortem: boolean;
  /** Whether the config-file layer permits outbound calls at all (read-only
   *  here — it is restart-required and lives in the config file). Lets the UI
   *  explain why a flag it just enabled still isn't doing anything. */
  jevConfigured: boolean;
  /** Process-lifetime spend counters. The operator is paying for these features,
   *  so the cost has to be visible somewhere they already look. */
  jevUsage: JevUsageStats;
}

export async function getJevSettings(deps: Dependencies): Promise<JevSettings> {
  return {
    jevProfileAdvisor: await getJevProfileAdvisor(deps.database),
    jevPostmortem: await getJevPostmortem(deps.database),
    jevConfigured:
      deps.runtimeConfig?.jev?.enabled === true && !!deps.runtimeConfig?.jev?.apiKey,
    jevUsage: getJevUsage(),
  };
}

/**
 * Apply a partial change. Unknown keys are ignored (the caller merges this with
 * other settings services over one request body). Returns effective settings.
 */
export async function applyJevSettings(
  deps: Dependencies,
  patch: { jevProfileAdvisor?: unknown; jevPostmortem?: unknown },
): Promise<JevSettings> {
  const { jevProfileAdvisor, jevPostmortem } = patch;
  if (jevProfileAdvisor !== undefined && typeof jevProfileAdvisor !== 'boolean') {
    throw new ServiceError('jevProfileAdvisor must be a boolean', 400);
  }
  if (jevPostmortem !== undefined && typeof jevPostmortem !== 'boolean') {
    throw new ServiceError('jevPostmortem must be a boolean', 400);
  }

  if (jevProfileAdvisor !== undefined) {
    await setJevProfileAdvisor(deps.database, jevProfileAdvisor);
  }
  if (jevPostmortem !== undefined) {
    await setJevPostmortem(deps.database, jevPostmortem);
  }
  return getJevSettings(deps);
}
