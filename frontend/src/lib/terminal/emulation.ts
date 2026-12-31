/**
 * Terminal dialect translation for the browser console.
 *
 * xterm.js speaks ANSI/VT (our "vt102") and nothing else: it has no VT52 mode
 * (DECANM) and no ADM-3A mode, and it treats 0x0B/0x0C — the ADM-3A's cursor
 * up/right — as line feeds. So a CP/M program installed for one of those
 * terminals renders as garbage. This module sits on both sides of xterm:
 *
 *   host bytes ──createDecoder(type).feed()──▶ ANSI for xterm.write()
 *   xterm.onData ──encodeKeys(type)──────────▶ dialect key bytes to the host
 *
 * The byte stream stays raw everywhere else (server, MCP, recordings); this is
 * a display/keyboard-edge concern only.
 *
 * Imports nothing, deliberately, so the backend Jest suite can test it (see
 * `test/terminal-emulation.test.ts`, same pattern as `route-url.ts`). The
 * server keeps its own small key table for MCP and the physical keyboard
 * (`src/services/terminal-dialect.ts`); keep the two in step.
 */

export type TerminalType = 'vt102' | 'vt52' | 'adm3a';

export const TERMINAL_TYPES: readonly TerminalType[] = ['vt102', 'vt52', 'adm3a'];

export const TERMINAL_LABELS: Readonly<Record<TerminalType, string>> = {
  vt102: 'VT102 / ANSI',
  vt52: 'VT52',
  adm3a: 'ADM-3A',
};

export function isTerminalType(v: unknown): v is TerminalType {
  return typeof v === 'string' && (TERMINAL_TYPES as readonly string[]).includes(v);
}

export interface DecodeResult {
  /** What to hand to `term.write()`. vt102 returns the input bytes untouched. */
  screen: string | Uint8Array;
  /** Answerback the terminal itself would send to the host (e.g. VT52 ESC Z → ESC / Z). */
  reply: string;
}

export interface Decoder {
  readonly type: TerminalType;
  feed(bytes: Uint8Array): DecodeResult;
  /** Drop any partial sequence; returns the ANSI that puts xterm into this dialect's modes. */
  reset(): string;
}

const ESC = '\x1b';
const CSI = '\x1b[';

/** Modes each dialect needs from xterm. A VT52 does not auto-wrap; an ADM-3A does. */
const INIT: Readonly<Record<TerminalType, string>> = {
  vt102: `${CSI}?7h${ESC}(B${CSI}0m`,
  vt52: `${CSI}?7l${ESC}(B${CSI}0m`,
  adm3a: `${CSI}?7h${ESC}(B${CSI}0m`,
};

/**
 * One dialect, as data: which C0 controls it executes (and as what), and what
 * each `ESC x` means. `cursorAddress` is the final byte of the `ESC x row col`
 * form (both dialects bias row/col by 32). Anything not listed is dropped, so
 * ANSI bytes never leak through to xterm in a non-ANSI mode.
 */
interface Dialect {
  controls: Readonly<Record<number, string>>;
  escapes: Readonly<Record<string, string>>;
  cursorAddress: string;
  replies?: Readonly<Record<string, string>>;
}

const PASS = (c: number) => String.fromCharCode(c);

const VT52: Dialect = {
  // BEL BS HT LF CR. VT/FF/SO/SI are ignored by a VT52 (xterm would do LF / switch charset).
  controls: { 0x07: PASS(0x07), 0x08: PASS(0x08), 0x09: PASS(0x09), 0x0a: PASS(0x0a), 0x0d: PASS(0x0d) },
  escapes: {
    A: `${CSI}A`, // cursor up
    B: `${CSI}B`, // cursor down
    C: `${CSI}C`, // cursor right
    D: `${CSI}D`, // cursor left
    H: `${CSI}H`, // home
    I: `${ESC}M`, // reverse line feed
    J: `${CSI}J`, // erase to end of screen
    K: `${CSI}K`, // erase to end of line
    F: `${ESC}(0`, // enter graphics mode (DEC special graphics is the closest xterm has)
    G: `${ESC}(B`, // exit graphics mode
    // '=' / '>' (keypad modes), '<' (ANSI mode on a VT100), print-controller codes: no-ops here.
  },
  cursorAddress: 'Y',
  replies: { Z: `${ESC}/Z` }, // identify: "VT52 without copier"
};

const ADM3A: Dialect = {
  controls: {
    0x07: PASS(0x07), // bell
    0x08: PASS(0x08), // ^H cursor left
    0x09: PASS(0x09),
    0x0a: PASS(0x0a), // ^J cursor down / line feed
    0x0b: `${CSI}A`, // ^K cursor up    (xterm would line-feed)
    0x0c: `${CSI}C`, // ^L cursor right (xterm would line-feed)
    0x0d: PASS(0x0d),
    0x1a: `${CSI}H${CSI}2J`, // ^Z clear screen + home
    0x1e: `${CSI}H`, // ^^ home
  },
  escapes: {},
  cursorAddress: '=',
};

const DIALECTS: Readonly<Record<Exclude<TerminalType, 'vt102'>, Dialect>> = { vt52: VT52, adm3a: ADM3A };

type State = { k: 'text' } | { k: 'esc' } | { k: 'row' } | { k: 'col'; row: number };

class DialectDecoder implements Decoder {
  private state: State = { k: 'text' };
  constructor(
    readonly type: TerminalType,
    private readonly d: Dialect,
  ) {}

  reset(): string {
    this.state = { k: 'text' };
    return INIT[this.type];
  }

  feed(bytes: Uint8Array): DecodeResult {
    let screen = '';
    let reply = '';
    for (let i = 0; i < bytes.length; i++) {
      // Both are 7-bit terminals: the parity/high bit is ignored.
      const b = bytes[i] & 0x7f;

      if (b < 0x20) {
        if (b === 0x1b) {
          this.state = { k: 'esc' }; // ESC restarts any sequence in progress
          continue;
        }
        if (b === 0x18 || (b === 0x1a && this.state.k !== 'text')) {
          this.state = { k: 'text' }; // CAN/SUB abort a sequence
          continue;
        }
        // A control inside a sequence executes without ending it (DEC behaviour).
        screen += this.d.controls[b] ?? '';
        continue;
      }
      if (b === 0x7f) continue; // DEL is a fill character

      const s = this.state;
      switch (s.k) {
        case 'text':
          screen += String.fromCharCode(b);
          break;
        case 'esc': {
          const ch = String.fromCharCode(b);
          this.state = { k: 'text' };
          if (ch === this.d.cursorAddress) this.state = { k: 'row' };
          else if (this.d.escapes[ch] !== undefined) screen += this.d.escapes[ch];
          else if (this.d.replies?.[ch] !== undefined) reply += this.d.replies[ch];
          // anything else: swallowed
          break;
        }
        case 'row':
          this.state = { k: 'col', row: b - 0x20 };
          break;
        case 'col':
          this.state = { k: 'text' };
          screen += `${CSI}${s.row + 1};${b - 0x20 + 1}H`;
          break;
      }
    }
    return { screen, reply };
  }
}

class PassthroughDecoder implements Decoder {
  readonly type = 'vt102' as const;
  reset(): string {
    return INIT.vt102;
  }
  feed(bytes: Uint8Array): DecodeResult {
    return { screen: bytes, reply: '' };
  }
}

export function createDecoder(type: TerminalType): Decoder {
  return type === 'vt102' ? new PassthroughDecoder() : new DialectDecoder(type, DIALECTS[type]);
}

/**
 * Keys xterm reports as VT100 sequences, by name. xterm sends `ESC [ x` or
 * `ESC O x` for cursor keys depending on DECCKM; both are accepted.
 */
const XTERM_KEYS: Readonly<Record<string, string>> = {
  '\x1b[A': 'up', '\x1bOA': 'up',
  '\x1b[B': 'down', '\x1bOB': 'down',
  '\x1b[C': 'right', '\x1bOC': 'right',
  '\x1b[D': 'left', '\x1bOD': 'left',
  '\x1b[H': 'home', '\x1bOH': 'home',
  '\x1bOP': 'pf1', '\x1bOQ': 'pf2', '\x1bOR': 'pf3', '\x1bOS': 'pf4',
  '\x1b[3~': 'delete',
};

const DIALECT_KEYS: Readonly<Record<Exclude<TerminalType, 'vt102'>, Readonly<Record<string, string>>>> = {
  vt52: {
    up: '\x1bA', down: '\x1bB', right: '\x1bC', left: '\x1bD', home: '\x1bH',
    pf1: '\x1bP', pf2: '\x1bQ', pf3: '\x1bR', pf4: '\x1bS',
    delete: '\x7f',
  },
  adm3a: { up: '\x0b', down: '\x0a', right: '\x0c', left: '\x08', home: '\x1e', delete: '\x7f' },
};

/** A CSI/SS3 key report (or xterm's own query reply) — never meaningful to a non-ANSI host. */
const ANSI_KEY_REPORT = /^\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|O[\x40-\x7e])$/;

/**
 * Rewrite one xterm `onData` chunk for the dialect. Typed text and pastes pass
 * through; a whole-chunk VT100 key sequence is mapped, or dropped if the
 * dialect has no such key (an ADM-3A has no PF keys, nobody wants `ESC[5~`).
 */
export function encodeKeys(type: TerminalType, data: string): string {
  if (type === 'vt102') return data;
  const name = XTERM_KEYS[data];
  if (name !== undefined) return DIALECT_KEYS[type][name] ?? '';
  return ANSI_KEY_REPORT.test(data) ? '' : data;
}
