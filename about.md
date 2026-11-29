# Input Buffer

A path finder for Geometry Dash. It looks ahead, shows you where you'll go, and clicks for you when you're about to die.

## How it works
The mod keeps an invisible ghost copy of your icon. Every frame it runs the ghost ahead with different inputs to find out where you'll go. The real level is never rewound or sped up.

- **Green line**: your current input is safe
- **Red line + red box**: your current input dies there
- **Blue line**: a safe route the path finder found
- **Yellow dots**: where to click on the safe route
- **Grey dot**: the prediction stops at an orb, pad or portal (it won't guess past those)

## Auto Click
When your input would kill you, the mod checks whether a click a little later would still save you. If it would, it waits. When the last good moment gets close, it clicks for you, then gives control back. It never clicks based on a guess past an orb, pad or portal.

## In a level
- **Pause menu**: the Input Buffer button opens the settings
- **Alt+P**: show/hide the path
- **Alt+A**: turn auto click on/off
- **Status line** (top-left): what's on, and how many times auto click helped

You can change the keys in the settings.

## Settings
Path colors, line thickness, hitbox boxes, look-ahead distance, how early auto click clicks, and how often it checks.

**Safe Mode** (on by default): attempts where the mod helped don't save progress.

## Limits
The ghost only sees blocks, spikes and slopes. It doesn't predict orbs, pads, portals or moving objects. Platformer and 2-player levels aren't supported.
