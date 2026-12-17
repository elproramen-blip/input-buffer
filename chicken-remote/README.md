# 🐔 Chicken Remote

Play the games on your Windows gaming laptop from a Chromebook, using nothing but Google Chrome on the Chromebook.

- **Host** = your Acer Nitro V 15 (Windows 10/11). It captures the screen, streams it and receives your keyboard and mouse.
- **Client** = your Chromebook. It opens a web page in Chrome. Nothing to install.

```
 Chromebook (Chrome only)                         Gaming laptop (Windows)
 ┌──────────────────────────┐                     ┌────────────────────────────────────────┐
 │ client page              │  1. room code +     │ Node.js server  (server/)              │
 │  · video player          │     password   ───▶ │  · signaling, auth, host approval      │
 │  · keyboard/mouse capture│  WebSocket (wss)    │  · public port 8080 (Chromebook)       │
 │  · stats + settings      │                     │  · control port 8081 (127.0.0.1 only)  │
 └──────────┬───────────────┘                     │                 ▲ input events          │
            │ 2. WebRTC (DTLS-SRTP, peer-to-peer) │                 │                       │
            │    video+audio  ◀──────────────     │ Host panel in Chrome/Edge (public/host)│
            │    input data channels ─────────▶   │  · screen capture (getDisplayMedia)    │
            └─────────────────────────────────────│  · H.264 hardware encoding (WebRTC)    │
                                                  │                 │                       │
                                                  │ input-helper.ps1 ──▶ Win32 SendInput    │
                                                  └────────────────────────────────────────┘
```

Video goes **directly** between the two machines whenever possible (peer-to-peer). Only the small connection
setup messages go through the server.

## Website

- **Website:** <https://elproramen-blip.github.io/input-buffer/>
- **Chromebook app:** <https://elproramen-blip.github.io/input-buffer/app/>

The Chromebook app on the website is the same page the laptop serves, hosted by GitHub, so its address never
changes and you can bookmark it. You enter the laptop's **computer address** from the host panel (for example
`seasonal-deck-organisms-sf`), the room code and the password. The host panel's **Copy Chromebook link** button
copies a link that fills in the address and room code for you.

The website app needs `start-host-anywhere.bat`: Chrome only lets an `https://` page reach the laptop through the
tunnel's secure address. On the same Wi-Fi without the tunnel, open the `http://192.168.x.x:8080` link from the
host panel instead.

**Turning the website on (one time, repository owner):** on GitHub open the repository → **Settings → Pages**.
Under *Build and deployment* pick **Source: Deploy from a branch**, **Branch: `claude/kind-pascal-5igs3j`**, folder
**`/docs`**, and click **Save**. The site is live a minute or two later. If you merge this branch into `main`,
pick `main` and `/docs` there instead.

The files in `../docs/` are generated. Edit `site/` (landing page) or `public/` (app) and run
`npm run build:site`; `npm test` fails while `docs/` is out of date.

---

## What you need on the Windows laptop, and why

| Software | Needed? | Why |
|---|---|---|
| **Google Chrome or Microsoft Edge** | Yes (you have Edge already) | Captures the screen and does hardware H.264 encoding through WebRTC. |
| **Node.js LTS** (free, nodejs.org) | Yes | Runs the server. A web page can't press keys or move the mouse on Windows (browsers block that for safety), so a small local program has to do the input injection. Node also runs the signaling server. |
| **PowerShell + .NET Framework** | Already part of Windows | `host-tools/input-helper.ps1` compiles a tiny C# helper that calls the Windows `SendInput` API, draws the red "REMOTE CONTROL ACTIVE" bar and registers the emergency hotkey. Nothing to install. |
| **cloudflared** (free) | Only to connect from **another network** | Your laptop sits behind a home router, so the Chromebook at school can't reach it directly. A Cloudflare quick tunnel gives you a public `https://…trycloudflare.com` link without router setup. It also gives you HTTPS, so the password travels encrypted. |
| **A TURN server** (free tier) | Only if a network blocks direct connections | Some school or hotel firewalls block peer-to-peer UDP. A TURN server relays the stream (still encrypted end to end). See [TURN](#turn-relay-for-strict-networks). |

The Chromebook needs **only Chrome**.

---

## Files

Everything lives in the `chicken-remote/` folder. You don't need to type any of it yourself; download the folder
(see Setup step 2). This is what each file does:

```
chicken-remote/
├── start-host.bat               ← double-click to start (same network)
├── start-host-anywhere.bat      ← double-click to start with a public link (different networks)
├── .env.example                 ← settings template (copied to .env on first start)
├── package.json                 ← Node project file (one dependency: ws)
├── server/
│   ├── index.js                 ← starts both web servers, routing, security headers, tunnel
│   ├── config.js                ← reads .env / environment variables
│   ├── signaling.js             ← rooms, password check, host approval, sessions, reconnect tokens
│   ├── auth.js                  ← room codes, scrypt password hashing, brute-force limiter
│   ├── ice.js                   ← STUN/TURN server list (incl. Cloudflare TURN credentials)
│   ├── input.js                 ← validates remote input, tracks held keys, releases on disconnect
│   ├── keymap.js                ← browser key codes → Windows scan codes
│   └── backends/
│       ├── windows.js           ← runs the PowerShell helper, restarts it if it crashes
│       └── dryrun.js            ← logs input instead of injecting (testing on non-Windows)
├── host-tools/
│   └── input-helper.ps1         ← C# SendInput helper, red on-screen bar, panic hotkey
├── public/                      ← web pages
│   ├── index.html               ← Chromebook client (dashboard + stream)
│   ├── css/app.css              ← dark gaming theme
│   ├── img/logo.svg
│   ├── js/client.js             ← client logic: join, WebRTC receiver, HUD, reconnect
│   ├── js/input.js              ← keyboard + mouse capture (pointer lock, raw mouse)
│   ├── js/stats.js              ← FPS, ping, bitrate, loss, quality rating
│   ├── js/common.js             ← quality ladder, adaptive controller, codec preference, WebCodecs probe
│   └── host/host.html, host.js  ← host control panel (only reachable from the laptop itself)
├── site/                        ← GitHub website: landing page, its CSS and screenshots
├── scripts/build-site.js        ← builds ../docs (landing page + Chromebook app) for GitHub Pages
└── test/                        ← automated tests (see Testing)

../docs/                         ← generated website that GitHub Pages serves (npm run build:site)
```

---

## Setup on the Windows laptop (one time)

1. **Install Node.js LTS** from <https://nodejs.org> (default options). Reboot or sign out and back in afterwards.
2. **Get the project.** Either:
   - On GitHub open this repository, switch to the branch `claude/kind-pascal-5igs3j`, click **Code → Download ZIP**,
     extract it, and open the `chicken-remote` folder; or
   - `git clone -b claude/kind-pascal-5igs3j https://github.com/elproramen-blip/input-buffer.git` and open `input-buffer\chicken-remote`.
3. Optional, only for different networks: **install cloudflared**. Open *PowerShell* and run
   `winget install --id Cloudflare.cloudflared`, then close PowerShell.
4. Optional: copy `.env.example` to `.env` and set `HOST_NAME` (shown on the Chromebook) or a fixed `HOST_PASSWORD`.

## Every time you want to play

**On the laptop**

1. Double-click **`start-host.bat`** (same Wi-Fi) or **`start-host-anywhere.bat`** (school or any other network).
   - First start: it installs dependencies (about 10 s). If Windows Firewall asks about Node.js, allow **Private networks**.
2. The host panel opens at `http://localhost:8081`. Choose a password and click **Create Room**.
3. Note the **room code** (e.g. `K7QM-3XRA`) and what *Connect from the Chromebook* shows:
   - *Anywhere* (`start-host-anywhere.bat`): the **computer address**, e.g. `seasonal-deck-organisms-sf`. It shows
     up a few seconds after start and changes every time you start. **Copy Chromebook link** copies a link to the
     website app with the address and room code filled in.
   - *Same Wi-Fi*: `http://192.168.x.x:8080`
4. Start your game. Windowed or **borderless** fullscreen works best (see [Gaming tips](#gaming-tips)).

**On the Chromebook**

1. Open <https://elproramen-blip.github.io/input-buffer/app/> (or the link you copied, or on the same Wi-Fi the
   `http://192.168.x.x:8080` link) and click **Join Room**. Enter the computer address (website only), the code,
   the password and a device name.
2. On the laptop, a **Connection request** pops up. Click **Approve & share screen**, choose **Entire screen**
   and tick **Also share system audio**.
3. The stream starts. Click the video to capture the mouse, and press **Fullscreen** in the top bar.

To stop: click **Disconnect** on either side, close the host tab, press **Ctrl+Alt+Shift+X** on the laptop,
or close the console window.

---

## Controls on the Chromebook

| Action | How |
|---|---|
| Show the top bar | Move the mouse to the top edge (desktop mode) or press **Ctrl+Alt+Shift+M** |
| Free the mouse / open settings | **Ctrl+Alt+Shift+M** |
| Exit fullscreen | **Hold Esc** for 2 s (a short Esc goes to the game) |
| Game mouse mode | Mouse is captured; raw relative movement goes to the game (FPS cameras) |
| Desktop mouse mode | Pointer maps 1:1 onto the laptop screen (menus, launchers, Windows) |
| Sensitivity | Settings → *Mouse sensitivity* (0.1× to 4×) |
| Stats | **Stats** button: FPS, ping, bitrate, resolution, loss, jitter, decode time, route |
| Search key | Sent as the Windows key |

**Quality settings** (Settings panel): resolution (native/1440p/1080p/900p/720p/540p), frame rate (30/60/90/120),
bitrate (auto or 3 to 40 Mbps), content type (Gaming = keep frame rate, Desktop = keep sharpness) and
**Auto-adjust to network speed**.

## How the gaming optimizations work

- **Hardware encoding**: the host prefers **H.264**, which Chrome/Edge encode on the NVIDIA GPU (NVENC through
  Media Foundation) and Chromebooks decode in hardware. Where Chrome exposes it, the host panel and the client's
  settings show the encoder and decoder actually in use (Chrome hides these names from pages it doesn't consider
  allowed to see hardware details, in which case they show "-"). A **WebCodecs** probe
  (`VideoEncoder.isConfigSupported` with `prefer-hardware`) reports hardware support before you connect.
  WebRTC does the encoding itself, because it already includes congestion control and a jitter buffer. A
  WebCodecs-over-data-channel pipeline would have to rebuild those and would add latency, not remove it.
- **Latency first**: the receiver's jitter buffer target is set to 0 (`jitterBufferTarget`), content hint is
  `motion`, degradation preference is `maintain-framerate` (lower resolution before dropping frames),
  and encodings get high network priority.
- **Input path**: keys, buttons and wheel go over a reliable ordered data channel; mouse motion goes over an
  **unordered, no-retransmit** channel so a lost packet never delays newer movement. Motion is coalesced to
  ≤ 250 packets/s, read from `pointerrawupdate` (not frame-aligned), and in game mode uses
  `requestPointerLock({ unadjustedMovement: true })` for raw mouse deltas. Keys are injected as **scan codes**,
  which games that use DirectInput / raw input require.
- **Adaptive quality**: every 2 s the host reads packet loss, available bandwidth and encoder limits. After two bad
  readings it steps down a quality ladder (bitrate → resolution → finally 30 fps). After 10 s of healthy readings it
  steps back up. The first 10 s after connecting are ignored, because WebRTC always starts at a low bitrate.
- **Auto reconnect**: if only the signaling connection drops, the stream keeps running and the client resumes with a
  one-time token. If the video connection breaks, the host restarts ICE and, if that fails, builds a fresh connection.
  If the host restarts, the client keeps retrying, and you approve it again.

## Security

- **Three locks**: room code (≈40 bits, random) + password (scrypt-hashed in memory, never stored on the
  Chromebook) + **a click on the laptop** for every new device. Nothing is forwarded before approval.
- **Brute-force protection**: wrong code and wrong password give the same error. 5 failures from one IP in
  15 min lock that IP (the real IP is used even behind the tunnel). 10 failures against the room rotate the room
  code automatically and warn you.
- **Host-only control port**: the host panel and the input path listen on `127.0.0.1:8081` only and reject
  WebSocket connections from any other origin, so neither other machines nor other websites can reach them. The
  host page is not served on the public port at all.
- **Server-side gate**: the server drops input unless an approved session exists and input is enabled.
- **Encryption**: WebRTC media and data channels are always encrypted (DTLS-SRTP). Use the `https://` tunnel
  link so the password and signaling are encrypted too. On plain `http://` LAN links only your local network
  could see them.
- **Always visible**: red **REMOTE CONTROL ACTIVE** bar on the laptop screen (always on top, click-through), red
  banner + tab title in the host panel, Chrome's own "sharing your screen" indicator. **Ctrl+Alt+Shift+X** on the
  laptop keyboard kills the session instantly; all held keys and buttons are released on every disconnect.
- **The website is only files.** GitHub serves the page and nothing else: your password and the stream go from
  Chrome straight to your laptop, never through GitHub.
- One controlling device at a time. Approving a new one disconnects the old one (you're warned first).
- Reconnect tokens are 256-bit, single-use (rotated on every resume) and expire after `RESUME_GRACE_SECONDS`.
  You can turn quick reconnect off in the host panel; then every reconnect needs approval.

## TURN relay for strict networks

If the stats show the connection never starts (stuck on "Starting stream…"), the network is probably blocking
peer-to-peer UDP. Set up TURN in `.env` (see the options there) and restart:

- **Cloudflare Realtime TURN** (free tier): Cloudflare dashboard → Realtime → TURN → create a key, then set
  `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`. The server fetches short-lived credentials automatically, including
  `turns:` on port 443, which gets through most firewalls.
- Any other TURN provider: set `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`.

TURN credentials are only sent to the host panel and to *approved* devices. The host panel's *Force TURN relay*
checkbox lets you test the relay.

## Gaming tips

- Use **borderless windowed** fullscreen in the game. Exclusive fullscreen can cover the red on-screen bar
  (the host panel tab and Chrome's sharing indicator still show that control is active).
- If a game runs **as administrator**, Windows blocks input from normal programs. Run `start-host.bat` as
  administrator too (right-click → *Run as administrator*).
- Chrome's screen capture typically delivers up to **60 fps**. Higher settings are allowed but rarely reached.
- 720p60 at 8 to 10 Mbps is a good starting point on school Wi-Fi. Use Auto bitrate unless you know your speeds.
- Plug the laptop into power and Ethernet if you can. Turn off Windows "Enhance pointer precision" for
  consistent aim.

## Limitations (please read)

- **Anti-cheat games** (e.g. Valorant, some competitive shooters) may ignore or flag injected input. Don't use remote
  input with games where that could get your account banned.
- The Windows **lock screen, UAC prompts and Ctrl+Alt+Del** can't be controlled by any normal program, so unlock the
  laptop and set it to never sleep while hosting.
- The `trycloudflare.com` link changes every start. For a fixed address, set up a named Cloudflare tunnel.
- Your **school's rules and network** come first. School networks may block tunnels or WebRTC, and the school's
  acceptable-use policy may not allow this kind of remote access on school devices or school Wi-Fi. Check before
  you rely on it.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Input: dryrun (not injecting)` in the host panel | You're not on Windows, or `INPUT_BACKEND=dryrun` is set in `.env`. |
| Keys work in Notepad but not in a game | Run `start-host.bat` as administrator (game is elevated) or the game uses anti-cheat that blocks injected input. |
| "Room code or password is incorrect" | Check the code on the host panel. After 5 tries wait 15 min. |
| No "Anywhere" link / no computer address | `cloudflared` isn't installed or the tunnel is blocked. Check the console window. |
| Website says *Couldn't reach your computer at "…"* | Start the laptop with `start-host-anywhere.bat`. The address changes on every start, so check it in the host panel. |
| Website says it can only use the secure https address | You entered the `http://192.168…` link. Enter the computer address instead, or open the `http://192.168…` link itself. |
| github.io page shows 404 | GitHub Pages isn't turned on yet: see [Website](#website). |
| Stream stuck on "Starting stream…" | Peer-to-peer is blocked. Configure TURN (above). |
| No sound | When approving, tick **Also share system audio**, choose *Entire screen*, then click the video once on the Chromebook. |
| Stuttery video | Lower resolution to 720p, leave Auto-adjust on, check *Packet loss* in Stats. |
| Mouse too fast/slow | Settings → Mouse sensitivity, or toggle *Raw mouse input*. |

## Testing

```
npm install
npm test                      # unit + server integration tests (auth, signaling, approval, rate limits, reconnect, input)
npm install --no-save playwright && npx playwright install chromium
npm run test:e2e              # real Chromium host + client: video, H.264, keyboard, mouse, quality, reconnect, website
npm run build:site            # rebuild ../docs (the GitHub website) after changing site/ or public/
SITE_IMG_DIR=site/img npm run test:e2e   # also re-take the website screenshots, then build:site again
```

The website test serves `docs/` the way GitHub Pages does and connects through a stand-in
`*.trycloudflare.com` address over `wss://`, using a self-signed certificate (needs `openssl`).

On Linux/macOS the server uses the dry-run input backend automatically, so you can test everything except the
actual Windows input injection.
