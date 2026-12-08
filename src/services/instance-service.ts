/**
 * Instance service (Bitsby8 Story 1.7) — the thin, shared surface over
 * `InstanceManager` consumed by BOTH the REST routes and the MCP tools, so the
 * agentic dev loop (create-transient → console I/O → destroy) and the operator
 * UI drive identical semantics (FR-26/27/28). Adds the availability guard and
 * preset resolution; the manager owns the actual lifecycle.
 */

import { Dependencies } from '../types';
import { ServiceError } from './service-error';
import type { InstanceInfo, InstanceDriver, InstanceManager, FrontPanelAction } from './instance-manager';
import { MachineProfile } from './resolver';
import { getPreset, listPresets, MachinePreset } from './presets';
import { resolveProfileRef } from './profile-service';
import { getClientMountRegistry } from '../client-mount-registry';
import { ConsoleInput, encodeConsoleInput, LineEnding } from './console-input';
import { ConsoleWaitAdapter, ConsoleSessionText } from './console-hub';
import { compileUntil, waitForTerminalOutput } from '../mcp-terminal-wait';
import * as path from 'path';
import { createLogger } from '../logger';
import {
  buildSessionExcerpt,
  generatePostmortem,
  MIN_SUBSTANCE_CHARS,
  Postmortem,
  SessionContext,
} from './jev-postmortem';
import { isJevAvailable } from './jev-client';
import {
  machineFacts,
  hardwareSpecOf,
  HardwareSpec,
  HardwareSelection,
  requirementsFromSelection,
  applyHardwareToDisks,
  ApplyHardwareResult,
} from './disk-metadata-service';
import { DEFAULT_TERMINAL_TYPE, TerminalType, isTerminalType } from './terminal-dialect';

const log = createLogger('instance-service');

/** A disk bound to an instance (an operator mount) + its per-instance dirty state. */
export interface DiskBinding {
  drive: number;
  filename: string;
  readonly: boolean;
  dirty: boolean;
}

/** An instance plus the disks it has bound (for the Machines dashboard). */
export type InstanceStatus = InstanceInfo & { disks: DiskBinding[] };

/** Enumerate an instance's bound disks (operator mounts) with its splinter
 * dirty state (copy-on-write writes are tracked per `inst:<uuid>` clientId). */
async function disksFor(deps: Dependencies, clientId: string): Promise<DiskBinding[]> {
  // A VM instance owns its drives outright — its profile's startup disks and any
  // per-instance overrides, both materialized into the client mount registry at
  // launch. It does NOT inherit the shared served spindle (the global operator
  // mounts): that muddle is what Epic 6 evicts. Empty drives stay empty.
  const effective = new Map<number, { filename: string; readonly: boolean }>();
  for (const [drive, entry] of getClientMountRegistry().forClient(clientId)) {
    effective.set(drive, { filename: entry.filename, readonly: entry.readonly });
  }
  const out: DiskBinding[] = [];
  for (const [drive, entry] of [...effective.entries()].sort((a, b) => a[0] - b[0])) {
    const splinter = await deps.database.getClientSplinter(clientId, drive).catch(() => null);
    out.push({
      drive,
      filename: path.basename(entry.filename),
      readonly: entry.readonly,
      dirty: splinter?.dirty === 1,
    });
  }
  return out;
}

async function withDisks(deps: Dependencies, info: InstanceInfo): Promise<InstanceStatus> {
  return { ...info, disks: await disksFor(deps, info.clientId) };
}

function manager(deps: Dependencies): InstanceManager {
  if (!deps.instanceManager) {
    throw new ServiceError('Virtual machine instances are not available', 409);
  }
  return deps.instanceManager;
}

/** What an instance can be created from: a stored Profile, a built-in preset,
 * or an inline MachineProfile. */
export interface InstanceSpecInput {
  /** A stored Machine Profile reference: `name@version`, or a bare name → latest. */
  profileRef?: string;
  /** A built-in machine preset id. */
  preset?: string;
  /** An inline MachineProfile. */
  profile?: MachineProfile;
  /** Launch-time speed override: a Hz number (e.g. 2000000 for authentic 2 MHz) or 'max'. */
  speed?: number | 'max';
  /** Launch-time console dialect override; default is the profile's (or vt102). */
  terminalType?: TerminalType;
}

/** Validate a launch-time terminal-type override (undefined passes). */
function normalizeTerminalType(v: unknown): TerminalType | undefined {
  if (v === undefined || v === null) return undefined;
  if (isTerminalType(v)) return v;
  throw new ServiceError(`terminalType must be 'vt102', 'vt52' or 'adm3a', got ${JSON.stringify(v)}`, 400);
}

/** Normalize a speed input (number | 'max' | numeric string) or undefined. */
function normalizeSpeed(speed: unknown): number | 'max' | undefined {
  if (speed === undefined || speed === null) return undefined;
  if (speed === 'max') return 'max';
  const n = typeof speed === 'string' ? Number(speed) : speed;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n;
  throw new ServiceError(`speed must be a positive Hz number or 'max', got ${JSON.stringify(speed)}`, 400);
}

/** Resolve a machine spec from a stored Profile, a preset, or an inline profile.
 *  `panelBase` is the run-cockpit LED grouping default — carried from a stored
 *  profile's metadata; presets/inline default to 'oct'. */
async function resolveSpec(
  deps: Dependencies,
  input: InstanceSpecInput,
): Promise<{ profile: MachineProfile; profileRef: string; panelBase: 'oct' | 'hex'; uppercaseInput: boolean; terminalType: TerminalType }> {
  if (input.profileRef) {
    const { profile, doc } = await resolveProfileRef(deps, input.profileRef);
    return { profile, profileRef: doc.id, panelBase: doc.panelBase, uppercaseInput: doc.uppercaseInput, terminalType: doc.terminalType };
  }
  if (input.preset) {
    const preset: MachinePreset | undefined = getPreset(input.preset);
    if (!preset) {
      throw new ServiceError(
        `Unknown machine preset: ${input.preset}. Known: ${listPresets().map((p) => p.id).join(', ')}`,
        404,
      );
    }
    return {
      profile: preset.build(),
      profileRef: `preset:${preset.id}`,
      panelBase: 'oct',
      uppercaseInput: preset.uppercaseInput ?? false,
      terminalType: preset.terminalType ?? DEFAULT_TERMINAL_TYPE,
    };
  }
  if (input.profile) {
    return { profile: input.profile, profileRef: 'inline', panelBase: 'oct', uppercaseInput: false, terminalType: DEFAULT_TERMINAL_TYPE };
  }
  throw new ServiceError('A `profileRef`, `preset`, or inline `profile` is required', 400);
}

export function listMachinePresets() {
  return listPresets();
}

export function listInstances(deps: Dependencies): InstanceInfo[] {
  return manager(deps).list();
}

export function getInstance(deps: Dependencies, id: string): InstanceInfo {
  return manager(deps).get(id);
}

/** List instances enriched with per-instance disk bindings (dashboard status). */
export async function listInstanceStatus(deps: Dependencies): Promise<InstanceStatus[]> {
  return Promise.all(manager(deps).list().map((i) => withDisks(deps, i)));
}

/** One instance's full status (with disk bindings). */
export async function getInstanceStatus(deps: Dependencies, id: string): Promise<InstanceStatus> {
  return withDisks(deps, manager(deps).get(id));
}

/** A machine's hardware plus the disks it has mounted — what the quick-tag
 *  dialog offers ("this image ran on this hardware"). */
export async function getInstanceHardware(
  deps: Dependencies,
  id: string,
): Promise<{ instanceId: string; profileRef: string; hardware: HardwareSpec; disks: DiskBinding[] }> {
  const info = manager(deps).get(id);
  const facts = await machineFacts(deps, manager(deps).getProfile(id));
  return {
    instanceId: id,
    profileRef: info.profileRef,
    hardware: hardwareSpecOf(facts),
    disks: await disksFor(deps, info.clientId),
  };
}

/**
 * Quick-tag: record (a selection of) a machine's hardware as the requirements
 * of disk images. `filenames` defaults to every image mounted in the machine;
 * pass `requirements` to save exactly that, or `selection` to derive it from
 * the machine (default: CPU, RAM, every non-memory card with its port pins).
 */
export async function tagDisksFromInstance(
  deps: Dependencies,
  id: string,
  input: {
    filenames?: string[];
    requirements?: unknown;
    selection?: HardwareSelection;
    mode?: 'merge' | 'replace';
    addTags?: unknown;
  },
): Promise<ApplyHardwareResult[]> {
  const { hardware, disks } = await getInstanceHardware(deps, id);
  const filenames = input.filenames ?? [...new Set(disks.map((d) => d.filename))];
  if (filenames.length === 0) throw new ServiceError('This machine has no disks mounted', 409);
  const requirements = input.requirements ?? requirementsFromSelection(hardware, input.selection);
  return applyHardwareToDisks(deps, filenames, { requirements, mode: input.mode, addTags: input.addTags });
}

export async function createTransientInstance(
  deps: Dependencies,
  input: InstanceSpecInput,
  driver: InstanceDriver,
): Promise<InstanceInfo> {
  const terminalOverride = normalizeTerminalType(input.terminalType);
  const { profile, profileRef, panelBase, uppercaseInput, terminalType } = await resolveSpec(deps, input);
  return manager(deps).createTransient(
    profile, profileRef, driver, normalizeSpeed(input.speed), panelBase, uppercaseInput,
    terminalOverride ?? terminalType,
  );
}

export async function defineInstance(
  deps: Dependencies,
  input: InstanceSpecInput,
  driver: InstanceDriver,
): Promise<InstanceInfo> {
  const terminalOverride = normalizeTerminalType(input.terminalType);
  const { profile, profileRef, panelBase, uppercaseInput, terminalType } = await resolveSpec(deps, input);
  return manager(deps).define(
    profile, profileRef, driver, normalizeSpeed(input.speed), panelBase, uppercaseInput,
    terminalOverride ?? terminalType,
  );
}

export async function startInstance(deps: Dependencies, id: string): Promise<InstanceInfo> {
  return manager(deps).start(id);
}

export async function stopInstance(deps: Dependencies, id: string): Promise<InstanceInfo> {
  // Snapshot the console transcript BEFORE stopping, while the hub is certainly
  // still reachable, then hand the stop back unchanged. The classification itself
  // is fired unawaited below: an advisory judgment must never delay or fail an
  // operator's stop, so a slow or unreachable Jev costs nothing here.
  const captured = captureSession(deps, id);
  const info = await manager(deps).stop(id);
  if (captured) void classifyInBackground(deps, id, captured);
  return info;
}

/** Transcript + the non-textual facts, read synchronously off the live instance. */
function captureSession(
  deps: Dependencies,
  id: string,
): { session: ConsoleSessionText; context: SessionContext } | null {
  try {
    const info = manager(deps).get(id);
    // Only a running instance has a console worth reading. This also makes
    // stop-then-destroy classify exactly once: by the time destroy runs, the
    // instance is already 'stopped' and there is nothing left to capture.
    if (info.status !== 'running') return null;
    // The session's retained opening PLUS its rolling tail. The hub keeps the first
    // 8KB permanently, so a boot verdict no longer depends on the session having been
    // short enough to still hold its own beginning. `gap` is the hub's own exact
    // signal that output between the two was evicted.
    const session = manager(deps).readConsoleSession(id);
    return {
      session,
      context: {
        profileRef: info.profileRef,
        cpuKind: info.cpuKind,
        transient: info.transient,
        uptimeSeconds: info.uptimeSeconds,
        headless: info.headless,
        operatorInitiated: true,
      },
    };
  } catch {
    // No console, not running, already gone — nothing to analyse. Never fatal.
    return null;
  }
}

async function classifyInBackground(
  deps: Dependencies,
  id: string,
  captured: { session: ConsoleSessionText; context: SessionContext },
): Promise<void> {
  try {
    if (!(await isJevAvailable(deps, 'postmortem'))) return;
    const excerpt = buildSessionExcerpt(captured.session);
    // Substance gate, on the AUTOMATIC path only. The risk here is volume, not
    // persistence class: an agent spinning a hundred smoke-test machines would make a
    // hundred billed calls, and `transient` was a poor proxy for that — it skipped
    // the long-running throwaway machine (worth judging) while still allowing the
    // two-second one. Judge whether there is anything to read instead. The on-demand
    // path has no such gate: there a person asked.
    if (excerpt.text.trim().length < MIN_SUBSTANCE_CHARS) {
      log.debug(
        { id, chars: excerpt.text.trim().length },
        'session too thin to classify; skipping',
      );
      return;
    }
    await generatePostmortem(deps, id, excerpt, captured.context, {
      // The boot output is now always retained, so this flag means only "the hub
      // dropped a middle chunk" — never "we never saw the boot".
      bufferTruncated: captured.session.gap,
    });
  } catch {
    // Advisory only — a failure here is invisible to the operator by design.
  }
}

/**
 * Classify a session on demand, for an instance whose console is still readable.
 * Unlike the automatic path this awaits the result and reports why it could not
 * produce one, because a person explicitly asked for it.
 */
export async function analyzeInstanceSession(
  deps: Dependencies,
  id: string,
  opts: { persist?: boolean } = {},
): Promise<Postmortem> {
  if (!(await isJevAvailable(deps, 'postmortem'))) {
    throw new ServiceError(
      'Session analysis is unavailable: enable the `jevPostmortem` setting and provision the `jev` config section.',
      409,
      { code: 'JEV_UNAVAILABLE' },
    );
  }
  const info = manager(deps).get(id);
  // `InstanceManager.teardown` nulls `inst.console`, and both stop and destroy call
  // it — so once a machine has stopped its transcript is GONE from memory, and we
  // deliberately keep no copy (see CLAUDE.md: no transcript storage). The automatic
  // postmortem exists precisely because this is the only moment the text exists.
  // Say that plainly rather than letting `readConsole` throw "no live console".
  if (info.status !== 'running') {
    throw new ServiceError(
      `Instance ${id} is ${info.status}, so its console transcript no longer exists — the transcript is not retained after a stop. Read the postmortem recorded at stop time instead, or analyse the machine while it is running.`,
      409,
      { code: 'TRANSCRIPT_GONE' },
    );
  }
  const session = manager(deps).readConsoleSession(id);
  if ((session.head + session.tail).trim().length === 0) {
    throw new ServiceError(`Instance ${id} has no console output to analyse`, 409, {
      code: 'EMPTY_TRANSCRIPT',
    });
  }
  const excerpt = buildSessionExcerpt(session);
  const postmortem = await generatePostmortem(
    deps,
    id,
    excerpt,
    {
      profileRef: info.profileRef,
      cpuKind: info.cpuKind,
      transient: info.transient,
      uptimeSeconds: info.uptimeSeconds,
      headless: info.headless,
      // Analysed mid-run on request, so no stop was asked for.
      operatorInitiated: false,
    },
    { persist: opts.persist, bufferTruncated: session.gap },
  );
  if (!postmortem) {
    throw new ServiceError('Session analysis did not return a result; try again.', 502, {
      code: 'JEV_NO_RESULT',
    });
  }
  return postmortem;
}

/** Change a running instance's speed live (FR-16). */
export async function setInstanceSpeed(
  deps: Dependencies,
  id: string,
  speed: unknown,
): Promise<InstanceStatus> {
  const s = normalizeSpeed(speed);
  if (s === undefined) throw new ServiceError("A `speed` (Hz number or 'max') is required", 400);
  return withDisks(deps, await manager(deps).setSpeed(id, s));
}

export async function destroyInstance(deps: Dependencies, id: string): Promise<void> {
  // `InstanceManager.destroy` tears a RUNNING instance down directly, so destroying
  // without stopping first is a session ending — and it is the common shape of the
  // agentic loop (create transient → run → destroy). Capture before teardown nulls
  // the console, exactly as `stopInstance` does, or that loop would never produce a
  // postmortem at all.
  const captured = captureSession(deps, id);
  await manager(deps).destroy(id);
  if (captured) void classifyInBackground(deps, id, captured);
  // Postmortems are deliberately NOT deleted here. `instance_snapshots` outlive the
  // instance they describe (destroy only removes the `machine_instances` row), and a
  // judgment about a session is the same kind of artifact. Deleting also raced the
  // unawaited insert from a preceding stop, which either orphaned a row or destroyed
  // the postmortem the operator was meant to read.
}

export function writeInstanceConsole(
  deps: Dependencies,
  id: string,
  input: string | ConsoleInput,
): number {
  // A bare string keeps the original contract: raw bytes, no line-ending help.
  const payload: ConsoleInput = typeof input === 'string' ? { text: input, lineEnding: 'raw' } : input;
  const buf = encodeConsoleInput(payload, 'raw', manager(deps).getTerminalType(id));
  manager(deps).writeConsole(id, buf);
  return buf.length;
}

/** Send-and-wait options for `runInstanceCommand` — the console twin of the
 * serial `run_terminal_command`. */
export interface RunInstanceCommandOptions extends ConsoleInput {
  /** Hard timeout in ms (safety cap). Default 5000. */
  waitMs?: number;
  /** Return once no new bytes arrive for this many ms. Default 200. */
  idleMs?: number;
  /** Return as soon as a CP/M / MBASIC prompt appears. Default true. */
  awaitPrompt?: boolean;
  /** Explicit regex source to match against the accumulated output. */
  until?: string;
}

export interface RunInstanceCommandResult {
  bytesSent: number;
  bytes: number;
  matched: boolean;
  reason: 'match' | 'idle' | 'timeout' | 'no-wait';
  output: string;
}

/**
 * Compound console round trip on a running instance: drop stale output, send
 * the keystrokes, wait for the next prompt, return what came back — the same
 * one-call ergonomics `run_terminal_command` gives the physical serial
 * terminal, with no serial port involved.
 *
 * Reuses the serial wait engine verbatim (`waitForTerminalOutput`) through
 * `ConsoleWaitAdapter`, so prompt detection and idle/timeout semantics are
 * identical on both paths.
 */
export async function runInstanceCommand(
  deps: Dependencies,
  id: string,
  opts: RunInstanceCommandOptions,
): Promise<RunInstanceCommandResult> {
  const mgr = manager(deps);
  const hub = mgr.getConsole(id);
  // Encode before touching the console so a bad payload changes nothing.
  const buf = encodeConsoleInput(opts, 'cr' as LineEnding, mgr.getTerminalType(id));
  const untilRe = opts.until ? compileUntil(opts.until) : undefined;

  const adapter = new ConsoleWaitAdapter(hub);
  try {
    adapter.clearMcpBuffer();
    mgr.writeConsole(id, buf);
    const { output, matched, reason } = await waitForTerminalOutput(adapter, {
      waitMs: opts.waitMs,
      idleMs: opts.idleMs,
      awaitPrompt: opts.awaitPrompt ?? true,
      until: untilRe,
    });
    return {
      bytesSent: buf.length,
      bytes: output.length,
      matched,
      reason,
      output: output.toString('latin1'),
    };
  } finally {
    adapter.dispose();
  }
}

export function readInstanceConsole(
  deps: Dependencies,
  id: string,
  cursor = 0,
): { data: string; cursor: number; terminalType: TerminalType } {
  // The dialect rides along so a reader of raw output knows what its escapes mean.
  return { ...manager(deps).readConsole(id, cursor), terminalType: manager(deps).getTerminalType(id) };
}

/** The keyboard cards a running instance exposes, with pending key counts (5.9). */
export function listInstanceKeyboards(
  deps: Dependencies,
  id: string,
): Array<{ cardId: string; pending: number }> {
  return manager(deps).listKeyboards(id);
}

/** Inject keys into a running instance's keyboard card (5.9). Accepts a byte,
 * an array of bytes, and/or a text string; `cardId` targets a specific card. */
export function sendInstanceKeys(
  deps: Dependencies,
  id: string,
  input: { byte?: number; bytes?: number[]; text?: string; cardId?: string },
): { cardId: string; sent: number } {
  const bytes: number[] = [];
  if (typeof input.byte === 'number') bytes.push(input.byte);
  if (Array.isArray(input.bytes)) bytes.push(...input.bytes.filter((b) => typeof b === 'number'));
  if (typeof input.text === 'string') for (let i = 0; i < input.text.length; i++) bytes.push(input.text.charCodeAt(i));
  if (bytes.length === 0) throw new ServiceError('A `byte`, `bytes`, or `text` is required', 400);
  return manager(deps).sendKeys(id, bytes, input.cardId);
}

/** A front-panel snapshot of a running instance (cockpit Phase 3). */
export function readInstanceFrontPanel(deps: Dependencies, id: string) {
  return manager(deps).readFrontPanel(id);
}

/** Drive the front panel (run/stop/step/reset/examine/deposit) on a running instance. */
export function instanceFrontPanelAction(
  deps: Dependencies,
  id: string,
  action: FrontPanelAction,
  value = 0,
) {
  return manager(deps).frontPanelAction(id, action, value);
}

/** The display surfaces of a running instance — descriptor + a fresh frame (base64) (5.9). */
export function listInstanceDisplays(
  deps: Dependencies,
  id: string,
): Array<{ cardId: string; descriptor: unknown; state: Record<string, number>; frame: string }> {
  return manager(deps)
    .readDisplays(id)
    .map((d) => ({
      cardId: d.cardId,
      descriptor: d.descriptor,
      state: d.state,
      frame: Buffer.from(d.bytes).toString('base64'),
    }));
}
