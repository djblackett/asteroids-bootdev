// Cross-compiles the Rust core for Android with the NDK found under ANDROID_HOME: the hh-native benchmark binary (runnable with
// `adb shell` on a device) and the C-ABI library (libhh_wasm.so: the same exports as the WASM build, for a JNI or Capacitor shim).
//
//   rustup target add aarch64-linux-android x86_64-linux-android
//   node research/rust-sim/harness/android-build.mjs [aarch64|x86_64] [--api 24]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arch = process.argv[2] ?? 'aarch64';
const api = process.argv.includes('--api') ? process.argv[process.argv.indexOf('--api') + 1] : '24';
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
if (!sdk) throw new Error('set ANDROID_HOME');
const ndks = fs.readdirSync(path.join(sdk, 'ndk')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
const ndk = path.join(sdk, 'ndk', ndks.at(-1));
const host = process.platform === 'win32' ? 'windows-x86_64' : process.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64';
const bin = path.join(ndk, 'toolchains/llvm/prebuilt', host, 'bin');
const triple = `${arch}-linux-android`;
const clang = path.join(bin, `${triple}${api}-clang${process.platform === 'win32' ? '.cmd' : ''}`);
if (!fs.existsSync(clang)) throw new Error(`no NDK clang at ${clang}`);
const envKey = `CARGO_TARGET_${triple.toUpperCase().replaceAll('-', '_')}_LINKER`;
console.log(`NDK ${path.basename(ndk)}, ${triple}, API ${api}`);
execFileSync('cargo', ['build', '--release', '--offline', '--target', triple, '-p', 'hh-native', '-p', 'hh-wasm'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, [envKey]: clang, [`AR_${triple.replaceAll('-', '_')}`]: path.join(bin, 'llvm-ar') },
});
const out = path.join(root, 'target', triple, 'release');
for (const f of ['hh-native', 'libhh_wasm.so']) {
  const p = path.join(out, f);
  if (fs.existsSync(p)) console.log(`${f}: ${(fs.statSync(p).size / 1024).toFixed(0)} KiB  (${p})`);
}
