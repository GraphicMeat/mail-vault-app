import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { APP_ICON_NAMES } from '../../src/utils/appIconOptions';
const read = path => readFileSync(path, 'utf8');
describe('bundled icon colors', () => {
  it.each(APP_ICON_NAMES)('%s is selectable in frontend and native registries', name => {
    expect(read('src/utils/appIconImages.js')).toContain(name);
    expect(read('src-tauri/src/app_icon.rs')).toContain(`"${name}" => Ok(include_bytes!`);
    expect(read('src-tauri-mobile/native/src/lib.rs')).toContain(`"${name}"`);
    expect(read('src-tauri-mobile/native/android/src/main/java/MvNativePlugin.kt')).toContain(`"${name}" to`);
    expect(existsSync(`src-tauri/icons/alternates/${name}.png`)).toBe(true);
    expect(existsSync(`src-tauri/icons/alternates/${name}-tray.png`)).toBe(true);
    if (name === 'purple') return;
    const title = name[0].toUpperCase() + name.slice(1);
    expect(read('src-tauri-mobile/gen/android/app/src/main/AndroidManifest.xml')).toContain(`.Icon${title}`);
    const apple = `src-tauri-mobile/gen/apple/Assets.xcassets/AppIcon-${title}.appiconset`;
    const contents = JSON.parse(read(`${apple}/Contents.json`));
    expect(existsSync(`${apple}/${contents.images[0].filename}`)).toBe(true);
    expect(read('src-tauri-mobile/gen/apple/project.yml')).toContain(`AppIcon-${title}`);
    expect(read('src-tauri-mobile/native/ios/Sources/MvNativePlugin.swift')).toContain(`"${name}": "AppIcon-${title}"`);
    for (const dpi of ['mdpi','hdpi','xhdpi','xxhdpi','xxxhdpi']) {
      for (const suffix of ['', '_round']) expect(existsSync(`src-tauri-mobile/gen/android/app/src/main/res/mipmap-${dpi}/ic_launcher_${name}${suffix}.png`)).toBe(true);
    }
  });
});
