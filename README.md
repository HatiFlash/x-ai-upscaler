# X AI Upscaler

[Français](README.fr.md)

A userscript that makes photos on X (Twitter) sharper with AI, right in the photo viewer. Open a photo and it switches to an HD version with twice the width and height.

Everything is computed on your own graphics card. Your photos are not sent to any server.

![Original on the left, HD on the right](images/before-after.png)

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open [x-ai-upscaler.user.js](https://github.com/HatiFlash/x-ai-upscaler/raw/main/x-ai-upscaler.user.js) and confirm the installation.
3. Reload X and open a photo.

## Features

- **One button** to switch between the original and HD. It fills up while the photo is being computed.
- **Before / after slider** you drag across the photo.
- **Magnifier** that follows the mouse. Use the wheel to change the zoom.
- **Two styles**: Soft smooths noise and compression artifacts, Sharp keeps textures and grain.
- **Save** the HD photo or the original.
- **Small interface** that fades out when the mouse stops moving, in English or French.

| Slider | Magnifier | Menu |
|---|---|---|
| ![Slider](images/compare.png) | ![Magnifier](images/magnifier.png) | ![Menu](images/menu.png) |

## Shortcuts

| Key | Action |
|---|---|
| `V` | Switch between original and HD |
| `C` | Before / after slider |
| `Z` | Magnifier |
| `H` | Force HD on a photo that is already sharp |
| `Esc` | Leave the slider or the magnifier |

## Requirements

- A browser with **WebGPU** and hardware acceleration turned on, such as a recent Chrome, Edge or Brave.
- A userscript manager such as [Tampermonkey](https://www.tampermonkey.net/). On Chrome and Edge, you may have to allow user scripts in the extension's settings.
- A dedicated graphics card is recommended. A 1280 × 1920 photo takes about 0.3 s on an RTX 5070 Ti. Expect longer times on slower cards.

So far it has only been tested on Windows with that card, in Chromium-based browsers. Firefox is untested.

## Good to know

- The first photo takes longer: the AI model (about 5 MB) is downloaded once, checked, then kept in the browser's cache.
- If a photo already has enough pixels for the space it fills, the script leaves it alone. Press `H` to force HD, or turn on "Always force HD" in the menu.
- The AI guesses missing details. Very small text and distant faces can come out wrong, so do not rely on HD to read or identify something.
- Nothing runs while you scroll the timeline. Work starts when you click a photo.

## Privacy

No tracking, no ads, no account. The script only contacts `pbs.twimg.com` (photos on X) and GitHub (AI models).

## Credits

- AI models: [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) by Xintao Wang, BSD 3-Clause license.
- Photo in the screenshots: NASA.

Not affiliated with X Corp. Released under the [MIT license](LICENSE).
