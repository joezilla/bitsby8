/**
 * MCP (Model Context Protocol) Server for FDC+ Serial Drive Server
 *
 * Exposes all FDC+ operations as MCP tools, allowing any AI assistant
 * to operate the Altair 8800 via the FDC+ controller.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Dependencies } from './types';
import { getStatus, getDrivesStatus, getTerminalStatus } from './services/status';
import { listCardDefinitions, getCardDefinition } from './services/catalog';
import { getCardDetail } from './services/card-detail';
import { authorCard, deleteAuthoredCard } from './services/card-authoring';
import { listPeripheralEndpoints } from './services/peripheral-registry';
import { listKernels } from './services/bundle-registry';
import { checkCardConfig } from './services/card-config';
import {
  listMachinePresets,
  listInstanceStatus,
  getInstanceStatus,
  createTransientInstance,
  defineInstance,
  startInstance as startInstanceSvc,
  stopInstance as stopInstanceSvc,
  setInstanceSpeed,
  destroyInstance as destroyInstanceSvc,
  writeInstanceConsole,
  readInstanceConsole,
  runInstanceCommand,
  analyzeInstanceSession,
  getInstanceHardware,
  tagDisksFromInstance,
} from './services/instance-service';
import {
  snapshotInstance,
  listInstanceSnapshots,
  restoreInstanceSnapshot,
} from './services/instance-snapshot-service';
import { getLatestPostmortem, listPostmortems } from './services/jev-postmortem';
import { exportProfile, importBundle } from './services/bundle-service';
import { burnEprom, eraseEprom } from './services/eprom-service';
import {
  createProfile,
  createProfileFromPreset,
  getProfile,
  listProfiles,
  listProfileVersions,
  updateProfile,
  cloneProfile,
  renameProfile,
  deleteProfile,
  ProfileContent,
} from './services/profile-service';
import { validateProfile, autoAssign } from './services/collision-validator';
import { profileNameOf } from './services/profile-disk-service';
import { enableDiskServing, disableDiskServing, broadcastStatus } from './services/disk-serving';
import { listDiskImagesWithDetails, listCassettesWithDetails } from './services/file-listing';
import {
  listDiskImagesFiltered,
  getDiskMetadata,
  setDiskTags,
  setDiskRequirements,
  clearDiskRequirements,
  draftRequirementsFromRun,
  draftRequirementsFromProfile,
  rankImagesForProfile,
} from './services/disk-metadata-service';
import { startRawReplay, startXmodemSend, cancelActiveTransfer } from './services/transfer';
import { LineEnding } from './replay-engine';
import { encodeConsoleInput } from './services/console-input';
import { safeResolvePath } from './utils/safe-path';
import { isDiskMounted } from './utils/drive-status';
import { cascadeDiskDelete, cascadeDiskClone } from './services/disk-lifecycle';
import { exportDiskArchive, importDiskArchive } from './services/disk-archive-service';
import { getMultiClientSettings, applyMultiClientSettings } from './services/multi-client-settings';
import { getKeyboardSettings, applyKeyboardSettings } from './services/keyboard-settings';
import { applyTerminalSettings, resolveSerialTerminalType } from './services/terminal-settings';
import { NamedKeySchema, TerminalTypeSchema, TERMINAL_TYPE_HINT } from './services/terminal-dialect';
import {
  listClients,
  setClientName,
  setClientDrive,
  clearClientDrive,
  forgetClient,
} from './services/client-service';
import { commitTransientDrive, saveTransientSnapshot } from './services/transient-service';
import { commitClientSplinter, saveClientSplinterSnapshot, saveClientSplinterAsDisk } from './services/splinter-service';
import {
  createSnapshot,
  listSnapshots,
  rollbackSnapshot,
  deleteSnapshot,
} from './services/disk-snapshots';
import {
  DISK_IMAGE_EXTENSIONS,
  MAX_DISK_IMAGE_SIZE,
  isAllowedDiskImageExtension,
  detectForbiddenMagic,
} from './utils/disk-image-validation';
import { TerminalSerialManager } from './terminal-serial';
import { compileUntil, waitForTerminalOutput } from './mcp-terminal-wait';
import { BaudRate, MAX_DRIVES } from './protocol';
import { CpmFilesystem, paramsForFormat, inferFormatFromSize } from './cpm-filesystem';
import * as path from 'path';
import * as fs from 'fs/promises';
import { existsSync } from 'fs';

// Track size constant for disk image creation (must match protocol.ts)
const TRACK_SIZE = 137 * 32;

/**
 * Valid baud rate values from the BaudRate enum.
 */
const VALID_BAUD_RATES = Object.values(BaudRate).filter(
  (v): v is number => typeof v === 'number'
);

/**
 * Create and configure the MCP server with all BitsBy8 tools and resources.
 */
export function createMcpServer(deps: Dependencies): McpServer {
  const server = new McpServer({
    // The advertised MCP server identity. The `mcp__<name>__*` tool prefix a
    // client sees comes from the label the client registers this server under,
    // not from here — so re-add the server as `bitsby8` client-side to match.
    name: 'bitsby8',
    version: '2.0.0',
  });

  // ===========================================================================
  // Resources
  // ===========================================================================

  server.resource('status', 'bitsby8://status', async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(getStatus(deps)),
    }],
  }));

  server.resource('drives', 'bitsby8://drives', async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(getDrivesStatus(deps)),
    }],
  }));

  server.resource('images', 'bitsby8://images', async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(await listDiskImagesWithDetails(deps)),
    }],
  }));

  server.resource('terminal', 'bitsby8://terminal', async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(getTerminalStatus(deps)),
    }],
  }));

  // ===========================================================================
  // Tool 1: get_status
  // ===========================================================================

  server.tool(
    'get_status',
    'Get the current FDC+ server status including serial port, drive states, and disk serving status',
    async () => {
      try {
        const status = getStatus(deps);
        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 2: list_serial_ports
  // ===========================================================================

  server.tool(
    'list_serial_ports',
    'List all available serial ports on the system',
    async () => {
      try {
        const ports = await TerminalSerialManager.listPorts();
        return { content: [{ type: 'text', text: JSON.stringify(ports, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 3: configure_serial
  // ===========================================================================

  server.tool(
    'configure_serial',
    'Configure the primary serial port for FDC+ controller communication',
    {
      device: z.string().describe('Serial port device path (e.g. /dev/ttyUSB0)'),
      baudRate: z.number().describe('Baud rate (9600, 19200, 38400, 57600, 76800, 230400, 403200, 460800)'),
    },
    async ({ device, baudRate }) => {
      try {
        if (!VALID_BAUD_RATES.includes(baudRate)) {
          throw new Error(`Baud rate ${baudRate} is not supported. Valid rates: ${VALID_BAUD_RATES.join(', ')}`);
        }

        // Pause the FDC server if running
        if (deps.server && deps.diskServingEnabled) {
          deps.server.stop();
          deps.serverTask = null;
          deps.diskServingEnabled = false;
        }

        // Close existing port if open
        if (deps.serialManager.isOpen()) {
          await deps.serialManager.closePort();
        }

        // Open with new settings
        await deps.serialManager.openPort(device, baudRate as BaudRate);

        // Update runtime config
        if (deps.runtimeConfig) {
          deps.runtimeConfig.port = device;
          deps.runtimeConfig.baud = baudRate;
        } else {
          deps.runtimeConfig = { port: device, baud: baudRate };
        }

        broadcastStatus(deps);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              device,
              baudRate,
              connected: deps.serialManager.isOpen(),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 4: enable_disk_serving
  // ===========================================================================

  server.tool(
    'enable_disk_serving',
    'Start FDC+ disk serving mode to allow the Altair 8800 to access mounted disk images',
    async () => {
      try {
        await enableDiskServing(deps);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, diskServing: { enabled: true } }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 5: disable_disk_serving
  // ===========================================================================

  server.tool(
    'disable_disk_serving',
    'Stop FDC+ disk serving mode',
    async () => {
      try {
        await disableDiskServing(deps);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, diskServing: { enabled: false } }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 6: list_drives
  // ===========================================================================

  server.tool(
    'list_drives',
    'List the state of all FDC+ drives (mounted image, read-only status, head position)',
    async () => {
      try {
        const drives = getDrivesStatus(deps);
        return { content: [{ type: 'text', text: JSON.stringify(drives, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 7: mount_disk
  // ===========================================================================

  server.tool(
    'mount_disk',
    'Mount a disk image file to a specific FDC+ drive',
    {
      drive: z.number().describe('Drive number (0-15)'),
      filename: z.string().describe('Disk image filename (e.g. cpm22.dsk)'),
    },
    async ({ drive, filename }) => {
      try {
        if (drive < 0 || drive >= MAX_DRIVES) {
          throw new Error(`Invalid drive number: ${drive}. Must be 0-${MAX_DRIVES - 1}.`);
        }

        // Validate filename: no path separators or traversal
        if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename: path traversal is not allowed');
        }

        const resolvedPath = safeResolvePath(deps.config.disksDir, filename);
        if (!resolvedPath) {
          throw new Error(`Disk image not found: ${filename}`);
        }

        // Unmount current image if drive is already mounted
        const currentState = deps.driveManager.getDriveState(drive);
        if (currentState && currentState.mounted) {
          await deps.driveManager.unmountDrive(drive);
          await deps.database.clearDriveAssignment(drive);
        }

        // Mount the new image
        await deps.driveManager.mountDrive(drive, resolvedPath);

        // Save to database
        const driveState = deps.driveManager.getDriveState(drive);
        await deps.database.saveDriveAssignment(
          drive,
          filename,
          driveState?.readonly || false
        );

        broadcastStatus(deps);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              drive,
              filename,
              readonly: driveState?.readonly || false,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 8: unmount_disk
  // ===========================================================================

  server.tool(
    'unmount_disk',
    'Unmount the disk image from a specific FDC+ drive',
    {
      drive: z.number().describe('Drive number (0-15)'),
    },
    async ({ drive }) => {
      try {
        if (drive < 0 || drive >= MAX_DRIVES) {
          throw new Error(`Invalid drive number: ${drive}. Must be 0-${MAX_DRIVES - 1}.`);
        }

        await deps.driveManager.unmountDrive(drive);
        await deps.database.clearDriveAssignment(drive);
        broadcastStatus(deps);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, drive, mounted: false }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 9: set_drive_readonly
  // ===========================================================================

  server.tool(
    'set_drive_readonly',
    'Set or clear write protection on a specific FDC+ drive',
    {
      drive: z.number().describe('Drive number (0-15)'),
      readonly: z.boolean().describe('True to write-protect, false to allow writes'),
    },
    async ({ drive, readonly }) => {
      try {
        if (drive < 0 || drive >= MAX_DRIVES) {
          throw new Error(`Invalid drive number: ${drive}. Must be 0-${MAX_DRIVES - 1}.`);
        }

        await deps.driveManager.writeProtect(drive, readonly);

        // Update database if drive is mounted
        const driveState = deps.driveManager.getDriveState(drive);
        if (driveState && driveState.mounted && driveState.filename) {
          await deps.database.saveDriveAssignment(
            drive,
            path.basename(driveState.filename),
            readonly
          );
        }

        broadcastStatus(deps);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, drive, readonly }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 10: list_disk_images
  // ===========================================================================

  server.tool(
    'list_disk_images',
    'List all available disk image files with sizes, descriptions, notes, tags, whether hardware requirements are recorded, and the last run. Optionally filter by tags (all must match) and annotate each image with a compatibility verdict against a machine profile.',
    {
      tags: z.array(z.string()).optional().describe('Only images carrying ALL of these tags (case-insensitive)'),
      compatibleWith: z.string().optional().describe('Profile ref (name, name@version, or preset:<id>); adds a deterministic compat verdict {status, reasons} to each image'),
      hideIncompatible: z.boolean().optional().describe('With compatibleWith, drop images whose verdict is incompatible'),
    },
    async ({ tags, compatibleWith, hideIncompatible }) => {
      try {
        const images = await listDiskImagesFiltered(deps, { tags, compatibleWith, hideIncompatible });
        return { content: [{ type: 'text', text: JSON.stringify(images, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 11: create_disk_image
  // ===========================================================================

  server.tool(
    'create_disk_image',
    'Create a new blank disk image file',
    {
      filename: z.string().describe('Name for the new disk image (without extension)'),
      format: z.enum(['8inch', 'minidisk', '8mb']).describe('Disk format: 8inch = 8-inch floppy (77 tracks, 330 KB), minidisk = 5.25" mini-disk (17 tracks, 75 KB), 8mb = 8 MB hard disk (1863 tracks, ~7.8 MB)'),
      extension: z.enum(['.dsk', '.img', '.ima']).describe('File extension for the disk image'),
    },
    async ({ filename, format, extension }) => {
      try {
        // Validate filename
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }

        const fullFilename = filename.endsWith(extension) ? filename : filename + extension;
        const filePath = path.join(deps.config.disksDir, fullFilename);

        if (existsSync(filePath)) {
          throw new Error(`Disk image already exists: ${fullFilename}`);
        }

        // Calculate size based on format
        let tracks: number;
        switch (format) {
          case '8inch':
            tracks = 77;
            break;
          case 'minidisk':
            tracks = 17;
            break;
          case '8mb':
            tracks = 1863;
            break;
          default:
            throw new Error(`Unknown disk format: ${format}`);
        }

        const size = TRACK_SIZE * tracks;
        const buffer = Buffer.alloc(size, 0);

        await fs.mkdir(deps.config.disksDir, { recursive: true });
        await fs.writeFile(filePath, buffer);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              filename: fullFilename,
              format,
              tracks,
              size,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 11b: upload_disk_image
  // ===========================================================================

  server.tool(
    'upload_disk_image',
    'Import a disk image from base64-encoded bytes into the server\'s disks directory. Use this to install a pre-built .dsk/.img/.ima image (max 10 MB); for a blank image use create_disk_image instead.',
    {
      filename: z.string().describe('Target filename including extension (.dsk, .img, or .ima)'),
      data: z.string().describe('Base64-encoded contents of the disk image file'),
    },
    async ({ filename, data }) => {
      try {
        // Same filename guard as create_disk_image: no traversal / separators.
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }
        if (!isAllowedDiskImageExtension(filename)) {
          throw new Error(`Invalid extension. Allowed: ${DISK_IMAGE_EXTENSIONS.join(', ')}`);
        }

        const filePath = path.join(deps.config.disksDir, filename);
        if (existsSync(filePath)) {
          throw new Error(`Disk image already exists: ${filename}. Delete it first or choose another name.`);
        }

        // Node's base64 decoder silently drops invalid characters, which
        // would let a typo'd payload write a corrupt image. Validate the
        // charset first, then decode.
        const stripped = data.replace(/\s/g, '');
        if (stripped.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
          throw new Error('Invalid base64 data');
        }
        const buffer = Buffer.from(stripped, 'base64');
        if (buffer.length === 0) {
          throw new Error('Decoded disk image is empty');
        }
        if (buffer.length > MAX_DISK_IMAGE_SIZE) {
          throw new Error(`Disk image too large: ${buffer.length} bytes (max ${MAX_DISK_IMAGE_SIZE}).`);
        }

        // Reject executables/archives disguised as disk images.
        const forbiddenLabel = detectForbiddenMagic(buffer.subarray(0, 8));
        if (forbiddenLabel) {
          throw new Error(`Rejected: file appears to be a ${forbiddenLabel} file`);
        }

        await fs.mkdir(deps.config.disksDir, { recursive: true });
        await fs.writeFile(filePath, buffer);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              filename,
              size: buffer.length,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 12: clone_disk_image
  // ===========================================================================

  server.tool(
    'clone_disk_image',
    'Create a copy of an existing disk image',
    {
      filename: z.string().describe('Disk image filename to clone'),
    },
    async ({ filename }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }

        const sourcePath = safeResolvePath(deps.config.disksDir, filename);
        if (!sourcePath) {
          throw new Error(`Disk image not found: ${filename}`);
        }

        // Generate clone name
        const ext = path.extname(filename);
        const base = path.basename(filename, ext);
        let cloneName = `${base}_copy${ext}`;
        let counter = 1;
        while (existsSync(path.join(deps.config.disksDir, cloneName))) {
          counter++;
          cloneName = `${base}_copy${counter}${ext}`;
        }

        const destPath = path.join(deps.config.disksDir, cloneName);
        await fs.copyFile(sourcePath, destPath);
        await cascadeDiskClone(deps, filename, cloneName);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              source: filename,
              clone: cloneName,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 13: delete_disk_image
  // ===========================================================================

  server.tool(
    'delete_disk_image',
    'Delete a disk image file (fails if currently mounted on any drive)',
    {
      filename: z.string().describe('Disk image filename to delete'),
    },
    async ({ filename }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }

        // Check if mounted
        const mountedDrive = isDiskMounted(deps, filename);
        if (mountedDrive !== false) {
          throw new Error(`Cannot delete: disk image is mounted on drive ${mountedDrive}`);
        }

        const filePath = safeResolvePath(deps.config.disksDir, filename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${filename}`);
        }

        await fs.unlink(filePath);

        // Drop every per-image row and in-memory binding (shared with REST —
        // this used to miss profile startup-disk bindings).
        await cascadeDiskDelete(deps, filename);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, deleted: filename }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 13b: format_disk_image
  // ===========================================================================

  server.tool(
    'format_disk_image',
    'Erase a disk image and lay down a fresh, empty CP/M filesystem. Destroys ALL data on the image. Fails if the image is mounted on any drive. Omit `format` to keep the image\'s current geometry.',
    {
      filename: z.string().describe('Disk image filename to format (e.g. cpm22.dsk)'),
      format: z.enum(['8inch', 'minidisk', '8mb']).optional()
        .describe('Target format. Omit to infer from the current image size (keeps existing geometry).'),
    },
    async ({ filename, format }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }

        // Refuse if mounted anywhere — same guard as delete_disk_image
        // and the HTTP reformat route.
        const mountedDrive = isDiskMounted(deps, filename);
        if (mountedDrive !== false) {
          throw new Error(`Cannot format: disk image is mounted on drive ${mountedDrive}. Unmount it first.`);
        }

        const filePath = safeResolvePath(deps.config.disksDir, filename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${filename}`);
        }

        // Explicit format wins; otherwise infer from current size so a
        // reformat preserves the image's existing geometry.
        let fmt = format as string | undefined;
        if (!fmt) {
          const stats = await fs.stat(filePath);
          fmt = inferFormatFromSize(stats.size) ?? undefined;
        }
        const params = fmt ? paramsForFormat(fmt) : null;
        if (!params) {
          throw new Error('Could not determine disk format from size — pass format explicitly: 8inch, minidisk, or 8mb.');
        }

        const image = CpmFilesystem.formatImage(params);
        await fs.writeFile(filePath, image);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, filename, format: fmt, size: image.length }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tools 13c–13f: disk snapshots
  // ===========================================================================

  server.tool(
    'snapshot_disk_image',
    'Create a point-in-time snapshot (full copy) of a disk image. Allowed while the disk is mounted. Snapshots can be listed, rolled back to, and deleted.',
    {
      filename: z.string().describe('Disk image filename to snapshot (e.g. cpm22.dsk)'),
      label: z.string().optional().describe('Optional human-readable label for the snapshot'),
    },
    async ({ filename, label }) => {
      try {
        const snapshot = await createSnapshot(deps, filename, label ?? '');
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, snapshot }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_disk_snapshots',
    'List all snapshots for a disk image, newest first',
    {
      filename: z.string().describe('Disk image filename'),
    },
    async ({ filename }) => {
      try {
        const snapshots = await listSnapshots(deps, filename);
        return {
          content: [{ type: 'text', text: JSON.stringify({ snapshots }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'rollback_disk_image',
    'Roll a disk image back to a snapshot, overwriting its current contents. Fails if the disk is mounted on any drive.',
    {
      filename: z.string().describe('Disk image filename to roll back'),
      snapshotId: z.string().describe('Snapshot id (from list_disk_snapshots)'),
    },
    async ({ filename, snapshotId }) => {
      try {
        await rollbackSnapshot(deps, filename, snapshotId);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, filename, snapshotId }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_disk_snapshot',
    'Delete a single snapshot of a disk image',
    {
      filename: z.string().describe('Disk image filename the snapshot belongs to'),
      snapshotId: z.string().describe('Snapshot id (from list_disk_snapshots)'),
    },
    async ({ filename, snapshotId }) => {
      try {
        await deleteSnapshot(deps, filename, snapshotId);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, snapshotId }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_disk_write_policy',
    "Get a disk image's behavior when the guest writes to it while mounted read-only: 'inherit' (follow the global default), 'error' (fail writes), or 'transient' (redirect writes to a throwaway copy-on-write scratch, keeping the master pristine).",
    {
      filename: z.string().describe('Disk image filename'),
    },
    async ({ filename }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }
        const onReadonlyWrite = await deps.database.getDiskPolicy(filename);
        return {
          content: [{ type: 'text', text: JSON.stringify({ filename, onReadonlyWrite }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_disk_write_policy',
    "Set a disk image's read-only-write policy. 'transient' backs the read-only image with a copy-on-write scratch so guest writes succeed without changing the master; 'error' fails such writes; 'inherit' follows the global readonlyWritePolicy default.",
    {
      filename: z.string().describe('Disk image filename'),
      onReadonlyWrite: z.enum(['inherit', 'error', 'transient']).describe('Policy to apply'),
    },
    async ({ filename, onReadonlyWrite }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }
        await deps.database.setDiskPolicy(filename, onReadonlyWrite);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, filename, onReadonlyWrite }, null, 2) }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Multi-client serving: settings, per-client drive bays, transient keep.
  // NOTE: mutating tools update the DB + registry; the running daemon's live
  // sessions re-sync only when this MCP server runs in-process (MCP-over-HTTP).
  // Over stdio (a separate process) the changes persist but won't live-update a
  // separately-running daemon until it reloads.
  // ===========================================================================

  server.tool(
    'get_multi_client_settings',
    'Get multi-client disk serving settings: whether multiple virtual clients may connect at once (each with its own copy-on-write disk fork), and which client writes the base image directly (writeMaster: a clientId, "serial", or "none").',
    {},
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await getMultiClientSettings(deps), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_multi_client_settings',
    'Update multi-client serving settings. Disabling is refused while more than one client is connected. writeMaster names the client that writes the base image directly (others splinter).',
    {
      multiClientServing: z.boolean().optional().describe('Enable/disable concurrent multi-client serving'),
      writeMaster: z.string().optional().describe('clientId, "serial" (default), or "none"'),
    },
    async ({ multiClientServing, writeMaster }) => {
      try {
        const result = await applyMultiClientSettings(deps, { multiClientServing, writeMaster });
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // USB keyboard capture (physical keyboard on the Pi → terminal serial port).
  // ===========================================================================

  server.tool(
    'get_keyboard_capture',
    'Get USB keyboard capture settings and status: a keyboard plugged into the server (Linux/Raspberry Pi) typing straight into the terminal serial port. Returns the live overrides (keyboardCaptureEnabled/keyboardCaptureDevice, null = inherit the config-file default), the file defaults, detected keyboards, and live status (state, grabbed, keysSent, keysDropped, lastError).',
    {},
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await getKeyboardSettings(deps), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_keyboard_capture',
    'Turn USB keyboard capture on/off or pick the keyboard, live. Pass null to fall back to the config-file default. Over stdio MCP (a separate process) the change persists but only takes effect when the daemon reconfigures or restarts.',
    {
      keyboardCaptureEnabled: z.boolean().nullable().optional().describe('true/false, or null to inherit the config default'),
      keyboardCaptureDevice: z
        .string()
        .nullable()
        .optional()
        .describe("'auto', a path under /dev/input/ (e.g. /dev/input/by-id/...-event-kbd), or null to inherit"),
    },
    async ({ keyboardCaptureEnabled, keyboardCaptureDevice }) => {
      try {
        const result = await applyKeyboardSettings(deps, { keyboardCaptureEnabled, keyboardCaptureDevice });
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_clients',
    'List known + connected virtual clients with their per-drive effective mounts (override vs inherited global), connected/master flags, and dirty splinter state.',
    {},
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await listClients(deps), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_client_name',
    'Set a friendly name for a persistent client id.',
    {
      clientId: z.string().describe('Persistent client id'),
      name: z.string().describe('Friendly name'),
    },
    async ({ clientId, name }) => {
      try {
        await setClientName(deps, clientId, name);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, clientId, name }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_client_drive',
    "Set a client's per-drive mount override (wins over the global mount for that client). Validates the image exists. Drives are 0-3.",
    {
      clientId: z.string().describe('Persistent client id'),
      drive: z.number().int().describe('Drive number (0-3)'),
      filename: z.string().describe('Disk image filename to mount for this client'),
      readonly: z.boolean().optional().describe('Mount read-only (default false)'),
    },
    async ({ clientId, drive, filename, readonly }) => {
      try {
        await setClientDrive(deps, clientId, drive, filename, !!readonly);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, clientId, drive, filename, readonly: !!readonly }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'clear_client_drive',
    "Clear a client's per-drive override so that drive inherits the global mount again.",
    {
      clientId: z.string().describe('Persistent client id'),
      drive: z.number().int().describe('Drive number (0-3)'),
    },
    async ({ clientId, drive }) => {
      try {
        await clearClientDrive(deps, clientId, drive);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, clientId, drive }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'forget_client',
    "Forget a client: clear its drive overrides, discard its splinters (files + rows), and remove its name.",
    {
      clientId: z.string().describe('Persistent client id'),
    },
    async ({ clientId }) => {
      try {
        await forgetClient(deps, clientId);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, clientId }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'commit_client_splinter',
    "Commit a client's private copy-on-write splinter for a drive back onto its shared master image (hot-swap in place: live readers are reloaded onto the new contents, and client splinters re-attach keeping their own writes). Refused only when the base is held read-write by a live master-write path (an operator drive mounted read-write, or the connected master-write client).",
    {
      clientId: z.string().describe('Persistent client id'),
      drive: z.number().int().describe('Drive number backed by a persistent splinter'),
    },
    async ({ clientId, drive }) => {
      try {
        const result = await commitClientSplinter(deps, clientId, drive);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'save_client_splinter_as_disk',
    "Save a client's copy-on-write splinter for a drive as a brand-new named disk image in the library, without touching the live master. The name is suffixed on collision; the extension defaults to the master's if omitted.",
    {
      clientId: z.string().describe('Persistent client id'),
      drive: z.number().int().describe('Drive number backed by a persistent splinter'),
      name: z.string().describe('New disk image name (e.g. game-edited or game-edited.dsk)'),
    },
    async ({ clientId, drive, name }) => {
      try {
        const result = await saveClientSplinterAsDisk(deps, clientId, drive, name);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'save_client_splinter_snapshot',
    "Save a client's current copy-on-write splinter for a drive as a snapshot of its master image, without touching the master or the splinter.",
    {
      clientId: z.string().describe('Persistent client id'),
      drive: z.number().int().describe('Drive number backed by a persistent splinter'),
      label: z.string().optional().describe('Optional snapshot label'),
    },
    async ({ clientId, drive, label }) => {
      try {
        const snapshot = await saveClientSplinterSnapshot(deps, clientId, drive, label ?? '');
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, snapshot }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'commit_transient',
    "Commit a transient (copy-on-write) drive's changes back onto its master image. Refused if the same master is mounted on another drive.",
    {
      drive: z.number().int().describe('Drive number backed by a transient scratch'),
    },
    async ({ drive }) => {
      try {
        const result = await commitTransientDrive(deps, drive);
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'save_transient_snapshot',
    "Save a transient drive's current copy-on-write scratch as a snapshot of its master image, without touching the master.",
    {
      drive: z.number().int().describe('Drive number backed by a transient scratch'),
      label: z.string().optional().describe('Optional snapshot label'),
    },
    async ({ drive, label }) => {
      try {
        const snapshot = await saveTransientSnapshot(deps, drive, label ?? '');
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, snapshot }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 14: update_disk_notes
  // ===========================================================================

  server.tool(
    'update_disk_notes',
    'Update the description and/or notes metadata for a disk image',
    {
      filename: z.string().describe('Disk image filename'),
      description: z.string().optional().describe('Short description of the disk image'),
      notes: z.string().optional().describe('Longer notes about the disk image contents'),
    },
    async ({ filename, description, notes }) => {
      try {
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          throw new Error('Invalid filename');
        }

        // Verify the disk image exists
        const filePath = safeResolvePath(deps.config.disksDir, filename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${filename}`);
        }

        // Get existing notes to preserve unset fields
        const existing = await deps.database.getDiskNote(filename);
        const newDescription = description !== undefined ? description : (existing?.description || '');
        const newNotes = notes !== undefined ? notes : (existing?.notes || '');

        await deps.database.upsertDiskNote(filename, newDescription, newNotes);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              filename,
              description: newDescription,
              notes: newNotes,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Disk-image metadata: tags, hardware requirements, run history, matching
  // ===========================================================================

  const mcpOk = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });
  const mcpErr = (error: unknown) => ({
    content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
    isError: true,
  });

  const cardRequirementSchema = z.object({
    name: z.string().describe('Catalog card name, any version (e.g. imsai-sio2)'),
    config: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional()
      .describe('Config pins the image depends on, e.g. {"basePortA": 16} or {"basePortA": "0x10"}'),
    optional: z.boolean().optional().describe('Nice-to-have: missing it is a partial match, not incompatible'),
    note: z.string().optional(),
  });

  server.tool(
    'get_disk_metadata',
    'Get a disk image\'s tags, hardware requirements (catalog cards + config pins, CPU, min RAM; null if none recorded), and run history (which machine profile it ran with, with any linked postmortem verdict — advisory, not fact).',
    { filename: z.string().describe('Disk image filename') },
    async ({ filename }) => {
      try {
        return mcpOk(await getDiskMetadata(deps, filename));
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'set_disk_tags',
    'Replace a disk image\'s free-form tags (trimmed, de-duplicated case-insensitively; an empty list clears them).',
    {
      filename: z.string().describe('Disk image filename'),
      tags: z.array(z.string()).describe('The complete tag set, e.g. ["cpm22", "imsai", "games"]'),
    },
    async ({ filename, tags }) => {
      try {
        return mcpOk({ filename, tags: await setDiskTags(deps, filename, tags) });
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'set_disk_requirements',
    'Record the hardware a disk image needs to boot, in Machine Profile terms: catalog cards by name with optional config pins (e.g. imsai-sio2 with basePortA=0x10), CPU kind, and minimum contiguous RAM. Card names and pin keys are validated against the Catalog. Pass clear=true to remove requirements. Use draft_disk_requirements to start from a profile or a recorded run.',
    {
      filename: z.string().describe('Disk image filename'),
      cpuKind: z.enum(['i8080', 'z80']).optional(),
      minRamKB: z.number().int().optional().describe('Minimum contiguous RAM from 0000H, in KB'),
      cards: z.array(cardRequirementSchema).optional(),
      clear: z.boolean().optional().describe('Remove the requirements instead of setting them'),
    },
    async ({ filename, cpuKind, minRamKB, cards, clear }) => {
      try {
        if (clear) {
          await clearDiskRequirements(deps, filename);
          return mcpOk({ filename, requirements: null });
        }
        return mcpOk({
          filename,
          requirements: await setDiskRequirements(deps, filename, { cpuKind, minRamKB, cards: cards ?? [] }),
        });
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'draft_disk_requirements',
    'Draft (do NOT save) hardware requirements for a disk image from a recorded run (runId, from get_disk_metadata) or a profile ref: non-memory, non-CPU cards with their port/address config pinned, plus CPU and contiguous RAM. Prune it, then call set_disk_requirements.',
    {
      filename: z.string().describe('Disk image filename'),
      runId: z.number().int().optional().describe('A run id from this image\'s history'),
      profileRef: z.string().optional().describe('Profile ref (name, name@version, or preset:<id>)'),
    },
    async ({ filename, runId, profileRef }) => {
      try {
        if (runId !== undefined) return mcpOk({ requirements: await draftRequirementsFromRun(deps, filename, runId) });
        if (profileRef) return mcpOk({ requirements: await draftRequirementsFromProfile(deps, profileRef) });
        throw new Error('runId or profileRef is required');
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'export_disk_archive',
    'Export disk images with their metadata (description, notes, write policy, tags, hardware requirements, sha256) as a base64-encoded zip: disks/<filename> plus bitsby8-disks.json. Run history and profile bindings are not included.',
    {
      filenames: z.array(z.string()).min(1).max(64).describe('Disk image filenames to export'),
    },
    async ({ filenames }) => {
      try {
        const { zip, manifest } = await exportDiskArchive(deps, filenames);
        return mcpOk({
          bytes: zip.length,
          images: manifest.images.map((i) => ({ filename: i.filename, size: i.size, tags: i.tags })),
          zipBase64: Buffer.from(zip).toString('base64'),
        });
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'import_disk_archive',
    'Import disk images from a base64-encoded zip: a bitsby8 disk archive (images + metadata) or a plain zip of .dsk/.img/.ima files. Images are size-checked, sniffed and checksum-verified; requirements naming cards this Catalog lacks are dropped with a warning. onConflict: rename (default, keeps both), skip, or overwrite (refused when mounted).',
    {
      zipBase64: z.string().describe('Base64-encoded .zip'),
      onConflict: z.enum(['rename', 'skip', 'overwrite']).optional(),
    },
    async ({ zipBase64, onConflict }) => {
      try {
        const stripped = zipBase64.replace(/\s/g, '');
        if (!stripped || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) throw new Error('Invalid base64 data');
        return mcpOk(await importDiskArchive(deps, new Uint8Array(Buffer.from(stripped, 'base64')), { onConflict }));
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'find_disk_images_for_profile',
    'Rank every disk image against a machine profile: compatible → partial → unknown (no requirements recorded) → incompatible, with a reason per requirement (e.g. "imsai-sio2 (sio): basePortA is 0x02, image needs 0x10"). Images that already ran with this profile come first within each group. Deterministic and advisory — never blocks mounting.',
    {
      profileRef: z.string().describe('Profile ref (name, name@version, or preset:<id>)'),
      includeIncompatible: z.boolean().optional().describe('Include incompatible images (default false)'),
    },
    async ({ profileRef, includeIncompatible }) => {
      try {
        const ranked = await rankImagesForProfile(deps, profileRef);
        return mcpOk(includeIncompatible ? ranked : ranked.filter((r) => r.compat.status !== 'incompatible'));
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  // ===========================================================================
  // Tool 15: get_cpm_disk_info
  // ===========================================================================

  server.tool(
    'get_cpm_disk_info',
    'Get CP/M filesystem information (parameters, free space) for a disk image',
    {
      diskFilename: z.string().describe('Disk image filename'),
    },
    async ({ diskFilename }) => {
      try {
        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const params = cpmFs.getParams();
        const freeSpace = cpmFs.getFreeSpace();

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              filename: diskFilename,
              params,
              freeSpace,
              mounted: isDiskMounted(deps, diskFilename),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 16: list_cpm_files
  // ===========================================================================

  server.tool(
    'list_cpm_files',
    'List all files on a CP/M disk image with sizes and attributes',
    {
      diskFilename: z.string().describe('Disk image filename'),
    },
    async ({ diskFilename }) => {
      try {
        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const files = cpmFs.listFiles();

        const result = files.map(f => ({
          user: f.user,
          filename: f.filename.trimEnd(),
          extension: f.extension.trimEnd(),
          name: `${f.filename.trimEnd()}.${f.extension.trimEnd()}`,
          size: f.size,
          readonly: f.readonly,
          system: f.system,
          archive: f.archive,
        }));

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 17: read_cpm_file
  // ===========================================================================

  server.tool(
    'read_cpm_file',
    'Read a file from a CP/M disk image (returns content as base64)',
    {
      diskFilename: z.string().describe('Disk image filename'),
      cpmFilename: z.string().describe('CP/M filename (e.g. HELLO.BAS or 0:HELLO.BAS)'),
    },
    async ({ diskFilename, cpmFilename }) => {
      try {
        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const parsed = CpmFilesystem.parseFilenameParam(cpmFilename);
        const fileData = cpmFs.readFile(parsed.filename, parsed.extension, parsed.user);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              diskFilename,
              cpmFilename: `${parsed.filename.trimEnd()}.${parsed.extension.trimEnd()}`,
              user: parsed.user,
              size: fileData.length,
              data: fileData.toString('base64'),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 18: write_cpm_file
  // ===========================================================================

  server.tool(
    'write_cpm_file',
    'Write a file to a CP/M disk image from inline base64 data. ' +
      'PREFER write_cpm_file_from_upload for anything but a few hundred bytes: ' +
      'this tool requires the entire file to be passed as a base64 string in the ' +
      '`data` argument, which the calling model must generate token-by-token. ' +
      'A 16 KB file expands to ~22,000 base64 characters (~8,700 output tokens), ' +
      'so large writes are slow and expensive even though the server-side write ' +
      'is instant. Use this tool only for small, model-generated content.',
    {
      diskFilename: z.string().describe('Disk image filename'),
      cpmFilename: z.string().describe('CP/M filename (e.g. HELLO.BAS or 0:HELLO.BAS)'),
      data: z.string().describe('File content as a base64-encoded string'),
    },
    async ({ diskFilename, cpmFilename, data }) => {
      try {
        // Check if the disk is mounted - writing to a mounted disk is unsafe
        const mountedDrive = isDiskMounted(deps, diskFilename);
        if (mountedDrive !== false) {
          throw new Error(`Cannot modify: disk image is mounted on drive ${mountedDrive}`);
        }

        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const parsed = CpmFilesystem.parseFilenameParam(cpmFilename);
        const fileData = Buffer.from(data, 'base64');

        cpmFs.writeFile(parsed.filename, parsed.extension, fileData, parsed.user);

        // Write the modified image back to disk
        await fs.writeFile(filePath, cpmFs.getImageData());

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              diskFilename,
              cpmFilename: `${parsed.filename.trimEnd()}.${parsed.extension.trimEnd()}`,
              user: parsed.user,
              size: fileData.length,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 18b: list_uploads
  // ===========================================================================

  server.tool(
    'list_uploads',
    'List files staged in the server\'s uploads directory. These files can be ' +
      'written into a CP/M disk image with write_cpm_file_from_upload WITHOUT ' +
      'transferring their bytes through the model. Drop a file into the uploads ' +
      'directory (or POST it to the REST upload endpoint) first, then reference ' +
      'it here by name.',
    async () => {
      try {
        const uploadsDir = deps.config.uploadsDir;
        if (!uploadsDir) {
          throw new Error('Uploads directory is not configured on this server.');
        }
        if (!existsSync(uploadsDir)) {
          return { content: [{ type: 'text', text: JSON.stringify({ uploadsDir, files: [] }, null, 2) }] };
        }

        const names = await fs.readdir(uploadsDir);
        const files = [];
        for (const name of names) {
          const resolved = safeResolvePath(uploadsDir, name);
          if (!resolved) continue; // skip symlink escapes / vanished entries
          const st = await fs.stat(resolved);
          if (!st.isFile()) continue;
          files.push({ name, size: st.size });
        }

        return { content: [{ type: 'text', text: JSON.stringify({ uploadsDir, files }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 18c: write_cpm_file_from_upload
  // ===========================================================================

  server.tool(
    'write_cpm_file_from_upload',
    'Write a file to a CP/M disk image by copying it from the server\'s uploads ' +
      'directory. This is the PREFERRED way to put a real file onto a disk: the ' +
      'file bytes never pass through the model, so it is fast and cheap regardless ' +
      'of file size (unlike write_cpm_file, which needs inline base64). ' +
      'Workflow for a Claude Code client: (1) place the source file in the server\'s ' +
      'uploads directory — either drop it there directly or POST it to the REST ' +
      'upload endpoint; (2) call list_uploads to confirm the name; ' +
      '(3) call this tool with uploadFilename set to that name. The disk image must ' +
      'not be mounted on a drive.',
    {
      diskFilename: z.string().describe('Destination disk image filename (in the disks directory)'),
      cpmFilename: z.string().describe('CP/M filename to create (e.g. HELLO.BAS or 0:HELLO.BAS)'),
      uploadFilename: z.string().describe('Name of the source file in the uploads directory (see list_uploads)'),
    },
    async ({ diskFilename, cpmFilename, uploadFilename }) => {
      try {
        // Writing to a mounted disk is unsafe — the daemon may be serving it.
        const mountedDrive = isDiskMounted(deps, diskFilename);
        if (mountedDrive !== false) {
          throw new Error(`Cannot modify: disk image is mounted on drive ${mountedDrive}`);
        }

        const uploadsDir = deps.config.uploadsDir;
        if (!uploadsDir) {
          throw new Error('Uploads directory is not configured on this server.');
        }

        // Confine the source to the uploads directory (blocks traversal / symlink escape).
        const sourcePath = safeResolvePath(uploadsDir, uploadFilename);
        if (!sourcePath) {
          throw new Error(`Upload not found: ${uploadFilename}`);
        }

        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const fileData = await fs.readFile(sourcePath);
        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const parsed = CpmFilesystem.parseFilenameParam(cpmFilename);

        cpmFs.writeFile(parsed.filename, parsed.extension, fileData, parsed.user);

        await fs.writeFile(filePath, cpmFs.getImageData());

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              diskFilename,
              cpmFilename: `${parsed.filename.trimEnd()}.${parsed.extension.trimEnd()}`,
              uploadFilename,
              user: parsed.user,
              size: fileData.length,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 19: delete_cpm_file
  // ===========================================================================

  server.tool(
    'delete_cpm_file',
    'Delete a file from a CP/M disk image',
    {
      diskFilename: z.string().describe('Disk image filename'),
      cpmFilename: z.string().describe('CP/M filename to delete (e.g. HELLO.BAS or 0:HELLO.BAS)'),
    },
    async ({ diskFilename, cpmFilename }) => {
      try {
        // Check if the disk is mounted
        const mountedDrive = isDiskMounted(deps, diskFilename);
        if (mountedDrive !== false) {
          throw new Error(`Cannot modify: disk image is mounted on drive ${mountedDrive}`);
        }

        const filePath = safeResolvePath(deps.config.disksDir, diskFilename);
        if (!filePath) {
          throw new Error(`Disk image not found: ${diskFilename}`);
        }

        const imageData = await fs.readFile(filePath);
        const cpmFs = new CpmFilesystem(imageData);
        const parsed = CpmFilesystem.parseFilenameParam(cpmFilename);

        cpmFs.deleteFile(parsed.filename, parsed.extension, parsed.user);

        // Write the modified image back to disk
        await fs.writeFile(filePath, cpmFs.getImageData());

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              diskFilename,
              deleted: `${parsed.filename.trimEnd()}.${parsed.extension.trimEnd()}`,
              user: parsed.user,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 20: get_terminal_status
  // ===========================================================================

  server.tool(
    'get_terminal_status',
    'Get the terminal serial port connection state and configuration, including `terminalType` — the dialect (vt102 | vt52 | adm3a) whose escapes read_terminal_output returns',
    async () => {
      try {
        const terminalType = await resolveSerialTerminalType(deps);
        const status = { ...getTerminalStatus(deps), terminalType, terminalTypeHint: TERMINAL_TYPE_HINT[terminalType] };
        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 21: list_terminal_ports
  // ===========================================================================

  server.tool(
    'list_terminal_ports',
    'List available serial ports for terminal connection',
    async () => {
      try {
        const ports = await TerminalSerialManager.listPorts();
        return { content: [{ type: 'text', text: JSON.stringify(ports, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 22: open_terminal
  // ===========================================================================

  server.tool(
    'open_terminal',
    'Open a terminal serial port connection to the Altair 8800',
    {
      device: z.string().describe('Serial port device path (e.g. /dev/ttyUSB1)'),
      baudRate: z.number().optional().describe('Baud rate (default: 9600)'),
      terminalType: TerminalTypeSchema.optional().describe(
        "Dialect the software on the far end is installed for: vt102 (ANSI), vt52, adm3a. Saved as the serial terminal's live setting (also changes the web console and USB keyboard).",
      ),
    },
    async ({ device, baudRate, terminalType }) => {
      try {
        const config: { baudRate?: number } = {};
        if (baudRate !== undefined) {
          config.baudRate = baudRate;
        }

        await deps.terminalManager.openPort(device, config as any);
        if (terminalType !== undefined) await applyTerminalSettings(deps, { terminalType });

        // Save preferred settings
        deps.preferredTerminalSettings.port = device;
        if (baudRate !== undefined) {
          deps.preferredTerminalSettings.baud = baudRate;
        }

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              device,
              baudRate: deps.terminalManager.getConfig().baudRate,
              connected: deps.terminalManager.isOpen(),
              terminalType: await resolveSerialTerminalType(deps),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 23: close_terminal
  // ===========================================================================

  server.tool(
    'close_terminal',
    'Close the terminal serial port connection',
    async () => {
      try {
        await deps.terminalManager.closePort();
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, connected: false }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 24: send_to_terminal
  // ===========================================================================

  server.tool(
    'send_to_terminal',
    [
      'Send text to the Altair 8800 via the terminal serial port. A CR (0x0D) is appended automatically so CP/M executes the command — send "DIR", not "DIR\\n". Use lineEnding="raw" to suppress all conversion. Or pass `keys` (instead of `text`) to press named cursor/function keys.',
      '',
      'For most workflows prefer `run_terminal_command`, which sends and waits for the next prompt in a single round trip.',
    ].join('\n'),
    {
      text: z.string().optional().describe('Text to send (e.g. "DIR"). A line terminator is appended automatically unless lineEnding is "raw".'),
      keys: z.array(NamedKeySchema).optional().describe(
        'Named keys to press instead of `text` (e.g. ["up","up","right"]), encoded for the serial terminal\'s terminalType — up is ESC [ A on vt102, ESC A on vt52, ^K on adm3a.',
      ),
      lineEnding: z.enum(['cr', 'lf', 'crlf', 'raw']).optional().describe('Line ending mode: cr (default, CP/M), lf, crlf, raw (no conversion, no append)'),
    },
    async ({ text, keys, lineEnding }) => {
      try {
        if (!deps.terminalManager.isOpen()) {
          throw new Error('Terminal serial port is not open');
        }

        const buf = encodeConsoleInput(
          { text, keys, lineEnding: lineEnding as LineEnding },
          'cr',
          await resolveSerialTerminalType(deps),
        );

        await deps.terminalManager.write(buf);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              bytesSent: buf.length,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 25: clear_terminal_buffer
  // ===========================================================================

  server.tool(
    'clear_terminal_buffer',
    'Clear the MCP terminal receive buffer. Call this before sending a command so read_terminal_output only returns output from that command.',
    async () => {
      try {
        deps.terminalManager.clearMcpBuffer();
        return { content: [{ type: 'text', text: JSON.stringify({ success: true }) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 26: read_terminal_output
  // ===========================================================================

  server.tool(
    'read_terminal_output',
    [
      'Read bytes received from the Altair terminal serial port. Returns as soon as any of these fires (whichever comes first):',
      '  • the buffer matches `until` (or the default CP/M/BASIC prompt regex when `awaitPrompt=true`)',
      '  • no new bytes arrive for `idleMs`',
      '  • `waitMs` elapses (hard safety cap).',
      '',
      'Prefer `awaitPrompt=true` over guessing waitMs — the tool returns the instant `A>`, `Ok`, or `READY` reappears, so simple commands finish in tens of ms instead of a fixed budget.',
      '',
      'Typical flow: `send_to_terminal("DIR")` → `read_terminal_output({ clearFirst: false, awaitPrompt: true })`. Or use the compound `run_terminal_command` in a single call.',
    ].join('\n'),
    {
      clearFirst: z.boolean().optional().describe('Flush the buffer before waiting (default false)'),
      waitMs: z.number().min(0).max(30000).optional().describe('Hard safety cap in ms. Default 0 when no matcher is set (returns immediately); 5000 when `awaitPrompt` or `until` is set.'),
      idleMs: z.number().min(50).max(10000).optional().describe('Return once no new bytes arrive for this many ms. Default 200.'),
      awaitPrompt: z.boolean().optional().describe('Return as soon as a CP/M `A>`..`P>`, MBASIC `Ok`, or `READY` prompt appears. Preferred over guessing waitMs.'),
      until: z.string().optional().describe('Explicit regex to match against the accumulated buffer. Overrides `awaitPrompt` when both are set.'),
    },
    async ({ clearFirst, waitMs, idleMs, awaitPrompt, until }) => {
      try {
        if (clearFirst) deps.terminalManager.clearMcpBuffer();

        const untilRe = until ? compileUntil(until) : undefined;
        const { output, matched, reason } = await waitForTerminalOutput(deps.terminalManager, {
          waitMs,
          idleMs,
          awaitPrompt,
          until: untilRe,
        });

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              bytes: output.length,
              matched,
              reason,
              output: output.toString('latin1'),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 26b: run_terminal_command
  // ===========================================================================

  server.tool(
    'run_terminal_command',
    [
      'Compound helper: clear buffer, send `text` to the terminal (CR appended by default), wait for the next prompt, and return the captured output. One round trip instead of three.',
      '',
      'Defaults are tuned for interactive CP/M — `awaitPrompt=true`, `waitMs=5000`, `idleMs=200`. Bump `waitMs` for long-running programs (SURVEY, disk-heavy operations); pass `awaitPrompt=false` for fire-and-forget writes.',
    ].join('\n'),
    {
      text: z.string().describe('Command to send (e.g. "DIR"). Line terminator is appended automatically unless lineEnding is "raw".'),
      lineEnding: z.enum(['cr', 'lf', 'crlf', 'raw']).optional().describe('Line ending mode: cr (default, CP/M), lf, crlf, raw (no conversion, no append)'),
      waitMs: z.number().min(0).max(30000).optional().describe('Hard safety cap in ms. Default 5000.'),
      idleMs: z.number().min(50).max(10000).optional().describe('Return once no new bytes arrive for this many ms. Default 200.'),
      awaitPrompt: z.boolean().optional().describe('Return as soon as a CP/M `A>`..`P>`, MBASIC `Ok`, or `READY` prompt appears. Default true.'),
      until: z.string().optional().describe('Explicit regex to match against the accumulated buffer. Overrides `awaitPrompt`.'),
    },
    async ({ text, lineEnding, waitMs, idleMs, awaitPrompt, until }) => {
      try {
        if (!deps.terminalManager.isOpen()) {
          throw new Error('Terminal serial port is not open');
        }

        const buf = encodeConsoleInput({ text, lineEnding: lineEnding as LineEnding }, 'cr');

        deps.terminalManager.clearMcpBuffer();
        await deps.terminalManager.write(buf);

        const untilRe = until ? compileUntil(until) : undefined;
        const { output, matched, reason } = await waitForTerminalOutput(deps.terminalManager, {
          waitMs,
          idleMs,
          awaitPrompt: awaitPrompt ?? true,
          until: untilRe,
        });

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              bytesSent: buf.length,
              bytes: output.length,
              matched,
              reason,
              output: output.toString('latin1'),
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 27: list_scripts
  // ===========================================================================

  server.tool(
    'list_scripts',
    'List available script files that can be replayed to the terminal',
    async () => {
      try {
        await fs.mkdir(deps.config.scriptsDir, { recursive: true });
        const files = await fs.readdir(deps.config.scriptsDir);
        const scripts = await Promise.all(
          files.filter(f => !f.startsWith('.')).map(async (name) => {
            try {
              const stat = await fs.stat(path.join(deps.config.scriptsDir, name));
              return { name, size: stat.size };
            } catch {
              return { name, size: 0 };
            }
          })
        );
        return { content: [{ type: 'text', text: JSON.stringify(scripts, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 25b: read_script
  // ===========================================================================

  server.tool(
    'read_script',
    'Read a script file from the scripts directory. Returns the text for .txt scripts; other (binary) scripts return metadata only.',
    {
      scriptName: z.string().describe('Script filename to read (e.g. boot.txt)'),
    },
    async ({ scriptName }) => {
      try {
        if (!scriptName || scriptName.includes('/') || scriptName.includes('\\') || scriptName.includes('..')) {
          throw new Error('Invalid script name');
        }
        const filePath = safeResolvePath(deps.config.scriptsDir, scriptName);
        if (!filePath) {
          throw new Error(`Script not found: ${scriptName}`);
        }
        const stat = await fs.stat(filePath);
        // Mirror the HTTP GET semantics: text content only for .txt;
        // binary scripts return metadata (their bytes are meant to be
        // sent via raw/xmodem replay, not read as text).
        if (scriptName.endsWith('.txt')) {
          const content = await fs.readFile(filePath, 'utf-8');
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ name: scriptName, size: stat.size, binary: false, content }, null, 2),
            }],
          };
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              name: scriptName,
              size: stat.size,
              binary: true,
              note: 'Binary script — content not returned. Send it with start_replay (raw or xmodem).',
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 25c: write_script
  // ===========================================================================

  server.tool(
    'write_script',
    'Create or overwrite a text script in the scripts directory. Refuses to clobber an existing script unless overwrite is true. Binary scripts must be uploaded over HTTP, not written here.',
    {
      scriptName: z.string().describe('Script filename to write (e.g. boot.txt)'),
      content: z.string().describe('UTF-8 text content of the script'),
      overwrite: z.boolean().optional().describe('Set true to replace an existing script (default false)'),
    },
    async ({ scriptName, content, overwrite }) => {
      try {
        if (!scriptName || scriptName.includes('/') || scriptName.includes('\\') || scriptName.includes('..')) {
          throw new Error('Invalid script name');
        }
        await fs.mkdir(deps.config.scriptsDir, { recursive: true });
        const filePath = path.join(deps.config.scriptsDir, scriptName);
        const existed = existsSync(filePath);
        if (existed && !overwrite) {
          throw new Error(`Script already exists: ${scriptName}. Pass overwrite=true to replace it.`);
        }
        await fs.writeFile(filePath, content ?? '', 'utf-8');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              name: scriptName,
              bytes: Buffer.byteLength(content ?? '', 'utf-8'),
              created: !existed,
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 26: start_replay
  // ===========================================================================

  server.tool(
    'start_replay',
    'Start replaying a script file to the terminal (raw text or XMODEM transfer)',
    {
      scriptName: z.string().describe('Script filename to replay'),
      mode: z.enum(['raw', 'xmodem']).optional().describe('Transfer mode: raw (default) or xmodem'),
    },
    async ({ scriptName, mode }) => {
      try {
        if (!deps.terminalManager.isOpen()) {
          throw new Error('Terminal serial port is not open');
        }

        if (!scriptName || scriptName.includes('/') || scriptName.includes('\\') || scriptName.includes('..')) {
          throw new Error('Invalid script name');
        }

        const filePath = safeResolvePath(deps.config.scriptsDir, scriptName);
        if (!filePath) {
          throw new Error(`Script not found: ${scriptName}`);
        }

        const transferMode = mode || 'raw';

        if (transferMode === 'xmodem') {
          startXmodemSend(deps, filePath, scriptName);
        } else {
          startRawReplay(deps, filePath, scriptName);
        }

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              scriptName,
              mode: transferMode,
              status: 'started',
            }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 27: cancel_replay
  // ===========================================================================

  server.tool(
    'cancel_replay',
    'Cancel an active script replay or file transfer',
    async () => {
      try {
        cancelActiveTransfer(deps);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ success: true, status: 'cancelled' }, null, 2),
          }],
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 28: get_replay_status
  // ===========================================================================

  server.tool(
    'get_replay_status',
    'Get the current status and progress of an active script replay or file transfer',
    async () => {
      try {
        let status: any = { active: false };

        if (deps.replayEngine && deps.replayEngine.isRunning()) {
          status = {
            active: true,
            type: 'raw',
            progress: deps.replayEngine.getLastProgress(),
          };
        } else if (deps.xmodemSender && deps.xmodemSender.isRunning()) {
          status = {
            active: true,
            type: 'xmodem',
            progress: deps.xmodemSender.getLastProgress(),
          };
        }

        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Tool 29: list_cassettes
  // ===========================================================================

  server.tool(
    'list_cassettes',
    'List available cassette audio files with details',
    async () => {
      try {
        const cassettes = await listCassettesWithDetails(deps);
        return { content: [{ type: 'text', text: JSON.stringify(cassettes, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_card_definitions',
    'List Card Definitions in the Catalog (Bitsby8) — seed S-100 cards with Identity, type, maker, ' +
      'derived capabilities, and manifest. Optional filters (all case-insensitive) narrow the list.',
    {
      kind: z.string().optional().describe('Primitive kind: card (S-100 board) | chip (component)'),
      type: z.string().optional().describe('Card type: serial | floppy | memory | panel | other'),
      maker: z.string().optional().describe('Maker, e.g. MITS or IMSAI'),
      capability: z.string().optional().describe('A derived capability tag the card must carry'),
      q: z.string().optional().describe('Free-text search over id/name/summary/maker/type'),
    },
    async ({ kind, type, maker, capability, q }) => {
      try {
        const cards = await listCardDefinitions(deps, { kind, type, maker, capability, q });
        return { content: [{ type: 'text', text: JSON.stringify(cards, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );
  server.tool(
    'get_card_definition',
    'Get one Card Definition from the Catalog by Identity (name@version, e.g. mits-88-2sio@1.0.0)',
    { id: z.string().describe('Card Identity: name@version') },
    async ({ id }) => {
      try {
        const card = await getCardDefinition(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify(card, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );
  server.tool(
    'get_card_detail',
    "Get a card's full datasheet (Bitsby8): the Card Definition + default bus footprint " +
      '(ports/IRQ), a generated Skills file (how to program the card), the version list, and the ' +
      'used-by reverse index. Identity is name@version (e.g. mits-88-2sio@1.0.0).',
    { id: z.string().describe('Card Identity: name@version') },
    async ({ id }) => {
      try {
        const detail = await getCardDetail(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'validate_card_config',
    'Validate a Card Instance config against the card\'s Config Schema (Bitsby8, define-time). ' +
      'Returns the defaults-filled `resolved` config and any `errors` (ranges/enums), without throwing.',
    {
      id: z.string().describe('Card Identity: name@version'),
      config: z.record(z.string(), z.any()).optional().describe('The settings to validate'),
    },
    async ({ id, config }) => {
      try {
        const result = await checkCardConfig(deps, id, config ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_peripherals',
    'List the peripheral endpoint types a card can bind its far side to (Bitsby8 Story 5.6) — ' +
      'terminal, disk, clock, display, socket — with what is wired today.',
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify({ endpoints: listPeripheralEndpoints(deps) }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_card_kernels',
    'List the behavior kernels an authored I/O card can be built from (Bitsby8 Story 5.7) — trusted, ' +
      'parameterized devices (e.g. a serial UART) with no user code. Use a kernel id in author_card ' +
      'behavior: { resolvesTo:"io", kernel:"<id>" }. Each names the peripheral endpoint it binds to.',
    async () => {
      try {
        const kernels = (await listKernels()).map((k) => ({ id: k.id, label: k.label, type: k.type, binding: k.binding, configSchema: k.configSchema }));
        return { content: [{ type: 'text', text: JSON.stringify({ kernels }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'author_card',
    'Author a declarative Card Definition with NO code (Bitsby8 Story 5.4) — a memory board or a CPU ' +
      'board. Registers it into the Catalog as source "authored"; it then seats on a backplane and runs ' +
      'like a seed card. `behavior` is { resolvesTo:"memory", memKind:"ram"|"rom" } or ' +
      '{ resolvesTo:"cpu", cpuKind:"i8080"|"z80" }. `defaults` seed the config schema (base/size or resetVector).',
    {
      name: z.string().describe('Card name (Identity is name@version)'),
      version: z.string().optional().describe('semver; defaults 1.0.0'),
      maker: z.string().optional(),
      summary: z.string().optional(),
      behavior: z.record(z.string(), z.any()).describe('Declarative behavior (see description)'),
      defaults: z
        .object({ base: z.number().optional(), size: z.number().optional(), resetVector: z.number().optional() })
        .optional()
        .describe('Default config values baked into the schema'),
    },
    async ({ name, version, maker, summary, behavior, defaults }) => {
      try {
        const doc = await authorCard(deps, {
          name,
          version,
          maker,
          summary,
          behavior: behavior as never,
          defaults,
        });
        return { content: [{ type: 'text', text: JSON.stringify(doc, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_authored_card',
    'Delete an authored Card Definition (Bitsby8 Story 5.4). Refuses to delete built-in seed cards.',
    { id: z.string().describe('Card Identity: name@version') },
    async ({ id }) => {
      try {
        await deleteAuthoredCard(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Machine Profiles (Bitsby8 Story 2.3) — declarative machines as versioned
  // Primitives (dual Identity, immutable versions, clone). Same service as REST.
  // ===========================================================================

  server.tool(
    'list_machine_profiles',
    'List Machine Profiles (latest version of each) — declarative S-100 machines you can run via create_transient_instance({profileRef})',
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await listProfiles(deps), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_machine_profile',
    'Get a Machine Profile by Identity (name@version)',
    { id: z.string().describe('Profile Identity: name@version') },
    async ({ id }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await getProfile(deps, id), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_machine_profile_versions',
    'List every version of a Machine Profile name (newest first) — prior versions stay resolvable after an edit',
    { name: z.string().describe('Profile name') },
    async ({ name }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await listProfileVersions(deps, name), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'create_machine_profile',
    'Create a Machine Profile. Easiest: pass a `preset` id (from list_machine_presets) + a `name` to ' +
      'seed a full bootable machine (ROM + cards) you can then edit. Or pass an explicit content body ' +
      '(cpuKind, clock, resetVector, memory[], cards[]).',
    {
      name: z.string().describe('Profile name (unique)'),
      preset: z.string().optional().describe('Seed from a built-in preset id, e.g. imsai-cpm'),
      notes: z.string().optional(),
      cpuKind: z.enum(['i8080', 'z80']).optional(),
      clock: z.any().optional().describe("{ hz: number } or the string 'max'"),
      resetVector: z.number().optional(),
      memory: z.array(z.record(z.string(), z.any())).optional(),
      cards: z.array(z.record(z.string(), z.any())).optional(),
      consoleCardId: z.string().optional(),
      terminalType: TerminalTypeSchema.optional().describe(
        'Console dialect the machine\'s software is installed for: vt102 (default), vt52, adm3a. Metadata — not part of the digest.',
      ),
    },
    async ({ name, preset, notes, terminalType, ...content }) => {
      try {
        const profile = preset
          ? await createProfileFromPreset(deps, preset, name, notes, terminalType)
          : await createProfile(deps, { name, notes, terminalType, ...content } as Parameters<typeof createProfile>[1]);
        return { content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'update_machine_profile',
    'Save a change to a Machine Profile — writes a NEW version with a new sha256; prior versions remain ' +
      'resolvable. Pass the base Identity (name@version) + a partial content patch.',
    {
      id: z.string().describe('Base Profile Identity: name@version'),
      cpuKind: z.enum(['i8080', 'z80']).optional(),
      clock: z.any().optional(),
      resetVector: z.number().optional(),
      memory: z.array(z.record(z.string(), z.any())).optional(),
      cards: z.array(z.record(z.string(), z.any())).optional(),
      consoleCardId: z.string().optional(),
      notes: z.string().optional(),
      terminalType: TerminalTypeSchema.optional().describe('Console dialect: vt102, vt52, adm3a. Changing only this still writes a new version (presets edit in place).'),
    },
    async ({ id, ...patch }) => {
      try {
        const profile = await updateProfile(deps, id, patch as never);
        return { content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'export_machine_profile',
    'Export a Machine Profile to a self-describing Bitsby8 bundle (FR-23) — the Profile with its ROM/media ' +
      'inline + its content Identity + referenced cards pinned by Identity. Deterministic; no host device paths.',
    { id: z.string().describe('Profile Identity: name@version') },
    async ({ id }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await exportProfile(deps, id), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'import_machine_profile_bundle',
    'Import a Bitsby8 bundle (from export_machine_profile) into the Catalog (FR-24). Registers the ' +
      'Machine Profile resolvable by Identity; requires its referenced cards present; REPORTS (never ' +
      'overwrites) an already-present Identity. Pass the `bundle` object and an optional `name`.',
    {
      bundle: z.record(z.string(), z.any()).describe('A Bitsby8 bundle object'),
      name: z.string().optional().describe('Optional import name (defaults to the bundle name)'),
    },
    async ({ bundle, name }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await importBundle(deps, bundle, { name }), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'burn_eprom',
    'Burn a ROM image into an EPROM card instance of a Machine Profile (FR-6). Pass base64 `image` ' +
      '(a raw .bin or an Intel HEX file) and `addressing`: "file" honors the file\'s addresses, "base" ' +
      'relocates them to the EPROM base. Persists a NEW Profile version with the burned bytes ' +
      'content-addressed; returns a burn summary. Rejects an image that overflows the EPROM window. ' +
      'Set `writable: true` for EEPROM mode: CPU writes to this region stick for the life of a running ' +
      'instance instead of being silently discarded like real EPROM; the region still reverts to the ' +
      'last-burned bytes on the next instance start (writes are not written back to the Profile).',
    {
      id: z.string().describe('Profile Identity: name@version'),
      cardId: z.string().describe('EPROM card instance id within the profile'),
      image: z.string().describe('base64-encoded file bytes (.bin or Intel HEX)'),
      addressing: z.enum(['file', 'base']).optional().describe("'file' honors file addresses; 'base' relocates to the region base (default)"),
      format: z.enum(['bin', 'ihex']).optional().describe('Override format detection'),
      filename: z.string().optional().describe('Original filename (aids format detection)'),
      writable: z.boolean().optional().describe('EEPROM mode: allow CPU writes to stick for the running instance (default false)'),
    },
    async ({ id, cardId, image, addressing, format, filename, writable }) => {
      try {
        const out = await burnEprom(deps, id, cardId, {
          bytes: new Uint8Array(Buffer.from(image, 'base64')),
          addressing: addressing ?? 'base',
          format,
          filename,
          writable,
        });
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'erase_eprom',
    'Erase a burned EPROM card instance of a Machine Profile (FR-6) — drops the burned ROM override so ' +
      'the card reverts to empty. Persists a new Profile version when something was erased.',
    {
      id: z.string().describe('Profile Identity: name@version'),
      cardId: z.string().describe('EPROM card instance id within the profile'),
    },
    async ({ id, cardId }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await eraseEprom(deps, id, cardId), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'clone_machine_profile',
    'Clone a Machine Profile into an independent new one (new name, version 1.0.0) that can diverge freely',
    {
      id: z.string().describe('Source Profile Identity: name@version'),
      name: z.string().describe('New profile name'),
      notes: z.string().optional(),
    },
    async ({ id, name, notes }) => {
      try {
        const profile = await cloneProfile(deps, id, name, notes);
        return { content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'rename_machine_profile',
    'Rename a Machine Profile in place across ALL its versions (preserves version history and content; ' +
      'the content digest excludes the name). Fails if the target name already exists.',
    {
      id: z.string().describe('Profile Identity to rename: name@version'),
      name: z.string().describe('New profile name'),
    },
    async ({ id, name }) => {
      try {
        const profile = await renameProfile(deps, id, name);
        return { content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'validate_machine_profile',
    'Validate a Machine Profile for bus collisions (Bitsby8, define-time, FR-8) — pass a stored ' +
      "`id` (name@version) or an inline `memory`+`cards` body. Returns every collision (port/IRQ/memory) " +
      "naming both offenders + the resource, plus each card's footprint. ok:true means runnable.",
    {
      id: z.string().optional().describe('Stored Profile Identity: name@version'),
      memory: z.array(z.record(z.string(), z.any())).optional().describe('Inline memory layout (with id)'),
      cards: z.array(z.record(z.string(), z.any())).optional().describe('Inline card instances (id, ref, config)'),
      advisory: z
        .boolean()
        .optional()
        .describe(
          'Also return the Jev-backed boot-readiness advisory (soft, semantic: "valid, but will it boot?"). Requires the jevProfileAdvisor setting on and the jev config section provisioned; silently omitted otherwise. Judgments, not facts — never affects ok.',
        ),
    },
    async ({ id, memory, cards, advisory }) => {
      try {
        const content: ProfileContent = id
          ? await getProfile(deps, id)
          : {
              cpuKind: 'i8080',
              clock: 'max',
              resetVector: 0,
              memory: (memory ?? []) as never,
              cards: (cards ?? []) as never,
            };
        const validation = await validateProfile(deps, content, {
          advisory: advisory === true,
          profileName: id ? (profileNameOf(id) ?? undefined) : undefined,
        });
        return { content: [{ type: 'text', text: JSON.stringify(validation, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'auto_assign_machine_profile',
    'Auto-assign collision-free base ports for a Profile body (Bitsby8, FR-8). Pass inline ' +
      '`memory`+`cards`; returns the updated `content`, any `unresolved` cards, and the `changes` applied.',
    {
      memory: z.array(z.record(z.string(), z.any())).optional(),
      cards: z.array(z.record(z.string(), z.any())).optional(),
    },
    async ({ memory, cards }) => {
      try {
        const content: ProfileContent = {
          cpuKind: 'i8080',
          clock: 'max',
          resetVector: 0,
          memory: (memory ?? []) as never,
          cards: (cards ?? []) as never,
        };
        return { content: [{ type: 'text', text: JSON.stringify(await autoAssign(deps, content), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_machine_profile',
    'Delete a Machine Profile — by default every version of the name; pass scope "version" to delete just one',
    {
      id: z.string().describe('Profile Identity: name@version'),
      scope: z.enum(['version', 'all']).optional().describe('Delete just this version or all versions (default all)'),
    },
    async ({ id, scope }) => {
      try {
        await deleteProfile(deps, id, scope ?? 'all');
        return { content: [{ type: 'text', text: JSON.stringify({ id, deleted: true, scope: scope ?? 'all' }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  // ===========================================================================
  // Virtual Machine Instances (Bitsby8 Story 1.7) — the agentic dev loop.
  // Same service layer as the REST routes: create-transient → console I/O →
  // destroy, so an agent can drive a virtual S-100 machine end-to-end (FR-26/27/28).
  // ===========================================================================

  server.tool(
    'list_machine_presets',
    'List built-in Bitsby8 machine presets (ready-to-boot S-100 machines, e.g. imsai-cpm) usable with create_transient_instance',
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(listMachinePresets(), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_machine_instances',
    'List all virtual Machine Instances (Bitsby8) with status, driver provenance, CPU, effective/target ' +
      'Hz, uptime, headless flag, and bound disks (with per-instance dirty state)',
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await listInstanceStatus(deps), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_machine_instance',
    'Get one virtual Machine Instance by id (full status incl. uptime, headless, and bound disks)',
    { id: z.string().describe('Instance id (uuid)') },
    async ({ id }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await getInstanceStatus(deps, id), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'create_transient_instance',
    'Create AND start a transient virtual Machine Instance (memory-only, no residue on destroy). ' +
      'Boots immediately; mount a boot disk first (e.g. on drive 0). Pass a stored `profileRef` ' +
      '(name@version from list_machine_profiles), a `preset` id (from list_machine_presets), or an ' +
      'inline `profile`. Marked driven-by Claude Code (MCP).',
    {
      profileRef: z.string().optional().describe('Stored Machine Profile ref: name@version (or bare name → latest)'),
      preset: z.string().optional().describe('Machine preset id, e.g. imsai-cpm'),
      profile: z
        .record(z.string(), z.any())
        .optional()
        .describe('Inline MachineProfile (cpuKind, clock, resetVector, memory[], cards[], consoleCardId) — alternative to preset'),
      speed: z.union([z.number(), z.literal('max')]).optional().describe('Launch speed: Hz (e.g. 2000000 for authentic 2 MHz) or "max"'),
      terminalType: TerminalTypeSchema.optional().describe("Console dialect override for this run (vt102 | vt52 | adm3a); default is the profile's"),
    },
    async ({ profileRef, preset, profile, speed, terminalType }) => {
      try {
        const info = await createTransientInstance(deps, { profileRef, preset, profile: profile as never, speed, terminalType }, 'mcp');
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'define_machine_instance',
    'Define a persistent (DB-backed) virtual Machine Instance without starting it. Pass a stored `profileRef`, a `preset` id, or an inline `profile`.',
    {
      profileRef: z.string().optional().describe('Stored Machine Profile ref: name@version (or bare name → latest)'),
      preset: z.string().optional().describe('Machine preset id, e.g. imsai-cpm'),
      profile: z.record(z.string(), z.any()).optional().describe('Inline MachineProfile — alternative to preset'),
      speed: z.union([z.number(), z.literal('max')]).optional().describe('Launch speed: Hz or "max"'),
      terminalType: TerminalTypeSchema.optional().describe("Console dialect override (vt102 | vt52 | adm3a); default is the profile's"),
    },
    async ({ profileRef, preset, profile, speed, terminalType }) => {
      try {
        const info = await defineInstance(deps, { profileRef, preset, profile: profile as never, speed, terminalType }, 'mcp');
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'start_machine_instance',
    'Start (or resume) a defined/stopped virtual Machine Instance',
    { id: z.string().describe('Instance id') },
    async ({ id }) => {
      try {
        const info = await startInstanceSvc(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'stop_machine_instance',
    'Stop a running virtual Machine Instance (halts the CPU; keeps the definition)',
    { id: z.string().describe('Instance id') },
    async ({ id }) => {
      try {
        const info = await stopInstanceSvc(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'snapshot_machine_instance',
    "Snapshot a virtual Machine Instance's disk/media state (Bitsby8, FR-18) — captures the machine " +
      'definition + each bound drive\'s disk state as a restorable unit (execution/CPU state is not captured).',
    { id: z.string().describe('Instance id'), label: z.string().optional() },
    async ({ id, label }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await snapshotInstance(deps, id, label), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_instance_snapshots',
    'List disk/media snapshots for a Machine Instance (Bitsby8)',
    { id: z.string().describe('Instance id') },
    async ({ id }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await listInstanceSnapshots(deps, id), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_instance_hardware',
    "A machine instance's hardware — CPU, contiguous RAM, each card with its effective config and the keys worth pinning (ports/addresses) — plus the disk images mounted in it. Use before tag_disks_from_instance to choose what to record.",
    { instanceId: z.string().describe('Machine instance id') },
    async ({ instanceId }) => {
      try {
        return mcpOk(await getInstanceHardware(deps, instanceId));
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'tag_disks_from_instance',
    "Quick-tag: record a machine instance's hardware as the requirements of disk images (default: every image mounted in it). By default records CPU, RAM, and every non-memory card with its port/address pins; narrow with cardIds/pins (card ids from get_instance_hardware). mode merge (default) keeps the images' other requirements; replace overwrites. Optionally add tags.",
    {
      instanceId: z.string().describe('Machine instance id'),
      filenames: z.array(z.string()).optional().describe('Images to tag (default: all mounted in the instance)'),
      cardIds: z.array(z.string()).optional().describe('Card instance ids to record (default: all non-memory, non-CPU cards)'),
      pins: z.record(z.string(), z.array(z.string())).optional()
        .describe('Per card id, the config keys to pin (default: its suggested port/address keys); [] records the card without pins'),
      includeCpu: z.boolean().optional().describe('Record the CPU kind (default true)'),
      includeRam: z.boolean().optional().describe('Record contiguous RAM as the minimum (default true)'),
      mode: z.enum(['merge', 'replace']).optional(),
      addTags: z.array(z.string()).optional().describe('Tags to add to each image'),
    },
    async ({ instanceId, filenames, cardIds, pins, includeCpu, includeRam, mode, addTags }) => {
      try {
        return mcpOk(
          await tagDisksFromInstance(deps, instanceId, {
            filenames,
            selection: { cardIds, pins, includeCpu, includeRam },
            mode,
            addTags,
          }),
        );
      } catch (error) {
        return mcpErr(error);
      }
    }
  );

  server.tool(
    'get_instance_postmortem',
    'Get the latest Jev-classified session outcome for a Machine Instance (advisory AI). ' +
      'This is a MODEL JUDGMENT, not an observation: `outcome` is what Jev concluded from the ' +
      'console transcript, with `confidence` and the full `probabilities` attached — weigh it the ' +
      'way you would a colleague\'s opinion. `truncated: true` means the 64KB rolling console ' +
      'buffer had already lost the start of the session, so any boot-related verdict was reached ' +
      'WITHOUT the boot output in evidence (`middleOmitted` is the milder case — only a middle ' +
      'chunk was elided). An error means no analysis is on record — it never means the session ' +
      'was fine.',
    {
      id: z.string().describe('Instance id'),
      all: z.boolean().optional().describe('Return every recorded postmortem instead of just the latest'),
    },
    async ({ id, all }) => {
      try {
        const payload = all ? await listPostmortems(deps, id) : await getLatestPostmortem(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'analyze_instance_session',
    'Classify what happened during a Machine Instance\'s session by reading its console transcript ' +
      '(advisory AI, Jev). Use after a machine has run to get a typed outcome — booted cleanly, hung ' +
      'during boot, crashed, disk error, operator aborted, no output, or unclear — plus confidence. ' +
      'Requires the `jevPostmortem` setting on and the `jev` config section provisioned; errors with ' +
      'JEV_UNAVAILABLE otherwise. Transient instances are analysed but never stored (`persisted:false`). ' +
      'This runs automatically when an instance stops, so call it only to re-analyse or to analyse a ' +
      'still-running machine.',
    {
      id: z.string().describe('Instance id'),
      persist: z.boolean().optional().describe('Store the result (default true for non-transient instances)'),
    },
    async ({ id, persist }) => {
      try {
        const postmortem = await analyzeInstanceSession(deps, id, { persist });
        return { content: [{ type: 'text', text: JSON.stringify(postmortem, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'restore_instance_snapshot',
    'Restore a disk/media snapshot onto its instance (Bitsby8) — stops it, writes the captured disks ' +
      'back, and restarts it. Reproduces the disk state; the machine reboots.',
    { snapshotId: z.string().describe('Snapshot id') },
    async ({ snapshotId }) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await restoreInstanceSnapshot(deps, snapshotId), null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_instance_speed',
    'Change a RUNNING virtual Machine Instance\'s CPU speed live (Bitsby8, FR-16) — no restart. ' +
      'Pass Hz (e.g. 2000000 for 2 MHz, 4000000 for 4 MHz) or "max". Returns the instance with its new targetHz.',
    {
      id: z.string().describe('Instance id'),
      speed: z.union([z.number(), z.literal('max')]).describe('Hz or "max"'),
    },
    async ({ id, speed }) => {
      try {
        const info = await setInstanceSpeed(deps, id, speed);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'destroy_machine_instance',
    'Destroy a virtual Machine Instance (stops it if running; a transient leaves no residue)',
    { id: z.string().describe('Instance id') },
    async ({ id }) => {
      try {
        await destroyInstanceSvc(deps, id);
        return { content: [{ type: 'text', text: JSON.stringify({ id, destroyed: true }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'write_instance_console',
    [
      "Send keystrokes to a running instance's console (RX).",
      '',
      'A literal CR in `input` may not survive the caller\'s text channel (some transports fold it to LF, which an 8-bit line editor ignores — the command then never runs). Two reliable ways to press Enter:',
      '  - `bytes: [13]` (or `base64`) — exact bytes, never converted.',
      '  - `input: "DIR"` with `lineEnding: "cr"` — a CR is appended, and any stray LF is rewritten to CR server-side.',
      '',
      '`input` alone defaults to `lineEnding: "raw"` (bytes pass through untouched). Prefer `run_instance_command` for a command + its output in one round trip.',
      '',
      'Cursor/function keys: pass `keys` (e.g. ["up","right"]) — they are encoded for the instance\'s `terminalType` (vt102: ESC [ A, vt52: ESC A, adm3a: ^K for up). Refused with an error if the dialect lacks a key.',
    ].join('\n'),
    {
      id: z.string().describe('Instance id'),
      input: z.string().optional().describe('Characters to send to the console (control chars allowed)'),
      bytes: z.array(z.number().int().min(0).max(255)).optional().describe('Exact byte values, e.g. [13] for Enter. Immune to text-channel mangling; `lineEnding` is not applied.'),
      base64: z.string().optional().describe('Exact bytes as base64 — same guarantee as `bytes`, for longer payloads.'),
      keys: z.array(NamedKeySchema).optional().describe("Named keys to press, encoded for the instance's terminalType. Alternative to input/bytes/base64."),
      lineEnding: z.enum(['cr', 'lf', 'crlf', 'raw']).optional().describe('Applied to `input` only: cr (CP/M Enter), lf, crlf, raw (default — no conversion, no append)'),
    },
    async ({ id, input, bytes, base64, keys, lineEnding }) => {
      try {
        const wrote = writeInstanceConsole(deps, id, {
          text: input,
          bytes,
          base64,
          keys,
          lineEnding: (lineEnding ?? 'raw') as LineEnding,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ id, wrote }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'run_instance_command',
    [
      'Compound helper for a running instance: drop stale console output, send `text` (CR appended by default), wait for the next prompt, and return the captured output. One round trip instead of three.',
      '',
      'The console twin of `run_terminal_command` — same prompt detection and timing defaults (`awaitPrompt=true`, `waitMs=5000`, `idleMs=200`), but no serial port required. Bump `waitMs` for long-running programs; pass `awaitPrompt=false` for fire-and-forget writes.',
    ].join('\n'),
    {
      id: z.string().describe('Instance id'),
      text: z.string().optional().describe('Command to send (e.g. "DIR"). A line terminator is appended automatically unless lineEnding is "raw".'),
      bytes: z.array(z.number().int().min(0).max(255)).optional().describe('Exact byte values to send instead of `text` (e.g. [13] for a bare Enter).'),
      base64: z.string().optional().describe('Exact bytes as base64 to send instead of `text`.'),
      lineEnding: z.enum(['cr', 'lf', 'crlf', 'raw']).optional().describe('Line ending mode for `text`: cr (default, CP/M), lf, crlf, raw (no conversion, no append)'),
      waitMs: z.number().min(0).max(30000).optional().describe('Hard safety cap in ms. Default 5000.'),
      idleMs: z.number().min(50).max(10000).optional().describe('Return once no new bytes arrive for this many ms. Default 200.'),
      awaitPrompt: z.boolean().optional().describe('Return as soon as a CP/M `A>`..`P>`, MBASIC `Ok`, or `READY` prompt appears. Default true.'),
      until: z.string().optional().describe('Explicit regex to match against the accumulated output. Overrides `awaitPrompt`.'),
    },
    async ({ id, text, bytes, base64, lineEnding, waitMs, idleMs, awaitPrompt, until }) => {
      try {
        const result = await runInstanceCommand(deps, id, {
          text,
          bytes,
          base64,
          lineEnding: lineEnding as LineEnding,
          waitMs,
          idleMs,
          awaitPrompt,
          until,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ id, success: true, ...result }, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'read_instance_console',
    'Read accumulated console output from a running instance since `cursor` (0 = from the ' +
      'start of the buffer). Returns { data, cursor, terminalType }; pass the returned cursor next time to poll only new output. ' +
      '`data` is raw: its escapes are in the instance\'s terminalType dialect (vt102 ANSI, vt52 ESC Y row col, adm3a ESC = row col / ^K ^L ^Z).',
    {
      id: z.string().describe('Instance id'),
      cursor: z.number().int().min(0).optional().describe('Byte cursor from a prior read (default 0 = whole buffer)'),
    },
    async ({ id, cursor }) => {
      try {
        const out = readInstanceConsole(deps, id, cursor ?? 0);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
      }
    }
  );

  return server;
}

/**
 * Start the MCP server with stdio transport.
 * This is the entry point for running the MCP server standalone.
 */
export async function startMcpStdio(deps: Dependencies): Promise<void> {
  const server = createMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
