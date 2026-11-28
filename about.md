# Input Buffer

A path finder for Geometry Dash. It looks ahead, shows you where you'll go, and clicks for you when you're about to die.

## How it works
Every frame, the mod saves the game, plays the next moments ahead in a hidden simulation with a few different inputs (your current input, tap, hold, release), and then restores everything.

- **Green line**: your current input is safe
- **Red line**: your current input dies (red dot = where)
- **Blue line**: the safe path the path finder found
- **Yellow dots**: where to click on the safe path

With **Auto Click** on, the mod takes over the button only when your input would kill you and another input would save you, then hands it back.

Deaths are never cancelled, so there's no noclip. If nothing can save you, you die normally.

## Settings
- **Show Path** / **Auto Click**: turn each part on or off
- **Look Ahead**: how many frames ahead to check
- **Tap Length**: how long a tap holds
- **Check Every**: raise this if the game lags
- **Safe Mode**: assisted attempts don't save progress (on by default)

## Limits
Not supported yet: platformer levels and 2-player levels. Very busy levels may lag with a long look ahead.
