// Runs every test file at the same time (each has its own in-memory database) and prints their output in order.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(dir).filter(f => /-tests\.js$/.test(f)).sort();
const runs = await Promise.all(files.map(f => new Promise(done => {
  let out = '';
  const p = spawn(process.execPath, ['--no-warnings', dir + f]);
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  p.on('close', code => done({ f, code, out }));
})));
for (const r of runs) console.log(`== ${r.f}\n${r.out}`);
// A file that crashes before its summary must count as a failure, whatever its exit code.
const sums = runs.map(r => r.out.match(/(\d+) passed, (\d+) failed\s*$/)), bad = runs.filter((r, i) => r.code !== 0 || !sums[i]);
console.log(`${sums.reduce((t, m) => t + +(m?.[1] || 0), 0)} passed, ${sums.reduce((t, m) => t + +(m?.[2] || 0), 0)} failed${bad.length ? ` (problem in ${bad.map(r => r.f).join(', ')})` : ''}`);
process.exit(bad.length ? 1 : 0);
