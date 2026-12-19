# Brand assets

Sayknow-CLI's mascot is a sculptural coral-amber **octopus** 🐙 with obsidian
eyes and a subtle sonar-cyan rim highlight, paired with the deep obsidian-ink
aesthetic of the default `ink-octopus` TUI theme. The transparent master artwork
is [`assets/brand/mascot.png`](../assets/brand/mascot.png) (512×512); all
product icons and README/docs banners share this visual identity.

| Asset | Purpose |
| --- | --- |
| [`assets/brand/mascot.png`](../assets/brand/mascot.png) | Master mascot mark (transparent, 512×512). Edit/replace this to rebrand. |
| [`assets/hero.png`](../assets/hero.png) | Wide 16:9 README hero (1280×720) — mascot + concentric sonar rings + `Sayknow-CLI` wordmark on deep obsidian ink (`#090D16`). |
| [`assets/character.png`](../assets/character.png) | Standalone transparent mascot (800×800). |
| [`assets/telegram-mobile-hero.png`](../assets/telegram-mobile-hero.png) | Wide 16:9 SDK & mobile notifications banner (1280×720) used by `docs/sdk.md` and `docs/notifications-sdk.md`. |
| [`python/skc-bot/assets/icon.png`](../python/skc-bot/assets/icon.png) | App/service icon (512×512, transparent). |
| [`python/skc-bot/assets/icon.jpg`](../python/skc-bot/assets/icon.jpg) | Same, flattened on obsidian ink (`#0B1018`) for JPEG surfaces. |
| [`assets/tool-image-fixture.webp`](../assets/tool-image-fixture.webp) | Minimal WebP fixture for terminal image rendering tests. Not a product brand asset. |

## Palette

- **Obsidian ink backdrop**: `#090D16` → `#121A2A` (matches `ink-octopus` default dark TUI)
- **Coral-amber mascot**: `#FF8A3D` → `#E04F1F`
- **Amber highlight**: `#F59E0B`
- **Sonar cyan accent**: `#38BDF8`

## Regenerating icons from the master mascot

Derived square icons can be regenerated from `assets/brand/mascot.png` with ImageMagick:

```sh
SRC=assets/brand/mascot.png
magick "$SRC" -resize 800x800 assets/character.png
cp "$SRC" python/skc-bot/assets/icon.png
magick "$SRC" -background '#0B1018' -flatten -resize 512x512 python/skc-bot/assets/icon.jpg
```
