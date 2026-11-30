import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 7420;
const { port: actual } = await startServer({ port, staticDir: path.join(here, '..', 'dist') });
console.log(`git-jares running at http://localhost:${actual}`);
