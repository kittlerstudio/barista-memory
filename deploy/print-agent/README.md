# The print agent: printing from a Pi next to the printer

The MXW01 is a Bluetooth LE printer with a range of a few metres. When the
server that runs the archive is further away than that, the receipts are
still rendered there, and a small agent on a Linux box within range — the
kiosk Pi beside the espresso machine — does only the Bluetooth part.

```
server (rpi-server)                         kiosk Pi (barista-kiosk)
  renderShotReceipt → raster → packRows ──HTTP:8093──► barista-print-agent
                                                        └─ BlueZ (D-Bus) ─BLE─► MXW01
```

The agent is `src/printer/agent.ts`. It reuses `link.ts`, `bluez.ts` and
`mxw01.ts` — the same driver the server uses when no print host is set —
and imports nothing else, so it ships as those modules plus dbus-next
(about 1.4 MB, pure JavaScript, no build on the Pi).

## API

| Request | Body | Answer |
|---|---|---|
| `GET /health` | — | `{agent, version, bluetooth, busy}` |
| `POST /print` | `{mac, intensity, lines, rows}` (rows: base64, 48 bytes a line) | `{ok, lines, completed}` or `{ok: false, code, message}` |
| `POST /status` | `{mac}` | `{ok, status}` |
| `POST /scan` | `{seconds}` | `{bluetooth, devices}` |

One job at a time; a second gets `BUSY`. With `PRINT_AGENT_TOKEN` set on the
agent every request needs `Authorization: Bearer <token>`, and the server
sends `GAGGIMATE_PRINT_AGENT_TOKEN`.

The server probes `/health` (2.5 s timeout) before every job. A kiosk that is
off does not refuse connections, it is silent, so without the probe a print
would wait out its full budget (280 s: three connect attempts of up to 54 s
each, then the job) before saying anything.

## Install

From a checkout with `npm ci` done, on a clean tree:

```bash
deploy/print-agent/deploy.sh barista-kiosk        # or GAGGIMATE_PRINT_AGENT_SSH in .env
```

It compiles, bundles (`bundle.mjs`), copies the bundle to
`~/barista-print-agent` on the Pi (the previous one is kept as
`~/barista-print-agent.old`), checks that the module graph loads, and
restarts the service if it exists. `VERSION` holds the commit, shown by
`/health` and the Settings page. The Pi gets no git checkout on purpose:
`npm ci` and `tsc` for the whole project on a Pi Zero 2 W next to the kiosk
browser would cost more than the agent ever will.

The first time, run the setup once on the Pi, typing the sudo password:

```bash
ssh -t barista-kiosk sudo ~/barista-print-agent/deploy/setup.sh
```

`setup.sh` is idempotent. It:

1. installs `nodejs` from Debian (trixie: 20.x, which is enough — the agent
   needs no `node:sqlite`);
2. sets `Experimental = true` in `/etc/bluetooth/main.conf` (backup
   `main.conf.bak-<date>`) and restarts `bluetooth`. BlueZ 5.80+ connects
   the MXW01 only when `PreferredBearer=le` can be set, and that property
   exists only in experimental mode;
3. lifts an rfkill soft block on the Bluetooth radio, if there is one
   (barista-kiosk came with it blocked; BlueZ cannot power a blocked
   adapter, `bluetoothctl show` says `PowerState: off-blocked`);
4. writes `/etc/default/barista-print-agent` (port, bind address, token —
   all commented out) if it is missing;
5. installs `barista-print-agent.service` for the invoking user and starts it.

No group membership is needed: Debian's BlueZ D-Bus policy lets any local
user talk to `org.bluez`.

Then point the server at it: Settings → Receipt printer → *Print through
(host)* = `192.168.1.113`, or `GAGGIMATE_PRINT_HOST` in the server's
environment. The printer's address stays where it was.

## Checking it

```bash
curl -s http://192.168.1.113:8093/health
journalctl -u barista-print-agent -f            # on the Pi: one line per job
```

The Settings page says whether the agent answers and which version it runs.

## On a Pi Zero 2 W

- **Memory.** The service runs with `--max-old-space-size=24` and
  `MemoryMax=96M`, so it can never push the kiosk browser (WPE, ~110 MB)
  into swap. Measured on barista-kiosk (Node 20.19, 2026-12-11): 61 MB RSS
  idle, of which 14 MB anonymous — the rest is libnode's shared, file-backed
  pages the kernel can drop; 76 MB RSS / 31 MB anonymous after printing a
  681-line receipt (27 s). `--jitless` or `--lite-mode` save only ~6 MB.
- **One radio.** Wi-Fi and Bluetooth share the CYW43436. The agent holds the
  Bluetooth side only during a job: an up to 8 s LE scan for the printer,
  the connection, ~15 ms per line, then it disconnects. Wi-Fi may stutter
  during the scan; the kiosk page reconnects its live stream on its own. The
  HTTP request itself has already arrived by then, and the reply is small.
- **Removing it:** `sudo systemctl disable --now barista-print-agent`,
  `sudo rm /etc/systemd/system/barista-print-agent.service
  /etc/default/barista-print-agent`, `rm -r ~/barista-print-agent*`, and
  clear *Print through* in Settings.
