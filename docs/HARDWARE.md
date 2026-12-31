# Connecting a real Altair

How to wire BitsBy8 to real hardware: the FDC+ disk controller, a console
terminal port, a USB keyboard on the Pi, and the terminal dialects (VT102,
VT52, ADM-3A) that the console speaks. For what BitsBy8 is and how to install
it, start with the [project README](../README.md).

---

## The FDC+ disk controller

Wire the FDC+ controller to a USB serial adapter and point BitsBy8 at that port:

```bash
bitsby8 -p /dev/ttyUSB0 -0 disks/cpm22.dsk -w
# -p  serial port for the FDC+     -0..-3  mount a disk to a drive
# -w  enable the web interface     -b <rate>  set baud (default 230400)
```

A second serial port can drive an interactive **console terminal** in the web UI:

```bash
bitsby8 -p /dev/ttyUSB0 -0 disks/cpm22.dsk \
  --terminal-port /dev/ttyUSB1 --terminal-baud 9600 -w
```

A few setup notes:

- **Serial permissions (Linux):** add your user to the `dialout` group (`sudo usermod -aG dialout $USER`, then log out and back in).
- **Stable port names:** USB port names like `/dev/ttyUSB0` can shuffle across reboots. Run `bitsby8 --show-persistent-paths` to get a stable `/dev/serial/by-id/...` path for your config.
- **No physical FDC+?** An Altair *simulator* can connect over WebSocket instead of serial. See [WS-FDC-TRANSPORT.md](WS-FDC-TRANSPORT.md).

Generate a starter config any time with `bitsby8 --example-config > .bitsby8.config`, and run `bitsby8 --help` for the full option list.

---

## Typing on a keyboard plugged into the Pi

On Linux, a USB keyboard attached to the BitsBy8 box can type straight into the **terminal serial port**, so you can use the Altair's console without a browser. To turn it on, go to **Config → USB keyboard → terminal**. The switch and the keyboard choice take effect immediately. The install-time defaults live in the `keyboard` section of the config file:

```json
"keyboard": { "enabled": false, "device": "auto", "grab": true, "backspace": "del", "enter": "cr" }
```

- **`device`:** `auto` uses the first `/dev/input/by-id/*-event-kbd` and picks the keyboard up again after you unplug and replug it. You can also give a specific `/dev/input/...` path.
- **Permissions:** the service user must be in the `input` group. The `.deb` sets this up. For a source install, run `sudo usermod -aG input $USER`.
- **Exclusive grab (`grab: true`):** a small `python3` helper (`scripts/bitsby8-kbdgrab`) takes the keyboard exclusively, so the Pi's own login console on tty1 doesn't also receive what you type. Without `python3`, or with `grab: false`, capture still works, but the keys also reach tty1.
- **What it sends:** US layout. Ctrl+letter sends control codes (Ctrl-C is 0x03). The arrow keys are sent in the serial terminal's dialect: VT100 sequences for VT102, `ESC A`–`D` for VT52, and `^K ^J ^H ^L` for ADM-3A. Backspace sends DEL or BS and Enter sends CR, CRLF or LF, as configured.
- **When keys are dropped:** keys typed while the terminal port is closed, or while an XMODEM send or a replay is running, are dropped and counted. They are not sent.
- **MCP:** the `get_keyboard_capture` and `set_keyboard_capture` tools expose the same live controls.

---

## Terminal types

Much CP/M software was installed for a VT52 or a Lear Siegler ADM-3A rather than an ANSI terminal. The browser console translates those dialects for display, and sends the cursor keys in their codes:

- **Virtual machine:** set **Terminal** on the machine profile. Every run of that profile uses it, and the Terminal page's **TERM** picker can override it for one session.
- **Real serial port:** pick it from **TERM** on the Terminal page. The choice is saved on the server; the USB keyboard and MCP use it too. `terminalType` in the config file is the install-time default.
- **MCP:** `create_machine_profile` / `update_machine_profile` / `create_transient_instance` / `open_terminal` take `terminalType`; console reads report it; `write_instance_console` and `send_to_terminal` take `keys: ["up", "pf1", …]` and encode them for the dialect.
