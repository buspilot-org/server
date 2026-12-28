// Coolify as far as deploy/engine-update.sh uses it, for its test: takes the
// order to start the engine again, answers at once and does it a moment later.
//   node coolify-stand-in.mjs <port> <token>     in the folder of compose.yaml
// STAND_IN_STUCK=1: takes orders and never does them.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const [port, token] = process.argv.slice(2);
createServer((request, response) => {
  const answer = (status, message) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message }));
  if (request.headers.authorization !== `Bearer ${token}`) return answer(401, 'Unauthenticated.');
  if (request.method !== 'POST' || request.url !== '/api/v1/services/abc123/applications/eng1/start') return answer(404, 'Not found.');
  answer(200, 'Service application deploy request queued.');
  if (process.env.STAND_IN_STUCK) return;
  setTimeout(() => spawn('docker', ['compose', 'up', '--detach', '--no-deps', '--force-recreate', 'engine'], { stdio: 'ignore' }), 1000);
}).listen(Number(port), '127.0.0.1');
