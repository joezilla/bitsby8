/**
 * Disk-image lifecycle cascades — the per-image DB rows and in-memory state that
 * must follow a disk image file when it is deleted, renamed, or cloned.
 *
 * Images are identified by filename only, so every per-image table has to be
 * touched by hand on each of these. Keeping the cascade in ONE place is the
 * point: REST and MCP used to carry their own copies and drifted (MCP delete
 * never cleared `profile_disks`). Callers do the file operation and their own
 * guards (mounted / exists); these do everything after it.
 */

import * as fs from 'fs/promises';
import { Dependencies } from '../types';
import { deleteSnapshotsForDisk, renameSnapshotsForDisk } from './disk-snapshots';
import { getClientMountRegistry } from '../client-mount-registry';

/** Remove everything attached to a just-deleted image. */
export async function cascadeDiskDelete(deps: Dependencies, filename: string): Promise<void> {
  await deps.database.deleteDiskNote(filename);
  // Drop any snapshots of this image so they don't orphan.
  await deleteSnapshotsForDisk(deps, filename);
  // Drop any per-image write policy.
  await deps.database.deleteDiskPolicy(filename);
  // Tags, hardware requirements, run history.
  await deps.database.deleteDiskMetadata(filename);
  // Drop any persistent per-client splinters forked from this image.
  const splinterPaths = await deps.database.deleteClientSplintersForBase(filename);
  await Promise.all(splinterPaths.map((p) => fs.unlink(p).catch(() => { /* best-effort */ })));
  // Drop any per-client drive-bay overrides pointing at this image, in the
  // DB and the in-memory registry.
  await deps.database.deleteClientMountsForBase(filename);
  getClientMountRegistry().clearByBasename(filename);
  // Drop any profile startup-disk bindings pointing at this image.
  await deps.database.deleteProfileDisksForBase(filename);
  await deps.connectionManager?.syncAll();
}

/** Re-key everything attached to a just-renamed image. `destPath` is the new full path. */
export async function cascadeDiskRename(
  deps: Dependencies,
  oldFilename: string,
  newFilename: string,
  destPath: string,
): Promise<void> {
  await deps.database.renameDiskNote(oldFilename, newFilename);
  await renameSnapshotsForDisk(deps, oldFilename, newFilename);
  await deps.database.renameDiskPolicy(oldFilename, newFilename);
  await deps.database.renameDiskMetadata(oldFilename, newFilename);
  // Persistent client splinters stay attached (content unchanged by rename).
  await deps.database.renameClientSplintersBase(oldFilename, newFilename);
  await deps.database.renameClientMountsBase(oldFilename, newFilename);
  getClientMountRegistry().renameByBasename(oldFilename, destPath);
  await deps.database.renameProfileDisksBase(oldFilename, newFilename);
  await deps.connectionManager?.syncAll();
}

/**
 * Copy descriptive metadata to a just-cloned image: description/notes, write
 * policy, tags and hardware requirements. Not snapshots, splinters, bindings,
 * or run history — those belong to the original's life, not its content.
 */
export async function cascadeDiskClone(deps: Dependencies, fromFilename: string, toFilename: string): Promise<void> {
  const note = await deps.database.getDiskNote(fromFilename);
  if (note) await deps.database.upsertDiskNote(toFilename, note.description ?? '', note.notes ?? '');
  const policy = await deps.database.getDiskPolicy(fromFilename);
  if (policy !== 'inherit') await deps.database.setDiskPolicy(toFilename, policy);
  await deps.database.copyDiskMetadata(fromFilename, toFilename);
}
