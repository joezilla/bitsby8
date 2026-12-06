<script lang="ts">
  /**
   * Quick-tag: "this disk boots on this hardware". Takes a running machine's
   * hardware (CPU, RAM, each card and its config) and records the parts the
   * operator ticks as the hardware requirements of the images mounted in it.
   * Port and address settings are pre-ticked, since those are what a BIOS
   * has built in. Merge keeps each image's other requirements; Replace
   * overwrites them.
   */
  import { onMount } from 'svelte';
  import { api } from '$lib/services/api';
  import { showToast } from '$lib/stores/toast';
  import Modal from '$lib/components/shared/Modal.svelte';
  import Button from '$lib/components/shared/Button.svelte';
  import EmptyState from '$lib/components/shared/EmptyState.svelte';
  import TagInput from './TagInput.svelte';
  import type { DiskBinding, DiskRequirements, HardwareSpec } from '$lib/types/api';

  interface Props {
    instanceId: string;
    /** Caption beside the title (the machine's profile). */
    title: string;
    onClose: () => void;
    onDone?: () => void;
  }
  let { instanceId, title, onClose, onDone }: Props = $props();

  let loading = $state(true);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let hardware = $state<HardwareSpec | null>(null);
  let disks = $state<DiskBinding[]>([]);
  let knownTags = $state<string[]>([]);

  // Selection
  let pickedDisks = $state<Set<string>>(new Set());
  let includeCpu = $state(true);
  let includeRam = $state(true);
  let pickedCards = $state<Set<string>>(new Set());
  let pins = $state<Record<string, Set<string>>>({});
  let mode = $state<'merge' | 'replace'>('merge');
  let addTags = $state<string[]>([]);
  let showStructural = $state(false);

  const diskNames = $derived([...new Set(disks.map((d) => d.filename))]);
  const ioCards = $derived(hardware?.cards.filter((c) => !c.structural) ?? []);
  const boardCards = $derived(hardware?.cards.filter((c) => c.structural) ?? []);

  onMount(async () => {
    try {
      const [hw, tags] = await Promise.all([
        api.getInstanceHardware(instanceId),
        api.listDiskTags().catch(() => ({ tags: [] })),
      ]);
      hardware = hw.hardware;
      disks = hw.disks;
      knownTags = tags.tags.map((t) => t.tag);
      pickedDisks = new Set(hw.disks.map((d) => d.filename));
      pickedCards = new Set(hw.hardware.cards.filter((c) => !c.structural).map((c) => c.id));
      pins = Object.fromEntries(hw.hardware.cards.map((c) => [c.id, new Set(c.suggestedPins)]));
    } catch (err) {
      error = (err as Error).message;
    } finally {
      loading = false;
    }
  });

  function toggle<T>(set: Set<T>, v: T): Set<T> {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    return next;
  }
  function togglePin(cardId: string, key: string) {
    const current = pins[cardId] ?? new Set<string>();
    if (!pickedCards.has(cardId)) {
      // Pins on an unticked card show as off, so a click means "pin this":
      // tick the card and make sure the value is pinned.
      pickedCards = toggle(pickedCards, cardId);
      pins = { ...pins, [cardId]: new Set([...current, key]) };
      return;
    }
    pins = { ...pins, [cardId]: toggle(current, key) };
  }

  const fmt = (v: number | string | boolean) =>
    typeof v === 'number' ? `0x${v.toString(16).toUpperCase().padStart(2, '0')}` : String(v);

  const requirements = $derived.by((): DiskRequirements => {
    if (!hardware) return { cards: [] };
    const cards = hardware.cards
      .filter((c) => pickedCards.has(c.id))
      .map((c) => {
        const config: Record<string, number | string | boolean> = {};
        for (const k of pins[c.id] ?? []) if (k in c.config) config[k] = c.config[k];
        return Object.keys(config).length ? { name: c.name, config } : { name: c.name };
      });
    return {
      ...(includeCpu ? { cpuKind: hardware.cpuKind } : {}),
      ...(includeRam && hardware.ramKB > 0 ? { minRamKB: hardware.ramKB } : {}),
      cards,
    };
  });

  const summary = $derived(
    [
      requirements.cpuKind ? `CPU ${requirements.cpuKind}` : null,
      requirements.minRamKB ? `≥${requirements.minRamKB}K RAM` : null,
      ...requirements.cards.map((c) =>
        c.config ? `${c.name} (${Object.entries(c.config).map(([k, v]) => `${k}=${fmt(v)}`).join(', ')})` : c.name,
      ),
    ].filter(Boolean).join(' · ') || 'nothing',
  );
  const empty = $derived(!requirements.cpuKind && !requirements.minRamKB && requirements.cards.length === 0);
  const canSave = $derived(pickedDisks.size > 0 && (!empty || mode === 'replace' || addTags.length > 0) && !saving);

  async function save() {
    saving = true;
    try {
      const { results } = await api.tagDisksFromInstance(instanceId, {
        filenames: [...pickedDisks],
        requirements,
        mode,
        addTags: addTags.length ? addTags : undefined,
      });
      showToast(
        `Recorded hardware on ${results.length} image${results.length === 1 ? '' : 's'}: ${results.map((r) => r.filename).join(', ')}`,
        'success',
      );
      onDone?.();
      onClose();
    } catch (err) {
      showToast(`Tagging failed: ${(err as Error).message}`, 'error');
    } finally {
      saving = false;
    }
  }
</script>

{#snippet cardRow(c: HardwareSpec['cards'][number])}
  {@const on = pickedCards.has(c.id)}
  <li class="hw-card" class:off={!on}>
    <label class="hw-check">
      <input type="checkbox" checked={on} onchange={() => (pickedCards = toggle(pickedCards, c.id))} />
      <span class="fdc-mono hw-name">{c.name}</span>
      <span class="hw-id">{c.id} · {c.type}</span>
    </label>
    {#if Object.keys(c.config).length}
      <div class="pins" role="group" aria-label="Config values to pin for {c.id}">
        {#each Object.entries(c.config) as [k, v] (k)}
          <!-- A pin on an unticked card isn't recorded, so it shows as off. -->
          {@const pinned = on && (pins[c.id]?.has(k) ?? false)}
          <button
            type="button"
            class="pin fdc-mono"
            class:active={pinned}
            aria-pressed={pinned}
            title={pinned ? 'Pinned: the image needs exactly this value' : 'Not pinned: any value is fine'}
            onclick={() => togglePin(c.id, k)}
          >{k}={fmt(v)}</button>
        {/each}
      </div>
    {/if}
  </li>
{/snippet}

<Modal title="Tag disks with this hardware" hint={title} icon="memory" size="xl" busy={saving} {onClose}>
  {#if loading}
    <EmptyState loading compact>Reading machine hardware…</EmptyState>
  {:else if error}
    <EmptyState icon="error" compact>{error}</EmptyState>
  {:else if hardware}
    <section>
      <div class="fdc-label-strip sec">Images</div>
      {#if diskNames.length === 0}
        <p class="muted">No disks are mounted in this machine. Insert one from the Drives panel first.</p>
      {:else}
        <div class="disk-list">
          {#each disks as d (d.drive)}
            <label class="disk">
              <input
                type="checkbox"
                checked={pickedDisks.has(d.filename)}
                onchange={() => (pickedDisks = toggle(pickedDisks, d.filename))}
              />
              <span class="dnum fdc-mono">D{d.drive}</span>
              <span class="fdc-mono">{d.filename}</span>
            </label>
          {/each}
        </div>
      {/if}
    </section>

    <section>
      <div class="fdc-label-strip sec">Hardware to record</div>
      <p class="muted">
        Tick what these images depend on. Port and address values are pre-pinned because a BIOS has them built in.
        Click a value to pin or unpin it.
      </p>
      <div class="basics">
        <label class="hw-check"><input type="checkbox" bind:checked={includeCpu} /> CPU <span class="fdc-mono">{hardware.cpuKind}</span></label>
        <label class="hw-check"><input type="checkbox" bind:checked={includeRam} disabled={hardware.ramKB === 0} /> At least <span class="fdc-mono">{hardware.ramKB}K</span> RAM from 0000H</label>
      </div>
      <ul class="hw-cards">
        {#each ioCards as c (c.id)}{@render cardRow(c)}{/each}
      </ul>
      {#if boardCards.length}
        <button type="button" class="linkbtn" onclick={() => (showStructural = !showStructural)}>
          {showStructural ? 'Hide' : 'Show'} memory &amp; CPU boards ({boardCards.length})
        </button>
        {#if showStructural}
          <ul class="hw-cards">
            {#each boardCards as c (c.id)}{@render cardRow(c)}{/each}
          </ul>
        {/if}
      {/if}
    </section>

    <section>
      <div class="fdc-label-strip sec">Existing requirements</div>
      <div class="modes" role="radiogroup" aria-label="How to combine with existing requirements">
        <label><input type="radio" name="tag-mode" value="merge" bind:group={mode} /> Merge: replace same-named cards, keep the rest</label>
        <label><input type="radio" name="tag-mode" value="replace" bind:group={mode} /> Replace everything</label>
      </div>
    </section>

    <section>
      <label class="fdc-label-strip sec" for="quick-tags">Also add tags (optional)</label>
      <TagInput id="quick-tags" tags={addTags} suggestions={knownTags} onchange={(t) => (addTags = t)} />
    </section>

    <div class="summary">
      <span class="fdc-label-strip">Will record</span>
      <span class="fdc-mono">{summary}</span>
    </div>
  {/if}

  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={onClose}>Cancel</Button>
    <Button variant="filled" icon="sell" disabled={!canSave} onclick={save}>
      {saving ? 'Saving…' : `Record on ${pickedDisks.size} image${pickedDisks.size === 1 ? '' : 's'}`}
    </Button>
  {/snippet}
</Modal>

<style>
  section { display: flex; flex-direction: column; gap: 8px; }
  .sec { display: block; }
  .muted { margin: 0; color: var(--fg-3); font: var(--text-body-sm); }
  .disk-list { display: flex; flex-wrap: wrap; gap: 8px 16px; }
  .disk, .hw-check, .modes label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--fg-1);
    font: var(--text-body-sm);
    cursor: pointer;
  }
  .dnum { color: var(--fg-3); font-size: 11px; }
  .basics { display: flex; flex-wrap: wrap; gap: 8px 24px; }
  .hw-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .hw-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 12px;
    border: 1px solid var(--border-2);
    border-radius: var(--radius-md);
    background: var(--surface);
  }
  .hw-card.off { opacity: 0.6; }
  .hw-name { font-size: 13px; font-weight: 600; }
  .hw-id { color: var(--fg-3); font: var(--text-label); }
  .pins { display: flex; flex-wrap: wrap; gap: 6px; padding-left: 26px; }
  .pin {
    padding: 2px 10px;
    border: 1px dashed var(--border-2);
    border-radius: var(--radius-full);
    background: transparent;
    color: var(--fg-3);
    font-size: 11px;
    cursor: pointer;
  }
  .pin:hover { border-color: var(--border-3); color: var(--fg-1); }
  /* Pinned = solid border + fill + weight, not color alone. */
  .pin.active {
    border-style: solid;
    border-color: var(--accent);
    background: var(--accent-bg);
    color: var(--accent);
    font-weight: 600;
  }
  .modes { display: flex; flex-direction: column; gap: 6px; }
  .linkbtn {
    align-self: flex-start;
    padding: 0;
    border: none;
    background: none;
    color: var(--accent);
    font: var(--text-body-sm);
    cursor: pointer;
    text-decoration: underline;
  }
  .summary {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: var(--radius-md);
    background: var(--surface-sunken);
    font-size: 12px;
    color: var(--fg-1);
    word-break: break-word;
  }
</style>
