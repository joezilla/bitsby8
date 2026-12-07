<script lang="ts">
  // The one disk-image picker dialog, shared by every surface that mounts a disk
  // into a bay: Drive Bays, the run cockpit, Machine Profiles, and per-client
  // drives. Self-contained — it loads the image library itself and returns a
  // chosen filename via onPick; the caller decides what to do with it (mount,
  // set an override, bind as a startup disk).
  import { onMount } from 'svelte';
  import { api } from '$lib/services/api';
  import { showToast } from '$lib/stores/toast';
  import Modal from './Modal.svelte';
  import Input from './Input.svelte';
  import Button from './Button.svelte';
  import EmptyState from './EmptyState.svelte';
  import Icon from './Icon.svelte';
  import CompatBadge from '$lib/components/disks/CompatBadge.svelte';
  import type { DiskImageInfo, RankedImage } from '$lib/types/api';

  interface Props {
    title: string;
    /** Small caption beside the title (e.g. the machine or client name). */
    hint?: string;
    /** When set, images are ranked by compatibility with this machine profile
     *  (compatible → partial → unknown → incompatible). Advisory: every image
     *  stays pickable. */
    profileRef?: string;
    onPick: (filename: string) => void;
    onClose: () => void;
  }
  let { title, hint, profileRef, onPick, onClose }: Props = $props();

  let ranking = $state<Map<string, { rank: number; info: RankedImage }> | null>(null);

  let images = $state<DiskImageInfo[]>([]);
  let loading = $state(true);
  let filter = $state('');

  const filtered = $derived.by(() => {
    const q = filter.toLowerCase();
    const hits = q
      ? images.filter(
          (i) =>
            i.name.toLowerCase().includes(q) ||
            (i.description ?? '').toLowerCase().includes(q) ||
            (i.tags ?? []).some((t) => t.toLowerCase().includes(q)),
        )
      : images;
    if (!ranking) return hits;
    const r = ranking;
    return [...hits].sort((a, b) => (r.get(a.name)?.rank ?? 1e9) - (r.get(b.name)?.rank ?? 1e9));
  });

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  onMount(async () => {
    try {
      const [list, ranked] = await Promise.all([
        api.listImagesDetailed(),
        // A broken or missing profile must not stop the picker from working.
        profileRef ? api.rankImagesForProfile(profileRef).catch(() => null) : Promise.resolve(null),
      ]);
      images = list.images;
      if (ranked) ranking = new Map(ranked.images.map((info, rank) => [info.filename, { rank, info }]));
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      loading = false;
    }
  });
</script>

<Modal {title} {hint} icon="album" size="md" {onClose}>
  <Input variant="search" placeholder="Filter by name, description or tag…" bind:value={filter} />
  {#if ranking}
    <div class="picker-note">
      Sorted by fit with this machine's hardware. Hover a badge for details. You can still pick any image.
    </div>
  {/if}
  <div class="picker-list">
    {#if loading}
      <EmptyState loading compact>Loading images…</EmptyState>
    {:else if filtered.length === 0}
      <EmptyState icon="album" compact>
        {filter ? 'No images match your filter.' : 'No disk images available. Create one in the Disk Library.'}
      </EmptyState>
    {:else}
      {#each filtered as img (img.name)}
        {@const ranked = ranking?.get(img.name)?.info}
        <button type="button" class="picker-row" class:dim={ranked?.compat.status === 'incompatible'} onclick={() => onPick(img.name)}>
          <span class="picker-main">
            <span class="picker-name fdc-mono">{img.name}</span>
            {#if img.description || (img.tags?.length ?? 0) > 0}
              <span class="picker-sub">
                {#each img.tags ?? [] as t (t)}<span class="picker-tag">{t}</span>{/each}
                {#if img.description}<span class="picker-desc">{img.description}</span>{/if}
              </span>
            {/if}
          </span>
          {#if ranked}
            {#if ranked.ranWithThisProfile}
              <span class="picker-ran" title="Has run with this profile before"><Icon name="history" size={14} /></span>
            {/if}
            <CompatBadge compat={ranked.compat} />
          {/if}
          <span class="picker-size fdc-mono">{formatSize(img.size)}</span>
        </button>
      {/each}
    {/if}
  </div>
  {#snippet footer()}
    <Button variant="ghost" onclick={onClose}>Cancel</Button>
  {/snippet}
</Modal>

<style>
  .picker-list {
    display: flex;
    flex-direction: column;
    min-height: 0;
    max-height: 44vh;
    overflow-y: auto;
    border: 1px solid var(--border-1);
    border-radius: var(--radius-md);
  }
  .picker-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    text-align: left;
    padding: 10px 14px;
    background: transparent;
    border: none;
    border-bottom: 1px solid var(--border-1);
    color: var(--fg-1);
    cursor: pointer;
  }
  .picker-row:last-child {
    border-bottom: none;
  }
  .picker-row:hover {
    background: color-mix(in oklab, var(--fg-1) 6%, transparent);
  }
  .picker-row.dim .picker-main {
    opacity: 0.6;
  }
  .picker-note {
    font: var(--text-body-sm);
    color: var(--fg-3);
  }
  .picker-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
  }
  .picker-sub {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  .picker-tag {
    flex: 0 0 auto;
    padding: 0 6px;
    border: 1px solid var(--border-2);
    border-radius: var(--radius-full);
    font: var(--text-label);
    font-size: 10px;
    color: var(--fg-2);
  }
  .picker-desc {
    overflow: hidden;
    text-overflow: ellipsis;
    font: var(--text-body-sm);
    color: var(--fg-3);
  }
  .picker-ran {
    display: inline-flex;
    color: var(--fg-3);
  }
  .picker-name {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .picker-size {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--fg-3);
  }
</style>
