# BitsBy8 — Development Guide

Getting a working environment, and the conventions that keep a change
mergeable.

For *what* the system is, see [`README.md`](../README.md). For *how it fits
together*, see [`ARCHITECTURE.md`](ARCHITECTURE.md). For PR mechanics, see
[`CONTRIBUTING.md`](../CONTRIBUTING.md).

---

## Prerequisites

| | |
|---|---|
| **Node.js** | ≥ 22 (enforced via `engines`) |
| **pnpm** | 11.2.2 (pinned via `packageManager`) |
| **Hardware** | None. The serial port is optional |

No Altair is needed to develop, test, or run BitsBy8. The serial port is
optional at every layer, and CI is entirely mock-backed.

---

## Getting started

```bash
git clone git@github.com:joezilla/bitsby8.git fdcplus-web
cd fdcplus-web
pnpm install          # provisions the backend + frontend workspace
pnpm dev:all          # backend + Vite dev server, both live-reloading
open http://localhost:3000
```

`pnpm dev:all` runs the two halves concurrently with colour-coded output
(`backend` blue, `frontend` magenta). To run just one:

```bash
pnpm dev                              # backend only (ts-node)
pnpm --filter bitsby8-frontend dev    # frontend only (Vite)
```

---

## Repository layout

```
src/            Backend — TypeScript, CommonJS
  routes/       REST route modules
  services/     Business logic — the REST↔MCP seam
  middleware/   auth · security · static
  utils/        safe-path · validation helpers
  websocket/    socket.io handlers
frontend/       Svelte 5 + Vite — a separate ESM TS project
test/           Jest suites, mirroring src module names
docs/           This documentation
scripts/        Build tooling (OpenAPI generation)
debian/         Debian packaging
_bmad-output/   Planning artifacts, PRDs, architecture spine
dist/           Build output — never hand-edit, never commit changes inside
```

### Two TypeScript projects, two module systems

This is the most common source of confusion:

| | Backend (`/`) | Frontend (`/frontend`) |
|---|---|---|
| Package | `fds-ts` | `bitsby8-frontend` |
| Modules | **CommonJS** | **ESM** |
| tsconfig | `tsconfig.json` | its own |
| Type imports | ordinary `import` | **must** use `import type` |

They never share a tsconfig, and one's import style does not work in the other.
The single sanctioned crossing is the cached dynamic `import()` of the ESM 8sim
engine in `services/bundle-registry.ts` — see
[ARCHITECTURE.md §5](ARCHITECTURE.md#the-cjsesm-bridge) for why it is written
the way it is.

---

## Scripts

| Command | Does |
|---|---|
| `pnpm dev` | Backend via ts-node |
| `pnpm dev:all` | Backend + frontend, concurrently |
| `pnpm build` | `tsc` + regenerate OpenAPI |
| `pnpm build:all` | Backend + frontend production build |
| `pnpm start` | Run the compiled `dist/index.js` |
| `pnpm test` | Jest, serially (`--runInBand`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm docs` | Regenerate `openapi.json` from route JSDoc |
| `pnpm docs:check` | Fail if `openapi.json` is stale |
| **`pnpm check`** | **The full gate — run before committing** |
| `pnpm clean` | Remove `dist`, `coverage`, `frontend/dist` |

### The check gate

```bash
pnpm check
```

runs, in order: `typecheck` → `lint` → `docs:check` → `test` → frontend
`svelte-check`. Run it before committing backend or route changes. CI runs the
same thing.

`lint` is a deliberate no-op. There is **no ESLint**, by choice — match the
surrounding style mechanically, and do not introduce a linter or formatter
without discussing it first. The script prints a note saying so.

---

## Configuration while developing

Config files are searched in this order; the first hit wins:

```
.bitsby8.config
.config/bitsby8.json
bitsby8.config.json
/etc/bitsby8/bitsby8.config
.fdcsds.config              ┐
.config/fdcsds.json         │ legacy names, still read so a box
fdcsds.config.json          │ installed before the rename keeps working
/etc/fdcplus/fdcsds.config  ┘
```

`pnpm run dev -- --example-config` prints a complete annotated example.

The **data directory** (`--data-dir`, defaulting to the working directory in
development and `/var/lib/bitsby8` on a `.deb` install) holds `disks/`,
`cassettes/`, `scripts/`, `uploads/`, `bitsby8.db`, and
`bitsby8.overrides.json`.

Remember the layering rule when adding a setting: **install-time defaults** go
in config files and are restart-required; **operator-facing settings** go in the
DB and apply live. Prefer the latter. See
[`CLAUDE.md`](../CLAUDE.md#configuration-conventions).

Useful flags in development:

```bash
pnpm dev -- --data-dir ./devdata   # keep dev state out of the repo root
pnpm dev -- --disable-web          # headless disk serving
pnpm dev -- --terminal-only        # terminal passthrough, no disk serving
pnpm dev -- --config-readonly      # kiosk mode; every config PUT returns 423
pnpm dev -- -v -d                  # verbose + debug
```

---

## Testing

```bash
pnpm test                         # everything, serially
pnpm test -- drive-session        # one suite by name
pnpm test -- --coverage           # coverage into ./coverage
```

Tests live in `/test` and mirror the source module: `src/foo.ts` →
`test/foo.test.ts`, kebab-case. `tsconfig` excludes `test/`; Jest has its own
`roots: ['test']`.

Suites run with `--runInBand` — serially, on purpose. The hardware/serial-mock
suites have a known intermittent race under parallel execution (CI retries that
job once). Run locally the same way.

**Some tests are contracts.** `protocol-compliance.test.ts`,
`protocol.test.ts`, and `cpm-filesystem.test.ts` lock the FDC+ wire protocol,
the CDBL 137-byte sector format, and CP/M extent math against hardware that
cannot be patched. If a change forces one of these to change, update it in
lockstep and explain why in the PR. Never loosen an assertion to make a test
pass.

Cover both surfaces: a new service behavior generally needs a service-level test
*plus* a route test (`test/routes-*.test.ts`, via supertest) and/or MCP coverage
(`test/mcp-*.test.ts`), matching how the feature is exposed.

---

## Conventions that will fail your build

- **Strict TypeScript everywhere** — `strict`, `noUnusedLocals`,
  `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`.
  Unused imports and parameters are *errors*; prefix intentionally-unused
  parameters with `_` (`(_req, res)`).
- **`import type`** in the frontend, or `svelte-check` fails
  (`verbatimModuleSyntax`).
- **`$lib/*` aliases** in the frontend — never deep relative paths across the
  tree.
- **Regenerate `openapi.json`** whenever an `@openapi` block changes, and commit
  it in the same change. `docs:check` gates CI.
- **No `console.log`** in committed backend code. Use
  `createLogger('scope')` from `src/logger.ts`.
- **kebab-case filenames**, including tests.
- **2-space indent, single quotes, `async`/`await`** — but note better-sqlite3
  is **synchronous**; never `await` a DB call or wrap it in a promise.

---

## Security guards you must route through

Not optional, and not merely stylistic:

| Guard | Use for |
|---|---|
| `safeResolvePath(root, name)` | **Every** filesystem access derived from user input. Rejects traversal and symlink escape; returns `null` on failure. Never `path.join` user input |
| `safeErrorMessage(err)` | Every error string sent to a client. Allow-lists safe patterns; raw errors and stacks must never leak |
| `utils/disk-image-validation` | Every upload path — extension allow-list, forbidden-magic detection, size cap |
| **Zod** | Every REST body and MCP tool argument |

And respect the auth split: `/mcp/*` is bearer-only and deliberately blind to
session cookies (CSRF defense); `/api/*` accepts either. Do not "helpfully" make
`/mcp` accept cookies.

---

## Domain invariants

Before touching `src/drive.ts`, `src/cpm-filesystem.ts`, or `src/protocol.ts`:
**read the header comments first.** The FDC+ wire protocol, the CDBL 137-byte
sector format, CP/M extent math, and 8-inch floppy parameters are bit-exact
because they talk to vintage hardware that cannot be updated to match a change
here.

Use the constants from `protocol.ts` (`MAX_DRIVES`, format sizes); do not
hardcode magic numbers.

The modules carry substantial header comments explaining non-obvious
security, protocol, and hot-swap reasoning — see `middleware/auth.ts`,
`services/splinter-service.ts`, `drive-session.ts`. **Document the why, not the
what.** Preserve and extend these; do not strip them.

---

## Building a release

```bash
pnpm build:all                 # compile backend + frontend
make deb                       # build the Debian package
sudo dpkg -i ../bitsby8_*.deb
```

See [`DEBIAN-PACKAGE.md`](../DEBIAN-PACKAGE.md) for packaging detail, and
[`LAUNCHER.md`](LAUNCHER.md) for the `bitsby8.sh` helper script.

---

## See also

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — the system design
- [`CONTRIBUTING.md`](../CONTRIBUTING.md) — PR and commit conventions
- [`../_bmad-output/project-context.md`](../_bmad-output/project-context.md) — the full implementation ruleset for AI agents
- [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) — when it does not work
