# 🐔 Chicken Remote

Made by **Gracco**.

Play the games on your Windows gaming laptop from a Chromebook, using nothing but Google Chrome on the Chromebook.

- **Host** = your Acer Nitro V 15 (Windows 10/11). It captures the screen, streams it and receives your keyboard and mouse.
- **Client** = your Chromebook. It opens a web page in Chrome. Nothing to install.

```
 Chromebook (Chrome only)                         Gaming laptop (Windows)
 ┌──────────────────────────┐                     ┌────────────────────────────────────────┐
 │ client page              │  1. room code,      │ Node.js server  (server/)              │
 │  · video player          │  email, pw proof, ─▶│  · signaling, account, email codes     │
 │  · keyboard/mouse capture│  email code (wss)   │  · public port 8080 (Chromebook)       │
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
`seasonal-deck-organisms-sf`), the room code, and your account email and password. Then you type the 6-digit code
that arrives in your Gmail. The host panel's **Copy Chromebook link** button copies a link that fills in the
address and room code for you.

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
| **Node.js LTS**, version 20 or newer (free, nodejs.org) | Yes | Runs the server. A web page can't press keys or move the mouse on Windows (browsers block that for safety), so a small local program has to do the input injection. Node also runs the signaling server. |
| **PowerShell + .NET Framework** | Already part of Windows | `host-tools/input-helper.ps1` compiles a tiny C# helper that calls the Windows `SendInput` API, draws the red "REMOTE CONTROL ACTIVE" bar and registers the emergency hotkey. Nothing to install. |
| **A Gmail account with an app password** | Yes | The laptop emails you a 6-digit sign-in code from your own Gmail. Google only allows that with an **app password**. See [Gmail sign-in codes](#gmail-sign-in-codes-app-password). |
| **cloudflared** (free) | Only to connect from **another network** | Your laptop sits behind a home router, so the Chromebook at school can't reach it directly. A Cloudflare quick tunnel gives you a public `https://…trycloudflare.com` link without router setup. It also gives you HTTPS, so the sign-in and setup messages travel encrypted (your password itself is never sent). |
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
│   ├── signaling.js             ← rooms, sign-in, email codes, host approval, sessions, reconnect proofs
│   ├── account.js               ← your account (data/account.json): password verifier, mail settings, remembered Chromebooks
│   ├── srp.js                   ← laptop side of the password sign-in (SRP) and remembered-Chromebook signatures
│   ├── mailer.js                ← small built-in email sender (Gmail or any SMTP server, TLS only)
│   ├── emails.js                ← the sign-in code and test emails
│   ├── auth.js                  ← room codes, email-code checks, rate limiters (and the old scrypt check for upgrades)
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
│   ├── css/app.css              ← dark gaming theme and animations
│   ├── fonts/                   ← Inter, Space Grotesk, JetBrains Mono (SIL Open Font License)
│   ├── img/logo.svg
│   ├── js/bg.js                 ← animated background (stars, embers, neon floor); pauses while streaming
│   ├── js/client.js             ← client logic: sign-in, WebRTC receiver, HUD, reconnect
│   ├── js/srp.js                ← SRP-6a sign-in math, shared by the Chromebook app and the laptop
│   ├── js/keystore.js           ← the remembered Chromebook's key pair (private key can't be exported)
│   ├── js/input.js              ← keyboard + mouse capture (pointer lock, raw mouse)
│   ├── js/stats.js              ← FPS, ping, bitrate, loss, quality rating
│   ├── js/common.js             ← quality ladder, adaptive controller, codec preference, code boxes
│   └── host/host.html, host.js  ← host control panel (only reachable from the laptop itself)
├── site/                        ← GitHub website: landing page, its CSS, animations and screenshots
├── data/                        ← created on first start: account.json (never uploaded, ignored by git)
├── scripts/build-site.js        ← builds ../docs (landing page + Chromebook app) for GitHub Pages
└── test/                        ← automated tests (see Testing)

../docs/                         ← generated website that GitHub Pages serves (npm run build:site)
```

---

## Setup on the Windows laptop (one time)

1. **Install Node.js LTS** (version 20 or newer) from <https://nodejs.org> (default options). Reboot or sign out and back in afterwards.
2. **Get the project.** Either:
   - On GitHub open this repository, switch to the branch `claude/kind-pascal-5igs3j`, click **Code → Download ZIP**,
     extract it, and open the `chicken-remote` folder; or
   - `git clone -b claude/kind-pascal-5igs3j https://github.com/elproramen-blip/input-buffer.git` and open `input-buffer\chicken-remote`.
3. Optional, only for different networks: **install cloudflared**. Open *PowerShell* and run
   `winget install --id Cloudflare.cloudflared`, then close PowerShell.
4. **Make a Gmail app password** (see [Gmail sign-in codes](#gmail-sign-in-codes-app-password)). Keep it handy.
5. **Create your account.** Double-click `start-host.bat`. The host panel opens at `http://localhost:8081` and asks for:
   - a computer name (shown on the Chromebook, e.g. *Acer Nitro V 15*),
   - your **Gmail address** and a **password** for Chicken Remote (at least 8 characters, not your Google password),
   - the **app password** from step 4.

   Click **Create account & email me a code**. A 6-digit code arrives in your Gmail within a few seconds; type it
   in to confirm the address. The account is saved on the laptop in `data/account.json`, so you only do this once.

## Every time you want to play

**On the laptop**

1. Double-click **`start-host.bat`** (same Wi-Fi) or **`start-host-anywhere.bat`** (school or any other network).
   - First start: it installs dependencies (about 10 s). If Windows Firewall asks about Node.js, allow **Private networks**.
2. The host panel opens at `http://localhost:8081` and opens a private room for you.
3. Note the **room code** (e.g. `K7QM-3XRA`) and what *Connect from the Chromebook* shows:
   - *Anywhere* (`start-host-anywhere.bat`): the **computer address**, e.g. `seasonal-deck-organisms-sf`. It shows
     up a few seconds after start and changes every time you start. **Copy Chromebook link** copies a link to the
     website app with the address and room code filled in.
   - *Same Wi-Fi*: `http://192.168.x.x:8080`
4. Start your game. Windowed or **borderless** fullscreen works best (see [Gaming tips](#gaming-tips)).

**On the Chromebook**

1. Open <https://elproramen-blip.github.io/input-buffer/app/> (or the link you copied, or on the same Wi-Fi the
   `http://192.168.x.x:8080` link) and click **Join Room**. Enter the computer address (website only), the room
   code, your account **email** and **password**, and a device name. Your password never leaves the Chromebook:
   the app and the laptop prove to each other that they know it (see [Security](#security)).
2. A 6-digit code arrives in your Gmail. Type it in. Tick **Remember this Chromebook** to skip the email code on
   this Chromebook for 30 days.
3. On the laptop, a **Connection request** pops up, marked *Email code verified* (or *Trusted device*). Click
   **Approve & share screen**, choose **Entire screen** and tick **Also share system audio**.
4. The stream starts. Click the video to capture the mouse, and press **Fullscreen** in the top bar.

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
| Stats | **Stats** button: FPS, ping, bitrate, resolution, loss, jitter, encode and decode time, buffer, estimated delay, route |
| Search key | Sent as the Windows key |

**Quality settings** (Settings panel): resolution (**Match this screen**, the default, or native/1440p/1080p/900p/720p/540p),
frame rate (30/60/90/120), bitrate (auto or 3 to 40 Mbps), content type (Gaming = keep frame rate, Desktop = keep
sharpness), **video codec** (Auto/H.264/VP8/VP9/AV1) and **Auto-adjust to network speed**.

*Match this screen* streams the size the Chromebook can actually show (768p on a 1366×768 screen), so the picture
is shown pixel for pixel instead of being stretched or shrunk, and every bit of the bitrate goes into pixels you see.

## How the gaming optimizations work

- **Hardware encoding**: with the codec on **Auto**, the host offers **H.264** first, which Chrome/Edge encode on
  the GPU (NVIDIA NVENC, Intel Quick Sync or AMD, through Media Foundation) and Chromebooks decode in hardware.
  The host panel lists the hardware encoders Chrome reports for WebRTC (`navigator.mediaCapabilities`, type
  `webrtc`, asked about 1080p60) and, while streaming, the encoder in use and its time per frame. Without a hardware
  encoder Chrome encodes H.264 in software on **one** CPU core: fine up to about 768p60, but if WebRTC reports the
  CPU as the limit for 3 s, the host switches to **VP8**, which can spread the work over several cores. You can pick
  the codec yourself on the Chromebook (Settings → Video codec) or in the host panel; the Chromebook's choice wins.
  WebRTC does the encoding itself, because it already includes congestion control and a jitter buffer. A
  WebCodecs-over-data-channel pipeline would have to rebuild those.
- **Latency first**: the receiver's jitter buffer target is set to 0 (`jitterBufferTarget`), content hint is
  `motion`, degradation preference is `maintain-framerate` (lower resolution before dropping frames),
  and encodings get high network priority. Video and audio travel as **separate streams**, so the video is never
  held back to line up with the audio buffer. The Chromebook sends its screen size and settings as soon as it is
  approved and the first frame already has the right size: Chrome sizes its receive buffer by the largest frames
  it has seen, so a resolution switch right after connecting (one huge keyframe) would add delay for minutes. For
  the same reason the resolution is held for the first 8 s. In a stream bench (software H.264, two Chrome
  instances on one 4-core machine) this cut the median delay from a frame being drawn on the laptop to it being
  shown on the Chromebook from about 67 ms to about 53 ms, and the Chromebook's buffer from about 33 ms to 20 ms.
- **Input path**: keys, buttons and wheel go over a reliable ordered data channel; mouse motion goes over an
  **unordered, no-retransmit** channel so a lost packet never delays newer movement. Motion is coalesced to
  ≤ 250 packets/s, read from `pointerrawupdate` (not frame-aligned), and in game mode uses
  `requestPointerLock({ unadjustedMovement: true })` for raw mouse deltas. Keys are injected as **scan codes**,
  which games that use DirectInput / raw input require.
- **Adaptive quality**: every 2 s the host reads packet loss, the bandwidth estimate and encoder limits. It steps
  down a quality ladder (bitrate → resolution → finally 30 fps; every step costs less than the one before) after
  two bad readings: more than 4% loss, or a real shortage, where the encoder already sends about all the estimate
  allows, that is well short of the target, and WebRTC has had to lower the picture for it. A calm scene (a menu,
  a pause) is *not* a shortage, even though WebRTC's estimate stays low then: it only climbs to about 1.5× what is
  really sent. CPU pressure never steps down here (WebRTC already lowers the resolution for it), it only blocks a
  step up. After 10 s of healthy readings it steps back up. The first 10 s after connecting are ignored.
- **Auto reconnect**: if only the signaling connection drops, the stream keeps running and the client resumes with a
  one-time token. If the video connection breaks, the host restarts ICE and, if that fails, builds a fresh connection.
  If the host restarts, the client keeps retrying, and you approve it again.

## Gmail sign-in codes (app password)

Every sign-in from a Chromebook needs a 6-digit code that the laptop emails to you. The laptop sends it from your
own Gmail through Gmail's mail server (`smtp.gmail.com`, port 465, TLS). Google only lets programs send mail this
way with an **app password**, a separate 16-letter password just for Chicken Remote:

1. Turn on **2-Step Verification** for your Google account:
   <https://myaccount.google.com/signinoptions/two-step-verification>.
   App passwords only exist once it is on.
2. Open <https://myaccount.google.com/apppasswords>, type the name `Chicken Remote` and click **Create**.
3. Copy the 16 letters (spaces don't matter) into the host panel: during account setup, or later under
   **Account → Email settings**, which sends a test email before saving.

Notes:

- The app password can only send mail through Gmail. It can't be used to sign in to your Google account, and you
  can delete it at any time on the same page (then enter a new one in the host panel).
- School Google accounts often don't allow app passwords. Use a personal Gmail.
- The codes come from and go to the same Gmail address, so they show up in your own inbox. If one doesn't arrive,
  check **Spam** and press **Send a new code** after 30 seconds.
- Another email service works too: in the host panel open **Use a different email service (SMTP)** and tick
  *Send codes through my own SMTP server instead of Gmail*.

**Forgot your password?** In the host panel click **Change password → Forgot your password?**. A code is sent to
your Gmail and you choose a new password. Changing or resetting the password signs out every remembered Chromebook. To
start over completely, stop the server and delete `data/account.json`.

## Security

- **Four locks**: the room code (≈40 bits, random) + your account password + **a 6-digit code emailed to your
  Gmail** + **a click on the laptop** for every new connection. Nothing is forwarded before approval.
- **Your password never leaves the Chromebook.** Signing in uses SRP-6a, a password-authenticated key exchange
  (RFC 5054 math, 2048-bit group, SHA-256): the Chromebook proves it knows the password and the laptop proves it
  knows the password's *verifier*, without either one sending the password. The laptop stores only that verifier
  (made with 600,000 rounds of PBKDF2-SHA256), so even someone who copies `data/account.json` still has to guess
  the password one slow guess at a time.
- **Fake laptops and fake links get nothing.** The app checks the laptop's proof before it sends anything else.
  A computer that can't prove it knows your password is cut off (*Stopped: not your laptop*): it never gets your
  password, your remembered-Chromebook key, a stream or your keystrokes, and it can test at most one password
  guess per sign-in. Links only fill in the form. Nothing connects until you press **Sign in**, and a link with
  a computer address you haven't used before shows a warning.
- **Sign-ins are tied to the address.** Both proofs include the computer address the Chromebook connected to.
  A sign-in that arrives through any other address (a fake page passing your sign-in on to your laptop) is
  refused even with the right password, and the host panel warns you. The laptop knows its LAN addresses,
  `localhost` and its quick tunnel; if you reach it through your own domain or another tunnel, add that
  address to `PUBLIC_HOSTS` in `.env`.
- **Remembered Chromebooks** skip only the email code, never the approval click. When you tick *Remember this
  Chromebook*, Chrome makes a key pair (ECDSA P-256). The private key can't be exported, not even by the page
  itself; the laptop keeps only the public key. Every sign-in is signed afresh, so a copied message can't be
  replayed, and the email code is still needed without that key. Remembered for 30 days, listed under
  **Account → Trusted Chromebooks** and removable one by one or all at once (**Sign out all devices**).
- **Email codes**: single use, valid for 10 minutes, 5 tries each. A new code can be requested after 30 s. The
  laptop sends at most 6 code emails per 15 minutes, and after 10 wrong codes in an hour (all devices together)
  code sign-in pauses for up to an hour. A code is only emailed after the room code, email and password
  are all correct.
- **Brute-force protection**: a wrong room code, email or password all give the same error, and a wrong email
  looks just like a right one. 5 failures from one address in 15 min lock that address. A whole IPv6 /64 counts
  as one address, the real address is used behind the tunnel, and behind other proxies only the entry the proxy
  added to `X-Forwarded-For` counts. 10 wrong passwords against the room rotate the room code automatically and
  warn you.
- **Flood limits**: sign-in math is capped at 10 per second (bursts of 20) for everyone together, so a flood of
  attempts can't slow the laptop down. At most 8 open connections per address and 200 in total
  (`MAX_SOCKETS_PER_IP`, `MAX_SOCKETS`). Oversized or broken messages are dropped without affecting anything else.
- **Host-only control port**: the host panel and the input path listen on `127.0.0.1:8081` only. They reject
  WebSocket connections from any other origin and any request whose `Host` isn't `localhost`, `127.0.0.1` or
  `[::1]`, so neither other machines nor other websites (including DNS-rebinding tricks) can reach them. The
  public port serves only a fixed list of app files; the host page and the server's own files aren't among them.
- **No accidental approvals**: when a request pops up, no button has keyboard focus and **Approve** only becomes
  clickable after a second, so a key or click you were already making can't approve anyone. Requests show above
  any other dialog.
- **No framing**: the app and the website refuse to run inside another site's page (clickjacking). The laptop's
  own pages also send `frame-ancestors 'none'` and a strict Content-Security-Policy.
- **Server-side gate**: the server drops input unless an approved session exists and input is enabled.
- **Encryption**: WebRTC media and data channels are always encrypted (DTLS-SRTP). Use the `https://` tunnel
  address (the website requires it) so the sign-in and signaling messages are encrypted too. On plain `http://`
  LAN links, someone on the same network could see the room code and email or tamper with the page, so use the
  tunnel on Wi-Fi you don't trust. Gmail is always reached over TLS, and the mail sender never sends an email
  password over an unencrypted connection.
- **Always visible**: red **REMOTE CONTROL ACTIVE** bar on the laptop screen (always on top, click-through), red
  banner + tab title in the host panel, Chrome's own "sharing your screen" indicator. **Ctrl+Alt+Shift+X** on the
  laptop keyboard kills the session instantly; all held keys and buttons are released on every disconnect.
- **The website is only files.** GitHub serves the page and nothing else: the sign-in, the email code and the
  stream go from Chrome straight to your laptop, never through GitHub. Your account lives only on the laptop.
- One controlling device at a time. Approving a new one disconnects the old one (you're warned first).
- **Quick reconnect** needs the session's secret key: the Chromebook answers a fresh random challenge from the
  laptop (good for one use) and the laptop proves itself the same way. It expires after `RESUME_GRACE_SECONDS`.
  You can turn quick reconnect off in the host panel; then every reconnect needs approval.
- **Accounts made before the SRP sign-in** need a one-time update: the host panel asks for your password once and
  switches the account over. Chromebooks are asked to wait until then, and ones remembered before the update need
  the email code once more.

**What these protections can't stop:** someone with many internet addresses can keep your laptop busy (full
connection slots, or *"Your laptop is busy with other sign-ins"*) for as long as they keep it up; they still
can't get in. If that happens, restart `start-host-anywhere.bat` to get a new computer address. A fake laptop
that you sign in to does see your email, the room code you typed and the device name, just not your password.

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
- Keep **Match this screen** and Auto bitrate unless you have a reason not to. If school Wi-Fi stutters, try 720p60.
- **Plug the laptop into its charger** and choose *Best performance* (Windows Settings → System → Power). On battery,
  Windows slows the CPU and GPU, and the encoder with them.
- **Cap the game's frame rate** at 60 (or V-Sync on). A game running at hundreds of fps leaves the GPU no time
  to encode the stream.
- Use Ethernet or **5 GHz** Wi-Fi for the laptop if you can. Turn off Windows "Enhance pointer precision" for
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
| "Room code, email or password is incorrect" | Check the code on the host panel and use your Chicken Remote password (not your Google password). After 5 tries wait 15 min. |
| No code email arrives | Check Spam. In the host panel open **Account → Email settings** and press **Send test email & save**; it shows Gmail's answer if sending fails. |
| "Gmail did not accept the app password" | Make a new app password (2-Step Verification must be on) and paste it in **Email settings**. Your normal Gmail password doesn't work there. |
| *Stopped: the computer at "…" is not your laptop* | That address isn't your laptop (an old or fake link). Use the computer address shown in your laptop's host panel. Your password wasn't sent. |
| *Your laptop doesn't use the address "…"* | You reach the laptop through a name it doesn't know (your own domain or another tunnel). Add it to `PUBLIC_HOSTS` in `.env` and restart. |
| *Your laptop is busy with other sign-ins right now* | Many sign-in attempts are arriving at once. Wait a few seconds and try again. If it keeps happening, restart `start-host-anywhere.bat` for a new address. |
| *This page is out of date* or *needs a one-time security update* | Reload the page. If it still says so, open the host panel on the laptop and enter your password once. |
| Forgot the account password | Host panel → **Change password → Forgot your password?** (a code goes to your Gmail), or delete `data/account.json` and set up again. |
| No "Anywhere" link / no computer address | `cloudflared` isn't installed or the tunnel is blocked. Check the console window. |
| Website says *Couldn't reach your computer at "…"* | Start the laptop with `start-host-anywhere.bat`. The address changes on every start, so check it in the host panel. |
| Website says it can only use the secure https address | You entered the `http://192.168…` link. Enter the computer address instead, or open the `http://192.168…` link itself. |
| github.io page shows 404 | GitHub Pages isn't turned on yet: see [Website](#website). |
| Stream stuck on "Starting stream…" | Peer-to-peer is blocked. Configure TURN (above). |
| No sound | When approving, tick **Also share system audio**, choose *Entire screen*, then click the video once on the Chromebook. |
| Stuttery video | Lower resolution to 720p, leave Auto-adjust on, check *Packet loss* in Stats. |
| Laggy (delay) | Open **Stats** on the Chromebook. *Delay (est.)* is the sum of the parts: high **Buffer** or **Jitter** = the network (Wi-Fi; try 5 GHz or Ethernet), high **Encode** = the laptop (charger, *Best performance*, cap the game's fps, try another *Video codec*), high **Decode** = the Chromebook (lower the resolution), high **Ping** with *Route: relay* = traffic goes through the TURN relay. |
| Blurry or blocky picture | Keep *Match this screen*. In the host panel, *Limited by: cpu* means the laptop can't encode fast enough (see the line above; on *Auto* it moves to VP8 by itself), *bandwidth* means the network is the limit (5 GHz or Ethernet, or a lower resolution). |
| Mouse too fast/slow | Settings → Mouse sensitivity, or toggle *Raw mouse input*. |

## Testing

```
npm install
npm test                      # unit + server integration tests (SRP sign-in, accounts, email codes, SMTP, signaling, approval, rate limits, reconnect, input)
npm install --no-save playwright && npx playwright install chromium
npm run test:e2e              # real Chromium host + client: account setup, email codes, video, H.264 and codec switching, keyboard, mouse, quality, reconnect, website, fake laptop
npm run build:site            # rebuild ../docs (the GitHub website) after changing site/ or public/
SITE_IMG_DIR=site/img npm run test:e2e   # also re-take the website screenshots, then build:site again
```

The website test serves `docs/` the way GitHub Pages does and connects through a stand-in
`*.trycloudflare.com` address over `wss://`, using a self-signed certificate (needs `openssl`). Emails go to a
small fake mail server inside the tests, so no real mail is sent.

On Linux/macOS the server uses the dry-run input backend automatically, so you can test everything except the
actual Windows input injection.
