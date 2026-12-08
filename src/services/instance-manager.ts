/**
 * InstanceManager (Bitsby8 Story 1.5) — owns the lifecycle of virtual Machine
 * Instances. This is where the skeleton converges: Resolver (Profile →
 * MachineSpec) → 8sim `buildMachine` → drive the `MachineRunner`, with the
 * emulated disk controller wired to an in-process FDC channel
 * (`ConnectionManager.addInProcessClient`) so disk I/O reuses the existing
 * copy-on-write splinter serving.
 *
 * Ownership (AD-4): InstanceManager is the sole liveness authority for virtual
 * instances — its registry is independent of ConnectionManager's, so a
 * channel/serving teardown never by itself removes an instance; only `destroy`
 * does. Virtual instance serving ids are the reserved `inst:<uuid>` namespace
 * (AD-7), keying each instance's own splinter.
 */

import { randomUUID } from 'crypto';
import type { WebSocketLike, Machine, CpuSpeed } from '@joezilla/8sim';
import { Dependencies } from '../types';
import { ServiceError } from './service-error';
import { getSim } from './bundle-registry';
import { resolveProfile, MachineProfile } from './resolver';
import {
  ConsoleHub,
  ConsoleSessionText,
  ConsoleSubscriber,
  consoleSourceFromCard,
} from './console-hub';
import { DisplaySurface, displaySourceFromCard } from './display-hub';
import { KeyboardSink, keyboardSourceFromCard } from './keyboard-hub';
import { profileNameOf } from './profile-disk-service';
import { getClientMountRegistry } from '../client-mount-registry';
import { safeResolvePath } from '../utils/safe-path';
import { createLogger } from '../logger';
import { recordDiskRuns } from './disk-metadata-service';
import * as path from 'path';
import { DEFAULT_TERMINAL_TYPE, TerminalType } from './terminal-dialect';

const log = createLogger('instance-manager');

/** Prefix marking a serving clientId as a virtual instance (reserved). */
export const INSTANCE_CLIENT_PREFIX = 'inst:';

export type InstanceStatus = 'defined' | 'running' | 'stopped';

/** Who drove this instance into existence — surfaced as provenance in the UI
 * ("driven by: Claude Code (MCP)"), FR-26. */
export type InstanceDriver = 'operator' | 'api' | 'mcp';

interface RunningInstance {
  id: string;
  clientId: string; // `inst:<id>`
  profileRef: string;
  transient: boolean;
  status: InstanceStatus;
  driver: InstanceDriver;
  /** Launch-time speed override (Hz or 'max'); undefined → the profile's clock. */
  speed?: CpuSpeed;
  startedAt?: number; // epoch ms when the machine last started (running only)
  profile: MachineProfile;
  /** Run-cockpit LED grouping default, from the profile's metadata (not the spec). */
  panelBase: 'oct' | 'hex';
  /** Fold operator a–z input to A–Z at the RX boundary (SOLOS-class machines). */
  uppercaseInput: boolean;
  /** Console terminal dialect (profile metadata or a launch override). */
  terminalType: TerminalType;
  machine?: Machine;
  channel?: WebSocketLike;
  channelConnId?: string;
  console?: ConsoleHub;
  /** Display surfaces the machine's video cards expose, by card instance id (5.9). */
  display?: Map<string, DisplaySurface>;
  /** Keyboard sinks the machine's keyboard cards expose, by card instance id (5.9). */
  keyboard?: Map<string, KeyboardSink>;
  /** Front-panel examine/deposit address the operator is inspecting (cockpit Phase 3). */
  panelAddr?: number;
}

/** A front-panel snapshot for the cockpit (cockpit Phase 3). */
export interface FrontPanelState {
  pc: number; sp: number; a: number; f: number;
  b: number; c: number; d: number; e: number; h: number; l: number;
  halted: boolean;
  /** Interrupt-enable flip-flop (INTE lamp). */
  inte: boolean;
  /** A maskable interrupt is asserted (INT lamp). */
  intPending: boolean;
  /** 8080 status byte of the last instruction (MEMR/INP/M1/OUT/STACK/WO/HLTA/INTA lamps). */
  status: number;
  running: boolean;
  /** Address bus (PC while running, else the examined address). */
  addr: number;
  /** Data bus — the byte at `addr`. */
  data: number;
  resetVector: number;
}

/** Front-panel control actions (Altair-style). */
export type FrontPanelAction =
  | 'run' | 'stop' | 'step' | 'reset'
  | 'examine' | 'examNext' | 'deposit' | 'depNext';

export interface InstanceInfo {
  id: string;
  clientId: string;
  profileRef: string;
  transient: boolean;
  status: InstanceStatus;
  driver: InstanceDriver;
  cpuKind: string;
  effectiveHz?: number;
  targetHz?: number | 'max';
  /** Seconds since this instance last started (running only). */
  uptimeSeconds?: number;
  /** Running with no live console subscriber — an agent-spun machine nobody is
   * watching. Clears when a human attaches. */
  headless: boolean;
  /** Run-cockpit LED grouping default ('oct' | 'hex'), from the profile. */
  panelBase: 'oct' | 'hex';
  /** Console terminal dialect the machine's software speaks (vt102 | vt52 | adm3a):
   *  the browser console renders it, and named keys are encoded for it. */
  terminalType: TerminalType;
}

/** Fold ASCII a–z (0x61–0x7a) to A–Z for machines that accept only upper case
 *  (e.g. the SOL-20 SOLOS). Only lower-case letters shift; everything else —
 *  digits, symbols, control bytes — passes through untouched. */
function foldUpperByte(b: number): number {
  return b >= 0x61 && b <= 0x7a ? b - 0x20 : b;
}

function foldUpperInput(data: Uint8Array | string): Uint8Array | string {
  if (typeof data === 'string') {
    return data.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x20));
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = foldUpperByte(data[i]);
  return out;
}

export class InstanceManager {
  private instances = new Map<string, RunningInstance>();

  constructor(private deps: Dependencies) {}

  private cm() {
    const cm = this.deps.connectionManager;
    if (!cm) {
      throw new ServiceError('Disk serving is not available; cannot run a virtual instance', 409);
    }
    return cm;
  }

  /** Define a persistent, DB-backed instance (not started). */
  async define(
    profile: MachineProfile,
    profileRef = 'inline',
    driver: InstanceDriver = 'api',
    speed?: CpuSpeed,
    panelBase: 'oct' | 'hex' = 'oct',
    uppercaseInput = false,
    terminalType: TerminalType = DEFAULT_TERMINAL_TYPE,
  ): Promise<InstanceInfo> {
    const inst = this.register(profile, profileRef, false, driver, speed, panelBase, uppercaseInput, terminalType);
    await this.deps.database.upsertMachineInstance({
      id: inst.id,
      profile_ref: profileRef,
      client_id: inst.clientId,
      cpu_kind: profile.cpuKind,
      status: 'defined',
    });
    return this.info(inst);
  }

  /** Create AND start a transient instance — memory-only, no DB/splinter residue on destroy. */
  async createTransient(
    profile: MachineProfile,
    profileRef = 'inline',
    driver: InstanceDriver = 'api',
    speed?: CpuSpeed,
    panelBase: 'oct' | 'hex' = 'oct',
    uppercaseInput = false,
    terminalType: TerminalType = DEFAULT_TERMINAL_TYPE,
  ): Promise<InstanceInfo> {
    const inst = this.register(profile, profileRef, true, driver, speed, panelBase, uppercaseInput, terminalType);
    await this.startInstance(inst);
    return this.info(inst);
  }

  async start(id: string): Promise<InstanceInfo> {
    const inst = this.require(id);
    if (inst.status !== 'running') {
      await this.startInstance(inst);
      if (!inst.transient) await this.deps.database.setMachineInstanceStatus(id, 'running');
    }
    return this.info(inst);
  }

  /** Change a running instance's speed live (FR-16) — no restart. */
  async setSpeed(id: string, speed: CpuSpeed): Promise<InstanceInfo> {
    const inst = this.require(id);
    if (inst.status !== 'running' || !inst.machine) {
      throw new ServiceError(`Instance ${id} is not running`, 409);
    }
    inst.machine.runner.setHz(speed);
    inst.speed = speed; // persists across a stop/start within the session
    log.info({ id, speed }, 'instance speed changed live');
    return this.info(inst);
  }

  async stop(id: string): Promise<InstanceInfo> {
    const inst = this.require(id);
    if (inst.status === 'running') {
      this.teardown(inst);
      inst.status = 'stopped';
      if (!inst.transient) await this.deps.database.setMachineInstanceStatus(id, 'stopped');
    }
    return this.info(inst);
  }

  async destroy(id: string): Promise<void> {
    const inst = this.instances.get(id);
    if (!inst) return;
    if (inst.status === 'running') this.teardown(inst);
    this.instances.delete(id);
    if (!inst.transient) await this.deps.database.deleteMachineInstance(id);
    log.info({ id, transient: inst.transient }, 'instance destroyed');
  }

  list(): InstanceInfo[] {
    return Array.from(this.instances.values()).map((i) => this.info(i));
  }

  get(id: string): InstanceInfo {
    return this.info(this.require(id));
  }

  /** The machine profile this instance was built from (stored, preset, or inline). */
  getProfile(id: string): MachineProfile {
    return this.require(id).profile;
  }

  // --- internals ---

  private register(
    profile: MachineProfile,
    profileRef: string,
    transient: boolean,
    driver: InstanceDriver,
    speed?: CpuSpeed,
    panelBase: 'oct' | 'hex' = 'oct',
    uppercaseInput = false,
    terminalType: TerminalType = DEFAULT_TERMINAL_TYPE,
  ): RunningInstance {
    const id = randomUUID();
    const inst: RunningInstance = {
      id,
      clientId: `${INSTANCE_CLIENT_PREFIX}${id}`,
      profileRef,
      transient,
      status: 'defined',
      driver,
      speed,
      profile,
      panelBase,
      uppercaseInput,
      terminalType,
    };
    this.instances.set(id, inst);
    return inst;
  }

  /** Seed this instance's per-client mount overrides from the profile's startup
   * disks (Bitsby8). Overlay semantics — only the drives the profile binds. */
  private async applyStartupDisks(inst: RunningInstance): Promise<void> {
    const name = profileNameOf(inst.profileRef);
    if (!name) return; // presets / inline machines carry no startup disks
    const disks = await this.deps.database.listProfileDisks(name).catch(() => []);
    const registry = getClientMountRegistry();
    for (const d of disks) {
      const full = safeResolvePath(this.deps.config.disksDir, d.filename);
      if (!full) continue; // image since deleted — skip rather than fail the launch
      registry.set(inst.clientId, d.drive, full, d.readonly === 1);
    }
  }

  private async startInstance(inst: RunningInstance): Promise<void> {
    const sim = await getSim();
    const { spec } = await resolveProfile(this.deps, inst.profile);
    // Apply the profile's startup disks as this instance's mount overrides
    // (overlay — only the drives it specifies; the rest inherit global mounts).
    // In-memory only: the clientId is ephemeral and re-derived from profile_disks
    // on every start, so nothing needs to persist. Must happen BEFORE the
    // DriveSession is created below, which reads these on its initial sync.
    await this.applyStartupDisks(inst);
    // Give the machine its own in-process FDC client (own splinter).
    const { channel, id: connId } = await this.cm().addInProcessClient(inst.clientId);
    let machine: Machine;
    try {
      // `clock` feeds an RTC card the host wall time (Story 5.10); `fdc` is the
      // per-instance disk channel.
      machine = sim.buildMachine(spec, { services: { fdc: channel, clock: () => new Date() } });
    } catch (err) {
      channel.close(); // tear down the served connection we just created
      throw new ServiceError(
        `Failed to build machine for instance ${inst.id}: ${(err as Error).message}`,
        500,
      );
    }
    // Wire the operator console to the designated serial card (AD-6). Prefer the
    // profile's consoleCardId, but if it no longer resolves to a card with a
    // console channel (e.g. the profile was edited and the card re-created with a
    // new id), fall back to the first card that exposes one — never silently lose
    // the console.
    const designated =
      inst.profile.consoleCardId != null
        ? machine.cards.find((c) => c.id === inst.profile.consoleCardId)
        : undefined;
    const consoleCard =
      (designated && consoleSourceFromCard(designated) ? designated : undefined) ??
      machine.cards.find((c) => consoleSourceFromCard(c) !== null);
    if (inst.profile.consoleCardId != null && (!designated || !consoleSourceFromCard(designated))) {
      log.warn(
        { id: inst.id, consoleCardId: inst.profile.consoleCardId, fellBackTo: consoleCard?.id },
        'consoleCardId did not resolve to a card with a console channel; using auto-detected console',
      );
    }
    const source = consoleCard ? consoleSourceFromCard(consoleCard) : null;
    inst.console = source ? new ConsoleHub(source) : undefined;
    if (!inst.console) {
      log.warn({ id: inst.id }, 'instance has no console channel — terminal will be empty');
    }

    // Collect the display surfaces the machine's video cards expose (Story 5.9).
    const display = new Map<string, DisplaySurface>();
    for (const c of machine.cards) {
      const surface = displaySourceFromCard(c);
      if (surface) display.set(c.id, surface);
    }
    inst.display = display.size ? display : undefined;

    // Collect the keyboard sinks the machine's keyboard cards expose (Story 5.9).
    const keyboard = new Map<string, KeyboardSink>();
    for (const c of machine.cards) {
      const sink = keyboardSourceFromCard(c);
      if (sink) keyboard.set(c.id, sink);
    }
    inst.keyboard = keyboard.size ? keyboard : undefined;

    machine.runner.start();
    // Launch-time speed override (authentic 2 MHz, 'max', etc.) — applied live
    // over whatever clock the profile built with (FR-14; same setHz path 3.3 uses).
    if (inst.speed !== undefined) machine.runner.setHz(inst.speed);
    inst.machine = machine;
    inst.panelAddr = machine.cpu.pc; // front-panel examine address starts at the reset vector
    inst.channel = channel;
    inst.channelConnId = connId;
    inst.startedAt = Date.now();
    inst.status = 'running';
    log.info(
      { id: inst.id, clientId: inst.clientId, transient: inst.transient, console: !!inst.console },
      'instance started',
    );
    // Remember which images ran with which hardware (disk-image run history).
    // Unawaited and non-throwing: history must never delay or fail a launch.
    void recordDiskRuns(this.deps, {
      instanceId: inst.id,
      profileRef: inst.profileRef,
      startedAt: new Date(inst.startedAt).toISOString(),
      disks: [...getClientMountRegistry().forClient(inst.clientId)].map(([drive, e]) => ({
        drive,
        filename: path.basename(e.filename),
        readonly: e.readonly,
      })),
    });
  }

  private teardown(inst: RunningInstance): void {
    inst.machine?.runner.stop();
    inst.channel?.close(); // closes the in-process channel → ConnectionManager removes the served conn
    inst.machine = undefined;
    inst.channel = undefined;
    inst.channelConnId = undefined;
    inst.console = undefined;
    inst.display = undefined;
    inst.keyboard = undefined;
    inst.panelAddr = undefined;
    inst.startedAt = undefined;
    getClientMountRegistry().clearClient(inst.clientId); // drop this instance's startup-disk overrides
  }

  /** The console terminal dialect of an instance (throws if unknown). */
  getTerminalType(id: string): TerminalType {
    return this.require(id).terminalType;
  }

  /** The console hub of a running instance (throws if not running / no console). */
  getConsole(id: string): ConsoleHub {
    const inst = this.require(id);
    if (!inst.console) {
      throw new ServiceError(`Instance ${id} has no live console (not running?)`, 409);
    }
    return inst.console;
  }

  /** Subscribe to a running instance's console output; returns an unsubscribe fn. */
  subscribeConsole(id: string, sub: ConsoleSubscriber): () => void {
    return this.getConsole(id).subscribe(sub);
  }

  /** The keyboard cards of a running instance, with their pending key count (5.9). */
  listKeyboards(id: string): Array<{ cardId: string; pending: number }> {
    const inst = this.require(id);
    if (!inst.keyboard) return [];
    return [...inst.keyboard.entries()].map(([cardId, k]) => ({ cardId, pending: k.pending }));
  }

  /** Inject key bytes into an instance's keyboard card (5.9). Defaults to the
   * only keyboard card when `cardId` is omitted; throws if the target is absent. */
  sendKeys(id: string, bytes: Iterable<number>, cardId?: string): { cardId: string; sent: number } {
    const inst = this.require(id);
    const map = inst.keyboard;
    if (!map || map.size === 0) throw new ServiceError(`Instance ${id} has no keyboard card`, 409);
    let target: KeyboardSink | undefined;
    let targetId: string;
    if (cardId) {
      target = map.get(cardId);
      if (!target) throw new ServiceError(`Instance ${id} has no keyboard card "${cardId}"`, 404);
      targetId = cardId;
    } else if (map.size === 1) {
      [targetId, target] = [...map.entries()][0];
    } else {
      throw new ServiceError(
        `Instance ${id} has multiple keyboard cards; specify cardId (${[...map.keys()].join(', ')})`,
        400,
      );
    }
    let sent = 0;
    for (const b of bytes) {
      const byte = b & 0xff;
      target.press(inst.uppercaseInput ? foldUpperByte(byte) : byte);
      sent++;
    }
    return { cardId: targetId, sent };
  }

  /** A front-panel snapshot: CPU state + the address/data bus (cockpit Phase 3). */
  readFrontPanel(id: string): FrontPanelState {
    const inst = this.require(id);
    const m = inst.machine;
    if (!m) throw new ServiceError(`Instance ${id} is not running`, 409);
    const s = m.cpu.state();
    const running = m.runner.isRunning;
    const addr = running ? s.pc : (inst.panelAddr ?? s.pc);
    return { ...s, running, addr, data: m.bus.read(addr) & 0xff, resetVector: m.spec.resetVector };
  }

  /** Drive the front panel (Altair controls) on a running instance (Phase 3). */
  frontPanelAction(id: string, action: FrontPanelAction, value = 0): FrontPanelState {
    const inst = this.require(id);
    const m = inst.machine;
    if (!m) throw new ServiceError(`Instance ${id} is not running`, 409);
    const { cpu, bus, runner } = m;
    // EXAMINE-style ops load the address into PC too, so RUN starts from there.
    const goto = (a: number) => {
      inst.panelAddr = a & 0xffff;
      cpu.pc = inst.panelAddr;
    };
    switch (action) {
      case 'run': runner.start(); break;
      case 'stop': runner.stop(); inst.panelAddr = cpu.pc; break;
      case 'step': runner.stop(); cpu.step(); inst.panelAddr = cpu.pc; break;
      case 'reset': runner.stop(); goto(m.spec.resetVector); break;
      case 'examine': runner.stop(); goto(value); break;
      case 'examNext': runner.stop(); goto((inst.panelAddr ?? 0) + 1); break;
      case 'deposit': runner.stop(); bus.write(inst.panelAddr ?? 0, value & 0xff); break;
      case 'depNext': runner.stop(); goto((inst.panelAddr ?? 0) + 1); bus.write(inst.panelAddr!, value & 0xff); break;
      default: throw new ServiceError(`Unknown front-panel action: ${action}`, 400);
    }
    return this.readFrontPanel(id);
  }

  /** Read the display surfaces of a running instance — descriptor + a fresh frame (5.9). */
  readDisplays(
    id: string,
  ): Array<{ cardId: string; descriptor: DisplaySurface['descriptor']; state: Record<string, number>; bytes: Uint8Array }> {
    const inst = this.require(id);
    if (!inst.display) return [];
    return [...inst.display.entries()].map(([cardId, s]) => {
      const f = s.frame();
      return { cardId, descriptor: s.descriptor, state: f.state, bytes: f.bytes };
    });
  }

  /** Send input to a running instance's console (RX). Upper-case-only machines
   *  (SOLOS-class) fold operator a–z to A–Z here, covering every serial-console
   *  source in one place: web Console, cockpit routing, REST, and both MCP tools. */
  writeConsole(id: string, data: Uint8Array | string): void {
    const inst = this.require(id);
    this.getConsole(id).write(inst.uppercaseInput ? foldUpperInput(data) : data);
  }

  /** Read accumulated console output since `cursor` (request/response, for MCP). */
  readConsole(id: string, cursor = 0): { data: string; cursor: number } {
    return this.getConsole(id).readSince(cursor);
  }

  /** The session's opening + rolling tail — for reasoning about how a machine came
   *  up, which the rolling buffer alone cannot answer on a long session. */
  readConsoleSession(id: string): ConsoleSessionText {
    return this.getConsole(id).readSession();
  }

  private require(id: string): RunningInstance {
    const inst = this.instances.get(id);
    if (!inst) throw new ServiceError(`Machine instance not found: ${id}`, 404);
    return inst;
  }

  private info(i: RunningInstance): InstanceInfo {
    return {
      id: i.id,
      clientId: i.clientId,
      profileRef: i.profileRef,
      transient: i.transient,
      status: i.status,
      driver: i.driver,
      cpuKind: i.profile.cpuKind,
      effectiveHz: i.machine?.runner.effectiveHz,
      targetHz: i.machine?.runner.targetHz,
      uptimeSeconds: i.startedAt ? Math.floor((Date.now() - i.startedAt) / 1000) : undefined,
      headless: i.status === 'running' && (i.console?.subscriberCount ?? 0) === 0,
      panelBase: i.panelBase,
      terminalType: i.terminalType,
    };
  }
}
