<script lang="ts">
  /**
   * Free-form tag editor: tags show as removable chips; type and press Enter
   * or comma to add, Backspace on an empty field to remove the last one.
   * Suggestions come from tags already used across the library.
   */
  import Icon from '$lib/components/shared/Icon.svelte';

  interface Props {
    tags: string[];
    suggestions?: string[];
    id?: string;
    onchange: (tags: string[]) => void;
  }
  let { tags, suggestions = [], id = 'tag-input', onchange }: Props = $props();

  let draft = $state('');
  const listId = $derived(`${id}-suggestions`);
  const available = $derived(
    suggestions.filter((s) => !tags.some((t) => t.toLowerCase() === s.toLowerCase())),
  );

  function add(raw: string) {
    const parts = raw.split(',').map((p) => p.trim().replace(/\s+/g, ' ')).filter(Boolean);
    if (!parts.length) return;
    const next = [...tags];
    for (const p of parts) {
      if (p.length > 40) continue;
      if (!next.some((t) => t.toLowerCase() === p.toLowerCase())) next.push(p);
    }
    draft = '';
    if (next.length !== tags.length) onchange(next);
  }

  function remove(tag: string) {
    onchange(tags.filter((t) => t !== tag));
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && !draft && tags.length) {
      onchange(tags.slice(0, -1));
    }
  }
</script>

<div class="tag-input">
  {#each tags as tag (tag)}
    <span class="tag">
      {tag}
      <button type="button" class="tag-x" aria-label="Remove tag {tag}" onclick={() => remove(tag)}>
        <Icon name="close" size={14} />
      </button>
    </span>
  {/each}
  <input
    {id}
    class="tag-field"
    type="text"
    list={listId}
    placeholder={tags.length ? 'Add tag…' : 'e.g. cpm22, imsai, games'}
    autocomplete="off"
    bind:value={draft}
    onkeydown={onKeydown}
    onblur={() => add(draft)}
  />
  <datalist id={listId}>
    {#each available as s (s)}<option value={s}></option>{/each}
  </datalist>
</div>

<style>
  .tag-input {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-height: 40px;
    padding: 6px 8px;
    background: var(--surface-sunken);
    border: 1px solid var(--border-2);
    border-radius: var(--radius-md);
  }
  .tag-input:focus-within {
    border-color: var(--accent);
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 24px;
    padding: 0 4px 0 10px;
    border-radius: var(--radius-full);
    background: var(--accent-bg);
    color: var(--accent);
    font: var(--text-label);
  }
  .tag-x {
    display: inline-flex;
    padding: 2px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .tag-x:hover {
    background: color-mix(in oklab, var(--accent) 18%, transparent);
  }
  .tag-field {
    flex: 1;
    min-width: 8rem;
    border: none;
    outline: none;
    background: transparent;
    color: var(--fg-1);
    font: var(--text-body);
  }
</style>
