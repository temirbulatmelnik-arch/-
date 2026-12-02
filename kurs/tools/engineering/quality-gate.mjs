import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const windows = process.platform === 'win32';
const npm = windows ? 'npm.cmd' : 'npm';
const steps = [
  ['harness', process.execPath, ['tools/engineering/validate-harness.mjs']],
  ['tests', npm, ['test']],
  // The package's build script runs TypeScript before Vite.
  ['build', npm, ['run', 'build']],
];
const automatedGates = [];
for (const [name, command, args] of steps) {
  console.log(`\n=== ${name}: ${command} ${args.join(' ')} ===`);
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: windows && command === npm,
  });
  automatedGates.push({ name, exitCode: result.status, signal: result.signal, error: result.error?.message });
}
console.log(JSON.stringify({ automatedGates, manualGates: 'See QUALITY_GATES.md for manual verification' }, null, 2));
if (automatedGates.some(gate => gate.exitCode !== 0 || gate.signal || gate.error)) {
  process.exitCode = 1;
}
