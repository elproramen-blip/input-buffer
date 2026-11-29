# Input Buffer

A path finder for Geometry Dash. It looks ahead, shows you where you'll go, and clicks for you when you're about to die.

## How it works
The mod keeps an invisible ghost copy of your icon. Every frame it runs the ghost ahead with different inputs to find out where you'll go. The real level is never rewound or sped up.

The ghost uses Geometry Dash's own physics for:
- blocks, spikes and slopes
- **orbs** (they fire only while jump is held, like the real game)
- **jump pads**
- **portals**: gravity, size, game mode, speed and teleport
- **special blocks** like D, J, S and H blocks
- **moving objects**: blocks and spikes that are moving are predicted from how they're moving right now

Anything the ghost touches is put back exactly as it was after every prediction, so orbs and pads still work normally for you.

- **Green line**: your current input is safe
- **Red line + red box**: your current input dies there
- **Blue line**: a safe route the path finder found
- **Yellow dots**: where to click on the safe route
- **Grey dot**: the prediction stops (dual/solo portals and breakable blocks aren't predicted)
- **Dashed purple line**: the jump path (see below)

## Jump Path
A dashed line that always shows where you'd go if you clicked right now, with a dot and box where you'd land. If you're already holding, it shows what happens if you let go. If the jump would kill you, it ends in a red dot.

**Jump Path Style**: *Click* shows one normal quick click, *Hold* shows holding the button, and *Auto* (default) uses a click for cube, ball, UFO, spider and swing, and holding for ship, wave and robot.

## Auto Click
When your input would kill you, the mod checks whether a click a little later would still save you. If it would, it waits. When the last good moment gets close, it clicks for you, then gives control back.

## In a level
- **Pause menu**: the Input Buffer button opens the settings
- **Alt+P**: show/hide the path
- **Alt+J**: show/hide the jump path
- **Alt+A**: turn auto click on/off
- **Status line** (top-left): what's on, and how many times auto click helped

You can change the keys in the settings.

## Settings
Jump path on/off and style, orb/pad/portal prediction, moving object prediction, path colors, line thickness, hitbox boxes, look-ahead distance, how early auto click clicks, and how often it checks.

**Safe Mode** (on by default): attempts where the mod helped don't save progress.

## Limits
Moving objects are predicted from their current motion, so objects that suddenly change direction can be off. Dual/solo portals and breakable blocks aren't predicted. Platformer and 2-player levels aren't supported.

## Credits
The way the ghost touches orbs, pads and portals without changing the real level is adapted from [EarlyBuffer](https://github.com/ToldByNun/earlybuffering-gd) by Audesign (MIT License). See THIRD_PARTY_NOTICES.md.
