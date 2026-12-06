# `src/` — Backend

TypeScript, **CommonJS**, Node ≥ 22. A single daemon that serves disks to Altair
8800 hardware and hosts virtual S-100 machines.

Full design: [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md).

---

## Layout

```
index.ts                  CLI entry — flags, config assembly, mode selection
web-server.ts             DI wiring: middleware → routes → websockets
types.ts                  The Dependencies contract
config.ts                 Config file discovery, layering, overrides
database.ts               SQLite schema + migrations (better-sqlite3)
logger.ts                 pino — createLogger('scope')

── FDC disk serving ────────────────────────────────────────────
server.ts                 FdcServer — the FDC+ command loop
protocol.ts               Wire constants and framing (bit-exact)
transport.ts              IFdcTransport
serial.ts                 Serial transport (adds checksum)
ws-transport.ts           WebSocket transport at /fdc-ws
drive-engine.ts           IDriveEngine
drive.ts                  DriveManager — base-image I/O, the global engine
drive-session.ts          Per-client copy-on-write engine
mount-registry.ts         Global mount truth + epochs
client-mount-registry.ts  Per-client mount overrides
cpm-filesystem.ts         CP/M directory and extent math (bit-exact)

── Terminal and transfer ───────────────────────────────────────
terminal-serial.ts        Second serial port for a console
replay-engine.ts          Canned input replay
xmodem-sender.ts          XMODEM transfer

── MCP ─────────────────────────────────────────────────────────
mcp-server.ts             93 tools
mcp-http.ts               MCP over HTTP (bearer-only)
mcp-terminal-wait.ts      Prompt-aware terminal reads

── Subdirectories ──────────────────────────────────────────────
routes/                   18 REST route modules
services/                 45 modules — the REST↔MCP seam
middleware/               auth · security · static
utils/                    safe-path · disk-image-validation · drive-status
websocket/                socket.io handlers
```

---

## The three rules

**1. Logic goes in a service.** `src/services/*` holds business logic, consumed
by **both** a REST route and an MCP tool. Neither surface owns logic. This is
what makes REST/MCP parity structural instead of aspirational.

**2. Failures are status-coded.** `throw new ServiceError(msg, statusCode, details?)`.
REST maps the status; MCP surfaces the message via `isError`. A route
hand-rolling a status code for service-ownable logic is a smell.

**3. Collaborators come from `deps`.** Route modules are
`registerXxxRoutes(router, deps: Dependencies)`, wired in `web-server.ts`. Never
construct a Router, never reach for a module singleton.

---

## Before you edit

| File | Read the header comment first — non-negotiable |
|---|---|
| `protocol.ts`, `drive.ts`, `cpm-filesystem.ts` | Bit-exact formats talking to un-patchable vintage hardware |
| `middleware/auth.ts` | The `/api` vs `/mcp` credential split and why it exists |
| `drive-session.ts`, `services/splinter-service.ts` | Copy-on-write, epochs, and the hot base-swap |
| `services/bundle-registry.ts` | The one sanctioned CJS→ESM crossing |

These modules carry substantial "why" commentary. Preserve and extend it.

---

## Gotchas

- **better-sqlite3 is synchronous.** Never `await` a DB call or wrap it in a
  promise.
- **`onoff` (GPIO) is optional.** Guard every use — the daemon must run on
  hardware without GPIO, and in CI.
- **Unused imports and params are build errors.** Prefix deliberate ones with
  `_`.
- **No `console.log`.** Use `createLogger`.
- **Filesystem paths from user input** must go through `safeResolvePath`.
- **Changed an `@openapi` block?** Run `pnpm docs` and commit the regenerated
  `openapi.json`.

Run `pnpm check` before committing.
