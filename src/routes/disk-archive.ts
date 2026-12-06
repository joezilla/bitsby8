import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { Dependencies } from '../types';
import { ServiceError } from '../services/service-error';
import { safeErrorMessage } from '../utils/safe-path';
import {
  exportDiskArchive,
  importDiskArchive,
  archiveFilename,
  ConflictPolicy,
  MAX_ARCHIVE_UPLOAD,
} from '../services/disk-archive-service';

function sendError(res: Response, error: unknown): void {
  if (error instanceof ServiceError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  res.status(500).json({ error: safeErrorMessage(error) });
}

/** Disk-image archives: zip of images + metadata manifest, export and import. */
export function registerDiskArchiveRoutes(router: Router, deps: Dependencies): void {
  /**
   * @openapi
   * /api/images/export:
   *   get:
   *     tags: [Images]
   *     summary: Export disk images with their metadata as a zip
   *     description: "A zip holding `disks/<filename>` for each image plus `bitsby8-disks.json`, a manifest with each image's description, notes, write policy, tags, hardware requirements and sha256. Run history, snapshots and profile bindings are not included: they belong to this installation."
   *     parameters:
   *       - in: query
   *         name: name
   *         required: true
   *         description: Image filename (repeatable, up to 64)
   *         schema:
   *           type: array
   *           items: { type: string }
   *         style: form
   *         explode: true
   *     responses:
   *       200:
   *         description: The archive
   *         content:
   *           application/zip:
   *             schema: { type: string, format: binary }
   *       400: { description: No or invalid names }
   *       404: { description: Disk image not found }
   */
  router.get('/api/images/export', async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = req.query.name;
      const names = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : []).filter(
        (n): n is string => typeof n === 'string',
      );
      const { zip } = await exportDiskArchive(deps, names);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${archiveFilename(names).replace(/"/g, '')}"`);
      res.setHeader('Content-Length', String(zip.length));
      res.end(Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength));
    } catch (error) {
      sendError(res, error);
    }
  });

  const importLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    skip: (req) => req.ip === '127.0.0.1' || req.ip === '::1',
  });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ARCHIVE_UPLOAD, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (/\.zip$/i.test(file.originalname)) cb(null, true);
      else cb(new ServiceError('Only .zip archives can be imported', 400));
    },
  });
  // Map multer's own errors (size limit, filter) onto the JSON error shape.
  const receive = (req: Request, res: Response, next: NextFunction) =>
    upload.single('archive')(req, res, (err: unknown) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        sendError(res, new ServiceError(`Archive too large (max ${MAX_ARCHIVE_UPLOAD / (1024 * 1024)} MB)`, 413));
        return;
      }
      sendError(res, err instanceof ServiceError ? err : new ServiceError((err as Error).message, 400));
    });

  /**
   * @openapi
   * /api/images/import:
   *   post:
   *     tags: [Images]
   *     summary: Import disk images from a zip
   *     description: "Imports a bitsby8 disk archive (images + metadata), or a plain zip of .dsk/.img/.ima files (images only). Each image is size-checked, sniffed for disguised executables, and verified against the manifest's sha256. Requirements naming cards this Catalog lacks are dropped with a warning. Name clashes follow `onConflict`: rename (default, keeps both as `<name>-imported`), skip, or overwrite (refused for a mounted image)."
   *     parameters:
   *       - in: query
   *         name: onConflict
   *         schema: { type: string, enum: [rename, skip, overwrite] }
   *     requestBody:
   *       required: true
   *       content:
   *         multipart/form-data:
   *           schema:
   *             type: object
   *             required: [archive]
   *             properties:
   *               archive: { type: string, format: binary, description: The .zip (max 64 MB) }
   *     responses:
   *       200:
   *         description: What was imported and what was skipped
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 withMetadata: { type: boolean }
   *                 imported:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       filename: { type: string }
   *                       originalFilename: { type: string }
   *                       overwritten: { type: boolean }
   *                       size: { type: integer }
   *                       tags: { type: array, items: { type: string } }
   *                       hasRequirements: { type: boolean }
   *                       warnings: { type: array, items: { type: string } }
   *                 skipped:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       filename: { type: string }
   *                       reason: { type: string }
   *       400: { description: Not a zip, bad manifest, or no disk images }
   *       413: { description: Archive too large }
   */
  router.post('/api/images/import', importLimiter, receive, async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.file) throw new ServiceError('No archive uploaded (form field "archive")', 400);
      const onConflict = (typeof req.query.onConflict === 'string' ? req.query.onConflict : undefined) as
        | ConflictPolicy
        | undefined;
      const result = await importDiskArchive(deps, new Uint8Array(req.file.buffer), { onConflict });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });
}
