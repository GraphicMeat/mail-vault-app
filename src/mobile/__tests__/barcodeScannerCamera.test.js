// @vitest-environment node
// The Import from computer camera on iOS is tauri-plugin-barcode-scanner's CameraView, vendored
// in vendor/tauri-plugin-barcode-scanner with a MailVault patch. Upstream 2.5.3 sizes the camera
// to UIScreen.main.bounds once at load and rotates it from the first key window of
// UIApplication.shared.windows. On a foldable (iPhone Duo unfolded) or any resized scene the
// screen size at load is not the window size, so the preview covered only the left half, and the
// key window lookup under the UIScene lifecycle left the preview in sensor orientation (90° off).
// Swift cannot build here, so these checks pin the patch in the source.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../../..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const iosDir = 'vendor/tauri-plugin-barcode-scanner/ios/Sources';
/** Swift source without `//` comments, so prose about the old code does not count. */
const swift = (name) => read(`${iosDir}/${name}`).replace(/\/\/.*$/gm, '');

describe('barcode scanner camera (iOS)', () => {
  it('the workspace builds the vendored plugin', () => {
    expect(read('Cargo.toml')).toMatch(
      /^tauri-plugin-barcode-scanner = \{ path = "vendor\/tauri-plugin-barcode-scanner" \}/m,
    );
    const lock = read('Cargo.lock');
    const entry = lock.match(/name = "tauri-plugin-barcode-scanner"\n[^\[]*/)?.[0] ?? '';
    expect(entry).toContain('version = "2.5.3"');
    expect(entry).not.toContain('source =');
  });

  it('fills the window it sits in, not the screen size at launch', () => {
    expect(swift('BarcodeScannerPlugin.swift')).not.toContain('UIScreen.main.bounds');
    const view = swift('CameraView.swift');
    expect(view).toMatch(/override func didMoveToSuperview\(\)/);
    expect(view).toMatch(/superview\.bounds/);
  });

  it('rotates the preview with the device, from its own scene', () => {
    const view = swift('CameraView.swift');
    expect(view).not.toContain('UIApplication.shared.windows');
    expect(view).toContain('AVCaptureDevice.RotationCoordinator');
    expect(view).toContain('videoRotationAngleForHorizonLevelPreview');
    expect(view).toContain('window?.windowScene?.interfaceOrientation');
  });

  it('hands the camera device to the view for rotation', () => {
    expect(swift('BarcodeScannerPlugin.swift')).toMatch(/cameraView\.addPreviewLayer\(\s*captureVideoPreviewLayer,\s*device:/);
  });
});
