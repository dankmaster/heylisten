## What's changed

- Fixed startup compatibility with beta `v0.115.0` after `CombatManager.set_IsInProgress` was removed.
- Reviewed all 122 new and 28 changed cards in `v0.115.0`, including the Fool and Tarot cards.
- Added callouts for `Hobbling Shot` (Vulnerable/Weak), `The Empress` (Vulnerable/Weak), `Wah Touch` (Vulnerable), `Vitriol` (Weak), `Strength` (Strength), `Enrapture` (Vigor/Support), `Honing` (Double Damage), `Quietus` (Double/Triple Damage), and the new Support cards (`Compost`, `Covering Fire`, `Ensemble`, `Self Deprecate`, `Yoga`).
- Suppressed conditional Impaled cards (`Nail`, `Uproot`, `Wah Hammer`) so they don't trigger false-positive callouts.
- Switched combat lifecycle hooks to safe per-target Harmony patching with `CombatManager.Reset`, `RunManager.CleanUp`, and `CombatBegan`, while keeping compatibility with older builds.
- Added Traditional Chinese (`zht`) translation pack and mapped `zht` / `zh-TW` / `zh-Hant` locales to it automatically.

**Tested with:** Slay the Spire 2 v0.115.0

## Install

Download `Party-Signals-1.0.8.zip`. Use **Mod Manager Download** on Nexus Mods, or extract the archive into the Slay the Spire 2 folder.