<script lang="ts">
  /**
   * Compatibility verdict of a disk image against a machine profile. The
   * verdict is computed deterministically from the image's recorded
   * requirements; each reason is listed in the tooltip. Advisory only.
   */
  import Chip from '$lib/components/shared/Chip.svelte';
  import type { CompatResult } from '$lib/types/api';

  interface Props {
    compat: CompatResult;
    size?: 'md' | 'sm';
  }
  let { compat, size = 'sm' }: Props = $props();

  const LOOK = {
    compatible: { color: 'green', icon: 'check_circle', text: 'Compatible' },
    partial: { color: 'amber', icon: 'adjust', text: 'Partial' },
    incompatible: { color: 'red', icon: 'block', text: 'Incompatible' },
    unknown: { color: undefined, icon: 'help', text: 'Unknown' },
  } as const;

  const look = $derived(LOOK[compat.status]);
  const MARK = { ok: '✓', warn: '!', error: '✗', info: '·' } as const;
  const tooltip = $derived(compat.reasons.map((r) => `${MARK[r.level]} ${r.message}`).join('\n'));
</script>

<Chip color={look.color} icon={look.icon} {size} title={tooltip}>{look.text}</Chip>
