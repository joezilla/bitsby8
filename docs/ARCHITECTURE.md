# BitsBy8 — Architecture

How the system is put together, and why it is put together that way.

This document describes the code as it stands. It is the current, code-verified
companion to the original design spine in
[`_bmad-output/planning-artifacts/architecture/`](../_bmad-output/planning-artifacts/architecture/),
which records the *intent* (including parts still deferred). Where the two
disagree, this file and the code win.

**Audience:** contributors and AI agents working in this repo. For the
implementation ruleset — naming, testing contracts, security guards — see
[`_bmad-output/project-context.md`](../_bmad-output/project-context.md) and
[`CLAUDE.md`](../CLAUDE.md).

---

## 1. What the system is

BitsBy8 is a **single Node.js daemon** that does two related jobs:

1. **Disk server.** It serves virtual floppy and hard-disk images to an Altair
   8800 over the FDC+ serial protocol — to real hardware over a serial port, or
   to a simulator over a WebSocket.
2. **Machine workbench.** It assembles and runs *virtual* S-100 machines
   in-process, using the [`@joezilla/8sim`](https://www.npmjs.com/package/@joezilla/8sim)
   emulation engine.

The two halves meet at one point, and that junction is the key architectural
idea: **a running virtual machine is, to the disk-serving layer, just another
FDC client.** It gets a drive session, copy-on-write semantics, and keep-actions
identical to a physical Altair on a serial cable. Nothing in the serving layer
knows whether its peer is silicon or software.

Everything is reachable three ways — the Svelte web UI, a REST API, and an MCP
server — and all three drive the same live state through the same service layer.

---

## 2. Runtime topology

One process, one SQLite file, one data directory.

```mermaid
graph TB
  subgraph proc["bitsby8 daemon · single Node.js process"]
    WS["WebServer<br/>Express + Socket.IO + ws"]
    SVC["Service layer<br/>src/services/*"]
    FDC["FDC serving<br/>FdcServer loops"]
    IM["InstanceManager<br/>virtual machines"]
    ENG["8sim engine<br/>ESM, dynamic import"]
  end

  BROWSER["Browser · Svelte UI"] -->|REST + socket.io| WS
  AGENT["AI assistant"] -->|MCP stdio or /mcp| WS
  ALTAIR["Real Altair 8800"] -->|serial · FDC+ protocol| FDC
  SIM["External simulator"] -->|WebSocket /fdc-ws| FDC

  WS --> SVC
  SVC --> FDC
  SVC --> IM
  IM --> ENG
  IM -.in-process FDC channel.-> FDC

  DB[("SQLite<br/>bitsby8.db")] --- SVC
  DISKS[("Disk images<br/>dataDir/disks")] --- FDC
```

### Entry points

`src/index.ts` parses CLI flags and starts one of several modes:

| Mode | Flag | What runs |
|---|---|---|
| Server (default) | — | FDC serving + web UI + REST API |
| Web-disabled | `--disable-web` | FDC serving only |
| Terminal-only | `--terminal-only` | Terminal serial passthrough, no disk serving |
| MCP stdio | `--mcp` | MCP server on stdin/stdout, for a local assistant |
| MCP HTTP | `--mcp-http` (+ API key) | `/mcp` endpoint mounted on the web server |

The serial port is **optional**. With no `-p`, the daemon runs happily as a
WebSocket-only disk server and virtual-machine host — which is how development
and CI work.

---

## 3. Layering and dependency direction

An arrow means *may call*. There are no upward arrows; this is enforced by
convention and review, not by tooling.

```mermaid
graph TD
  EDGE["Edge · REST routes · MCP tools · socket.io handlers"]
  SVC["Service layer · src/services/*"]
  DOMAIN["Domain · drive · protocol · cpm-filesystem"]
  INFRA["Infrastructure · database · serial · transports"]

  EDGE --> SVC
  SVC --> DOMAIN
  SVC --> INFRA
  DOMAIN --> INFRA
```

### The service layer is the seam between REST and MCP

This is the single most important convention in the codebase. Business logic
lives in `src/services/*` and is consumed by **both** a REST route
(`src/routes/*`) **and** an MCP tool (`src/mcp-server.ts`). Neither surface owns
logic; both are thin adapters over the same function.

The payoff is that REST/MCP parity is structural rather than maintained by
discipline — a new capability lights up in both places, or it is in the wrong
layer. Failures flow through a status-coded error:

```ts
throw new ServiceError(message, statusCode, details?)
```

REST maps `statusCode` to the HTTP status; MCP surfaces `message` via `isError`.
A route that hand-rolls a status code for logic a service could own is a smell.

### Dependency injection via `Dependencies`

There are no module-level singletons for stateful collaborators. `WebServer`
assembles one `Dependencies` object (`src/types.ts`) holding the drive manager,
serial managers, database, socket.io server, session store, connection manager,
instance manager, and live config; every route module is registered as:

```ts
registerXxxRoutes(router, deps: Dependencies)
```

Wiring lives in `src/web-server.ts`. New routes follow this exact shape — pull
collaborators off `deps`, never construct a new Router or import a singleton.

`Dependencies` also carries a few **mutable** fields (`multiClientServing`,
`writeMaster`, `diskServingEnabled`, `server`). These are caches of live
settings, updated in place by `PUT /api/settings` so changes take effect without
a restart. They are deliberately mutable, not accidentally so.

---

## 4. The disk-serving path

### Transport abstraction

`FdcServer` (`src/server.ts`) runs the FDC+ command loop and never learns what
it is talking over. It sees two interfaces:

```ts
interface IFdcTransport {          // src/transport.ts
  sendBuffer(data: Buffer, timeoutMs: number): Promise<void>;
  receiveBuffer(length: number, timeoutMs: number): Promise<Buffer>;
  isOpen(): boolean;
}

interface IDriveEngine {           // src/drive-engine.ts
  readTrack(drive, track, length): Promise<Buffer>;
  writeTrack(drive, track, length, buffer): Promise<number>;
  canWrite(drive): Promise<boolean>;
  isInSwapWindow(drive): boolean;
  // ...
}
```

Three transports implement `IFdcTransport`:

| Transport | Module | Used by | Framing |
|---|---|---|---|
| Serial | `src/serial.ts` | Real Altair hardware | 8-byte blocks **+ 2-byte checksum** |
| WebSocket | `src/ws-transport.ts` | External simulators at `/fdc-ws` | Same blocks, **no checksum** (TCP is reliable) |
| In-process | `src/services/in-process-fdc-channel.ts` | Local virtual machines | Same blocks, in-memory duplex |

The in-process channel is not a shortcut around the protocol — it deliberately
reproduces the guarantees the protocol depends on: ordered complete-frame
delivery, non-reentrant server→client delivery (scheduled on a microtask so a
send can never synchronously re-enter), and unbounded buffering with
timeout-aware receive. The same compliance tests run against it and the TCP path.

### Two drive engines

```mermaid
graph LR
  FS["FdcServer loop"] --> IDE{{"IDriveEngine"}}
  IDE --> DM["DriveManager<br/>global singleton<br/>writes the base image"]
  IDE --> DS["DriveSession<br/>per connection<br/>copy-on-write"]
  DM --> MR[("MountRegistry")]
  DS --> MR
  DS --> CMR[("ClientMountRegistry")]
```

- **`DriveManager`** (`src/drive.ts`) is the single global engine. It performs
  all base-image I/O and is the sole writer of the `MountRegistry`.
- **`DriveSession`** (`src/drive-session.ts`) is a per-connection engine used
  when multi-client serving is on. It reads the shared master read-only and, on
  the first write to a drive, forks a private **splinter** and redirects further
  I/O there. It never writes a base image.

**`MountRegistry`** is the operator-facing truth of what is mounted where.
**`ClientMountRegistry`** layers per-client overrides on top (backed by the
`client_mounts` table); absence of an entry means that drive inherits the global
mount.

### Epochs and the swap window

Both registries stamp each entry with a monotonic **epoch**, bumped on every
remount or read-only change. A live `DriveSession` compares epochs during
`sync()` to notice that the base under it changed, then reopens its handle.

Because the FDC master caches a track buffer, a base swap additionally opens a
**swap window** — a ~2.5 s deliberate not-ready span that forces the master to
discard its cache. This is the mechanism that makes hot base-swapping safe
against un-patchable vintage hardware, and it is reused rather than
reimplemented anywhere a base changes underneath a live reader.

### Copy-on-write: two scratch types

This trips people up, so it is worth stating precisely. There are **two**
distinct copy-on-write mechanisms with different owners:

| | **Transient** | **Splinter** |
|---|---|---|
| Whose | The operator's own read-only mount | A per-client fork in multi-client serving |
| Where | `.transient/` beside the image | `.splinter/<clientId>/drive<N>.img` |
| Tracked in | Memory (swept on restart) | `client_splinters` table |
| Service | `transient-service.ts` | `splinter-service.ts` |
| Keep actions | commit · save-snapshot | commit · save-snapshot · **save-as-disk** |
| Surfaced in | Disks page eject modal | Clients page, when a drive shows `dirty` |

Route a keep-action through the correct service. Both are shared by REST + MCP +
UI.

**Splinter commit is a hot base-swap, not a file copy.** It atomically replaces
the master, then reloads every open handle through the existing swap-window
machinery — operator drives via `DriveManager.reloadDrive`, client sessions via
`connectionManager.syncAll()`. Splinters re-attach by base *name*, not content,
so every other client keeps its own writes; only readers of the base see the new
bytes.

Commit is refused with **409** in exactly one case: the base is held read-write
by a live master-write path (`baseWritableByLiveMaster`) — an operator drive
mounted RW/non-transient, or the connected `writeMaster` client. Its in-flight
write to the old inode would be orphaned by the rename. `save-as-disk` is the
non-destructive alternative and never touches the base.

### Multi-client serving

When the `multiClientServing` flag is off, the legacy single-server path runs
byte-for-byte unchanged and `ConnectionManager` is never invoked. When on, each
connecting client gets its own transport, its own `FdcServer` loop, and its own
`DriveSession`. One client — the `writeMaster`, defaulting to `'serial'` —
writes base images directly; everyone else splinters.

---

## 5. The machine workbench

The second half of the system: a **resolve → build → run** pipeline over a
catalog of versioned, content-addressed card definitions.

```mermaid
flowchart LR
  P["Machine Profile<br/>JSON in SQLite"] --> R["Resolver"]
  C[("Card Bundles<br/>pre-built ESM")] -->|dynamic import| R
  R -->|MachineSpec| B["8sim buildMachine"]
  B --> M["Bus + CPU + cards"]
  IM["InstanceManager"] --> R
  IM --> B
  M -->|serial card| CON["ConsoleHub fan-out"]
  M -->|video card| DIS["DisplayHub"]
  M -->|MitsDcddCard| FDCC["In-process FDC channel"]
  FDCC --> CM["ConnectionManager<br/>splinter serving"]
  CON --> WEB["Browser · socket.io"]
  CON --> MCPS["MCP subscribers"]
```

### The pieces

- **Catalog** (`services/catalog.ts`) — Card Definitions as versioned
  Primitives. Identity is `name@version` **plus** a content `digest`; a filename
  is never identity.
- **Resolver** (`services/resolver.ts`) — turns a declarative Machine Profile
  into a runtime `MachineSpec` with live card factories. It is the **sole code
  loader** and therefore the sole trust chokepoint: it loads bundles, binds
  validated config through each bundle's own adapter, derives bus claims, and
  records provenance.
- **InstanceManager** (`services/instance-manager.ts`) — owns virtual machine
  lifecycle: resolve, build, drive the `MachineRunner`, hold the FDC channel,
  fan out the console.
- **8sim** — a pure emulation engine consuming a `MachineSpec`. It never imports
  a bundle and knows nothing of catalogs, identity, or the filesystem.

### The CJS→ESM bridge

The backend is CommonJS; 8sim and its card bundles are ESM. The boundary is
crossed **exactly once**, cached, in `services/bundle-registry.ts`:

```ts
const dynamicImport = new Function('specifier', 'return import(specifier)');
```

The `new Function` wrapper is load-bearing — it preserves a real dynamic
`import()` through TypeScript's CommonJS emit, which would otherwise down-level
it to `require()` and fail on an ESM package. Types are imported statically and
erased at compile time. There is no runtime transpiler.

### Ownership split

`InstanceManager` is the **sole liveness authority** for virtual instances.
`ConnectionManager` owns disk serving per client and *notifies* the instance
manager of channel close or resync, but never finalizes an instance itself. A
socket close does not mark a machine dead; only `destroy` does. This is what
prevents "running" rows pointing at dead channels, and transient residue.

Virtual instances occupy a reserved clientId namespace, `inst:<uuid>`, derived
from the DB row and never client-supplied. The `/fdc-ws` upgrade handler
**rejects any external client claiming the `inst:` prefix** — otherwise an
outside connection could collide with an instance's splinter.

### Console and display

A `ConsoleHub` (`services/console-hub.ts`) is a per-target bidirectional byte
stream with N subscribers. This exists because the emulated serial card is
**single-subscriber**: it exposes exactly one TX callback. The hub becomes that
one callback and fans output out to every subscriber, so a browser xterm and an
MCP reader can watch the same machine simultaneously. Input flows back via
`write`. Headless means zero subscribers — the machine runs fine unobserved.

The same pattern covers physical serial terminals, so virtual and real consoles
behave identically. `DisplayHub` is the video counterpart: a card exposing a
`.display` surface (descriptor + `frame()`) is detected by the host and rendered
by a canvas viewer — VDM-1 character grid or Dazzler bitmap.

### Collision validation

Because 8sim's `Bus` is first-region-wins and its `IoSpace` is last-writer-wins
with no shadowing, **all port, IRQ, and memory collisions must be rejected before
the machine is built**. `services/collision-validator.ts` does this at define
time, evaluating each card's `claims(config)` at its actual configuration. It
returns *every* collision naming both offenders, not just the first, and can
auto-assign a colliding card to a free base port.

---

## 6. Data model

SQLite at `{dataDir}/bitsby8.db`, accessed through **better-sqlite3, which is
synchronous** — do not `await` DB calls or wrap them in promises.

| Table | Holds |
|---|---|
| `schema_version` | Migration state |
| `settings` | Live operator settings (multi-client, write master) |
| `disk_notes`, `disk_policies` | Per-image notes and read-only-write policy |
| `disk_snapshots` | Image snapshots |
| `drive_assignments` | Operator drive-bay state |
| `client_labels`, `client_mounts`, `client_splinters` | Multi-client identity, per-client mounts, copy-on-write forks |
| `card_definitions` | Catalog primitives |
| `machine_profiles`, `profile_disks` | Declarative machine assemblies + default disk bindings |
| `machine_instances`, `instance_snapshots` | Virtual machine rows and media snapshots |
| `cassette_notes` | Cassette metadata |

---

## 7. Cross-cutting concerns

### Configuration layering

Two layers, and the layer decides where a setting is managed:

| | **Install-time defaults** | **Runtime settings** |
|---|---|---|
| Where | CLI flags, `/etc/bitsby8/bitsby8.config`, `{dataDir}/bitsby8.overrides.json` | SQLite, via web UI / REST / MCP |
| Applies | **On restart** | **Live** |
| For | Provisioning the box | Day-to-day operation |

`PUT /api/config/:section` persists to the override file and is
**restart-required** — it does not live-mutate the running daemon. When adding
an operator-facing setting, prefer a live DB-backed control. Reserve config-file
knobs for global install-time defaults.

Per-image settings override global defaults. The worked example is the
read-only-write policy: a global `readonlyWritePolicy` (`error` | `transient`)
in the Serial section, overridden per image by the `disk_policies` table
(`inherit` | `error` | `transient`).

### Authentication

A deliberate split:

- **`/api/*`** — session cookie **or** bearer token.
- **`/mcp/*`** — **bearer only**, deliberately blind to session cookies.

The `/mcp` blindness closes a CSRF vector: a browser on the same origin could
otherwise POST to `/mcp` with the operator's UI cookie attached. Machines never
have cookies, so refusing them there is strictly correct. Do not "helpfully"
make `/mcp` accept sessions.

UI auth is an HttpOnly `fdcSession` cookie (SameSite=Lax), backed by an
in-memory store — sessions die on restart and the UI re-auths via a
401-then-reload flow. **API keys never enter the browser**; they are for machine
clients only. Credential comparison uses `timingSafeEqual`.

### Path and input safety

- All filesystem access derived from user input goes through
  `safeResolvePath(root, name)` (`src/utils/safe-path.ts`), which rejects
  traversal and symlink escapes and returns `null` on failure. Never `path.join`
  user input.
- HTTP error text is sanitized with `safeErrorMessage(err)`, which allow-lists
  safe patterns and falls back to a generic string. Raw errors and stacks never
  reach clients.
- Uploaded disk images pass an extension allow-list, forbidden-magic detection,
  and a size cap (`utils/disk-image-validation`).
- External input — REST bodies, MCP tool args — is validated with **Zod** at the
  edge.

### OpenAPI is generated, not written

REST routes carry `@openapi` JSDoc blocks. `pnpm docs` regenerates
`openapi.json`, which is **committed**; `pnpm docs:check` gates CI. Change a
route, regenerate the spec in the same commit.

### Logging

The shared pino logger — `createLogger('scope')`. Never `console.log` in
committed backend code. The logger does override `console.*` globally so stray
calls become structured logs, but that is a safety net, not a license.

### Optional hardware

`onoff` (GPIO/LEDs) is an **optional** dependency. All GPIO use must be guarded
so the daemon runs on hardware without GPIO and in CI.

---

## 8. Frontend

A separate TypeScript project under `frontend/` — **ESM, its own tsconfig**.
Never share config with the backend or assume one's imports work in the other.

Svelte 5 + Vite 6 + Tailwind 4. Structure:

- `lib/pages/*` — one component per sidebar section
- `lib/components/{shell,shared,catalog,machines,profiles,chat}` — reusable UI
- `lib/stores/*` — shared state (routing, theme, terminal session, toasts)
- `lib/services/{api,socket}.ts` — the **only** paths to the server

Components never call `fetch` or open sockets directly; they go through the
typed clients. Imports use the `$lib/*` alias rather than deep relative paths,
and type-only imports must use `import type` or `svelte-check` fails
(`verbatimModuleSyntax`).

---

## 9. Testing architecture

67 Jest suites in `/test`, mirroring source modules (`src/foo.ts` →
`test/foo.test.ts`). Run serially: `jest --runInBand`.

CI is **mock-backed only** — no real serial port, no real GPIO. New code
touching hardware must be testable behind a mock.

Some tests are **contracts, not scaffolding**:

- `test/protocol-compliance.test.ts` — the FDC+ wire protocol, run against both
  the in-process and TCP transports
- `test/protocol.test.ts` — CDBL 137-byte sector format
- `test/cpm-filesystem.test.ts` — CP/M extent math

These lock bit-exact behavior against hardware that cannot be patched. If a
change forces one to change, update it in lockstep and explain why — never
loosen an assertion to make a test pass.

A new service behavior generally needs a service-level test *plus* route
(`test/routes-*.test.ts`, via supertest) and/or MCP coverage (`test/mcp-*.test.ts`),
matching how the feature is exposed.

---

## 10. Architecture decisions

The nine decisions the design is built on. Full rationale lives in the
[architecture spine](../_bmad-output/planning-artifacts/architecture/architecture-fdcplus-web-2026-07-10/ARCHITECTURE-SPINE.md).

| ID | Decision | Where it lives |
|---|---|---|
| **AD-1** | `MachineSpec` is the fdcplus-web↔8sim seam — a normative versioned schema; construction is data, never imperative | `services/resolver.ts` |
| **AD-2** | 8sim is code-loading-agnostic; the Resolver is the sole code chokepoint | `services/resolver.ts`, `services/bundle-registry.ts` |
| **AD-3** | FDC serving is transport-agnostic and multi-transport | `transport.ts`, `ws-transport.ts`, `in-process-fdc-channel.ts` |
| **AD-4** | InstanceManager owns emulator lifecycle; ConnectionManager owns serving | `services/instance-manager.ts`, `services/connection-manager.ts` |
| **AD-5** | Self-contained card bundle with a uniform `cardFactory` | 8sim bundles |
| **AD-6** | One console abstraction over virtual and physical targets | `services/console-hub.ts` |
| **AD-7** | An instance **is** a client; `inst:` namespace; persistent vs transient | `services/instance-manager.ts` |
| **AD-8** | One content-addressing rule for all primitives (sha256 over a JCS-canonical Merkle manifest) | `services/content-address.ts` |
| **AD-9** | The isolation unit is the Machine Instance | `services/resolver.ts` provenance |

### Deferred by design

These seams exist but are not enforced yet:

- **Worker isolation and bundle signing** (AD-9) — emulation runs on the main
  thread; all bundles are trusted. The Resolver records provenance now.
- **Digest-verified import + resolved lockfiles** (AD-8 Tier 2) — Tier 1 ships
  semver identity and simple local export.
- **Execution-state snapshots** — snapshots are disk/media only; freezing CPU
  state needs a new 8sim serialization contract.
- **Cross-server serving** — the transport abstraction supports it; not built.

---

## 11. Module map

```
src/
  index.ts                  CLI entry, mode selection, config assembly
  web-server.ts             DI wiring: middleware → routes → websockets
  types.ts                  The Dependencies contract
  server.ts                 FdcServer — the FDC+ command loop
  protocol.ts               Wire protocol constants (bit-exact)
  transport.ts              IFdcTransport
  serial.ts / ws-transport.ts   Serial + WebSocket transports
  drive.ts                  DriveManager — base-image I/O
  drive-engine.ts           IDriveEngine
  drive-session.ts          Per-client copy-on-write engine
  mount-registry.ts         Global mount truth + epochs
  client-mount-registry.ts  Per-client mount overrides
  cpm-filesystem.ts         CP/M extent math (bit-exact)
  database.ts               SQLite schema + migrations
  mcp-server.ts             93 MCP tools
  mcp-http.ts               MCP over HTTP (bearer-only)

  routes/       18 modules · registerXxxRoutes(router, deps)
  services/     45 modules · the REST↔MCP seam
  middleware/   auth · security · static
  utils/        safe-path · disk-image-validation · drive-status
  websocket/    socket.io handlers
```

---

## 12. Where to start reading

| To understand… | Read, in order |
|---|---|
| How a request is served | `web-server.ts` → a `routes/*` module → its service |
| Disk serving | `server.ts` → `transport.ts` → `drive-engine.ts` → `drive.ts` |
| Multi-client copy-on-write | `drive-session.ts` → `connection-manager.ts` → `splinter-service.ts` |
| Virtual machines | `services/resolver.ts` → `services/instance-manager.ts` → `services/bundle-registry.ts` |
| The wire protocol | [`PROTOCOL.md`](PROTOCOL.md) → `protocol.ts` → `protocol-compliance.test.ts` |

---

## See also

- [`README.md`](../README.md) — what BitsBy8 is and how to install it
- [`docs/API.md`](API.md) — the REST surface
- [`docs/MCP.md`](MCP.md) — the MCP tool surface
- [`docs/DEVELOPMENT.md`](DEVELOPMENT.md) — setup, build, and the check gate
- [`docs/PROTOCOL.md`](PROTOCOL.md) — the FDC+ wire protocol
- [`docs/WS-FDC-TRANSPORT.md`](WS-FDC-TRANSPORT.md) — WebSocket transport for simulators
- [`CLAUDE.md`](../CLAUDE.md) — config layering and copy-on-write conventions
