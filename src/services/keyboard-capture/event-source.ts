/**
 * Key-event sources for a Linux evdev keyboard.
 *
 * Two ways in, one output (`'event'` with `{code, value}` for each EV_KEY):
 *
 *   - **Grab helper** (preferred): spawn `python3 bitsby8-kbdgrab <device>`. It
 *     takes the device exclusively (EVIOCGRAB) so the Pi's local console doesn't
 *     also receive the keys, and writes fixed 8-byte records
 *     `<u16 type, u16 code, s32 value>` (little-endian) to stdout.
 *   - **Direct read** (fallback when grab is off or python3 is missing): read the
 *     device ourselves and decode the kernel's `struct input_event` — 24 bytes on
 *     64-bit userspace, 16 on 32-bit. No exclusivity: keys also reach tty1.
 *
 * Events: `event` (KeyEvent), `grab` (boolean — whether exclusivity is held),
 * `error` (Error — fatal for this source), `close` (the source ended; the device
 * was unplugged or the helper exited). `close` is always the last event.
 */

import { EventEmitter } from 'events';
import { spawn as nodeSpawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import type { KeyEvent } from './key-translator';

export const EV_KEY = 1;
export const HELPER_RECORD_SIZE = 8;

export interface EventSource extends EventEmitter {
  close(): void;
}

/**
 * Splits a byte stream into fixed-size records, carrying a partial record over
 * to the next chunk — stream chunks have no reason to respect record edges.
 */
export class RecordFramer {
  private pending: Buffer = Buffer.alloc(0);
  constructor(
    private readonly size: number,
    private readonly onRecord: (rec: Buffer) => void,
  ) {}

  push(chunk: Buffer): void {
    let buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let off = 0;
    while (buf.length - off >= this.size) {
      this.onRecord(buf.subarray(off, off + this.size));
      off += this.size;
    }
    buf = buf.subarray(off);
    this.pending = Buffer.from(buf);
  }
}

/** Decode one helper record. */
export function decodeHelperRecord(rec: Buffer): { type: number; code: number; value: number } {
  return { type: rec.readUInt16LE(0), code: rec.readUInt16LE(2), value: rec.readInt32LE(4) };
}

/** Size of the kernel's `struct input_event` for this process's architecture. */
export function rawEventSize(arch: string = process.arch): number {
  return arch === 'arm' || arch === 'ia32' ? 16 : 24;
}

/** Decode one raw `struct input_event` (timeval, then type/code/value). */
export function decodeRawRecord(rec: Buffer): { type: number; code: number; value: number } {
  const off = rec.length - 8;
  return {
    type: rec.readUInt16LE(off),
    code: rec.readUInt16LE(off + 2),
    value: rec.readInt32LE(off + 4),
  };
}

export interface OpenOptions {
  grab: boolean;
  helperPath: string;
  /** Injection points for tests. */
  spawn?: typeof nodeSpawn;
  createReadStream?: typeof fs.createReadStream;
  arch?: string;
}

/** Open a keyboard event source, preferring the grab helper when `grab` is on. */
export function openEventSource(device: string, opts: OpenOptions): EventSource {
  const src = new EventEmitter() as EventSource;
  let closed = false;
  let child: ChildProcess | null = null;
  let stream: fs.ReadStream | null = null;

  const finish = (err?: Error) => {
    if (closed) return;
    closed = true;
    if (err) src.emit('error', err);
    src.emit('close');
  };
  const emitKey = (r: { type: number; code: number; value: number }) => {
    if (r.type === EV_KEY && !closed) src.emit('event', { code: r.code, value: r.value } as KeyEvent);
  };

  const openDirect = () => {
    const create = opts.createReadStream ?? fs.createReadStream;
    const size = rawEventSize(opts.arch);
    const framer = new RecordFramer(size, (rec) => emitKey(decodeRawRecord(rec)));
    // NOTE: a read on a char device parks one libuv threadpool thread until the
    // next key arrives, and close() can't interrupt it. Acceptable for a
    // fallback path; the helper is the normal route.
    stream = create(device, { highWaterMark: size * 64 });
    stream.on('open', () => src.emit('grab', false));
    stream.on('data', (chunk) => framer.push(chunk as Buffer));
    stream.on('error', (err: NodeJS.ErrnoException) => {
      // ENODEV = unplugged: an ordinary close, not a fault.
      finish(err.code === 'ENODEV' ? undefined : err);
    });
    stream.on('close', () => finish());
  };

  const openHelper = () => {
    const spawn = opts.spawn ?? nodeSpawn;
    const framer = new RecordFramer(HELPER_RECORD_SIZE, (rec) => emitKey(decodeHelperRecord(rec)));
    let stderrBuf = '';
    let openFail: string | null = null;
    let spawned = false;

    child = spawn('python3', [opts.helperPath, device], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('spawn', () => { spawned = true; });
    child.stdout?.on('data', (chunk: Buffer) => framer.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, nl).trim();
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line === 'GRABBED') src.emit('grab', true);
        else if (line.startsWith('GRABFAIL')) src.emit('grab', false);
        else if (line.startsWith('OPENFAIL')) openFail = line.slice('OPENFAIL'.length).trim();
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      child = null;
      // No python3 on this box: degrade to the direct reader rather than fail.
      if (!spawned && err.code === 'ENOENT' && !closed) {
        openDirect();
        return;
      }
      finish(err);
    });
    child.on('exit', (code) => {
      child = null;
      if (openFail !== null) finish(new Error(`Cannot open ${device}: ${openFail}`));
      else if (code !== 0 && code !== 4 && code !== null) {
        finish(new Error(`Keyboard helper exited with code ${code}`));
      } else finish();
    });
  };

  src.close = () => {
    if (child) child.kill('SIGTERM');
    if (stream) stream.destroy();
    finish();
  };

  if (opts.grab) openHelper();
  else openDirect();
  return src;
}
