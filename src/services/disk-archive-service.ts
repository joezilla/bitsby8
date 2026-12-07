/**
 * Disk-image archives: export images together with their metadata as a zip,
 * and import such a zip, or a plain zip of disk images, back into the library.
 *
 * Layout (format `bitsby8-disk-archive`, version 1):
 *
 *   bitsby8-disks.json        manifest: one entry per image (see ArchiveImageEntry)
 *   disks/<filename>          the image bytes
 *
 * The manifest carries what an operator attached to the image: description,
 * notes, read-only-write policy, tags, and hardware requirements. It does NOT
 * carry run history, snapshots, splinters, or profile bindings; those belong
 * to this installation, not to the image.
 *
 * Import treats the zip as untrusted input. It only writes allow-listed
 * basenames into disksDir, checks each entry's declared size before inflating
 * it (zip-bomb guard), applies the same magic-byte guard as upload, and
 * verifies the manifest's sha256. Metadata is salvaged rather than
 * all-or-nothing: a requirement naming a card this Catalog doesn't have is
 * dropped with a warning instead of failing the import.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { zipSync, unzipSync, Zippable } from 'fflate';
import { Dependencies } from '../types';
import { ReadonlyWritePolicy } from '../database';
import { ServiceError } from './service-error';
import { safeResolvePath } from '../utils/safe-path';
import { isDiskMounted } from '../utils/drive-status';
import {
  MAX_DISK_IMAGE_SIZE,
  isAllowedDiskImageExtension,
  detectForbiddenMagic,
} from '../utils/disk-image-validation';
import { getClientMountRegistry } from '../client-mount-registry';
import { DiskRequirements, normalizeTags, validateRequirements } from './disk-metadata-service';

const pkg = require('../../package.json') as { version: string };

export const ARCHIVE_FORMAT = 'bitsby8-disk-archive';
export const ARCHIVE_VERSION = 1;
export const MANIFEST_NAME = 'bitsby8-disks.json';
const DISKS_PREFIX = 'disks/';

/** Most images in one archive (export or import). */
export const MAX_ARCHIVE_IMAGES = 64;
/** Largest archive upload we accept (compressed). */
export const MAX_ARCHIVE_UPLOAD = 64 * 1024 * 1024;
/** Total inflated bytes we will expand from one archive. */
const MAX_ARCHIVE_INFLATED = 256 * 1024 * 1024;
const MAX_MANIFEST_SIZE = 1024 * 1024;
const MAX_TEXT = 10_000;
const POLICIES: ReadonlyWritePolicy[] = ['inherit', 'error', 'transient'];

export interface ArchiveImageEntry {
  /** Path of the image inside the zip. */
  file: string;
  filename: string;
  size: number;
  sha256: string;
  description: string;
  notes: string;
  writePolicy: ReadonlyWritePolicy;
  tags: string[];
  requirements: DiskRequirements | null;
}

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  exportedAt: string;
  generator: string;
  images: ArchiveImageEntry[];
}

function validName(filename: string): boolean {
  return (
    !!filename &&
    filename.length <= 200 &&
    !filename.startsWith('.') &&
    !filename.includes('/') &&
    !filename.includes('\\') &&
    !filename.includes('..') &&
    isAllowedDiskImageExtension(filename)
  );
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Build a zip of the named images plus a metadata manifest. */
export async function exportDiskArchive(
  deps: Dependencies,
  filenames: string[],
): Promise<{ zip: Uint8Array; manifest: ArchiveManifest }> {
  const names = [...new Set(filenames)];
  if (names.length === 0) throw new ServiceError('No disk images selected', 400);
  if (names.length > MAX_ARCHIVE_IMAGES) {
    throw new ServiceError(`At most ${MAX_ARCHIVE_IMAGES} images per archive`, 400);
  }

  const files: Zippable = {};
  const images: ArchiveImageEntry[] = [];
  for (const filename of names) {
    if (!validName(filename)) throw new ServiceError(`Invalid filename: ${filename}`, 400);
    const full = safeResolvePath(deps.config.disksDir, filename);
    if (!full) throw new ServiceError(`Disk image not found: ${filename}`, 404);
    const bytes = new Uint8Array(await fs.readFile(full));
    const note = await deps.database.getDiskNote(filename);
    const reqRaw = await deps.database.getDiskRequirements(filename);
    const file = `${DISKS_PREFIX}${filename}`;
    files[file] = [bytes, { level: 6 }];
    images.push({
      file,
      filename,
      size: bytes.length,
      sha256: sha256(bytes),
      description: note?.description ?? '',
      notes: note?.notes ?? '',
      writePolicy: await deps.database.getDiskPolicy(filename),
      tags: await deps.database.getDiskTags(filename),
      requirements: reqRaw ? (JSON.parse(reqRaw) as DiskRequirements) : null,
    });
  }

  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exportedAt: new Date().toISOString(),
    generator: `bitsby8 ${pkg.version}`,
    images,
  };
  files[MANIFEST_NAME] = [new TextEncoder().encode(JSON.stringify(manifest, null, 2)), { level: 6 }];
  return { zip: zipSync(files), manifest };
}

/** A download filename for an archive of these images. */
export function archiveFilename(filenames: string[]): string {
  if (filenames.length === 1) return `${path.parse(filenames[0]).name}.bitsby8.zip`;
  return `bitsby8-disks-${new Date().toISOString().slice(0, 10)}.zip`;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export type ConflictPolicy = 'rename' | 'skip' | 'overwrite';

export interface ImportedImage {
  filename: string;
  /** The name it had in the archive, when it was renamed on a clash. */
  originalFilename?: string;
  overwritten: boolean;
  size: number;
  tags: string[];
  hasRequirements: boolean;
  warnings: string[];
}

export interface ImportResult {
  /** True when the zip carried a bitsby8 manifest (else plain images, no metadata). */
  withMetadata: boolean;
  imported: ImportedImage[];
  skipped: { filename: string; reason: string }[];
}

/** Keep what's valid in a requirements document from another installation. */
async function salvageRequirements(
  deps: Dependencies,
  raw: unknown,
): Promise<{ requirements: DiskRequirements | null; warnings: string[] }> {
  if (raw === null || raw === undefined) return { requirements: null, warnings: [] };
  try {
    return { requirements: await validateRequirements(deps, raw), warnings: [] };
  } catch {
    /* fall through to per-part salvage */
  }
  const warnings: string[] = [];
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: DiskRequirements = { cards: [] };
  for (const key of ['cpuKind', 'minRamKB'] as const) {
    if (src[key] === undefined) continue;
    try {
      Object.assign(out, await validateRequirements(deps, { [key]: src[key] }), { cards: out.cards });
    } catch (err) {
      warnings.push(`Dropped requirement ${key}: ${(err as Error).message.replace(/^Invalid requirements: /, '')}`);
    }
  }
  for (const card of Array.isArray(src.cards) ? src.cards : []) {
    try {
      out.cards.push(...(await validateRequirements(deps, { cards: [card] })).cards);
    } catch (err) {
      const name = card && typeof card === 'object' ? String((card as { name?: unknown }).name ?? '?') : '?';
      const why = (err as Error).message.replace(/^Invalid requirements: cards\[0\][:.]?\s*/, '');
      warnings.push(`Dropped card requirement ${name}: ${why}`);
    }
  }
  const empty = !out.cpuKind && !out.minRamKB && out.cards.length === 0;
  return { requirements: empty ? null : out, warnings };
}

function freeName(disksDir: string, filename: string, taken: Set<string>): string {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  for (let n = 1; ; n++) {
    const candidate = `${base}-imported${n === 1 ? '' : n}${ext}`;
    if (!taken.has(candidate) && !existsSync(path.join(disksDir, candidate))) return candidate;
  }
}

/** True when an operator drive or any client/VM bay has this image. */
function inUse(deps: Dependencies, filename: string): boolean {
  return isDiskMounted(deps, filename) !== false || getClientMountRegistry().usesBasename(filename);
}

interface Candidate {
  filename: string;
  bytes: Uint8Array;
  meta: Partial<ArchiveImageEntry> | null;
}

/** Read the zip into candidate images, enforcing the size guards. */
function readArchive(zip: Uint8Array): {
  manifest: ArchiveManifest | null;
  candidates: Candidate[];
  skipped: ImportResult['skipped'];
} {
  const skipped: ImportResult['skipped'] = [];
  let inflated = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter: (f) => {
        if (f.name.endsWith('/') || f.name.startsWith('__MACOSX/') || path.basename(f.name).startsWith('.')) return false;
        const isManifest = f.name === MANIFEST_NAME;
        if (!isManifest && !isAllowedDiskImageExtension(f.name)) return false;
        const limit = isManifest ? MAX_MANIFEST_SIZE : MAX_DISK_IMAGE_SIZE;
        if (f.originalSize > limit) {
          skipped.push({ filename: path.basename(f.name), reason: `Too large (${f.originalSize} bytes, max ${limit})` });
          return false;
        }
        inflated += f.originalSize;
        if (inflated > MAX_ARCHIVE_INFLATED) {
          throw new ServiceError('Archive expands to more than 256 MB', 400);
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(`Not a readable zip archive: ${(err as Error).message}`, 400);
  }

  let manifest: ArchiveManifest | null = null;
  if (entries[MANIFEST_NAME]) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(entries[MANIFEST_NAME])) as ArchiveManifest;
      if (parsed.format !== ARCHIVE_FORMAT || !Array.isArray(parsed.images)) {
        throw new Error('not a bitsby8 disk archive manifest');
      }
      if (parsed.version > ARCHIVE_VERSION) {
        throw new Error(`archive version ${parsed.version} is newer than this server supports (${ARCHIVE_VERSION})`);
      }
      manifest = parsed;
    } catch (err) {
      throw new ServiceError(`Invalid ${MANIFEST_NAME}: ${(err as Error).message}`, 400);
    }
  }

  const candidates: Candidate[] = [];
  if (manifest) {
    for (const meta of manifest.images.slice(0, MAX_ARCHIVE_IMAGES)) {
      const filename = typeof meta.filename === 'string' ? meta.filename : '';
      const bytes = typeof meta.file === 'string' ? entries[meta.file] : undefined;
      if (!bytes) {
        if (!skipped.some((s) => s.filename === path.basename(String(meta.file ?? filename)))) {
          skipped.push({ filename: filename || String(meta.file), reason: 'Listed in the manifest but missing from the zip' });
        }
        continue;
      }
      candidates.push({ filename, bytes, meta });
    }
  } else {
    // A plain zip of disk images: import every allowed file, no metadata.
    for (const [name, bytes] of Object.entries(entries)) {
      candidates.push({ filename: path.basename(name), bytes, meta: null });
    }
  }
  if (candidates.length > MAX_ARCHIVE_IMAGES) {
    throw new ServiceError(`At most ${MAX_ARCHIVE_IMAGES} images per archive`, 400);
  }
  return { manifest, candidates, skipped };
}

/** Import a disk archive (or a plain zip of disk images) into the library. */
export async function importDiskArchive(
  deps: Dependencies,
  zip: Uint8Array,
  opts: { onConflict?: ConflictPolicy } = {},
): Promise<ImportResult> {
  const onConflict = opts.onConflict ?? 'rename';
  if (!['rename', 'skip', 'overwrite'].includes(onConflict)) {
    throw new ServiceError("onConflict must be 'rename', 'skip' or 'overwrite'", 400);
  }
  if (zip.length > MAX_ARCHIVE_UPLOAD) {
    throw new ServiceError(`Archive too large (max ${MAX_ARCHIVE_UPLOAD / (1024 * 1024)} MB)`, 413);
  }
  const { manifest, candidates, skipped } = readArchive(zip);
  if (candidates.length === 0 && skipped.length === 0) {
    throw new ServiceError('The archive contains no disk images (.dsk, .img, .ima)', 400);
  }

  await fs.mkdir(deps.config.disksDir, { recursive: true });
  const imported: ImportedImage[] = [];
  const taken = new Set<string>();

  for (const c of candidates) {
    const warnings: string[] = [];
    if (!validName(c.filename)) {
      skipped.push({ filename: c.filename, reason: 'Invalid filename or extension' });
      continue;
    }
    if (c.bytes.length === 0) {
      skipped.push({ filename: c.filename, reason: 'Empty image' });
      continue;
    }
    const forbidden = detectForbiddenMagic(Buffer.from(c.bytes.subarray(0, 8)));
    if (forbidden) {
      skipped.push({ filename: c.filename, reason: `Looks like a ${forbidden} file, not a disk image` });
      continue;
    }
    if (c.meta?.sha256 && c.meta.sha256 !== sha256(c.bytes)) {
      skipped.push({ filename: c.filename, reason: 'Checksum mismatch: the image is corrupt or was altered' });
      continue;
    }

    // Name clashes: with the library, or with an earlier image in this archive.
    let target = c.filename;
    let overwritten = false;
    const exists = taken.has(target) || existsSync(path.join(deps.config.disksDir, target));
    if (exists) {
      if (onConflict === 'skip') {
        skipped.push({ filename: c.filename, reason: 'An image with this name already exists' });
        continue;
      }
      if (onConflict === 'overwrite' && !taken.has(target)) {
        if (inUse(deps, target)) {
          skipped.push({ filename: c.filename, reason: 'Exists and is mounted; eject it before overwriting' });
          continue;
        }
        overwritten = true;
      } else {
        target = freeName(deps.config.disksDir, c.filename, taken);
      }
    }
    taken.add(target);

    // Write atomically: a temp name the library listing ignores, then rename.
    const dest = path.join(deps.config.disksDir, target);
    const tmp = path.join(deps.config.disksDir, `.import-${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmp, c.bytes);
      await fs.rename(tmp, dest);
    } catch (err) {
      await fs.unlink(tmp).catch(() => { /* never written */ });
      throw err;
    }

    // Metadata. On overwrite the archive's metadata replaces the old image's.
    let tags: string[] = [];
    let requirements: DiskRequirements | null = null;
    if (c.meta) {
      const desc = typeof c.meta.description === 'string' ? c.meta.description.slice(0, MAX_TEXT) : '';
      const notes = typeof c.meta.notes === 'string' ? c.meta.notes.slice(0, MAX_TEXT) : '';
      if (desc || notes || overwritten) await deps.database.upsertDiskNote(target, desc, notes);
      const policy = POLICIES.includes(c.meta.writePolicy as ReadonlyWritePolicy)
        ? (c.meta.writePolicy as ReadonlyWritePolicy)
        : 'inherit';
      if (c.meta.writePolicy !== undefined && policy !== c.meta.writePolicy) {
        warnings.push(`Ignored unknown write policy ${JSON.stringify(c.meta.writePolicy)}`);
      }
      await deps.database.setDiskPolicy(target, policy);
      try {
        tags = normalizeTags(Array.isArray(c.meta.tags) ? c.meta.tags.filter((t) => typeof t === 'string') : []);
      } catch (err) {
        warnings.push(`Dropped tags: ${(err as Error).message}`);
      }
      await deps.database.setDiskTags(target, tags);
      const salvaged = await salvageRequirements(deps, c.meta.requirements);
      warnings.push(...salvaged.warnings);
      requirements = salvaged.requirements;
      if (requirements) await deps.database.setDiskRequirements(target, JSON.stringify(requirements));
      else if (overwritten) await deps.database.deleteDiskRequirements(target);
    }

    imported.push({
      filename: target,
      ...(target !== c.filename ? { originalFilename: c.filename } : {}),
      overwritten,
      size: c.bytes.length,
      tags,
      hasRequirements: !!requirements,
      warnings,
    });
  }

  return { withMetadata: !!manifest, imported, skipped };
}
