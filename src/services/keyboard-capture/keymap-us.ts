/**
 * US keymap: Linux evdev key codes (linux/input-event-codes.h) → characters.
 *
 * Data, not logic, so another layout is just another table. Each printable
 * entry is `[unshifted, shifted]`. Keys that are modifiers, or that emit a
 * multi-byte sequence or a mode-dependent byte (Enter, Backspace), live in
 * `KEY` and are handled by the translator, not here.
 */

import type { NamedKey } from '../terminal-dialect';

/** evdev codes the translator treats specially. */
export const KEY = {
  ESC: 1,
  BACKSPACE: 14,
  TAB: 15,
  ENTER: 28,
  LEFTCTRL: 29,
  LEFTSHIFT: 42,
  RIGHTSHIFT: 54,
  LEFTALT: 56,
  CAPSLOCK: 58,
  KPENTER: 96,
  RIGHTCTRL: 97,
  RIGHTALT: 100,
  HOME: 102,
  UP: 103,
  PAGEUP: 104,
  LEFT: 105,
  RIGHT: 106,
  END: 107,
  DOWN: 108,
  PAGEDOWN: 109,
  INSERT: 110,
  DELETE: 111,
} as const;

export type Keymap = Readonly<Record<number, readonly [string, string]>>;

function row(startCode: number, unshifted: string, shifted: string): Record<number, [string, string]> {
  const out: Record<number, [string, string]> = {};
  for (let i = 0; i < unshifted.length; i++) out[startCode + i] = [unshifted[i], shifted[i]];
  return out;
}

export const KEYMAP_US: Keymap = {
  ...row(2, '1234567890-=', '!@#$%^&*()_+'),
  ...row(16, 'qwertyuiop[]', 'QWERTYUIOP{}'),
  ...row(30, "asdfghjkl;'`", 'ASDFGHJKL:"~'),
  43: ['\\', '|'],
  ...row(44, 'zxcvbnm,./', 'ZXCVBNM<>?'),
  55: ['*', '*'], // KPASTERISK
  57: [' ', ' '], // SPACE
  // Keypad, always numeric (NumLock is ignored: a vintage machine has no use
  // for keypad navigation, and the arrow cluster already covers it).
  71: ['7', '7'], 72: ['8', '8'], 73: ['9', '9'], 74: ['-', '-'],
  75: ['4', '4'], 76: ['5', '5'], 77: ['6', '6'], 78: ['+', '+'],
  79: ['1', '1'], 80: ['2', '2'], 81: ['3', '3'], 82: ['0', '0'], 83: ['.', '.'],
  98: ['/', '/'], // KPSLASH
};

/**
 * The navigation cluster, by name. The bytes depend on the terminal dialect
 * (ESC [ A, ESC A or ^K for "up") — see `KEY_BYTES` in `terminal-dialect.ts`.
 */
export const NAV_KEYS: Readonly<Record<number, NamedKey>> = {
  [KEY.UP]: 'up',
  [KEY.DOWN]: 'down',
  [KEY.RIGHT]: 'right',
  [KEY.LEFT]: 'left',
  [KEY.HOME]: 'home',
  [KEY.END]: 'end',
  [KEY.PAGEUP]: 'pageup',
  [KEY.PAGEDOWN]: 'pagedown',
  [KEY.INSERT]: 'insert',
};

export const KEYMAPS: Readonly<Record<string, Keymap>> = { us: KEYMAP_US };
