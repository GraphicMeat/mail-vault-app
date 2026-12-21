# MailVault Icons

The master artwork is `src/assets/icon-masters/blue.png`.

Regenerate all desktop, mobile, tray, and in-app icons with Pillow:

```bash
python3 scripts/generate-icons.py
```

- `icon.png`: 512×512 desktop base; `icon.icns`: macOS multi-resolution bundle, artwork on Apple's 824px tile so macOS 26+ adds no black plate; `icon.ico`: Windows multi-resolution bundle.
- Size-specific PNGs and Windows Store logos preserve their required dimensions.
- `tray-icon.png`: 32×32 black macOS template glyph; `tray-icon-color.png`: 64×64 cropped Windows/Linux artwork.
- iOS icons use opaque black backgrounds. Android includes legacy, round, and adaptive icons with safe foreground margins.
- Website branding is maintained separately so packaging does not change the A/B control.

The generator preserves `dmg-background.png`, which is installer artwork rather than an app icon.

`alternates/` contains Purple and original Teal runtime icons. Both master artworks are retained in `src/assets/`.

Additional color masters live in `src/assets/icon-masters/`: Red, Blue, Green, Sand, Clay, Sage, and Stone. The generator produces native, tray, and picker images for all nine colors.
