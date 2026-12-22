// Runs inside one Bubblewrap PID/network namespace. Preview traffic uses the
// supervisor's pipes; no writable directory or service socket is shared.
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { services, entry, checks } = JSON.parse(readFileSync('/review-config.json', 'utf8'));
const ports = new Map(services.map((row, i) => [row.repo, 18000 + i]));
const base = (repo) => `http://127.0.0.1:${ports.get(repo)}`;
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let exited = false;
let serving = false;
const serviceStopped = () => { exited = true; if (serving) process.exit(1); };
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));

async function tcp(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const finish = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(500, () => finish(false)).once('error', () => finish(false)).once('connect', () => finish(true));
  });
}
async function ready(row) {
  const end = Date.now() + (row.ready.timeoutMs ?? 10000);
  while (!exited && Date.now() < end) {
    const up = row.ready.kind === 'tcp' ? await tcp(ports.get(row.repo)) : await fetch(`${base(row.repo)}${row.ready.path}`, {
      redirect: 'error', signal: AbortSignal.timeout(600),
    }).then(async (response) => { await response.body?.cancel(); return response.ok; }, () => false);
    if (up) return true;
    await sleep(100);
  }
  return false;
}

async function inspect(check) {
  const { repo, path, contains, requirement } = check;
  const expected = `HTTP 200 containing ${contains}`;
  try {
    const response = await fetch(`${base(repo)}${path}`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const reader = response.body?.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65536) throw new Error('Oversized response');
        chunks.push(value);
      }
    } finally { await reader?.cancel().catch(() => {}); }
    const body = Buffer.concat(chunks).toString('utf8');
    const found = body.includes(contains);
    return { repo, path, requirement, expected, observed: `HTTP ${response.status}; expected text ${found ? 'found' : 'not found'}`,
      passed: response.status === 200 && found, output: body.slice(0, 4096) };
  } catch { return { repo, path, requirement, expected, observed: 'Request failed or response exceeded the evidence limit', passed: false }; }
}

function serviceEnv(row) {
  const peers = Object.fromEntries(Object.entries(row.peerUrls).map(([key, repo]) => [key, base(repo)]));
  return { ...process.env, ...peers, [row.portEnv]: String(ports.get(row.repo)) };
}

async function inspectCommand(check) {
  const { repo, path, requirement } = check;
  const row = services.find((service) => service.repo === repo);
  const expected = 'Approved review command exits with code 0';
  if (!row?.integration) return { repo, path, requirement, expected, observed: 'No approved review command', passed: false };
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', row.integration], { cwd: `/review/${row.index}`,
      stdio: ['ignore', 'pipe', 'pipe'], env: serviceEnv(row) });
    let output = '';
    const capture = (value) => { output = (output + value.toString()).slice(-4096); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.once('error', () => { clearTimeout(timer); resolve({ repo, path, requirement, expected, observed: 'Review command did not start', passed: false }); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ repo, path, requirement, expected, observed: code === null ? `Review command stopped (${signal})` : `Review command exited with code ${code}`, passed: code === 0, output });
    });
  });
}

async function main() {
  for (const row of services) {
    const child = spawn('/bin/sh', ['-c', row.command], { cwd: `/review/${row.index}`, stdio: 'ignore', env: serviceEnv(row) });
    child.on('error', serviceStopped);
    child.on('exit', serviceStopped);
  }
  const checksReady = await Promise.all(services.map(ready));
  if (exited || checksReady.includes(false)) {
    send({ failed: `Service readiness failed: ${services.filter((_, i) => !checksReady[i]).map((row) => row.repo).join(', ') || 'service exited'}` });
    return process.exit(1);
  }
  lines.on('line', (line) => {
    const { id, path, method, headers, body } = JSON.parse(line);
    const abort = AbortSignal.timeout(8000);
    const req = http.request({ hostname: '127.0.0.1', port: ports.get(entry), path, method, headers, signal: abort }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) req.destroy(new Error('Preview response too large'));
        else chunks.push(chunk);
      });
      response.on('error', () => req.destroy(new Error('Preview response failed')));
      response.on('end', () => send({ relay: id, status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('base64') }));
    });
    req.on('error', () => send({ relay: id, status: 502, headers: {}, body: '' }));
    req.end(body ? Buffer.from(body, 'base64') : undefined);
  });
  serving = true;
  send({ ready: true });
  if (checks.length) {
    const findings = await Promise.all(checks.map((check) => check.kind === 'command' ? inspectCommand(check) : inspect(check)));
    send({ findings });
  }
}
main().catch(() => { send({ failed: 'The isolated service runner could not start' }); process.exit(1); });
