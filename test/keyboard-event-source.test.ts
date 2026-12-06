/**
 * Event sources for evdev keyboards: record framing, raw/helper decoding, and
 * the helper → direct-read fallback. No hardware: the helper child and the
 * device stream are fakes.
 */

import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  RecordFramer,
  decodeRawRecord,
  rawEventSize,
  openEventSource,
} from '../src/services/keyboard-capture/event-source';

function helperRecord(type: number, code: number, value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt16LE(type, 0);
  b.writeUInt16LE(code, 2);
  b.writeInt32LE(value, 4);
  return b;
}

function rawRecord(size: number, type: number, code: number, value: number): Buffer {
  const b = Buffer.alloc(size); // timeval left zero
  b.writeUInt16LE(type, size - 8);
  b.writeUInt16LE(code, size - 6);
  b.writeInt32LE(value, size - 4);
  return b;
}

function fakeChild() {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn(() => child.emit('exit', null));
  return child;
}

describe('RecordFramer', () => {
  test('reassembles records split across chunks', () => {
    const out: Buffer[] = [];
    const f = new RecordFramer(8, (r) => out.push(Buffer.from(r)));
    const data = Buffer.concat([helperRecord(1, 30, 1), helperRecord(1, 30, 0)]);
    f.push(data.subarray(0, 3));
    f.push(data.subarray(3, 11));
    expect(out).toHaveLength(1);
    f.push(data.subarray(11));
    expect(out).toHaveLength(2);
    expect(out[1].readInt32LE(4)).toBe(0);
  });
});

describe('raw input_event decoding', () => {
  test('size follows the architecture', () => {
    expect(rawEventSize('arm64')).toBe(24);
    expect(rawEventSize('x64')).toBe(24);
    expect(rawEventSize('arm')).toBe(16);
  });

  test.each([16, 24])('decodes a %i-byte record', (size) => {
    expect(decodeRawRecord(rawRecord(size, 1, 46, 2))).toEqual({ type: 1, code: 46, value: 2 });
  });
});

describe('openEventSource', () => {
  test('helper path: parses stdout records, reports the grab, ignores non-key events', () => {
    const child = fakeChild();
    const spawn = jest.fn(() => child);
    const src = openEventSource('/dev/input/event0', { grab: true, helperPath: '/h', spawn: spawn as any });
    const events: any[] = [];
    const grabs: boolean[] = [];
    src.on('event', (e) => events.push(e));
    src.on('grab', (g) => grabs.push(g));

    expect(spawn).toHaveBeenCalledWith('python3', ['/h', '/dev/input/event0'], expect.anything());
    child.stderr.write('GRABBED\n');
    child.stdout.write(Buffer.concat([helperRecord(1, 30, 1), helperRecord(4, 4, 30)]));

    return new Promise<void>((resolve) => setImmediate(() => {
      expect(grabs).toEqual([true]);
      expect(events).toEqual([{ code: 30, value: 1 }]);
      resolve();
    }));
  });

  test('helper open failure surfaces as an error then close', async () => {
    const child = fakeChild();
    const src = openEventSource('/dev/input/event0', { grab: true, helperPath: '/h', spawn: (() => child) as any });
    const seen: string[] = [];
    src.on('error', (e) => seen.push(`error:${e.message}`));
    src.on('close', () => seen.push('close'));
    child.stderr.write('OPENFAIL Permission denied\n');
    await new Promise((r) => setImmediate(r));
    child.emit('exit', 3);
    expect(seen).toEqual(['error:Cannot open /dev/input/event0: Permission denied', 'close']);
  });

  test('unplug (exit 4) closes without an error', () => {
    const child = fakeChild();
    const src = openEventSource('/dev/input/event0', { grab: true, helperPath: '/h', spawn: (() => child) as any });
    const seen: string[] = [];
    src.on('error', () => seen.push('error'));
    src.on('close', () => seen.push('close'));
    child.emit('exit', 4);
    expect(seen).toEqual(['close']);
  });

  test('missing python3 falls back to reading the device directly', () => {
    const child = fakeChild();
    const stream: any = new PassThrough();
    const createReadStream = jest.fn(() => stream);
    const src = openEventSource('/dev/input/event0', {
      grab: true,
      helperPath: '/h',
      spawn: (() => child) as any,
      createReadStream: createReadStream as any,
      arch: 'arm',
    });
    const events: any[] = [];
    const grabs: boolean[] = [];
    src.on('event', (e) => events.push(e));
    src.on('grab', (g) => grabs.push(g));

    const enoent: any = new Error('spawn python3 ENOENT');
    enoent.code = 'ENOENT';
    child.emit('error', enoent);
    expect(createReadStream).toHaveBeenCalledWith('/dev/input/event0', expect.anything());

    stream.emit('open');
    stream.write(rawRecord(16, 1, 30, 1));
    return new Promise<void>((resolve) => setImmediate(() => {
      expect(grabs).toEqual([false]);
      expect(events).toEqual([{ code: 30, value: 1 }]);
      resolve();
    }));
  });

  test('close() kills the helper and emits close once', () => {
    const child = fakeChild();
    const src = openEventSource('/dev/input/event0', { grab: true, helperPath: '/h', spawn: (() => child) as any });
    const onClose = jest.fn();
    src.on('close', onClose);
    src.close();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
