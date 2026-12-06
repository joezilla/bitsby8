/**
 * Jev profile boot-readiness advisory.
 *
 * The contracts under test, in order of importance:
 *   1. With the feature off, validateProfile is byte-for-byte what it always was
 *      and no outbound call happens.
 *   2. Deterministic facts are computed locally and passed as state — the model is
 *      never asked to recompute a boolean, and a question whose evidence is
 *      missing is omitted rather than guessed at.
 *   3. Cost controls hold: collisions short-circuit, identical input is cached.
 *   4. Any failure degrades to "no advice", leaving the deterministic result intact.
 *
 * Every response is mocked; no test touches the network.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Database } from '../src/database';
import { Dependencies } from '../src/types';
import { registerCardDefinition } from '../src/services/catalog';
import { _setSimForTests, SimModule } from '../src/services/bundle-registry';
import { validateProfile } from '../src/services/collision-validator';
import { ProfileContent } from '../src/services/profile-service';
import { _resetAdvisoryCache } from '../src/services/jev-profile-advisor';
import { JEV_PROFILE_ADVISOR_KEY } from '../src/services/feature-flags';

const fakeSim = {
  seedBundles: [
    {
      manifest: {
        name: 'sio',
        version: '1.0.0',
        type: 'serial',
        configSchema: { basePort: { type: 'u8', default: 0x10, min: 0, max: 0xfc } },
      },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: (cfg: Record<string, unknown>) => {
        const b = ((cfg.basePort as number) ?? 0x10) & 0xff;
        return { ports: [b, b + 1] };
      },
    },
    {
      manifest: {
        name: 'fdc',
        version: '1.0.0',
        type: 'floppy',
        configSchema: { basePort: { type: 'u8', default: 0x08, min: 0, max: 0xff } },
      },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: (cfg: Record<string, unknown>) => ({
        ports: [((cfg.basePort as number) ?? 0x08) & 0xff],
      }),
    },
    {
      manifest: {
        name: 'ram',
        version: '1.0.0',
        type: 'memory',
        configSchema: { base: { type: 'u16', default: 0, min: 0, max: 0xffff } },
      },
      cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
      claims: () => ({ ports: [] }),
      memory: () => [{ id: 'ram', base: 0, size: 0x4000, kind: 'ram' }],
    },
  ],
  withDefaults: (_m: unknown, c: Record<string, unknown> = {}) => ({ ...c }),
} as unknown as SimModule;

const JEV_ON = { enabled: true, apiKey: 'k-test' };

async function makeDeps(jev: Record<string, unknown> | undefined, flagOn: boolean): Promise<Dependencies> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fdcsds-advisor-'));
  const db = new Database(path.join(dir, 'test.db'));
  await db.initialize();
  if (flagOn) await db.setSetting(JEV_PROFILE_ADVISOR_KEY, 'true');
  const deps = {
    database: db,
    runtimeConfig: jev === undefined ? {} : { jev },
  } as unknown as Dependencies;
  for (const [name, type] of [
    ['sio', 'serial'],
    ['fdc', 'floppy'],
    ['ram', 'memory'],
  ] as const) {
    await registerCardDefinition(deps, {
      manifest: {
        name,
        version: '1.0.0',
        type,
        summary: `${name} test card`,
        configSchema: { basePort: { type: 'u8', default: 0x10, min: 0, max: 0xfc } },
      },
      source: 'seed',
    });
  }
  return deps;
}

const mem: ProfileContent['memory'] = [{ id: 'main', base: 0, size: 0x10000, kind: 'ram' }];
function profile(
  cards: ProfileContent['cards'],
  memory: ProfileContent['memory'] = mem,
): ProfileContent {
  return { cpuKind: 'i8080', clock: 'max', resetVector: 0, memory, cards };
}

const SERIAL_ONLY: ProfileContent['cards'] = [
  { id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x10 } },
];

/** A full Jev reply: two low nouls, one high, plus a readiness score. */
function jevBody(nouls: Record<string, number>, score = 1.4) {
  const answers: Record<string, unknown> = {};
  for (const [id, noul] of Object.entries(nouls)) answers[id] = { type: 'noul', noul };
  answers.boot_readiness = {
    type: 'score',
    score,
    legend: { '0': 'nothing observable', '1': 'no boot path', '2': 'partial', '3': 'boots' },
    probabilities: { '1': 0.6, '2': 0.4 },
    confidence: 0.55,
  };
  return { model: 'jev-1.13.0', answers, usage: { input_tokens: 100, output_tokens: 12 } };
}

describe('profile boot-readiness advisory', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    _setSimForTests(fakeSim);
    _resetAdvisoryCache();
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    _setSimForTests(null);
    (global as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  function mockOk(body: unknown): void {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => body } as Response);
  }

  // --- 1. the off-by-default contract ------------------------------------

  test('no advisory and no call when the feature flag is off', async () => {
    const deps = await makeDeps(JEV_ON, false);
    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    expect(v.advisory).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('no advisory and no call when jev is unconfigured', async () => {
    const deps = await makeDeps(undefined, true);
    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    expect(v.advisory).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('no advisory and no call when the caller did not ask', async () => {
    const deps = await makeDeps(JEV_ON, true);
    const v = await validateProfile(deps, profile(SERIAL_ONLY));
    expect(v.advisory).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the deterministic result is identical with and without the advisory', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1, boot_software_viable: 0.9 }));

    const plain = await validateProfile(deps, profile(SERIAL_ONLY));
    const withAdvisory = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });

    expect(withAdvisory.advisory).toBeDefined();
    const { advisory: _dropped, ...deterministic } = withAdvisory;
    expect(deterministic).toEqual(plain);
  });

  // --- 2. questions and state -------------------------------------------

  test('low nouls become findings, confident-yes nouls are omitted', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.05, boot_software_viable: 0.95 }));

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });

    const ids = v.advisory!.findings.map((f) => f.id);
    expect(ids).toContain('console_reachable');
    expect(ids).not.toContain('boot_software_viable');
    const finding = v.advisory!.findings.find((f) => f.id === 'console_reachable')!;
    expect(finding.severity).toBe('warn');
    expect(finding.probability).toBeCloseTo(0.05);
  });

  test('a split noul is reported as uncertain, not as a confident negative', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.5 }));

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    const finding = v.advisory!.findings.find((f) => f.id === 'console_reachable')!;
    expect(finding.severity).toBe('info');
    expect(finding.detail).toMatch(/unclear/i);
  });

  test('boot readiness score and legend are passed through', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }, 2.4));

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    expect(v.advisory!.bootReadiness).toMatchObject({ score: 2.4, confidence: 0.55 });
    expect(v.advisory!.model).toBe('jev-1.13.0');
  });

  test('deterministic facts are sent as state, not asked as questions', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }));

    await validateProfile(
      deps,
      profile([...SERIAL_ONLY, { id: 'd', ref: 'fdc@1.0.0', config: { basePort: 0x08 } }]),
      { advisory: true, profileName: 'testbox' },
    );

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    const facts = sent.state.machine;
    // Facts a computer can derive are computed locally...
    expect(facts.serialCards).toEqual(['a']);
    expect(facts.diskControllerCards).toEqual(['d']);
    expect(facts.contiguousRamFromZeroBytes).toBe(0x10000);
    expect(facts.effectiveResetVector).toBe('0x0000');
    expect(facts.resetVectorInRom).toBe(false);
    expect(facts.cards).toHaveLength(2);
    expect(facts.cards[0]).toMatchObject({ id: 'a', type: 'serial', capabilities: ['serial-io'] });
    // ...and are never re-asked as questions.
    expect(Object.keys(sent.questions).sort()).toEqual(
      ['boot_readiness', 'boot_software_viable', 'console_reachable', 'storage_coherent'].sort(),
    );
  });

  test('the storage question is omitted when there is no disk controller', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }));

    await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true, profileName: 'testbox' });

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(Object.keys(sent.questions)).not.toContain('storage_coherent');
  });

  test('unknown disk bindings omit the storage question and mark the result degraded', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }));

    // No profileName => an unsaved profile, so startup-disk evidence is unavailable.
    const v = await validateProfile(
      deps,
      profile([...SERIAL_ONLY, { id: 'd', ref: 'fdc@1.0.0', config: { basePort: 0x08 } }]),
      { advisory: true },
    );

    expect(v.advisory!.degraded).toBe(true);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(Object.keys(sent.questions)).not.toContain('storage_coherent');
  });

  test('the POST route threads `name` through so the editor is not always degraded', async () => {
    // Without the name there are no disk bindings to inspect, so every editor
    // validation came back degraded and never asked the storage question — while the
    // UI told the operator to save and bind disks, which could not help.
    const express = require('express');
    const request = require('supertest');
    const { registerProfileRoutes } = require('../src/routes/profiles');

    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }));
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerProfileRoutes(router, deps);
    app.use(router);

    const res = await request(app)
      .post('/api/profiles/validate')
      .send({
        cards: [
          { id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x10 } },
          { id: 'd', ref: 'fdc@1.0.0', config: { basePort: 0x08 } },
        ],
        memory: mem,
        advisory: true,
        name: 'testbox',
      });

    expect(res.status).toBe(200);
    expect(res.body.advisory.degraded).toBe(false);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(Object.keys(sent.questions)).toContain('storage_coherent');
  });

  test('a named profile with known (empty) bindings is not degraded', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.9 }));

    const v = await validateProfile(deps, profile(SERIAL_ONLY), {
      advisory: true,
      profileName: 'testbox',
    });
    expect(v.advisory!.degraded).toBe(false);
  });

  // --- 3. cost controls -------------------------------------------------

  test('collisions short-circuit the advisory entirely', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1 }));

    const v = await validateProfile(
      deps,
      // Both cards claim port 0x10 — an electrically illegal machine.
      profile([
        { id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x10 } },
        { id: 'b', ref: 'fdc@1.0.0', config: { basePort: 0x10 } },
      ]),
      { advisory: true },
    );

    expect(v.ok).toBe(false);
    expect(v.advisory).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('identical input is served from cache — one call, not two', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1 }));

    const first = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    const second = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.advisory).toEqual(first.advisory);
  });

  test('a changed card config is a cache miss', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1 }));

    await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    await validateProfile(deps, profile([{ id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x20 } }]), {
      advisory: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // --- 4. degradation ---------------------------------------------------

  test('a non-integer card config value cannot break validation', async () => {
    // The cache key runs through jcsCanonicalize, which THROWS on non-integer
    // numbers (it exists for Primitive manifests, which hold only integers). Card
    // config is operator-supplied, so a float must fall back, not blow up the
    // deterministic result the caller is waiting on.
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1 }));

    const v = await validateProfile(
      deps,
      profile([{ id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x10, trimPotScale: 2.5 } }]),
      { advisory: true },
    );

    expect(v.ok).toBe(true);
    expect(v.claims).toHaveLength(1);
    expect(v.advisory).toBeDefined();
  });

  test('the canonicalize fallback still distinguishes different backplanes', async () => {
    // The fallback path (a float in card config) must not collapse nested objects
    // into {} — that would hand one machine another machine's advisory.
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody({ console_reachable: 0.1 }));

    await validateProfile(
      deps,
      profile([{ id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x10, trim: 2.5 } }]),
      { advisory: true },
    );
    await validateProfile(
      deps,
      profile([{ id: 'a', ref: 'sio@1.0.0', config: { basePort: 0x20, trim: 2.5 } }]),
      { advisory: true },
    );

    // Different ports => different key => a second call, not a stale cache hit.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a thrown error anywhere in the advisory never fails validation', async () => {
    const deps = await makeDeps(JEV_ON, true);
    // Make state-gathering itself explode, not just the transport.
    (deps.database as unknown as { listCardDefinitions: () => never }).listCardDefinitions = () => {
      throw new Error('db exploded');
    };

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });

    expect(v.ok).toBe(true);
    expect(v.advisory).toBeUndefined();
    expect(v.claims).toHaveLength(1);
  });

  test('an unreachable API leaves the deterministic result intact', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockRejectedValue(new Error('ENOTFOUND jev.invalid'));

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });

    expect(v.advisory).toBeUndefined();
    expect(v.ok).toBe(true);
    expect(v.claims).toHaveLength(1);
    expect(v.warnings.length).toBeGreaterThan(0); // deterministic reset-vector advisory
  });

  test('a 401 does not produce an advisory and is not cached as success', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) } as Response);

    const v = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    expect(v.advisory).toBeUndefined();

    mockOk(jevBody({ console_reachable: 0.1 }));
    const retry = await validateProfile(deps, profile(SERIAL_ONLY), { advisory: true });
    expect(retry.advisory).toBeDefined();
  });
});
