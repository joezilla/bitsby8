/**
 * Machine Profile service (Bitsby8 Story 2.3) — a declarative machine as a
 * versioned Primitive: dual Identity (`name@version` + content `sha256`), with
 * immutable versions (an edit writes a NEW version; prior versions stay
 * resolvable, FR-10) and clone. Shared by REST + MCP (AR-9).
 *
 * ROM images in the memory layout are binary, so the API/DB representation
 * carries them as base64 (`image`); `toMachineProfile` rehydrates them to
 * Uint8Array for the Resolver / InstanceManager.
 */

import type { CpuKind, Clock } from '@joezilla/8sim';
import { Dependencies } from '../types';
import { ServiceError } from './service-error';
import { MachineProfileRecord } from '../database';
import { MachineProfile } from './resolver';
import { getPreset } from './presets';
import { resolveProfileCards } from './card-config';
import { primitiveDigest, memberFromBytes, MemberRef } from './content-address';
import { DEFAULT_TERMINAL_TYPE, TerminalType, isTerminalType } from './terminal-dialect';

/** A memory region as stored/exchanged — ROM `image` is base64 (not Uint8Array). */
export interface ProfileMemoryRegion {
  id: string;
  base: number;
  size: number;
  kind: 'ram' | 'rom' | 'mmio';
  image?: string; // base64-encoded ROM contents
  /** EEPROM mode (Story 5.2 follow-on): a `kind: 'rom'` region marked writable
   *  rehydrates as real RAM (see {@link toMachineProfile}), so CPU writes stick
   *  for the life of the running instance instead of being silently discarded
   *  like real EPROM. The region stays a ROM at rest — burn/erase, digest, and
   *  the UI still treat it as an EPROM card's image. Ignored on `kind: 'ram'`. */
  writable?: boolean;
}

/** The content-addressed body of a Profile (everything the digest covers). */
export interface ProfileContent {
  cpuKind: CpuKind;
  clock: Clock;
  resetVector: number;
  memory: ProfileMemoryRegion[];
  cards: { id: string; ref: string; config?: Record<string, unknown> }[];
  consoleCardId?: string;
}

/** Run-cockpit front-panel LED grouping. A machine-definition display default —
 *  metadata, not hardware: never enters the content digest or the 8sim spec. */
export type PanelBase = 'oct' | 'hex';

/** A Profile as returned to REST/MCP: Identity + content + provenance. */
export interface ProfileDoc extends ProfileContent {
  id: string;
  name: string;
  version: string;
  digest: string;
  notes: string | null;
  panelBase: PanelBase;
  /** Fold operator a–z keystrokes to A–Z at the console RX for SOLOS-class
   *  machines that accept only upper case. Metadata, not hardware: never enters
   *  the content digest or the 8sim spec (same rules as `panelBase`). */
  uppercaseInput: boolean;
  /** Console terminal dialect the machine's software expects. Metadata, not
   *  hardware: never enters the content digest or the 8sim spec. */
  terminalType: TerminalType;
  source: string;
  createdAt: string;
}

/** Coerce untrusted input to a known dialect (unknown → vt102). */
function coerceTerminalType(v: unknown): TerminalType {
  return isTerminalType(v) ? v : DEFAULT_TERMINAL_TYPE;
}

/** Reject a caller-supplied terminalType that isn't a known dialect (undefined passes). */
function checkTerminalType(v: unknown): TerminalType | undefined {
  if (v === undefined || v === null) return undefined;
  if (isTerminalType(v)) return v;
  throw new ServiceError(`terminalType must be 'vt102', 'vt52' or 'adm3a', got ${JSON.stringify(v)}`, 400);
}

const SEMVER = /^\d+\.\d+\.\d+$/;
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/;

/**
 * Content-addressed digest (AD-8): the profile's declarative body is the
 * manifest metadata; each ROM/media image is a byte member (hashed over its raw
 * bytes, not the base64 string), so two profiles with the same layout + ROM
 * bytes get the same digest, and any content change changes it. The profile
 * NAME is deliberately excluded — a clone has identical content and therefore
 * the same digest under a different Identity (a filename is never Identity).
 */
function digestOf(content: ProfileContent): string {
  const members: MemberRef[] = [];
  const memory = content.memory.map((m) => {
    // `writable` only enters the hash when set — an untouched region hashes
    // identically to before this flag existed, so pre-existing profiles keep
    // their digest.
    const kindMeta = m.writable ? { kind: m.kind, writable: true } : { kind: m.kind };
    if (m.image) {
      const bytes = new Uint8Array(Buffer.from(m.image, 'base64'));
      members.push(memberFromBytes(`mem/${m.id}.bin`, bytes));
      return { id: m.id, base: m.base, size: m.size, ...kindMeta, image: `mem/${m.id}.bin` };
    }
    return { id: m.id, base: m.base, size: m.size, ...kindMeta };
  });
  return primitiveDigest({
    kind: 'profile',
    meta: {
      cpuKind: content.cpuKind,
      clock: content.clock as unknown as Record<string, unknown>,
      resetVector: content.resetVector,
      consoleCardId: content.consoleCardId,
      memory,
      cards: content.cards,
    },
    members,
  });
}

function contentOf(rec: MachineProfileRecord): ProfileContent {
  return JSON.parse(rec.profile) as ProfileContent;
}

function toDoc(rec: MachineProfileRecord): ProfileDoc {
  return {
    id: rec.id,
    name: rec.name,
    version: rec.version,
    digest: rec.digest,
    notes: rec.notes,
    panelBase: rec.panel_base === 'hex' ? 'hex' : 'oct',
    uppercaseInput: !!rec.uppercase_input,
    terminalType: coerceTerminalType(rec.terminal_type),
    source: rec.source,
    createdAt: rec.created_at,
    ...contentOf(rec),
  };
}

/** Rehydrate a stored Profile into a runnable MachineProfile (base64 → Uint8Array).
 *
 * A `kind: 'rom'` region marked `writable` (EEPROM mode) is handed to 8sim as
 * `kind: 'ram'` preloaded with the burned bytes — `buildMachine` attaches a
 * real RAM device for that kind, so CPU writes actually stick for the life of
 * the running instance instead of hitting 8sim's ROM device, which silently
 * discards writes. The stored Profile itself is untouched: it still records
 * `kind: 'rom'` at rest, so burn/erase/digest/UI keep treating it as an EPROM.
 */
export function toMachineProfile(content: ProfileContent): MachineProfile {
  return {
    cpuKind: content.cpuKind,
    clock: content.clock,
    resetVector: content.resetVector,
    consoleCardId: content.consoleCardId,
    memory: content.memory.map((m) => ({
      id: m.id,
      base: m.base,
      size: m.size,
      kind: m.kind === 'rom' && m.writable ? 'ram' : m.kind,
      ...(m.image ? { image: new Uint8Array(Buffer.from(m.image, 'base64')) } : {}),
    })),
    cards: content.cards.map((c) => ({ id: c.id, ref: c.ref, config: c.config })),
  };
}

/** Project a runnable MachineProfile (Uint8Array images) into stored content (base64). */
export function fromMachineProfile(mp: MachineProfile): ProfileContent {
  return {
    cpuKind: mp.cpuKind,
    clock: mp.clock,
    resetVector: mp.resetVector,
    consoleCardId: mp.consoleCardId,
    memory: mp.memory.map((m) => ({
      id: m.id,
      base: m.base,
      size: m.size,
      kind: m.kind,
      ...(m.image ? { image: Buffer.from(m.image).toString('base64') } : {}),
    })),
    cards: mp.cards.map((c) => ({ id: c.id, ref: c.ref, config: c.config })),
  };
}

function validateName(name: string): void {
  if (typeof name !== 'string' || !NAME_RE.test(name.trim())) {
    throw new ServiceError(
      'Profile name must be 1–64 chars of letters, digits, space, ., _ or -',
      400,
    );
  }
}

function validateContent(c: ProfileContent): void {
  if (c.cpuKind !== 'i8080' && c.cpuKind !== 'z80') {
    throw new ServiceError(`cpuKind must be i8080 or z80, got ${JSON.stringify(c.cpuKind)}`, 400);
  }
  if (!Array.isArray(c.memory) || !Array.isArray(c.cards)) {
    throw new ServiceError('Profile memory and cards must be arrays', 400);
  }
}

/** Next patch version for a name (max existing +1 on patch, else 1.0.0). */
async function nextVersion(deps: Dependencies, name: string): Promise<string> {
  const versions = (await deps.database.listMachineProfileVersions(name))
    .map((r) => r.version)
    .filter((v) => SEMVER.test(v));
  if (versions.length === 0) return '1.0.0';
  versions.sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  });
  const [maj, min, pat] = versions[versions.length - 1].split('.').map(Number);
  return `${maj}.${min}.${pat + 1}`;
}

async function persist(
  deps: Dependencies,
  name: string,
  version: string,
  content: ProfileContent,
  source: string,
  notes: string | null,
  panelBase: PanelBase,
  uppercaseInput: boolean,
  terminalType: TerminalType = DEFAULT_TERMINAL_TYPE,
): Promise<ProfileDoc> {
  validateContent(content);
  const id = `${name}@${version}`;
  await deps.database.insertMachineProfile({
    id,
    name,
    version,
    digest: digestOf(content),
    cpu_kind: content.cpuKind,
    profile: JSON.stringify(content),
    notes,
    panel_base: panelBase === 'hex' ? 'hex' : 'oct', // coerce untrusted input
    uppercase_input: uppercaseInput ? 1 : 0, // coerce untrusted input
    terminal_type: coerceTerminalType(terminalType),
    source,
  });
  const rec = await deps.database.getMachineProfileById(id);
  if (!rec) throw new ServiceError('Failed to persist profile', 500);
  return toDoc(rec);
}

/** Create a Profile from an explicit content body (version 1.0.0). */
export async function createProfile(
  deps: Dependencies,
  input: { name: string; notes?: string; panelBase?: PanelBase; uppercaseInput?: boolean; terminalType?: TerminalType } & ProfileContent,
): Promise<ProfileDoc> {
  validateName(input.name);
  const name = input.name.trim();
  if ((await deps.database.listMachineProfileVersions(name)).length > 0) {
    throw new ServiceError(`A profile named "${name}" already exists`, 409);
  }
  const { name: _n, notes, panelBase, uppercaseInput, terminalType, ...rest } = input;
  const content = rest as ProfileContent;
  // Validate + fill defaults for each Card Instance against its Config Schema.
  content.cards = await resolveProfileCards(deps, content.cards ?? []);
  return persist(deps, name, '1.0.0', content, 'user', notes ?? null, panelBase ?? 'oct', uppercaseInput ?? false, checkTerminalType(terminalType));
}

/** Create a Profile seeded from a built-in machine preset (carries ROM + cards). */
export async function createProfileFromPreset(
  deps: Dependencies,
  presetId: string,
  name: string,
  notes?: string,
  terminalType?: TerminalType,
): Promise<ProfileDoc> {
  validateName(name);
  checkTerminalType(terminalType);
  const preset = getPreset(presetId);
  if (!preset) throw new ServiceError(`Unknown machine preset: ${presetId}`, 404);
  const trimmed = name.trim();
  if ((await deps.database.listMachineProfileVersions(trimmed)).length > 0) {
    throw new ServiceError(`A profile named "${trimmed}" already exists`, 409);
  }
  const content = fromMachineProfile(preset.build());
  // Resolve + fill card configs against the Catalog, exactly as createProfile
  // does — so a preset-derived profile is byte-identical (and content-addresses
  // the same) as the same machine created or imported any other way.
  content.cards = await resolveProfileCards(deps, content.cards);
  return persist(deps, trimmed, '1.0.0', content, 'preset', notes ?? null, 'oct', preset.uppercaseInput ?? false, terminalType ?? preset.terminalType);
}

export async function getProfile(deps: Dependencies, id: string): Promise<ProfileDoc> {
  const rec = await deps.database.getMachineProfileById(id);
  if (!rec) throw new ServiceError(`Machine profile not found: ${id}`, 404);
  return toDoc(rec);
}

/** List the latest version of each named Profile. */
export async function listProfiles(deps: Dependencies): Promise<ProfileDoc[]> {
  const all = await deps.database.listMachineProfiles(); // ordered name, created_at DESC
  const latest = new Map<string, MachineProfileRecord>();
  for (const rec of all) if (!latest.has(rec.name)) latest.set(rec.name, rec);
  return Array.from(latest.values()).map(toDoc);
}

export async function listProfileVersions(deps: Dependencies, name: string): Promise<ProfileDoc[]> {
  const recs = await deps.database.listMachineProfileVersions(name);
  if (recs.length === 0) throw new ServiceError(`No profile named "${name}"`, 404);
  return recs.map(toDoc);
}

/**
 * Save a change: writes a NEW immutable version under the same name with a new
 * digest; prior versions remain resolvable (FR-10). A no-op change (identical
 * content + notes) returns the existing version unchanged.
 */
export async function updateProfile(
  deps: Dependencies,
  id: string,
  patch: Partial<ProfileContent> & { notes?: string; panelBase?: PanelBase; uppercaseInput?: boolean; terminalType?: TerminalType },
): Promise<ProfileDoc> {
  const base = await getProfile(deps, id);
  const {
    notes: patchNotes,
    panelBase: patchPanelBase,
    uppercaseInput: patchUppercase,
    terminalType: patchTerminal,
    ...contentPatch
  } = patch;
  // A cards patch is re-validated against each card's Config Schema; unchanged
  // cards carry over already-validated.
  const cards = contentPatch.cards
    ? await resolveProfileCards(deps, contentPatch.cards)
    : base.cards;
  const newContent: ProfileContent = {
    cpuKind: contentPatch.cpuKind ?? base.cpuKind,
    clock: contentPatch.clock ?? base.clock,
    resetVector: contentPatch.resetVector ?? base.resetVector,
    memory: contentPatch.memory ?? base.memory,
    cards,
    consoleCardId: 'consoleCardId' in contentPatch ? contentPatch.consoleCardId : base.consoleCardId,
  };
  const newNotes = patchNotes !== undefined ? patchNotes : base.notes;
  const newPanelBase: PanelBase =
    patchPanelBase !== undefined ? (patchPanelBase === 'hex' ? 'hex' : 'oct') : base.panelBase;
  const newUppercase: boolean =
    patchUppercase !== undefined ? !!patchUppercase : base.uppercaseInput;
  const newTerminal: TerminalType = checkTerminalType(patchTerminal) ?? base.terminalType;
  if (
    digestOf(newContent) === base.digest &&
    newNotes === base.notes &&
    newPanelBase === base.panelBase &&
    newUppercase === base.uppercaseInput &&
    newTerminal === base.terminalType
  ) {
    return base; // nothing changed → no new version
  }
  // A preset is a living template: editing it updates the row in place (no
  // version churn). A user profile versions immutably.
  if (base.source === 'preset') {
    validateContent(newContent);
    await deps.database.updateMachineProfileContent(base.id, {
      digest: digestOf(newContent),
      cpu_kind: newContent.cpuKind,
      profile: JSON.stringify(newContent),
      notes: newNotes ?? null,
      panel_base: newPanelBase,
      uppercase_input: newUppercase ? 1 : 0,
      terminal_type: newTerminal,
    });
    return getProfile(deps, base.id);
  }
  return persist(deps, base.name, await nextVersion(deps, base.name), newContent, 'user', newNotes ?? null, newPanelBase, newUppercase, newTerminal);
}

/** Seed (or reset) a preset as a source:'preset' profile. Resolves card configs
 * against the Catalog, then persists v1.0.0 (seed) or edits the row in place
 * (reset). Used by the startup seeder + reset-to-default. */
export async function upsertPresetProfile(
  deps: Dependencies,
  name: string,
  built: MachineProfile,
  notes: string | null,
  uppercaseInput = false,
  terminalType: TerminalType = DEFAULT_TERMINAL_TYPE,
): Promise<ProfileDoc> {
  const content = fromMachineProfile(built);
  content.cards = await resolveProfileCards(deps, content.cards);
  validateContent(content);
  const existing = (await deps.database.listMachineProfileVersions(name).catch(() => []))[0];
  if (existing) {
    await deps.database.updateMachineProfileContent(existing.id, {
      digest: digestOf(content),
      cpu_kind: content.cpuKind,
      profile: JSON.stringify(content),
      notes,
      panel_base: existing.panel_base === 'hex' ? 'hex' : 'oct',
      // reset-to-default restores the shipped keyboard default (unlike panel_base,
      // a pure display pref that stays as the operator left it).
      uppercase_input: uppercaseInput ? 1 : 0,
      // Same for the terminal dialect: the shipped software expects it.
      terminal_type: terminalType,
    });
    return getProfile(deps, existing.id);
  }
  return persist(deps, name, '1.0.0', content, 'preset', notes, 'oct', uppercaseInput, terminalType);
}

/** Clone a Profile into an independent one under a new name (version 1.0.0). */
export async function cloneProfile(
  deps: Dependencies,
  id: string,
  newName: string,
  notes?: string,
): Promise<ProfileDoc> {
  validateName(newName);
  const src = await getProfile(deps, id);
  const trimmed = newName.trim();
  if ((await deps.database.listMachineProfileVersions(trimmed)).length > 0) {
    throw new ServiceError(`A profile named "${trimmed}" already exists`, 409);
  }
  const { id: _i, name: _n, version: _v, digest: _d, createdAt: _c, source: _s, notes: _no, panelBase, uppercaseInput, terminalType, ...content } = src;
  return persist(deps, trimmed, '1.0.0', content as ProfileContent, 'user', notes ?? null, panelBase, uppercaseInput, terminalType);
}

/**
 * Rename a Profile in place: re-key every version from `oldName@*` to
 * `newName@*`, preserving full version history, notes and provenance. The
 * content digest deliberately excludes the name (AD-8), so nothing about the
 * content changes — this is a pure Identity re-key, plus migration of the
 * name-keyed startup disks and any `name@version` references. Refuses (409) if
 * a profile already exists under the target name.
 */
export async function renameProfile(
  deps: Dependencies,
  id: string,
  newName: string,
): Promise<ProfileDoc> {
  validateName(newName);
  const src = await getProfile(deps, id); // 404 if the source version isn't found
  const trimmed = newName.trim();
  if (trimmed === src.name) return src; // no-op rename
  if ((await deps.database.listMachineProfileVersions(trimmed)).length > 0) {
    throw new ServiceError(`A profile named "${trimmed}" already exists`, 409);
  }
  await deps.database.renameMachineProfile(src.name, trimmed);
  return getProfile(deps, `${trimmed}@${src.version}`);
}

/** Delete one version, or (default) every version of the name. */
export async function deleteProfile(
  deps: Dependencies,
  id: string,
  scope: 'version' | 'all' = 'all',
): Promise<void> {
  const rec = await deps.database.getMachineProfileById(id);
  if (!rec) return;
  if (scope === 'all') {
    await deps.database.deleteMachineProfilesByName(rec.name);
    // Startup disks are keyed by name (shared across versions) — drop them only
    // when the whole lineage goes, not for a single-version delete.
    await deps.database.deleteProfileDisksForProfile(rec.name);
  } else {
    await deps.database.deleteMachineProfile(id);
  }
}

/** Resolve a stored Profile reference (`name@version`, or a bare name → latest)
 * into a runnable MachineProfile. */
export async function resolveProfileRef(
  deps: Dependencies,
  ref: string,
): Promise<{ profile: MachineProfile; doc: ProfileDoc }> {
  let rec = await deps.database.getMachineProfileById(ref);
  if (!rec) {
    const versions = await deps.database.listMachineProfileVersions(ref);
    rec = versions[0]; // latest by created_at
  }
  if (!rec) throw new ServiceError(`Machine profile not found: ${ref}`, 404);
  const doc = toDoc(rec);
  return { profile: toMachineProfile(doc), doc };
}
