import { Router, Request, Response } from 'express';
import { Dependencies } from '../types';
import { safeErrorMessage } from '../utils/safe-path';
import { ServiceError } from '../services/service-error';
import {
  listMachinePresets,
  listInstanceStatus,
  getInstanceStatus,
  createTransientInstance,
  defineInstance,
  startInstance,
  stopInstance,
  setInstanceSpeed,
  destroyInstance,
  writeInstanceConsole,
  readInstanceConsole,
  listInstanceDisplays,
  listInstanceKeyboards,
  sendInstanceKeys,
  readInstanceFrontPanel,
  instanceFrontPanelAction,
  analyzeInstanceSession,
  getInstanceHardware,
  tagDisksFromInstance,
} from '../services/instance-service';
import {
  snapshotInstance,
  listInstanceSnapshots,
  restoreInstanceSnapshot,
  deleteInstanceSnapshot,
} from '../services/instance-snapshot-service';
import { getLatestPostmortem, listPostmortems } from '../services/jev-postmortem';

function sendError(res: Response, error: unknown): void {
  if (error instanceof ServiceError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  res.status(500).json({ error: safeErrorMessage(error) });
}

export function registerInstanceRoutes(router: Router, deps: Dependencies): void {
  /**
   * @openapi
   * /api/instances/presets:
   *   get:
   *     tags: [Instances]
   *     summary: List built-in machine presets
   *     description: Ready-to-boot S-100 machine presets usable with POST /api/instances/transient.
   *     responses:
   *       200:
   *         description: Array of presets
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 presets:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       id: { type: string }
   *                       name: { type: string }
   *                       description: { type: string }
   */
  router.get('/api/instances/presets', (_req: Request, res: Response): void => {
    try {
      res.json({ presets: listMachinePresets() });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances:
   *   get:
   *     tags: [Instances]
   *     summary: List virtual Machine Instances
   *     responses:
   *       200:
   *         description: Array of instances
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instances:
   *                   type: array
   *                   items:
   *                     $ref: '#/components/schemas/MachineInstance'
   *   post:
   *     tags: [Instances]
   *     summary: Define a persistent Machine Instance (not started)
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/InstanceCreateRequest'
   *     responses:
   *       200:
   *         description: The defined instance
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   */
  router.get('/api/instances', async (_req: Request, res: Response): Promise<void> => {
    try {
      res.json({ instances: await listInstanceStatus(deps) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances', async (req: Request, res: Response): Promise<void> => {
    try {
      const { profileRef, preset, profile, speed, terminalType } = req.body ?? {};
      res.json({ instance: await defineInstance(deps, { profileRef, preset, profile, speed, terminalType }, 'api') });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/transient:
   *   post:
   *     tags: [Instances]
   *     summary: Create and start a transient Machine Instance
   *     description: Memory-only; boots immediately and leaves no residue on destroy. Mount a boot disk first.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/InstanceCreateRequest'
   *     responses:
   *       200:
   *         description: The running instance
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   */
  router.post('/api/instances/transient', async (req: Request, res: Response): Promise<void> => {
    try {
      const { profileRef, preset, profile, speed, terminalType } = req.body ?? {};
      res.json({ instance: await createTransientInstance(deps, { profileRef, preset, profile, speed, terminalType }, 'api') });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}:
   *   get:
   *     tags: [Instances]
   *     summary: Get a Machine Instance by id
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: The instance
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   *       404: { description: Not found }
   *   delete:
   *     tags: [Instances]
   *     summary: Destroy a Machine Instance
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Destroyed }
   */
  /**
   * @openapi
   * /api/instances/{id}/hardware:
   *   get:
   *     tags: [Instances]
   *     summary: A machine's hardware, for quick-tagging its disks
   *     description: CPU, contiguous RAM, and every card with its effective config and the keys worth pinning (ports/addresses), plus the disks currently mounted. Feeds the "tag disks with this hardware" action.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Hardware and mounted disks
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instanceId: { type: string }
   *                 profileRef: { type: string }
   *                 hardware:
   *                   type: object
   *                   properties:
   *                     cpuKind: { type: string }
   *                     ramKB: { type: integer }
   *                     cards:
   *                       type: array
   *                       items:
   *                         type: object
   *                         properties:
   *                           id: { type: string }
   *                           name: { type: string }
   *                           type: { type: string }
   *                           config: { type: object, additionalProperties: true }
   *                           suggestedPins: { type: array, items: { type: string } }
   *                           structural: { type: boolean, description: Memory/CPU board — covered by ramKB / cpuKind }
   *                 disks:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       drive: { type: integer }
   *                       filename: { type: string }
   *                       readonly: { type: boolean }
   *                       dirty: { type: boolean }
   *       404: { description: Not found }
   */
  router.get('/api/instances/:id/hardware', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await getInstanceHardware(deps, req.params.id));
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/tag-disks:
   *   post:
   *     tags: [Instances]
   *     summary: Quick-tag disk images with this machine's hardware
   *     description: Records hardware requirements (and optional tags) on disk images — by default every image mounted in this machine. Pass `requirements` to save exactly that (e.g. a selection made in the UI), or `selection` to derive it from the machine; with neither, CPU, RAM and every non-memory card with its port/address pins are used. `mode` merge (default) keeps other requirements; replace overwrites.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               filenames: { type: array, items: { type: string } }
   *               requirements: { $ref: '#/components/schemas/DiskRequirements' }
   *               selection:
   *                 type: object
   *                 properties:
   *                   includeCpu: { type: boolean }
   *                   includeRam: { type: boolean }
   *                   cardIds: { type: array, items: { type: string } }
   *                   pins: { type: object, additionalProperties: { type: array, items: { type: string } } }
   *               mode: { type: string, enum: [merge, replace] }
   *               addTags: { type: array, items: { type: string } }
   *     responses:
   *       200:
   *         description: What each image now records
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 results:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       filename: { type: string }
   *                       requirements: { $ref: '#/components/schemas/DiskRequirements' }
   *                       tags: { type: array, items: { type: string } }
   *       400: { description: Invalid requirements, selection or tags (nothing written) }
   *       404: { description: Instance or disk image not found }
   *       409: { description: No disks mounted and none named }
   */
  router.post('/api/instances/:id/tag-disks', async (req: Request, res: Response): Promise<void> => {
    try {
      const b = req.body ?? {};
      if (b.filenames !== undefined && !Array.isArray(b.filenames)) {
        throw new ServiceError('`filenames` must be an array', 400);
      }
      res.json({
        results: await tagDisksFromInstance(deps, req.params.id, {
          filenames: b.filenames,
          requirements: b.requirements,
          selection: b.selection,
          mode: b.mode,
          addTags: b.addTags,
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/api/instances/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ instance: await getInstanceStatus(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/api/instances/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      await destroyInstance(deps, req.params.id);
      res.json({ id: req.params.id, destroyed: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/start:
   *   post:
   *     tags: [Instances]
   *     summary: Start (or resume) a Machine Instance
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: The running instance
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   */
  router.post('/api/instances/:id/start', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ instance: await startInstance(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/stop:
   *   post:
   *     tags: [Instances]
   *     summary: Stop a running Machine Instance
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: The stopped instance
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   */
  router.post('/api/instances/:id/stop', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ instance: await stopInstance(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/speed:
   *   post:
   *     tags: [Instances]
   *     summary: Change a running instance's speed live (no restart)
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [speed]
   *             properties:
   *               speed:
   *                 oneOf: [{ type: number }, { type: string, enum: ['max'] }]
   *                 description: Hz (e.g. 2000000, 4000000) or 'max'.
   *     responses:
   *       200:
   *         description: The instance at its new speed
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 instance:
   *                   $ref: '#/components/schemas/MachineInstance'
   *       409: { description: Instance is not running }
   */
  router.post('/api/instances/:id/speed', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ instance: await setInstanceSpeed(deps, req.params.id, req.body?.speed) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/snapshots:
   *   get:
   *     tags: [Instances]
   *     summary: List an instance's disk/media snapshots
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Snapshots, newest first
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 snapshots:
   *                   type: array
   *                   items: { $ref: '#/components/schemas/InstanceSnapshot' }
   *   post:
   *     tags: [Instances]
   *     summary: Snapshot an instance's disk/media state (FR-18)
   *     description: Captures the machine definition + each bound drive's disk state (execution state is out of scope).
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               label: { type: string }
   *     responses:
   *       200:
   *         description: The snapshot
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 snapshot: { $ref: '#/components/schemas/InstanceSnapshot' }
   */
  router.get('/api/instances/:id/snapshots', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ snapshots: await listInstanceSnapshots(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances/:id/snapshots', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ snapshot: await snapshotInstance(deps, req.params.id, req.body?.label) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/postmortem:
   *   get:
   *     tags: [Instances]
   *     summary: Latest session postmortem (advisory AI)
   *     description: |
   *       The most recent Jev-classified outcome for this instance's session.
   *
   *       This is a **model judgment, not an observation**: `outcome` is what Jev
   *       concluded from the console transcript, with `confidence` and the full
   *       `probabilities` attached. `truncated: true` means the 64KB rolling
   *       console buffer had already evicted the start of the session, so a
   *       boot-related verdict was reached without the boot output in evidence.
   *
   *       404 means no analysis is on record — never "the session was fine".
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *       - in: query
   *         name: all
   *         schema: { type: boolean }
   *         description: Return every recorded postmortem for this instance instead of just the latest.
   *     responses:
   *       200:
   *         description: The postmortem
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 postmortem: { $ref: '#/components/schemas/InstancePostmortem' }
   *       404: { description: No postmortem recorded }
   *   post:
   *     tags: [Instances]
   *     summary: Analyse this instance's session now (advisory AI)
   *     description: |
   *       Classify the instance's current console transcript on demand. Requires the
   *       `jevPostmortem` setting to be on and the `jev` config section provisioned,
   *       otherwise 409. Transient instances are analysed but never stored, matching
   *       the no-DB-residue contract — the response's `persisted` says which happened.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               persist:
   *                 type: boolean
   *                 description: Store the result (default true for non-transient instances).
   *     responses:
   *       200:
   *         description: The postmortem
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 postmortem: { $ref: '#/components/schemas/InstancePostmortem' }
   *       409: { description: Jev unavailable, or the instance has no console output }
   *       502: { description: The model returned no usable result }
   */
  router.get('/api/instances/:id/postmortem', async (req: Request, res: Response): Promise<void> => {
    try {
      if (req.query.all === 'true' || req.query.all === '1') {
        res.json({ postmortems: await listPostmortems(deps, req.params.id) });
        return;
      }
      res.json({ postmortem: await getLatestPostmortem(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances/:id/postmortem', async (req: Request, res: Response): Promise<void> => {
    try {
      const persist = req.body?.persist;
      res.json({
        postmortem: await analyzeInstanceSession(deps, req.params.id, {
          persist: persist === undefined ? undefined : persist === true,
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instance-snapshots/{snapshotId}/restore:
   *   post:
   *     tags: [Instances]
   *     summary: Restore a disk/media snapshot onto its instance
   *     description: Stops the instance, writes the captured disks back, and restarts it (reproduces the disk state; the machine reboots).
   *     parameters:
   *       - in: path
   *         name: snapshotId
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Restored }
   *       404: { description: Snapshot or instance not found }
   *   delete:
   *     tags: [Instances]
   *     summary: Delete a disk/media snapshot
   *     parameters:
   *       - in: path
   *         name: snapshotId
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Deleted }
   */
  router.post('/api/instance-snapshots/:snapshotId/restore', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await restoreInstanceSnapshot(deps, req.params.snapshotId, req.body?.targetInstanceId));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/api/instance-snapshots/:snapshotId', async (req: Request, res: Response): Promise<void> => {
    try {
      await deleteInstanceSnapshot(deps, req.params.snapshotId);
      res.json({ id: req.params.snapshotId, deleted: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/console:
   *   get:
   *     tags: [Instances]
   *     summary: Read accumulated console output
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *       - in: query
   *         name: cursor
   *         required: false
   *         schema: { type: integer, minimum: 0 }
   *         description: Byte cursor from a prior read (default 0 = whole buffer)
   *     responses:
   *       200:
   *         description: Console output slice
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 data: { type: string }
   *                 cursor: { type: integer }
   *   post:
   *     tags: [Instances]
   *     summary: Send keystrokes to the console
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             description: Exactly one of `input`, `bytes`, `base64`, or `keys`.
   *             properties:
   *               input:
   *                 type: string
   *                 description: "Characters to send. A literal CR may not survive some clients — use lineEnding cr, or send `bytes` instead."
   *               bytes:
   *                 type: array
   *                 items: { type: integer, minimum: 0, maximum: 255 }
   *                 description: Exact byte values, e.g. [13] for Enter. Never line-ending converted.
   *               base64:
   *                 type: string
   *                 description: Exact bytes as base64 — same guarantee as `bytes`.
   *               keys:
   *                 type: array
   *                 items: { type: string, enum: [up, down, left, right, home, end, pageup, pagedown, insert, pf1, pf2, pf3, pf4] }
   *                 description: Named keys, encoded for the instance's terminalType (e.g. up is ESC [ A on vt102, ESC A on vt52, ^K on adm3a). 400 if the dialect lacks a key.
   *               lineEnding:
   *                 type: string
   *                 enum: [cr, lf, crlf, raw]
   *                 description: Applied to `input` only. Default raw (unchanged bytes).
   *     responses:
   *       200: { description: Accepted }
   *       400: { description: "No input field, more than one, or an invalid byte/base64 payload" }
   */
  router.get('/api/instances/:id/console', (req: Request, res: Response): void => {
    try {
      const cursor = req.query.cursor != null ? Number(req.query.cursor) : 0;
      res.json(readInstanceConsole(deps, req.params.id, Number.isFinite(cursor) ? cursor : 0));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances/:id/console', (req: Request, res: Response): void => {
    try {
      const { input, bytes, base64, keys, lineEnding } = req.body ?? {};
      if (input !== undefined && typeof input !== 'string') {
        throw new ServiceError('`input` must be a string', 400);
      }
      const wrote = writeInstanceConsole(deps, req.params.id, {
        text: input,
        bytes,
        base64,
        keys,
        lineEnding: lineEnding ?? 'raw',
      });
      res.json({ id: req.params.id, wrote });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/display:
   *   get:
   *     tags: [Instances]
   *     summary: Read a running instance's video displays (Story 5.9)
   *     description: The video cards the machine exposes — each with a render descriptor (charGrid | bitmap) and a fresh frame (base64 of the video RAM the card maps). Poll for live output.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Displays
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 displays:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       cardId: { type: string }
   *                       descriptor: { type: object, additionalProperties: true }
   *                       state: { type: object, additionalProperties: true }
   *                       frame: { type: string, description: 'base64 of the frame bytes' }
   */
  router.get('/api/instances/:id/display', (req: Request, res: Response): void => {
    try {
      res.json({ displays: listInstanceDisplays(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/instances/{id}/frontpanel:
   *   get:
   *     tags: [Instances]
   *     summary: Read a running instance's front-panel state (cockpit Phase 3)
   *     description: CPU registers/flags, halted/running, and the address+data bus — for the Altair-style front panel.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Front-panel state }
   *       409: { description: Instance not running }
   *   post:
   *     tags: [Instances]
   *     summary: Drive the front panel (Altair controls)
   *     description: run / stop / step / reset / examine / examNext / deposit / depNext. `value` is the switch register (address for examine, data for deposit). Returns the new state.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [action]
   *             properties:
   *               action: { type: string, enum: [run, stop, step, reset, examine, examNext, deposit, depNext] }
   *               value: { type: integer, description: 'Switch register (0-0xFFFF address / 0-0xFF data)' }
   *     responses:
   *       200: { description: New front-panel state }
   *       400: { description: Unknown action }
   *       409: { description: Instance not running }
   */
  /**
   * @openapi
   * /api/instances/{id}/keyboard:
   *   get:
   *     tags: [Instances]
   *     summary: List a running instance's keyboard cards (5.9)
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Keyboard cards with pending key counts }
   *   post:
   *     tags: [Instances]
   *     summary: Inject keys into a keyboard card (5.9)
   *     description: Feeds bytes to the guest's keyboard data port. Supply `byte`, `bytes`, or `text`; `cardId` targets one of several keyboard cards.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               byte: { type: integer, description: 'A single key byte (0-255)' }
   *               bytes: { type: array, items: { type: integer }, description: 'Several key bytes' }
   *               text: { type: string, description: 'A string, sent one char at a time' }
   *               cardId: { type: string, description: 'Target keyboard card (when the machine has more than one)' }
   *     responses:
   *       200: { description: Keys queued }
   *       400: { description: No key data, or ambiguous card }
   *       404: { description: No such keyboard card }
   *       409: { description: Instance not running, or has no keyboard card }
   */
  router.get('/api/instances/:id/keyboard', (req: Request, res: Response): void => {
    try {
      res.json({ keyboards: listInstanceKeyboards(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances/:id/keyboard', (req: Request, res: Response): void => {
    try {
      const { byte, bytes, text, cardId } = req.body ?? {};
      res.json(sendInstanceKeys(deps, req.params.id, { byte, bytes, text, cardId }));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/api/instances/:id/frontpanel', (req: Request, res: Response): void => {
    try {
      res.json(readInstanceFrontPanel(deps, req.params.id));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/instances/:id/frontpanel', (req: Request, res: Response): void => {
    try {
      const action = req.body?.action;
      const value = req.body?.value;
      if (typeof action !== 'string') throw new ServiceError('`action` is required', 400);
      res.json(instanceFrontPanelAction(deps, req.params.id, action as never, typeof value === 'number' ? value : 0));
    } catch (error) {
      sendError(res, error);
    }
  });
}
