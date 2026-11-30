// UI in a normal browser with local-repo access: runs the Rust backend in
// --serve mode (API on :7420) next to the Vite dev server (:5173, which
// proxies /api to it). Ctrl+C stops both.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opts = { cwd: root, stdio: 'inherit', shell: true };

const backend = spawn('cargo run --manifest-path src-tauri/Cargo.toml -- --serve --port 7420', opts);
const vite = spawn('npx vite', opts);

const stop = () => {
  backend.kill();
  vite.kill();
  process.exit();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
backend.on('exit', (code) => code && stop());
vite.on('exit', stop);
