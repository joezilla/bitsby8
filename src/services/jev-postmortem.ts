/**
 * Jev session postmortem — what happened during one run of a machine instance,
 * classified from its console transcript.
 *
 * When an emulated instance stops, its transcript is discarded and nothing records
 * whether the machine booted, hung, or crashed. This asks Jev to read the
 * transcript once and return a typed outcome, which we persist as an advisory
 * judgment alongside the instance.
 *
 * Three design constraints worth knowing before changing anything here:
 *
 *   - **It must never affect stopping a machine.** `stopInstance` captures the
 *     transcript synchronously and then fires this off unawaited. A Jev outage,
 *     a slow response, or a thrown error cannot delay or fail an operator's stop.
 *   - **The transcript is a 64KB rolling buffer** (`ConsoleHub`), so on a long
 *     session the *beginning* — the boot output — has already been evicted. We
 *     take a head+tail excerpt and record `truncated`, because a "hung during
 *     boot" verdict reached without the boot output in evidence is exactly the
 *     kind of confident-but-unfounded answer we want to be able to spot later.
 *   - **Jev sees only text**, so facts it cannot read off the transcript (how long
 *     the session ran, how many bytes it emitted, whether anyone was watching)
 *     are passed as explicit state fields. Without them "hung" and "sitting idle
 *     at a prompt" look identical.
 */

import { randomUUID } from 'crypto';
import { Dependencies } from '../types';
import { createLogger } from '../logger';
import { ServiceError } from './service-error';
import { askJev, isJevAvailable, JevQuestion, JevChoiceAnswer, JevNoulAnswer } from './jev-client';

const log = createLogger('jev-postmortem');

/**
 * Head and tail budgets. These are TOKEN budgets, not buffer sizes: the console
 * buffer is 64KB, and sending it whole would be ~16k tokens per postmortem for a
 * judgment that needs a banner and a failure. The head only has to carry the boot
 * banner (a CP/M banner is ~100 bytes), so the tail gets the larger share — that
 * is where a crash, a halt or a disk error actually shows up.
 */
const HEAD_BYTES = 4 * 1024;
const TAIL_BYTES = 8 * 1024;
const ELISION = '\n\n[... middle of transcript omitted ...]\n\n';
/** Runs of unprintable bytes longer than this collapse — garbage must not crowd
 *  readable boot text out of the budget, which is the crash case we care about. */
const MAX_GARBAGE_RUN = 3;
/**
 * Minimum readable text before an automatic classification is worth paying for.
 *
 * Measured on the SCRUBBED excerpt, which is the honest denominator: a machine that
 * emitted five thousand 0x00s produced no evidence, however many bytes it moved.
 * Deliberately NOT a time threshold — an emulated machine at max speed can boot CP/M
 * and reach a prompt in well under a second, and that is exactly the session worth
 * judging.
 */
export const MIN_SUBSTANCE_CHARS = 256;

/** The classifications Jev may pick. `unclear` is the mandatory no-match outcome:
 *  without it the model is forced to invent a verdict. */
export const POSTMORTEM_OUTCOMES: Record<string, string> = {
  booted_cleanly:
    'The system came up normally and reached a usable prompt or ready state without errors.',
  hung_during_boot:
    'Startup began but never completed — output stops partway through bring-up with no prompt and no error.',
  crashed_or_halted:
    'Execution ended abnormally: a halt, a crash, a drop to a ROM monitor, or a stream of garbage output.',
  disk_io_error:
    'The session was dominated by disk read/write failures — bad sector, no disk, or a controller error.',
  operator_aborted:
    'A person interrupted a working session deliberately (for example Ctrl-C, a reboot, or an exit command).',
  no_meaningful_output:
    'The machine produced essentially nothing — no banner, no prompt, no error. It may never have started executing.',
  unclear: 'The transcript does not contain enough evidence to say what happened.',
};

export interface PostmortemFinding {
  id: string;
  label: string;
  probability: number;
}

export interface Postmortem {
  id: string;
  instanceId: string;
  profileRef: string | null;
  outcome: string;
  /** What the outcome label means, so a reader never has to guess. */
  outcomeDescription: string;
  confidence: number;
  probabilities: Record<string, number>;
  findings: PostmortemFinding[];
  model: string;
  transcriptBytes: number;
  /** A middle chunk was elided to fit the token budget. Usually harmless. */
  middleOmitted: boolean;
  /** The rolling console buffer had already evicted the START of the session, so a
   *  boot-related verdict here was reached WITHOUT the boot output. This is the one
   *  that should make a reader discount `hung_during_boot`. */
  bootOutputMissing: boolean;
  createdAt: string;
  /** False only when the caller explicitly asked not to store it. */
  persisted: boolean;
}

export interface TranscriptExcerpt {
  text: string;
  totalBytes: number;
  truncated: boolean;
}

/** Context the model cannot read off the transcript. Captured before the stop. */
export interface SessionContext {
  profileRef: string | null;
  cpuKind?: string;
  transient?: boolean;
  /** Seconds the instance had been running. */
  uptimeSeconds?: number;
  /** Running with nobody attached to the console. */
  headless?: boolean;
  /** True when a person asked for the stop (vs. the machine ending on its own). */
  operatorInitiated?: boolean;
}

// ---------------------------------------------------------------------------
// Excerpting
// ---------------------------------------------------------------------------

/**
 * Make raw console bytes safe and useful as model state.
 *
 * `ConsoleHub` stores the machine's TX one char per byte (`String.fromCharCode`),
 * so the transcript legitimately contains 0x00–0x08, 0x0E–0x1F and 0x7F–0xFF — and
 * contains *lots* of them in exactly the case this classifier exists for, a machine
 * that crashed into garbage. The API takes text only, so those bytes are replaced
 * rather than shipped, and long runs collapse so a screenful of 0x00 cannot push the
 * boot banner out of the budget.
 *
 * CR becomes LF because vintage machines terminate lines with bare CR; left alone it
 * reads as one endless line.
 */
function scrubTranscript(raw: string): string {
  let out = '';
  let garbageRun = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    const printable = c === 0x09 || c === 0x0a || (c >= 0x20 && c <= 0x7e);
    if (c === 0x0d) {
      // CR (or the CR of a CRLF) → a single newline.
      if (raw.charCodeAt(i + 1) === 0x0a) i++;
      out += '\n';
      garbageRun = 0;
      continue;
    }
    if (printable) {
      out += String.fromCharCode(c);
      garbageRun = 0;
      continue;
    }
    if (garbageRun < MAX_GARBAGE_RUN) {
      out += '.';
      garbageRun++;
    }
  }
  // Collapse long vertical gaps too — a paused machine emitting newlines is not
  // evidence, and it costs the same tokens as text that is.
  return out.replace(/\n{4,}/g, '\n\n\n');
}

/**
 * Scrub, then bound to a head+tail excerpt. `totalBytes` is the RAW size we were
 * handed (itself already capped by the rolling console buffer), so `truncated` here
 * means "we dropped a middle", while the caller's own `bufferTruncated` means "the
 * buffer had already lost the beginning".
 *
 * Scrubbing happens before the split so the budget is spent on readable text.
 */
export function buildTranscriptExcerpt(text: string): TranscriptExcerpt {
  const totalBytes = text.length;
  const scrubbed = scrubTranscript(text);
  if (scrubbed.length <= HEAD_BYTES + TAIL_BYTES) {
    return { text: scrubbed, totalBytes, truncated: false };
  }
  return {
    text:
      scrubbed.slice(0, HEAD_BYTES) + ELISION + scrubbed.slice(scrubbed.length - TAIL_BYTES),
    totalBytes,
    truncated: true,
  };
}

/**
 * Build the excerpt from a session's retained opening plus its rolling tail.
 *
 * Preferred over `buildTranscriptExcerpt` for a real session: the hub keeps the boot
 * output permanently, so a boot verdict no longer depends on the session having been
 * short enough to still hold its own beginning. `truncated` here means the hub itself
 * dropped a middle (its `gap`), which is the fact that actually weakens a verdict —
 * not merely that we trimmed to fit a budget.
 */
export function buildSessionExcerpt(session: {
  head: string;
  tail: string;
  totalBytes: number;
  gap: boolean;
}): TranscriptExcerpt {
  const head = scrubTranscript(session.head).slice(0, HEAD_BYTES);
  const tailScrubbed = scrubTranscript(session.tail);
  const tail = tailScrubbed.slice(Math.max(0, tailScrubbed.length - TAIL_BYTES));

  // No gap and the tail already contains the opening => one contiguous transcript.
  if (!session.gap && session.tail.length >= session.totalBytes) {
    return { text: tail, totalBytes: session.totalBytes, truncated: false };
  }
  return {
    text: head + ELISION + tail,
    totalBytes: session.totalBytes,
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

const NOUL_LABELS: Record<string, string> = {
  reached_prompt: 'Reached an interactive prompt',
  disk_error_present: 'Disk error in the transcript',
};

function buildQuestions(): Record<string, JevQuestion> {
  return {
    outcome: {
      type: 'choice',
      instructions:
        'An Altair-8800-class microcomputer ran and then stopped. Reading its console transcript, what happened during this session?',
      criteria: POSTMORTEM_OUTCOMES,
    },
    reached_prompt: {
      type: 'noul',
      instructions:
        'At some point in this session the machine presented an interactive prompt that was ready to accept an operator command.',
      criteria: {
        true: 'A command prompt or ready indication appears in the transcript.',
        false: 'No prompt ever appears — the machine never became ready for input.',
      },
    },
    disk_error_present: {
      type: 'noul',
      instructions:
        'The transcript contains at least one disk read, write, or controller error reported by the machine.',
      criteria: {
        true: 'A disk-related error or failure message appears.',
        false: 'No disk errors appear in the transcript.',
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

/**
 * Classify one session. Returns `null` when the feature is unavailable or the call
 * fails — callers treat that strictly as "no postmortem", never as a verdict.
 *
 * `persist: false` (or a transient instance) produces the judgment without writing
 * it, so an operator can re-run the analysis without accumulating rows.
 */
export async function generatePostmortem(
  deps: Dependencies,
  instanceId: string,
  excerpt: TranscriptExcerpt,
  context: SessionContext,
  opts: { persist?: boolean; bufferTruncated?: boolean } = {},
): Promise<Postmortem | null> {
  if (!(await isJevAvailable(deps, 'postmortem'))) return null;
  if (excerpt.text.trim().length === 0) {
    log.debug({ instanceId }, 'empty transcript — nothing to classify');
    return null;
  }

  const result = await askJev(deps, {
    state: {
      session: {
        profileRef: context.profileRef,
        cpuKind: context.cpuKind,
        uptimeSeconds: context.uptimeSeconds,
        consoleBytesTotal: excerpt.totalBytes,
        nobodyWatching: context.headless,
        stopRequestedByOperator: context.operatorInitiated,
        transcriptStartMissing: opts.bufferTruncated === true,
        transcriptMiddleOmitted: excerpt.truncated,
      },
      transcript: excerpt.text,
      note:
        'The transcript is raw console output from a vintage 8-bit machine: a slow serial line, upper-case-heavy text, and no timestamps. Absence of output can mean the machine is busy, hung, or simply waiting at a prompt — use the session facts above to tell those apart rather than assuming.',
    },
    questions: buildQuestions(),
  });
  if (!result) return null;

  const choice = result.answers.outcome;
  if (!choice || choice.type !== 'choice') {
    log.debug({ instanceId }, 'no usable outcome in Jev reply');
    return null;
  }
  const outcomeAnswer = choice as JevChoiceAnswer;
  const outcome = POSTMORTEM_OUTCOMES[outcomeAnswer.choice] ? outcomeAnswer.choice : 'unclear';

  const findings: PostmortemFinding[] = [];
  for (const [id, label] of Object.entries(NOUL_LABELS)) {
    const answer = result.answers[id];
    if (answer && answer.type === 'noul') {
      findings.push({ id, label, probability: (answer as JevNoulAnswer).noul });
    }
  }

  // Transients ARE persisted. `snapshotInstance` does not guard on `transient`
  // either — it writes a row and image files for one — so the "no DB/splinter
  // residue" contract covers the lifecycle record (`machine_instances`) and splinter
  // scratch, not artifacts someone deliberately created. A postmortem keyed to a
  // dead instance resurrects nothing, and refusing to store it meant the
  // create-transient → run → destroy loop produced nothing an operator could read.
  const persist = opts.persist !== false;
  const postmortem: Postmortem = {
    id: randomUUID(),
    instanceId,
    profileRef: context.profileRef,
    outcome,
    outcomeDescription: POSTMORTEM_OUTCOMES[outcome],
    confidence: outcomeAnswer.confidence,
    probabilities: outcomeAnswer.probabilities,
    findings,
    model: result.model,
    transcriptBytes: excerpt.totalBytes,
    middleOmitted: excerpt.truncated,
    bootOutputMissing: opts.bufferTruncated === true,
    createdAt: new Date().toISOString(),
    persisted: persist,
  };

  if (persist) {
    await deps.database.insertInstancePostmortem({
      id: postmortem.id,
      instance_id: instanceId,
      profile_ref: postmortem.profileRef,
      outcome: postmortem.outcome,
      confidence: postmortem.confidence,
      probabilities: JSON.stringify(postmortem.probabilities),
      findings: JSON.stringify(postmortem.findings),
      model: postmortem.model,
      transcript_bytes: postmortem.transcriptBytes,
      truncated: postmortem.middleOmitted ? 1 : 0,
      boot_output_missing: postmortem.bootOutputMissing ? 1 : 0,
    });
  }

  log.debug(
    { instanceId, outcome, confidence: postmortem.confidence, persisted: persist },
    'session postmortem produced',
  );
  return postmortem;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function fromRecord(rec: {
  id: string;
  instance_id: string;
  profile_ref: string | null;
  outcome: string;
  confidence: number | null;
  probabilities: string | null;
  findings: string | null;
  model: string | null;
  transcript_bytes: number;
  truncated: number;
  boot_output_missing: number;
  created_at: string;
}): Postmortem {
  return {
    id: rec.id,
    instanceId: rec.instance_id,
    profileRef: rec.profile_ref,
    outcome: rec.outcome,
    outcomeDescription: POSTMORTEM_OUTCOMES[rec.outcome] ?? 'Unknown outcome.',
    confidence: rec.confidence ?? 0,
    probabilities: safeJson<Record<string, number>>(rec.probabilities) ?? {},
    findings: safeJson<PostmortemFinding[]>(rec.findings) ?? [],
    model: rec.model ?? 'unknown',
    transcriptBytes: rec.transcript_bytes,
    middleOmitted: rec.truncated === 1,
    bootOutputMissing: rec.boot_output_missing === 1,
    createdAt: rec.created_at,
    persisted: true,
  };
}

function safeJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** The latest stored postmortem for an instance. 404s when there is none, so the
 *  caller never confuses "not analysed" with "analysed and found nothing". */
export async function getLatestPostmortem(
  deps: Dependencies,
  instanceId: string,
): Promise<Postmortem> {
  const rec = await deps.database.getLatestInstancePostmortem(instanceId);
  if (!rec) {
    throw new ServiceError(`No session postmortem recorded for instance ${instanceId}`, 404);
  }
  return fromRecord(rec);
}

export async function listPostmortems(
  deps: Dependencies,
  instanceId: string,
): Promise<Postmortem[]> {
  return (await deps.database.listInstancePostmortems(instanceId)).map(fromRecord);
}
