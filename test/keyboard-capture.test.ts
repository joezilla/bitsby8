/**
 * KeyboardCaptureService: settings layering, device resolution, write gating,
 * reconfigure, and status. The event source is a fake; /dev/input/by-id is a
 * temp directory.
 */

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  KeyboardCaptureService,
  isValidDeviceSetting,
  listKeyboardDevices,
  resolveKeyboardSettings,
} from '../src/services/keyboard-capture';

const A = 30;

function makeById(names: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbd-byid-'));
  for (const n of names) fs.writeFileSync(path.join(dir, n), '');
  return dir;
}

function setup(opts: {
  file?: Record<string, unknown>;
  settings?: Record<string, string>;
  devices?: string[];
  platform?: NodeJS.Platform;
} = {}) {
  const store = new Map(Object.entries(opts.settings ?? {}));
  const sources: any[] = [];
  const openSource = jest.fn((device: string, o: any) => {
    const src: any = new EventEmitter();
    src.device = device;
    src.opts = o;
    src.close = jest.fn(() => src.emit('close'));
    sources.push(src);
    return src;
  });
  const deps: any = {
    runtimeConfig: { keyboard: opts.file ?? {} },
    database: { getSetting: async (k: string) => store.get(k) ?? null },
    terminalManager: { isOpen: jest.fn(() => true), write: jest.fn(async () => undefined) },
    xmodemSender: { isRunning: jest.fn(() => false) },
    replayEngine: { isRunning: jest.fn(() => false) },
    io: { emit: jest.fn() },
  };
  const byIdDir = makeById(opts.devices ?? ['usb-Acme_Keyboard-event-kbd', 'usb-Acme_Mouse-event-mouse']);
  const svc = new KeyboardCaptureService(deps, {
    platform: opts.platform ?? 'linux',
    byIdDir,
    openSource: openSource as any,
    retryMs: 10_000,
  });
  return { svc, deps, store, sources, openSource, byIdDir };
}

describe('keyboard capture helpers', () => {
  test('lists only *-event-kbd devices', () => {
    const dir = makeById(['b-event-kbd', 'a-event-kbd', 'x-event-mouse']);
    expect(listKeyboardDevices(dir).map((d) => d.name)).toEqual(['a-event-kbd', 'b-event-kbd']);
    expect(listKeyboardDevices('/nonexistent-dir')).toEqual([]);
  });

  test('validates device settings', () => {
    expect(isValidDeviceSetting('auto')).toBe(true);
    expect(isValidDeviceSetting('/dev/input/by-id/x-event-kbd')).toBe(true);
    expect(isValidDeviceSetting('/dev/input/../sda')).toBe(false);
    expect(isValidDeviceSetting('/etc/passwd')).toBe(false);
    expect(isValidDeviceSetting('event0')).toBe(false);
  });

  test('live DB values override file defaults; null inherits', async () => {
    const deps: any = {
      runtimeConfig: { keyboard: { enabled: true, device: '/dev/input/event3', backspace: 'bs' } },
      database: { getSetting: async () => null },
    };
    expect(await resolveKeyboardSettings(deps)).toMatchObject({
      enabled: true, device: '/dev/input/event3', backspace: 'bs', enter: 'cr', grab: true,
    });
    const store = new Map([['keyboardCaptureEnabled', 'false'], ['keyboardCaptureDevice', 'auto']]);
    deps.database.getSetting = async (k: string) => store.get(k) ?? null;
    expect(await resolveKeyboardSettings(deps)).toMatchObject({ enabled: false, device: 'auto' });
  });
});

describe('KeyboardCaptureService', () => {
  test('disabled by default: opens nothing', async () => {
    const { svc, openSource } = setup();
    await svc.start();
    expect(openSource).not.toHaveBeenCalled();
    expect(svc.getStatus().state).toBe('disabled');
    svc.stop();
  });

  test('not Linux: unsupported, never opens', async () => {
    const { svc, openSource } = setup({ file: { enabled: true }, platform: 'darwin' });
    await svc.start();
    expect(openSource).not.toHaveBeenCalled();
    expect(svc.getStatus()).toMatchObject({ supported: false, state: 'disabled' });
    svc.stop();
  });

  test('auto picks the first keyboard and writes keys without draining', async () => {
    const { svc, deps, sources, byIdDir } = setup({ file: { enabled: true } });
    await svc.start();
    expect(sources).toHaveLength(1);
    expect(sources[0].device).toBe(path.join(byIdDir, 'usb-Acme_Keyboard-event-kbd'));
    expect(sources[0].opts.grab).toBe(true);
    expect(svc.getStatus().state).toBe('capturing');

    sources[0].emit('grab', true);
    sources[0].emit('event', { code: A, value: 1 });
    expect(deps.terminalManager.write).toHaveBeenCalledWith(Buffer.from('a'), false);
    expect(svc.getStatus()).toMatchObject({ grabbed: true, keysSent: 1 });
    expect(deps.io.emit).toHaveBeenCalledWith('keyboard:status', expect.objectContaining({ state: 'capturing' }));
    svc.stop();
  });

  test('drops keys while a transfer runs or the port is closed', async () => {
    const { svc, deps, sources } = setup({ file: { enabled: true } });
    await svc.start();
    deps.xmodemSender.isRunning.mockReturnValue(true);
    sources[0].emit('event', { code: A, value: 1 });
    deps.xmodemSender.isRunning.mockReturnValue(false);
    deps.replayEngine.isRunning.mockReturnValue(true);
    sources[0].emit('event', { code: A, value: 1 });
    deps.replayEngine.isRunning.mockReturnValue(false);
    deps.terminalManager.isOpen.mockReturnValue(false);
    sources[0].emit('event', { code: A, value: 1 });
    expect(deps.terminalManager.write).not.toHaveBeenCalled();
    expect(svc.getStatus()).toMatchObject({ keysSent: 0, keysDropped: 3 });
    svc.stop();
  });

  test('waits when no keyboard is present', async () => {
    const { svc, openSource } = setup({ file: { enabled: true }, devices: [] });
    await svc.start();
    expect(openSource).not.toHaveBeenCalled();
    expect(svc.getStatus().state).toBe('waiting');
    svc.stop();
  });

  test('unplug → waiting; a source error → error state', async () => {
    const { svc, sources } = setup({ file: { enabled: true } });
    await svc.start();
    sources[0].emit('close');
    expect(svc.getStatus()).toMatchObject({ state: 'waiting', device: null });
    svc.stop();

    const b = setup({ file: { enabled: true } });
    await b.svc.start();
    b.sources[0].emit('error', new Error('Cannot open x: Permission denied'));
    b.sources[0].emit('close');
    expect(b.svc.getStatus()).toMatchObject({ state: 'error', lastError: 'Cannot open x: Permission denied' });
    b.svc.stop();
  });

  test('reconfigure applies a live override immediately', async () => {
    const { svc, store, sources, openSource } = setup({ file: { enabled: false } });
    await svc.start();
    expect(openSource).not.toHaveBeenCalled();

    store.set('keyboardCaptureEnabled', 'true');
    await svc.reconfigure();
    expect(sources).toHaveLength(1);

    store.set('keyboardCaptureEnabled', 'false');
    await svc.reconfigure();
    expect(sources[0].close).toHaveBeenCalled();
    expect(svc.getStatus().state).toBe('disabled');
    svc.stop();
  });

  test('stop() closes the source', async () => {
    const { svc, sources } = setup({ file: { enabled: true } });
    await svc.start();
    svc.stop();
    expect(sources[0].close).toHaveBeenCalled();
  });
});
