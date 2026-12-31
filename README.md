<p align="center">
  <img src=".github/readme/banner.png" width="100%" alt="BitsBy8. A disk server and S-100 workbench for the Altair 8800. Real hardware over serial. Virtual machines in your browser.">
</p>

<p align="center">
  <a href="#get-it"><b>Get it</b></a> ·
  <a href="docs/HARDWARE.md">Connect an Altair</a> ·
  <a href="docs/MCP.md">MCP tools</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://github.com/joezilla/bitsby8/releases">Releases</a>
</p>

<p align="center">
  <a href="https://github.com/joezilla/bitsby8/actions/workflows/ci.yml"><img src="https://github.com/joezilla/bitsby8/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue" alt="License: GPL-3.0"></a>
</p>

**BitsBy8 is a floppy-disk server and virtual-machine workbench for the MITS Altair 8800 and other S-100 computers.** It runs on a Raspberry Pi or any Linux or macOS machine. It serves disk images to a real Altair through the **FDC+ Enhanced Floppy Disk Controller** over serial. It also builds and boots fully emulated S-100 machines (8080 or Z80, CP/M, IMDOS, SOLOS) right in your browser, with no hardware at all. A web UI, a REST API and an MCP server for AI assistants all drive the same live system.

## Get it

Try it on your laptop first. You don't need an Altair:

```bash
git clone https://github.com/joezilla/bitsby8.git && cd bitsby8
pnpm install
pnpm dev:all            # backend + web UI, live-reloading
open http://localhost:3000
```

You need **Node.js 22+** and **pnpm**. Then open **Machine Profiles**, launch one of the presets, and watch it boot.

For a Raspberry Pi wired to real hardware, build and install the Debian package and run it as a service:

```bash
make deb
sudo apt install ../bitsby8_*.deb
sudo nano /etc/bitsby8/bitsby8.config.json   # serial port, drives, …
sudo systemctl enable --now bitsby8
```

The web UI is then at `http://<pi-hostname>:3000`. If you're upgrading from an older `fdcsds` install, apt replaces it and moves your config, data and database across. The full guide is in [DEBIAN-PACKAGE.md](DEBIAN-PACKAGE.md). With Docker, `docker compose up -d` builds and runs it ([`docker-compose.yml`](docker-compose.yml)).

## Boot a virtual Altair in your browser

<p align="center"><img src=".github/readme/cockpit.png" width="100%" alt="The run cockpit for an emulated IMSAI 8080: a front panel with lit address and data LEDs and toggle switches, and below it a serial console showing an IMDOS directory listing."></p>

Every running machine gets a **run cockpit**: an Altair-style front panel with working switches (RUN, STOP, SINGLE STEP, EXAMINE, DEPOSIT), a live serial console, and its disk drives. Set the speed to 2 MHz, 4 MHz or as fast as your machine allows, and change it while the machine runs. You can snapshot a machine and restore it later. The emulation core is [8sim](https://github.com/joezilla/8sim), and it runs in the server, so a machine keeps running when you close the tab.

## Video, too: VDM-1 and Dazzler

<p align="center"><img src=".github/readme/video.png" width="100%" alt="An emulated Processor Technology Sol-20 with its VDM-1 monitor showing a SOLOS memory dump in green phosphor characters."></p>

Machines with a video card get a **monitor** next to the console. The Processor Technology VDM-1 shows its 64×16 character screen, and the Cromemco Dazzler draws colour graphics. The keyboard goes to the machine's keyboard card, so a Sol-20 boots into SOLOS and works like the real thing.

## Build any S-100 machine from cards

<p align="center"><img src=".github/readme/profile.png" width="100%" alt="The machine profile editor for the Sol-20: CPU, clock, reset vector, terminal type, a memory-layout bar showing RAM and ROM regions, and the S-100 backplane."></p>

A **machine profile** describes a computer card by card: the CPU, RAM, boot ROM, serial ports, disk controller, video and clock, all taken from the **card catalog**. The editor draws the memory map and checks the bus before you boot, so two cards fighting over a port or an address range show up as an error, not a crash. Every save is a new version. Eight presets get you started: Altair 8800 CP/M, IMSAI 8080 (CP/M and IMDOS), Sol-20, a VDM-1 terminal, a Dazzler graphics workstation, and a blank machine to build up from.

## Serve disks to a real Altair

<p align="center"><img src=".github/readme/drives.png" width="100%" alt="The Drive Bays page: four drive bays, three with mounted CP/M and IMDOS disk images, one locked read-only, and an empty fourth bay."></p>

Mount up to four floppies, plus larger hard-disk images, and serve them to an unmodified Altair through its FDC+ controller. An Altair simulator can connect over a WebSocket instead. A drive can be read-only, or **copy-on-write**: writes go to a scratch copy, and you choose afterwards whether to commit them, keep them as a snapshot, or save them as a new disk. Several machines, real and virtual, can share one disk library, and each one keeps its own writes. The **disk library** creates, uploads, tags and snapshots images, and edits the CP/M files inside them.

Wiring, serial ports, the console terminal, a USB keyboard on the Pi, and VT52 / ADM-3A terminals are covered in [Connecting a real Altair](docs/HARDWARE.md).

## Let an AI assistant run the machine

BitsBy8 includes a [Model Context Protocol](https://modelcontextprotocol.io/) server with more than 90 tools. With it, Claude Code or any MCP client can mount disks, build and boot machines, type at the console, read the screen, and read or write the CP/M files on a disk image. It's **off by default**. You turn it on for each transport:

- **On the same machine (stdio):**
  ```json
  { "mcpServers": { "bitsby8": { "command": "bitsby8", "args": ["--mcp", "--data-dir", "/path/to/data"] } } }
  ```
- **Over the LAN (HTTP):** set an API key, then enable MCP over HTTP in *Config → MCP server* (or pass `--mcp-http`). It requires a bearer token and is meant for trusted networks; put TLS in front of it if you expose it.

The tools can write to disk images and send bytes to real hardware, so connect an assistant to a machine you care about only on purpose. The full tool list is in [docs/MCP.md](docs/MCP.md). The REST API is documented live at `/api/docs`.

<p align="center"><img src=".github/readme/machines.png" width="100%" alt="The Virtual Machines page: two emulated machines running, an IMSAI 8080 at 113 MHz and a VDM-1 terminal at 73 MHz, each driven by the API."></p>

## Run it your way

| | |
|---|---|
| **On a laptop** | Node 22 and pnpm, no hardware: virtual machines only ([development](docs/DEVELOPMENT.md)) |
| **On a Raspberry Pi** | a `.deb` and a systemd service, wired to the FDC+ ([Debian package](DEBIAN-PACKAGE.md), [hardware](docs/HARDWARE.md)) |
| **In Docker** | `docker compose up -d`, with config and data in a volume ([`docker-compose.yml`](docker-compose.yml)) |
| **With a simulator** | disks served over a WebSocket instead of serial ([WS transport](docs/WS-FDC-TRANSPORT.md)) |
| **From scripts** | the REST API with OpenAPI docs at `/api/docs` ([API](docs/API.md)) |
| **From an AI assistant** | MCP over stdio or HTTP ([MCP](docs/MCP.md)) |

Settings live at two layers. The **install-time defaults** sit in a config file (`/etc/bitsby8/bitsby8.config.json`, or `.bitsby8.config` from source) and CLI flags, and take effect on restart. **Day-to-day settings** are changed live in the web UI, REST or MCP, and stored in a SQLite database in the data directory. That directory (`/var/lib/bitsby8` on a `.deb` install) also holds your disk library, uploads and cassettes.

## Work on it

BitsBy8 is TypeScript: Express, SQLite and the [8sim](https://github.com/joezilla/8sim) emulation core on the server, and Svelte for the web UI.

```
src/          server: drives, FDC protocol, instances, REST routes, MCP server
frontend/     Svelte web UI
test/         Jest suite
docs/         user, integration and architecture docs
debian/       Debian packaging and systemd unit
```

Run `pnpm install`, then `pnpm dev:all`. `pnpm run check` runs the full gate: `tsc`, lint, the OpenAPI drift check, Jest, and `svelte-check`. Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [CONTRIBUTING.md](CONTRIBUTING.md). AI agents should read [`CLAUDE.md`](CLAUDE.md) first.

The product is BitsBy8. The repository was once called `fdcplus-web`, and the CLI keeps an `fdcsds` alias for older installs. The screenshots on this page come from the presets and sample disks. The banner is drawn from [one HTML file](.github/readme/banner.html).

## License and credits

[GPL-3.0](LICENSE).

- **BitsBy8 software** (disk server, web interface, virtual machines, MCP server): Joe Toppe, 2024 to the present.
- **FDC+ Enhanced Floppy Disk Controller hardware:** Mike Douglas, [deramp.com](http://www.deramp.com). BitsBy8 talks to that controller over serial; the hardware is a separate product.

See [AUTHORS](AUTHORS) for all contributors. Further reading: [FDC+ documentation](http://www.deramp.com) · [Altair 8800 on Wikipedia](https://en.wikipedia.org/wiki/Altair_8800) · [Node SerialPort](https://serialport.io/).
