/**
 * Tests for the Console abstraction (Bitsby8 Story 1.6, AD-6): shared TX
 * multiplexer (one source → N subscribers), RX write-through, and duck-typing
 * a console source out of a seed card.
 */

import { ConsoleHub, ConsoleWaitAdapter, IConsoleSource, consoleSourceFromCard } from '../src/services/console-hub';

function fakeSource() {
  let emit: (byte: number) => void = () => {};
  const rx: number[] = [];
  const source: IConsoleSource = {
    onOutput: (cb) => { emit = cb; },
    writeByte: (b) => rx.push(b),
  };
  return { source, rx, emit: (b: number) => emit(b) };
}

describe('ConsoleHub — shared TX multiplexer', () => {
  test('fans one source output out to every subscriber', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const a: number[][] = [];
    const b: number[][] = [];
    hub.subscribe({ onOutput: (d) => a.push([...d]) });
    hub.subscribe({ onOutput: (d) => b.push([...d]) });

    s.emit(0x41); // 'A'
    s.emit(0x3e); // '>'
    expect(a).toEqual([[0x41], [0x3e]]);
    expect(b).toEqual([[0x41], [0x3e]]);
    expect(hub.subscriberCount).toBe(2);
  });

  test('an unsubscribed subscriber stops receiving output', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const got: number[] = [];
    const off = hub.subscribe({ onOutput: (d) => got.push(d[0]) });
    s.emit(1);
    off();
    s.emit(2);
    expect(got).toEqual([1]);
    expect(hub.subscriberCount).toBe(0);
  });

  test('a throwing subscriber does not stall the machine TX', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const good: number[] = [];
    hub.subscribe({ onOutput: () => { throw new Error('bad subscriber'); } });
    hub.subscribe({ onOutput: (d) => good.push(d[0]) });
    expect(() => s.emit(0x42)).not.toThrow();
    expect(good).toEqual([0x42]);
  });

  test('write delivers input bytes to the source (RX)', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    hub.write('AB');
    hub.write(Uint8Array.of(0x0d));
    expect(s.rx).toEqual([0x41, 0x42, 0x0d]);
  });
});

describe('ConsoleHub — output buffer (readSince, for MCP request/response)', () => {
  test('buffers output even with no subscribers, and reads from a cursor', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    // No subscriber attached — output must still accumulate for later reads.
    for (const b of 'HI') s.emit(b.charCodeAt(0));

    const first = hub.readSince(0);
    expect(first.data).toBe('HI');
    expect(first.cursor).toBe(2);

    // Reading from the returned cursor yields only new output.
    s.emit('!'.charCodeAt(0));
    const next = hub.readSince(first.cursor);
    expect(next.data).toBe('!');
    expect(next.cursor).toBe(3);

    // A cursor at the end yields nothing new.
    expect(hub.readSince(next.cursor).data).toBe('');
  });

  test('a cursor older than the retained buffer clamps to the buffer start', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    for (let i = 0; i < 70 * 1024; i++) s.emit(0x41); // exceed the 64K cap
    const read = hub.readSince(0); // cursor 0 predates the retained window
    expect(read.cursor).toBe(70 * 1024);
    expect(read.data.length).toBe(64 * 1024); // clamped to retained bytes
    expect(read.data.length).toBeLessThan(70 * 1024);
  });
});

describe('consoleSourceFromCard', () => {
  test('extracts a source from a card exposing a serial channel (channelA)', () => {
    let cb: (byte: number) => void = () => {};
    const rx: number[] = [];
    const card = { id: 'sio', channelA: { onTransmit: (f: (b: number) => void) => { cb = f; }, enqueueRx: (b: number) => rx.push(b) } };
    const source = consoleSourceFromCard(card);
    expect(source).not.toBeNull();
    source!.writeByte(0x5a);
    expect(rx).toEqual([0x5a]);
    const out: number[] = [];
    source!.onOutput((b) => out.push(b));
    cb(0x39);
    expect(out).toEqual([0x39]);
  });

  test('returns null for a card with no console channel', () => {
    expect(consoleSourceFromCard({ id: 'dcdd' })).toBeNull();
    expect(consoleSourceFromCard(null)).toBeNull();
  });
});

describe('ConsoleWaitAdapter — the serial wait engine over a console hub', () => {
  test('starts at the hub\'s current position: pre-existing output is not replayed', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    s.emit(0x41); // output that predates the command
    const adapter = new ConsoleWaitAdapter(hub);
    expect(adapter.readMcpBuffer().length).toBe(0);
    s.emit(0x42);
    expect(adapter.readMcpBuffer().toString('latin1')).toBe('B');
  });

  test('clearMcpBuffer advances past what has already been emitted', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const adapter = new ConsoleWaitAdapter(hub);
    s.emit(0x41);
    adapter.clearMcpBuffer();
    expect(adapter.readMcpBuffer().length).toBe(0);
    s.emit(0x42);
    expect(adapter.readMcpBuffer().toString('latin1')).toBe('B');
  });

  test('clearing is non-destructive — other readers keep their own cursors', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const adapter = new ConsoleWaitAdapter(hub);
    s.emit(0x41);
    adapter.clearMcpBuffer();
    expect(hub.readSince(0).data).toBe('A'); // the browser terminal still sees it
  });

  test('high bytes round-trip through the latin1 buffer unchanged', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const adapter = new ConsoleWaitAdapter(hub);
    s.emit(0xff);
    s.emit(0x0d);
    expect([...adapter.readMcpBuffer()]).toEqual([0xff, 0x0d]);
  });

  test('listeners are pushed data, and dispose detaches every one of them', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const adapter = new ConsoleWaitAdapter(hub);
    const seen: number[] = [];
    const fn = (d: Buffer) => seen.push(d[0]);
    adapter.addMcpDataListener(fn);
    adapter.addMcpDataListener(fn); // idempotent — no double subscription
    expect(hub.subscriberCount).toBe(1);

    s.emit(0x41);
    expect(seen).toEqual([0x41]);

    adapter.dispose();
    expect(hub.subscriberCount).toBe(0);
    s.emit(0x42);
    expect(seen).toEqual([0x41]);
  });

  test('removeMcpDataListener detaches just that listener', () => {
    const s = fakeSource();
    const hub = new ConsoleHub(s.source);
    const adapter = new ConsoleWaitAdapter(hub);
    const fn = () => {};
    adapter.addMcpDataListener(fn);
    adapter.removeMcpDataListener(fn);
    expect(hub.subscriberCount).toBe(0);
    adapter.dispose(); // still safe with nothing attached
  });
});

describe('ConsoleHub session head capture', () => {
  /** A hub over a source we can push bytes into. */
  function hubOverSource() {
    let emit: (b: number) => void = () => {};
    const source = {
      onOutput: (cb: (b: number) => void) => {
        emit = cb;
      },
      writeByte: () => {},
    };
    const hub = new ConsoleHub(source);
    return { hub, push: (text: string) => { for (const ch of text) emit(ch.charCodeAt(0)); } };
  }

  test('a short session reports no gap and the tail holds everything', () => {
    const { hub, push } = hubOverSource();
    push('64K CP/M VERS 2.2\r\nA>');

    const session = hub.readSession();
    expect(session.gap).toBe(false);
    expect(session.totalBytes).toBe(21);
    expect(session.tail).toContain('CP/M');
    expect(session.head).toContain('CP/M');
  });

  test('the boot output survives a session that overflows the rolling buffer', () => {
    const { hub, push } = hubOverSource();
    push('BOOT-BANNER-HERE');
    push('x'.repeat(80 * 1024)); // evict the opening from the 64KB tail
    push('FINAL-A>');

    const session = hub.readSession();
    // The rolling tail has lost the banner...
    expect(session.tail).not.toContain('BOOT-BANNER-HERE');
    // ...but the retained head still has it. This is the whole point.
    expect(session.head.startsWith('BOOT-BANNER-HERE')).toBe(true);
    expect(session.tail.endsWith('FINAL-A>')).toBe(true);
    expect(session.gap).toBe(true);
  });

  test('the head is capped and never grows past its budget', () => {
    const { hub, push } = hubOverSource();
    push('y'.repeat(32 * 1024));
    expect(hub.readSession().head.length).toBe(8 * 1024);
  });

  test('readSince still behaves exactly as before', () => {
    const { hub, push } = hubOverSource();
    push('ABC');
    const first = hub.readSince(0);
    expect(first.data).toBe('ABC');
    expect(first.cursor).toBe(3);
    push('DE');
    expect(hub.readSince(first.cursor).data).toBe('DE');
  });
});
