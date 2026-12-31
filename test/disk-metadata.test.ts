/**
 * Tests for disk-image metadata: tags, hardware requirements, run history, the
 * deterministic compatibility check against a Machine Profile, and the
 * delete/rename/clone cascades shared by REST and MCP.
 */

import express from 'express';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Database, MAX_RUNS_PER_DISK } from '../src/database';
import { Dependencies } from '../src/types';
import { registerCardDefinition } from '../src/services/catalog';
import { _setSimForTests, SimModule } from '../src/services/bundle-registry';
import {
  checkCompat,
  contiguousRamFromZero,
  factsToRequirements,
  machineFacts,
  MachineFacts,
  normalizeTags,
  rankImagesForProfile,
  recordDiskRuns,
  setDiskRequirements,
  setDiskTags,
  validateRequirements,
  getDiskMetadata,
  listDiskImagesFiltered,
  hardwareSpecOf,
  requirementsFromSelection,
  mergeRequirements,
  applyHardwareToDisks,
} from '../src/services/disk-metadata-service';
import { InstanceManager } from '../src/services/instance-manager';
import { getInstanceHardware, tagDisksFromInstance } from '../src/services/instance-service';
import { resolveProfileRef } from '../src/services/profile-service';
import { cascadeDiskClone, cascadeDiskDelete, cascadeDiskRename } from '../src/services/disk-lifecycle';
import { createProfile } from '../src/services/profile-service';
import { registerDiskMetadataRoutes } from '../src/routes/disk-metadata';

const SIO_SCHEMA = {
  basePortA: { type: 'u8', default: 0x02, min: 0, max: 0xfe },
  basePortB: { type: 'u8', default: 0x04, min: 0, max: 0xfe },
  boardCtrlPort: { type: 'u8', default: 0x08, min: 0, max: 0xff },
};
const FDC_SCHEMA = { mode: { type: 'enum', enum: ['8inch', 'minidisk'], default: '8inch' } };
const RAM_SCHEMA = {
  base: { type: 'u16', default: 0, min: 0, max: 0xffff },
  size: { type: 'u16', default: 0x4000, min: 1, max: 0xffff },
};

function withDefaults(m: { configSchema: Record<string, { default?: unknown }> }, c: Record<string, unknown> = {}) {
  const out: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(m.configSchema)) out[k] = k in c ? c[k] : spec.default;
  return out;
}

const fakeSim = {
  seedBundles: [
    {
      manifest: { name: 'sio', version: '1.0.0', type: 'serial', configSchema: SIO_SCHEMA },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: () => ({ ports: [] }),
    },
    {
      manifest: { name: 'fdc', version: '1.0.0', type: 'floppy', configSchema: FDC_SCHEMA },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: () => ({ ports: [] }),
    },
    {
      manifest: { name: 'ram', version: '1.0.0', type: 'memory', configSchema: RAM_SCHEMA },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: () => ({ ports: [] }),
      memory: (cfg: Record<string, unknown>) => [
        { id: 'ram', base: cfg.base as number, size: cfg.size as number, kind: 'ram' },
      ],
    },
  ],
  withDefaults,
  // Just enough machine for InstanceManager to start an instance.
  buildMachine: () => ({
    cpu: { pc: 0, halted: false, step: () => 1, reset() {} },
    bus: {}, pic: {}, cards: [], spec: {},
    runner: { start() {}, stop() {}, setHz() {}, effectiveHz: 0, targetHz: 'max' },
  }),
} as unknown as SimModule;

async function makeDeps(): Promise<{ deps: Dependencies; disksDir: string; dbPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fdcsds-dmeta-'));
  const disksDir = path.join(dir, 'disks');
  await fs.mkdir(disksDir, { recursive: true });
  for (const f of ['cpm.dsk', 'game.dsk', 'blank.dsk']) {
    await fs.writeFile(path.join(disksDir, f), Buffer.alloc(16));
  }
  const dbPath = path.join(dir, 'test.db');
  const db = new Database(dbPath);
  await db.initialize();
  const deps = { database: db, config: { disksDir } } as unknown as Dependencies;
  for (const [name, type, configSchema] of [
    ['sio', 'serial', SIO_SCHEMA],
    ['fdc', 'floppy', FDC_SCHEMA],
    ['ram', 'memory', RAM_SCHEMA],
  ] as const) {
    await registerCardDefinition(deps, { manifest: { name, version: '1.0.0', type, configSchema }, source: 'seed' });
  }
  return { deps, disksDir, dbPath };
}

beforeAll(() => _setSimForTests(fakeSim));
afterAll(() => _setSimForTests(null as unknown as SimModule));

const facts = (over: Partial<MachineFacts> = {}): MachineFacts => ({
  cpuKind: 'i8080',
  contiguousRamBytes: 48 * 1024,
  cards: [
    { id: 'sio', name: 'sio', type: 'serial', config: { basePortA: 0x10, basePortB: 0x12, boardCtrlPort: 0x14 } },
    { id: 'fdc', name: 'fdc', type: 'floppy', config: { mode: '8inch' } },
  ],
  ...over,
});

describe('tags', () => {
  test('normalizeTags trims, collapses whitespace, de-dupes case-insensitively', () => {
    expect(normalizeTags(['  CP/M 2.2 ', 'cp/m   2.2', 'IMSAI', '', 'imsai'])).toEqual(['CP/M 2.2', 'IMSAI']);
  });

  test('normalizeTags rejects non-strings, commas, and over-long tags', () => {
    expect(() => normalizeTags('x')).toThrow();
    expect(() => normalizeTags([1])).toThrow();
    expect(() => normalizeTags(['a,b'])).toThrow();
    expect(() => normalizeTags(['x'.repeat(41)])).toThrow();
  });

  test('set / read / count; requires the image to exist', async () => {
    const { deps } = await makeDeps();
    await expect(setDiskTags(deps, 'missing.dsk', ['a'])).rejects.toMatchObject({ statusCode: 404 });
    expect(await setDiskTags(deps, 'cpm.dsk', ['cpm22', 'IMSAI'])).toEqual(['cpm22', 'IMSAI']);
    await setDiskTags(deps, 'game.dsk', ['imsai']);
    expect(await deps.database.listDiskTagCounts()).toEqual([
      { tag: 'cpm22', count: 1 },
      { tag: 'IMSAI', count: 2 },
    ]);
    expect(await setDiskTags(deps, 'cpm.dsk', [])).toEqual([]);
  });
});

describe('requirements validation', () => {
  test('accepts catalog cards, coerces hex pins, strips @version', async () => {
    const { deps } = await makeDeps();
    const req = await validateRequirements(deps, {
      cpuKind: 'i8080',
      minRamKB: 48,
      cards: [{ name: 'sio@1.0.0', config: { basePortA: '0x10' } }, { name: 'fdc', optional: true, note: ' clock ' }],
    });
    expect(req).toEqual({
      cpuKind: 'i8080',
      minRamKB: 48,
      cards: [{ name: 'sio', config: { basePortA: 16 } }, { name: 'fdc', optional: true, note: 'clock' }],
    });
  });

  test('rejects unknown cards, unknown pin keys, bad enum values, bad cpu', async () => {
    const { deps } = await makeDeps();
    const err = await validateRequirements(deps, {
      cpuKind: '6502',
      cards: [{ name: 'nope' }, { name: 'sio', config: { bogus: 1 } }, { name: 'fdc', config: { mode: 'x' } }],
    }).catch((e) => e);
    expect(err.statusCode).toBe(400);
    expect(err.details.errors).toHaveLength(4);
  });
});

describe('checkCompat', () => {
  test('no requirements → unknown, never incompatible', () => {
    expect(checkCompat(null, facts()).status).toBe('unknown');
    expect(checkCompat({ cards: [] }, facts()).status).toBe('unknown');
  });

  test('pins match numerically regardless of hex/decimal spelling', () => {
    const r = checkCompat({ cards: [{ name: 'sio', config: { basePortA: 16 } }, { name: 'fdc' }] }, facts());
    expect(r.status).toBe('compatible');
    expect(checkCompat({ cards: [{ name: 'sio', config: { basePortA: '0x10' } }] }, facts()).status).toBe('compatible');
  });

  test('a mismatched pin is incompatible, with a readable reason', () => {
    const r = checkCompat({ cards: [{ name: 'sio', config: { basePortA: 0x00 } }] }, facts());
    expect(r.status).toBe('incompatible');
    expect(r.reasons[0].message).toBe('sio (sio): basePortA is 0x10, image needs 0x00');
  });

  test('a missing required card is incompatible; a missing optional card is partial', () => {
    expect(checkCompat({ cards: [{ name: 'rtc' }] }, facts()).status).toBe('incompatible');
    expect(checkCompat({ cards: [{ name: 'sio' }, { name: 'rtc', optional: true }] }, facts()).status).toBe('partial');
  });

  test('two requirements of the same card need two instances', () => {
    expect(checkCompat({ cards: [{ name: 'sio' }, { name: 'sio' }] }, facts()).status).toBe('incompatible');
  });

  test('CPU and RAM shortfalls are incompatible', () => {
    expect(checkCompat({ cpuKind: 'z80', cards: [] }, facts()).status).toBe('incompatible');
    const r = checkCompat({ minRamKB: 56, cards: [] }, facts());
    expect(r.status).toBe('incompatible');
    expect(r.reasons[0].message).toContain('Needs 56K');
  });

  test('contiguousRamFromZero stops at the first gap', () => {
    expect(contiguousRamFromZero([
      { base: 0x4000, size: 0x4000, kind: 'ram' },
      { base: 0, size: 0x4000, kind: 'ram' },
      { base: 0xc000, size: 0x1000, kind: 'ram' },
      { base: 0x8000, size: 0x1000, kind: 'rom' },
    ])).toBe(0x8000);
  });

  test('factsToRequirements pins port-ish config and skips memory/cpu cards', () => {
    const f = facts();
    f.cards.push({ id: 'ram', name: 'ram', type: 'memory', config: { base: 0, size: 0xc000 } });
    expect(factsToRequirements(f)).toEqual({
      cpuKind: 'i8080',
      minRamKB: 48,
      cards: [
        { name: 'sio', config: { basePortA: 0x10, basePortB: 0x12, boardCtrlPort: 0x14 } },
        { name: 'fdc' },
      ],
    });
  });
});

describe('profile matching', () => {
  async function withProfile() {
    const env = await makeDeps();
    await createProfile(env.deps, {
      name: 'imsai',
      cpuKind: 'i8080',
      clock: 'max',
      resetVector: 0,
      memory: [],
      cards: [
        { id: 'ram', ref: 'ram@1.0.0', config: { base: 0, size: 0xc000 } },
        { id: 'sio', ref: 'sio@1.0.0', config: { basePortA: 0x10 } },
        { id: 'fdc', ref: 'fdc@1.0.0' },
      ],
    } as never);
    return env;
  }

  test('machineFacts fills card defaults and computes RAM from card-emitted memory', async () => {
    const { deps } = await withProfile();
    const { resolveProfileRef } = await import('../src/services/profile-service');
    const { profile } = await resolveProfileRef(deps, 'imsai');
    const f = await machineFacts(deps, profile);
    expect(f.contiguousRamBytes).toBe(0xc000);
    expect(f.cards.find((c) => c.id === 'sio')!.config).toEqual({ basePortA: 0x10, basePortB: 0x04, boardCtrlPort: 0x08 });
  });

  test('rankImagesForProfile orders compatible → unknown → incompatible, ran-with first', async () => {
    const { deps } = await withProfile();
    await setDiskRequirements(deps, 'cpm.dsk', { cards: [{ name: 'sio', config: { basePortA: 0x10 } }] });
    await setDiskRequirements(deps, 'game.dsk', { cards: [{ name: 'sio', config: { basePortA: 0x00 } }] });
    await recordDiskRuns(deps, {
      instanceId: 'i1', profileRef: 'imsai@1.0.0', startedAt: new Date().toISOString(),
      disks: [{ drive: 0, filename: 'blank.dsk', readonly: false }],
    });
    const ranked = await rankImagesForProfile(deps, 'imsai');
    expect(ranked.map((r) => [r.filename, r.compat.status, r.ranWithThisProfile])).toEqual([
      ['cpm.dsk', 'compatible', false],
      ['blank.dsk', 'unknown', true],
      ['game.dsk', 'incompatible', false],
    ]);

    const filtered = await listDiskImagesFiltered(deps, { compatibleWith: 'imsai', hideIncompatible: true });
    expect(filtered.map((r) => r.name).sort()).toEqual(['blank.dsk', 'cpm.dsk']);
  });

  test('REST: compatible-images, tags, requirements, draft', async () => {
    const { deps } = await withProfile();
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerDiskMetadataRoutes(router, deps);
    app.use(router);

    expect((await request(app).put('/api/images/cpm.dsk/tags').send({ tags: ['cpm22'] })).body.tags).toEqual(['cpm22']);
    expect((await request(app).get('/api/images/tags')).body.tags).toEqual([{ tag: 'cpm22', count: 1 }]);

    const bad = await request(app).put('/api/images/cpm.dsk/requirements').send({ cards: [{ name: 'nope' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toHaveLength(1);

    const draft = await request(app).post('/api/images/cpm.dsk/requirements/draft').send({ profileRef: 'imsai' });
    expect(draft.status).toBe(200);
    expect(draft.body.requirements.cards.map((c: { name: string }) => c.name)).toEqual(['sio', 'fdc']);

    const saved = await request(app).put('/api/images/cpm.dsk/requirements').send(draft.body.requirements);
    expect(saved.status).toBe(200);
    const ranked = await request(app).get('/api/profiles/imsai/compatible-images');
    expect(ranked.body.images[0]).toMatchObject({ filename: 'cpm.dsk', compat: { status: 'compatible' } });

    const meta = await request(app).get('/api/images/cpm.dsk/metadata');
    expect(meta.body).toMatchObject({ tags: ['cpm22'], requirements: { minRamKB: 48 } });
    expect((await request(app).get('/api/images/missing.dsk/metadata')).status).toBe(404);
  });
});

describe('run history', () => {
  test('records one row per drive, links the latest postmortem, never throws', async () => {
    const { deps } = await makeDeps();
    const startedAt = new Date().toISOString();
    await recordDiskRuns(deps, {
      instanceId: 'i1', profileRef: 'imsai@1.0.0', startedAt,
      disks: [{ drive: 0, filename: 'cpm.dsk', readonly: true }, { drive: 1, filename: 'game.dsk', readonly: false }],
    });
    await deps.database.insertInstancePostmortem({
      id: 'pm1', instance_id: 'i1', profile_ref: 'imsai@1.0.0', outcome: 'booted', confidence: 0.9,
      probabilities: '{}', findings: '[]', model: 'm', transcript_bytes: 1, truncated: 0, boot_output_missing: 0,
    });
    const meta = await getDiskMetadata(deps, 'cpm.dsk');
    expect(meta.runs).toEqual([
      expect.objectContaining({ drive: 0, profileRef: 'imsai@1.0.0', readonly: true, postmortem: { id: 'pm1', outcome: 'booted', confidence: 0.9 } }),
    ]);

    const broken = { database: { insertDiskRun: () => Promise.reject(new Error('boom')) } } as unknown as Dependencies;
    await expect(recordDiskRuns(broken, { instanceId: 'x', profileRef: 'p', startedAt, disks: [{ drive: 0, filename: 'a', readonly: false }] }))
      .resolves.toBeUndefined();
  });

  test(`prunes to MAX_RUNS_PER_DISK (${MAX_RUNS_PER_DISK})`, async () => {
    const { deps } = await makeDeps();
    for (let i = 0; i < MAX_RUNS_PER_DISK + 5; i++) {
      await deps.database.insertDiskRun({
        filename: 'cpm.dsk', drive: 0, profile_ref: 'p', instance_id: `i${i}`, readonly: 0,
        started_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }
    const runs = await deps.database.listDiskRuns('cpm.dsk');
    expect(runs).toHaveLength(MAX_RUNS_PER_DISK);
    expect(runs[0].instance_id).toBe(`i${MAX_RUNS_PER_DISK + 4}`);
  });
});

describe('lifecycle cascades', () => {
  async function seeded() {
    const env = await makeDeps();
    const { deps } = env;
    await setDiskTags(deps, 'cpm.dsk', ['cpm22']);
    await setDiskRequirements(deps, 'cpm.dsk', { cards: [{ name: 'sio' }] });
    await deps.database.upsertDiskNote('cpm.dsk', 'CP/M 2.2', 'boots on SIO @10');
    await deps.database.setDiskPolicy('cpm.dsk', 'transient');
    await deps.database.setProfileDisk('imsai', 0, 'cpm.dsk', false);
    await recordDiskRuns(deps, {
      instanceId: 'i1', profileRef: 'imsai@1.0.0', startedAt: new Date().toISOString(),
      disks: [{ drive: 0, filename: 'cpm.dsk', readonly: false }],
    });
    return env;
  }

  test('rename moves tags, requirements and runs', async () => {
    const { deps, disksDir } = await seeded();
    await cascadeDiskRename(deps, 'cpm.dsk', 'cpm2.dsk', path.join(disksDir, 'cpm2.dsk'));
    expect(await deps.database.getDiskTags('cpm2.dsk')).toEqual(['cpm22']);
    expect(await deps.database.getDiskRequirements('cpm2.dsk')).not.toBeNull();
    expect(await deps.database.listDiskRuns('cpm2.dsk')).toHaveLength(1);
    expect(await deps.database.getDiskTags('cpm.dsk')).toEqual([]);
  });

  test('delete clears metadata and profile startup-disk bindings', async () => {
    const { deps } = await seeded();
    await cascadeDiskDelete(deps, 'cpm.dsk');
    expect(await deps.database.getDiskTags('cpm.dsk')).toEqual([]);
    expect(await deps.database.getDiskRequirements('cpm.dsk')).toBeNull();
    expect(await deps.database.listDiskRuns('cpm.dsk')).toEqual([]);
    expect(await deps.database.listProfileDisks('imsai')).toEqual([]);
  });

  test('clone copies notes, policy, tags and requirements — not runs', async () => {
    const { deps } = await seeded();
    await cascadeDiskClone(deps, 'cpm.dsk', 'game.dsk');
    expect(await deps.database.getDiskTags('game.dsk')).toEqual(['cpm22']);
    expect(await deps.database.getDiskRequirements('game.dsk')).not.toBeNull();
    expect((await deps.database.getDiskNote('game.dsk'))?.notes).toBe('boots on SIO @10');
    expect(await deps.database.getDiskPolicy('game.dsk')).toBe('transient');
    expect(await deps.database.listDiskRuns('game.dsk')).toEqual([]);
  });
});

describe('migration slot collision', () => {
  test('metadata tables are re-asserted when slot 14 was taken by another branch', async () => {
    const { dbPath, deps } = await makeDeps();
    await deps.database.close();
    const raw = new BetterSqlite3(dbPath);
    raw.exec('DROP TABLE disk_tags; DROP TABLE disk_requirements; DROP TABLE disk_runs;');
    raw.close();
    const db = new Database(dbPath);
    await db.initialize();
    await db.setDiskTags('cpm.dsk', ['x']);
    expect(await db.getDiskTags('cpm.dsk')).toEqual(['x']);
  });

  test('machine_profiles.terminal_type is added without a migration slot, idempotently', async () => {
    const { dbPath, deps } = await makeDeps();
    await deps.database.close();
    const cols = (p: string) => {
      const raw = new BetterSqlite3(p);
      const names = (raw.prepare('PRAGMA table_info(machine_profiles)').all() as { name: string }[]).map((c) => c.name);
      raw.close();
      return names;
    };
    expect(cols(dbPath)).toContain('terminal_type');
    // A second start must not try to add it again (ALTER would throw).
    const db = new Database(dbPath);
    await db.initialize();
    await db.close();
    expect(cols(dbPath).filter((c) => c === 'terminal_type')).toHaveLength(1);
  });
});

describe('quick-tag from a machine', () => {
  const spec = () => {
    const f = facts();
    f.cards.unshift({ id: 'ram', name: 'ram', type: 'memory', config: { base: 0, size: 0xc000 } });
    return hardwareSpecOf(f);
  };

  test('hardwareSpecOf marks memory/CPU boards structural and suggests port pins', () => {
    const h = spec();
    expect(h.ramKB).toBe(48);
    expect(h.cards.find((c) => c.id === 'ram')).toMatchObject({ structural: true });
    expect(h.cards.find((c) => c.id === 'sio')).toMatchObject({
      structural: false,
      suggestedPins: ['basePortA', 'basePortB', 'boardCtrlPort'],
    });
  });

  test('requirementsFromSelection: defaults, card subset, pin override, cpu/ram off', () => {
    expect(requirementsFromSelection(spec())).toEqual(factsToRequirements(facts()));
    expect(
      requirementsFromSelection(spec(), {
        cardIds: ['sio'],
        pins: { sio: ['basePortA'] },
        includeCpu: false,
        includeRam: false,
      }),
    ).toEqual({ cards: [{ name: 'sio', config: { basePortA: 0x10 } }] });
    expect(() => requirementsFromSelection(spec(), { cardIds: ['nope'] })).toThrow(/No such card/);
  });

  test('mergeRequirements replaces same-named cards and keeps the rest', () => {
    const merged = mergeRequirements(
      { minRamKB: 32, cards: [{ name: 'sio', config: { basePortA: 0 } }, { name: 'fdc' }] },
      { cpuKind: 'i8080', cards: [{ name: 'sio', config: { basePortA: 0x10 } }] },
    );
    expect(merged).toEqual({
      cpuKind: 'i8080',
      minRamKB: 32,
      cards: [{ name: 'fdc' }, { name: 'sio', config: { basePortA: 0x10 } }],
    });
  });

  test('applyHardwareToDisks merges or replaces, appends tags, and validates before writing', async () => {
    const { deps } = await makeDeps();
    await setDiskRequirements(deps, 'cpm.dsk', { cards: [{ name: 'fdc' }] });
    await setDiskTags(deps, 'cpm.dsk', ['cpm22']);

    // A bad request writes nothing to either image.
    await expect(
      applyHardwareToDisks(deps, ['game.dsk', 'cpm.dsk'], { requirements: { cards: [{ name: 'nope' }] } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(await deps.database.getDiskRequirements('game.dsk')).toBeNull();

    const res = await applyHardwareToDisks(deps, ['cpm.dsk', 'game.dsk'], {
      requirements: { cards: [{ name: 'sio', config: { basePortA: 16 } }] },
      addTags: ['IMSAI', 'cpm22'],
    });
    expect(res[0]).toEqual({
      filename: 'cpm.dsk',
      requirements: { cards: [{ name: 'fdc' }, { name: 'sio', config: { basePortA: 16 } }] },
      tags: ['cpm22', 'IMSAI'],
    });
    expect(res[1].requirements).toEqual({ cards: [{ name: 'sio', config: { basePortA: 16 } }] });

    // Nothing selected + merge: a tags-only quick tag leaves requirements alone
    // and never creates an empty row.
    const tagsOnly = await applyHardwareToDisks(deps, ['blank.dsk'], { requirements: { cards: [] }, addTags: ['x'] });
    expect(tagsOnly[0]).toEqual({ filename: 'blank.dsk', requirements: null, tags: ['x'] });
    expect(await deps.database.getDiskRequirements('blank.dsk')).toBeNull();

    // Nothing selected + replace clears.
    const replaced = await applyHardwareToDisks(deps, ['cpm.dsk'], { requirements: { cards: [] }, mode: 'replace' });
    expect(replaced[0].requirements).toBeNull();
    expect(await deps.database.getDiskRequirements('cpm.dsk')).toBeNull();
  });

  test('tagDisksFromInstance records the running machine onto its mounted disks', async () => {
    const { deps } = await makeDeps();
    (deps as unknown as { connectionManager: unknown }).connectionManager = {
      addInProcessClient: async (clientId: string) => ({
        channel: { send() {}, close() {}, onmessage: null, onclose: null, onerror: null, readyState: 1 },
        id: `conn-${clientId}`,
      }),
    };
    deps.instanceManager = new InstanceManager(deps);
    await createProfile(deps, {
      name: 'imsai',
      cpuKind: 'i8080',
      clock: 'max',
      resetVector: 0,
      memory: [],
      cards: [
        { id: 'ram', ref: 'ram@1.0.0', config: { base: 0, size: 0xc000 } },
        { id: 'sio', ref: 'sio@1.0.0', config: { basePortA: 0x10 } },
        { id: 'fdc', ref: 'fdc@1.0.0' },
      ],
    } as never);
    await deps.database.setProfileDisk('imsai', 0, 'cpm.dsk', false);
    const { profile } = await resolveProfileRef(deps, 'imsai');
    const info = await deps.instanceManager.createTransient(profile, 'imsai@1.0.0');

    const hw = await getInstanceHardware(deps, info.id);
    expect(hw.disks.map((d) => d.filename)).toEqual(['cpm.dsk']);
    expect(hw.hardware.cards.map((c) => c.id)).toEqual(['ram', 'sio', 'fdc']);

    const res = await tagDisksFromInstance(deps, info.id, {
      selection: { cardIds: ['sio'], pins: { sio: ['basePortA'] } },
      addTags: ['imsai'],
    });
    expect(res).toEqual([
      {
        filename: 'cpm.dsk',
        requirements: { cpuKind: 'i8080', minRamKB: 48, cards: [{ name: 'sio', config: { basePortA: 0x10 } }] },
        tags: ['imsai'],
      },
    ]);
    // And the image now matches the machine it was tagged from.
    const ranked = await rankImagesForProfile(deps, 'imsai');
    expect(ranked.find((r) => r.filename === 'cpm.dsk')!.compat.status).toBe('compatible');
    await deps.instanceManager.destroy(info.id);
  });
});
