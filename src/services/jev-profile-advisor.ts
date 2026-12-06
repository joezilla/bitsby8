/**
 * Jev-backed boot-readiness advisory for a machine Profile — the soft half of
 * profile validation.
 *
 * `collision-validator.ts` proves a profile is *electrically legal*: no two cards
 * fight over a port, an IRQ or a memory range, and the reset vector points into
 * ROM. All of that is exact, computable, and stays in code. What it cannot tell
 * you is whether the machine will *come up as something an operator can use* —
 * that is the knowledge of someone who has actually built an S-100 box, and it is
 * what this module asks Jev for.
 *
 * The division of labour matters, and it runs the opposite way from the obvious:
 *
 *   - Facts a computer can derive — a serial card is seated, ROM exists, a disk
 *     image is bound to drive 0, RAM is contiguous from zero — are computed HERE,
 *     deterministically, and passed to the model as *state*. We never pay a model
 *     to recompute a boolean, and we never let it contradict one.
 *   - Only genuinely semantic judgments become *questions*: whether the console's
 *     port configuration matches where boot software will look for it, whether the
 *     ROM that starts executing can bring up *this* hardware, whether a controller
 *     and the images bound to it are a sensible pairing.
 *
 * Everything here is advisory and never gates an action. On any failure — Jev off,
 * unreachable, throttled, or returning something unexpected — this returns `null`
 * and the caller's deterministic result stands untouched.
 */

import { createHash } from 'crypto';
import { Dependencies } from '../types';
import { createLogger } from '../logger';
import { jcsCanonicalize } from './content-address';
import { listCardDefinitions } from './catalog';
import { listProfileDisks } from './profile-disk-service';
import { ProfileContent } from './profile-service';
import { CardClaim, MemoryBand } from './collision-validator';
import { askJev, isJevAvailable, JevQuestion, JevNoulAnswer, JevScoreAnswer } from './jev-client';

const log = createLogger('jev-advisor');

/** Confident-no cutoff: below this a noul becomes a warn-level finding. */
const WARN_BELOW = 0.2;
/** Confident-yes cutoff: above this there is nothing to report. */
const QUIET_ABOVE = 0.8;
/** Cache cap — profiles are edited in bursts, so a small bounded map is plenty. */
const CACHE_LIMIT = 64;

export interface AdvisoryFinding {
  /** Question id, stable for the UI to key on. */
  id: string;
  label: string;
  detail: string;
  /** The raw noul probability of the *affirmative* proposition. */
  probability: number;
  severity: 'info' | 'warn';
}

export interface ProfileAdvisory {
  findings: AdvisoryFinding[];
  bootReadiness: {
    score: number;
    legend: Record<string, string>;
    confidence: number;
  } | null;
  model: string;
  /** True when some evidence wasn't available (e.g. an unsaved profile has no
   *  disk bindings to inspect), so absence of a finding means less than usual. */
  degraded: boolean;
}

export interface AdviseProfileInput {
  content: ProfileContent;
  claims: CardClaim[];
  memoryMap: MemoryBand[];
  /** Saved-profile name, when known — unlocks disk-binding evidence. */
  profileName?: string;
}

// ---------------------------------------------------------------------------
// Question set
// ---------------------------------------------------------------------------

/**
 * How each noul becomes operator-facing text. `whenNo` is used when the model is
 * confidently negative, `whenUnsure` when it is genuinely split — a noul carries
 * no separate confidence, so ~0.5 means "split", never "moderately bad".
 */
const NOUL_FINDINGS: Record<string, { label: string; whenNo: string; whenUnsure: string }> = {
  console_reachable: {
    label: 'Console reachability',
    whenNo:
      'The seated cards probably do not give an operator a usable console at the ports this machine’s software will look at. Check that a serial card is present and addressed where the boot software expects it.',
    whenUnsure:
      'Whether an operator gets a usable console here is unclear — worth checking the serial card’s port configuration against what the boot software expects.',
  },
  boot_software_viable: {
    label: 'Boot code viability',
    whenNo:
      'The code at the reset vector probably cannot bring up this particular machine — the hardware it needs to do its job may not be seated.',
    whenUnsure:
      'It is unclear whether the code at the reset vector can bring up this machine as configured.',
  },
  storage_coherent: {
    label: 'Storage pairing',
    whenNo:
      'The disk controller and the images bound to its drives look like a mismatched pairing (format, size or drive count).',
    whenUnsure:
      'The pairing between the disk controller and its bound images is unclear — verify the image format matches the controller.',
  },
};

const BOOT_READINESS_LEVELS = [
  'Nothing would be observable: there is no console path, so the machine runs with no way for an operator to see output or type input.',
  'An operator has a console, but there is no viable boot path — execution begins in code that cannot bring this machine up.',
  'The machine starts and reaches a monitor or prompt, but something needed for normal operation is missing or mismatched — for example storage it cannot read.',
  'The machine boots unattended to an interactive prompt an operator can use.',
];

function buildQuestions(facts: DeterministicFacts): Record<string, JevQuestion> {
  const questions: Record<string, JevQuestion> = {
    console_reachable: {
      type: 'noul',
      instructions:
        'An operator connected to this S-100 machine would be able to type at a console and see its output, given the cards that are seated and the I/O ports they are configured at.',
      criteria: {
        true:
          'A serial/console card is seated and addressed at ports the machine’s boot code would use for its console.',
        false:
          'No console card is seated, or it is addressed where the boot code will not find it, so the operator sees nothing.',
      },
    },
    boot_software_viable: {
      type: 'noul',
      instructions:
        'The ROM or monitor code this machine begins executing at its reset vector is able to bring up this specific machine, given the hardware actually seated in it.',
      criteria: {
        true:
          'The code that runs from the reset vector matches the seated hardware well enough to reach a monitor, loader or operating system.',
        false:
          'The code at the reset vector needs hardware that is not seated, or there is no meaningful code there at all.',
      },
    },
  };

  // Only ask about storage when there is storage to ask about. A question whose
  // evidence is absent invites a confidently wrong answer.
  if (facts.diskControllerCards.length > 0 && facts.boundDisks !== null) {
    questions.storage_coherent = {
      type: 'noul',
      instructions:
        'The disk controller seated in this machine and the disk images bound to its drives are a compatible pairing — the image format, size and drive numbering suit the controller.',
      criteria: {
        true: 'The bound images are the kind of media this controller reads, on drives it addresses.',
        false:
          'An image is the wrong format or size for this controller, or is bound to a drive the controller does not address.',
      },
    };
  }

  questions.boot_readiness = {
    type: 'score',
    instructions:
      'How far would this machine get if an operator powered it on right now and watched the console?',
    criteria: BOOT_READINESS_LEVELS,
  };

  return questions;
}

// ---------------------------------------------------------------------------
// Deterministic facts — computed here, never asked of the model
// ---------------------------------------------------------------------------

interface DeterministicFacts {
  cpuKind: string;
  clock: unknown;
  effectiveResetVector: string;
  resetVectorInRom: boolean;
  declaredConsoleCardId: string | null;
  serialCards: string[];
  diskControllerCards: string[];
  romRegions: Array<{ id: string; base: string; sizeBytes: number }>;
  ramRegions: Array<{ id: string; base: string; sizeBytes: number }>;
  contiguousRamFromZeroBytes: number;
  /** null => unknown (unsaved profile), [] => known and empty. */
  boundDisks: Array<{ drive: number; filename: string; readonly: boolean }> | null;
  cards: Array<{
    id: string;
    ref: string;
    type: string | null;
    maker: string | null;
    summary: string | null;
    capabilities: string[];
    config: Record<string, unknown>;
    ports: string[];
    irq: number | null;
    isCpu: boolean;
  }>;
}

const hex = (n: number, width = 4): string =>
  `0x${n.toString(16).toUpperCase().padStart(width, '0')}`;

async function gatherFacts(
  deps: Dependencies,
  input: AdviseProfileInput,
): Promise<DeterministicFacts> {
  const { content, claims, memoryMap, profileName } = input;

  const defsById = new Map(
    (await listCardDefinitions(deps)).map((d) => [`${d.name}@${d.version}`, d]),
  );
  const claimById = new Map(claims.map((c) => [c.cardId, c]));

  const cards = content.cards.map((c) => {
    const def = defsById.get(c.ref);
    const claim = claimById.get(c.id);
    return {
      id: c.id,
      ref: c.ref,
      type: def?.type ?? null,
      maker: def?.maker ?? null,
      summary: def?.summary ?? null,
      capabilities: def?.capabilities ?? [],
      config: c.config ?? {},
      ports: (claim?.ports ?? []).map((p) => hex(p, 2)),
      irq: claim?.irq ?? null,
      isCpu: claim?.isCpu ?? false,
    };
  });

  const cpuReset = claims.find((c) => c.isCpu && c.cpuReset != null)?.cpuReset;
  const effectiveReset = cpuReset ?? content.resetVector;

  const romRegions = memoryMap.filter((m) => m.kind === 'rom');
  const ramRegions = memoryMap.filter((m) => m.kind === 'ram');

  // Longest run of RAM starting at 0 — CP/M-class software needs contiguous
  // read/write memory from the bottom of the address space.
  let contiguous = 0;
  const sortedRam = [...ramRegions].sort((a, b) => a.base - b.base);
  for (const r of sortedRam) {
    if (r.base > contiguous) break;
    contiguous = Math.max(contiguous, r.base + r.size);
  }

  let boundDisks: DeterministicFacts['boundDisks'] = null;
  if (profileName) {
    try {
      const bindings = await listProfileDisks(deps, profileName);
      boundDisks = bindings.map((b) => ({
        drive: b.drive,
        filename: b.filename,
        readonly: b.readonly,
      }));
    } catch {
      // A profile with no disk rows is not an error; anything else leaves the
      // evidence genuinely unknown, which the advisory reports as degraded.
      boundDisks = null;
    }
  }

  return {
    cpuKind: content.cpuKind,
    clock: content.clock,
    effectiveResetVector: hex(effectiveReset),
    resetVectorInRom: romRegions.some(
      (m) => effectiveReset >= m.base && effectiveReset < m.base + m.size,
    ),
    declaredConsoleCardId: content.consoleCardId ?? null,
    serialCards: cards.filter((c) => c.capabilities.includes('serial-io')).map((c) => c.id),
    diskControllerCards: cards
      .filter((c) => c.capabilities.includes('disk-controller'))
      .map((c) => c.id),
    romRegions: romRegions.map((m) => ({ id: m.id, base: hex(m.base), sizeBytes: m.size })),
    ramRegions: ramRegions.map((m) => ({ id: m.id, base: hex(m.base), sizeBytes: m.size })),
    contiguousRamFromZeroBytes: contiguous,
    boundDisks,
    cards,
  };
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const cache = new Map<string, ProfileAdvisory>();

/** Reset the advisory cache. Only used by tests. */
export function _resetAdvisoryCache(): void {
  cache.clear();
}

/**
 * A stable key over the advisory-relevant inputs.
 *
 * `jcsCanonicalize` is the project's canonical-JSON rule, but it deliberately
 * THROWS on non-integer numbers — it exists for Primitive manifests, which only
 * ever hold integers. Card config is operator-supplied and may hold a float, so
 * canonicalization is best-effort with a plain-JSON fallback. A cache key must
 * never be the thing that breaks validation.
 */
function cacheKey(facts: DeterministicFacts): string {
  let canonical: string;
  try {
    canonical = jcsCanonicalize(facts);
  } catch {
    // Plain stringify, NOT a replacer array: `JSON.stringify(facts, keys)` applies
    // the allowlist at every nesting level, so nested objects whose keys aren't in
    // the top-level list serialize as `{}` — two backplanes differing only in port
    // assignment would then share a key and be served each other's advisory.
    // `gatherFacts` builds a fixed object literal, so insertion order is stable.
    canonical = JSON.stringify(facts);
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function remember(key: string, advisory: ProfileAdvisory): ProfileAdvisory {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, advisory);
  return advisory;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Produce the boot-readiness advisory, or `null` when unavailable. Callers treat
 * `null` strictly as "no advice", never as "no problems".
 */
export async function adviseProfile(
  deps: Dependencies,
  input: AdviseProfileInput,
): Promise<ProfileAdvisory | null> {
  if (!(await isJevAvailable(deps, 'profileAdvisor'))) return null;

  const facts = await gatherFacts(deps, input);
  const key = cacheKey(facts);
  const hit = cache.get(key);
  if (hit) {
    log.debug('advisory cache hit');
    return hit;
  }

  const questions = buildQuestions(facts);
  const result = await askJev(deps, {
    state: {
      machine: facts,
      note:
        'This is an S-100 bus machine definition for an Altair-8800-class computer. The facts above were computed from the definition; treat them as authoritative and judge only what is asked.',
    },
    questions,
  });
  if (!result) return null;

  const findings: AdvisoryFinding[] = [];
  for (const [id, meta] of Object.entries(NOUL_FINDINGS)) {
    const answer = result.answers[id];
    if (!answer || answer.type !== 'noul') continue;
    const p = (answer as JevNoulAnswer).noul;
    if (p > QUIET_ABOVE) continue; // a confident yes is not a finding
    findings.push({
      id,
      label: meta.label,
      detail: p < WARN_BELOW ? meta.whenNo : meta.whenUnsure,
      probability: p,
      severity: p < WARN_BELOW ? 'warn' : 'info',
    });
  }
  findings.sort((a, b) => a.probability - b.probability);

  const scoreAnswer = result.answers.boot_readiness;
  const bootReadiness =
    scoreAnswer && scoreAnswer.type === 'score'
      ? {
          score: (scoreAnswer as JevScoreAnswer).score,
          legend: (scoreAnswer as JevScoreAnswer).legend,
          confidence: (scoreAnswer as JevScoreAnswer).confidence,
        }
      : null;

  return remember(key, {
    findings,
    bootReadiness,
    model: result.model,
    degraded: facts.boundDisks === null,
  });
}
