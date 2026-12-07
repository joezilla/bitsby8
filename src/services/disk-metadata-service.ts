/**
 * Disk-image metadata — free tags, hardware requirements, run history, and the
 * compatibility check that matches an image's requirements against a Machine
 * Profile. Shared by REST routes and MCP tools.
 *
 * Requirements speak the same language as Machine Profiles: a catalog card by
 * NAME (any version) plus optional config "pins" (e.g. imsai-sio2 basePortA=0x10),
 * because a CP/M image's BIOS usually has its I/O configuration baked in. The
 * compatibility verdict is deterministic code, never a judgment call: an image
 * with no recorded requirements is `unknown`, never `incompatible`.
 */

import type { CpuKind, MemoryRegionSpec } from '@joezilla/8sim';
import { Dependencies } from '../types';
import { DiskRunRecord, DiskTagCount } from '../database';
import { ServiceError } from './service-error';
import { CardManifestInput } from './catalog';
import { MachineProfile, resolveProfile } from './resolver';
import { resolveProfileRef } from './profile-service';
import { getPreset } from './presets';
import { profileNameOf } from './profile-disk-service';
import { listDiskImages, listDiskImagesWithDetails, DiskImageDetails } from './file-listing';
import { safeResolvePath } from '../utils/safe-path';
import { createLogger } from '../logger';

const log = createLogger('disk-metadata');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PinValue = number | string | boolean;

export interface CardRequirement {
  /** Catalog card name, version-agnostic (e.g. `imsai-sio2`). */
  name: string;
  /** Config values the image depends on (e.g. `{ basePortA: 16 }`). */
  config?: Record<string, PinValue>;
  /** Nice-to-have: missing it makes the match `partial`, not `incompatible`. */
  optional?: boolean;
  note?: string;
}

export interface DiskRequirements {
  cpuKind?: CpuKind;
  /** Minimum contiguous RAM from address 0, in KB. */
  minRamKB?: number;
  cards: CardRequirement[];
}

export type CompatStatus = 'compatible' | 'partial' | 'incompatible' | 'unknown';

export interface CompatReason {
  level: 'ok' | 'warn' | 'error' | 'info';
  message: string;
}

export interface CompatResult {
  status: CompatStatus;
  reasons: CompatReason[];
}

/** What a resolved machine offers — the input to {@link checkCompat}. */
export interface MachineFacts {
  cpuKind: CpuKind;
  /** Contiguous RAM from 0, in bytes. */
  contiguousRamBytes: number;
  cards: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }>;
}

export interface DiskRunView {
  id: number;
  drive: number;
  profileRef: string;
  instanceId: string;
  readonly: boolean;
  startedAt: string;
  postmortem: { id: string; outcome: string | null; confidence: number | null } | null;
}

export interface DiskMetadata {
  filename: string;
  tags: string[];
  requirements: DiskRequirements | null;
  runs: DiskRunView[];
}

const CPU_KINDS: CpuKind[] = ['i8080', 'z80'];
const MAX_TAGS = 32;
const MAX_TAG_LEN = 40;
const MAX_CARD_REQS = 32;
const MAX_NOTE_LEN = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cardNameOf(ref: string): string {
  const at = ref.lastIndexOf('@');
  return at > 0 ? ref.slice(0, at) : ref;
}

function assertFilename(filename: string): void {
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    throw new ServiceError('Invalid filename', 400);
  }
}

async function assertImageExists(deps: Dependencies, filename: string): Promise<void> {
  assertFilename(filename);
  if (!safeResolvePath(deps.config.disksDir, filename)) {
    throw new ServiceError(`Disk image not found: ${filename}`, 404);
  }
}

/** Coerce a pin/config value to a number when it reads as one (`16`, `"0x10"`, `"16"`). */
function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
    if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  }
  return null;
}

function pinEquals(want: unknown, have: unknown): boolean {
  const a = asNumber(want);
  const b = asNumber(have);
  if (a !== null && b !== null) return a === b;
  return String(want) === String(have);
}

function fmt(v: unknown): string {
  const n = asNumber(v);
  if (n !== null && typeof v !== 'boolean') return `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
  return JSON.stringify(v);
}

/** Bytes of RAM contiguous from address 0 (regions may overlap or abut). */
export function contiguousRamFromZero(memory: Pick<MemoryRegionSpec, 'base' | 'size' | 'kind'>[]): number {
  const ram = memory.filter((m) => m.kind === 'ram').sort((a, b) => a.base - b.base);
  let end = 0;
  for (const r of ram) {
    if (r.base > end) break;
    end = Math.max(end, r.base + r.size);
  }
  return end;
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

/** Trim, collapse whitespace, de-duplicate case-insensitively; reject junk. */
export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) throw new ServiceError('`tags` must be an array of strings', 400);
  const seen = new Map<string, string>();
  for (const raw of input) {
    if (typeof raw !== 'string') throw new ServiceError('`tags` must be an array of strings', 400);
    const t = raw.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    if (t.length > MAX_TAG_LEN) throw new ServiceError(`Tag too long (max ${MAX_TAG_LEN} chars): ${t}`, 400);
    if (/[,\u0000-\u001f]/.test(t)) throw new ServiceError(`Tag contains an invalid character: ${t}`, 400);
    if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  }
  if (seen.size > MAX_TAGS) throw new ServiceError(`Too many tags (max ${MAX_TAGS})`, 400);
  return [...seen.values()];
}

export async function setDiskTags(deps: Dependencies, filename: string, tags: unknown): Promise<string[]> {
  await assertImageExists(deps, filename);
  const clean = normalizeTags(tags);
  await deps.database.setDiskTags(filename, clean);
  return deps.database.getDiskTags(filename);
}

export async function listAllDiskTags(deps: Dependencies): Promise<DiskTagCount[]> {
  return deps.database.listDiskTagCounts();
}

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

/**
 * Validate a requirements document against the live Catalog: card names must
 * exist, and every pinned key must be in (some version of) that card's
 * configSchema. Numeric pins accept `16` or `"0x10"` and are stored as numbers.
 */
export async function validateRequirements(deps: Dependencies, input: unknown): Promise<DiskRequirements> {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ServiceError('Requirements must be an object', 400);
  }
  const src = input as Record<string, unknown>;
  const out: DiskRequirements = { cards: [] };

  if (src.cpuKind !== undefined && src.cpuKind !== null && src.cpuKind !== '') {
    if (!CPU_KINDS.includes(src.cpuKind as CpuKind)) {
      errors.push(`cpuKind must be one of ${CPU_KINDS.join(', ')}`);
    } else {
      out.cpuKind = src.cpuKind as CpuKind;
    }
  }
  if (src.minRamKB !== undefined && src.minRamKB !== null && src.minRamKB !== '') {
    const n = Number(src.minRamKB);
    if (!Number.isInteger(n) || n < 1 || n > 1024) errors.push('minRamKB must be an integer 1..1024');
    else out.minRamKB = n;
  }

  const cardsIn = src.cards ?? [];
  if (!Array.isArray(cardsIn)) {
    errors.push('cards must be an array');
  } else {
    if (cardsIn.length > MAX_CARD_REQS) errors.push(`At most ${MAX_CARD_REQS} card requirements`);
    // Group catalog schemas by card name (union across versions).
    const schemas = new Map<string, Record<string, { type?: string; enum?: unknown[] }>>();
    for (const rec of await deps.database.listCardDefinitions()) {
      const m = JSON.parse(rec.manifest) as CardManifestInput;
      const merged = schemas.get(rec.name) ?? {};
      Object.assign(merged, m.configSchema ?? {});
      schemas.set(rec.name, merged);
    }
    cardsIn.forEach((c: unknown, i: number) => {
      const where = `cards[${i}]`;
      if (!c || typeof c !== 'object') {
        errors.push(`${where} must be an object`);
        return;
      }
      const card = c as Record<string, unknown>;
      const name = typeof card.name === 'string' ? cardNameOf(card.name.trim()) : '';
      const schema = schemas.get(name);
      if (!name) {
        errors.push(`${where}.name is required`);
        return;
      }
      if (!schema) {
        errors.push(`${where}: unknown card "${name}" (not in the Catalog)`);
        return;
      }
      const req: CardRequirement = { name };
      if (card.config !== undefined && card.config !== null) {
        if (typeof card.config !== 'object' || Array.isArray(card.config)) {
          errors.push(`${where}.config must be an object`);
        } else {
          const pins: Record<string, PinValue> = {};
          for (const [k, v] of Object.entries(card.config as Record<string, unknown>)) {
            const spec = schema[k];
            if (!spec) {
              errors.push(`${where}.config.${k}: "${name}" has no such parameter`);
              continue;
            }
            if (spec.type === 'enum') {
              if (!spec.enum?.includes(v)) {
                errors.push(`${where}.config.${k}: must be one of ${JSON.stringify(spec.enum ?? [])}`);
                continue;
              }
              pins[k] = v as PinValue;
            } else {
              const n = asNumber(v);
              if (n === null) {
                errors.push(`${where}.config.${k}: must be a number (e.g. 16 or "0x10")`);
                continue;
              }
              pins[k] = n;
            }
          }
          if (Object.keys(pins).length) req.config = pins;
        }
      }
      if (card.optional === true) req.optional = true;
      if (typeof card.note === 'string' && card.note.trim()) req.note = card.note.trim().slice(0, MAX_NOTE_LEN);
      out.cards.push(req);
    });
  }

  if (errors.length) {
    throw new ServiceError(`Invalid requirements: ${errors.join('; ')}`, 400, { errors });
  }
  return out;
}

function parseStoredRequirements(raw: string | null): DiskRequirements | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as DiskRequirements;
    return { ...r, cards: Array.isArray(r.cards) ? r.cards : [] };
  } catch {
    return null;
  }
}

export async function setDiskRequirements(
  deps: Dependencies,
  filename: string,
  input: unknown,
): Promise<DiskRequirements> {
  await assertImageExists(deps, filename);
  const req = await validateRequirements(deps, input);
  await deps.database.setDiskRequirements(filename, JSON.stringify(req));
  return req;
}

export async function clearDiskRequirements(deps: Dependencies, filename: string): Promise<void> {
  assertFilename(filename);
  await deps.database.deleteDiskRequirements(filename);
}

// ---------------------------------------------------------------------------
// Metadata read
// ---------------------------------------------------------------------------

function toRunView(r: DiskRunRecord): DiskRunView {
  return {
    id: r.id,
    drive: r.drive,
    profileRef: r.profile_ref,
    instanceId: r.instance_id,
    readonly: r.readonly === 1,
    startedAt: r.started_at,
    postmortem: r.postmortem_id
      ? { id: r.postmortem_id, outcome: r.postmortem_outcome ?? null, confidence: r.postmortem_confidence ?? null }
      : null,
  };
}

export async function listDiskRuns(deps: Dependencies, filename: string): Promise<DiskRunView[]> {
  assertFilename(filename);
  return (await deps.database.listDiskRuns(filename)).map(toRunView);
}

export async function getDiskMetadata(deps: Dependencies, filename: string): Promise<DiskMetadata> {
  await assertImageExists(deps, filename);
  return {
    filename,
    tags: await deps.database.getDiskTags(filename),
    requirements: parseStoredRequirements(await deps.database.getDiskRequirements(filename)),
    runs: await listDiskRuns(deps, filename),
  };
}

// ---------------------------------------------------------------------------
// Compatibility
// ---------------------------------------------------------------------------

/** Resolve a profile into the facts compatibility is judged on. */
export async function machineFacts(deps: Dependencies, profile: MachineProfile): Promise<MachineFacts> {
  const { spec } = await resolveProfile(deps, profile);
  const byId = new Map(spec.cards.map((c) => [c.id, c.config as Record<string, unknown>]));
  const cards: MachineFacts['cards'] = [];
  for (const inst of profile.cards) {
    const rec = await deps.database.getCardDefinitionById(inst.ref);
    cards.push({
      id: inst.id,
      name: cardNameOf(inst.ref),
      type: rec?.type ?? 'other',
      config: byId.get(inst.id) ?? inst.config ?? {},
    });
  }
  return { cpuKind: spec.cpuKind, contiguousRamBytes: contiguousRamFromZero(spec.memory), cards };
}

/**
 * Judge whether a machine satisfies an image's requirements. Pure and
 * deterministic. A required card that is absent, or present with a pin that
 * disagrees, is `incompatible`; only optional shortfalls is `partial`.
 */
export function checkCompat(req: DiskRequirements | null, facts: MachineFacts): CompatResult {
  if (!req || (!req.cpuKind && !req.minRamKB && req.cards.length === 0)) {
    return { status: 'unknown', reasons: [{ level: 'info', message: 'No hardware requirements recorded' }] };
  }
  const reasons: CompatReason[] = [];
  let hardFail = false;
  let softFail = false;

  if (req.cpuKind) {
    if (req.cpuKind === facts.cpuKind) reasons.push({ level: 'ok', message: `CPU ${facts.cpuKind}` });
    else {
      hardFail = true;
      reasons.push({ level: 'error', message: `Needs a ${req.cpuKind} CPU, machine has ${facts.cpuKind}` });
    }
  }
  if (req.minRamKB) {
    const haveKB = Math.floor(facts.contiguousRamBytes / 1024);
    if (haveKB >= req.minRamKB) reasons.push({ level: 'ok', message: `${haveKB}K contiguous RAM` });
    else {
      hardFail = true;
      reasons.push({ level: 'error', message: `Needs ${req.minRamKB}K RAM from 0000H, machine has ${haveKB}K` });
    }
  }

  // Each requirement claims a distinct card instance, so "two SIOs" means two.
  const used = new Set<string>();
  for (const cr of req.cards) {
    const candidates = facts.cards.filter((c) => c.name === cr.name && !used.has(c.id));
    const pins = Object.entries(cr.config ?? {});
    const match = candidates.find((c) => pins.every(([k, v]) => pinEquals(v, c.config[k])));
    const pinText = pins.length ? ` (${pins.map(([k, v]) => `${k}=${fmt(v)}`).join(', ')})` : '';
    if (match) {
      used.add(match.id);
      reasons.push({ level: 'ok', message: `${cr.name}${pinText}` });
      continue;
    }
    const level = cr.optional ? 'warn' : 'error';
    if (cr.optional) softFail = true;
    else hardFail = true;
    if (candidates.length === 0) {
      reasons.push({ level, message: `${cr.optional ? 'Optional card' : 'Needs'} ${cr.name}${pinText} — not installed` });
    } else {
      const c = candidates[0];
      const diffs = pins
        .filter(([k, v]) => !pinEquals(v, c.config[k]))
        .map(([k, v]) => `${k} is ${fmt(c.config[k])}, image needs ${fmt(v)}`);
      reasons.push({ level, message: `${cr.name} (${c.id}): ${diffs.join('; ')}` });
    }
  }

  return { status: hardFail ? 'incompatible' : softFail ? 'partial' : 'compatible', reasons };
}

const STATUS_RANK: Record<CompatStatus, number> = { compatible: 0, partial: 1, unknown: 2, incompatible: 3 };

export interface RankedImage {
  filename: string;
  compat: CompatResult;
  ranWithThisProfile: boolean;
}

/** Load a profile's facts from a ref (stored `name[@version]`, or `preset:<id>`). */
async function factsForRef(deps: Dependencies, profileRef: string): Promise<MachineFacts> {
  if (profileRef.startsWith('preset:')) {
    const preset = getPreset(profileRef.slice('preset:'.length));
    if (!preset) throw new ServiceError(`Unknown machine preset: ${profileRef}`, 404);
    return machineFacts(deps, preset.build());
  }
  if (profileRef === 'inline') {
    throw new ServiceError('An inline machine was not stored and cannot be re-resolved', 422);
  }
  const { profile } = await resolveProfileRef(deps, profileRef);
  return machineFacts(deps, profile);
}

/** Every disk image ranked against a profile: compatible → partial → unknown →
 *  incompatible; within a group, images that already ran with this profile first. */
export async function rankImagesForProfile(deps: Dependencies, profileRef: string): Promise<RankedImage[]> {
  const facts = await factsForRef(deps, profileRef);
  const reqs = await deps.database.getAllDiskRequirements();
  const name = profileNameOf(profileRef);
  const ran = name ? await deps.database.listDisksRunWithProfile(name) : new Set<string>();
  const images = await listDiskImages(deps);
  const out = images.map((filename) => ({
    filename,
    compat: checkCompat(parseStoredRequirements(reqs.get(filename) ?? null), facts),
    ranWithThisProfile: ran.has(filename),
  }));
  out.sort(
    (a, b) =>
      STATUS_RANK[a.compat.status] - STATUS_RANK[b.compat.status] ||
      Number(b.ranWithThisProfile) - Number(a.ranWithThisProfile) ||
      a.filename.localeCompare(b.filename),
  );
  return out;
}

/** Compat verdicts for a set of images against one profile (for the listing filter). */
export async function compatMapForProfile(
  deps: Dependencies,
  profileRef: string,
): Promise<Map<string, RankedImage>> {
  return new Map((await rankImagesForProfile(deps, profileRef)).map((r) => [r.filename, r]));
}

// ---------------------------------------------------------------------------
// Drafting requirements from hardware
// ---------------------------------------------------------------------------

/** Config keys that are what a BIOS bakes in: I/O ports and addresses. */
const PIN_KEY = /port|addr|base|vector/i;
/** Card types an image never "requires" by name: memory and CPU are covered by
 *  minRamKB / cpuKind. */
const SKIP_TYPES = new Set(['memory', 'cpu']);

/** Draft requirements from a machine — the operator prunes it before saving. */
export function factsToRequirements(facts: MachineFacts): DiskRequirements {
  const cards: CardRequirement[] = [];
  for (const c of facts.cards) {
    if (SKIP_TYPES.has(c.type)) continue;
    const pins: Record<string, PinValue> = {};
    for (const [k, v] of Object.entries(c.config)) {
      if (PIN_KEY.test(k) && (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean')) {
        pins[k] = v;
      }
    }
    cards.push(Object.keys(pins).length ? { name: c.name, config: pins } : { name: c.name });
  }
  const ramKB = Math.floor(facts.contiguousRamBytes / 1024);
  return { cpuKind: facts.cpuKind, ...(ramKB > 0 ? { minRamKB: ramKB } : {}), cards };
}

/** Draft requirements from one recorded run of this image (not saved). */
export async function draftRequirementsFromRun(
  deps: Dependencies,
  filename: string,
  runId: number,
): Promise<DiskRequirements> {
  assertFilename(filename);
  const run = await deps.database.getDiskRun(runId);
  if (!run || run.filename !== filename) throw new ServiceError(`Run ${runId} not found for ${filename}`, 404);
  return factsToRequirements(await factsForRef(deps, run.profile_ref));
}

/** Draft requirements from a profile ref (not saved). */
export async function draftRequirementsFromProfile(
  deps: Dependencies,
  profileRef: string,
): Promise<DiskRequirements> {
  return factsToRequirements(await factsForRef(deps, profileRef));
}

// ---------------------------------------------------------------------------
// Run recording
// ---------------------------------------------------------------------------

/**
 * Record which images an instance started with. Called after a successful start;
 * NEVER throws — history is a convenience and must not fail a launch.
 */
export async function recordDiskRuns(
  deps: Dependencies,
  run: {
    instanceId: string;
    profileRef: string;
    startedAt: string;
    disks: Array<{ drive: number; filename: string; readonly: boolean }>;
  },
): Promise<void> {
  try {
    for (const d of run.disks) {
      await deps.database.insertDiskRun({
        filename: d.filename,
        drive: d.drive,
        profile_ref: run.profileRef,
        instance_id: run.instanceId,
        readonly: d.readonly ? 1 : 0,
        started_at: run.startedAt,
      });
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, instanceId: run.instanceId }, 'failed to record disk runs');
  }
}

// ---------------------------------------------------------------------------
// Filtered listing
// ---------------------------------------------------------------------------

export interface DiskListingFilter {
  /** Every one of these tags must be present (case-insensitive). */
  tags?: string[];
  /** Attach a compat verdict against this profile ref to each row. */
  compatibleWith?: string;
  /** With compatibleWith: drop rows whose status is `incompatible`. */
  hideIncompatible?: boolean;
}

export type DiskImageListing = DiskImageDetails & {
  compat?: CompatResult;
  ranWithThisProfile?: boolean;
};

/** The disk listing with optional tag filter and compatibility annotation. */
export async function listDiskImagesFiltered(
  deps: Dependencies,
  filter: DiskListingFilter = {},
): Promise<DiskImageListing[]> {
  let rows: DiskImageListing[] = await listDiskImagesWithDetails(deps);
  const want = (filter.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (want.length) {
    rows = rows.filter((r) => {
      const have = new Set(r.tags.map((t) => t.toLowerCase()));
      return want.every((t) => have.has(t));
    });
  }
  if (filter.compatibleWith) {
    const compat = await compatMapForProfile(deps, filter.compatibleWith);
    rows = rows.map((r) => {
      const c = compat.get(r.name);
      return c ? { ...r, compat: c.compat, ranWithThisProfile: c.ranWithThisProfile } : r;
    });
    if (filter.hideIncompatible) rows = rows.filter((r) => r.compat?.status !== 'incompatible');
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Quick-tag from a machine's hardware
// ---------------------------------------------------------------------------

/** A machine's hardware, laid out for picking which parts an image depends on. */
export interface HardwareSpec {
  cpuKind: CpuKind;
  /** Contiguous RAM from 0000H, in KB. */
  ramKB: number;
  cards: Array<{
    id: string;
    name: string;
    type: string;
    /** Effective config (defaults filled in). */
    config: Record<string, PinValue>;
    /** Config keys worth pinning by default (I/O ports, addresses). */
    suggestedPins: string[];
    /** True for memory/CPU boards — covered by ramKB / cpuKind instead. */
    structural: boolean;
  }>;
}

export function hardwareSpecOf(facts: MachineFacts): HardwareSpec {
  return {
    cpuKind: facts.cpuKind,
    ramKB: Math.floor(facts.contiguousRamBytes / 1024),
    cards: facts.cards.map((c) => {
      const config: Record<string, PinValue> = {};
      for (const [k, v] of Object.entries(c.config)) {
        if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') config[k] = v;
      }
      return {
        id: c.id,
        name: c.name,
        type: c.type,
        config,
        suggestedPins: Object.keys(config).filter((k) => PIN_KEY.test(k)),
        structural: SKIP_TYPES.has(c.type),
      };
    }),
  };
}

/** What to take from a machine: by default CPU, RAM, and every non-structural
 *  card with its suggested pins. `pins` overrides the pinned keys per card id. */
export interface HardwareSelection {
  includeCpu?: boolean;
  includeRam?: boolean;
  cardIds?: string[];
  pins?: Record<string, string[]>;
}

export function requirementsFromSelection(spec: HardwareSpec, sel: HardwareSelection = {}): DiskRequirements {
  const wanted = sel.cardIds ? new Set(sel.cardIds) : null;
  const cards: CardRequirement[] = [];
  for (const c of spec.cards) {
    if (wanted ? !wanted.has(c.id) : c.structural) continue;
    const keys = sel.pins?.[c.id] ?? c.suggestedPins;
    const config: Record<string, PinValue> = {};
    for (const k of keys) if (k in c.config) config[k] = c.config[k];
    cards.push(Object.keys(config).length ? { name: c.name, config } : { name: c.name });
  }
  if (wanted) {
    const unknown = [...wanted].filter((id) => !spec.cards.some((c) => c.id === id));
    if (unknown.length) throw new ServiceError(`No such card on this machine: ${unknown.join(', ')}`, 400);
  }
  return {
    ...(sel.includeCpu !== false ? { cpuKind: spec.cpuKind } : {}),
    ...(sel.includeRam !== false && spec.ramKB > 0 ? { minRamKB: spec.ramKB } : {}),
    cards,
  };
}

/**
 * Merge new requirements over existing ones: a card named in `incoming`
 * replaces every requirement of that name; others are kept. CPU/RAM come from
 * `incoming` when it sets them.
 */
export function mergeRequirements(existing: DiskRequirements | null, incoming: DiskRequirements): DiskRequirements {
  if (!existing) return incoming;
  const names = new Set(incoming.cards.map((c) => c.name));
  const cpuKind = incoming.cpuKind ?? existing.cpuKind;
  const minRamKB = incoming.minRamKB ?? existing.minRamKB;
  return {
    ...(cpuKind ? { cpuKind } : {}),
    ...(minRamKB ? { minRamKB } : {}),
    cards: [...existing.cards.filter((c) => !names.has(c.name)), ...incoming.cards],
  };
}

export interface ApplyHardwareResult {
  filename: string;
  /** null when the image has no requirements recorded. */
  requirements: DiskRequirements | null;
  tags: string[];
}

/**
 * Record hardware requirements (and optionally add tags) on one or more
 * images in one go — the "quick tag from a running machine" action.
 * `mode: 'merge'` keeps the image's other requirements; `'replace'` overwrites.
 * Validation runs before any write, so a bad request changes nothing.
 */
export async function applyHardwareToDisks(
  deps: Dependencies,
  filenames: string[],
  input: { requirements: unknown; mode?: 'merge' | 'replace'; addTags?: unknown },
): Promise<ApplyHardwareResult[]> {
  if (!Array.isArray(filenames) || filenames.length === 0) {
    throw new ServiceError('At least one disk image is required', 400);
  }
  const mode = input.mode ?? 'merge';
  if (mode !== 'merge' && mode !== 'replace') throw new ServiceError("mode must be 'merge' or 'replace'", 400);
  for (const f of filenames) await assertImageExists(deps, f);
  const incoming = await validateRequirements(deps, input.requirements);
  const addTags = input.addTags === undefined ? [] : normalizeTags(input.addTags);

  const incomingEmpty = !incoming.cpuKind && !incoming.minRamKB && incoming.cards.length === 0;
  const out: ApplyHardwareResult[] = [];
  for (const filename of filenames) {
    const existing = parseStoredRequirements(await deps.database.getDiskRequirements(filename));
    let next: DiskRequirements | null;
    if (incomingEmpty) {
      // Nothing selected: merge leaves requirements alone (a tags-only quick
      // tag); replace clears them. Never store an empty row, which would read
      // as "requirements recorded".
      next = mode === 'merge' ? existing : null;
      if (mode === 'replace') await deps.database.deleteDiskRequirements(filename);
    } else {
      next = mode === 'merge' ? mergeRequirements(existing, incoming) : incoming;
      await deps.database.setDiskRequirements(filename, JSON.stringify(next));
    }
    let tags = await deps.database.getDiskTags(filename);
    if (addTags.length) {
      tags = normalizeTags([...tags, ...addTags]);
      await deps.database.setDiskTags(filename, tags);
      tags = await deps.database.getDiskTags(filename);
    }
    out.push({ filename, requirements: next, tags });
  }
  return out;
}
