// Runs the native verifier on an Android device or emulator (after android-build.mjs) on every corpus replay, and the same on this
// machine, and compares the verdicts: the cross-platform check for the Rust core on Android's bionic and the NDK's clang/LLD.
//
//   node research/rust-sim/harness/android-verify.mjs <serial> [aarch64|x86_64] [--reps 5]     (writes results/android-verify.md)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [serial, arch = 'x86_64'] = process.argv.slice(2);
if (!serial) throw new Error('usage: android-verify.mjs <serial> [aarch64|x86_64] [--reps N]');
const reps = process.argv.includes('--reps') ? process.argv[process.argv.indexOf('--reps') + 1] : '5';
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
if (!sdk) throw new Error('set ANDROID_HOME');
const adbExe = path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
const adb = (...a) => execFileSync(adbExe, ['-s', serial, ...a], { encoding: 'utf8', maxBuffer: 1 << 26 });
const hostExe = path.join(root, 'target/release', process.platform === 'win32' ? 'hh-native.exe' : 'hh-native');
const deviceExe = path.join(root, 'target', `${arch}-linux-android`, 'release', 'hh-native');
const corpusDir = path.join(root, 'results/corpus');
const corpus = JSON.parse(fs.readFileSync(path.join(corpusDir, 'corpus.json'), 'utf8'));

const dir = '/data/local/tmp/hh';
adb('shell', `mkdir -p ${dir}/corpus`);
adb('push', deviceExe, `${dir}/hh-native`);
adb('shell', `chmod 755 ${dir}/hh-native`);
for (const e of corpus) adb('push', path.join(corpusDir, `${e.name}.json`), `${dir}/corpus/`);

const opts = (o) => [
  ...(o.maxTicks ? ['--max-ticks', String(o.maxTicks)] : []),
  ...(o.timeLimitTicks !== undefined ? ['--time-limit', String(o.timeLimitTicks)] : []),
  ...(o.requireGameOver === false ? ['--no-require-game-over'] : []),
];
const device = {
  abi: adb('shell', 'getprop ro.product.cpu.abi').trim(),
  android: adb('shell', 'getprop ro.build.version.release').trim(),
  model: adb('shell', 'getprop ro.product.model').trim(),
  cpu: (adb('shell', 'cat /proc/cpuinfo').match(/(model name|Hardware)\s*:\s*(.*)/) ?? [])[2]?.trim() ?? '?',
};
const lines = [
  `Device: ${device.model}, Android ${device.android}, ${device.abi}, CPU ${device.cpu} (${serial}); host: ${process.platform} ${process.arch}`,
  '',
  '| replay | ticks | verdict on host | same on device | host warm p50 ms | device warm p50 ms | device cold ms | device peak RSS MiB (heap MiB) |',
  '|---|---|---|---|---|---|---|---|',
];
let differ = 0;
for (const e of corpus) {
  const args = ['verify', `corpus/${e.name}.json`, ...opts(e.options), '--reps', reps];
  const host = JSON.parse(execFileSync(hostExe, [...args.slice(0, 1), path.join(corpusDir, `${e.name}.json`), ...args.slice(2)], { encoding: 'utf8' }));
  const dev = JSON.parse(adb('shell', `cd ${dir} && ./hh-native ${args.join(' ')}`));
  const same = JSON.stringify(host.verdict) === JSON.stringify(dev.verdict);
  if (!same) differ++;
  const v = host.verdict;
  lines.push(
    `| ${e.name} | ${v.totalTicks} | ${v.valid ? 'valid' : 'invalid'}, score ${v.calculatedScore} | ${same ? 'yes' : '**NO**'} | ${host.warmMs?.p50?.toFixed(1) ?? '-'} | ${dev.warmMs?.p50?.toFixed(1) ?? '-'} | ${dev.coldMs.toFixed(1)} | ${(dev.peakWorkingSetBytes / 2 ** 20).toFixed(1)} (${(dev.peakHeapBytes / 2 ** 20).toFixed(1)}) |`,
  );
}
lines.push('', differ === 0 ? `All ${corpus.length} verdicts identical on the device.` : `${differ} verdict(s) differ.`);
const out = lines.join('\n');
fs.writeFileSync(path.join(root, 'results', 'android-verify.md'), out + '\n');
console.log(out);
