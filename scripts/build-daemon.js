/**
 * Build script for the mailvault-daemon sidecar.
 *
 * Cargo builds the daemon as a workspace binary; this script copies the
 * resulting binary into src-tauri/binaries/ with the target-triple suffix
 * Tauri's `externalBin` expects.
 *
 * The legacy Bun-compiled `mailvault-server` sidecar was removed in 2026-05;
 * all IMAP/SMTP/OAuth2 logic now lives in the Rust Tauri process. See
 * src-tauri/src/commands.rs and src-tauri/src/oauth2.rs.
 */

import { copyFileSync, mkdirSync, existsSync, chmodSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const outputDir = join(rootDir, 'src-tauri', 'binaries');

if (!existsSync(outputDir)) {
  mkdirSync(outputDir, { recursive: true });
}

const platform = process.platform;
const arch = process.arch;
const tauriTarget = process.env.TAURI_TARGET;
const binaryExt = platform === 'win32' ? '.exe' : '';

let targetTriple;
if (tauriTarget) {
  targetTriple = tauriTarget;
} else if (platform === 'darwin') {
  targetTriple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
} else if (platform === 'win32') {
  targetTriple = 'x86_64-pc-windows-msvc';
} else {
  targetTriple = arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
}

console.log('Building mailvault-daemon...');
const cargoProfile = process.env.DAEMON_PROFILE || 'release';
const cargoTarget = tauriTarget || '';
const cargoTargetFlag = cargoTarget ? `--target ${cargoTarget}` : '';
// `debug` is cargo's default profile and has no flag of its own.
const cargoProfileFlag = cargoProfile === 'debug' ? '' : `--${cargoProfile}`;
// A cargo config file on top of the workspace's profiles (scripts/build-e2e.js).
const cargoConfigFlag = process.env.DAEMON_CARGO_CONFIG ? `--config ${process.env.DAEMON_CARGO_CONFIG}` : '';
const cargoFeaturesFlag = process.env.DAEMON_FEATURES ? `--features ${process.env.DAEMON_FEATURES}` : '';
execSync(
  `cargo build -p mailvault-daemon ${cargoProfileFlag} ${cargoTargetFlag} ${cargoFeaturesFlag} ${cargoConfigFlag}`.replace(/\s+/g, ' ').trim(),
  { stdio: 'inherit', cwd: rootDir }
);

const targetSubdir = cargoTarget
  ? join('target', cargoTarget, cargoProfile)
  : join('target', cargoProfile);
const builtBin = join(rootDir, targetSubdir, `mailvault-daemon${binaryExt}`);

if (!existsSync(builtBin)) {
  console.error(`Daemon binary not found at ${builtBin}`);
  process.exit(1);
}

const sidecarName = `mailvault-daemon-${targetTriple}${binaryExt}`;
const sidecarPath = join(outputDir, sidecarName);
copyFileSync(builtBin, sidecarPath);
chmodSync(sidecarPath, '755');
console.log(`Daemon staged: src-tauri/binaries/${sidecarName}`);
