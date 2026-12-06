# BitsBy8 — MCP Server

BitsBy8 ships a [Model Context Protocol](https://modelcontextprotocol.io/)
server exposing **93 tools**, letting an AI assistant operate the disk server
and the virtual machines directly: mount images, read and write CP/M files,
assemble an S-100 machine, boot it, and drive its console.

It is **off by default**. Turn it on deliberately.

> ⚠️ **These tools write.** They modify disk images, overwrite master images via
> splinter commits, and send bytes to real hardware over a serial port. Point an
> assistant at a production machine only if you mean to.

---

## Enabling it

### Local — stdio

The daemon runs as a subprocess of your assistant and speaks MCP over
stdin/stdout. No network, no API key.

```json
{
  "mcpServers": {
    "bitsby8": {
      "command": "bitsby8",
      "args": ["--mcp", "--data-dir", "/var/lib/bitsby8"]
    }
  }
}
```

Point `--data-dir` at the same directory the daemon uses so both see one disk
library and one database.

### Over the network — HTTP

Mounts `/mcp` on the existing web server. Requires an API key, and the endpoint
is **bearer-only** — session cookies are deliberately rejected there, closing a
CSRF vector where a browser on the same origin could POST to `/mcp` carrying the
operator's UI cookie.

1. Set an API key (*Config → Web/API*, or `apiKey` in the config file).
2. Enable MCP-over-HTTP (*Config → MCP server*, or `--mcp-http`).
3. Restart — config-file changes are restart-required.

```
Authorization: Bearer <api-key>
```

There is no TLS in the daemon. On anything but a trusted LAN, put a reverse
proxy in front of it.

---

## Tool catalog

All 93 tools, grouped. Every one is a thin adapter over the same service a REST
route uses — so anything the API can do, an assistant can do, and the two can
never drift.

### Status and discovery — 5
`get_status` · `list_serial_ports` · `list_terminal_ports` · `list_uploads` ·
`list_peripherals`

### Disk library — 13
`list_disk_images` · `create_disk_image` · `clone_disk_image` ·
`delete_disk_image` · `upload_disk_image` · `format_disk_image` ·
`snapshot_disk_image` · `list_disk_snapshots` · `delete_disk_snapshot` ·
`rollback_disk_image` · `update_disk_notes` · `get_disk_write_policy` ·
`set_disk_write_policy`

### Drive bays — 8
`list_drives` · `mount_disk` · `unmount_disk` · `set_drive_readonly` ·
`commit_transient` · `save_transient_snapshot` · `enable_disk_serving` ·
`disable_disk_serving`

### CP/M filesystem — 6
`list_cpm_files` · `read_cpm_file` · `write_cpm_file` ·
`write_cpm_file_from_upload` · `delete_cpm_file` · `get_cpm_disk_info`

Reads and writes files *inside* a disk image without booting anything — the
fastest way to get a program onto a disk.

### Multi-client serving — 10
`list_clients` · `set_client_name` · `forget_client` · `set_client_drive` ·
`clear_client_drive` · `commit_client_splinter` ·
`save_client_splinter_snapshot` · `save_client_splinter_as_disk` ·
`get_multi_client_settings` · `set_multi_client_settings`

### Terminal — 8
`open_terminal` · `close_terminal` · `send_to_terminal` ·
`read_terminal_output` · `clear_terminal_buffer` · `get_terminal_status` ·
`run_terminal_command` · `configure_serial`

`run_terminal_command` is prompt-aware: it sends a command and waits for the
prompt to come back, rather than making the assistant poll and guess.

### Card catalog — 9
`list_card_definitions` · `get_card_definition` · `get_card_detail` ·
`list_card_kernels` · `author_card` · `delete_authored_card` ·
`validate_card_config` · `burn_eprom` · `erase_eprom`

### Machine profiles — 13
`list_machine_profiles` · `get_machine_profile` · `create_machine_profile` ·
`update_machine_profile` · `delete_machine_profile` · `clone_machine_profile` ·
`rename_machine_profile` · `validate_machine_profile` ·
`auto_assign_machine_profile` · `list_machine_profile_versions` ·
`export_machine_profile` · `import_machine_profile_bundle` ·
`list_machine_presets`

`validate_machine_profile` runs the collision validator — every port, IRQ, and
memory-region conflict, naming both offenders. `auto_assign_machine_profile`
sweeps a colliding card for a free base port.

### Machine instances — 14
`list_machine_instances` · `get_machine_instance` · `define_machine_instance` ·
`create_transient_instance` · `start_machine_instance` ·
`stop_machine_instance` · `destroy_machine_instance` · `set_instance_speed` ·
`read_instance_console` · `write_instance_console` · `run_instance_command` ·
`snapshot_machine_instance` · `list_instance_snapshots` ·
`restore_instance_snapshot`

An assistant is a console subscriber like any other — it can read a machine's
output while a human watches the same console in the browser.

### Scripts and replay — 6
`list_scripts` · `read_script` · `write_script` · `start_replay` ·
`cancel_replay` · `get_replay_status`

### Cassettes — 1
`list_cassettes`

---

## A worked loop

Assemble, boot, and use a machine without touching the UI:

1. `list_machine_presets` → pick a starting point
2. `create_machine_profile` → or `clone_machine_profile` from a preset
3. `validate_machine_profile` → catch bus collisions before building
4. `define_machine_instance` → then `start_machine_instance`
5. `read_instance_console` / `write_instance_console` → drive it
6. `write_cpm_file` → drop a program onto its disk
7. `snapshot_machine_instance` → keep the result

For a transient experiment, `create_transient_instance` leaves no residue —
memory-only, with an ephemeral splinter discarded on destroy.

---

## Error handling

Tools surface failures via `isError` with the message from the underlying
`ServiceError` — the same message the REST API would return, sanitized by
`safeErrorMessage`. The most common non-obvious one:

> **409 — commit refused.** A splinter commit is rejected when the base image is
> held read-write by a live master-write path. Use `save_client_splinter_as_disk`
> instead; it copies to a new image and never touches the base.

---

## Safety notes

- **Writes are real and mostly immediate.** There is no undo on
  `delete_disk_image` or a committed splinter. `snapshot_disk_image` first if
  you care about the bytes.
- **`commit_client_splinter` is a hot base-swap**, not a copy. It replaces the
  master in place and reloads every open handle. Readers of that base see new
  bytes. `save_client_splinter_as_disk` is the non-destructive alternative.
- **Terminal tools reach physical hardware.** `send_to_terminal` puts bytes on a
  real serial port attached to a real machine.
- **Config tools are restart-required.** A config write does not change daemon
  behavior until restart; live behavior comes from the DB layer.

---

## See also

- [`API.md`](API.md) — the same capabilities over REST
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — why REST and MCP share one service layer
- [`../README.md`](../README.md) — installation and setup
