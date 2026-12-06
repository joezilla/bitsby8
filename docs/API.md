# BitsBy8 — REST API

The HTTP surface: **105 paths, 128 operations**, all under `/api`.

This document covers the conventions that apply across the whole API — auth,
errors, the layering rule — and maps the endpoint groups. It is **not** an
endpoint-by-endpoint reference; that is generated from the code and always
current:

- **Interactive:** `http://<host>:3000/api/docs` (Swagger UI)
- **Raw spec:** `/api/docs.json`, or [`openapi.json`](../openapi.json) in the repo

---

## Authentication

Two credential types, and which one works depends on the path:

| Path | Session cookie | Bearer token |
|---|---|---|
| `/api/*` | ✅ | ✅ |
| `/mcp/*` | ❌ **never** | ✅ only |

**Session cookie** — `fdcSession`, HttpOnly, SameSite=Lax. Obtained from
`POST /api/auth/login` with the admin password. Sessions are held in memory and
die on daemon restart; the UI handles this with a 401-then-reload flow.

**Bearer token** — the configured API key, sent as `Authorization: Bearer <key>`.
This is for machine clients: scripts, MCP over HTTP, external simulators. **API
keys are never exposed to the browser.**

`/mcp` is deliberately blind to session cookies. That is a CSRF defense, not an
oversight — see [ARCHITECTURE.md §7](ARCHITECTURE.md#authentication).

If no API key and no admin password are configured, the API is open. Setting an
API key *without* an admin password locks browsers out of the UI while leaving
machine clients working; the daemon warns about this at startup.

```bash
# session
curl -c jar -X POST localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' -d '{"password":"..."}'
curl -b jar localhost:3000/api/drives

# bearer
curl -H 'Authorization: Bearer $API_KEY' localhost:3000/api/drives
```

---

## Conventions

**Content type.** JSON in, JSON out. Exceptions: disk-image upload
(`multipart/form-data`) and image download (`application/octet-stream`).

**Errors.** A uniform body:

```json
{ "error": "human-readable message" }
```

Some endpoints add machine-readable fields (e.g. a `code`) via `ServiceError`'s
`details`. Error text is sanitized through `safeErrorMessage` — raw exception
text and stacks never reach a client.

| Status | Means |
|---|---|
| `400` | Validation failure (Zod rejected the body or a param) |
| `401` / `403` | Missing or invalid credentials |
| `404` | No such drive, image, profile, instance, client |
| `409` | Conflict — most notably a splinter commit refused because the base is held read-write by a live master-write path |
| `423` | Config is locked (`--config-readonly` kiosk mode) |
| `500` | Unexpected server error |

**Validation.** Every request body and tool argument is validated with Zod at the
edge.

**Restart-required writes.** `PUT /api/config/:section` persists to the override
file and does **not** live-mutate the running daemon. The UI shows a
restart-pending banner. Compare `PUT /api/settings`, which is DB-backed and
applies immediately. See [ARCHITECTURE.md §7](ARCHITECTURE.md#configuration-layering).

---

## Endpoint groups

Operation counts as of this writing.

| Group | Ops | What it covers |
|---|---:|---|
| **Instances** | 20 | Virtual machine lifecycle — define, start, stop, destroy, console read/write, speed, snapshot/restore |
| **Profiles** | 19 | Machine profiles — CRUD, clone, validate, auto-assign, versions, export/import |
| **Config** | 12 | Install-time config sections (restart-required), status, rollback |
| **Images** | 11 | The disk library — list, upload, create, clone, rename, delete, download |
| **Clients** | 9 | Multi-client serving — list, label, per-client mounts, splinter keep-actions |
| **Catalog** | 9 | Card definitions — list, detail, datasheet, authoring, validation |
| **Cassettes** | 7 | Cassette audio playback and notes |
| **Scripts** | 6 | Canned input scripts |
| **Drives** | 6 | The four bays — mount, unmount, read-only toggle, transient keep-actions |
| **Terminal** | 5 | Serial terminal — open, close, send, read, status |
| **CP/M** | 5 | Filesystem inside a disk image — list, read, write, delete, info |
| **Snapshots** | 4 | Disk-image snapshots and rollback |
| **Replay** | 3 | Script replay / XMODEM transfer |
| **Health** | 3 | `/api/health`, `/api/status`, `/api/auth/info` |
| **Auth** | 3 | Login, logout, change password |
| **Settings** | 2 | Live DB-backed settings (multi-client, write master) |
| **Serial** | 2 | Port listing and configuration |
| **Disk Serving** | 2 | Enable/disable the FDC server |

### Worked example — the drive bays

```
GET    /api/drives                          list all bays
POST   /api/drives/:id/mount                mount an image
POST   /api/drives/:id/unmount              unmount
PUT    /api/drives/:id/readonly             toggle read-only
POST   /api/drives/:id/transient/commit     write the scratch back to the master
POST   /api/drives/:id/transient/save-snapshot   keep the scratch as a snapshot
```

The two `transient/*` actions are the operator-facing half of copy-on-write
"keep". Their per-client counterparts live under
`/api/clients/:clientId/drives/:drive/splinter/{commit,save-snapshot,save-as-disk}`.
Both are thin adapters over shared services, which is why the same actions exist
as MCP tools.

---

## WebSocket events

Socket.IO on the same origin, for live UI state. Server → client:

| Event | Payload |
|---|---|
| `status` | Full server status — drives, serving state, clients. Broadcast every 1 s and on change |
| `terminal:data` | Terminal output bytes |
| `terminal:status` | Terminal connection state |
| `terminal:error` | Terminal error |
| `replay:progress` | Script replay / XMODEM progress |

Virtual machine consoles and displays have their own channels, brokered by
`ConsoleHub` and `DisplayHub`.

Separately, **`/fdc-ws`** is a *raw* WebSocket (not Socket.IO) carrying the FDC+
disk protocol for simulators. It is documented in
[WS-FDC-TRANSPORT.md](WS-FDC-TRANSPORT.md) and authenticated by bearer header or
`?token=`.

---

## Adding an endpoint

The layering rule, in four steps:

1. **Put the logic in a service** (`src/services/*`). Signal failure with
   `throw new ServiceError(message, statusCode, details?)`.
2. **Add the route** in the matching `src/routes/*` module, following
   `registerXxxRoutes(router, deps)`. Pull collaborators off `deps`; never
   construct a Router or import a singleton. Validate input with Zod.
3. **Surface it as an MCP tool** in `src/mcp-server.ts`, calling the *same*
   service. Do not duplicate logic across the two surfaces.
4. **Document and regenerate.** Add an `@openapi` JSDoc block to the route, run
   `pnpm docs`, and commit the regenerated `openapi.json` in the same change —
   `pnpm docs:check` gates CI.

Then cover it: a service-level test plus a `test/routes-*.test.ts` (supertest)
and/or `test/mcp-*.test.ts`, matching how you exposed it.

---

## See also

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — how the layers fit together
- [`MCP.md`](MCP.md) — the same capabilities for AI assistants
- [`WEB-INTERFACE.md`](WEB-INTERFACE.md) — the UI walkthrough and more API examples
