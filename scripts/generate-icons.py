"""Regenerate platform and web icons. Requires Pillow; run from any directory."""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / 'src-tauri/icons'
SOURCE = ROOT / 'src/assets/icon-masters/blue.png'
purple = Image.open(ROOT / 'src/assets/mailvault-icon-purple.png').convert('RGBA')
master = Image.open(SOURCE).convert('RGBA')
resample = Image.Resampling.LANCZOS

def resized(size):
    return master.resize((size, size), resample)

# Home screen launchers sit on black: on the brand purple the dark-edged artwork was hard to see.
LAUNCHER_BG = '#000000'

def opaque(size, background=LAUNCHER_BG, source=master):
    canvas = Image.new('RGBA', (size, size), background)
    canvas.alpha_composite(source.resize((size, size), resample))
    return canvas.convert('RGB')

outputs = {}
for path in ICONS.glob('*.png'):
    if path.name in ('dmg-background.png', 'tray-icon.png', 'tray-icon-color.png'):
        continue
    outputs[path] = resized(Image.open(path).width)
for path in (ICONS / 'ios').glob('*.png'):
    outputs[path] = opaque(Image.open(path).width)
for directory, scale in [('mdpi', 1), ('hdpi', 1.5), ('xhdpi', 2), ('xxhdpi', 3), ('xxxhdpi', 4)]:
    folder = ICONS / 'android' / f'mipmap-{directory}'
    size = round(48 * scale)
    outputs[folder / 'ic_launcher.png'] = opaque(size)
    circular = opaque(size).convert('RGBA')
    mask = Image.new('L', (size, size))
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    circular.putalpha(mask)
    outputs[folder / 'ic_launcher_round.png'] = circular
    # Android adaptive icons expose the central 72dp of a 108dp layer.
    foreground = Image.new('RGBA', (round(108 * scale),) * 2)
    artwork = resized(round(66 * scale))
    offset = (foreground.width - artwork.width) // 2
    foreground.alpha_composite(artwork, (offset, offset))
    outputs[folder / 'ic_launcher_foreground.png'] = foreground
# Keep the original purple picker image and the control site's branding separate.
outputs[ROOT / 'src/assets/mailvault-icon.png'] = purple.resize((256, 256), resample)
for name, size in [('icon-128.png', 128), ('icon-128.webp', 128), ('favicon-32x32.png', 32), ('apple-touch-icon.png', 180)]:
    outputs[ROOT / 'website' / name] = opaque(size, '#4f46e5', purple) if name == 'apple-touch-icon.png' else purple.resize((size, size), resample)
# Crop transparent padding for the small Windows/Linux tray image.
outputs[ICONS / 'tray-icon-color.png'] = master.crop(master.getchannel('A').getbbox()).resize((64, 64), resample)
# macOS template image: a simple envelope pocket and dial, drawn at 4x.
glyph = Image.new('RGBA', (128, 128))
draw = ImageDraw.Draw(glyph)
ink = (0, 0, 0, 255)
draw.rounded_rectangle((16, 12, 112, 116), radius=20, outline=ink, width=8)
draw.rounded_rectangle((28, 24, 100, 76), radius=6, outline=ink, width=7)
draw.line([(30, 28), (64, 55), (98, 28)], fill=ink, width=7)
draw.ellipse((73, 81, 101, 109), outline=ink, width=6)
outputs[ICONS / 'tray-icon.png'] = glyph.resize((32, 32), resample)
for path, image in outputs.items():
    image.save(path, **({'lossless': True} if path.suffix == '.webp' else {}))
resized(1024).save(ICONS / 'icon.icns', format='ICNS')
def save_ico(path, sizes):
    """An ICO of PNG entries in the order given. Pillow sorts the entries
    smallest first; Tauri uses the FIRST entry as the Windows window and tray
    icon, so a 16px lead left both blurry (tests/unit/windowsPackaging.test.js)."""
    import io, struct
    blobs = []
    for n in sizes:
        buf = io.BytesIO()
        resized(n).save(buf, format='PNG')
        blobs.append((n, buf.getvalue()))
    head = struct.pack('<HHH', 0, 1, len(blobs))
    offset = 6 + 16 * len(blobs)
    entries, data = b'', b''
    for n, blob in blobs:
        entries += struct.pack('<BBBBHHII', n % 256, n % 256, 0, 0, 1, 32, len(blob), offset + len(data))
        data += blob
    path.write_bytes(head + entries + data)

save_ico(ICONS / 'icon.ico', (32, 16, 24, 48, 64, 128, 256))
purple.resize((64, 64), resample).save(ROOT / 'website/favicon.ico', format='ICO', sizes=[(n, n) for n in (16, 32, 48, 64)])
(ICONS / 'android/values/ic_launcher_background.xml').write_text(f'<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">{LAUNCHER_BG}</color>\n</resources>\n')
print(f'Generated {len(outputs) + 3} icon files from {SOURCE.name}')

# The mobile shell's own copies of the primary launcher: the iOS app icon set and Android mipmaps.
import shutil
MOBILE_RES = ROOT / 'src-tauri-mobile/gen/android/app/src/main/res'
for path in (ICONS / 'ios').glob('*.png'):
    shutil.copyfile(path, ROOT / 'src-tauri-mobile/gen/apple/Assets.xcassets/AppIcon.appiconset' / path.name)
for density in ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']:
    for name in ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']:
        shutil.copyfile(ICONS / 'android' / f'mipmap-{density}' / name, MOBILE_RES / f'mipmap-{density}' / name)

# Preserve the original teal design for the runtime icon picker.
alternates = ICONS / 'alternates'
alternates.mkdir(exist_ok=True)
teal = Image.open(ROOT / 'src/assets/mailvault-icon-teal-concept.png').convert('RGBA')
for name, image in [('purple', purple), ('teal', teal)]:
    image.resize((512, 512), resample).save(alternates / f'{name}.png')
    image.crop(image.getchannel('A').getbbox()).resize((64, 64), resample).save(alternates / f'{name}-tray.png')

teal.resize((256, 256), resample).save(ROOT / 'src/assets/mailvault-icon-teal.png')

# Additional enamel colors share the same native and preview sizes.
for name in ['red', 'blue', 'green', 'sand', 'clay', 'sage', 'stone']:
    image = Image.open(ROOT / f'src/assets/icon-masters/{name}.png').convert('RGBA')
    image.resize((512, 512), resample).save(alternates / f'{name}.png')
    image.crop(image.getchannel('A').getbbox()).resize((64, 64), resample).save(alternates / f'{name}-tray.png')
    image.resize((256, 256), resample).save(ROOT / f'src/assets/mailvault-icon-{name}.png')

# The mobile shell registers each additional choice as an iOS alternate / Android alias.
import json
for name in ['teal', 'red', 'purple', 'green', 'sand', 'clay', 'sage', 'stone']:
    image = purple if name == 'purple' else teal if name == 'teal' else Image.open(ROOT / f'src/assets/icon-masters/{name}.png').convert('RGBA')
    apple = ROOT / f'src-tauri-mobile/gen/apple/Assets.xcassets/AppIcon-{name.title()}.appiconset'
    apple.mkdir(parents=True, exist_ok=True)
    filename = f'AppIcon-{name.title()}-1024.png'
    canvas = Image.new('RGBA', image.size, LAUNCHER_BG)
    canvas.alpha_composite(image)
    canvas.convert('RGB').resize((1024, 1024), resample).save(apple / filename)
    (apple / 'Contents.json').write_text(json.dumps({'images': [{'filename': filename, 'idiom': 'universal', 'platform': 'ios', 'size': '1024x1024'}], 'info': {'author': 'xcode', 'version': 1}}, indent=2) + '\n')
    for density, size in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]:
        folder = ROOT / f'src-tauri-mobile/gen/android/app/src/main/res/mipmap-{density}'
        folder.mkdir(parents=True, exist_ok=True)
        regular = canvas.resize((size, size), resample)
        regular.save(folder / f'ic_launcher_{name}.png')
        mask = Image.new('L', (size, size))
        ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
        regular.putalpha(mask)
        regular.save(folder / f'ic_launcher_{name}_round.png')
