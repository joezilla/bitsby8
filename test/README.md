# `test/` — Test Suite

67 Jest suites. **Mock-backed only** — no real serial port, no real GPIO, no
Altair required.

```bash
pnpm test                      # everything, serially
pnpm test -- drive-session     # one suite by name
pnpm test -- --coverage        # coverage into ./coverage
```

---

## Conventions

**Mirror the source module.** `src/foo.ts` → `test/foo.test.ts`, kebab-case,
`*.test.ts`. The root `tsconfig` excludes `test/`; Jest has its own
`roots: ['test']` and `ts-jest` preset.

**Run serially.** `pnpm test` is `jest --runInBand`, on purpose — the
hardware/serial-mock suites have a known intermittent race under parallel
execution (CI retries that job once). Run locally the same way, or you will
chase a flake that is not yours.

**Cover both surfaces.** A new service behavior generally needs a service-level
test *plus* whichever edges expose it:

| Kind | Naming | Count | How |
|---|---|---:|---|
| Service / unit | `<module>.test.ts` | 57 | Direct calls |
| REST route | `routes-*.test.ts` | 7 | supertest against the Express app |
| MCP tool | `mcp-*.test.ts` | 3 | Tool invocation against the server |

---

## Contract tests — do not loosen

Three suites are **contracts, not scaffolding**. They lock bit-exact behavior
against vintage hardware that cannot be patched to match a change made here:

| Suite | Locks |
|---|---|
| `protocol-compliance.test.ts` | The FDC+ wire protocol — run against **both** the in-process and TCP transports |
| `protocol.test.ts` | CDBL 137-byte sector format, 8-inch floppy geometry |
| `cpm-filesystem.test.ts` | CP/M directory and extent math |

If a change forces one of these to change, update it **in lockstep** and explain
why in the PR. Never relax an assertion to make a test pass — a green suite that
no longer describes the wire format is worse than a red one.

---

## What is covered

**Disk serving and copy-on-write** — `drive`, `drive-session`,
`drive-transient`, `drive-session-persist`, `drive-session-clientmounts`,
`mount-registry`, `client-mount-registry`, `client-mounts-db`,
`disk-policies`, `disk-snapshots`, `connection-manager`,
`connection-manager-inprocess`, `in-process-fdc-channel`.

**Machine workbench** — `resolver`, `instance-manager`, `instance-service`,
`instance-snapshot-service`, `catalog`, `catalog-seed`, `collision-validator`,
`bundle-service`, `card-authoring`, `card-config`, `card-detail`,
`content-address`, `presets`, `profile-service`, `profile-disk-service`,
`eprom-service`, `rom-image`.

**I/O hubs** — `console-hub`, `console-input`, `display-hub`, `keyboard-hub`,
`peripheral-registry`.

**Platform** — `config`, `config-persistence`, `port-resolver`, `release-check`,
`replay-engine`, `client-service`, `route-url`, `create-boot-disk`.

---

## Writing a new test

1. Name it after the module under test.
2. Never require physical hardware — new hardware-touching code must be testable
   behind a mock. CI has no serial port and no GPIO.
3. `onoff` may be absent; code and tests must both tolerate that.
4. better-sqlite3 is synchronous — do not `await` DB calls in assertions.
5. If the behavior is exposed over REST or MCP, add a `routes-*` or `mcp-*`
   suite too.

---

## See also

- [`../docs/DEVELOPMENT.md`](../docs/DEVELOPMENT.md) — environment and the `pnpm check` gate
- [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md#testing-architecture) — why the layering makes both surfaces testable
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — PR expectations
