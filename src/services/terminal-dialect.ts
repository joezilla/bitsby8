/**
 * Console terminal dialects — the server half.
 *
 * The console byte stream is raw end to end; *rendering* a dialect happens in
 * the browser (`frontend/src/lib/terminal/emulation.ts`, which translates
 * VT52 / ADM-3A to ANSI for xterm.js). The server only needs to know which
 * dialect a console speaks so it can
 *   - tell MCP agents (they read raw bytes and must interpret the escapes), and
 *   - encode *named keys* (MCP `keys`, the physical USB keyboard) into the
 *     bytes that dialect's software expects — "up" is ESC [ A on a VT102,
 *     ESC A on a VT52 and ^K on an ADM-3A.
 *
 * Keep the key tables here in step with the frontend's `DIALECT_KEYS`.
 */

import { z } from 'zod';

export const TERMINAL_TYPES = ['vt102', 'vt52', 'adm3a'] as const;
export type TerminalType = (typeof TERMINAL_TYPES)[number];
export const TerminalTypeSchema = z.enum(TERMINAL_TYPES);
export const DEFAULT_TERMINAL_TYPE: TerminalType = 'vt102';

export function isTerminalType(v: unknown): v is TerminalType {
  return typeof v === 'string' && (TERMINAL_TYPES as readonly string[]).includes(v);
}

export const NAMED_KEYS = [
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'insert',
  'pf1', 'pf2', 'pf3', 'pf4',
] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];
export const NamedKeySchema = z.enum(NAMED_KEYS);

/** Bytes per key per dialect. A key a dialect lacks is absent (sends nothing). */
export const KEY_BYTES: Readonly<Record<TerminalType, Readonly<Partial<Record<NamedKey, string>>>>> = {
  vt102: {
    up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
    home: '\x1b[H', end: '\x1b[F',
    pageup: '\x1b[5~', pagedown: '\x1b[6~', insert: '\x1b[2~',
    pf1: '\x1bOP', pf2: '\x1bOQ', pf3: '\x1bOR', pf4: '\x1bOS',
  },
  vt52: {
    up: '\x1bA', down: '\x1bB', right: '\x1bC', left: '\x1bD', home: '\x1bH',
    pf1: '\x1bP', pf2: '\x1bQ', pf3: '\x1bR', pf4: '\x1bS',
  },
  adm3a: { up: '\x0b', down: '\x0a', right: '\x0c', left: '\x08', home: '\x1e' },
};

/** Encode a list of named keys for a dialect; keys it lacks contribute nothing. */
export function encodeNamedKeys(type: TerminalType, keys: readonly NamedKey[]): string {
  const table = KEY_BYTES[type];
  return keys.map((k) => table[k] ?? '').join('');
}

/** Keys the dialect has no code for — so a tool can say what it dropped. */
export function unsupportedKeys(type: TerminalType, keys: readonly NamedKey[]): NamedKey[] {
  return keys.filter((k) => KEY_BYTES[type][k] === undefined);
}

/** One line an agent can act on: how to read this console's output. */
export const TERMINAL_TYPE_HINT: Readonly<Record<TerminalType, string>> = {
  vt102: 'ANSI/VT102 escapes (ESC [ ...).',
  vt52: 'VT52 escapes: ESC A/B/C/D cursor, ESC H home, ESC J/K erase, ESC Y <row+32> <col+32> cursor address.',
  adm3a: 'ADM-3A controls: ^H/^J/^K/^L cursor left/down/up/right, ^^ home, ^Z clear, ESC = <row+32> <col+32> cursor address.',
};
