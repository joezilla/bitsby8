/**
 * OpenAPI 3.0 base definition for FDC+ Serial Drive Server
 */

import type { Options } from 'swagger-jsdoc';
import * as path from 'path';

export const openapiDefinition: Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'FDC+ Serial Drive Server API',
      version: '3.0.0-alpha',
      description:
        'REST API for the Altair 8800 FDC+ Serial Drive Server web interface. ' +
        'Manages disk image serving, CP/M filesystem browsing, cassette audio, ' +
        'terminal serial connections, script replay, and XMODEM transfers.\n\n' +
        '## Socket.IO Events\n\n' +
        'The server also exposes real-time events via Socket.IO (not covered by OpenAPI).\n\n' +
        '### Server → Client\n\n' +
        '| Event | Payload | Description |\n' +
        '|-------|---------|-------------|\n' +
        '| `status` | `ServerStatus` | Periodic server status broadcast (1s interval) |\n' +
        '| `terminal:data` | `number[]` | Incoming serial data as byte array |\n' +
        '| `terminal:status` | `TerminalStatus` | Terminal connection status change |\n' +
        '| `terminal:error` | `{message: string}` | Terminal error |\n' +
        '| `replay:progress` | `ReplayProgress` | Transfer progress update |\n' +
        '| `replay:status` | `{active, mode, progress}` | Transfer status on connect |\n\n' +
        '### Client → Server\n\n' +
        '| Event | Payload | Description |\n' +
        '|-------|---------|-------------|\n' +
        '| `request-status` | _(none)_ | Request current server status |\n' +
        '| `terminal:write` | `string` | Send keyboard input to terminal serial port |\n' +
        '| `terminal:control` | `{type, value}` | Set DTR/RTS control signals |\n' +
        '| `replay:start` | `ReplayStartParams` | Start raw replay or XMODEM send |\n' +
        '| `replay:cancel` | _(none)_ | Cancel active transfer |',
    },
    servers: [
      {
        url: 'http://localhost:3000',
        description: 'Local development server',
      },
    ],
    tags: [
      { name: 'Health', description: 'Health check and server status' },
      { name: 'Config', description: 'Runtime configuration' },
      { name: 'Serial', description: 'Primary serial port management' },
      { name: 'Disk Serving', description: 'Enable/disable FDC disk serving' },
      { name: 'Drives', description: 'Drive mount/unmount and status' },
      { name: 'Images', description: 'Disk image management' },
      { name: 'Snapshots', description: 'Point-in-time disk image snapshots and rollback' },
      { name: 'Settings', description: 'Operator-facing runtime feature settings (DB-backed, live)' },
      { name: 'Clients', description: 'Per-client drive-bay overrides and friendly names (multi-client serving)' },
      { name: 'Profiles', description: 'Machine Profiles — declarative machines as versioned Primitives (Bitsby8)' },
      { name: 'Instances', description: 'Virtual S-100 Machine Instances — lifecycle + console I/O (Bitsby8)' },
      { name: 'CP/M', description: 'CP/M filesystem browser' },
      { name: 'Cassettes', description: 'Cassette audio management' },
      { name: 'Terminal', description: 'Terminal serial port management' },
      { name: 'Scripts', description: 'Script file management' },
      { name: 'Replay', description: 'Raw replay and XMODEM transfer' },
    ],
    components: {
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: { type: 'string', example: 'Something went wrong' },
          },
          required: ['error'],
        },
        DriveState: {
          type: 'object',
          properties: {
            id: { type: 'integer', example: 0 },
            mounted: { type: 'boolean' },
            filename: { type: 'string', nullable: true, example: 'cpm63k.dsk' },
            fullPath: { type: 'string', nullable: true },
            readonly: { type: 'boolean' },
            headLoaded: { type: 'boolean' },
            track: { type: 'integer', example: 0 },
            lastIo: {
              type: 'integer',
              nullable: true,
              description: 'Epoch ms of most recent successful read/write; null if no I/O yet.',
            },
            transient: {
              type: 'boolean',
              description: 'Read-only image backed by a copy-on-write scratch; writes go to the scratch and the master stays pristine.',
            },
            dirty: {
              type: 'boolean',
              description: 'A transient-backed drive that has received at least one write since mount.',
            },
          },
        },
        CardDefinition: {
          type: 'object',
          description: 'A Catalog Card Definition (Bitsby8) — a versioned Primitive identified by name@version + digest.',
          properties: {
            id: { type: 'string', example: 'mits-88-2sio@1.0.0', description: 'Identity: name@version.' },
            name: { type: 'string', example: 'mits-88-2sio' },
            version: { type: 'string', example: '1.0.0' },
            digest: { type: 'string', example: 'sha256:…', description: 'Content-addressed Identity (AD-8): sha256 over a JCS canonical Merkle manifest.' },
            type: { type: 'string', example: 'serial' },
            kind: { type: 'string', enum: ['card', 'chip'], example: 'card', description: 'Bus-ontology kind: S-100 board vs. component chip.' },
            maker: { type: 'string', nullable: true, example: 'MITS' },
            summary: { type: 'string', nullable: true },
            capabilities: {
              type: 'array',
              items: { type: 'string' },
              example: ['serial-io'],
              description: 'Derived capability tags (from the manifest) — a browse/filter facet.',
            },
            manifest: { type: 'object', description: 'The CardManifest (config schema, etc.).', additionalProperties: true },
            entry: { type: 'string', nullable: true, description: 'Reference to the pre-built behavior module.' },
            source: { type: 'string', example: 'seed', description: "Provenance: 'seed' | 'imported' | 'signed'." },
            createdAt: { type: 'string' },
          },
        },
        CardDetail: {
          type: 'object',
          description: "A card's datasheet (Bitsby8) — definition + footprint + Skills file + versions + used-by.",
          properties: {
            card: { $ref: '#/components/schemas/CardDefinition' },
            footprint: {
              type: 'object',
              nullable: true,
              description: 'Default bus footprint (null if not derivable).',
              properties: {
                ports: { type: 'array', items: { type: 'integer' }, example: [16, 17, 18, 19] },
                irq: { type: 'integer', nullable: true },
              },
            },
            skills: { type: 'string', description: 'Generated Skills file (human- and agent-readable markdown).' },
            versions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  version: { type: 'string' },
                  digest: { type: 'string' },
                  source: { type: 'string' },
                  createdAt: { type: 'string' },
                },
              },
            },
            usedBy: {
              type: 'array',
              items: { type: 'string' },
              description: 'Machine Profiles referencing this card (populated once Profiles exist).',
            },
          },
        },
        MachineProfile: {
          type: 'object',
          description: 'A declarative machine as a versioned Primitive (Bitsby8) — dual Identity (name@version + sha256) with immutable versions.',
          properties: {
            id: { type: 'string', example: 'my-imsai@1.0.0', description: 'Identity: name@version.' },
            name: { type: 'string', example: 'my-imsai' },
            version: { type: 'string', example: '1.0.0' },
            digest: { type: 'string', example: 'sha256:…', description: 'Content digest; a change yields a new version + digest.' },
            cpuKind: { type: 'string', enum: ['i8080', 'z80'] },
            clock: { description: "Clock: { hz: number } or the string 'max'." },
            resetVector: { type: 'integer', example: 65280 },
            terminalType: {
              type: 'string',
              enum: ['vt102', 'vt52', 'adm3a'],
              default: 'vt102',
              description: "Console terminal dialect the machine's software is installed for. Metadata like notes: never part of the digest; changing it on a user profile writes a new version.",
            },
            memory: {
              type: 'array',
              description: 'Memory/ROM layout; a ROM region carries its bytes as base64 in `image`.',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  base: { type: 'integer' },
                  size: { type: 'integer' },
                  kind: { type: 'string', enum: ['ram', 'rom', 'mmio'] },
                  image: { type: 'string', nullable: true, description: 'base64 ROM contents' },
                },
              },
            },
            cards: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  ref: { type: 'string', description: 'Card Identity (name@version).' },
                  config: { type: 'object', additionalProperties: true },
                },
              },
            },
            consoleCardId: { type: 'string', nullable: true },
            notes: { type: 'string', nullable: true },
            source: { type: 'string', example: 'user', description: "'user' | 'preset' | 'imported'." },
            createdAt: { type: 'string' },
          },
        },
        ProfileValidation: {
          type: 'object',
          description: 'Define-time bus-collision validation of a Profile (Bitsby8). ok:true → runnable.',
          properties: {
            ok: { type: 'boolean' },
            collisions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['port', 'irq', 'memory'] },
                  resource: { type: 'string', example: 'I/O port 0x10' },
                  offenders: { type: 'array', items: { type: 'string' }, description: 'Colliding card instance ids (or memory region ids).' },
                  port: { type: 'integer', nullable: true, description: 'The colliding I/O port (kind port only).' },
                },
              },
            },
            claims: {
              type: 'array',
              description: "Each card's claimed bus footprint at its config.",
              items: {
                type: 'object',
                properties: {
                  cardId: { type: 'string' },
                  ref: { type: 'string' },
                  ports: { type: 'array', items: { type: 'integer' } },
                  irq: { type: 'integer', nullable: true },
                },
              },
            },
            warnings: {
              type: 'array',
              items: { type: 'string' },
              description: 'Deterministic non-blocking advisories (e.g. the reset vector does not point into ROM). Always present.',
            },
            advisory: {
              type: 'object',
              description: 'Optional Jev-backed boot-readiness advisory. Present only when requested, enabled by the operator, and the call succeeded — absence means "no advice", not "no problems". These are model judgments, not facts: they never affect `ok` and must never gate an action.',
              properties: {
                findings: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', example: 'console_reachable' },
                      label: { type: 'string' },
                      detail: { type: 'string' },
                      probability: { type: 'number', description: 'Probability of the affirmative proposition (0..1). Around 0.5 means genuinely split.' },
                      severity: { type: 'string', enum: ['info', 'warn'] },
                    },
                  },
                },
                bootReadiness: {
                  type: 'object',
                  nullable: true,
                  properties: {
                    score: { type: 'number', description: 'Fractional position across the ordered levels in `legend`.' },
                    legend: { type: 'object', additionalProperties: { type: 'string' } },
                    confidence: { type: 'number' },
                  },
                },
                model: { type: 'string', example: 'jev-1.13.0' },
                degraded: { type: 'boolean', description: 'Some evidence was unavailable (e.g. an unsaved profile has no startup-disk bindings to inspect).' },
              },
            },
          },
        },
        InstancePostmortem: {
          type: 'object',
          description:
            'A Jev-classified session outcome (advisory AI). This is a MODEL JUDGMENT, not an observation: treat `outcome` the way you would a colleague\'s opinion, with `confidence` and `probabilities` as how sure they were. Never gate an action on it.',
          properties: {
            id: { type: 'string' },
            instanceId: { type: 'string' },
            profileRef: { type: 'string', nullable: true },
            outcome: {
              type: 'string',
              enum: [
                'booted_cleanly',
                'hung_during_boot',
                'crashed_or_halted',
                'disk_io_error',
                'operator_aborted',
                'no_meaningful_output',
                'unclear',
              ],
              description: '`unclear` is the explicit no-match outcome — the transcript did not support a verdict.',
            },
            outcomeDescription: { type: 'string', description: 'What the outcome label means.' },
            confidence: { type: 'number', description: 'How concentrated the choice distribution was (0..1). Not a measure of correctness.' },
            probabilities: { type: 'object', additionalProperties: { type: 'number' } },
            findings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', example: 'reached_prompt' },
                  label: { type: 'string' },
                  probability: { type: 'number', description: 'Probability the statement is true. Around 0.5 means genuinely split.' },
                },
              },
            },
            model: { type: 'string', example: 'jev-1.13.0' },
            transcriptBytes: { type: 'integer' },
            middleOmitted: {
              type: 'boolean',
              description: 'A middle chunk of the transcript was elided to fit the token budget. Usually costs a verdict nothing.',
            },
            bootOutputMissing: {
              type: 'boolean',
              description: 'The rolling console buffer had already evicted the START of the session, so any boot-related verdict was reached WITHOUT the boot output in evidence. This is the flag that should make a reader discount `hung_during_boot`.',
            },
            createdAt: { type: 'string', format: 'date-time' },
            persisted: { type: 'boolean', description: 'False when the judgment was produced but deliberately not stored (transient instances leave no DB residue).' },
          },
        },
        InstanceSnapshot: {
          type: 'object',
          description: "An instance's disk/media snapshot (Bitsby8) — machine definition + per-drive disk state; execution state is not captured.",
          properties: {
            id: { type: 'string' },
            instanceId: { type: 'string' },
            profileRef: { type: 'string' },
            label: { type: 'string', nullable: true },
            disks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  drive: { type: 'integer' },
                  filename: { type: 'string', description: 'Base image the drive was bound to.' },
                },
              },
            },
            createdAt: { type: 'string' },
          },
        },
        MachineInstance: {
          type: 'object',
          description: 'A virtual S-100 Machine Instance (Bitsby8) — a running or defined emulated machine.',
          properties: {
            id: { type: 'string', description: 'Instance id (uuid).' },
            clientId: { type: 'string', example: 'inst:…', description: 'Reserved FDC serving clientId (inst:<uuid>).' },
            profileRef: { type: 'string', example: 'preset:imsai-cpm', description: 'Where the profile came from (preset:<id> | inline).' },
            transient: { type: 'boolean', description: 'Memory-only; leaves no DB/splinter residue on destroy.' },
            status: { type: 'string', enum: ['defined', 'running', 'stopped'] },
            driver: { type: 'string', enum: ['operator', 'api', 'mcp'], description: 'Provenance — who drove it into existence.' },
            cpuKind: { type: 'string', example: 'i8080' },
            effectiveHz: { type: 'number', nullable: true },
            targetHz: { oneOf: [{ type: 'number' }, { type: 'string', enum: ['max'] }], nullable: true },
            uptimeSeconds: { type: 'integer', nullable: true, description: 'Seconds since last start (running only).' },
            headless: { type: 'boolean', description: 'Running with no live console subscriber (agent-spun, unattended).' },
            terminalType: {
              type: 'string',
              enum: ['vt102', 'vt52', 'adm3a'],
              description: "Console terminal dialect the machine's software speaks. The console stream is raw; the browser console renders this dialect, and its escapes are what /console output contains.",
            },
            disks: {
              type: 'array',
              description: 'Bound disks (operator mounts) with per-instance copy-on-write dirty state.',
              items: {
                type: 'object',
                properties: {
                  drive: { type: 'integer' },
                  filename: { type: 'string' },
                  readonly: { type: 'boolean' },
                  dirty: { type: 'boolean' },
                },
              },
            },
          },
        },
        InstanceCreateRequest: {
          type: 'object',
          description: 'Create a Machine Instance from a stored Profile ref, a preset id, or an inline MachineProfile (exactly one).',
          properties: {
            profileRef: { type: 'string', example: 'my-imsai@1.0.0', description: 'Stored Machine Profile reference (name@version, or a bare name → latest).' },
            preset: { type: 'string', example: 'imsai-cpm', description: 'Built-in preset id (see GET /api/instances/presets).' },
            profile: { type: 'object', additionalProperties: true, description: 'Inline MachineProfile (cpuKind, clock, resetVector, memory[], cards[], consoleCardId).' },
            speed: { oneOf: [{ type: 'number' }, { type: 'string', enum: ['max'] }], description: 'Launch speed: Hz (e.g. 2000000 for authentic 2 MHz) or "max".' },
            terminalType: { type: 'string', enum: ['vt102', 'vt52', 'adm3a'], description: "Console dialect override for this run; default is the profile's (vt102 for presets/inline)." },
          },
        },
        SystemInfo: {
          type: 'object',
          properties: {
            version: { type: 'string', example: '2.0.0', description: 'Upstream semver (from package.json).' },
            build: { type: 'string', nullable: true, example: '149+g76c38eb', description: 'Debian revision derived at build time from git; null in dev builds.' },
            commit: { type: 'string', nullable: true, example: '76c38eb', description: 'Short SHA of HEAD when the .deb was built; null in dev builds.' },
            dirty: { type: 'boolean', example: false, description: 'True when the working tree had uncommitted changes at build time.' },
            builtAt: { type: 'string', format: 'date-time', nullable: true, example: '2026-07-04T21:16:33Z', description: 'ISO-8601 UTC build timestamp; null in dev builds.' },
            uptimeSeconds: { type: 'integer', example: 3600 },
          },
        },
        DiskImageInfo: {
          type: 'object',
          properties: {
            name: { type: 'string', example: 'cpm63k.dsk' },
            size: { type: 'integer', example: 337568 },
            description: { type: 'string' },
            notes: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' }, example: ['cpm22', 'imsai'] },
            hasRequirements: { type: 'boolean', description: 'True when hardware requirements are recorded.' },
            lastRun: {
              type: 'object',
              nullable: true,
              properties: {
                profileRef: { type: 'string', example: 'imsai-cpm@1.0.0' },
                startedAt: { type: 'string', format: 'date-time' },
              },
            },
            compat: { $ref: '#/components/schemas/DiskCompat' },
            ranWithThisProfile: { type: 'boolean', description: 'Only with ?compatibleWith: the image has run under this profile name before.' },
          },
        },
        DiskRequirements: {
          type: 'object',
          description: 'Hardware an image needs: catalog cards by name (any version) with optional config pins, CPU kind, and minimum contiguous RAM.',
          properties: {
            cpuKind: { type: 'string', enum: ['i8080', 'z80'] },
            minRamKB: { type: 'integer', example: 48 },
            cards: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', example: 'imsai-sio2' },
                  config: { type: 'object', additionalProperties: true, example: { basePortA: 16 } },
                  optional: { type: 'boolean' },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
        DiskCompat: {
          type: 'object',
          description: 'Deterministic match of an image\'s requirements against a machine profile. unknown = no requirements recorded.',
          properties: {
            status: { type: 'string', enum: ['compatible', 'partial', 'incompatible', 'unknown'] },
            reasons: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  level: { type: 'string', enum: ['ok', 'warn', 'error', 'info'] },
                  message: { type: 'string', example: 'imsai-sio2 (sio): basePortA is 0x02, image needs 0x10' },
                },
              },
            },
          },
        },
        DiskRun: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            drive: { type: 'integer' },
            profileRef: { type: 'string', example: 'imsai-cpm@1.0.0' },
            instanceId: { type: 'string' },
            readonly: { type: 'boolean' },
            startedAt: { type: 'string', format: 'date-time' },
            postmortem: {
              type: 'object',
              nullable: true,
              description: 'Linked Jev session postmortem — an advisory judgment, not a fact.',
              properties: {
                id: { type: 'string' },
                outcome: { type: 'string', nullable: true },
                confidence: { type: 'number', nullable: true },
              },
            },
          },
        },
        Snapshot: {
          type: 'object',
          properties: {
            id: { type: 'string', example: '9f8c1a2b3d4e5f60718293a4b5c6d7e8' },
            disk_filename: { type: 'string', example: 'cpm63k.dsk' },
            label: { type: 'string', example: 'before format' },
            size_bytes: { type: 'integer', example: 337568 },
            created_at: { type: 'string', example: '2026-07-09 14:03:11' },
          },
        },
        CpmFileInfo: {
          type: 'object',
          properties: {
            user: { type: 'integer', example: 0 },
            filename: { type: 'string', example: 'ASM     ' },
            extension: { type: 'string', example: 'COM' },
            size: { type: 'integer', example: 8192 },
            readonly: { type: 'boolean' },
            system: { type: 'boolean' },
            extents: { type: 'integer', example: 1 },
          },
        },
        ReplayProgress: {
          type: 'object',
          properties: {
            state: { type: 'string', enum: ['sending', 'completed', 'cancelled', 'error'] },
            bytesSent: { type: 'integer' },
            totalBytes: { type: 'integer' },
            percentComplete: { type: 'number' },
            fileName: { type: 'string' },
            error: { type: 'string' },
          },
        },
        SerialPortInfo: {
          type: 'object',
          properties: {
            path: { type: 'string', example: '/dev/ttyUSB0' },
            resolvedPath: { type: 'string' },
            persistentPaths: {
              type: 'object',
              properties: {
                byId: { type: 'string', nullable: true },
                byPath: { type: 'string', nullable: true },
              },
            },
            manufacturer: { type: 'string' },
            serialNumber: { type: 'string' },
            pnpId: { type: 'string' },
            vendorId: { type: 'string' },
            productId: { type: 'string' },
            recommended: { type: 'string' },
          },
        },
        CassetteInfo: {
          type: 'object',
          properties: {
            name: { type: 'string', example: 'killthebits.wav' },
            size: { type: 'integer' },
            description: { type: 'string' },
            notes: { type: 'string' },
          },
        },
        ScriptInfo: {
          type: 'object',
          properties: {
            name: { type: 'string', example: 'hello.txt' },
            size: { type: 'integer' },
          },
        },
      },
    },
  },
  apis: [
    path.resolve(__dirname, 'web-server.{ts,js}'),
    path.resolve(__dirname, 'routes/*.{ts,js}'),
  ],
};
