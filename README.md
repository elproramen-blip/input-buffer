# Buffer Input (Geode mod for Geometry Dash 2.2091)

An input buffer for orbs, dash orbs and landings, plus jump and fall prediction lines.

- Geode SDK: **6.1.0**
- Geometry Dash: **2.2091** (Windows, Android, macOS, iOS)

## What it does

### Input buffer
A tap that does nothing (pressed and released in mid-air) is saved for a short window (default 90 ms).
If you touch an orb or land inside that window, the tap is replayed through the game's own button
handling, held for as long as your real tap was.

| Setting | Default | What it does |
| --- | --- | --- |
| Buffer window (ms) | 90 | How long a missed tap stays saved after you let go |
| Buffer orbs | on | Yellow, pink, red, blue, green, black and spider orbs |
| Buffer dash orbs | on | Green and pink dash orbs |
| Buffer landings | on | Cube, robot, ball and spider jump as soon as they land |
| Orb buffer in flying modes | off | Ship, UFO, wave and swing |
| Respect J blocks | on | No buffering inside a J block (stop jump buffer), like vanilla |
| Show saved tap | on | Ring around the icon while a tap is saved |

### Prediction
Every frame, an invisible copy of your player is stepped forward with the game's own movement code:

- **Jump prediction** (green): you press now (a tap, or hold, set in the settings). If you are already holding, it keeps holding.
- **Fall prediction** (orange): you don't press. If you are holding, it lets go now.

Markers: orbs (filled when the line uses them), dash orbs (pink), pads, portals, D / J / S / H blocks,
landings (white dot) and deaths (red X).

## Building with GitHub Actions

1. Create an empty repository on GitHub and upload this whole folder, including `.github/workflows/build.yml`.
2. Open the **Actions** tab. The "Build Geode Mod" workflow runs on every push; you can also start it by hand with **Run workflow**.
3. When it finishes, open the run and download the **Build Output** artifact. It is a zip that contains `local.buffer-input.geode`.

## Installing

- **Android (Geode launcher):** copy `local.buffer-input.geode` into
  `Android/media/com.geode.launcher/game/geode/mods/` and restart the game.
- **Windows / macOS:** copy it into the `geode/mods` folder next to the game and restart.

## Building locally (PC)

With the Geode CLI and SDK installed:

```sh
geode build
```

## Limitations

- The mod has not been run in-game yet. The code compiles against the GD 2.2091 bindings, and every game
  function it uses exists in the Android binary, but expect some tuning after the first test.
- The prediction handles blocks, slopes, spikes and saws, orbs, dash orbs, pads, gravity, size and speed portals,
  and D / J / S / H blocks. It stops at mode, dual and teleport portals, and ignores triggers and moving objects
  (it uses where objects are on the current frame).
- Floor and ceiling heights in flying modes are estimated, so lines near the edges of ship/wave corridors can be slightly off.

## Note on the Geode Index

Most of this code was written with an AI coding assistant. That's fine for building and using the mod
yourself, but the Geode Index rejects mods whose code is mostly AI-generated, so it can't be published
there as it is.
