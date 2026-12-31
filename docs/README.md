# BitsBy8 Documentation

Start with the [project README](../README.md) for what BitsBy8 is and how to
install it. This directory holds the detail.

---

## By what you're doing

### Running it

| Doc | For |
|---|---|
| [`WEB-INTERFACE.md`](WEB-INTERFACE.md) | Walkthrough of the web UI, page by page |
| [`HARDWARE.md`](HARDWARE.md) | Connecting a real Altair: FDC+ serial, console port, USB keyboard, terminal types |
| [`LAUNCHER.md`](LAUNCHER.md) | The `bitsby8.sh` helper script and its modes |
| [`../DEBIAN-PACKAGE.md`](../DEBIAN-PACKAGE.md) | Building and installing the `.deb`, systemd service |
| [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) | When it doesn't work |

### Integrating with it

| Doc | For |
|---|---|
| [`API.md`](API.md) | The REST surface — auth, conventions, endpoint groups |
| [`MCP.md`](MCP.md) | The MCP server — 93 tools for AI assistants |
| [`WS-FDC-TRANSPORT.md`](WS-FDC-TRANSPORT.md) | Serving disks to a simulator over WebSocket |
| [`PROTOCOL.md`](PROTOCOL.md) | The FDC+ serial wire protocol (Mike Douglas / DerAmp) |

Live API reference: `http://<host>:3000/api/docs`, generated from route JSDoc.

### Working on it

| Doc | For |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | **How the system is built, and why** |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | Setup, scripts, conventions, the check gate |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | PR and commit mechanics |
| [`../src/README.md`](../src/README.md) | Backend module map |
| [`../frontend/README.md`](../frontend/README.md) | Frontend structure and rules |
| [`../test/README.md`](../test/README.md) | Test conventions and contract suites |

### For AI agents

| Doc | For |
|---|---|
| [`../CLAUDE.md`](../CLAUDE.md) | **Authoritative** — config layering and copy-on-write "keep" semantics |
| [`../_bmad-output/project-context.md`](../_bmad-output/project-context.md) | The full implementation ruleset |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | System design, verified against the code |

---

## Reading order for a new contributor

1. [`../README.md`](../README.md) — what this thing is
2. [`ARCHITECTURE.md`](ARCHITECTURE.md) §1–4 — the shape, and how a disk gets served
3. [`DEVELOPMENT.md`](DEVELOPMENT.md) — get it running
4. [`../src/README.md`](../src/README.md) — find your way around the backend
5. Whichever of [`API.md`](API.md) / [`MCP.md`](MCP.md) / [`PROTOCOL.md`](PROTOCOL.md) matches your change

---

## Planning artifacts

[`../_bmad-output/`](../_bmad-output/) holds PRDs, epics, per-story
implementation notes, UX design docs, and the original architecture spine. These
record **intent at a point in time**, including work that was deferred or never
built. For current behavior trust the code, then
[`ARCHITECTURE.md`](ARCHITECTURE.md) — not the planning artifacts.
