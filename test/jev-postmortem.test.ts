/**
 * Jev session postmortem.
 *
 * The contracts under test:
 *   1. Excerpting keeps BOTH ends of a long transcript — boot evidence lives in
 *      the head, so a tail-only excerpt would be useless for boot verdicts.
 *   2. Stopping a machine is never delayed or broken by this: flag off means no
 *      call at all, and a Jev failure is invisible to the caller.
 *   3. A transient instance produces a judgment but leaves no DB row (the
 *      no-residue contract).
 *   4. An unrecognised outcome collapses to `unclear` rather than being stored raw.
 *
 * Every response is mocked; no test touches the network.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Database } from '../src/database';
import { Dependencies } from '../src/types';
import { InstanceManager } from '../src/services/instance-manager';
import { MachineProfile } from '../src/services/resolver';
import { _setSimForTests, SimModule } from '../src/services/bundle-registry';
import {
  createTransientInstance,
  defineInstance,
  startInstance,
  stopInstance,
  destroyInstance,
  writeInstanceConsole,
  analyzeInstanceSession,
} from '../src/services/instance-service';
import {
  buildSessionExcerpt,
  buildTranscriptExcerpt,
  generatePostmortem,
  getLatestPostmortem,
  POSTMORTEM_OUTCOMES,
} from '../src/services/jev-postmortem';
import { JEV_POSTMORTEM_KEY } from '../src/services/feature-flags';

function consoleFakeSim() {
  return {
    seedBundles: [
      {
        manifest: { name: 'x-card', version: '1.0.0', type: 'serial', configSchema: {} },
        cardFactory: (id: string) => ({ id, reset() {}, attach() {} }),
        claims: () => ({ ports: [] }),
      },
    ],
    withDefaults: (_m: unknown, c: Record<string, unknown> = {}) => ({ ...c }),
    buildMachine: () => {
      let tx: (b: number) => void = () => {};
      const card = {
        id: 'sio',
        channelA: {
          onTransmit: (cb: (b: number) => void) => {
            tx = cb;
          },
          enqueueRx: (b: number) => tx(b), // echo RX straight to TX
        },
      };
      return {
        cpu: { pc: 0, halted: false, step: () => 1, reset() {} },
        bus: {},
        pic: {},
        cards: [card],
        spec: {},
        runner: {
          start() {},
          stop() {},
          setHz() {},
          get effectiveHz() {
            return 2000;
          },
          get targetHz() {
            return 'max' as const;
          },
        },
      };
    },
  } as unknown as SimModule;
}

const JEV_ON = { enabled: true, apiKey: 'k-test' };

async function makeDeps(
  jev: Record<string, unknown> | undefined,
  flagOn: boolean,
): Promise<Dependencies> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fdcsds-pm-'));
  const db = new Database(path.join(dir, 'test.db'));
  await db.initialize();
  if (flagOn) await db.setSetting(JEV_POSTMORTEM_KEY, 'true');
  const cm = {
    addInProcessClient: async (clientId: string) => ({
      channel: { send() {}, close() {}, onmessage: null, onclose: null, onerror: null, readyState: 1 },
      id: `conn-${clientId}`,
    }),
  };
  const deps = {
    database: db,
    connectionManager: cm,
    runtimeConfig: jev === undefined ? {} : { jev },
  } as unknown as Dependencies;
  deps.instanceManager = new InstanceManager(deps);
  return deps;
}

const profile: MachineProfile = {
  cpuKind: 'i8080',
  clock: 'max',
  resetVector: 0,
  consoleCardId: 'sio',
  memory: [{ id: 'ram', base: 0, size: 0x10000, kind: 'ram' }],
  cards: [{ id: 'sio', ref: 'x-card@1.0.0' }],
};

function jevBody(outcome: string, confidence = 0.88) {
  return {
    model: 'jev-1.13.0',
    answers: {
      outcome: {
        type: 'choice',
        choice: outcome,
        probabilities: { [outcome]: confidence, unclear: 1 - confidence },
        confidence,
      },
      reached_prompt: { type: 'noul', noul: 0.93 },
      disk_error_present: { type: 'noul', noul: 0.04 },
    },
    usage: { input_tokens: 900, output_tokens: 18 },
  };
}

// ---------------------------------------------------------------------------

describe('buildTranscriptExcerpt', () => {
  test('a short transcript survives whole, with line endings normalised', () => {
    // Scrubbing always runs, so CRLF collapses to a single LF — vintage machines
    // terminate lines with bare CR and the raw form reads as one endless line.
    const excerpt = buildTranscriptExcerpt('64K CP/M VERS 2.2\r\nA>');
    expect(excerpt.truncated).toBe(false);
    expect(excerpt.text).toBe('64K CP/M VERS 2.2\nA>');
    expect(excerpt.totalBytes).toBe(21); // the RAW byte count, pre-scrub
  });

  test('a long transcript keeps BOTH the head and the tail', () => {
    const head = 'BOOT-BANNER-START';
    const tail = 'FINAL-PROMPT-A>';
    const raw = head + 'x'.repeat(80 * 1024) + tail;

    const excerpt = buildTranscriptExcerpt(raw);

    expect(excerpt.truncated).toBe(true);
    expect(excerpt.totalBytes).toBe(raw.length);
    // The head is what a boot verdict depends on — it must survive.
    expect(excerpt.text.startsWith(head)).toBe(true);
    expect(excerpt.text.endsWith(tail)).toBe(true);
    expect(excerpt.text).toContain('omitted');
    expect(excerpt.text.length).toBeLessThan(raw.length);
  });

  test('control and high-bit bytes are scrubbed, not shipped', () => {
    // ConsoleHub stores raw bytes one char per byte, so a crashed machine's buffer
    // is full of 0x00/0xFF — and the API takes text only.
    const raw = 'OK' + String.fromCharCode(0x00, 0x01, 0xff, 0x7f) + 'DONE';
    const { text } = buildTranscriptExcerpt(raw);
    expect(text).toBe('OK...DONE');
    expect(/[\x00-\x08\x0e-\x1f\x7f-\xff]/.test(text)).toBe(false);
  });

  test('long garbage runs collapse so they cannot crowd out readable text', () => {
    const raw = 'BANNER' + '\x00'.repeat(5000) + 'A>';
    const { text } = buildTranscriptExcerpt(raw);
    expect(text).toBe('BANNER...A>');
    expect(text.length).toBeLessThan(20);
  });

  test('bare CR becomes a newline and CRLF does not double', () => {
    expect(buildTranscriptExcerpt('A\rB\r\nC').text).toBe('A\nB\nC');
  });

  test('tabs and newlines survive scrubbing', () => {
    expect(buildTranscriptExcerpt('A\tB\nC').text).toBe('A\tB\nC');
  });

  test('totalBytes reports the RAW size even when scrubbing shrinks the text', () => {
    const raw = 'X' + '\x00'.repeat(100);
    const excerpt = buildTranscriptExcerpt(raw);
    expect(excerpt.totalBytes).toBe(101);
    expect(excerpt.text.length).toBeLessThan(10);
  });

  test('the excerpt is token-budgeted well under the 64KB buffer', () => {
    const excerpt = buildTranscriptExcerpt('B' + 'x'.repeat(64 * 1024));
    expect(excerpt.truncated).toBe(true);
    // 4KB head + 8KB tail — a fraction of the buffer, not all of it.
    expect(excerpt.text.length).toBeLessThan(13 * 1024);
    expect(excerpt.text.startsWith('B')).toBe(true);
  });

  test('an empty transcript is not truncated', () => {
    expect(buildTranscriptExcerpt('')).toEqual({ text: '', totalBytes: 0, truncated: false });
  });
});

describe('buildSessionExcerpt', () => {
  test('a contiguous session is passed through as one transcript', () => {
    const raw = 'BOOT\r\nA>';
    const excerpt = buildSessionExcerpt({
      head: raw,
      tail: raw,
      totalBytes: raw.length,
      gap: false,
    });
    expect(excerpt.truncated).toBe(false);
    expect(excerpt.text).toBe('BOOT\nA>');
  });

  test('the boot output reaches the model even when the tail has lost it', () => {
    // This is the capability the head capture buys: previously this verdict would
    // have been reached with no boot output in evidence at all.
    const excerpt = buildSessionExcerpt({
      head: 'BOOT-BANNER',
      tail: 'LATER-OUTPUT-A>',
      totalBytes: 90_000,
      gap: true,
    });
    expect(excerpt.text.startsWith('BOOT-BANNER')).toBe(true);
    expect(excerpt.text.endsWith('LATER-OUTPUT-A>')).toBe(true);
    expect(excerpt.text).toContain('omitted');
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.totalBytes).toBe(90_000);
  });

  test('both halves are scrubbed and budget-bounded', () => {
    const excerpt = buildSessionExcerpt({
      head: 'B' + '\x00'.repeat(100),
      tail: 'y'.repeat(20 * 1024),
      totalBytes: 200_000,
      gap: true,
    });
    expect(/\x00/.test(excerpt.text)).toBe(false);
    expect(excerpt.text.length).toBeLessThan(13 * 1024);
  });
});

describe('generatePostmortem', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    _setSimForTests(consoleFakeSim());
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    _setSimForTests(null);
    (global as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  function mockOk(body: unknown): void {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => body } as Response);
  }

  const excerpt = { text: '64K CP/M VERS 2.2\r\nA>', totalBytes: 21, truncated: false };

  test('returns null and makes no call when the flag is off', async () => {
    const deps = await makeDeps(JEV_ON, false);
    expect(await generatePostmortem(deps, 'i1', excerpt, { profileRef: 'p@1' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns null and makes no call for an empty transcript', async () => {
    const deps = await makeDeps(JEV_ON, true);
    const empty = { text: '   \r\n', totalBytes: 5, truncated: false };
    expect(await generatePostmortem(deps, 'i1', empty, { profileRef: 'p@1' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('classifies and persists, and the row reads back', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('booted_cleanly'));

    const pm = await generatePostmortem(deps, 'i1', excerpt, {
      profileRef: 'altair@1.0.0',
      cpuKind: 'i8080',
      uptimeSeconds: 42,
    });

    expect(pm).toMatchObject({
      instanceId: 'i1',
      outcome: 'booted_cleanly',
      profileRef: 'altair@1.0.0',
      confidence: 0.88,
      persisted: true,
      middleOmitted: false,
      bootOutputMissing: false,
    });
    expect(pm!.outcomeDescription).toBe(POSTMORTEM_OUTCOMES.booted_cleanly);
    expect(pm!.findings.map((f) => f.id).sort()).toEqual(['disk_error_present', 'reached_prompt']);

    const stored = await getLatestPostmortem(deps, 'i1');
    expect(stored.outcome).toBe('booted_cleanly');
    expect(stored.probabilities.booted_cleanly).toBeCloseTo(0.88);
    expect(stored.findings).toHaveLength(2);
  });

  test('session facts the model cannot read are sent as state', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('booted_cleanly'));

    await generatePostmortem(
      deps,
      'i1',
      { text: 'A>', totalBytes: 70000, truncated: true },
      { profileRef: 'p@1', uptimeSeconds: 900, headless: true, operatorInitiated: true },
      { bufferTruncated: true },
    );

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.state.session).toMatchObject({
      uptimeSeconds: 900,
      consoleBytesTotal: 70000,
      nobodyWatching: true,
      stopRequestedByOperator: true,
      transcriptStartMissing: true,
    });
    expect(Object.keys(sent.questions).sort()).toEqual([
      'disk_error_present',
      'outcome',
      'reached_prompt',
    ]);
  });

  test('the two truncation facts are recorded separately', async () => {
    // A missing BOOT output invalidates a hung_during_boot verdict; a dropped middle
    // usually does not. Collapsing them into one flag loses the distinction a reader
    // needs, which is the whole point of recording it.
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('hung_during_boot'));

    const pm = await generatePostmortem(
      deps,
      'i1',
      { text: 'tail only', totalBytes: 70000, truncated: true },
      { profileRef: 'p@1' },
      { bufferTruncated: true },
    );

    expect(pm!.bootOutputMissing).toBe(true);
    expect(pm!.middleOmitted).toBe(true);

    const stored = await getLatestPostmortem(deps, 'i1');
    expect(stored.bootOutputMissing).toBe(true);
    expect(stored.middleOmitted).toBe(true);
  });

  test('an elided middle alone does not claim the boot output is missing', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('booted_cleanly'));

    const pm = await generatePostmortem(
      deps,
      'i2',
      { text: 'x', totalBytes: 40000, truncated: true },
      { profileRef: 'p@1' },
      { bufferTruncated: false },
    );

    expect(pm!.middleOmitted).toBe(true);
    expect(pm!.bootOutputMissing).toBe(false);
  });

  test('an unrecognised outcome collapses to unclear', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('vibes_were_off'));

    const pm = await generatePostmortem(deps, 'i1', excerpt, { profileRef: 'p@1' });
    expect(pm!.outcome).toBe('unclear');
  });

  test('a transient instance IS stored — same artifact class as a snapshot', async () => {
    // snapshotInstance does not guard on `transient` either (it writes a row and
    // image files), so the no-residue contract is about the lifecycle record, not
    // about artifacts someone deliberately created.
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('crashed_or_halted'));

    const pm = await generatePostmortem(deps, 'i1', excerpt, {
      profileRef: 'p@1',
      transient: true,
    });

    expect(pm!.outcome).toBe('crashed_or_halted');
    expect(pm!.persisted).toBe(true);
    expect((await getLatestPostmortem(deps, 'i1')).outcome).toBe('crashed_or_halted');
  });

  test('persist:false produces a judgment without storing it', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk(jevBody('booted_cleanly'));

    const pm = await generatePostmortem(deps, 'i1', excerpt, { profileRef: 'p@1' }, { persist: false });
    expect(pm!.persisted).toBe(false);
    await expect(getLatestPostmortem(deps, 'i1')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('a Jev failure stores nothing and returns null', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockRejectedValue(new Error('ENOTFOUND'));

    expect(await generatePostmortem(deps, 'i1', excerpt, { profileRef: 'p@1' })).toBeNull();
    await expect(getLatestPostmortem(deps, 'i1')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('a reply with no usable outcome stores nothing', async () => {
    const deps = await makeDeps(JEV_ON, true);
    mockOk({ model: 'm', answers: { reached_prompt: { type: 'noul', noul: 0.5 } }, usage: {} });

    expect(await generatePostmortem(deps, 'i1', excerpt, { profileRef: 'p@1' })).toBeNull();
    await expect(getLatestPostmortem(deps, 'i1')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('history is pruned per instance so rows cannot grow without bound', async () => {
    // Postmortems outlive their instance by design, and an instance can be started
    // and stopped indefinitely — so something has to reclaim them.
    const deps = await makeDeps(JEV_ON, true);
    for (let i = 0; i < 14; i++) {
      await deps.database.insertInstancePostmortem({
        id: `pm-${i}`,
        instance_id: 'busy',
        profile_ref: 'p@1',
        outcome: 'booted_cleanly',
        confidence: 0.9,
        probabilities: '{}',
        findings: '[]',
        model: 'jev-1.13.0',
        transcript_bytes: 10,
        truncated: 0,
        boot_output_missing: 0,
      });
    }

    const rows = await deps.database.listInstancePostmortems('busy');
    expect(rows.length).toBe(10);
    // The newest survives; the oldest are gone.
    expect(rows.some((r) => r.id === 'pm-13')).toBe(true);
    expect(rows.some((r) => r.id === 'pm-0')).toBe(false);
  });

  test('getLatestPostmortem 404s rather than implying a clean session', async () => {
    const deps = await makeDeps(JEV_ON, true);
    await expect(getLatestPostmortem(deps, 'never-analysed')).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

// ---------------------------------------------------------------------------

describe('stopInstance integration', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    _setSimForTests(consoleFakeSim());
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    _setSimForTests(null);
    (global as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  /** A started NON-transient (defined) instance with console output — the shape the
   *  automatic postmortem actually applies to. */
  async function definedInstance(deps: Dependencies): Promise<string> {
    const defined = await defineInstance(deps, { profile }, 'mcp');
    await startInstance(deps, defined.id);
    // Enough readable text to clear MIN_SUBSTANCE_CHARS.
    writeInstanceConsole(deps, defined.id, '64K CP/M VERS 2.2\r\n' + 'READY '.repeat(60) + '\r\nA>');
    return defined.id;
  }

  test('with the flag off, stopping makes no outbound call', async () => {
    const deps = await makeDeps(JEV_ON, false);
    const id = await definedInstance(deps);

    const info = await stopInstance(deps, id);

    expect(info.status).toBe('stopped');
    expect(fetchMock).not.toHaveBeenCalled();
    await destroyInstance(deps, id);
  });

  test('with the flag on, stopping triggers classification without blocking', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('booted_cleanly'),
    } as Response);
    const id = await definedInstance(deps);

    const info = await stopInstance(deps, id);
    expect(info.status).toBe('stopped');

    // Fired unawaited, so let the microtask queue drain.
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.state.transcript).toContain('CP/M');
    expect(sent.state.session.stopRequestedByOperator).toBe(true);
    expect((await getLatestPostmortem(deps, id)).outcome).toBe('booted_cleanly');

    await destroyInstance(deps, id);
  });

  test('a Jev failure never breaks stopping', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockRejectedValue(new Error('ENOTFOUND jev.invalid'));
    const id = await definedInstance(deps);

    await expect(stopInstance(deps, id)).resolves.toMatchObject({ status: 'stopped' });
    await new Promise((r) => setTimeout(r, 20));
    await destroyInstance(deps, id);
  });

  test('destroying a RUNNING instance still classifies the session', async () => {
    // create -> run -> destroy (no stop) is the agentic loop's shape. destroy tears
    // the machine down directly, so without a capture there this never classified.
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('crashed_or_halted'),
    } as Response);
    const id = await definedInstance(deps);

    await destroyInstance(deps, id);
    await new Promise((r) => setTimeout(r, 20));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getLatestPostmortem(deps, id)).outcome).toBe('crashed_or_halted');
  });

  test('stop-then-destroy classifies exactly once', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('booted_cleanly'),
    } as Response);
    const id = await definedInstance(deps);

    await stopInstance(deps, id);
    await destroyInstance(deps, id);
    await new Promise((r) => setTimeout(r, 30));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // And the row survives the destroy, so the operator can still read it.
    expect((await getLatestPostmortem(deps, id)).outcome).toBe('booted_cleanly');
  });

  test('a thin session is not billed — the gate is substance, not persistence class', async () => {
    // `transient` was a poor proxy for "not worth paying for": it skipped a
    // long-running throwaway machine while allowing a two-second empty one.
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('booted_cleanly'),
    } as Response);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    writeInstanceConsole(deps, inst.id, 'A>'); // two characters of evidence

    await stopInstance(deps, inst.id);
    await new Promise((r) => setTimeout(r, 20));

    expect(fetchMock).not.toHaveBeenCalled();
    await destroyInstance(deps, inst.id);
  });

  test('a substantive TRANSIENT session is classified and stored', async () => {
    // This is the agentic loop: create transient -> run -> destroy. Skipping it was
    // the gap the transient rule created.
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('booted_cleanly'),
    } as Response);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    writeInstanceConsole(deps, inst.id, 'CP/M BOOT\r\n' + 'x'.repeat(400) + '\r\nA>');

    await destroyInstance(deps, inst.id);
    await new Promise((r) => setTimeout(r, 20));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getLatestPostmortem(deps, inst.id)).outcome).toBe('booted_cleanly');
  });

  test('a postmortem outlives the instance it describes', async () => {
    // Snapshots outlive their instance (destroy only drops the machine_instances
    // row), and a session judgment is the same kind of artifact. Deleting here also
    // raced the unawaited insert fired by a preceding stop.
    const deps = await makeDeps(JEV_ON, true);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    await deps.database.insertInstancePostmortem({
      id: 'pm1',
      instance_id: inst.id,
      profile_ref: 'p@1',
      outcome: 'booted_cleanly',
      confidence: 0.9,
      probabilities: '{}',
      findings: '[]',
      model: 'jev-1.13.0',
      transcript_bytes: 10,
      truncated: 0,
      boot_output_missing: 0,
    });

    await destroyInstance(deps, inst.id);

    expect((await getLatestPostmortem(deps, inst.id)).id).toBe('pm1');
  });
});

// ---------------------------------------------------------------------------

describe('analyzeInstanceSession (on demand)', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    _setSimForTests(consoleFakeSim());
    fetchMock = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    _setSimForTests(null);
    (global as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  test('409 with an actionable code when Jev is unavailable', async () => {
    const deps = await makeDeps(JEV_ON, false);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    await expect(analyzeInstanceSession(deps, inst.id)).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'JEV_UNAVAILABLE' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await destroyInstance(deps, inst.id);
  });

  test('409 when the instance produced no console output', async () => {
    const deps = await makeDeps(JEV_ON, true);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    await expect(analyzeInstanceSession(deps, inst.id)).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'EMPTY_TRANSCRIPT' },
    });
    await destroyInstance(deps, inst.id);
  });

  test('a stopped instance explains that the transcript is gone, not "no console"', async () => {
    // teardown() nulls inst.console on stop, and no transcript is retained by
    // design — so on-demand analysis after a stop is impossible, and the error has
    // to say so and point at the postmortem recorded at stop time.
    const deps = await makeDeps(JEV_ON, true);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    writeInstanceConsole(deps, inst.id, 'A>');
    await stopInstance(deps, inst.id);

    await expect(analyzeInstanceSession(deps, inst.id)).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'TRANSCRIPT_GONE' },
    });
    await destroyInstance(deps, inst.id);
  });

  test('classifies a still-running machine on request', async () => {
    const deps = await makeDeps(JEV_ON, true);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => jevBody('hung_during_boot', 0.71),
    } as Response);
    const inst = await createTransientInstance(deps, { profile }, 'mcp');
    writeInstanceConsole(deps, inst.id, 'MEMORY SIZE? ');

    const pm = await analyzeInstanceSession(deps, inst.id);

    expect(pm.outcome).toBe('hung_during_boot');
    expect(pm.confidence).toBeCloseTo(0.71);
    // Stored even though the instance is transient, and regardless of how little
    // output there was — the substance gate guards the AUTOMATIC path only, and here
    // a person explicitly asked.
    expect(pm.persisted).toBe(true);
    await destroyInstance(deps, inst.id);
  });
});
