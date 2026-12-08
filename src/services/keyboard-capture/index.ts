/**
 * Physical USB keyboard → serial terminal (Linux / Raspberry Pi).
 *
 * Reads a locally attached keyboard through evdev and writes the translated
 * bytes to the terminal serial port, so an operator at the Pi can type into the
 * real machine's console with no browser.
 *
 * Settings follow the two-layer convention (CLAUDE.md):
 *   - `keyboard.*` in the config file — install-time defaults (restart-required):
 *     enabled, device, layout, grab, backspace, enter, helperPath.
 *   - DB settings `keyboardCaptureEnabled` / `keyboardCaptureDevice` — live
 *     operator overrides of enabled/device, applied via `reconfigure()`.
 *
 * Keys typed while an XMODEM send or a replay is running are dropped (and
 * counted): an interleaved keystroke would corrupt the transfer.
 */

import * as fs from 'fs';
import * as path from 'path';
import { KeyTranslator, BackspaceMode, EnterMode } from './key-translator';
import { TerminalType } from '../terminal-dialect';
import { resolveSerialTerminalType } from '../terminal-settings';
import { openEventSource, EventSource, OpenOptions } from './event-source';
import {
  getKeyboardCaptureEnabled,
  getKeyboardCaptureDevice,
} from '../feature-flags';

export const BY_ID_DIR = '/dev/input/by-id';
export const DEFAULT_HELPER_PATH = path.resolve(__dirname, '../../../scripts/bitsby8-kbdgrab');
const RETRY_MS = 3000;
const STATUS_THROTTLE_MS = 1000;

export type CaptureState = 'disabled' | 'waiting' | 'capturing' | 'error';

export interface KeyboardCaptureStatus {
  supported: boolean;
  enabled: boolean;
  state: CaptureState;
  /** The configured selection: 'auto' or a device path. */
  deviceSetting: string;
  /** The device actually opened (resolved from 'auto'), or null. */
  device: string | null;
  grabbed: boolean;
  keysSent: number;
  keysDropped: number;
  lastError: string | null;
}

export interface KeyboardDevice {
  /** The by-id name, e.g. `usb-Logitech_USB_Keyboard-event-kbd`. */
  name: string;
  path: string;
}

/** Effective settings: file defaults with live DB overrides applied. */
export interface EffectiveKeyboardSettings {
  enabled: boolean;
  device: string;
  layout: string;
  grab: boolean;
  backspace: BackspaceMode;
  enter: EnterMode;
  helperPath: string;
  /** The serial terminal's dialect (live DB setting over the config default). */
  terminal: TerminalType;
}

/** The subset of Dependencies this service touches (keeps tests small). */
export interface KeyboardCaptureDeps {
  runtimeConfig: { keyboard?: Record<string, unknown> } | null;
  database: { getSetting(k: string): Promise<string | null> };
  terminalManager: { isOpen(): boolean; write(data: Buffer, drain?: boolean): Promise<void> };
  xmodemSender?: { isRunning(): boolean } | null;
  replayEngine?: { isRunning(): boolean } | null;
  io?: { emit(event: string, payload: unknown): unknown } | null;
}

export interface KeyboardCaptureOptions {
  platform?: NodeJS.Platform;
  byIdDir?: string;
  openSource?: (device: string, opts: OpenOptions) => EventSource;
  retryMs?: number;
}

/** List keyboards under /dev/input/by-id (only `*-event-kbd` entries). */
export function listKeyboardDevices(dir: string = BY_ID_DIR): KeyboardDevice[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('-event-kbd'))
    .sort()
    .map((name) => ({ name, path: path.join(dir, name) }));
}

/** True when a device setting is 'auto' or a normalised path under /dev/input/. */
export function isValidDeviceSetting(value: string): boolean {
  if (value === 'auto') return true;
  if (!path.isAbsolute(value)) return false;
  const norm = path.posix.normalize(value);
  return norm === value && norm.startsWith('/dev/input/');
}

export async function resolveKeyboardSettings(
  deps: Pick<KeyboardCaptureDeps, 'runtimeConfig' | 'database'>,
): Promise<EffectiveKeyboardSettings> {
  const file = (deps.runtimeConfig?.keyboard ?? {}) as Record<string, unknown>;
  const liveEnabled = await getKeyboardCaptureEnabled(deps.database);
  const liveDevice = await getKeyboardCaptureDevice(deps.database);
  return {
    enabled: liveEnabled ?? file.enabled === true,
    device: liveDevice ?? (typeof file.device === 'string' ? file.device : 'auto'),
    layout: typeof file.layout === 'string' ? file.layout : 'us',
    grab: file.grab !== false,
    backspace: file.backspace === 'bs' ? 'bs' : 'del',
    enter: file.enter === 'crlf' || file.enter === 'lf' ? file.enter : 'cr',
    helperPath: typeof file.helperPath === 'string' && file.helperPath
      ? file.helperPath
      : DEFAULT_HELPER_PATH,
    terminal: await resolveSerialTerminalType(deps),
  };
}

export class KeyboardCaptureService {
  private readonly platform: NodeJS.Platform;
  private readonly byIdDir: string;
  private readonly openSource: (device: string, opts: OpenOptions) => EventSource;
  private readonly retryMs: number;

  private settings: EffectiveKeyboardSettings | null = null;
  private translator: KeyTranslator | null = null;
  private source: EventSource | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private running = false;
  private generation = 0;

  private status: KeyboardCaptureStatus;

  constructor(private readonly deps: KeyboardCaptureDeps, opts: KeyboardCaptureOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.byIdDir = opts.byIdDir ?? BY_ID_DIR;
    this.openSource = opts.openSource ?? openEventSource;
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.status = {
      supported: this.platform === 'linux',
      enabled: false,
      state: 'disabled',
      deviceSetting: 'auto',
      device: null,
      grabbed: false,
      keysSent: 0,
      keysDropped: 0,
      lastError: this.platform === 'linux' ? null : 'USB keyboard capture is Linux only',
    };
  }

  getStatus(): KeyboardCaptureStatus {
    return { ...this.status };
  }

  listDevices(): KeyboardDevice[] {
    return listKeyboardDevices(this.byIdDir);
  }

  async start(): Promise<void> {
    this.running = true;
    await this.reconfigure();
  }

  /** Re-read settings and (re)open the device. Safe to call at any time. */
  async reconfigure(): Promise<void> {
    if (!this.running) return;
    const gen = ++this.generation;
    const settings = await resolveKeyboardSettings(this.deps);
    if (gen !== this.generation || !this.running) return; // superseded meanwhile
    this.closeSource();
    this.settings = settings;
    this.status.enabled = settings.enabled;
    this.status.deviceSetting = settings.device;

    if (!this.status.supported || !settings.enabled) {
      this.setState('disabled', null);
      return;
    }
    try {
      this.translator = new KeyTranslator(settings);
    } catch (err) {
      this.setState('error', (err as Error).message);
      return;
    }
    this.tryOpen(gen);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.closeSource();
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
  }

  // ---------------------------------------------------------------------------

  private resolveDevice(): string | null {
    const setting = this.settings!.device;
    if (setting === 'auto') return this.listDevices()[0]?.path ?? null;
    return fs.existsSync(setting) ? setting : null;
  }

  private tryOpen(gen: number): void {
    if (gen !== this.generation || !this.running || !this.settings) return;
    const device = this.resolveDevice();
    if (!device) {
      if (this.status.state !== 'error') this.setState('waiting', null);
      this.scheduleRetry(gen);
      return;
    }

    const src = this.openSource(device, {
      grab: this.settings.grab,
      helperPath: this.settings.helperPath,
    });
    this.source = src;
    this.status.device = device;
    this.status.grabbed = false;
    this.setState('capturing', null);

    src.on('grab', (grabbed: boolean) => {
      this.status.grabbed = grabbed;
      this.emitStatus(true);
    });
    src.on('event', (ev) => this.onKey(this.translator!.feed(ev)));
    let failure: string | null = null;
    src.on('error', (err: Error) => { failure = err.message; });
    src.on('close', () => {
      if (this.source !== src) return; // closed deliberately by reconfigure/stop
      this.source = null;
      this.status.grabbed = false;
      this.status.device = null;
      // Unplugged (no error) → wait for it to come back; a fault → error state,
      // still retrying in case the operator fixes it (e.g. group membership).
      if (failure) this.setState('error', failure);
      else this.setState('waiting', null);
      // Back off harder after a fault so a persistent EACCES doesn't flap.
      this.scheduleRetry(gen, failure ? this.retryMs * 5 : this.retryMs);
    });
  }

  private onKey(bytes: Buffer | null): void {
    if (!bytes) return;
    const tm = this.deps.terminalManager;
    const busy = this.deps.xmodemSender?.isRunning() || this.deps.replayEngine?.isRunning();
    if (busy || !tm.isOpen()) {
      this.status.keysDropped++;
      this.emitStatus(false);
      return;
    }
    this.status.keysSent++;
    // No drain per key: typing must not wait on the UART emptying.
    tm.write(bytes, false).catch((err: Error) => {
      this.status.lastError = err.message;
      this.emitStatus(true);
    });
    this.emitStatus(false);
  }

  private scheduleRetry(gen: number, delay: number = this.retryMs): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.tryOpen(gen);
    }, delay);
    this.retryTimer.unref?.();
  }

  private closeSource(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const src = this.source;
    this.source = null;
    src?.close();
    this.status.device = null;
    this.status.grabbed = false;
  }

  private setState(state: CaptureState, error: string | null): void {
    this.status.state = state;
    if (this.status.supported) this.status.lastError = error;
    this.emitStatus(true);
  }

  /** State changes emit immediately; counter bumps at most once a second. */
  private emitStatus(immediate: boolean): void {
    if (!this.deps.io) return;
    if (immediate) {
      if (this.statusTimer) {
        clearTimeout(this.statusTimer);
        this.statusTimer = null;
      }
      this.deps.io.emit('keyboard:status', this.getStatus());
      return;
    }
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.deps.io?.emit('keyboard:status', this.getStatus());
    }, STATUS_THROTTLE_MS);
    this.statusTimer.unref?.();
  }
}
