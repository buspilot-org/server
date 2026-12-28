// Coolify as far as deploy/engine-update.sh uses it, for its test: takes the
// order to start the engine again, answers at once and does it a moment later.
//   node coolify-stand-in.mjs <port> <token>     in the folder of compose.yaml
// Like Coolify, it leaves a container alone that runs from the right image.
// The file `stand-in` there says how the next orders go, one word each, the
// last one for all after it: ok, stuck (taken, never done), slow (done after
// 16 seconds), busy (429) or moved (302).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [port, token] = process.argv.slice(2);
createServer((request, response) => {
  const answer = (status, message) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message }));
  if (request.headers.authorization !== `Bearer ${token}`) return answer(401, 'Unauthenticated.');
  if (request.method !== 'POST' || request.url !== '/api/v1/services/abc123/applications/eng1/start') return answer(404, 'Not found.');
  const [how, ...rest] = readFileSync('stand-in', 'utf8').trim().split(' ');
  if (rest.length) writeFileSync('stand-in', rest.join(' '));
  if (how === 'busy') return answer(429, 'Too many requests.');
  if (how === 'moved') return answer(302, 'Elsewhere.');
  answer(200, 'Service application deploy request queued.');
  if (how === 'stuck') return;
  setTimeout(() => spawn('docker', ['compose', 'up', '--detach', '--no-deps', 'engine'], { stdio: 'ignore' }), how === 'slow' ? 16_000 : 1000);
}).listen(Number(port), '127.0.0.1');
