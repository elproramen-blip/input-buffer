# Input Buffer

A path finder for Geometry Dash. It looks ahead, shows you where you'll go, and clicks for you when you're about to die.

## How it works
The mod keeps an invisible ghost copy of your icon. Every frame it copies your icon into the ghost and runs only the ghost's physics ahead, trying a few inputs: your current input, tap, hold and release. The real level is never rewound or sped up.

- **Green line**: your current input is safe
- **Red line**: your current input dies (red dot = where)
- **Blue line**: the safe path the path finder found
- **Yellow dots**: where to click on the safe path

With **Auto Click** on, the mod takes over the button only when your input would kill you and another input would save you, then hands it back.

Deaths are never cancelled, so there's no noclip.

## Settings
- **Show Path** / **Auto Click**: turn each part on or off
- **Look Ahead**: how many frames ahead to check
- **Tap Length**: how long a tap holds
- **Check Every**: raise this if the game lags
- **Safe Mode**: assisted attempts don't save progress (on by default)

## Limits
The ghost only sees solid blocks, spikes and slopes. It ignores orbs, pads, portals and triggers, and it doesn't know where moving objects will go. Platformer and 2-player levels aren't supported.
