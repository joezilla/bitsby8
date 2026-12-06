# `frontend/` — Web UI

Svelte 5 · Vite 6 · Tailwind 4 · TypeScript. Package `bitsby8-frontend`.

A **separate TypeScript project** from the backend, with its own tsconfig and
its own module system (**ESM** — the backend is CommonJS). The two never share
config, and one's import style does not work in the other.

---

## Running it

```bash
pnpm --filter bitsby8-frontend dev     # Vite dev server alone
pnpm dev:all                           # backend + frontend together (usual)
```

| Command | Does |
|---|---|
| `dev` | Vite dev server with HMR |
| `build` | Production bundle into `dist/` |
| `preview` | Serve the production build |
| `check` / `typecheck` | `svelte-check` — part of the repo-wide `pnpm check` gate |

In development the UI talks to the backend on port 3000. In production the
backend serves the built bundle as static files.

---

## Layout

```
src/
  App.svelte              Shell + routing
  lib/
    pages/                One component per sidebar section (10)
      DisksPage · DrivesPage · MachinesPage · CatalogPage · ProfilesPage
      TerminalPage · ClientsPage · CassettesPage · ScriptsPage · ConfigPage
    components/
      shell/              Sidebar, layout chrome (3)
      shared/             Reusable UI — modals, tables, controls (22)
      machines/           Run cockpit — console, front panel, video (7)
      profiles/           Backplane editor, card config (5)
      catalog/            Card browser and datasheet (2)
      chat/               Assistant panel (1)
    stores/               Shared state (10)
      route · route-url · theme · toast · terminalSession · terminalHealth
      cockpitLayout · configDirty · keyboardRoute · pageVisible
    services/
      api.ts              Typed REST client
      socket.ts           socket.io client
    types/
      api.ts              Shared response types
```

---

## The rules

**1. All server access goes through `lib/services/`.** Components never call
`fetch` and never open a socket directly — use the typed `api.ts` and
`socket.ts` clients. This keeps auth handling, error mapping, and the 401 reload
flow in one place.

**2. Import via `$lib/*`.** Never deep relative paths across the frontend tree.

**3. Type-only imports must use `import type { ... }`.** `verbatimModuleSyntax`
is on; ordinary imports of types fail `svelte-check`, which gates CI.

**4. Shared state lives in `lib/stores/*`.** Pages in `lib/pages/*`, reusable UI
in `lib/components/`.

---

## Auth model

The UI authenticates with an **HttpOnly session cookie** (`fdcSession`,
SameSite=Lax) obtained from `POST /api/auth/login`.

**API keys never enter the browser.** They are for machine clients — MCP, curl,
external simulators — only.

Sessions are held in server memory and die on daemon restart. On a 401/403
mid-session the app hard-reloads to re-authenticate; `AuthGate` handles this
automatically, so you generally do not need to think about it.

---

## Live state

The server pushes a full `status` payload over socket.io every second and on
change — drives, serving state, connected clients. Terminal output, replay
progress, machine consoles, and video frames arrive on their own channels.

Prefer subscribing to pushed state over polling REST.

---

## See also

- [`../docs/WEB-INTERFACE.md`](../docs/WEB-INTERFACE.md) — UI walkthrough
- [`../docs/API.md`](../docs/API.md) — the REST surface behind `api.ts`
- [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) — how the frontend fits the whole
