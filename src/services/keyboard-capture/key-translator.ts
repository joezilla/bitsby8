/**
 * Key-event → byte translation for a physical keyboard feeding a serial
 * terminal. Pure: no I/O, so every keyboard behaviour is unit-testable.
 *
 * The kernel reports *key* events, not characters: value 1 = press, 2 = the
 * kernel's own auto-repeat, 0 = release. Press and repeat both emit; release
 * only updates modifier state.
 */

import { KEY, KEYMAPS, Keymap, NAV_KEYS } from './keymap-us';
import { KEY_BYTES, TerminalType } from '../terminal-dialect';

export type BackspaceMode = 'bs' | 'del';
export type EnterMode = 'cr' | 'crlf' | 'lf';

export interface TranslatorOptions {
  layout?: string;
  backspace?: BackspaceMode;
  enter?: EnterMode;
  /** Dialect of the terminal being fed; decides the navigation-key bytes. Default vt102. */
  terminal?: TerminalType;
}

export interface KeyEvent {
  code: number;
  value: number;
}

const ENTER_BYTES: Record<EnterMode, string> = { cr: '\r', crlf: '\r\n', lf: '\n' };

export class KeyTranslator {
  private readonly keymap: Keymap;
  private readonly backspace: string;
  private readonly enter: string;
  private readonly nav: Readonly<Partial<Record<string, string>>>;
  private shiftL = false;
  private shiftR = false;
  private ctrlL = false;
  private ctrlR = false;
  private capsLock = false;

  constructor(opts: TranslatorOptions = {}) {
    const layout = opts.layout ?? 'us';
    const km = KEYMAPS[layout];
    if (!km) throw new Error(`Unknown keyboard layout: ${layout}`);
    this.keymap = km;
    this.backspace = opts.backspace === 'bs' ? '\x08' : '\x7f';
    this.enter = ENTER_BYTES[opts.enter ?? 'cr'];
    this.nav = KEY_BYTES[opts.terminal ?? 'vt102'];
  }

  /** Feed one EV_KEY event; returns the bytes to send, or null for none. */
  feed(ev: KeyEvent): Buffer | null {
    const down = ev.value !== 0;

    switch (ev.code) {
      case KEY.LEFTSHIFT: this.shiftL = down; return null;
      case KEY.RIGHTSHIFT: this.shiftR = down; return null;
      case KEY.LEFTCTRL: this.ctrlL = down; return null;
      case KEY.RIGHTCTRL: this.ctrlR = down; return null;
      case KEY.CAPSLOCK:
        // Toggle on the initial press only — not on release, not on repeat.
        if (ev.value === 1) this.capsLock = !this.capsLock;
        return null;
      case KEY.LEFTALT:
      case KEY.RIGHTALT:
        return null;
    }
    if (!down) return null;

    const out = this.translate(ev.code);
    return out === null ? null : Buffer.from(out, 'latin1');
  }

  private get shift(): boolean { return this.shiftL || this.shiftR; }
  private get ctrl(): boolean { return this.ctrlL || this.ctrlR; }

  private translate(code: number): string | null {
    switch (code) {
      case KEY.ESC: return '\x1b';
      case KEY.TAB: return '\t';
      case KEY.ENTER:
      case KEY.KPENTER: return this.enter;
      case KEY.BACKSPACE: return this.backspace;
      // A vintage line editor understands DEL, not a VT220 ESC[3~ sequence.
      case KEY.DELETE: return '\x7f';
    }
    const navKey = NAV_KEYS[code];
    // A key the dialect lacks (PgUp on an ADM-3A) sends nothing.
    if (navKey) return this.nav[navKey] ?? null;

    const entry = this.keymap[code];
    if (!entry) return null;
    const [plain, shifted] = entry;
    const isLetter = /^[a-z]$/.test(plain);
    // Caps Lock inverts Shift for letters only, like every PC keyboard.
    const ch = (isLetter ? this.shift !== this.capsLock : this.shift) ? shifted : plain;

    if (this.ctrl) {
      const c = ch.toUpperCase().charCodeAt(0);
      // Ctrl+@A-Z[\]^_ → 0x00..0x1F; Ctrl+? → DEL. Anything else: Ctrl ignored.
      if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c & 0x1f);
      if (ch === '?') return '\x7f';
      if (ch === ' ' || ch === '2') return '\x00';
    }
    return ch;
  }
}
