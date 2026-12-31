/**
 * Glue between an xterm.js `Terminal` and a console byte stream that may speak
 * a non-ANSI dialect. Both console surfaces (TerminalPage, InstanceConsole) use
 * it so the translation is wired once:
 *
 *   bridge.write(bytes)      host bytes → decoder → term.write(); answerbacks → send
 *   bridge.encode(data)      xterm onData (VT100 keys) → dialect key bytes
 *   bridge.setType(type)     switch dialects live (resets the screen)
 */

import type { Terminal } from '@xterm/xterm';
import { createDecoder, encodeKeys, type Decoder, type TerminalType } from './emulation';

export class DialectBridge {
  private decoder: Decoder;

  constructor(
    private readonly term: Terminal,
    type: TerminalType,
    /** Where the terminal's own answerbacks (VT52 identify) go — the same path as keystrokes. */
    private readonly send: (data: string) => void,
  ) {
    this.decoder = createDecoder(type);
    // vt102 needs nothing: a fresh xterm already is one.
    if (type !== 'vt102') term.write(this.decoder.reset());
  }

  get type(): TerminalType {
    return this.decoder.type;
  }

  write(bytes: Uint8Array): void {
    const { screen, reply } = this.decoder.feed(bytes);
    if (screen.length > 0) this.term.write(screen);
    if (reply) this.send(reply);
  }

  /** Local echo of what was typed — through the decoder, so an ADM-3A ^K moves up. */
  echo(data: string): void {
    if (this.decoder.type === 'vt102') this.term.write(data);
    else this.write(Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff));
  }

  encode(data: string): string {
    return encodeKeys(this.decoder.type, data);
  }

  /** Switch dialect. Clears the screen: what's on it was drawn under the old rules. */
  setType(type: TerminalType): void {
    if (type === this.decoder.type) return;
    this.decoder = createDecoder(type);
    this.term.reset();
    if (type !== 'vt102') this.term.write(this.decoder.reset());
  }
}
