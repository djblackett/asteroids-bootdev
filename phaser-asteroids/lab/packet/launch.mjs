/**
 * npm run lab:packet [-- lab arguments]: runs lab/packet/run.sh, through WSL when started from Windows.
 * See docs/multiplayer-packet-lab.md.
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const child =
  process.platform === 'win32'
    ? spawn('wsl.exe', ['--cd', root, '-e', 'bash', 'lab/packet/run.sh', ...args], { stdio: 'inherit' })
    : spawn('bash', [resolve(root, 'lab/packet/run.sh'), ...args], { stdio: 'inherit', cwd: root });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
