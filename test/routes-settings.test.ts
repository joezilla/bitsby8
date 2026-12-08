/**
 * Route tests for /api/settings — the multi-client feature flag, writeMaster,
 * the toggle-off guard that refuses disabling while >1 client is connected, and
 * the two Jev advisory-AI flags that share this surface.
 */

import express from 'express';
import request from 'supertest';
import { registerSettingsRoutes } from '../src/routes/settings';

function buildApp(overrides: Partial<any> = {}) {
  // In-memory settings store standing in for the DB.
  const store = new Map<string, string>();
  const database: any = {
    getSetting: async (k: string) => store.get(k) ?? null,
    setSetting: async (k: string, v: string) => { store.set(k, v); },
  };

  const app = express();
  app.use(express.json());
  const router = express.Router();
  const deps: any = {
    database,
    multiClientServing: false,
    writeMaster: 'serial',
    connectionManager: { count: () => 0 },
    ...overrides,
  };
  registerSettingsRoutes(router, deps);
  app.use(router);
  return { app, deps };
}

describe('settings routes', () => {
  test('GET returns defaults', async () => {
    const { app } = buildApp();
    const res = await request(app).get('/api/settings');
    expect(res.status).toBe(200);
    // Both Jev features default OFF, and jevConfigured is false with no `jev`
    // config section — the server makes no outbound AI call out of the box.
    expect(res.body).toMatchObject({
      multiClientServing: false,
      writeMaster: 'serial',
      jevProfileAdvisor: false,
      jevPostmortem: false,
      jevConfigured: false,
    });
    // Spend counters ride along read-only so the cost of the two billed features is
    // visible where the operator already toggles them.
    expect(res.body.jevUsage).toMatchObject({ requests: 0, inputTokens: 0, errors: 0 });
  });

  test('PUT toggles each Jev flag independently', async () => {
    const { app } = buildApp();

    const one = await request(app).put('/api/settings').send({ jevProfileAdvisor: true });
    expect(one.status).toBe(200);
    expect(one.body.jevProfileAdvisor).toBe(true);
    expect(one.body.jevPostmortem).toBe(false);

    const two = await request(app).put('/api/settings').send({ jevPostmortem: true });
    expect(two.body.jevProfileAdvisor).toBe(true);
    expect(two.body.jevPostmortem).toBe(true);

    const off = await request(app).put('/api/settings').send({ jevProfileAdvisor: false });
    expect(off.body.jevProfileAdvisor).toBe(false);
    expect(off.body.jevPostmortem).toBe(true);
  });

  test('PUT rejects a non-boolean Jev flag', async () => {
    const { app } = buildApp();
    const res = await request(app).put('/api/settings').send({ jevPostmortem: 'please' });
    expect(res.status).toBe(400);
  });

  test('jevConfigured reflects the config-file layer, not the flags', async () => {
    // Flags on but no credential provisioned: the UI needs to see that the
    // feature is enabled yet inert until a restart with a key.
    const { app } = buildApp({ runtimeConfig: { jev: { enabled: true, apiKey: null } } });
    const res = await request(app).put('/api/settings').send({ jevPostmortem: true });
    expect(res.body.jevPostmortem).toBe(true);
    expect(res.body.jevConfigured).toBe(false);

    const ready = buildApp({ runtimeConfig: { jev: { enabled: true, apiKey: 'k' } } });
    const res2 = await request(ready.app).get('/api/settings');
    expect(res2.body.jevConfigured).toBe(true);
  });

  test('PUT enables multi-client and updates the live cache', async () => {
    const { app, deps } = buildApp();
    const res = await request(app).put('/api/settings').send({ multiClientServing: true });
    expect(res.status).toBe(200);
    expect(res.body.multiClientServing).toBe(true);
    expect(deps.multiClientServing).toBe(true);
  });

  test('PUT sets writeMaster', async () => {
    const { app, deps } = buildApp();
    const res = await request(app).put('/api/settings').send({ writeMaster: 'altair-1' });
    expect(res.status).toBe(200);
    expect(res.body.writeMaster).toBe('altair-1');
    expect(deps.writeMaster).toBe('altair-1');
  });

  test('PUT rejects a non-boolean multiClientServing', async () => {
    const { app } = buildApp();
    const res = await request(app).put('/api/settings').send({ multiClientServing: 'yes' });
    expect(res.status).toBe(400);
  });

  test('toggle-off is refused while >1 client is connected', async () => {
    const { app } = buildApp({ multiClientServing: true, connectionManager: { count: () => 2 } });
    const res = await request(app).put('/api/settings').send({ multiClientServing: false });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CLIENTS_CONNECTED');
    expect(res.body.connected).toBe(2);
  });

  test('toggle-off is allowed with one client connected', async () => {
    const { app, deps } = buildApp({ multiClientServing: true, connectionManager: { count: () => 1 } });
    const res = await request(app).put('/api/settings').send({ multiClientServing: false });
    expect(res.status).toBe(200);
    expect(deps.multiClientServing).toBe(false);
  });

  describe('USB keyboard capture (live overrides)', () => {
    test('GET reports null overrides and the file defaults', async () => {
      const { app } = buildApp({ runtimeConfig: { keyboard: { enabled: true, device: 'auto' } } });
      const res = await request(app).get('/api/settings');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        keyboardCaptureEnabled: null,
        keyboardCaptureDevice: null,
        keyboardDefaults: { enabled: true, device: 'auto' },
      });
      expect(Array.isArray(res.body.keyboardDevices)).toBe(true);
    });

    test('PUT stores overrides, reconfigures, and null clears them', async () => {
      const reconfigure = jest.fn(async () => undefined);
      const { app } = buildApp({
        keyboardCapture: { reconfigure, listDevices: () => [], getStatus: () => ({ state: 'capturing' }) },
      });
      const on = await request(app)
        .put('/api/settings')
        .send({ keyboardCaptureEnabled: true, keyboardCaptureDevice: '/dev/input/by-id/kb-event-kbd' });
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({
        keyboardCaptureEnabled: true,
        keyboardCaptureDevice: '/dev/input/by-id/kb-event-kbd',
        keyboardStatus: { state: 'capturing' },
      });
      expect(reconfigure).toHaveBeenCalledTimes(1);

      const off = await request(app)
        .put('/api/settings')
        .send({ keyboardCaptureEnabled: null, keyboardCaptureDevice: null });
      expect(off.body).toMatchObject({ keyboardCaptureEnabled: null, keyboardCaptureDevice: null });
    });

    test('PUT rejects a device outside /dev/input and applies nothing else', async () => {
      const { app, deps } = buildApp();
      const res = await request(app)
        .put('/api/settings')
        .send({ jevPostmortem: true, keyboardCaptureDevice: '/etc/passwd' });
      expect(res.status).toBe(400);
      expect(await deps.database.getSetting('jevPostmortem')).toBeNull();
    });

    test('PUT rejects a non-boolean enabled', async () => {
      const { app } = buildApp();
      const res = await request(app).put('/api/settings').send({ keyboardCaptureEnabled: 'yes' });
      expect(res.status).toBe(400);
    });

    test('a request without keyboard keys does not reconfigure', async () => {
      const reconfigure = jest.fn(async () => undefined);
      const { app } = buildApp({
        keyboardCapture: { reconfigure, listDevices: () => [], getStatus: () => null },
      });
      await request(app).put('/api/settings').send({ jevPostmortem: true });
      expect(reconfigure).not.toHaveBeenCalled();
    });
  });
  describe('serial terminal dialect (live override over the config default)', () => {
    test('GET reports vt102 when nothing is set, and the config-file default when it is', async () => {
      const plain = await request(buildApp().app).get('/api/settings');
      expect(plain.body).toMatchObject({ terminalType: null, terminalTypeDefault: 'vt102', terminalTypeEffective: 'vt102' });
      const filed = await request(buildApp({ runtimeConfig: { terminalType: 'vt52' } }).app).get('/api/settings');
      expect(filed.body).toMatchObject({ terminalType: null, terminalTypeDefault: 'vt52', terminalTypeEffective: 'vt52' });
    });

    test('PUT overrides live, re-keys the USB keyboard on a real change, and null inherits again', async () => {
      const reconfigure = jest.fn(async () => undefined);
      const { app } = buildApp({
        runtimeConfig: { terminalType: 'vt52' },
        keyboardCapture: { reconfigure, listDevices: () => [], getStatus: () => null },
      });
      const set = await request(app).put('/api/settings').send({ terminalType: 'adm3a' });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ terminalType: 'adm3a', terminalTypeEffective: 'adm3a' });
      expect(reconfigure).toHaveBeenCalledTimes(1);

      await request(app).put('/api/settings').send({ terminalType: 'adm3a' }); // same value
      expect(reconfigure).toHaveBeenCalledTimes(1);

      const cleared = await request(app).put('/api/settings').send({ terminalType: null });
      expect(cleared.body).toMatchObject({ terminalType: null, terminalTypeEffective: 'vt52' });
    });

    test('PUT rejects an unknown dialect and applies nothing else', async () => {
      const { app, deps } = buildApp();
      const res = await request(app).put('/api/settings').send({ jevPostmortem: true, terminalType: 'h19' });
      expect(res.status).toBe(400);
      expect(await deps.database.getSetting('jevPostmortem')).toBeNull();
    });
  });
});
