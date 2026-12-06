<script lang="ts">
  /**
   * Import a disk archive: a bitsby8 export (images + metadata) or a plain
   * zip of disk images. The operator chooses what happens on a name clash,
   * then sees what was imported, renamed or skipped, plus any metadata the
   * server had to drop (e.g. requirements for cards this Catalog lacks).
   */
  import { api } from '$lib/services/api';
  import Modal from '$lib/components/shared/Modal.svelte';
  import Button from '$lib/components/shared/Button.svelte';
  import Chip from '$lib/components/shared/Chip.svelte';
  import Icon from '$lib/components/shared/Icon.svelte';
  import type { DiskArchiveImportResult } from '$lib/types/api';

  interface Props {
    file: File;
    onClose: () => void;
    /** Called after an import that brought in at least one image. */
    onImported?: () => void;
  }
  let { file, onClose, onImported }: Props = $props();

  let onConflict = $state<'rename' | 'skip' | 'overwrite'>('rename');
  let busy = $state(false);
  let error = $state<string | null>(null);
  let result = $state<DiskArchiveImportResult | null>(null);

  const sizeLabel = (n: number) =>
    n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;

  async function run() {
    busy = true;
    error = null;
    try {
      result = await api.importImages(file, onConflict);
      if (result.imported.length) onImported?.();
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<Modal title="Import disk archive" hint={file.name} icon="unarchive" size="lg" {busy} {onClose}>
  {#if !result}
    <p class="muted">
      Imports the disk images in <span class="fdc-mono">{file.name}</span> ({sizeLabel(file.size)}). A Bitsby8 export
      also brings each image's description, notes, write policy, tags and hardware requirements. A plain zip of
      .dsk / .img / .ima files imports just the images.
    </p>
    <fieldset class="modes">
      <legend class="fdc-label-strip">If an image with the same name exists</legend>
      <label><input type="radio" name="conflict" value="rename" bind:group={onConflict} /> Keep both: import as <span class="fdc-mono">name-imported.dsk</span></label>
      <label><input type="radio" name="conflict" value="skip" bind:group={onConflict} /> Skip it</label>
      <label><input type="radio" name="conflict" value="overwrite" bind:group={onConflict} /> Overwrite it (not while mounted)</label>
    </fieldset>
    {#if error}
      <div class="err" role="alert"><Icon name="error" size={16} /> {error}</div>
    {/if}
  {:else}
    {#if result.imported.length}
      <div class="fdc-label-strip">Imported {result.imported.length}{result.withMetadata ? ' with metadata' : ' (images only, no metadata in this zip)'}</div>
      <ul class="results">
        {#each result.imported as r (r.filename)}
          <li>
            <div class="row">
              <Icon name="check_circle" size={16} />
              <span class="fdc-mono name">{r.filename}</span>
              {#if r.originalFilename}<Chip size="sm" color="cyan" title="Renamed: {r.originalFilename} already existed">renamed</Chip>{/if}
              {#if r.overwritten}<Chip size="sm" color="amber">overwritten</Chip>{/if}
              {#if r.hasRequirements}<Chip size="sm" icon="memory">hardware</Chip>{/if}
              {#each r.tags as t (t)}<span class="tag">{t}</span>{/each}
            </div>
            {#each r.warnings as w, i (i)}
              <div class="warn"><Icon name="warning" size={14} /> {w}</div>
            {/each}
          </li>
        {/each}
      </ul>
    {/if}
    {#if result.skipped.length}
      <div class="fdc-label-strip">Skipped {result.skipped.length}</div>
      <ul class="results">
        {#each result.skipped as s, i (i)}
          <li class="row skipped">
            <Icon name="block" size={16} />
            <span class="fdc-mono name">{s.filename}</span>
            <span class="reason">{s.reason}</span>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#snippet footer()}
    {#if result}
      <Button variant="filled" onclick={onClose}>Done</Button>
    {:else}
      <Button variant="ghost" disabled={busy} onclick={onClose}>Cancel</Button>
      <Button variant="filled" icon="unarchive" disabled={busy} onclick={run}>{busy ? 'Importing…' : 'Import'}</Button>
    {/if}
  {/snippet}
</Modal>

<style>
  .muted { margin: 0; color: var(--fg-2); font: var(--text-body-sm); }
  .modes { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; border: none; }
  .modes legend { margin-bottom: 8px; padding: 0; }
  .modes label { display: inline-flex; align-items: center; gap: 8px; color: var(--fg-1); font: var(--text-body-sm); cursor: pointer; }
  .err {
    display: flex; align-items: center; gap: 8px; padding: 10px 12px;
    border-radius: var(--radius-md); background: var(--error-container); color: var(--fg-1); font: var(--text-body-sm);
  }
  .results { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column;
    border: 1px solid var(--border-1); border-radius: var(--radius-md); }
  .results > li { padding: 8px 12px; border-bottom: 1px solid var(--border-1); }
  .results > li:last-child { border-bottom: none; }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--success); }
  .row.skipped { color: var(--error); }
  .name { color: var(--fg-1); font-size: 12px; }
  .reason { color: var(--fg-2); font: var(--text-body-sm); }
  .tag { padding: 0 8px; border: 1px solid var(--border-2); border-radius: var(--radius-full);
    font: var(--text-label); font-size: 10px; color: var(--fg-2); }
  .warn { display: flex; align-items: center; gap: 6px; margin: 4px 0 0 24px; color: var(--warning); font: var(--text-body-sm); }
</style>
