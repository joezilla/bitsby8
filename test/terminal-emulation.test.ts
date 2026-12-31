/**
 * Browser-console dialect translation (VT52 / ADM-3A → ANSI for xterm.js, and
 * xterm's VT100 key reports → dialect keys). `emulation.ts` imports nothing so
 * it is testable from this backend suite; the xterm wiring is verified in the
 * browser.
 */

import { createDecoder, encodeKeys, isTerminalType } from '../frontend/src/lib/terminal/emulation';

const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const screenOf = (type: 'vt52' | 'adm3a', ...chunks: string[]) => {
  const d = createDecoder(type);
  return chunks.map((c) => d.feed(bytes(c)).screen as string).join('');
};

describe('vt102 passthrough', () => {
  test('returns the very same bytes, untouched', () => {
    const d = createDecoder('vt102');
    const input = bytes('\x1b[2J\x0b\x0c\xff');
    const r = d.feed(input);
    expect(r.screen).toBe(input);
    expect(r.reply).toBe('');
  });
  test('encodeKeys is identity', () => {
    expect(encodeKeys('vt102', '\x1b[A')).toBe('\x1b[A');
    expect(encodeKeys('vt102', '\x1b[5~')).toBe('\x1b[5~');
  });
});

describe('VT52 decoder', () => {
  test('cursor movement, home, erase, reverse index', () => {
    expect(screenOf('vt52', '\x1bA\x1bB\x1bC\x1bD')).toBe('\x1b[A\x1b[B\x1b[C\x1b[D');
    expect(screenOf('vt52', '\x1bH\x1bJ\x1bK\x1bI')).toBe('\x1b[H\x1b[J\x1b[K\x1bM');
  });
  test('ESC Y row col → CUP, 32-biased', () => {
    expect(screenOf('vt52', '\x1bY' + String.fromCharCode(32 + 5, 32 + 10) + 'x')).toBe('\x1b[6;11Hx');
  });
  test('ESC Y split across chunks', () => {
    expect(screenOf('vt52', 'a\x1b', 'Y', '%', '*b')).toBe('a\x1b[6;11Hb');
  });
  test('graphics mode maps to DEC special graphics', () => {
    expect(screenOf('vt52', '\x1bFq\x1bG')).toBe('\x1b(0q\x1b(B');
  });
  test('ESC Z produces the identify reply, not screen output', () => {
    const r = createDecoder('vt52').feed(bytes('\x1bZ'));
    expect(r.screen).toBe('');
    expect(r.reply).toBe('\x1b/Z');
  });
  test('ANSI and unknown escapes do not leak through', () => {
    // ESC [ is swallowed as an unknown escape; the rest prints as text.
    expect(screenOf('vt52', '\x1b[2J')).toBe('2J');
    expect(screenOf('vt52', '\x1b=\x1b>\x1b<ok')).toBe('ok');
  });
  test('VT/FF/SO/SI and DEL are ignored; BEL BS HT LF CR pass', () => {
    expect(screenOf('vt52', '\x0b\x0c\x0e\x0f\x7f')).toBe('');
    expect(screenOf('vt52', '\x07\x08\t\n\r')).toBe('\x07\x08\t\n\r');
  });
  test('the high bit is ignored', () => {
    expect(screenOf('vt52', String.fromCharCode(0xc1, 0xc2, 0x9b) + 'A')).toBe('AB\x1b[A');
  });
  test('a control inside a sequence executes without ending it; CAN aborts', () => {
    expect(screenOf('vt52', '\x1bY\r%*')).toBe('\r\x1b[6;11H');
    expect(screenOf('vt52', '\x1bY\x18AB')).toBe('AB');
  });
  test('reset() drops a partial sequence and disables auto-wrap', () => {
    const d = createDecoder('vt52');
    d.feed(bytes('\x1bY'));
    expect(d.reset()).toContain('\x1b[?7l');
    expect(d.feed(bytes('AB')).screen).toBe('AB');
  });
});

describe('ADM-3A decoder', () => {
  test('^K and ^L move the cursor instead of line-feeding', () => {
    expect(screenOf('adm3a', '\x0b\x0c')).toBe('\x1b[A\x1b[C');
  });
  test('^H ^J CR pass natively', () => {
    expect(screenOf('adm3a', '\x08\n\r')).toBe('\x08\n\r');
  });
  test('^^ homes, ^Z clears and homes', () => {
    expect(screenOf('adm3a', '\x1e\x1a')).toBe('\x1b[H\x1b[H\x1b[2J');
  });
  test('ESC = row col → CUP, also when split', () => {
    expect(screenOf('adm3a', '\x1b=', ' ', ' X')).toBe('\x1b[1;1HX');
    expect(screenOf('adm3a', '\x1b=7o')).toBe('\x1b[24;80H');
  });
  test('any other escape is swallowed; SUB aborts a sequence without clearing', () => {
    expect(screenOf('adm3a', '\x1bTx\x1b[H')).toBe('xH');
    expect(screenOf('adm3a', '\x1b=\x1aZ')).toBe('Z');
  });
  test('no identify reply', () => {
    expect(createDecoder('adm3a').feed(bytes('\x1bZ')).reply).toBe('');
  });
  test('reset() enables auto-wrap', () => {
    expect(createDecoder('adm3a').reset()).toContain('\x1b[?7h');
  });
});

describe('encodeKeys', () => {
  test('VT52 cursor and PF keys, either DECCKM form', () => {
    expect(encodeKeys('vt52', '\x1b[A')).toBe('\x1bA');
    expect(encodeKeys('vt52', '\x1bOD')).toBe('\x1bD');
    expect(encodeKeys('vt52', '\x1bOP')).toBe('\x1bP');
    expect(encodeKeys('vt52', '\x1bOS')).toBe('\x1bS');
  });
  test('ADM-3A cursor keys are control codes', () => {
    expect(encodeKeys('adm3a', '\x1b[A')).toBe('\x0b');
    expect(encodeKeys('adm3a', '\x1b[B')).toBe('\x0a');
    expect(encodeKeys('adm3a', '\x1b[C')).toBe('\x0c');
    expect(encodeKeys('adm3a', '\x1b[D')).toBe('\x08');
    expect(encodeKeys('adm3a', '\x1b[H')).toBe('\x1e');
  });
  test('Delete sends DEL', () => {
    expect(encodeKeys('vt52', '\x1b[3~')).toBe('\x7f');
    expect(encodeKeys('adm3a', '\x1b[3~')).toBe('\x7f');
  });
  test('keys the dialect lacks, and xterm query replies, are dropped', () => {
    expect(encodeKeys('adm3a', '\x1bOP')).toBe('');
    expect(encodeKeys('vt52', '\x1b[5~')).toBe('');
    expect(encodeKeys('vt52', '\x1b[?1;2c')).toBe('');
  });
  test('typed text, a bare ESC and pastes pass through', () => {
    expect(encodeKeys('adm3a', 'DIR\r')).toBe('DIR\r');
    expect(encodeKeys('vt52', '\x1b')).toBe('\x1b');
    expect(encodeKeys('vt52', 'a\x1b[Ab')).toBe('a\x1b[Ab');
  });
});

test('isTerminalType', () => {
  expect(isTerminalType('vt52')).toBe(true);
  expect(isTerminalType('h19')).toBe(false);
  expect(isTerminalType(undefined)).toBe(false);
});
