# fdcplus-web

Altair 8800 FDC+ Serial Drive Server: serves virtual floppy/hard-disk images to
a real (or emulated) Altair over serial or a WebSocket FDC transport, with a
Svelte web UI, a REST API, and an MCP server.

> **AI agents:** see `_bmad-output/project-context.md` for the full
> implementation ruleset (stack versions, the CJS↔ESM split, DI/service
> conventions, testing contracts, security guards, and copy-on-write
> semantics). This file remains authoritative for the config-layering and
> "keep" conventions below.

## Configuration conventions

Settings live at two layers, and the layer decides *where* they are managed:

- **Global defaults → CLI flags + config files** (`/etc/bitsby8/bitsby8.config`,
  `{dataDir}/bitsby8.overrides.json`; legacy `fdcsds`/`fdcplus` names are still
  read as fallbacks). Treat these as **installation-time
  defaults**. Section PUTs (`PUT /api/config/:section`) persist to the override
  file and are **restart-required** — they do not live-mutate the running
  daemon. Do not reach for the CLI/config file to change day-to-day behavior;
  it's for provisioning the box.
- **Runtime, operator-facing settings → the web UI + REST/MCP**, backed by the
  SQLite database (`{dataDir}/bitsby8.db`; a legacy `fdcplus.db` is renamed on
  first start). These apply live. Per-image settings
  (notes, read-only-write policy, snapshots) live here and override the global
  default.

When adding an operator-facing setting, prefer a live, DB-backed control surfaced
in the UI over a config-file knob. Reserve config-file/CLI knobs for global
install-time defaults.

### Read-only-write policy (transient copy-on-write) — worked example

- Global default: `readonlyWritePolicy` (`error` | `transient`) in the Serial
  config section — install-time default, managed from the **Disks page settings
  modal** in the UI (restart-required).
- Per-image override: `disk_policies` table (`inherit` | `error` | `transient`),
  managed live from the disk's Edit modal; per-image wins over the global default.

### Migration slots collide across branches

`schema_version` tracks migrations by **positional index** into `MIGRATIONS`, so two
branches that each append a migration both claim the same slot. A database advanced on
one branch then records slot N as applied while *this* branch's migration N is a
different statement — which is skipped forever and then fails at the first query.
This has already happened: `rom_images` holds slot 13 on another branch, and
`instance_postmortems` wanted the same slot on `main`.

When adding a table that must exist regardless, keep its DDL in a named `IF NOT EXISTS`
constant, use it as the migration **and** re-assert it after the migration loop (see
`POSTMORTEMS_DDL`). Before merging branches that both added migrations, check for
colliding slots.

### Advisory AI (Jev) — the two-layer gate, worked example

Optional TypeSafe "Jev" judgments power two advisory features. They are gated by
**both** config layers at once, because the two layers answer different questions:

- **`jev` config section** (`enabled`, `apiKey`, `endpointUrl`, `model`, `timeoutMs`) —
  *may* the daemon call out at all, and with which credential. Install-time,
  restart-required, holds a secret (redacted from `GET /api/config`; presence shows
  as `jevApiKeySet` on `/api/config/status`).
- **DB-backed flags** `jevProfileAdvisor` / `jevPostmortem` (`feature-flags.ts`,
  surfaced on `GET`/`PUT /api/settings`) — *should* this particular feature use it.
  Live, operator-facing, default **off**.

`isJevAvailable(deps, feature)` in `services/jev-client.ts` is the only place those
are ANDed; call it **before** building any state so a disabled install does no work.
`askJev` returns `null` on every failure rather than throwing — `null` means "no
judgment available", never "the answer is no". It also counts spend:
`getJevUsage()` is surfaced read-only on `GET /api/settings`, because two UI toggles
can start billing and a runaway needs to be visible somewhere. `jev.timeoutMs` is an **overall
deadline**, not per attempt: the advisory is awaited in-band inside validation, so
retries must not multiply an operator's wait.

The invariant: **with Jev off, unconfigured, or unreachable, every existing path
behaves exactly as before.** `test/collision-validator.test.ts` and
`test/jev-*.test.ts` hold that line (flag off ⇒ no `advisory` key, no `fetch` call).

- **Boot advisory** (`jev-profile-advisor.ts`) adds an optional `advisory` block to
  `validateProfile`'s result. Deterministic facts (serial card seated, ROM present,
  contiguous RAM, reset-vector-in-ROM) are computed in code and passed as *state*;
  only semantic judgments are asked. Never duplicate a deterministic check as a
  question — the reset-vector advisory already lives in `warnings`. Cost is held
  down by three things that are all required: skip when `collisions.length > 0`,
  a content-digest cache, and a debounced opt-in from the editor.
- **Session postmortem** (`jev-postmortem.ts`) classifies an instance's console
  transcript. **Both** `stopInstance` and `destroyInstance` snapshot the transcript
  synchronously (destroy tears a running instance down directly, and
  create→run→destroy is the agentic loop's shape), then fire the classification
  **unawaited** — an advisory judgment must never delay or fail either. Capture is
  gated on `status === 'running'`, so stop-then-destroy classifies exactly once.
  The automatic path is gated on **substance**, not on persistence class: it skips a
  session with under `MIN_SUBSTANCE_CHARS` of readable (scrubbed) output. `transient`
  was a poor proxy — it skipped the long-running throwaway machine while allowing the
  two-second empty one — and deliberately not a time threshold, since an emulated
  machine can boot CP/M in under a second. The on-demand path has no gate: there a
  person asked. Transients ARE persisted: `snapshotInstance` doesn't guard on
  `transient` either, so the no-residue contract covers the `machine_instances` record
  and splinter scratch, not artifacts someone deliberately created. Postmortems
  **outlive** their instance, like `instance_snapshots` do, so `insertInstancePostmortem`
  prunes to the newest `MAX_POSTMORTEMS_PER_INSTANCE`.
  The transcript is scrubbed (control/high-bit bytes → `.`, long runs collapsed,
  CR → LF) and bounded to 4KB head + 8KB tail — a token budget, not a buffer size.

**`ConsoleHub` retains the session's first 8KB** (`HEAD_CAPTURE_BYTES`) alongside its
rolling 64KB tail, in memory, dying with the hub. The rolling buffer answers "what is
on screen now"; it cannot answer "how did this machine come up", because on any
session over 64KB the boot banner — the most diagnostic thing a vintage machine prints
— has been evicted. `readSession()` returns `{head, tail, totalBytes, gap}` and
`buildSessionExcerpt` builds the postmortem's state from it, so a boot verdict no
longer depends on the session having been short enough to still hold its own
beginning. `gap` is exact (the tail's start lies beyond the retained head), and
`bootOutputMissing` now means only "a middle chunk was dropped" — never "we never saw
the boot".

Advisory output is a judgment, not a fact: it never gates an action, and UI/MCP
surfaces must say so and show the probabilities.

**Two traps a nested config section hits, both solved by hooks on
`registerSectionPut`:** `writePartialConfig` merges a patch over the override
**shallowly**, which is correct for a flat section but replaces a whole grouped
subtree — so `{jev:{enabled:true}}` would wipe a saved `jev.apiKey` without the
`prepare` hook. And the 200 body echoes the full merged config, so a section
holding a credential needs the `redact` hook or the write hands the secret back.
`test/routes-config.test.ts` pins both.

**The transcript does not survive a stop.** `InstanceManager.teardown` nulls
`inst.console`, and stop and destroy both call it, so the automatic postmortem is
the only moment the text exists. On-demand analysis of a stopped instance fails
with `TRANSCRIPT_GONE` by design; it works only on a running machine.

### Keeping copy-on-write changes

A transient/splinter scratch is discarded on unmount/disconnect unless kept. "Keep"
actions are shared by REST + MCP + UI:

- **Global transient drive** (operator's own read-only mount): `transient-service`
  → `POST /api/drives/:id/transient/{commit,save-snapshot}`, surfaced in the Disks
  page eject modal.
- **Per-client splinter** (multi-client `.splinter/<clientId>/drive<N>.img`, tracked
  in `client_splinters`): `splinter-service` →
  `POST /api/clients/:clientId/drives/:drive/splinter/{commit,save-snapshot,save-as-disk}`,
  surfaced on the Clients page when a drive shows `dirty`. Acts on the DB-recorded
  splinter file, so it works whether or not the client is connected.

**Splinter commit is a hot base-swap.** It atomically replaces the master, then
reloads every open handle via the existing swap-window + mount-epoch machinery —
operator drives through `DriveManager.reloadDrive` (which reuses `mountDrive`'s
close→swap-window→reopen), client sessions through `connectionManager.syncAll()`.
Splinters re-attach by base *name* (`DriveSession.openDrive` compares `base_filename`,
not content), so every client keeps its own writes; only readers of the base pick up
the new bytes. Commit is refused (409) only when the base is held **read-write** by a
live master-write path — an operator drive mounted RW/non-transient, or the connected
`writeMaster` client — since its in-flight write would be orphaned by the rename
(`baseWritableByLiveMaster`). An operator RO+transient view of the base has its scratch
re-cut from the committed bytes on reload. `save-as-disk` is the non-destructive
alternative: it copies the splinter to a new named image and never touches the base.

## Checks

`pnpm run check` runs the full gate: backend `tsc`, `docs:check` (OpenAPI spec is
generated from route JSDoc via `pnpm run docs` and committed — regenerate it when
routes change), the Jest suite, and the frontend `svelte-check`. Run it before
committing backend/route changes.
