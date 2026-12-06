/**
 * Tests for disk-image archives: export images + metadata as a zip, import it
 * (or a plain zip of images) back, with the untrusted-input guards: name
 * allow-list, checksum, magic sniff, size limits, and conflict handling.
 */

import express from 'express';
import request from 'supertest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { Database } from '../src/database';
import { Dependencies } from '../src/types';
import { registerCardDefinition } from '../src/services/catalog';
import { setDiskRequirements, setDiskTags } from '../src/services/disk-metadata-service';
import {
  exportDiskArchive,
  importDiskArchive,
  MANIFEST_NAME,
  ArchiveManifest,
} from '../src/services/disk-archive-service';
import { registerDiskArchiveRoutes } from '../src/routes/disk-archive';
import { getClientMountRegistry } from '../src/client-mount-registry';

const SIO_SCHEMA = { basePortA: { type: 'u8', default: 0x02, min: 0, max: 0xfe } };

async function makeDeps(opts: { withRtc?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fdcsds-darc-'));
  const disksDir = path.join(dir, 'disks');
  await fs.mkdir(disksDir, { recursive: true });
  const db = new Database(path.join(dir, 'test.db'));
  await db.initialize();
  const deps = {
    database: db,
    config: { disksDir },
    driveManager: { getDriveState: () => null },
  } as unknown as Dependencies;
  await registerCardDefinition(deps, {
    manifest: { name: 'sio', version: '1.0.0', type: 'serial', configSchema: SIO_SCHEMA },
    source: 'seed',
  });
  if (opts.withRtc) {
    await registerCardDefinition(deps, {
      manifest: { name: 'rtc', version: '1.0.0', type: 'rtc', configSchema: {} },
      source: 'seed',
    });
  }
  return { deps, disksDir };
}

/** A recognisable fake image: not all zeros, so checksums mean something. */
const image = (seed: number, size = 4096) => Buffer.from(Array.from({ length: size }, (_, i) => (i * seed) & 0xff));

async function seeded() {
  const env = await makeDeps({ withRtc: true });
  await fs.writeFile(path.join(env.disksDir, 'cpm.dsk'), image(7));
  await fs.writeFile(path.join(env.disksDir, 'game.img'), image(13));
  await env.deps.database.upsertDiskNote('cpm.dsk', 'CP/M 2.2', 'Boots on SIO @ 0x10');
  await env.deps.database.setDiskPolicy('cpm.dsk', 'transient');
  await setDiskTags(env.deps, 'cpm.dsk', ['cpm22', 'imsai']);
  await setDiskRequirements(env.deps, 'cpm.dsk', {
    cpuKind: 'i8080',
    cards: [{ name: 'sio', config: { basePortA: 0x10 } }, { name: 'rtc', optional: true }],
  });
  return env;
}

afterEach(() => getClientMountRegistry().clearClient('c1'));

describe('export', () => {
  test('zips each image under disks/ with a manifest of its metadata', async () => {
    const { deps } = await seeded();
    const { zip } = await exportDiskArchive(deps, ['cpm.dsk', 'game.img']);
    const files = unzipSync(zip);
    expect(Object.keys(files).sort()).toEqual([MANIFEST_NAME, 'disks/cpm.dsk', 'disks/game.img']);
    expect(Buffer.from(files['disks/cpm.dsk']).equals(image(7))).toBe(true);
    const manifest = JSON.parse(Buffer.from(files[MANIFEST_NAME]).toString()) as ArchiveManifest;
    expect(manifest).toMatchObject({ format: 'bitsby8-disk-archive', version: 1 });
    expect(manifest.images[0]).toMatchObject({
      filename: 'cpm.dsk',
      size: 4096,
      description: 'CP/M 2.2',
      notes: 'Boots on SIO @ 0x10',
      writePolicy: 'transient',
      tags: ['cpm22', 'imsai'],
      requirements: { cpuKind: 'i8080', cards: [{ name: 'sio', config: { basePortA: 16 } }, { name: 'rtc', optional: true }] },
    });
    expect(manifest.images[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.images[1]).toMatchObject({ filename: 'game.img', tags: [], requirements: null, writePolicy: 'inherit' });
  });

  test('rejects missing images, traversal and an empty selection', async () => {
    const { deps } = await seeded();
    await expect(exportDiskArchive(deps, [])).rejects.toMatchObject({ statusCode: 400 });
    await expect(exportDiskArchive(deps, ['nope.dsk'])).rejects.toMatchObject({ statusCode: 404 });
    await expect(exportDiskArchive(deps, ['../etc.dsk'])).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('import', () => {
  test('round-trips images and metadata into another installation', async () => {
    const src = await seeded();
    const { zip } = await exportDiskArchive(src.deps, ['cpm.dsk', 'game.img']);
    const dst = await makeDeps({ withRtc: true });
    const res = await importDiskArchive(dst.deps, zip);
    expect(res.withMetadata).toBe(true);
    expect(res.skipped).toEqual([]);
    expect(res.imported.map((i) => i.filename)).toEqual(['cpm.dsk', 'game.img']);
    expect((await fs.readFile(path.join(dst.disksDir, 'cpm.dsk'))).equals(image(7))).toBe(true);
    expect(await dst.deps.database.getDiskTags('cpm.dsk')).toEqual(['cpm22', 'imsai']);
    expect(await dst.deps.database.getDiskPolicy('cpm.dsk')).toBe('transient');
    expect((await dst.deps.database.getDiskNote('cpm.dsk'))?.notes).toBe('Boots on SIO @ 0x10');
    expect(JSON.parse((await dst.deps.database.getDiskRequirements('cpm.dsk'))!)).toMatchObject({
      cards: [{ name: 'sio' }, { name: 'rtc' }],
    });
    // No temp files left behind.
    expect((await fs.readdir(dst.disksDir)).sort()).toEqual(['cpm.dsk', 'game.img']);
  });

  test('requirements naming cards this Catalog lacks are dropped with a warning, the rest kept', async () => {
    const src = await seeded();
    const { zip } = await exportDiskArchive(src.deps, ['cpm.dsk']);
    const dst = await makeDeps(); // no rtc card here
    const res = await importDiskArchive(dst.deps, zip);
    expect(res.imported[0].hasRequirements).toBe(true);
    expect(res.imported[0].warnings).toEqual([expect.stringMatching(/^Dropped card requirement rtc: unknown card "rtc"/)]);
    expect(JSON.parse((await dst.deps.database.getDiskRequirements('cpm.dsk'))!)).toEqual({
      cpuKind: 'i8080',
      cards: [{ name: 'sio', config: { basePortA: 16 } }],
    });
  });

  test('name clashes: rename keeps both, skip leaves the library alone, overwrite replaces', async () => {
    const src = await seeded();
    const { zip } = await exportDiskArchive(src.deps, ['cpm.dsk']);

    const renamed = await importDiskArchive(src.deps, zip);
    expect(renamed.imported[0]).toMatchObject({ filename: 'cpm-imported.dsk', originalFilename: 'cpm.dsk', overwritten: false });
    expect((await importDiskArchive(src.deps, zip)).imported[0].filename).toBe('cpm-imported2.dsk');

    const skipped = await importDiskArchive(src.deps, zip, { onConflict: 'skip' });
    expect(skipped.imported).toEqual([]);
    expect(skipped.skipped[0].reason).toMatch(/already exists/);

    await fs.writeFile(path.join(src.disksDir, 'cpm.dsk'), image(99));
    await setDiskTags(src.deps, 'cpm.dsk', ['local-only']);
    const over = await importDiskArchive(src.deps, zip, { onConflict: 'overwrite' });
    expect(over.imported[0]).toMatchObject({ filename: 'cpm.dsk', overwritten: true });
    expect((await fs.readFile(path.join(src.disksDir, 'cpm.dsk'))).equals(image(7))).toBe(true);
    expect(await src.deps.database.getDiskTags('cpm.dsk')).toEqual(['cpm22', 'imsai']);
  });

  test('overwrite is refused for an image mounted in a client or VM bay', async () => {
    const src = await seeded();
    const { zip } = await exportDiskArchive(src.deps, ['cpm.dsk']);
    getClientMountRegistry().set('c1', 0, path.join(src.disksDir, 'cpm.dsk'), false);
    const res = await importDiskArchive(src.deps, zip, { onConflict: 'overwrite' });
    expect(res.imported).toEqual([]);
    expect(res.skipped[0].reason).toMatch(/mounted/);
  });

  test('a plain zip of disk images imports without metadata; junk entries are ignored', async () => {
    const { deps, disksDir } = await makeDeps();
    const zip = zipSync({
      'stuff/a.dsk': new Uint8Array(image(3)),
      'readme.txt': strToU8('hi'),
      '__MACOSX/stuff/._a.dsk': strToU8('x'),
      '.hidden.dsk': new Uint8Array(image(5)),
    });
    const res = await importDiskArchive(deps, zip);
    expect(res.withMetadata).toBe(false);
    expect(res.imported.map((i) => i.filename)).toEqual(['a.dsk']);
    expect(await fs.readdir(disksDir)).toEqual(['a.dsk']);
  });

  test('untrusted input: traversal names, checksum mismatch, disguised executables, oversize', async () => {
    const { deps, disksDir } = await makeDeps();
    const good = new Uint8Array(image(9));
    const manifest = {
      format: 'bitsby8-disk-archive',
      version: 1,
      images: [
        { file: 'disks/x.dsk', filename: '../escape.dsk', sha256: '' },
        { file: 'disks/y.dsk', filename: 'y.dsk', sha256: 'f'.repeat(64) },
        { file: 'disks/elf.dsk', filename: 'elf.dsk' },
        { file: 'disks/big.dsk', filename: 'big.dsk' },
        { file: 'disks/ok.dsk', filename: 'ok.dsk' },
      ],
    };
    const elf = new Uint8Array(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46]);
    const zip = zipSync({
      [MANIFEST_NAME]: strToU8(JSON.stringify(manifest)),
      'disks/x.dsk': good,
      'disks/y.dsk': good,
      'disks/elf.dsk': elf,
      'disks/big.dsk': new Uint8Array(11 * 1024 * 1024),
      'disks/ok.dsk': good,
    });
    const res = await importDiskArchive(deps, zip);
    expect(res.imported.map((i) => i.filename)).toEqual(['ok.dsk']);
    const reasons = Object.fromEntries(res.skipped.map((s) => [s.filename, s.reason]));
    expect(reasons['../escape.dsk']).toMatch(/Invalid filename/);
    expect(reasons['y.dsk']).toMatch(/Checksum mismatch/);
    expect(reasons['elf.dsk']).toMatch(/ELF/);
    expect(reasons['big.dsk']).toMatch(/Too large/);
    expect(await fs.readdir(disksDir)).toEqual(['ok.dsk']);
    expect(await fs.readdir(path.dirname(disksDir))).not.toContain('escape.dsk');
  });

  test('rejects non-zips, foreign manifests, newer versions, and empty archives', async () => {
    const { deps } = await makeDeps();
    await expect(importDiskArchive(deps, strToU8('not a zip'))).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      importDiskArchive(deps, zipSync({ [MANIFEST_NAME]: strToU8('{"format":"other","images":[]}') })),
    ).rejects.toThrow(/not a bitsby8 disk archive/);
    await expect(
      importDiskArchive(deps, zipSync({ [MANIFEST_NAME]: strToU8('{"format":"bitsby8-disk-archive","version":9,"images":[]}') })),
    ).rejects.toThrow(/newer than this server/);
    await expect(importDiskArchive(deps, zipSync({ 'a.txt': strToU8('x') }))).rejects.toThrow(/no disk images/);
  });
});

describe('REST', () => {
  async function app() {
    const env = await seeded();
    const a = express();
    const router = express.Router();
    registerDiskArchiveRoutes(router, env.deps);
    a.use(router);
    return { a, ...env };
  }

  test('GET /api/images/export streams a named zip; POST /api/images/import reads it back', async () => {
    const { a } = await app();
    const exp = await request(a)
      .get('/api/images/export?name=cpm.dsk')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(exp.status).toBe(200);
    expect(exp.headers['content-type']).toBe('application/zip');
    expect(exp.headers['content-disposition']).toBe('attachment; filename="cpm.bitsby8.zip"');

    const imp = await request(a).post('/api/images/import').attach('archive', exp.body as Buffer, 'cpm.bitsby8.zip');
    expect(imp.status).toBe(200);
    expect(imp.body.imported[0]).toMatchObject({ filename: 'cpm-imported.dsk', tags: ['cpm22', 'imsai'] });

    const notZip = await request(a).post('/api/images/import').attach('archive', Buffer.from('x'), 'disk.dsk');
    expect(notZip.status).toBe(400);
    expect(notZip.body.error).toMatch(/Only \.zip/);
    expect((await request(a).get('/api/images/export')).status).toBe(400);
  });
});
