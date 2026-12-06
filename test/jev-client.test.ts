/**
 * Jev client tests.
 *
 * The contract that matters most here is the *negative* one: a daemon with Jev
 * off, unconfigured, or unreachable must never make a call and must never throw.
 * Every response is mocked — no test may touch the network.
 */

import { Dependencies } from '../src/types';
import {
  askJev,
  isJevAvailable,
  getJevUsage,
  _resetJevUsage,
  JevQuestion,
} from '../src/services/jev-client';
import {
  JEV_PROFILE_ADVISOR_KEY,
  JEV_POSTMORTEM_KEY,
} from '../src/services/feature-flags';

/** Minimal deps: the client only touches `runtimeConfig` and `database`. */
function makeDeps(
  jev: Record<string, unknown> | undefined,
  settings: Record<string, string> = {},
): Dependencies {
  return {
    runtimeConfig: jev === undefined ? {} : { jev },
    database: {
      getSetting: async (key: string) => settings[key] ?? null,
      setSetting: async (key: string, value: string) => {
        settings[key] = value;
      },
    },
  } as unknown as Dependencies;
}

const QUESTIONS: Record<string, JevQuestion> = {
  probe: { type: 'noul', instructions: 'The machine has a console an operator can type at.' },
};

const ENABLED = { enabled: true, apiKey: 'k-test' };

describe('isJevAvailable', () => {
  test('false when the config section is absent', async () => {
    expect(await isJevAvailable(makeDeps(undefined), 'profileAdvisor')).toBe(false);
  });

  test('false when jev.enabled is not true, even with a key and the flag on', async () => {
    const deps = makeDeps({ enabled: false, apiKey: 'k' }, { [JEV_PROFILE_ADVISOR_KEY]: 'true' });
    expect(await isJevAvailable(deps, 'profileAdvisor')).toBe(false);
  });

  test('false when enabled but no apiKey', async () => {
    const deps = makeDeps({ enabled: true }, { [JEV_PROFILE_ADVISOR_KEY]: 'true' });
    expect(await isJevAvailable(deps, 'profileAdvisor')).toBe(false);
  });

  test('false when configured but the per-feature flag is off (the default)', async () => {
    expect(await isJevAvailable(makeDeps(ENABLED), 'profileAdvisor')).toBe(false);
    expect(await isJevAvailable(makeDeps(ENABLED), 'postmortem')).toBe(false);
  });

  test('flags are independent — one feature on does not enable the other', async () => {
    const deps = makeDeps(ENABLED, { [JEV_PROFILE_ADVISOR_KEY]: 'true' });
    expect(await isJevAvailable(deps, 'profileAdvisor')).toBe(true);
    expect(await isJevAvailable(deps, 'postmortem')).toBe(false);
  });

  test('true when config and the postmortem flag both agree', async () => {
    const deps = makeDeps(ENABLED, { [JEV_POSTMORTEM_KEY]: 'true' });
    expect(await isJevAvailable(deps, 'postmortem')).toBe(true);
  });
});

describe('askJev', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    _resetJevUsage();
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    (global as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  function mockJson(status: number, body: unknown): void {
    fetchMock.mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as Response);
  }

  test('does not call out when jev is not configured', async () => {
    expect(await askJev(makeDeps(undefined), { state: 'x', questions: QUESTIONS })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('does not call out when there are no questions', async () => {
    expect(await askJev(makeDeps(ENABLED), { state: 'x', questions: {} })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('posts state, model and questions with a bearer token', async () => {
    mockJson(200, {
      model: 'jev-1.13.0',
      answers: { probe: { type: 'noul', noul: 0.92 } },
      usage: { input_tokens: 10, output_tokens: 2 },
    });

    const result = await askJev(makeDeps(ENABLED), { state: { a: 1 }, questions: QUESTIONS });

    expect(result?.model).toBe('jev-1.13.0');
    expect(result?.answers.probe).toEqual({ type: 'noul', noul: 0.92 });
    expect(result?.usage).toEqual({ input_tokens: 10, output_tokens: 2 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer k-test');
    const sent = JSON.parse(init.body);
    expect(sent.state).toEqual({ a: 1 });
    expect(sent.model).toBe('jev-latest');
    expect(sent.questions.probe.type).toBe('noul');
  });

  test('honours endpointUrl and model overrides', async () => {
    mockJson(200, { model: 'm', answers: {}, usage: {} });
    await askJev(
      makeDeps({ ...ENABLED, endpointUrl: 'https://jev.example.test/v1/x', model: 'jev-pinned' }),
      { state: 's', questions: QUESTIONS },
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://jev.example.test/v1/x');
    expect(JSON.parse(init.body).model).toBe('jev-pinned');
  });

  test('parses choice and score answers, clamping confidence', async () => {
    mockJson(200, {
      model: 'm',
      answers: {
        outcome: {
          type: 'choice',
          choice: 'booted_cleanly',
          probabilities: { booted_cleanly: 0.9, unclear: 0.1 },
          confidence: 1.4,
        },
        readiness: {
          type: 'score',
          score: 1.43,
          legend: { '0': 'low', '1': 'mid', '2': 'high' },
          probabilities: { '1': 0.57, '2': 0.43 },
          confidence: 0.35,
        },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const result = await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });

    const outcome = result?.answers.outcome;
    expect(outcome).toMatchObject({ type: 'choice', choice: 'booted_cleanly', confidence: 1 });
    const readiness = result?.answers.readiness;
    expect(readiness).toMatchObject({ type: 'score', score: 1.43, confidence: 0.35 });
  });

  test('drops unrecognised answers instead of failing the batch', async () => {
    mockJson(200, {
      model: 'm',
      answers: {
        good: { type: 'noul', noul: 0.5 },
        bogus: { type: 'telepathy', vibes: 'high' },
        malformed: { type: 'noul', noul: 'yes' },
      },
      usage: {},
    });

    const result = await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });
    expect(Object.keys(result?.answers ?? {})).toEqual(['good']);
  });

  test('401 and 422 return null without retrying', async () => {
    for (const status of [401, 422]) {
      fetchMock.mockClear();
      mockJson(status, { error: 'nope' });
      expect(await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('429 is retried, then gives up with null', async () => {
    mockJson(429, {});
    expect(await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  test('529 retry that then succeeds returns the answer', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 529, json: async () => ({}) } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'm', answers: { probe: { type: 'noul', noul: 0.1 } }, usage: {} }),
      } as Response);

    const result = await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });
    expect(result?.answers.probe).toEqual({ type: 'noul', noul: 0.1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('the timeout is an overall deadline, not per attempt', async () => {
    // Sustained throttling with a per-attempt timeout would run to ~3x the budget,
    // and this call is awaited inside profile validation.
    mockJson(429, {});
    const deps = makeDeps({ ...ENABLED, timeoutMs: 1200 });

    const started = Date.now();
    expect(await askJev(deps, { state: 's', questions: QUESTIONS })).toBeNull();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1800);
  });

  test('token usage is accumulated so an operator can see what this costs', async () => {
    mockJson(200, {
      model: 'm',
      answers: { probe: { type: 'noul', noul: 0.5 } },
      usage: { input_tokens: 300, output_tokens: 20 },
    });

    await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });
    await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });

    const u = getJevUsage();
    expect(u.requests).toBe(2);
    expect(u.inputTokens).toBe(600);
    expect(u.outputTokens).toBe(40);
    expect(u.errors).toBe(0);
    expect(u.lastRequestAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('errors and the last status are counted, and retries count as requests', async () => {
    mockJson(429, {});
    await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS });

    const u = getJevUsage();
    expect(u.requests).toBe(3); // a retried call is 3 billable round trips
    expect(u.errors).toBe(1);
    expect(u.lastStatus).toBe(429);
  });

  test('no call means no counted request', async () => {
    await askJev(makeDeps(undefined), { state: 's', questions: QUESTIONS });
    expect(getJevUsage().requests).toBe(0);
  });

  test('network rejection returns null and never throws', async () => {
    fetchMock.mockRejectedValue(new Error('ENOTFOUND jev.invalid'));
    await expect(askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS })).resolves.toBeNull();
  });

  test('a body with no answers object returns null', async () => {
    mockJson(200, { model: 'm', usage: {} });
    expect(await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS })).toBeNull();
  });

  test('invalid JSON returns null', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('Unexpected token');
      },
    } as unknown as Response);
    expect(await askJev(makeDeps(ENABLED), { state: 's', questions: QUESTIONS })).toBeNull();
  });

  test('aborts on timeout and returns null', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const deps = makeDeps({ ...ENABLED, timeoutMs: 1000 });
    await expect(askJev(deps, { state: 's', questions: QUESTIONS })).resolves.toBeNull();
  });
});
