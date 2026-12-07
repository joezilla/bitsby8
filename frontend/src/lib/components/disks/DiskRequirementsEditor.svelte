<script lang="ts">
  /**
   * Editor for a disk image's hardware requirements, in Machine Profile terms:
   * catalog cards by name (any version) with optional config "pins". A pin is
   * a config value the image depends on, such as the SIO port its BIOS was
   * built for. Also covers CPU kind and minimum contiguous RAM. Pin controls
   * follow the card's configSchema, like the profile Backplane: hex for
   * u8/u16, a select for enums.
   */
  import Icon from '$lib/components/shared/Icon.svelte';
  import Button from '$lib/components/shared/Button.svelte';
  import HexInput from '$lib/components/shared/HexInput.svelte';
  import type { CardDefinition, CardRequirement, DiskRequirements } from '$lib/types/api';

  interface ParamSpec {
    type: string;
    default?: number | string;
    min?: number;
    max?: number;
    enum?: (number | string)[];
    description?: string;
  }

  interface Props {
    value: DiskRequirements;
    catalog: CardDefinition[];
    onchange: (next: DiskRequirements) => void;
  }
  let { value, catalog, onchange }: Props = $props();

  /** One entry per card name; configSchema merged across versions. Memory and
   *  CPU boards are covered by minRamKB / cpuKind, so they're not offered. */
  const cardsByName = $derived.by(() => {
    const m = new Map<string, { name: string; type: string; maker: string | null; schema: Record<string, ParamSpec> }>();
    for (const c of catalog) {
      const schema = ((c.manifest?.configSchema as Record<string, ParamSpec>) ?? {});
      const prev = m.get(c.name);
      if (prev) Object.assign(prev.schema, schema);
      else m.set(c.name, { name: c.name, type: c.type, maker: c.maker, schema: { ...schema } });
    }
    return m;
  });
  const addable = $derived(
    [...cardsByName.values()]
      .filter((c) => c.type !== 'cpu' && c.type !== 'memory')
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name)),
  );

  let addName = $state('');
  $effect(() => {
    if (!addName && addable.length) addName = addable[0].name;
  });

  const schemaOf = (name: string) => cardsByName.get(name)?.schema ?? {};
  const maxOf = (s: ParamSpec) => s.max ?? (s.type === 'u16' ? 0xffff : 0xff);

  function emit(patch: Partial<DiskRequirements>) {
    onchange({ ...value, ...patch });
  }
  function setCard(i: number, next: CardRequirement) {
    emit({ cards: value.cards.map((c, idx) => (idx === i ? next : c)) });
  }
  function addCard() {
    if (!addName) return;
    emit({ cards: [...value.cards, { name: addName }] });
  }
  function removeCard(i: number) {
    emit({ cards: value.cards.filter((_, idx) => idx !== i) });
  }
  function addPin(i: number, key: string) {
    const card = value.cards[i];
    const spec = schemaOf(card.name)[key];
    if (!spec) return;
    const initial = spec.default ?? (spec.type === 'enum' ? spec.enum?.[0] ?? '' : 0);
    setCard(i, { ...card, config: { ...(card.config ?? {}), [key]: initial } });
  }
  function setPin(i: number, key: string, v: number | string) {
    const card = value.cards[i];
    setCard(i, { ...card, config: { ...(card.config ?? {}), [key]: v } });
  }
  function removePin(i: number, key: string) {
    const card = value.cards[i];
    const { [key]: _drop, ...rest } = card.config ?? {};
    setCard(i, { ...card, config: Object.keys(rest).length ? rest : undefined });
  }

  function onRam(raw: string) {
    const n = parseInt(raw, 10);
    emit({ minRamKB: Number.isFinite(n) && n > 0 ? n : undefined });
  }
</script>

<div class="req">
  <div class="req-row">
    <div class="field">
      <label class="fdc-label-strip" for="req-cpu">CPU</label>
      <select
        id="req-cpu"
        class="inp"
        value={value.cpuKind ?? ''}
        onchange={(e) => emit({ cpuKind: (e.currentTarget.value || undefined) as DiskRequirements['cpuKind'] })}
      >
        <option value="">Any</option>
        <option value="i8080">Intel 8080</option>
        <option value="z80">Zilog Z80</option>
      </select>
    </div>
    <div class="field">
      <label class="fdc-label-strip" for="req-ram">Min. RAM (KB from 0000H)</label>
      <input
        id="req-ram"
        class="inp fdc-mono"
        type="number"
        min="1"
        max="1024"
        placeholder="Any"
        value={value.minRamKB ?? ''}
        onchange={(e) => onRam(e.currentTarget.value)}
      />
    </div>
  </div>

  <div class="add-row">
    <label class="fdc-label-strip" for="req-add">Requires card</label>
    <select id="req-add" class="inp" bind:value={addName}>
      {#each addable as c (c.name)}
        <option value={c.name}>{c.name} · {c.type}{c.maker ? ` · ${c.maker}` : ''}</option>
      {/each}
    </select>
    <Button variant="tonal" size="sm" icon="add" onclick={addCard} disabled={!addName}>Add</Button>
  </div>

  {#if value.cards.length === 0}
    <p class="muted">No cards required. Add the boards this image's BIOS expects, such as its console serial card at the port it was built for.</p>
  {:else}
    <ul class="cards">
      {#each value.cards as card, i (i)}
        {@const schema = schemaOf(card.name)}
        {@const pinned = Object.entries(card.config ?? {})}
        {@const unpinned = Object.keys(schema).filter((k) => !(k in (card.config ?? {})))}
        <li class="card" class:optional={card.optional}>
          <div class="card-head">
            <span class="card-name fdc-mono">{card.name}</span>
            {#if !cardsByName.has(card.name)}
              <span class="warn" title="Not in the Catalog">
                <Icon name="warning" size={14} /> unknown card
              </span>
            {/if}
            <label class="opt">
              <input
                type="checkbox"
                checked={!!card.optional}
                onchange={(e) => setCard(i, { ...card, optional: e.currentTarget.checked || undefined })}
              />
              optional
            </label>
            <button class="iconbtn danger" type="button" title="Remove" aria-label="Remove {card.name}" onclick={() => removeCard(i)}>
              <Icon name="close" size={18} />
            </button>
          </div>

          {#if pinned.length}
            <div class="pins">
              {#each pinned as [key, v] (key)}
                {@const spec = schema[key]}
                <div class="pin">
                  <label class="plabel fdc-mono" for="req-{i}-{key}">{key}</label>
                  {#if spec?.type === 'enum'}
                    <select id="req-{i}-{key}" class="inp mono" value={String(v)} onchange={(e) => setPin(i, key, e.currentTarget.value)}>
                      {#each spec.enum ?? [] as opt (opt)}<option value={String(opt)}>{opt}</option>{/each}
                    </select>
                  {:else}
                    <HexInput
                      id="req-{i}-{key}"
                      value={typeof v === 'number' ? v : parseInt(String(v), 16) || 0}
                      min={spec?.min ?? 0}
                      max={spec ? maxOf(spec) : 0xffff}
                      ariaLabel="{key} (hex)"
                      onchange={(n) => setPin(i, key, n)}
                    />
                  {/if}
                  <button class="iconbtn" type="button" title="Unpin" aria-label="Unpin {key}" onclick={() => removePin(i, key)}>
                    <Icon name="close" size={16} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}

          <div class="card-foot">
            {#if unpinned.length}
              <select
                class="inp small"
                aria-label="Pin a config value for {card.name}"
                value=""
                onchange={(e) => { const k = e.currentTarget.value; e.currentTarget.value = ''; if (k) addPin(i, k); }}
              >
                <option value="">+ pin config…</option>
                {#each unpinned as k (k)}<option value={k}>{k}</option>{/each}
              </select>
            {/if}
            <input
              class="inp small note"
              type="text"
              placeholder="Note (e.g. console on port A)"
              value={card.note ?? ''}
              onchange={(e) => setCard(i, { ...card, note: e.currentTarget.value.trim() || undefined })}
            />
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .req { display: flex; flex-direction: column; gap: var(--space-3); }
  .req-row { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-3); }
  @media (max-width: 520px) { .req-row { grid-template-columns: 1fr; } }
  .field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .add-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .add-row select { flex: 1; min-width: 10rem; }
  .inp {
    height: 36px;
    padding: 0 10px;
    background: var(--surface-sunken);
    border: 1px solid var(--border-2);
    border-radius: var(--radius-sm);
    color: var(--fg-1);
    font: var(--text-body-sm);
    min-width: 0;
  }
  .inp.mono { font-family: var(--font-data); }
  .inp.small { height: 30px; font-size: 12px; }
  .inp:focus { outline: none; border-color: var(--accent); }
  .muted { margin: 0; color: var(--fg-3); font: var(--text-body-sm); }
  .cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--border-2);
    border-radius: var(--radius-md);
    background: var(--surface);
  }
  .card.optional { border-style: dashed; }
  .card-head { display: flex; align-items: center; gap: 10px; }
  .card-name { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; color: var(--fg-1); overflow: hidden; text-overflow: ellipsis; }
  .warn { display: inline-flex; align-items: center; gap: 4px; color: var(--warning); font: var(--text-label); }
  .opt { display: inline-flex; align-items: center; gap: 4px; color: var(--fg-2); font: var(--text-label); cursor: pointer; }
  .pins { display: flex; flex-wrap: wrap; gap: 8px; }
  .pin { display: inline-flex; align-items: center; gap: 6px; }
  .plabel { font-size: 12px; color: var(--fg-2); }
  .card-foot { display: flex; gap: 8px; flex-wrap: wrap; }
  .card-foot .note { flex: 1; min-width: 10rem; }
  .iconbtn {
    display: inline-flex;
    padding: 4px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: var(--fg-3);
    cursor: pointer;
  }
  .iconbtn:hover { background: color-mix(in oklab, var(--fg-1) 8%, transparent); color: var(--fg-1); }
  .iconbtn.danger:hover { color: var(--error); }
</style>
