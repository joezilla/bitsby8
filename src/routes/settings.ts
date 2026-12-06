import { Router, Request, Response } from 'express';
import { Dependencies } from '../types';
import { safeErrorMessage } from '../utils/safe-path';
import { getMultiClientSettings, applyMultiClientSettings } from '../services/multi-client-settings';
import { getJevSettings, applyJevSettings } from '../services/jev-settings';
import { ServiceError } from '../services/service-error';

/**
 * Operator-facing runtime settings stored in the DB (not the config file).
 * These apply live and are managed from the UI.
 */
export function registerSettingsRoutes(router: Router, deps: Dependencies): void {
  /**
   * @openapi
   * /api/settings:
   *   get:
   *     tags: [Settings]
   *     summary: Get runtime feature settings
   *     responses:
   *       200:
   *         description: Current runtime settings
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 multiClientServing:
   *                   type: boolean
   *                   description: Multi-client disk serving (concurrent clients + per-client splinters).
   *                 jevProfileAdvisor:
   *                   type: boolean
   *                   description: Jev-backed advisory on machine-profile validation (boot readiness).
   *                 jevPostmortem:
   *                   type: boolean
   *                   description: Jev-backed session postmortem when an instance stops.
   *                 jevUsage:
   *                   type: object
   *                   readOnly: true
   *                   description: Process-lifetime Jev spend counters (reset by a restart). `requests` counts billable round trips, so a retried call counts more than once.
   *                   properties:
   *                     requests: { type: integer }
   *                     inputTokens: { type: integer }
   *                     outputTokens: { type: integer }
   *                     errors: { type: integer }
   *                     lastStatus: { type: integer, nullable: true }
   *                     lastRequestAt: { type: string, nullable: true, format: date-time }
   *                 jevConfigured:
   *                   type: boolean
   *                   readOnly: true
   *                   description: Whether the config-file `jev` section permits outbound calls (enabled + apiKey set). Restart-required; shown so the UI can explain an enabled flag that is still inert.
   *   put:
   *     tags: [Settings]
   *     summary: Update runtime feature settings
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               multiClientServing:
   *                 type: boolean
   *               jevProfileAdvisor:
   *                 type: boolean
   *               jevPostmortem:
   *                 type: boolean
   *     responses:
   *       200:
   *         description: Updated settings
   *       400:
   *         description: Invalid payload
   */
  router.get('/api/settings', async (_req: Request, res: Response): Promise<void> => {
    try {
      res.json({ ...(await getMultiClientSettings(deps)), ...(await getJevSettings(deps)) });
    } catch (error) {
      res.status(500).json({ error: safeErrorMessage(error) });
    }
  });

  router.put('/api/settings', async (req: Request, res: Response): Promise<void> => {
    try {
      const body = req.body ?? {};
      const result = await applyMultiClientSettings(deps, body);
      const jev = await applyJevSettings(deps, body);
      res.json({ success: true, ...result, ...jev });
    } catch (error) {
      if (error instanceof ServiceError) {
        res.status(error.statusCode).json({ error: error.message, ...(error.details ?? {}) });
        return;
      }
      res.status(500).json({ error: safeErrorMessage(error) });
    }
  });
}
