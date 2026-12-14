// Runs bin/fieldline with the repository's .env loaded (start it with `node --env-file-if-exists=.env scripts/fieldline.mjs <args>`).
import { spawn } from 'node:child_process';
import path from 'node:path';

const bin = path.resolve(import.meta.dirname, '..', 'bin', 'fieldline');
const child = spawn(bin, process.argv.slice(2), { stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`cannot run ${bin}: ${err.message} (build it first: npm run go:build)`);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
