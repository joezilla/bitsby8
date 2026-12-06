<script lang="ts">
  import { onMount } from 'svelte';
  import { api } from '$lib/services/api';
  import { serverStatus } from '$lib/services/socket';
  import { showToast } from '$lib/stores/toast';
  import Icon from '$lib/components/shared/Icon.svelte';
  import IconButton from '$lib/components/shared/IconButton.svelte';
  import Button from '$lib/components/shared/Button.svelte';
  import Card from '$lib/components/shared/Card.svelte';
  import Chip from '$lib/components/shared/Chip.svelte';
  import Input from '$lib/components/shared/Input.svelte';
  import Select from '$lib/components/shared/Select.svelte';
  import TextArea from '$lib/components/shared/TextArea.svelte';
  import PageHeader from '$lib/components/shared/PageHeader.svelte';
  import LabelStrip from '$lib/components/shared/LabelStrip.svelte';
  import EmptyState from '$lib/components/shared/EmptyState.svelte';
  import Modal from '$lib/components/shared/Modal.svelte';
  import CompatBadge from '$lib/components/disks/CompatBadge.svelte';
  import TagInput from '$lib/components/disks/TagInput.svelte';
  import DiskRequirementsEditor from '$lib/components/disks/DiskRequirementsEditor.svelte';
  import ImportArchiveModal from '$lib/components/disks/ImportArchiveModal.svelte';
  import { route, setParams } from '$lib/stores/route';
  import type {
    DiskImageInfo,
    CpmFileInfo,
    SnapshotInfo,
    ReadonlyWritePolicy,
    DiskRequirements,
    DiskRun,
    CardDefinition,
    MachineProfile,
  } from '$lib/types/api';

  interface Props {
    onNavigate?: (page: 'drives') => void;
  }
  let { onNavigate }: Props = $props();

  // One-time signpost: mounting used to live here (Epic 6 moved it to Drive Bays).
  let showMigrationHint = $state(false);
  function dismissMigration() {
    showMigrationHint = false;
    try { localStorage.setItem('fdc.disksMigrationSeen', '1'); } catch { /* private mode */ }
  }

  let images = $state<DiskImageInfo[]>([]);
  let searchQuery = $state('');
  let loading = $state(true);
  // Read-only view of the served drives — the Library only needs it to know
  // whether an image is currently mounted (rollback is refused while mounted).
  // Mounting/ejecting itself lives on the Drive Bays page (Epic 6).
  let drives = $derived($serverStatus?.drives ?? []);

  // Deep-link: `#/disks?focus=<name>` surfaces a specific image — filter the
  // library to it, scroll it into view, and briefly highlight the row.
  let libraryEl = $state<HTMLElement | null>(null);
  let focusName = $state<string | null>(null);
  // Non-reactive: which ?focus= value we have already acted on. A URL param
  // (unlike the fire-once store it replaces) persists, so this effect re-runs on
  // every unrelated route update and MUST be idempotent — otherwise it
  // re-scrolls and re-highlights forever. A plain `let` is invisible to the
  // reactivity graph, so writing it here cannot re-trigger the effect.
  let appliedFocus: string | null = null;
  $effect(() => {
    const want = $route.page === 'disks' ? ($route.params.focus ?? null) : null;
    if (!want) { appliedFocus = null; return; }
    if (appliedFocus === want) return;
    appliedFocus = want;
    searchQuery = want;
    focusName = want;
    queueMicrotask(() => libraryEl?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    // Reads inside a timeout callback are untracked, so this does not make
    // focusName a dependency of the effect that writes it.
    setTimeout(() => { if (focusName === want) focusName = null; }, 2800);
  });
  let filteredImages = $derived.by(() => {
    const q = searchQuery.toLowerCase();
    if (!q) return images;
    return images.filter(
      (i) =>
        i.name.toLowerCase().includes(q) ||
        (i.description ?? '').toLowerCase().includes(q) ||
        (i.tags ?? []).some((t) => t.toLowerCase().includes(q))
    );
  });

  // Library filters: tags (all must match) and a compatibility check against
  // a machine profile. Both are evaluated server-side.
  let allTags = $state<{ tag: string; count: number }[]>([]);
  let activeTags = $state<string[]>([]);
  let profiles = $state<MachineProfile[]>([]);
  let compatProfile = $state('');
  let hideIncompatible = $state(false);
  let hasLibraryFilter = $derived(activeTags.length > 0 || !!compatProfile);

  function toggleTagFilter(tag: string) {
    const lower = tag.toLowerCase();
    activeTags = activeTags.some((t) => t.toLowerCase() === lower)
      ? activeTags.filter((t) => t.toLowerCase() !== lower)
      : [...activeTags, tag];
    loadImages();
  }
  function clearLibraryFilters() {
    activeTags = [];
    compatProfile = '';
    hideIncompatible = false;
    loadImages();
  }
  async function loadTags() {
    try {
      allTags = (await api.listDiskTags()).tags;
      // Drop filters for tags that no longer exist.
      const known = new Set(allTags.map((t) => t.tag.toLowerCase()));
      activeTags = activeTags.filter((t) => known.has(t.toLowerCase()));
    } catch {
      allTags = [];
    }
  }
  async function loadProfiles() {
    try {
      profiles = (await api.listProfiles()).profiles;
    } catch {
      profiles = [];
    }
  }
  let uploading = $state(false);
  let dragOver = $state(false);
  let editingNotes = $state<DiskImageInfo | null>(null);
  let editFilename = $state('');
  let editDescription = $state('');
  let editNotesText = $state('');
  let editPolicy = $state<ReadonlyWritePolicy>('inherit');
  let savingEdit = $state(false);
  type EditTab = 'general' | 'tags' | 'hardware' | 'history';
  let editTab = $state<EditTab>('general');
  let editTags = $state<string[]>([]);
  const EMPTY_REQ: DiskRequirements = { cards: [] };
  let editReq = $state<DiskRequirements>({ cards: [] });
  let editHadReq = $state(false);
  let editRuns = $state<DiskRun[]>([]);
  let editMetaLoading = $state(false);
  let catalog = $state<CardDefinition[]>([]);
  let draftProfile = $state('');
  let drafting = $state(false);
  const reqIsEmpty = (r: DiskRequirements) => !r.cpuKind && !r.minRamKB && r.cards.length === 0;
  let showCreateDialog = $state(false);
  let newDiskName = $state('');
  let newDiskFormat = $state('8inch');
  let newDiskExtension = $state('.img');

  // Snapshots
  let snapshotDisk = $state<DiskImageInfo | null>(null);
  let snapshots = $state<SnapshotInfo[]>([]);
  let snapshotsLoading = $state(false);
  let newSnapshotLabel = $state('');
  let creatingSnapshot = $state(false);
  let snapshotBusyId = $state<string | null>(null);
  // Rollback overwrites the image file, so it's refused while mounted.
  let snapshotDiskMounted = $derived(
    snapshotDisk ? isImageMounted(snapshotDisk.name) : false
  );

  let fileInputRef = $state<HTMLInputElement | null>(null);

  // Archive export/import (zip of images + metadata manifest).
  let selected = $state<Set<string>>(new Set());
  let importFile = $state<File | null>(null);
  let importInputRef = $state<HTMLInputElement | null>(null);
  const allFilteredSelected = $derived(
    filteredImages.length > 0 && filteredImages.every((i) => selected.has(i.name)),
  );

  function toggleSelected(name: string) {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    selected = next;
  }
  function toggleSelectAll() {
    selected = allFilteredSelected ? new Set() : new Set(filteredImages.map((i) => i.name));
  }
  /** Download a zip of these images with their metadata. */
  function exportImages(names: string[]) {
    if (!names.length) return;
    const a = document.createElement('a');
    a.href = api.exportImagesUrl(names);
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function handleImportPick(event: Event) {
    const input = event.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (f) importFile = f;
  }

  // CP/M files browser
  type CpmInfoResp = Awaited<ReturnType<typeof api.getCpmInfo>>;
  let cpmDisk = $state<DiskImageInfo | null>(null);
  let cpmInfo = $state<CpmInfoResp | null>(null);
  let cpmFiles = $state<CpmFileInfo[]>([]);
  let cpmLoading = $state(false);
  let cpmError = $state<string | null>(null);
  let cpmUploading = $state(false);
  let cpmDragOver = $state(false);
  let cpmFileInputRef = $state<HTMLInputElement | null>(null);
  let cpmMounted = $derived(cpmInfo && cpmInfo.mounted !== false);

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function loadImages() {
    try {
      loading = true;
      const result = await api.listImagesDetailed({
        tags: activeTags,
        compatibleWith: compatProfile || undefined,
        hideIncompatible: !!compatProfile && hideIncompatible,
      });
      images = result.images;
      // Drop selections for images that are gone (deleted, renamed, filtered out server-side).
      const present = new Set(images.map((i) => i.name));
      if ([...selected].some((n) => !present.has(n))) selected = new Set([...selected].filter((n) => present.has(n)));
    } catch (err: any) {
      showToast(`Failed to load disk images: ${err.message}`, 'error');
    } finally {
      loading = false;
    }
  }

  async function cloneDisk(filename: string) {
    try {
      await api.cloneImage(filename);
      showToast(`Cloned ${filename}`, 'success');
      await Promise.all([loadImages(), loadTags()]);
    } catch (err: any) {
      showToast(`Clone failed: ${err.message}`, 'error');
    }
  }

  async function deleteDisk(filename: string) {
    if (!confirm(`Delete disk image "${filename}"? This cannot be undone.`)) return;
    try {
      await api.deleteImage(filename);
      showToast(`Deleted ${filename}`, 'success');
      await Promise.all([loadImages(), loadTags()]);
    } catch (err: any) {
      showToast(`Delete failed: ${err.message}`, 'error');
    }
  }

  /** True when the named image is mounted on any drive (matches on basename). */
  function isImageMounted(name: string): boolean {
    return drives.some(
      (d) => d.mounted && !!d.filename && d.filename.split(/[\\/]/).pop() === name
    );
  }

  function formatTimestamp(sqlTs: string): string {
    // SQLite CURRENT_TIMESTAMP is UTC "YYYY-MM-DD HH:MM:SS" with no zone.
    const parsed = new Date(sqlTs.replace(' ', 'T') + 'Z');
    return isNaN(parsed.getTime()) ? sqlTs : parsed.toLocaleString();
  }

  async function openSnapshots(image: DiskImageInfo) {
    snapshotDisk = image;
    newSnapshotLabel = '';
    await loadSnapshots();
  }

  async function loadSnapshots() {
    if (!snapshotDisk) return;
    try {
      snapshotsLoading = true;
      const result = await api.listSnapshots(snapshotDisk.name);
      snapshots = result.snapshots;
    } catch (err: any) {
      showToast(`Failed to load snapshots: ${err.message}`, 'error');
    } finally {
      snapshotsLoading = false;
    }
  }

  async function createSnapshotForDisk() {
    if (!snapshotDisk) return;
    try {
      creatingSnapshot = true;
      await api.createSnapshot(snapshotDisk.name, newSnapshotLabel.trim());
      showToast(`Snapshot of ${snapshotDisk.name} created`, 'success');
      newSnapshotLabel = '';
      await loadSnapshots();
    } catch (err: any) {
      showToast(`Snapshot failed: ${err.message}`, 'error');
    } finally {
      creatingSnapshot = false;
    }
  }

  async function restoreSnapshotForDisk(snap: SnapshotInfo) {
    if (!snapshotDisk) return;
    const label = snap.label || formatTimestamp(snap.created_at);
    if (!confirm(`Roll ${snapshotDisk.name} back to "${label}"? Current contents will be overwritten.`)) return;
    try {
      snapshotBusyId = snap.id;
      await api.restoreSnapshot(snapshotDisk.name, snap.id);
      showToast(`Rolled ${snapshotDisk.name} back to snapshot`, 'success');
      await loadImages();
    } catch (err: any) {
      showToast(`Rollback failed: ${err.message}`, 'error');
    } finally {
      snapshotBusyId = null;
    }
  }

  async function deleteSnapshotForDisk(snap: SnapshotInfo) {
    if (!snapshotDisk) return;
    const label = snap.label || formatTimestamp(snap.created_at);
    if (!confirm(`Delete snapshot "${label}"? This cannot be undone.`)) return;
    try {
      snapshotBusyId = snap.id;
      await api.deleteSnapshot(snapshotDisk.name, snap.id);
      showToast('Snapshot deleted', 'success');
      await loadSnapshots();
    } catch (err: any) {
      showToast(`Delete failed: ${err.message}`, 'error');
    } finally {
      snapshotBusyId = null;
    }
  }

  async function handleUpload(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = input.files;
    if (!files || files.length === 0) return;
    uploading = true;
    try {
      for (const file of files) {
        await api.uploadImage(file);
        showToast(`Uploaded ${file.name}`, 'success');
      }
      await loadImages();
    } catch (err: any) {
      showToast(`Upload failed: ${err.message}`, 'error');
    } finally {
      uploading = false;
      input.value = '';
    }
  }

  async function handleDrop(event: DragEvent) {
    event.preventDefault();
    dragOver = false;
    const dropped = event.dataTransfer?.files;
    if (!dropped || dropped.length === 0) return;
    // A dropped .zip is an archive to import (with metadata); the rest are images.
    const all = Array.from(dropped);
    const zip = all.find((f) => /\.zip$/i.test(f.name));
    if (zip) importFile = zip;
    const files = all.filter((f) => !/\.zip$/i.test(f.name));
    if (files.length === 0) return;
    uploading = true;
    try {
      for (const file of files) {
        await api.uploadImage(file);
        showToast(`Uploaded ${file.name}`, 'success');
      }
      await loadImages();
    } catch (err: any) {
      showToast(`Upload failed: ${err.message}`, 'error');
    } finally {
      uploading = false;
    }
  }

  function handleDragOver(event: DragEvent) { event.preventDefault(); dragOver = true; }
  function handleDragLeave() { dragOver = false; }

  async function saveEdit() {
    if (!editingNotes) return;
    const oldName = editingNotes.name;
    const newName = editFilename.trim();
    if (!newName) {
      showToast('Filename cannot be empty', 'warning');
      return;
    }
    if (newName.includes('/') || newName.includes('\\') || newName.includes('..')) {
      showToast('Filename cannot contain "/", "\\", or ".."', 'warning');
      return;
    }

    savingEdit = true;
    try {
      // Rename first (if changed). If this fails, don't touch notes.
      let resolvedName = oldName;
      if (newName !== oldName) {
        const res = await api.renameImage(oldName, newName);
        resolvedName = res.filename;
        showToast(`Renamed ${oldName} → ${resolvedName}`, 'success');
      }
      await api.updateImageNotes(resolvedName, editDescription, editNotesText);
      await api.setDiskPolicy(resolvedName, editPolicy);
      await api.setDiskTags(resolvedName, editTags);
      if (!reqIsEmpty(editReq)) {
        await api.setDiskRequirements(resolvedName, editReq);
      } else if (editHadReq) {
        await api.clearDiskRequirements(resolvedName);
      }
      if (newName === oldName) {
        showToast(`Saved ${resolvedName}`, 'success');
      }
      editingNotes = null;
      await Promise.all([loadImages(), loadTags()]);
    } catch (err: any) {
      showToast(`Save failed: ${err.message}`, 'error');
    } finally {
      savingEdit = false;
    }
  }

  async function openEditNotes(image: DiskImageInfo, tab: EditTab = 'general') {
    editingNotes = image;
    editTab = tab;
    editFilename = image.name;
    editDescription = image.description ?? '';
    editNotesText = image.notes ?? '';
    editPolicy = 'inherit';
    editTags = [...(image.tags ?? [])];
    editReq = { ...EMPTY_REQ };
    editHadReq = false;
    editRuns = [];
    draftProfile = '';
    editMetaLoading = true;
    const [policy, meta] = await Promise.allSettled([
      api.getDiskPolicy(image.name),
      api.getDiskMetadata(image.name),
      catalog.length ? Promise.resolve() : api.browseCatalog().then((c) => { catalog = c.cards; }),
      profiles.length ? Promise.resolve() : loadProfiles(),
    ]);
    editPolicy = policy.status === 'fulfilled' ? policy.value.onReadonlyWrite : 'inherit';
    if (meta.status === 'fulfilled') {
      editTags = meta.value.tags;
      editReq = meta.value.requirements ?? { ...EMPTY_REQ };
      editHadReq = !!meta.value.requirements;
      editRuns = meta.value.runs;
    } else {
      showToast(`Could not load metadata: ${meta.reason?.message ?? meta.reason}`, 'error');
    }
    editMetaLoading = false;
  }

  /** Replace the requirements in the editor with a draft built from hardware
   *  (a past run or a profile). Not saved until the operator presses Save. */
  async function draftRequirements(from: { runId: number } | { profileRef: string }) {
    if (!editingNotes) return;
    drafting = true;
    try {
      const { requirements } = await api.draftDiskRequirements(editingNotes.name, from);
      editReq = requirements;
      editTab = 'hardware';
      showToast('Draft loaded. Prune it, then Save.', 'info');
    } catch (err: any) {
      showToast(`Draft failed: ${err.message}`, 'error');
    } finally {
      drafting = false;
    }
  }

  function formatIso(iso: string): string {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? iso : d.toLocaleString();
  }

  async function createBlankDisk() {
    if (!newDiskName.trim()) {
      showToast('Enter a filename for the new disk image', 'warning');
      return;
    }
    try {
      await api.createImage(newDiskName.trim(), newDiskFormat, newDiskExtension);
      showToast(`Created ${newDiskName.trim()}${newDiskExtension}`, 'success');
      showCreateDialog = false;
      newDiskName = '';
      await loadImages();
    } catch (err: any) {
      showToast(`Create failed: ${err.message}`, 'error');
    }
  }

  // ---------------- CP/M file browser ----------------

  function cpmFormatName(f: CpmFileInfo): string {
    const name = f.filename.trimEnd();
    const ext = f.extension.trimEnd();
    return ext ? `${name}.${ext}` : name;
  }

  function cpmFileId(f: CpmFileInfo): string {
    return `${f.user}:${cpmFormatName(f)}`;
  }

  async function refreshCpm(filename: string) {
    cpmLoading = true;
    cpmError = null;
    try {
      const [info, list] = await Promise.all([
        api.getCpmInfo(filename),
        api.listCpmFiles(filename),
      ]);
      cpmInfo = info;
      cpmFiles = list.files;
    } catch (err: any) {
      cpmError = err.message;
      cpmFiles = [];
      cpmInfo = null;
    } finally {
      cpmLoading = false;
    }
  }

  function openCpmBrowser(image: DiskImageInfo) {
    cpmDisk = image;
    cpmInfo = null;
    cpmFiles = [];
    cpmError = null;
    refreshCpm(image.name);
  }

  function closeCpmBrowser() {
    cpmDisk = null;
    cpmInfo = null;
    cpmFiles = [];
    cpmError = null;
    cpmDragOver = false;
  }

  async function downloadCpmFile(f: CpmFileInfo) {
    if (!cpmDisk) return;
    try {
      const res = await api.downloadCpmFile(cpmDisk.name, cpmFileId(f));
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(body.error || res.statusText);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = cpmFormatName(f);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err: any) {
      showToast(`Download failed: ${err.message}`, 'error');
    }
  }

  async function deleteCpmFile(f: CpmFileInfo) {
    if (!cpmDisk) return;
    if (cpmMounted) {
      showToast('Unmount the disk before modifying files', 'warning');
      return;
    }
    const label = cpmFormatName(f);
    if (!confirm(`Delete CP/M file "${label}" from ${cpmDisk.name}?`)) return;
    try {
      await api.deleteCpmFile(cpmDisk.name, cpmFileId(f));
      showToast(`Deleted ${label}`, 'success');
      await refreshCpm(cpmDisk.name);
    } catch (err: any) {
      showToast(`Delete failed: ${err.message}`, 'error');
    }
  }

  async function formatCpmDisk() {
    if (!cpmDisk) return;
    if (cpmMounted) {
      showToast('Unmount the disk before formatting', 'warning');
      return;
    }
    const ok = confirm(
      `Format ${cpmDisk.name}?\n\n` +
      `This will erase every file on the disk and lay down a fresh CP/M layout. ` +
      `This cannot be undone.`,
    );
    if (!ok) return;
    try {
      await api.formatImage(cpmDisk.name);
      showToast(`Formatted ${cpmDisk.name}`, 'success');
      await refreshCpm(cpmDisk.name);
    } catch (err: any) {
      showToast(`Format failed: ${err.message}`, 'error');
    }
  }

  async function uploadCpmFiles(files: FileList | File[]) {
    if (!cpmDisk) return;
    if (cpmMounted) {
      showToast('Unmount the disk before uploading files', 'warning');
      return;
    }
    if (!files || files.length === 0) return;
    cpmUploading = true;
    try {
      for (const file of files) {
        await api.uploadCpmFile(cpmDisk.name, file);
        showToast(`Uploaded ${file.name}`, 'success');
      }
      await refreshCpm(cpmDisk.name);
    } catch (err: any) {
      showToast(`Upload failed: ${err.message}`, 'error');
    } finally {
      cpmUploading = false;
    }
  }

  function handleCpmUpload(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files) uploadCpmFiles(input.files);
    input.value = '';
  }

  function handleCpmDrop(event: DragEvent) {
    event.preventDefault();
    cpmDragOver = false;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) uploadCpmFiles(files);
  }

  function handleCpmDragOver(event: DragEvent) {
    event.preventDefault();
    if (!cpmMounted) cpmDragOver = true;
  }

  function handleCpmDragLeave() {
    cpmDragOver = false;
  }

  onMount(() => {
    loadImages();
    loadTags();
    loadProfiles();
    try { showMigrationHint = localStorage.getItem('fdc.disksMigrationSeen') !== '1'; } catch { /* private mode */ }
  });
</script>

{#snippet headerActions()}
  <Button variant="ghost" icon="refresh" onclick={loadImages}>Refresh</Button>
  <Button variant="ghost" icon="upload" disabled={uploading} onclick={() => fileInputRef?.click()}>
    {uploading ? 'Uploading…' : 'Upload'}
  </Button>
  <Button variant="ghost" icon="unarchive" onclick={() => importInputRef?.click()}>Import zip</Button>
  <Button variant="filled" icon="add" onclick={() => (showCreateDialog = !showCreateDialog)}>New disk</Button>
  <input
    type="file"
    accept=".zip"
    style="display: none;"
    bind:this={importInputRef}
    onchange={handleImportPick}
  />
  <input
    type="file"
    accept=".img,.dsk,.cpm,.raw,.IMD,.imd"
    multiple
    style="display: none;"
    bind:this={fileInputRef}
    onchange={handleUpload}
  />
{/snippet}

<PageHeader
  eyebrow="Operate · Disk Library"
  title="Disk Library"
  subtitle="Your disk images — the files themselves. Create, upload, snapshot, edit CP/M contents. To mount a disk into the machine, head to Drive Bays. Drag .img / .dsk files here to upload, or a .zip export to import images with their metadata."
  actions={headerActions}
/>

<div class="fdc-page-body" style="display: flex; flex-direction: column; gap: 20px;">
  {#if showMigrationHint}
    <Card>
      <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 18px; color: var(--fg-2); font: var(--text-body-sm);">
        <Icon name="info" size={18} />
        <span style="flex: 1; min-width: 200px;">
          Mounting disks now lives on the <strong>Drive Bays</strong> page. This is the library — the image files themselves.
        </span>
        <Button variant="tonal" size="sm" icon="save" onclick={() => onNavigate?.('drives')}>Go to Drive Bays</Button>
        <Button variant="ghost" size="sm" onclick={dismissMigration}>Got it</Button>
      </div>
    </Card>
  {/if}

  <!-- Create disk inline form -->
  {#if showCreateDialog}
    <Card raised>
      <div style="padding: 16px;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
          <LabelStrip>Create blank disk</LabelStrip>
          <IconButton icon="close" size={16} title="Close" onclick={() => (showCreateDialog = false)} />
        </div>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr)); gap: 12px; align-items: end;">
          <div>
            <label class="fdc-label-strip" for="new-disk-name" style="display: block; margin-bottom: 4px;">Filename</label>
            <Input id="new-disk-name" placeholder="mydisk" bind:value={newDiskName} />
          </div>
          <div>
            <label class="fdc-label-strip" for="new-disk-format" style="display: block; margin-bottom: 4px;">Format</label>
            <Select id="new-disk-format" bind:value={newDiskFormat}>
              <option value="8inch">8-inch floppy (330 KB)</option>
              <option value="minidisk">5.25" mini-disk (75 KB)</option>
              <option value="8mb">8 MB hard disk (7.8 MB)</option>
            </Select>
          </div>
          <div>
            <label class="fdc-label-strip" for="new-disk-ext" style="display: block; margin-bottom: 4px;">Extension</label>
            <Select id="new-disk-ext" bind:value={newDiskExtension}>
              <option value=".img">.img</option>
              <option value=".dsk">.dsk</option>
              <option value=".cpm">.cpm</option>
            </Select>
          </div>
          <Button variant="filled" icon="check" onclick={createBlankDisk}>Create</Button>
        </div>
      </div>
    </Card>
  {/if}

  <!-- Image library -->
  <Card>
    <div
      bind:this={libraryEl}
      role="region"
      aria-label="Disk image library"
      ondragover={handleDragOver}
      ondragleave={handleDragLeave}
      ondrop={handleDrop}
      style="
        padding: 16px;
        {dragOver ? 'border: 1px dashed var(--accent); border-radius: var(--radius-lg);' : ''}
      "
    >
      <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px;">
        <LabelStrip>Disk image library</LabelStrip>
        <div style="flex: 1; min-width: min(200px, 100%);">
          <Input
            variant="search"
            placeholder="Filter images…"
            bind:value={searchQuery}
            oninput={() => { if ($route.params.focus) setParams({ focus: null }); }}
          />
        </div>
      </div>

      <div class="lib-filters">
        {#if allTags.length}
          <div class="tag-filters" role="group" aria-label="Filter by tag">
            {#each allTags as t (t.tag)}
              {@const on = activeTags.some((a) => a.toLowerCase() === t.tag.toLowerCase())}
              <button
                type="button"
                class="filter-chip"
                class:active={on}
                aria-pressed={on}
                onclick={() => toggleTagFilter(t.tag)}
              >
                {t.tag}<span class="count">{t.count}</span>
              </button>
            {/each}
          </div>
        {/if}
        <div class="compat-filter">
          <label class="fdc-label-strip" for="compat-profile">Check against</label>
          <div class="grow-select">
            <Select id="compat-profile" bind:value={compatProfile} onchange={() => loadImages()}>
              <option value="">No profile</option>
              {#each profiles as p (p.id)}
                <option value={p.id}>{p.name} · v{p.version}</option>
              {/each}
            </Select>
          </div>
          {#if compatProfile}
            <label class="hide-incompat">
              <input type="checkbox" bind:checked={hideIncompatible} onchange={() => loadImages()} />
              Hide incompatible
            </label>
          {/if}
          {#if hasLibraryFilter}
            <Button variant="ghost" size="sm" icon="filter_alt_off" onclick={clearLibraryFilters}>Clear</Button>
          {/if}
        </div>
      </div>

      {#if dragOver}
        <div
          style="
            padding: 32px;
            text-align: center;
            border: 2px dashed var(--accent);
            border-radius: var(--radius-md);
            margin-bottom: 12px;
            color: var(--accent);
            font: var(--text-body);
          "
        >
          Drop disk image files here
        </div>
      {/if}

      {#if loading}
        <EmptyState loading compact>Loading disk images…</EmptyState>
      {:else if filteredImages.length === 0}
        <EmptyState icon="save" compact>
          {searchQuery || hasLibraryFilter ? 'No images match your filter.' : 'No disk images found. Upload or create one to get started.'}
        </EmptyState>
      {:else}
        {#if selected.size > 0}
          <div class="select-bar" role="region" aria-label="Selected images">
            <span>{selected.size} selected</span>
            <Button variant="tonal" size="sm" icon="archive" onclick={() => exportImages([...selected])}>Export zip</Button>
            <Button variant="ghost" size="sm" onclick={() => (selected = new Set())}>Clear selection</Button>
          </div>
        {/if}
        <div style="overflow-x: auto;">
          <table style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr style="border-bottom: 1px solid var(--border-1);">
                <th style="width: 1%; padding: 8px 4px 8px 8px;">
                  <input
                    type="checkbox"
                    aria-label="Select all shown images"
                    checked={allFilteredSelected}
                    indeterminate={selected.size > 0 && !allFilteredSelected}
                    onchange={toggleSelectAll}
                  />
                </th>
                <th class="fdc-label-strip" style="text-align: left; padding: 8px;">Name</th>
                <th class="fdc-label-strip" style="text-align: right; padding: 8px;">Size</th>
                <th class="fdc-label-strip hidden md:table-cell" style="text-align: left; padding: 8px;">Description</th>
                {#if compatProfile}
                  <th class="fdc-label-strip" style="text-align: left; padding: 8px;">Fit</th>
                {/if}
                <th class="fdc-label-strip" style="text-align: right; padding: 8px;">Actions</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredImages as img (img.name)}
                <tr style="border-bottom: 1px solid var(--border-1); transition: background var(--dur-medium) var(--ease-standard); {img.name === focusName ? 'background: var(--accent-bg);' : ''}">
                  <td style="padding: 8px 4px 8px 8px; vertical-align: top;">
                    <input
                      type="checkbox"
                      aria-label="Select {img.name}"
                      checked={selected.has(img.name)}
                      onchange={() => toggleSelected(img.name)}
                    />
                  </td>
                  <td class="fdc-mono" style="padding: 8px; font-size: 12px; color: var(--fg-1);">
                    <span
                      style="display: inline-block; max-width: 16rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom;"
                      title={img.name}
                    >
                      {img.name}
                    </span>
                    {#if (img.tags?.length ?? 0) > 0 || img.hasRequirements}
                      <div class="row-tags">
                        {#if img.hasRequirements}
                          <button type="button" class="hw-mark" title="Hardware requirements recorded" onclick={() => openEditNotes(img, 'hardware')}>
                            <Icon name="memory" size={14} />
                          </button>
                        {/if}
                        {#each img.tags ?? [] as tag (tag)}
                          <button type="button" class="row-tag" title="Filter by {tag}" onclick={() => toggleTagFilter(tag)}>{tag}</button>
                        {/each}
                      </div>
                    {/if}
                  </td>
                  <td class="fdc-mono" style="padding: 8px; text-align: right; color: var(--fg-2); font-size: 11px; white-space: nowrap;">
                    {formatSize(img.size)}
                  </td>
                  <td class="hidden md:table-cell" style="padding: 8px; color: var(--fg-2); font: var(--text-body-sm);">
                    <span
                      style="display: inline-block; max-width: 22rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom;"
                      title={img.description ?? ''}
                    >
                      {img.description || '—'}
                    </span>
                  </td>
                  {#if compatProfile}
                    <td style="padding: 8px; white-space: nowrap;">
                      {#if img.compat}
                        <CompatBadge compat={img.compat} />
                      {/if}
                      {#if img.ranWithThisProfile}
                        <span class="ran-mark" title="Has run with this profile before"><Icon name="history" size={14} /></span>
                      {/if}
                    </td>
                  {/if}
                  <td style="padding: 8px; text-align: right;">
                    <div style="display: inline-flex; align-items: center; gap: 4px;">
                      <IconButton icon="folder_open" size={16} title="Browse CP/M files (experimental)" onclick={() => openCpmBrowser(img)} />
                      <IconButton icon="history" size={18} title="Snapshots" onclick={() => openSnapshots(img)} />
                      <IconButton icon="content_copy" size={16} title="Clone image" onclick={() => cloneDisk(img.name)} />
                      <IconButton icon="archive" size={16} title="Export with metadata (.zip)" onclick={() => exportImages([img.name])} />
                      <IconButton icon="edit_note" size={18} title="Edit details, tags & hardware" onclick={() => openEditNotes(img)} />
                      <IconButton icon="delete" size={16} title="Delete image" onclick={() => deleteDisk(img.name)} />
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="fdc-label-strip" style="margin-top: 8px; text-transform: none; letter-spacing: 0; color: var(--fg-3);">
          {filteredImages.length} image{filteredImages.length === 1 ? '' : 's'}{searchQuery ? ` matching "${searchQuery}"` : ''}
        </div>
      {/if}
    </div>
  </Card>
</div>

{#if importFile}
  <ImportArchiveModal
    file={importFile}
    onClose={() => (importFile = null)}
    onImported={() => { loadImages(); loadTags(); }}
  />
{/if}

<!-- Edit notes modal -->
{#if editingNotes}
  <Modal title="Edit · {editingNotes.name}" icon="edit" size="xl" busy={savingEdit} onClose={() => (editingNotes = null)}>
    <div class="edit-tabs" role="tablist" aria-label="Disk image details">
      {#each [['general', 'General'], ['tags', 'Tags'], ['hardware', 'Hardware'], ['history', 'History']] as [key, label] (key)}
        <button
          type="button"
          role="tab"
          class="edit-tab"
          class:active={editTab === key}
          aria-selected={editTab === key}
          onclick={() => (editTab = key as EditTab)}
        >
          {label}
          {#if key === 'tags' && editTags.length}<span class="count">{editTags.length}</span>{/if}
          {#if key === 'hardware' && !reqIsEmpty(editReq)}<span class="count">{editReq.cards.length + (editReq.cpuKind ? 1 : 0) + (editReq.minRamKB ? 1 : 0)}</span>{/if}
          {#if key === 'history' && editRuns.length}<span class="count">{editRuns.length}</span>{/if}
        </button>
      {/each}
    </div>

    {#if editTab === 'general'}
      <div>
        <label class="fdc-label-strip" for="edit-filename" style="display: block; margin-bottom: 4px;">Filename</label>
        <Input id="edit-filename" placeholder="disk.dsk" bind:value={editFilename} />
        <div class="fdc-label-strip" style="margin-top: 4px; text-transform: none; letter-spacing: 0; color: var(--fg-3);">
          Renames the file on disk. Fails if the image is mounted on a drive.
        </div>
      </div>
      <div>
        <label class="fdc-label-strip" for="edit-desc" style="display: block; margin-bottom: 4px;">Description</label>
        <Input id="edit-desc" placeholder="Short description…" bind:value={editDescription} />
      </div>
      <div>
        <label class="fdc-label-strip" for="edit-notes" style="display: block; margin-bottom: 4px;">Notes</label>
        <TextArea id="edit-notes" rows={4} placeholder="Additional notes…" bind:value={editNotesText} />
      </div>
      <div>
        <label class="fdc-label-strip" for="edit-policy" style="display: block; margin-bottom: 4px;">On write to read-only</label>
        <Select id="edit-policy" bind:value={editPolicy}>
          <option value="inherit">Inherit (use global default)</option>
          <option value="error">Error — refuse writes (write-protect)</option>
          <option value="transient">Transient — copy-on-write, changes discarded on unmount</option>
        </Select>
        <div class="fdc-label-strip" style="margin-top: 4px; text-transform: none; letter-spacing: 0; color: var(--fg-3);">
          "Transient" lets the guest write to a throwaway copy while this image stays pristine.
        </div>
      </div>
    {:else if editTab === 'tags'}
      <div>
        <label class="fdc-label-strip" for="edit-tags" style="display: block; margin-bottom: 4px;">Tags</label>
        <TagInput id="edit-tags" tags={editTags} suggestions={allTags.map((t) => t.tag)} onchange={(t) => (editTags = t)} />
        <div class="fdc-label-strip" style="margin-top: 4px; text-transform: none; letter-spacing: 0; color: var(--fg-3);">
          Free-form labels for organizing and filtering the library: OS, purpose, source. Press Enter or comma to add.
        </div>
      </div>
    {:else if editTab === 'hardware'}
      <div class="fdc-label-strip" style="text-transform: none; letter-spacing: 0; color: var(--fg-3);">
        What this image needs to boot. Disk images usually have their I/O configuration built in, so pin the
        config values the BIOS depends on (e.g. the serial card's port). The Disks list and the profile disk
        picker use this to show which machines can run the image.
      </div>
      {#if editMetaLoading}
        <EmptyState loading compact>Loading…</EmptyState>
      {:else}
        <div class="draft-row">
          <div class="grow-select">
            <Select id="draft-profile" bind:value={draftProfile}>
              <option value="">Draft from a profile…</option>
              {#each profiles as p (p.id)}
                <option value={p.id}>{p.name} · v{p.version}</option>
              {/each}
            </Select>
          </div>
          <Button
            variant="tonal"
            size="sm"
            icon="auto_fix_high"
            disabled={!draftProfile || drafting}
            onclick={() => draftRequirements({ profileRef: draftProfile })}
          >
            {drafting ? 'Drafting…' : 'Draft'}
          </Button>
          {#if !reqIsEmpty(editReq)}
            <Button variant="ghost" size="sm" icon="clear_all" onclick={() => (editReq = { cards: [] })}>Clear all</Button>
          {/if}
        </div>
        <DiskRequirementsEditor value={editReq} {catalog} onchange={(r) => (editReq = r)} />
      {/if}
    {:else if editTab === 'history'}
      {#if editMetaLoading}
        <EmptyState loading compact>Loading…</EmptyState>
      {:else if editRuns.length === 0}
        <EmptyState icon="history" compact>
          This image hasn't been started in a virtual machine yet. Each launch with it mounted is recorded here.
        </EmptyState>
      {:else}
        <div class="fdc-label-strip" style="text-transform: none; letter-spacing: 0; color: var(--fg-3);">
          Machines this image ran in, newest first. Outcomes are advisory session postmortems, not verified facts.
        </div>
        <ul class="runs">
          {#each editRuns as run (run.id)}
            <li class="run">
              <div class="run-main">
                <span class="fdc-mono run-profile">{run.profileRef}</span>
                <span class="run-meta">drive {run.drive}{run.readonly ? ' · RO' : ''} · {formatIso(run.startedAt)}</span>
              </div>
              {#if run.postmortem?.outcome}
                <Chip
                  size="sm"
                  color={run.postmortem.outcome === 'booted_cleanly' || run.postmortem.outcome === 'operator_aborted' ? 'green' : run.postmortem.outcome === 'unclear' ? undefined : 'amber'}
                  title="Advisory judgment (Jev postmortem){run.postmortem.confidence != null ? ` · ${Math.round(run.postmortem.confidence * 100)}% confident` : ''}"
                >
                  {run.postmortem.outcome.replace(/_/g, ' ')}{run.postmortem.confidence != null ? ` · ${Math.round(run.postmortem.confidence * 100)}%` : ''}
                </Chip>
              {/if}
              {#if run.profileRef !== 'inline'}
                <Button
                  variant="ghost"
                  size="sm"
                  icon="auto_fix_high"
                  disabled={drafting}
                  onclick={() => draftRequirements({ runId: run.id })}
                >
                  Use as requirements
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
    {#snippet footer()}
      <Button variant="ghost" disabled={savingEdit} onclick={() => (editingNotes = null)}>Cancel</Button>
      <Button variant="filled" icon="check" disabled={savingEdit} onclick={saveEdit}>
        {savingEdit ? 'Saving…' : 'Save'}
      </Button>
    {/snippet}
  </Modal>
{/if}

<!-- Snapshots modal -->
{#if snapshotDisk}
  <Modal title="Snapshots · {snapshotDisk.name}" icon="photo_camera" size="lg" onClose={() => (snapshotDisk = null)}>
    <!-- Create -->
    <div style="display: flex; gap: 8px; align-items: flex-end;">
      <div style="flex: 1; min-width: 0;">
        <label class="fdc-label-strip" for="snap-label" style="display: block; margin-bottom: 4px;">New snapshot label (optional)</label>
        <Input id="snap-label" placeholder="e.g. before format" bind:value={newSnapshotLabel} />
      </div>
      <Button variant="filled" icon="photo_camera" disabled={creatingSnapshot} onclick={createSnapshotForDisk}>
        {creatingSnapshot ? 'Saving…' : 'Snapshot'}
      </Button>
    </div>

    {#if snapshotDiskMounted}
      <div class="fdc-label-strip" style="text-transform: none; letter-spacing: 0; color: var(--fg-3); display: flex; align-items: center; gap: 6px;">
        <Icon name="info" size={14} />
        Mounted on a drive — rollback is disabled. Unmount to roll back.
      </div>
    {/if}

    <!-- List -->
    {#if snapshotsLoading}
      <EmptyState loading compact>Loading snapshots…</EmptyState>
    {:else if snapshots.length === 0}
      <EmptyState icon="photo_camera" compact>No snapshots yet. Create one above.</EmptyState>
    {:else}
      <div style="display: flex; flex-direction: column; gap: 8px;">
        {#each snapshots as snap (snap.id)}
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border-1); border-radius: var(--radius-md);">
            <div style="min-width: 0;">
              <div style="color: var(--fg-1); font: var(--text-body-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                {snap.label || 'Untitled snapshot'}
              </div>
              <div class="fdc-mono" style="font-size: 10px; color: var(--fg-3);">
                {formatTimestamp(snap.created_at)} · {formatSize(snap.size_bytes)}
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 4px; flex: 0 0 auto;">
              <IconButton
                icon="restore"
                size={18}
                title={snapshotDiskMounted ? 'Unmount to roll back' : 'Roll back to this snapshot'}
                disabled={snapshotDiskMounted || snapshotBusyId === snap.id}
                onclick={() => restoreSnapshotForDisk(snap)}
              />
              <IconButton
                icon="delete"
                size={16}
                title="Delete snapshot"
                disabled={snapshotBusyId === snap.id}
                onclick={() => deleteSnapshotForDisk(snap)}
              />
            </div>
          </div>
        {/each}
      </div>
    {/if}

    {#snippet footer()}
      <Button variant="ghost" onclick={() => (snapshotDisk = null)}>Close</Button>
    {/snippet}
  </Modal>
{/if}


<!-- CP/M files browser modal (experimental) -->
{#if cpmDisk}
  <div
    role="dialog"
    aria-modal="true"
    aria-label="Browse CP/M files"
    tabindex="-1"
    onkeydown={(e: KeyboardEvent) => { if (e.key === 'Escape') closeCpmBrowser(); }}
    style="
      position: fixed;
      inset: 0;
      z-index: 50;
      background: var(--surface-overlay);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    "
  >
    <button
      type="button"
      onclick={closeCpmBrowser}
      aria-label="Close"
      style="position: absolute; inset: 0; background: transparent; border: none; cursor: default;"
    ></button>
    <div
      role="document"
      style="
        position: relative;
        background: var(--surface-raised);
        border: 1px solid var(--border-2);
        border-radius: var(--radius-lg);
        box-shadow: var(--elev-4);
        width: 100%;
        max-width: 720px;
        max-height: 85vh;
        padding: 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
        overflow: hidden;
      "
    >
      <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;">
        <div style="min-width: 0;">
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <LabelStrip>CP/M files</LabelStrip>
            <Chip color="amber" icon="science">Experimental</Chip>
          </div>
          <h3
            class="fdc-mono"
            style="font-size: 16px; color: var(--accent); margin: 4px 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
            title={cpmDisk.name}
          >
            {cpmDisk.name}
          </h3>
        </div>
        <div style="display: flex; align-items: center; gap: 4px;">
          <IconButton
            icon="restart_alt"
            size={18}
            title={cpmMounted ? 'Unmount before formatting' : 'Format disk (erases everything)'}
            disabled={!!cpmMounted}
            onclick={formatCpmDisk}
          />
          <IconButton icon="close" size={18} title="Close" onclick={closeCpmBrowser} />
        </div>
      </div>

      <!-- Experimental + safety notice -->
      <div
        style="
          padding: 10px 12px;
          background: color-mix(in oklab, var(--accent) 10%, var(--surface-raised));
          border: 1px solid color-mix(in oklab, var(--accent) 30%, var(--border-1));
          border-radius: var(--radius-md);
          font: var(--text-body-sm);
          color: var(--fg-2);
          line-height: 1.5;
        "
      >
        <strong style="color: var(--fg-1);">Experimental.</strong>
        This editor walks the CP/M filesystem inside the image and writes
        directly to the .dsk on disk. Back up images before making changes.
        Uploads and deletes are blocked while the image is mounted on a drive.
      </div>

      <!-- Status bar -->
      {#if cpmLoading && !cpmInfo}
        <div style="font: var(--text-body-sm); color: var(--fg-3);">Loading CP/M filesystem…</div>
      {:else if cpmError}
        <div
          style="
            padding: 10px 12px;
            background: var(--error-container);
            border: 1px solid color-mix(in oklab, var(--error) 35%, var(--border-1));
            border-radius: var(--radius-md);
            font: var(--text-body-sm);
            color: var(--fg-1);
          "
        >
          Could not read CP/M filesystem: {cpmError}
        </div>
      {:else if cpmInfo}
        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
          {#if cpmMounted}
            <Chip color="amber" icon="lock">Mounted on drive {cpmInfo.mounted} (read-only)</Chip>
          {:else}
            <Chip color="green" icon="lock_open">Unmounted (writable)</Chip>
          {/if}
          <Chip>{cpmFiles.length} file{cpmFiles.length === 1 ? '' : 's'}</Chip>
          <Chip>{formatSize(cpmInfo.freeSpace.usedBytes)} used</Chip>
          <Chip>{formatSize(cpmInfo.freeSpace.freeBytes)} free</Chip>
          <Chip>{cpmInfo.freeSpace.directoryEntriesFree}/{cpmInfo.freeSpace.directoryEntriesTotal} dir slots free</Chip>
        </div>
      {/if}

      <!-- File list -->
      <div style="flex: 1; min-height: 0; overflow-y: auto; border: 1px solid var(--border-1); border-radius: var(--radius-md);">
        {#if cpmFiles.length === 0 && !cpmLoading && !cpmError}
          <div style="padding: 24px; text-align: center; font: var(--text-body-sm); color: var(--fg-3);">
            No CP/M files on this image.
          </div>
        {:else if cpmFiles.length > 0}
          <table style="width: 100%; border-collapse: collapse;">
            <thead style="position: sticky; top: 0; background: var(--surface-raised); z-index: 1;">
              <tr style="border-bottom: 1px solid var(--border-1);">
                <th class="fdc-label-strip" style="text-align: left; padding: 8px 12px;">User</th>
                <th class="fdc-label-strip" style="text-align: left; padding: 8px 12px;">Filename</th>
                <th class="fdc-label-strip" style="text-align: right; padding: 8px 12px;">Size</th>
                <th class="fdc-label-strip" style="text-align: left; padding: 8px 12px;">Attrs</th>
                <th class="fdc-label-strip" style="text-align: right; padding: 8px 12px;">Actions</th>
              </tr>
            </thead>
            <tbody>
              {#each cpmFiles as f (cpmFileId(f))}
                <tr style="border-bottom: 1px solid var(--border-1);">
                  <td class="fdc-mono" style="padding: 6px 12px; font-size: 11px; color: var(--fg-3);">{f.user}</td>
                  <td class="fdc-mono" style="padding: 6px 12px; font-size: 12px; color: var(--fg-1);">
                    {cpmFormatName(f)}
                  </td>
                  <td class="fdc-mono" style="padding: 6px 12px; text-align: right; font-size: 11px; color: var(--fg-2); white-space: nowrap;">
                    {formatSize(f.size)}
                  </td>
                  <td style="padding: 6px 12px;">
                    <div style="display: inline-flex; gap: 4px;">
                      {#if f.readonly}<Chip color="amber">RO</Chip>{/if}
                      {#if f.system}<Chip color="cyan">SYS</Chip>{/if}
                      {#if !f.readonly && !f.system}<span style="color: var(--fg-3); font-size: 11px;">—</span>{/if}
                    </div>
                  </td>
                  <td style="padding: 6px 12px; text-align: right; white-space: nowrap;">
                    <IconButton icon="download" size={16} title="Download" onclick={() => downloadCpmFile(f)} />
                    <IconButton
                      icon="delete"
                      size={16}
                      title={cpmMounted ? 'Unmount to delete' : 'Delete from disk'}
                      disabled={!!cpmMounted}
                      onclick={() => deleteCpmFile(f)}
                    />
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </div>

      <!-- Upload zone -->
      <div
        role="region"
        aria-label="Upload file to CP/M image"
        ondragover={handleCpmDragOver}
        ondragleave={handleCpmDragLeave}
        ondrop={handleCpmDrop}
        style="
          padding: 14px;
          text-align: center;
          border: 1px dashed {cpmDragOver ? 'var(--accent)' : 'var(--border-2)'};
          border-radius: var(--radius-md);
          color: {cpmMounted ? 'var(--fg-3)' : 'var(--fg-2)'};
          font: var(--text-body-sm);
          background: {cpmDragOver ? 'color-mix(in oklab, var(--accent) 8%, transparent)' : 'transparent'};
          {cpmMounted ? 'opacity: 0.6;' : ''}
        "
      >
        {#if cpmMounted}
          Eject this disk from drive {cpmInfo?.mounted} to upload files.
        {:else if cpmUploading}
          Uploading…
        {:else}
          Drop a file here, or
          <button
            type="button"
            onclick={() => cpmFileInputRef?.click()}
            style="background: none; border: none; color: var(--accent); cursor: pointer; font: inherit; text-decoration: underline; padding: 0;"
          >
            choose a file
          </button>
          to add it to the CP/M filesystem. Filename is auto-shortened to 8.3.
        {/if}
        <input
          type="file"
          bind:this={cpmFileInputRef}
          onchange={handleCpmUpload}
          style="display: none;"
        />
      </div>

      <div style="display: flex; justify-content: flex-end; gap: 8px;">
        <Button variant="ghost" icon="refresh" onclick={() => cpmDisk && refreshCpm(cpmDisk.name)} disabled={cpmLoading}>
          Refresh
        </Button>
        <Button variant="filled" onclick={closeCpmBrowser}>Close</Button>
      </div>
    </div>
  </div>
{/if}

<style>
  .select-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 8px;
    padding: 6px 10px;
    border-radius: var(--radius-md);
    background: var(--accent-bg);
    color: var(--accent);
    font: var(--text-body-sm);
    font-weight: 600;
  }
  .select-bar > span {
    margin-right: auto;
  }
  .lib-filters {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 12px;
  }
  .tag-filters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filter-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 0 var(--space-3);
    background: var(--surface);
    border: 1px solid var(--border-2);
    border-radius: var(--radius-full);
    color: var(--fg-2);
    font: var(--text-label);
    cursor: pointer;
  }
  .filter-chip:hover {
    border-color: var(--border-3);
    color: var(--fg-1);
  }
  /* Active = fill + check glyph + weight, never color alone. */
  .filter-chip.active {
    background: var(--accent-bg);
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
  .filter-chip.active::before {
    content: 'check';
    font-family: 'Material Symbols Rounded';
    font-size: 16px;
    line-height: 1;
  }
  .count {
    font-family: var(--font-data);
    font-size: 10px;
    color: var(--fg-3);
  }
  .compat-filter {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .hide-incompat {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--fg-2);
    font: var(--text-body-sm);
    cursor: pointer;
  }
  .row-tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-top: 4px;
  }
  .row-tag {
    padding: 1px 8px;
    border: 1px solid var(--border-2);
    border-radius: var(--radius-full);
    background: transparent;
    color: var(--fg-2);
    font: var(--text-label);
    font-size: 10px;
    cursor: pointer;
  }
  .row-tag:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  .hw-mark,
  .ran-mark {
    display: inline-flex;
    align-items: center;
    padding: 1px;
    border: none;
    background: transparent;
    color: var(--info);
    cursor: pointer;
    vertical-align: middle;
  }
  .ran-mark {
    cursor: default;
    color: var(--fg-3);
    margin-left: 4px;
  }
  /* Pinned to the top of the scrolling modal body so the tabs stay reachable
     in a long requirements list. Negative offsets cancel the body padding. */
  .edit-tabs {
    position: sticky;
    top: calc(-1 * var(--space-4));
    /* The modal body is a flex column; overflow-x would otherwise let it squash this bar. */
    flex-shrink: 0;
    z-index: 2;
    margin: calc(-1 * var(--space-4)) calc(-1 * var(--space-4)) 0;
    padding: var(--space-2) var(--space-4) 0;
    display: flex;
    gap: 2px;
    border-bottom: 1px solid var(--border-1);
    background: var(--surface-raised);
    overflow-x: auto;
  }
  .grow-select {
    flex: 1;
    min-width: min(14rem, 100%);
    max-width: 26rem;
  }
  .edit-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border: none;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: var(--fg-2);
    font: var(--text-label);
    cursor: pointer;
    white-space: nowrap;
  }
  .edit-tab:hover {
    color: var(--fg-1);
  }
  .edit-tab.active {
    color: var(--accent);
    border-bottom-color: var(--accent);
    font-weight: 600;
  }
  .draft-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-1);
    border-radius: var(--radius-md);
  }
  .run {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border-1);
  }
  .run:last-child {
    border-bottom: none;
  }
  .run-main {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 10rem;
  }
  .run-profile {
    font-size: 12px;
    color: var(--fg-1);
  }
  .run-meta {
    font: var(--text-body-sm);
    color: var(--fg-3);
  }
</style>
