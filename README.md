# eyeREST patch

**Make eyeREST a quiet, always-on blink coach that lives in your menu bar.**

**eyeREST** (Mac App Store) watches your eyes through the camera and shows a friendly smile when you forget to blink. This patch turns it into an app that just runs: it starts with your Mac, picks the right camera by itself, works over full-screen apps, and shows you how your blinking actually develops over days and weeks.

| Main window | Statistics | Menu |
|---|---|---|
| ![Main window](screenshots/main-window.png) | ![Statistics](screenshots/statistics.png) | ![Menu](screenshots/menu.png) |

> Unofficial. Not affiliated with or endorsed by the makers of eyeREST. This repository contains only the patch; you need your own copy of eyeREST from the Mac App Store.

## Why you'll like it

### 👀 Set it and forget it
- **Starts with your Mac** and begins monitoring right away, out of sight in the menu bar. No Dock icon, no window in your way.
- **Always the right camera.** Plug in an external camera or a monitor with a built-in one, and eyeREST switches over. Unplug it, and it goes back to the laptop camera. Even with the window closed.
- **Works everywhere.** The smile also appears over full-screen apps such as your editor or browser, centered on the screen you're using.

### 😊 Smarter reminders
- **Accurate blink detection.** Blinks are measured from the shape of your eyelids, so the smile shows up when you really forgot to blink, not because the camera got confused.
- **Complete vs. incomplete blinks.** Half blinks don't wet your eyes properly and are a common cause of dry eyes at the screen. Choose whether they count, and train yourself to blink fully.
- **Handles awkward camera angles.** Laptop camera above the screen, external camera off to the side: eyeREST adapts. Choose **Any** eye if one eye is hard to see.
- **Find the best camera spot.** Right under the eye selection, eyeREST shows live how well it sees your eyes, with your eye size in the picture and your head angle to the camera. When it isn't good, it says what to do: move the camera lower, higher, left, right or closer. A camera at a bad angle can miss half your blinks.
- **One-click calibration.** Look into the lens for 3 seconds, and the angle readings fit your face and that camera. Each camera remembers its own.
- **Knows when you look away.** Writing on paper or reading notes doesn't count against you.
- **Keeps itself running.** If the camera hangs, delivers no picture or blink detection gets stuck, eyeREST recovers on its own, and Stop really turns the camera off.
- **Tells you why the smile is up.** A small note at its bottom says when your face isn't detected, when the camera shows no picture, or when the camera angle is poor.
- **A 4-second timer**, in addition to 3, 5, 10 and 15 seconds.

### 📊 See your progress
- **Live counters** for total, complete and incomplete blinks, with the share of each, plus how often the smile reminded you, as smiles per minute.
- **A colour scale for the menu-bar smile.** Red at 0 blinks/min fades through orange and amber to green at 15–20. Above 20 it shifts through teal and blue to violet at 40 or more. Open the menu for the exact rate. The green band follows the adult range reported by [TFOS DEWS II](https://tfosdewsreport.org/report-pathophysiology/106_36/en/) under standard indoor conditions. Focused screen work can lower blink rate.

  ![Menu-bar smile colours by blink rate](screenshots/blink-palette.svg)

- **Statistics straight from the menu bar menu**, without opening the window first.
- **Your current blink rate** right in the menu bar menu (blinks per minute over the last 10 minutes), available after 30 seconds of usable tracking and updating live while the menu is open.
- **GitHub-style yearly charts:** how much of your screen time eyeREST was watching over you, and how often you blink, day by day, with 7-day trends.
- **Zoomable line charts:** from a whole year down to a single day. In **1D**, choose **20, 30 or 60 minutes** per point. The chart remembers your choice and starts at 30 minutes. Older data stays hourly. Drag to move in time, scroll to zoom.
- **One-click copy** of the current view as an image, ready to paste anywhere.
- **CSV export** with hourly data and the settings in effect, ready for your own analysis.

### 🌍 Feels native
- Everything follows the app's language: English, German, Italian, Spanish, Russian, Japanese and Chinese.
- Matches the app's look, from the info dialogs to the buttons.
- Asks before quitting, and never holds up logging out or shutting down.

## Install

```bash
git clone https://github.com/sergeyvilov/eyerest-patch.git && cd eyerest-patch
./patch.sh            # builds a patched copy of /Applications/eyeREST.app
./install.sh          # replaces /Applications/eyeREST.app (asks for your password the first time, while the App Store's copy is still there)
```

After installing, macOS will probably ask for **camera access** again, because the app's signature changed. It may also ask once whether eyeREST may access its own data. Allow both. Then tick **Run at startup** at the bottom of the Popup section.

**You'll need** the Xcode Command Line Tools (`xcode-select --install`) and `python3`.

**After an App Store update** of eyeREST, run the same two commands again.

**To go back** to the original app, run `./install.sh restore`, or delete eyeREST and reinstall it from the App Store.

## Good to know

- **Your settings stay.** The patched app takes eyeREST's data with it: on its first launch, macOS asks once whether eyeREST may access data from other apps (its own old sandbox data). Allow it.
- **Your data stays on your Mac.** The patch stores its statistics locally, inside eyeREST's own data, and sends nothing anywhere.
- **Statistics start when you install the patch.** Earlier days show as "no data".
- **Blink counting is an estimate.** It's tuned on real counted blinks but not clinically validated, and very shallow eyelid movements aren't counted. To check it with your camera: get the detection line to good, press **Reset**, blink 20 times, and the total should say about 20; then read for 30 seconds with your eyes open, and it should hardly move.

## Under the hood

Curious how it works, or want to change something? The [technical notes](TECHNICAL.md) cover every feature in detail, how the patch hooks into the app, how blinks and gaze are measured, and how to debug it.
