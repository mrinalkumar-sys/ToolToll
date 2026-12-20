'use strict';

const dns = require('dns').promises;
const fs = require('fs');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const MAX_MIGRATE_ATTEMPTS = 3;
const MIGRATE_RETRY_DELAY_MS = 4000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isIpLiteral(hostname) {
  return net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
}

function testTcpConnect(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ ok: true }));
    socket.once('timeout', () => done({ ok: false, error: `timeout after ${timeoutMs}ms` }));
    socket.once('error', (err) => done({ ok: false, error: `${err.code || 'ERROR'}: ${err.message}` }));
  });
}

function pinHostToIpv4(hostname, ipv4) {
  const hostsPath = '/etc/hosts';
  const current = fs.readFileSync(hostsPath, 'utf8');
  const lines = current.split(/\r?\n/);

  const existing = lines.find((line) => {
    const trimmed = line.split('#')[0].trim();
    if (!trimmed) return false;
    const parts = trimmed.split(/\s+/);
    return parts.slice(1).includes(hostname);
  });

  if (existing) {
    const existingIp = existing.trim().split(/\s+/)[0];
    if (existingIp === ipv4) {
      return { pinned: true, already: true };
    }
    const updated = lines
      .map((line) => (line === existing ? `${ipv4} ${hostname}` : line))
      .join('\n');
    fs.writeFileSync(hostsPath, updated, 'utf8');
    return { pinned: true, updated: true };
  }

  const sep = current.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(hostsPath, `${sep}${ipv4} ${hostname}\n`, 'utf8');
  return { pinned: true, added: true };
}

function buildNeonIpv4FallbackUrl(parsedUrl, ipv4) {
  const clone = new URL(parsedUrl.toString());
  const firstLabel = clone.hostname.split('.')[0];
  const endpointId = firstLabel.replace(/-pooler$/, '');
  clone.hostname = ipv4;
  if (!clone.searchParams.has('options')) {
    clone.searchParams.set('options', `endpoint=${endpointId}`);
  }
  return { url: clone.toString(), endpointId };
}

async function prepareDatabaseEnv() {
  const env = { ...process.env };
  const rawUrl = env.DATABASE_URL;
  if (!rawUrl) {
    console.warn('[db-init] DATABASE_URL is not set; skipping IPv4 check.');
    return env;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    console.warn('[db-init] DATABASE_URL could not be parsed as URL; skipping IPv4 check.');
    return env;
  }

  const hostname = parsed.hostname;
  const port = Number(parsed.port || 5432);
  if (!hostname || hostname === 'localhost' || isIpLiteral(hostname)) {
    return env;
  }

  const queryKeys = Array.from(parsed.searchParams.keys());
  console.log(`[db-init] Database host: ${hostname}:${port} (params: ${queryKeys.join(', ') || 'none'})`);

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch (err) {
    console.warn(`[db-init] DNS lookup failed for ${hostname}: ${err.code || err.message}`);
    return env;
  }

  const ipv4List = [...new Set(addresses.filter((a) => a.family === 4).map((a) => a.address))];
  const ipv6List = [...new Set(addresses.filter((a) => a.family === 6).map((a) => a.address))];
  console.log(`[db-init] DNS resolved: ${ipv4List.length} IPv4, ${ipv6List.length} IPv6`);

  if (ipv4List.length === 0 || ipv6List.length === 0) {
    return env;
  }

  // Prefer IPv4 when the database host is dual-stack (e.g. Neon on Alpine/musl where
  // Prisma's Rust engine tries IPv6 first and throws P1001 on IPv4-only containers).
  const ipv4 = ipv4List[0];
  const ipv6Test = await testTcpConnect(ipv6List[0], port, 2000);
  if (ipv6Test.ok) {
    console.log('[db-init] IPv6 connectivity works; keeping default DNS resolution.');
    return env;
  }

  console.log(`[db-init] IPv6 unreachable (${ipv6Test.error}); pinning ${hostname} to IPv4 ${ipv4}`);
  const ipv4Test = await testTcpConnect(ipv4, port, 5000);
  console.log(`[db-init] IPv4 TCP check (${ipv4}:${port}): ${ipv4Test.ok ? 'OK' : ipv4Test.error}`);

  try {
    const res = pinHostToIpv4(hostname, ipv4);
    console.log(`[db-init] /etc/hosts ${res.already ? 'already pinned' : res.updated ? 'updated' : 'pinned'} -> ${ipv4} ${hostname}`);
  } catch (err) {
    console.warn(`[db-init] Could not write /etc/hosts (${err.code || err.message}).`);
    if (hostname.endsWith('.neon.tech')) {
      const fallback = buildNeonIpv4FallbackUrl(parsed, ipv4);
      env.DATABASE_URL = fallback.url;
      console.log(`[db-init] Using Neon IPv4 fallback URL with options=endpoint=${fallback.endpointId}`);
    }
  }

  return env;
}

function runSync(command, args, env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  return result.status ?? 1;
}

async function main() {
  const env = await prepareDatabaseEnv();

  let migrated = false;
  for (let attempt = 1; attempt <= MAX_MIGRATE_ATTEMPTS; attempt++) {
    console.log(`[db-init] Running prisma migrate deploy (attempt ${attempt}/${MAX_MIGRATE_ATTEMPTS})...`);
    const status = runSync('npx', ['prisma', 'migrate', 'deploy'], env);
    if (status === 0) {
      migrated = true;
      break;
    }
    if (attempt < MAX_MIGRATE_ATTEMPTS) {
      console.warn(`[db-init] prisma migrate deploy failed (exit ${status}); retrying in ${MIGRATE_RETRY_DELAY_MS / 1000}s...`);
      await sleep(MIGRATE_RETRY_DELAY_MS);
    }
  }

  if (!migrated) {
    console.error('[db-init] prisma migrate deploy failed after all attempts.');
    process.exit(1);
  }

  console.log('[db-init] Running prisma seed...');
  const seedStatus = runSync('npx', ['tsx', 'prisma/seed.ts'], env);
  if (seedStatus !== 0) {
    console.error(`[db-init] prisma seed failed (exit ${seedStatus}).`);
    process.exit(seedStatus);
  }

  console.log('[db-init] Starting backend server...');
  const child = spawn('npm', ['run', 'dev'], { stdio: 'inherit', env });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (!child.killed) {
        child.kill(signal);
      }
    });
  }

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[db-init] Fatal startup error:', err);
  process.exit(1);
});
