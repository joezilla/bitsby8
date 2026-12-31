<script lang="ts">
  import { pageVisible } from '$lib/stores/pageVisible';
  import { api } from '$lib/services/api';
  import { showToast } from '$lib/stores/toast';
  import { route, navigate } from '$lib/stores/route';
  import type { InstanceStatus, ClientBay, InstancePostmortem } from '$lib/types/api';
  import PageHeader from '$lib/components/shared/PageHeader.svelte';
  import Button from '$lib/components/shared/Button.svelte';
  import Icon from '$lib/components/shared/Icon.svelte';
  import StatusBadge from '$lib/components/shared/StatusBadge.svelte';
  import EmptyState from '$lib/components/shared/EmptyState.svelte';
  import Sparkline from '$lib/components/machines/Sparkline.svelte';
  import InstanceConsole from '$lib/components/machines/InstanceConsole.svelte';
  import SnapshotsModal from '$lib/components/machines/SnapshotsModal.svelte';
  import TagFromMachineModal from '$lib/components/disks/TagFromMachineModal.svelte';
  import MonitorPanel from '$lib/components/machines/MonitorPanel.svelte';
  import RunView from '$lib/components/machines/RunView.svelte';

  interface Props {
    onNavigate?: (page: 'terminal' | 'clients' | 'profiles' | 'disks') => void;
  }
  let { onNavigate }: Props = $props();

  // Cross-page deep-links (W1): jump to a profile's editor or a disk's library
  // entry, carrying the focus intent through the matching pending* store.
  const isLinkableProfile = (ref: string): boolean => !!ref && ref !== 'inline';
  function goProfile(ref: string): void {
    if (!isLinkableProfile(ref)) return;
    // Emit the canonical bare profile id — 'preset:' is an instance-ref detail,
    // not part of the profile's identity, and should not appear in a shared URL.
    const id = ref.startsWith('preset:') ? ref.slice('preset:'.length) : ref;
    navigate({ page: 'profiles', detail: id });
  }
  // A mounted disk in a machine context is something you operate (swap/eject),
  // so its name links to the owning client's drive bays on the Clients page —
  // where those controls live — not to the read-only library entry.
  function manageClientDrives(clientId: string): void {
    navigate({ page: 'clients', params: { focus: clientId } });
  }

  let instances = $state<InstanceStatus[]>([]);
  let clients = $state<ClientBay[]>([]);
  let loading = $state(true);
  let consoleFor = $state<InstanceStatus | null>(null);
  let snapshotsFor = $state<InstanceStatus | null>(null);
  let taggingFor = $state<InstanceStatus | null>(null);
  let monitorFor = $state<InstanceStatus | null>(null);
  // Jev session postmortems, keyed by instance id. Fetched lazily per instance —
  // a 404 just means "not analysed", so it is swallowed rather than surfaced.
  // `pmChecked` stops the poll loop from re-requesting a 404 every tick.
  let postmortems = $state<Record<string, InstancePostmortem>>({});
  let pmEnabled = $state(false);
  const pmChecked = new Set<string>();
  // The cockpit is addressed by instance id in the URL; the live object is
  // re-resolved from every poll, so its disks/speed update in place without the
  // route ever being rewritten. This one derived replaces two effects that used
  // to re-point a $state runFor on each tick and consume a pendingRunInstance
  // intent — both are now just consequences of the id living in the route.
  const runId = $derived($route.page === 'machines' ? $route.detail : null);
  const runFor = $derived.by(() => {
    if (!runId) return null;
    const i = instances.find((x) => x.id === runId);
    // A freshly launched machine polls back as 'defined' for a beat before it
    // flips to 'running' — keep the cockpit through that start window (drop it
    // only on 'stopped' or when the instance is gone), else a launch races the
    // transition.
    return i && i.status !== 'stopped' ? i : null;
  });

  // Leave the cockpit when the machine stops or is destroyed elsewhere — but
  // only once we have actually seen it live. On a cold deep-link the instance is
  // absent for the first poll or two, and bouncing to the list then would look
  // like the URL had been rejected.
  //
  // `seenRunId` is a plain `let`, not $state: writing it must not re-trigger this
  // effect. The navigate() write IS a dependency (via $route -> runId), but it
  // terminates — the re-run has runId === null and returns at the first guard,
  // and navigate() is itself a no-op on an unchanged route.
  let seenRunId: string | null = null;
  $effect(() => {
    const id = runId;
    const live = runFor; // read both before any early return
    if (!id) { seenRunId = null; return; }
    if (live) { seenRunId = id; return; }
    if (seenRunId === id) navigate({ page: 'machines' }, { replace: true });
  });
  let sparkData = $state<Record<string, number[]>>({}); // per-instance effectiveHz ring
  // Toast only on the ok→fail edge so a rate-limit blip doesn't spam the corner.
  let loadOk = true;

  // Cockpit vs list, as a *boolean* — the poll effect keys off this, not off
  // runFor's identity. runFor resolves to a fresh object on every poll;
  // depending on that object directly would tear down and re-fire the poll on
  // each response, spinning /api/instances at fetch speed. Deriving from the
  // route's string id only propagates on the null↔non-null edge, so the
  // interval survives.
  let inCockpit = $derived(runId !== null);

  let running = $derived(instances.filter((i) => i.status === 'running'));
  let aggregateMHz = $derived(running.reduce((s, i) => s + (i.effectiveHz ?? 0), 0) / 1e6);
  // Physical/external FDC clients — connected clients that aren't virtual instances.
  let physical = $derived(clients.filter((c) => c.connected && !c.clientId.startsWith('inst:')));

  function hzLabel(hz?: number | 'max'): string {
    if (hz === 'max' || hz === undefined) return typeof hz === 'string' ? 'max' : '—';
    if (hz >= 1e6) return `${(hz / 1e6).toFixed(2)} MHz`;
    if (hz >= 1e3) return `${(hz / 1e3).toFixed(0)} kHz`;
    return `${hz} Hz`;
  }
  function uptimeLabel(s?: number): string {
    if (s === undefined) return '—';
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
  const drivenBy = (d: string) => (d === 'mcp' ? 'Claude Code (MCP)' : d === 'api' ? 'API' : 'Operator');
  const targetLabel = (t?: number | 'max') => (t === 'max' ? 'max' : t ? `${(t / 1e6).toFixed(2)} MHz` : '—');

  const uptimeFrom = (ms: number | null) => (ms == null ? '—' : uptimeLabel(Math.floor((Date.now() - ms) / 1000)));

  // Instances + the effectiveHz sparkline rings. This is the hot path that
  // polls; the cockpit uses it alone (monitor/front-panel stream over the
  // socket, so no client list is needed there).
  async function loadInstances() {
    try {
      const { instances: next } = await api.listInstances();
      instances = next;
      const nextSpark: Record<string, number[]> = {};
      for (const i of next) {
        const ring = (sparkData[i.id] ?? []).slice();
        if (i.status === 'running' && i.effectiveHz !== undefined) {
          ring.push(i.effectiveHz);
          if (ring.length > 40) ring.shift();
        }
        nextSpark[i.id] = ring;
      }
      sparkData = nextSpark; // reassign → reactive
      loadOk = true;
    } catch (err) {
      if (loadOk) showToast(`Failed to load instances: ${(err as Error).message}`, 'error');
      loadOk = false;
    } finally {
      loading = false;
    }
  }

  // Full refresh: instances + the physical/external client list. Used by
  // explicit refreshes and the list view. Physical/external clients live in the
  // multi-client registry; tolerate its absence (single-server mode).
  async function load() {
    await loadInstances();
    clients = await api
      .getClients()
      .then((r) => r.clients)
      .catch(() => []);
    // Stopped machines may carry a session postmortem; ask once per instance.
    for (const i of instances) {
      if (i.status === 'stopped' && !pmChecked.has(i.id)) {
        pmChecked.add(i.id);
        void loadPostmortem(i.id);
      }
    }
  }

  /** Pull a stored postmortem for one instance. Silent on 404 (none recorded). */
  async function loadPostmortem(id: string): Promise<void> {
    try {
      const { postmortem } = await api.getInstancePostmortem(id);
      postmortems = { ...postmortems, [id]: postmortem };
    } catch {
      /* none on record — nothing to show */
    }
  }

  /** Classification is fired after the stop returns, so give the server a beat. */
  function refreshPostmortemSoon(id: string): void {
    pmChecked.delete(id);
    setTimeout(() => {
      pmChecked.add(id);
      void loadPostmortem(id);
    }, 1500);
  }

  async function analyzeSession(i: InstanceStatus): Promise<void> {
    try {
      const { postmortem } = await api.analyzeInstanceSession(i.id);
      postmortems = { ...postmortems, [i.id]: postmortem };
      showToast(`Session analysed: ${postmortem.outcome.replace(/_/g, ' ')}`, 'success');
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }

  async function act(fn: () => Promise<unknown>, ok: string) {
    try {
      await fn();
      showToast(ok, 'success');
      await load();
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }

  const SPEEDS: Array<{ label: string; value: number | 'max' }> = [
    { label: '2 MHz', value: 2000000 },
    { label: '4 MHz', value: 4000000 },
    { label: 'max', value: 'max' },
  ];
  const isActiveSpeed = (i: InstanceStatus, v: number | 'max') => i.targetHz === v;
  function setSpeed(i: InstanceStatus, v: number | 'max') {
    if (isActiveSpeed(i, v)) return;
    void act(() => api.setInstanceSpeed(i.id, v), `Speed → ${v === 'max' ? 'max' : v / 1e6 + ' MHz'}`);
  }

  function destroy(i: InstanceStatus) {
    const dirty = i.disks.some((d) => d.dirty);
    const msg = dirty
      ? `Destroy "${i.profileRef}"? It has uncommitted disk writes that will be discarded.`
      : `Destroy instance "${i.profileRef}"?`;
    if (!confirm(msg)) return;
    void act(() => api.destroyInstance(i.id), 'Instance destroyed');
  }

  /** Jump to this machine's entry on the Clients page (its `inst:` client). */
  function viewClient(clientId: string) {
    navigate({ page: 'clients', params: { focus: clientId } });
  }

  // Poll while the tab is visible. Inside the cockpit the monitor/front-panel
  // stream over the socket, so the instances-only poll exists only to notice
  // out-of-band changes (external stop, disk swap, speed) — none of which move
  // fast — so it runs slow (8s). Only cosmetic effectiveHz lags at that rate.
  // The list refreshes instances + clients at 2s. Backgrounding the tab tears
  // the interval down entirely.
  // Whether session analysis is available at all. Read once; it is an operator
  // setting that changes rarely, and it only decides whether an action is offered.
  $effect(() => {
    void api
      .getSettings()
      .then((sx) => (pmEnabled = sx.jevPostmortem))
      .catch(() => (pmEnabled = false));
  });

  $effect(() => {
    if (!$pageVisible) return;
    const tick = inCockpit ? loadInstances : load;
    tick();
    const id = setInterval(tick, inCockpit ? 8000 : 2000);
    return () => clearInterval(id);
  });
</script>

{#snippet headerActions()}
  <Button variant="ghost" icon="refresh" onclick={load}>Refresh</Button>
{/snippet}

{#if runId}
  <!-- Nested so a cold deep-link never flashes the list for a frame, and so
       "still loading" is distinguishable from "genuinely gone". -->
  {#if runFor}
    <RunView
      instance={runFor}
      onBack={() => navigate({ page: 'machines' })}
      onChanged={load}
      onProfile={goProfile}
    />
  {:else if loading}
    <div class="fdc-page-body machines">
      <EmptyState loading>Opening machine…</EmptyState>
    </div>
  {:else}
    {#snippet goneActions()}
      <Button variant="tonal" icon="arrow_back" onclick={() => navigate({ page: 'machines' })}>
        Back to machines
      </Button>
    {/snippet}
    <div class="fdc-page-body machines">
      <EmptyState icon="hub" actions={goneActions}>
        That machine isn't running — it may have been stopped or destroyed. A
        cockpit link only resolves while the instance exists.
      </EmptyState>
    </div>
  {/if}
{:else}
<PageHeader
  eyebrow="Operate · Virtual Machines"
  title="Virtual Machines"
  subtitle="Everything consuming the disk server, in one view — virtual instances and physical/external clients."
  actions={headerActions}
/>

<div class="fdc-page-body machines">
  <!-- Summary strip -->
  <div class="summary">
    <div class="stat"><span class="snum">{instances.length}</span><span class="slabel">instances</span></div>
    <div class="stat"><span class="snum">{running.length}</span><span class="slabel">running</span></div>
    <div class="stat"><span class="snum fdc-mono">{aggregateMHz.toFixed(1)}</span><span class="slabel">aggregate MHz</span></div>
    {#if physical.length}
      <div class="stat"><span class="snum">{physical.length}</span><span class="slabel">physical</span></div>
    {/if}
  </div>

  {#if loading}
    <EmptyState loading>Loading machines…</EmptyState>
  {:else if instances.length === 0 && physical.length === 0}
    <EmptyState icon="dns">Nothing running. Launch a machine from a Profile, or connect a physical/external FDC client.</EmptyState>
  {:else}
    <div class="grid">
      {#each instances as i (i.id)}
        <div class="card" class:running={i.status === 'running'}>
          <div class="top">
            <span class="target">virtual · 8sim</span>
            <StatusBadge state={i.status} size="sm" />
          </div>

          <div class="idline">
            {#if isLinkableProfile(i.profileRef)}
              <button type="button" class="pref link fdc-mono" title="Open profile {i.profileRef}" onclick={() => goProfile(i.profileRef)}>
                {i.profileRef}<Icon name="arrow_outward" size={14} />
              </button>
            {:else}
              <span class="pref fdc-mono" title={i.profileRef}>{i.profileRef}</span>
            {/if}
          </div>
          <div class="badges">
            {#if i.transient}<StatusBadge state="transient" size="sm" />{/if}
            {#if i.headless}<StatusBadge state="headless" size="sm" />{/if}
            <span class="driven">driven by: {drivenBy(i.driver)}</span>
          </div>

          {#if i.status === 'running'}
            <div class="speed">
              <div class="speedvals">
                <span class="eff fdc-mono">{hzLabel(i.effectiveHz)}</span>
                <span class="tgt">/ {targetLabel(i.targetHz)} target</span>
              </div>
              <Sparkline
                values={sparkData[i.id] ?? []}
                max={typeof i.targetHz === 'number' ? i.targetHz : undefined}
                label="effective speed {hzLabel(i.effectiveHz)}"
              />
            </div>
            <div class="meta"><Icon name="schedule" size={14} /> up {uptimeLabel(i.uptimeSeconds)}</div>
            <div class="speedctl" role="group" aria-label="CPU speed">
              {#each SPEEDS as s (s.label)}
                <button
                  class="seg"
                  class:on={isActiveSpeed(i, s.value)}
                  aria-pressed={isActiveSpeed(i, s.value)}
                  onclick={() => setSpeed(i, s.value)}
                >
                  {s.label}
                </button>
              {/each}
            </div>
          {/if}

          {#if i.disks.length}
            <ul class="disks">
              {#each i.disks as d (d.drive)}
                <li>
                  <span class="dnum fdc-mono">D{d.drive}</span>
                  <button type="button" class="dfile link fdc-mono" title="Manage drive {d.drive} ({d.filename}) on the Clients page" onclick={() => manageClientDrives(i.clientId)}>{d.filename}</button>
                  {#if d.readonly}<Icon name="lock" size={16} />{/if}
                  {#if d.dirty}<span class="rowbadge"><StatusBadge state="unsaved" size="sm" /></span>{/if}
                </li>
              {/each}
            </ul>
          {/if}

          {#if postmortems[i.id]}
            {@const pm = postmortems[i.id]}
            <div
              class="postmortem"
              class:bad={pm.outcome !== 'booted_cleanly' && pm.outcome !== 'unclear'}
              title={`${pm.outcomeDescription}\n\nAI judgment from ${pm.model} — confidence ${(pm.confidence * 100).toFixed(0)}%.${pm.bootOutputMissing ? '\n\nThe console buffer had already lost the START of this session, so any boot-related verdict was reached without the boot output — discount it accordingly.' : ''}${pm.middleOmitted ? '\n\nA middle chunk of the transcript was elided to fit the budget.' : ''}`}
            >
              <Icon name="psychology" size={16} />
              <span class="pm-outcome">{pm.outcome.replace(/_/g, ' ')}</span>
              <span class="pm-conf fdc-mono">{(pm.confidence * 100).toFixed(0)}%</span>
              <!-- Only the missing BOOT output earns a warning marker; an elided
                   middle usually costs a verdict nothing. -->
              {#if pm.bootOutputMissing}<Icon name="content_cut" size={14} />{/if}
            </div>
          {/if}

          <div class="actions">
            {#if i.status === 'running'}
              <Button variant="filled" size="sm" icon="developer_board" onclick={() => navigate({ page: 'machines', detail: i.id })}>Open</Button>
              <Button
                variant="outline"
                size="sm"
                icon="stop"
                onclick={async () => {
                  await act(() => api.stopInstance(i.id), 'Stopped');
                  if (pmEnabled) refreshPostmortemSoon(i.id);
                }}
              >Stop</Button>
            {:else}
              <Button variant="tonal" size="sm" icon="play_arrow" onclick={() => act(() => api.startInstance(i.id), 'Started')}>Start</Button>
            {/if}
            {#if i.disks.length}
              <Button variant="ghost" size="sm" icon="photo_camera" onclick={() => (snapshotsFor = i)}>Snapshots</Button>
            {/if}
            {#if i.status === 'running' && i.disks.length}
              <Button variant="ghost" size="sm" icon="sell" onclick={() => (taggingFor = i)}>Tag disks</Button>
            {/if}
            {#if pmEnabled}
              <Button variant="ghost" size="sm" icon="psychology" onclick={() => analyzeSession(i)}>
                Analyse session
              </Button>
            {/if}
            <Button variant="ghost" size="sm" icon="lan" onclick={() => viewClient(i.clientId)}>Client</Button>
            <Button variant="ghost" size="sm" icon="delete" danger onclick={() => destroy(i)}>Destroy</Button>
          </div>
        </div>
      {/each}

      {#each physical as c (c.clientId)}
        <div class="card running">
          <div class="top">
            <span class="target phys">physical · serial</span>
            <StatusBadge state="connected" size="sm" />
          </div>
          <div class="idline">
            <span class="pref fdc-mono" title={c.clientId}>{c.name || c.clientId}</span>
          </div>
          <div class="badges">
            {#if c.isMaster}<StatusBadge state="master" size="sm" />{/if}
            {#if c.hasSplinters}<StatusBadge state="unsaved" label="splinters" size="sm" title="Has copy-on-write disk writes" />{/if}
            <span class="driven">external FDC client</span>
          </div>
          <div class="meta"><Icon name="schedule" size={14} /> up {uptimeFrom(c.connectedAt)}</div>

          {#if c.drives.some((d) => d.filename)}
            <ul class="disks">
              {#each c.drives.filter((d) => d.filename) as d (d.drive)}
                <li>
                  <span class="dnum fdc-mono">D{d.drive}</span>
                  <button type="button" class="dfile link fdc-mono" title="Manage drive {d.drive} ({d.filename}) on the Clients page" onclick={() => manageClientDrives(c.clientId)}>{d.filename}</button>
                  {#if d.readonly}<Icon name="lock" size={16} />{/if}
                  {#if d.dirty}<span class="rowbadge"><StatusBadge state="unsaved" size="sm" /></span>{/if}
                </li>
              {/each}
            </ul>
          {/if}

          <div class="actions">
            <Button variant="tonal" size="sm" icon="terminal" onclick={() => onNavigate?.('terminal')}>Terminal</Button>
            <Button variant="ghost" size="sm" icon="tune" onclick={() => onNavigate?.('clients')}>Manage disks</Button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

{#if monitorFor}
  <MonitorPanel instanceId={monitorFor.id} title={monitorFor.profileRef} onClose={() => (monitorFor = null)} />
{/if}

{#if consoleFor}
  <InstanceConsole instanceId={consoleFor.id} title={consoleFor.profileRef} terminalType={consoleFor.terminalType} onClose={() => (consoleFor = null)} />
{/if}

{#if taggingFor}
  <TagFromMachineModal instanceId={taggingFor.id} title={taggingFor.profileRef} onClose={() => (taggingFor = null)} />
{/if}

{#if snapshotsFor}
  <SnapshotsModal
    instanceId={snapshotsFor.id}
    title={snapshotsFor.profileRef}
    onClose={() => (snapshotsFor = null)}
    onRestored={load}
  />
{/if}
{/if}

<style>
  .machines {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
  }
  .summary {
    display: flex;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-3) var(--space-4);
    background: var(--surface);
    border: 1px solid var(--border-2);
    border-radius: var(--radius-md);
    min-width: 110px;
  }
  .snum {
    font-size: 24px;
    font-weight: 600;
    color: var(--fg-1);
  }
  .slabel {
    font: var(--text-overline);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-3);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: var(--space-3);
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4);
    background: var(--surface-raised);
    border: 1px solid var(--border-2);
    border-radius: var(--radius-md);
  }
  .card.running {
    border-color: color-mix(in srgb, var(--success) 30%, var(--border-2));
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .target {
    font: var(--text-overline);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-4);
    background: var(--surface-sunken);
    border: 1px solid var(--border-1);
    border-radius: var(--radius-xs);
    padding: 1px 6px;
  }
  .target.phys {
    color: var(--info);
    border-color: color-mix(in srgb, var(--info) 35%, transparent);
  }
  .idline {
    min-width: 0;
  }
  .pref {
    font-size: 14px;
    font-weight: 600;
    color: var(--fg-1);
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Cross-page links styled as inline text, not buttons. */
  button.pref {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    max-width: 100%;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    text-align: left;
  }
  button.pref :global(.icon) {
    color: var(--fg-4);
    transition: color var(--dur-short) var(--ease-standard);
  }
  .link {
    cursor: pointer;
  }
  button.dfile {
    background: none;
    border: none;
    padding: 0;
    text-align: left;
    color: var(--fg-2);
    cursor: pointer;
  }
  .link:hover,
  button.pref:hover {
    color: var(--accent);
    text-decoration: underline;
  }
  button.pref:hover :global(.icon) {
    color: var(--accent);
  }
  .link:focus-visible,
  button.pref:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: var(--radius-xs);
  }
  .badges {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .driven {
    font: var(--text-overline);
    color: var(--fg-4);
  }

  .speed {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-top: 2px;
  }
  .speedvals {
    display: flex;
    align-items: baseline;
    gap: 5px;
  }
  .eff {
    font-size: 15px;
    color: var(--accent);
    font-weight: 600;
  }
  .tgt {
    font: var(--text-overline);
    color: var(--fg-4);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 4px;
    font: var(--text-label);
    color: var(--fg-3);
  }

  .speedctl {
    display: inline-flex;
    align-self: flex-start;
    border: 1px solid var(--border-2);
    border-radius: var(--radius-sm);
    overflow: hidden;
  }
  .seg {
    min-height: 26px;
    padding: 0 var(--space-2);
    background: var(--surface-sunken);
    border: none;
    border-right: 1px solid var(--border-2);
    color: var(--fg-3);
    font: var(--text-label);
    cursor: pointer;
  }
  .seg:last-child {
    border-right: none;
  }
  .seg:hover {
    color: var(--fg-1);
  }
  .seg.on {
    background: var(--accent-bg);
    color: var(--accent);
    font-weight: 600;
  }

  .disks {
    list-style: none;
    margin: 0;
    padding: var(--space-2) 0 0;
    border-top: 1px solid var(--border-1);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .disks li {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--fg-2);
  }
  .dnum {
    color: var(--fg-4);
  }
  .dfile {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rowbadge {
    margin-left: auto;
  }

  /* An AI verdict sits visually below the hard status chips: dashed, muted, and
     labelled, so it never reads as a measurement the server took. */
  .postmortem {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-top: var(--space-2);
    padding: 4px 8px;
    border: 1px dashed color-mix(in srgb, var(--on-surface) 25%, transparent);
    border-radius: var(--radius-sm);
    color: var(--on-surface-variant);
    font: var(--text-body-sm);
    cursor: help;
  }
  .postmortem.bad {
    border-color: color-mix(in srgb, var(--warning) 45%, transparent);
    color: var(--warning);
  }
  .pm-outcome {
    text-transform: capitalize;
  }
  .pm-conf {
    margin-left: auto;
    opacity: 0.7;
  }
  .actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-1);
    flex-wrap: wrap;
  }

</style>
