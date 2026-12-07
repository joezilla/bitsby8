import { Router, Request, Response } from 'express';
import { Dependencies } from '../types';
import { ServiceError } from '../services/service-error';
import { safeErrorMessage } from '../utils/safe-path';
import {
  getDiskMetadata,
  setDiskTags,
  listAllDiskTags,
  setDiskRequirements,
  clearDiskRequirements,
  listDiskRuns,
  draftRequirementsFromRun,
  draftRequirementsFromProfile,
  rankImagesForProfile,
} from '../services/disk-metadata-service';

function sendError(res: Response, error: unknown): void {
  if (error instanceof ServiceError) {
    res.status(error.statusCode).json({ error: error.message, ...(error.details ?? {}) });
    return;
  }
  res.status(500).json({ error: safeErrorMessage(error) });
}

/**
 * Disk-image metadata: tags, hardware requirements, run history, and
 * compatibility ranking against a Machine Profile. Live, DB-backed.
 */
export function registerDiskMetadataRoutes(router: Router, deps: Dependencies): void {
  /**
   * @openapi
   * /api/images/tags:
   *   get:
   *     tags: [Images]
   *     summary: List all disk-image tags
   *     description: Every distinct tag in use, with how many images carry it (for filter chips).
   *     responses:
   *       200:
   *         description: Tags with counts
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 tags:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       tag: { type: string }
   *                       count: { type: integer }
   */
  router.get('/api/images/tags', async (_req: Request, res: Response): Promise<void> => {
    try {
      res.json({ tags: await listAllDiskTags(deps) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/images/{filename}/metadata:
   *   get:
   *     tags: [Images]
   *     summary: Get a disk image's metadata
   *     description: Tags, hardware requirements (null if none recorded), and run history.
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Metadata
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 filename: { type: string }
   *                 tags: { type: array, items: { type: string } }
   *                 requirements:
   *                   nullable: true
   *                   allOf:
   *                     - $ref: '#/components/schemas/DiskRequirements'
   *                 runs:
   *                   type: array
   *                   items:
   *                     $ref: '#/components/schemas/DiskRun'
   *       404: { description: Disk image not found }
   */
  router.get('/api/images/:filename/metadata', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await getDiskMetadata(deps, req.params.filename));
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/images/{filename}/tags:
   *   put:
   *     tags: [Images]
   *     summary: Replace a disk image's tags
   *     description: Tags are trimmed and de-duplicated case-insensitively. An empty list clears them.
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [tags]
   *             properties:
   *               tags: { type: array, items: { type: string }, example: [cpm22, imsai] }
   *     responses:
   *       200:
   *         description: The stored tags
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 tags: { type: array, items: { type: string } }
   *       400: { description: Invalid tags }
   *       404: { description: Disk image not found }
   */
  router.put('/api/images/:filename/tags', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ tags: await setDiskTags(deps, req.params.filename, req.body?.tags) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/images/{filename}/requirements:
   *   put:
   *     tags: [Images]
   *     summary: Set a disk image's hardware requirements
   *     description: Card names must exist in the Catalog and pinned keys must be in that card's config schema. Numeric pins accept 16 or "0x10".
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/DiskRequirements'
   *     responses:
   *       200:
   *         description: The stored (normalized) requirements
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 requirements:
   *                   $ref: '#/components/schemas/DiskRequirements'
   *       400: { description: Invalid requirements (see `errors`) }
   *       404: { description: Disk image not found }
   *   delete:
   *     tags: [Images]
   *     summary: Clear a disk image's hardware requirements
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200: { description: Cleared }
   */
  router.put('/api/images/:filename/requirements', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ requirements: await setDiskRequirements(deps, req.params.filename, req.body) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/api/images/:filename/requirements', async (req: Request, res: Response): Promise<void> => {
    try {
      await clearDiskRequirements(deps, req.params.filename);
      res.json({ success: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/images/{filename}/runs:
   *   get:
   *     tags: [Images]
   *     summary: List a disk image's run history
   *     description: Each instance start with this image mounted — which profile it ran with — newest first, with the linked postmortem verdict when one exists.
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Runs
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 runs:
   *                   type: array
   *                   items:
   *                     $ref: '#/components/schemas/DiskRun'
   */
  router.get('/api/images/:filename/runs', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ runs: await listDiskRuns(deps, req.params.filename) });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/images/{filename}/requirements/draft:
   *   post:
   *     tags: [Images]
   *     summary: Draft requirements from hardware
   *     description: Builds (does NOT save) a requirements draft from a recorded run (`runId`) or a profile (`profileRef`) — non-memory, non-CPU cards with their port/address config pinned. Prune it, then PUT /requirements.
   *     parameters:
   *       - in: path
   *         name: filename
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               runId: { type: integer }
   *               profileRef: { type: string, example: 'imsai-cpm@1.0.0' }
   *     responses:
   *       200:
   *         description: Draft requirements
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 requirements:
   *                   $ref: '#/components/schemas/DiskRequirements'
   *       400: { description: Neither runId nor profileRef given }
   *       404: { description: Run or profile not found }
   *       422: { description: The run used an inline machine that cannot be re-resolved }
   */
  router.post('/api/images/:filename/requirements/draft', async (req: Request, res: Response): Promise<void> => {
    try {
      const { runId, profileRef } = req.body ?? {};
      let requirements;
      if (runId !== undefined) {
        requirements = await draftRequirementsFromRun(deps, req.params.filename, Number(runId));
      } else if (typeof profileRef === 'string' && profileRef) {
        requirements = await draftRequirementsFromProfile(deps, profileRef);
      } else {
        throw new ServiceError('`runId` or `profileRef` is required', 400);
      }
      res.json({ requirements });
    } catch (error) {
      sendError(res, error);
    }
  });

  /**
   * @openapi
   * /api/profiles/{id}/compatible-images:
   *   get:
   *     tags: [Profiles]
   *     summary: Rank disk images for a profile
   *     description: Every disk image with its compatibility verdict against this profile, sorted compatible → partial → unknown → incompatible; images that already ran with this profile come first within a group. Advisory — never blocks a choice.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         description: Profile ref (name, name@version, or preset:<id>)
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Ranked images
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 images:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       filename: { type: string }
   *                       compat: { $ref: '#/components/schemas/DiskCompat' }
   *                       ranWithThisProfile: { type: boolean }
   *       404: { description: Profile not found }
   */
  router.get('/api/profiles/:id/compatible-images', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ images: await rankImagesForProfile(deps, req.params.id) });
    } catch (error) {
      sendError(res, error);
    }
  });
}
