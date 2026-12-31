import { Router, Request, Response } from 'express';
import { Dependencies } from '../types';
import { safeErrorMessage } from '../utils/safe-path';
import { getMultiClientSettings, applyMultiClientSettings } from '../services/multi-client-settings';
import { getJevSettings, applyJevSettings } from '../services/jev-settings';
import {
  getKeyboardSettings,
  applyKeyboardSettings,
  validateKeyboardPatch,
} from '../services/keyboard-settings';
import {
  getTerminalSettings,
  applyTerminalSettings,
  validateTerminalPatch,
} from '../services/terminal-settings';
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
   *                 keyboardCaptureEnabled:
   *                   type: boolean
   *                   nullable: true
   *                   description: Live override of the config file's `keyboard.enabled` (USB keyboard → terminal serial port). null = inherit the file default.
   *                 keyboardCaptureDevice:
   *                   type: string
   *                   nullable: true
   *                   description: Live override of `keyboard.device` — 'auto' or a path under /dev/input/. null = inherit the file default.
   *                 keyboardDefaults:
   *                   type: object
   *                   readOnly: true
   *                   description: Install-time defaults from the config file's `keyboard` section.
   *                   properties:
   *                     enabled: { type: boolean }
   *                     device: { type: string }
   *                 keyboardDevices:
   *                   type: array
   *                   readOnly: true
   *                   description: Keyboards currently present under /dev/input/by-id.
   *                   items:
   *                     type: object
   *                     properties:
   *                       name: { type: string }
   *                       path: { type: string }
   *                 keyboardStatus:
   *                   type: object
   *                   nullable: true
   *                   readOnly: true
   *                   description: Live capture status (state disabled|waiting|capturing|error, grabbed, keysSent, keysDropped, lastError). Also pushed over socket.io as `keyboard:status`.
   *                 terminalType:
   *                   type: string
   *                   enum: [vt102, vt52, adm3a]
   *                   nullable: true
   *                   description: Live override of the dialect the hardware serial terminal speaks (screen rendering, arrow keys, USB keyboard). null = inherit the config file's `terminalType`. Virtual instances take theirs from the machine profile.
   *                 terminalTypeDefault:
   *                   type: string
   *                   enum: [vt102, vt52, adm3a]
   *                   readOnly: true
   *                   description: Install-time default from the config file's terminal section (vt102 when unset).
   *                 terminalTypeEffective:
   *                   type: string
   *                   enum: [vt102, vt52, adm3a]
   *                   readOnly: true
   *                   description: What the serial terminal speaks right now.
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
   *               keyboardCaptureEnabled:
   *                 type: boolean
   *                 nullable: true
   *               keyboardCaptureDevice:
   *                 type: string
   *                 nullable: true
   *               terminalType:
   *                 type: string
   *                 enum: [vt102, vt52, adm3a]
   *                 nullable: true
   *     responses:
   *       200:
   *         description: Updated settings
   *       400:
   *         description: Invalid payload
   */
  router.get('/api/settings', async (_req: Request, res: Response): Promise<void> => {
    try {
      res.json({
        ...(await getMultiClientSettings(deps)),
        ...(await getJevSettings(deps)),
        ...(await getKeyboardSettings(deps)),
        ...(await getTerminalSettings(deps)),
      });
    } catch (error) {
      res.status(500).json({ error: safeErrorMessage(error) });
    }
  });

  router.put('/api/settings', async (req: Request, res: Response): Promise<void> => {
    try {
      const body = req.body ?? {};
      // Validate the keyboard and terminal halves up front so a bad value can't leave the
      // other settings applied and the request reported as failed.
      validateKeyboardPatch(body);
      validateTerminalPatch(body);
      const result = await applyMultiClientSettings(deps, body);
      const jev = await applyJevSettings(deps, body);
      const keyboard = await applyKeyboardSettings(deps, body);
      const terminal = await applyTerminalSettings(deps, body);
      res.json({ success: true, ...result, ...jev, ...keyboard, ...terminal });
    } catch (error) {
      if (error instanceof ServiceError) {
        res.status(error.statusCode).json({ error: error.message, ...(error.details ?? {}) });
        return;
      }
      res.status(500).json({ error: safeErrorMessage(error) });
    }
  });
}
