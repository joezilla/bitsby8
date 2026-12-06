/**
 * TypeSafe "Jev" System One client — the single outbound seam for advisory AI.
 *
 * Jev is not a text generator. One POST carries application state plus a set of
 * independent *questions*, and the reply is typed judgments with calibrated
 * probabilities (`noul` / `choice` / `score`). Code keeps the workflow and every
 * deterministic rule; the model only supplies semantic judgment where ordinary
 * code structurally cannot compute the answer.
 *
 * Deliberately hand-rolled over `fetch` rather than using `@typesafe-ai/sdk`:
 * this backend is CommonJS, the SDK is ESM-first, and the API surface is a single
 * endpoint. The shape here mirrors `release-check.ts` — the project's existing
 * optional-outbound-call precedent — on purpose:
 *
 *   - `AbortController` timeout, cleared in `finally`;
 *   - every failure path returns `null` instead of throwing, so a Jev outage can
 *     never fail, block, or slow an operator action;
 *   - callers gate on `isJevAvailable()` BEFORE building state, so a daemon with
 *     Jev disabled (the default) does no work and opens no sockets at all.
 *
 * `null` from `askJev` always means "no judgment available" — never "the answer
 * was no". Callers must treat it as absence of advice.
 */

import { Dependencies } from '../types';
import { createLogger } from '../logger';
import { getJevProfileAdvisor, getJevPostmortem } from './feature-flags';

const log = createLogger('jev');

/** The full POST target. `jev.endpointUrl` overrides it verbatim — no path is
 *  appended, which is why the config key isn't called `baseUrl`. */
const DEFAULT_ENDPOINT_URL = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_MODEL = 'jev-latest';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Retries apply only to 429/529 (rate limit / overloaded). */
const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 250;

// ---------------------------------------------------------------------------
// Question + answer shapes (mirror the documented HTTP contract)
// ---------------------------------------------------------------------------

/** A yes/no proposition. The answer is the probability of *yes*; there is no
 *  separate confidence, so ~0.5 means genuinely split, NOT "medium intensity". */
export interface JevNoulQuestion {
  type: 'noul';
  instructions: string | Record<string, unknown>;
  criteria?: { true: string; false: string };
}

/** Pick exactly one of a defined set. `criteria` maps option name → description
 *  (null for self-explanatory options). Max 255 options per the API. */
export interface JevChoiceQuestion {
  type: 'choice';
  instructions: string | Record<string, unknown>;
  criteria: Record<string, string | null>;
}

/** Position on an ordered scale. `criteria` is an ORDERED array of 2–10 concrete
 *  level descriptions, low end first. Describe situations, never numeric grades. */
export interface JevScoreQuestion {
  type: 'score';
  instructions: string | Record<string, unknown>;
  criteria: Array<string | Record<string, unknown>>;
}

export type JevQuestion = JevNoulQuestion | JevChoiceQuestion | JevScoreQuestion;

export interface JevNoulAnswer {
  type: 'noul';
  noul: number;
}

export interface JevChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface JevScoreAnswer {
  type: 'score';
  score: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
  confidence: number;
}

export type JevAnswer = JevNoulAnswer | JevChoiceAnswer | JevScoreAnswer;

export interface JevUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface JevResult {
  model: string;
  answers: Record<string, JevAnswer>;
  usage: JevUsage;
}

export interface JevRequest {
  /** Text, or named JSON fields when the judgment spans several parts. Must be
   *  text-only — the API accepts no binary. */
  state: unknown;
  /** Independent questions evaluated in parallel against the same state. Ids are
   *  for OUR code only and are not sent to the model, so every question must
   *  carry its full meaning in `instructions`. */
  questions: Record<string, JevQuestion>;
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

export type JevFeature = 'profileAdvisor' | 'postmortem';

/**
 * True only when BOTH gate layers agree: the config file permits outbound calls
 * and carries a credential (install-time, restart-required), and this feature's
 * live DB flag is on. Call this before doing any work — it is the whole reason a
 * disabled install pays nothing.
 */
export async function isJevAvailable(deps: Dependencies, feature: JevFeature): Promise<boolean> {
  const jev = deps.runtimeConfig?.jev;
  if (jev?.enabled !== true) return false;
  if (!jev.apiKey) return false;
  return feature === 'profileAdvisor'
    ? getJevProfileAdvisor(deps.database)
    : getJevPostmortem(deps.database);
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

/**
 * Process-lifetime counters for everything that crosses this seam.
 *
 * These exist because the operator is paying. Two toggles in the UI can start
 * billing, and without a visible count there is no way to answer "what did this
 * cost me?" or to notice a runaway — an agent looping machines can make hundreds
 * of calls with nothing on screen to show it. In-memory and reset by a restart:
 * this is a spend signal, not an audit log.
 */
export interface JevUsageStats {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  /** Calls that produced no judgment (non-2xx, timeout, unparseable). */
  errors: number;
  /** Last non-2xx status seen, so a misconfiguration is visible in the UI. */
  lastStatus: number | null;
  lastRequestAt: string | null;
}

const usage: JevUsageStats = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  errors: 0,
  lastStatus: null,
  lastRequestAt: null,
};

export function getJevUsage(): JevUsageStats {
  return { ...usage };
}

/** Reset the counters. Only used by tests. */
export function _resetJevUsage(): void {
  usage.requests = 0;
  usage.inputTokens = 0;
  usage.outputTokens = 0;
  usage.errors = 0;
  usage.lastStatus = null;
  usage.lastRequestAt = null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask Jev one batch of questions. Returns `null` on ANY failure — unavailable,
 * network error, timeout, non-2xx, or a body we can't trust.
 *
 * Callers are expected to have already checked `isJevAvailable`; the config guard
 * is repeated here so a missing check can never turn into an unauthenticated call.
 */
export async function askJev(deps: Dependencies, req: JevRequest): Promise<JevResult | null> {
  const jev = deps.runtimeConfig?.jev;
  if (jev?.enabled !== true || !jev.apiKey) return null;
  if (Object.keys(req.questions).length === 0) return null;

  const url = jev.endpointUrl ?? DEFAULT_ENDPOINT_URL;
  const timeoutMs = jev.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const body = JSON.stringify({
    state: req.state,
    model: jev.model ?? DEFAULT_MODEL,
    questions: req.questions,
  });

  // `timeoutMs` is an OVERALL DEADLINE, not a per-attempt timeout. A per-attempt
  // timeout plus backoff would let sustained 429/529 run to 3x the configured
  // budget, and this call is awaited in-band inside profile validation — so a
  // throttled upstream would stall an operator's edit for half a minute.
  const deadline = Date.now() + timeoutMs;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      log.debug({ attempt }, 'Jev deadline exhausted before attempt');
      return null;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remaining);
    try {
      // Counted per attempt, not per call: a retried request is a second billable
      // round trip, and hiding that would defeat the point of the counter.
      usage.requests++;
      usage.lastRequestAt = new Date().toISOString();
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jev.apiKey}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: controller.signal,
      });

      // 429 rate-limited / 529 overloaded are the only retryable statuses.
      if (res.status === 429 || res.status === 529) {
        const backoff = BASE_BACKOFF_MS * 2 ** attempt + Math.floor(Math.random() * 100);
        // Only back off if the wait AND a plausible retry still fit in the budget;
        // otherwise sleeping just burns the caller's deadline to no purpose.
        if (attempt < MAX_RETRIES && Date.now() + backoff < deadline) {
          log.debug({ status: res.status, attempt, backoff }, 'Jev throttled; backing off');
          await sleep(backoff);
          continue;
        }
        log.debug({ status: res.status }, 'Jev still throttled after retries; giving up');
        usage.errors++;
        usage.lastStatus = res.status;
        return null;
      }

      if (!res.ok) {
        // 401 (bad key) and 422 (malformed questions) are our bug or our
        // misconfiguration — surface once at warn so it's diagnosable, but never
        // retry and never propagate.
        if (res.status === 401 || res.status === 422 || res.status === 404) {
          // 404 almost always means a mis-set `jev.endpointUrl` (it is the full
          // endpoint, not a base). Without a warn here the whole feature looks
          // merely inert, with nothing above debug to explain why.
          log.warn(
            { status: res.status, url },
            'Jev rejected the request — check jev.apiKey, jev.endpointUrl, and question shapes',
          );
        } else {
          log.debug({ status: res.status }, 'Jev request failed');
        }
        usage.errors++;
        usage.lastStatus = res.status;
        return null;
      }

      const parsed = parseResult(await res.json());
      if (!parsed) {
        log.debug('Jev returned an unrecognised body');
        usage.errors++;
        return null;
      }
      usage.inputTokens += parsed.usage.input_tokens;
      usage.outputTokens += parsed.usage.output_tokens;
      log.debug(
        {
          model: parsed.model,
          questions: Object.keys(req.questions).length,
          inputTokens: parsed.usage.input_tokens,
          outputTokens: parsed.usage.output_tokens,
        },
        'Jev judgments received',
      );
      return parsed;
    } catch (err) {
      // Abort (timeout), DNS/connection failure, or invalid JSON. Silent by
      // design: an unreachable advisory service is not an operator problem.
      log.debug({ err: (err as Error)?.message }, 'Jev request errored');
      usage.errors++;
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Defensive parsing — we never trust a remote body's shape
// ---------------------------------------------------------------------------

function parseResult(raw: unknown): JevResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!r.answers || typeof r.answers !== 'object') return null;

  const answers: Record<string, JevAnswer> = {};
  for (const [id, value] of Object.entries(r.answers as Record<string, unknown>)) {
    const answer = parseAnswer(value);
    if (answer) answers[id] = answer;
  }

  const usage = (r.usage ?? {}) as Record<string, unknown>;
  return {
    model: typeof r.model === 'string' ? r.model : 'unknown',
    answers,
    usage: {
      input_tokens: num(usage.input_tokens) ?? 0,
      output_tokens: num(usage.output_tokens) ?? 0,
    },
  };
}

function parseAnswer(value: unknown): JevAnswer | null {
  if (!value || typeof value !== 'object') return null;
  const a = value as Record<string, unknown>;

  if (a.type === 'noul') {
    const noul = num(a.noul);
    return noul === null ? null : { type: 'noul', noul: clamp01(noul) };
  }
  if (a.type === 'choice') {
    if (typeof a.choice !== 'string') return null;
    return {
      type: 'choice',
      choice: a.choice,
      probabilities: numberMap(a.probabilities),
      confidence: clamp01(num(a.confidence) ?? 0),
    };
  }
  if (a.type === 'score') {
    const score = num(a.score);
    if (score === null) return null;
    return {
      type: 'score',
      score,
      legend: stringMap(a.legend),
      probabilities: numberMap(a.probabilities),
      confidence: clamp01(num(a.confidence) ?? 0),
    };
  }
  return null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

function numberMap(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (v && typeof v === 'object') {
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
      const n = num(raw);
      if (n !== null) out[k] = n;
    }
  }
  return out;
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object') {
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
      if (typeof raw === 'string') out[k] = raw;
    }
  }
  return out;
}
