/**
 * KeyTranslator: evdev key events → bytes for a serial terminal.
 */

import { KeyTranslator } from '../src/services/keyboard-capture/key-translator';
import { KEY } from '../src/services/keyboard-capture/keymap-us';

const A = 30, C = 46, Z = 44, ONE = 2, LBRACKET = 26, SLASH = 53;

const press = (code: number) => ({ code, value: 1 });
const repeat = (code: number) => ({ code, value: 2 });
const release = (code: number) => ({ code, value: 0 });

function typeKeys(t: KeyTranslator, events: { code: number; value: number }[]): string {
  return events.map((e) => t.feed(e)?.toString('latin1') ?? '').join('');
}

describe('KeyTranslator', () => {
  test('plain letters and digits', () => {
    const t = new KeyTranslator();
    expect(typeKeys(t, [press(A), release(A), press(ONE), release(ONE)])).toBe('a1');
  });

  test('shift selects the shifted character, either shift key', () => {
    const t = new KeyTranslator();
    expect(typeKeys(t, [press(KEY.LEFTSHIFT), press(A), press(ONE), release(KEY.LEFTSHIFT), press(A)])).toBe('A!a');
    expect(typeKeys(t, [press(KEY.RIGHTSHIFT), press(SLASH), release(KEY.RIGHTSHIFT)])).toBe('?');
  });

  test('caps lock toggles on press only and affects letters only', () => {
    const t = new KeyTranslator();
    t.feed(press(KEY.CAPSLOCK));
    t.feed(repeat(KEY.CAPSLOCK)); // must not toggle back
    t.feed(release(KEY.CAPSLOCK));
    expect(typeKeys(t, [press(A), press(ONE)])).toBe('A1');
    // Shift inverts caps for letters.
    expect(typeKeys(t, [press(KEY.LEFTSHIFT), press(A), release(KEY.LEFTSHIFT)])).toBe('a');
    t.feed(press(KEY.CAPSLOCK));
    expect(typeKeys(t, [press(A)])).toBe('a');
  });

  test('ctrl produces control codes', () => {
    const t = new KeyTranslator();
    t.feed(press(KEY.LEFTCTRL));
    expect(t.feed(press(C))).toEqual(Buffer.from([0x03]));
    expect(t.feed(press(Z))).toEqual(Buffer.from([0x1a]));
    expect(t.feed(press(LBRACKET))).toEqual(Buffer.from([0x1b]));
    t.feed(release(KEY.LEFTCTRL));
    expect(t.feed(press(C))).toEqual(Buffer.from('c'));
  });

  test('auto-repeat emits; release emits nothing', () => {
    const t = new KeyTranslator();
    expect(t.feed(repeat(A))).toEqual(Buffer.from('a'));
    expect(t.feed(release(A))).toBeNull();
  });

  test('navigation keys emit VT100 sequences', () => {
    const t = new KeyTranslator();
    expect(t.feed(press(KEY.UP))?.toString()).toBe('\x1b[A');
    expect(t.feed(press(KEY.LEFT))?.toString()).toBe('\x1b[D');
  });

  test('backspace and enter follow the configured modes', () => {
    expect(new KeyTranslator().feed(press(KEY.BACKSPACE))).toEqual(Buffer.from([0x7f]));
    expect(new KeyTranslator({ backspace: 'bs' }).feed(press(KEY.BACKSPACE))).toEqual(Buffer.from([0x08]));
    expect(new KeyTranslator().feed(press(KEY.ENTER))?.toString()).toBe('\r');
    expect(new KeyTranslator({ enter: 'crlf' }).feed(press(KEY.ENTER))?.toString()).toBe('\r\n');
    expect(new KeyTranslator({ enter: 'lf' }).feed(press(KEY.KPENTER))?.toString()).toBe('\n');
  });

  test('modifiers and unknown keys emit nothing', () => {
    const t = new KeyTranslator();
    expect(t.feed(press(KEY.LEFTALT))).toBeNull();
    expect(t.feed(press(KEY.LEFTSHIFT))).toBeNull();
    expect(t.feed(press(59 /* F1 */))).toBeNull();
  });

  test('navigation keys follow the terminal dialect', () => {
    const vt52 = new KeyTranslator({ terminal: 'vt52' });
    expect(vt52.feed(press(KEY.UP))?.toString('latin1')).toBe('\x1bA');
    expect(vt52.feed(press(KEY.LEFT))?.toString('latin1')).toBe('\x1bD');
    expect(vt52.feed(press(KEY.PAGEUP))).toBeNull(); // a VT52 has no Page Up

    const adm = new KeyTranslator({ terminal: 'adm3a' });
    expect(adm.feed(press(KEY.UP))?.toString('latin1')).toBe('\x0b');
    expect(adm.feed(press(KEY.RIGHT))?.toString('latin1')).toBe('\x0c');
    expect(adm.feed(press(KEY.HOME))?.toString('latin1')).toBe('\x1e');
    // Typing is unaffected by the dialect.
    expect(adm.feed(press(A))?.toString('latin1')).toBe('a');
  });

  test('rejects an unknown layout', () => {
    expect(() => new KeyTranslator({ layout: 'xx' })).toThrow(/Unknown keyboard layout/);
  });
});
