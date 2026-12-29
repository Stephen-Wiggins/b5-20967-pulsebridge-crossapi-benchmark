import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

const args = process.argv.slice(2);
let targetArg = '03_reference_solution';
let mode = 'full';
let expectFailRaw = '';
let strict = false;
let reportPath = '';

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (!a.startsWith('--') && i === 0) {
    targetArg = a;
  } else if (a === '--mode') {
    mode = args[++i] || 'full';
  } else if (a === '--expect-fail') {
    expectFailRaw = args[++i] || '';
  } else if (a === '--strict') {
    strict = true;
  } else if (a === '--report') {
    reportPath = args[++i] || '';
  }
}

const expectFailTags = expectFailRaw
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const targetDir = path.isAbsolute(targetArg) ? targetArg : path.resolve(rootDir, targetArg);

function assert(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function rawRequest(baseUrl, reqPath, opts = {}) {
  const method = opts.method || 'GET';
  const headers = { ...(opts.headers || {}) };
  let body;
  if (opts.body !== undefined) {
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${reqPath}`, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json };
}

async function rawSocketHttpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const hdrLines = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${hdrLines ? hdrLines + '\r\n' : ''}\r\n`
      );
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', reject);
    sock.on('end', () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf('\r\n\r\n');
      const head = full.subarray(0, sep).toString('utf8');
      const body = full.subarray(sep + 4);
      const lines = head.split('\r\n');
      const status = Number(lines[0].split(' ')[1]);
      const hdrs = {};
      for (const ln of lines.slice(1)) {
        const idx = ln.indexOf(':');
        if (idx > 0) hdrs[ln.slice(0, idx).trim().toLowerCase()] = ln.slice(idx + 1).trim();
      }
      resolve({ status, headers: hdrs, body });
    });
  });
}

async function waitForHealth(baseUrl) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const r = await rawRequest(baseUrl, '/healthz');
      if (r.status === 200) return;
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server failed to become healthy within 15s');
}

function startServer(binPath, dataDir, port) {
  const seedPath = path.join(targetDir, 'data', 'seed_devices.json');
  const webDir = path.join(targetDir, 'web', 'dist');
  const child = spawn(
    binPath,
    ['-addr', `127.0.0.1:${port}`, '-data-dir', dataDir, '-seed', seedPath, '-web-dir', webDir],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });
  return { child, getLogs: () => logs };
}

async function stopServer(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((resolve) =>
      setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4000)
    ),
  ]);
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch {
    return await chromium.launch({ channel: 'chrome', headless: true });
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'pb-verify-'));
  const binPath = path.join(tmpRoot, 'pulsebridge-server');
  const dataDir = path.join(tmpRoot, 'runtime-data');
  let serverProc = null;

  const cleanup = async () => {
    await stopServer(serverProc);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  try {
    const buildGo = spawnSync('go', ['build', '-o', binPath, './cmd/server'], {
      cwd: targetDir,
      env: { ...process.env, CGO_ENABLED: '0' },
      encoding: 'utf8',
    });
    assert(buildGo.status === 0, `go build failed: ${buildGo.stderr || buildGo.stdout}`);

    if (mode !== 'func-only' && fs.existsSync(path.join(targetDir, 'web', 'package.json'))) {
      const hasModules = fs.existsSync(path.join(targetDir, 'web', 'node_modules'));
      const hasDist = fs.existsSync(path.join(targetDir, 'web', 'dist', 'index.html'));
      if (hasModules && (strict || !hasDist || mode === 'full')) {
        const buildWeb = spawnSync('npm', ['run', 'build'], {
          cwd: path.join(targetDir, 'web'),
          encoding: 'utf8',
        });
        assert(buildWeb.status === 0, `web build failed: ${buildWeb.stderr || buildWeb.stdout}`);
      }
    }

    let port = await getFreePort();
    let baseUrl = `http://127.0.0.1:${port}`;
    let srv = startServer(binPath, dataDir, port);
    serverProc = srv.child;
    await waitForHealth(baseUrl);

    const results = [];
    async function runCheck(id, reqTag, fn, { skip = false } = {}) {
      if (skip) return;
      try {
        const detail = await fn();
        results.push({ id, req: reqTag, ok: true, detail });
      } catch (err) {
        results.push({ id, req: reqTag, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // C-01: REQ-LEGACY
    await runCheck('C-01', 'REQ-LEGACY', async () => {
      const h = await rawRequest(baseUrl, '/healthz');
      assert(h.status === 200 && h.json?.status === 'ok', `healthz bad: ${h.status}`);
      const r = await rawRequest(baseUrl, '/readyz');
      assert(r.status === 200 && r.json?.device_count === 32, `readyz bad: ${r.text}`);

      const list = await rawRequest(baseUrl, '/api/v1/devices');
      assert(list.status === 200 && list.json?.total === 32, `expected 32 devices, got ${list.text}`);
      const ids = list.json.items.map((d) => d.id);
      const sorted = [...ids].sort();
      assert(JSON.stringify(ids) === JSON.stringify(sorted), 'devices not deterministically sorted ascending');

      const z = await rawRequest(baseUrl, '/api/v1/devices?zone=north-bay');
      assert(z.status === 200 && z.json?.total === 8, `expected 8 north-bay devices, got ${z.json?.total}`);

      const cmd = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/command', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'legacy-c01-1' },
        body: { action: 'set_mode', target_mode: 'eco', expected_version: 1 },
      });
      assert(cmd.status === 200 || cmd.status === 201, `command failed: ${cmd.status} ${cmd.text}`);
      assert(cmd.json?.device?.version === 2 && cmd.json?.device?.target_mode === 'eco', `unexpected command response: ${cmd.text}`);
      return { total: 32, gw_nb_01_version: cmd.json.device.version };
    });

    // C-02: REQ-CROSS-ADAPT
    await runCheck('C-02', 'REQ-CROSS-ADAPT', async () => {
      const desk = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
        method: 'POST',
        body: { viewport_width: 1280, viewport_height: 800, dpr: 2, device_class: 'desktop', network_tier: 'broadband', telemetry_budget_kb: 128 },
      });
      assert(desk.status === 200 && desk.json?.profile === 'desktop-wide', `desktop negotiate failed: ${desk.status} ${desk.text}`);
      assert(desk.json.columns >= 2 && desk.json.chart_downsample_points >= 24 && desk.json.compact_units === false, `invalid desktop metrics: ${desk.text}`);

      const tab = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
        method: 'POST',
        body: { viewport_width: 768, viewport_height: 1024, dpr: 2, device_class: 'tablet', network_tier: '4g' },
      });
      assert(tab.status === 200 && tab.json?.profile === 'tablet-split' && tab.json.columns === 2, `tablet negotiate failed: ${tab.text}`);

      const mob = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
        method: 'POST',
        body: { viewport_width: 390, viewport_height: 844, dpr: 3, device_class: 'mobile', network_tier: '4g' },
      });
      assert(mob.status === 200 && mob.json?.profile === 'mobile-compact' && mob.json.columns === 1 && mob.json.compact_units === true && mob.json.chart_downsample_points <= 12, `mobile negotiate failed: ${mob.text}`);

      const eink = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
        method: 'POST',
        body: { viewport_width: 1280, viewport_height: 800, network_tier: '3g', telemetry_budget_kb: 12 },
      });
      assert(eink.status === 200 && eink.json?.profile === 'low-bandwidth-eink' && eink.json.chart_downsample_points <= 8, `eink negotiate failed: ${eink.text}`);

      const etag = desk.headers.get('etag') || desk.json.etag;
      assert(etag && desk.headers.get('vary'), 'missing ETag or Vary headers on adapt/negotiate');

      const notMod = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
        method: 'POST',
        headers: { 'If-None-Match': etag },
        body: { viewport_width: 1280, viewport_height: 800, dpr: 2, device_class: 'desktop', network_tier: 'broadband', telemetry_budget_kb: 128 },
      });
      assert(notMod.status === 304, `expected 304 If-None-Match on negotiate, got ${notMod.status}`);

      const envDesk = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?width=1280&network=broadband');
      const envMob = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?width=390&network=4g');
      const envEink = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?network=3g');
      assert(envDesk.status === 200 && envMob.status === 200 && envEink.status === 200, 'envelope status failure');
      assert(envEink.json.point_count < envMob.json.point_count && envMob.json.point_count < envDesk.json.point_count, 'envelope points did not strictly scale with profile');

      const ptsMob = envMob.json.telemetry_points;
      assert(ptsMob[0].ts_offset_sec === -930 && ptsMob[ptsMob.length - 1].ts_offset_sec === 0, 'downsample must preserve first and last telemetry timestamps');
      assert(!envMob.json.device.hardware_spec, 'mobile compact projection must omit heavy hardware_spec');
      for (const envItem of [envDesk.json, envMob.json, envEink.json]) {
        const projSet = new Set(envItem.field_projection || []);
        for (const k of Object.keys(envItem.device || {})) {
          assert(projSet.has(k), `profile ${envItem.profile} emitted unprojected field "${k}" outside field_projection`);
        }
      }

      const envEtag = envMob.headers.get('etag');
      assert(envEtag && envEtag !== envDesk.headers.get('etag'), 'envelope ETag must vary by profile');
      const env304 = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?width=390&network=4g', {
        headers: { 'If-None-Match': envEtag },
      });
      assert(env304.status === 304, `expected 304 If-None-Match on envelope, got ${env304.status}`);

      const gzSock = await rawSocketHttpGet(port, '/api/v1/devices/gw-nb-01/envelope?width=390&network=4g', {
        'Accept-Encoding': 'gzip',
      });
      assert(gzSock.status === 200 && gzSock.headers['content-encoding'] === 'gzip', `gzip negotiation failed: ${JSON.stringify(gzSock.headers)}`);
      const inflated = JSON.parse(zlib.gunzipSync(gzSock.body).toString('utf8'));
      assert(inflated.profile === 'mobile-compact', 'gunzip envelope mismatch');

      return {
        desk_pts: envDesk.json.point_count,
        mob_pts: envMob.json.point_count,
        eink_pts: envEink.json.point_count,
        gzip_bytes: gzSock.body.length,
      };
    });

    // C-03: REQ-STORAGE-WAL
    await runCheck('C-03', 'REQ-STORAGE-WAL', async () => {
      const cmd = await rawRequest(baseUrl, '/api/v1/devices/gw-sp-02/command', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'wal-cmd-1' },
        body: { action: 'ota_upgrade', target_mode: 'turbo', firmware: 'v2.9.9', expected_version: 1 },
      });
      assert(cmd.status === 200 || cmd.status === 201, `wal setup cmd failed: ${cmd.status} ${cmd.text}`);

      const sq = await rawRequest(baseUrl, '/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'wal-sq-1' },
        body: {
          client_id: 'tablet-unit-9',
          operations: [{ device_id: 'gw-eg-01', action: 'set_mode', target_mode: 'standby', expected_version: 1 }],
        },
      });
      assert(sq.status === 200 || sq.status === 201, `sync-queue failed: ${sq.status} ${sq.text}`);

      const walFile = path.join(dataDir, 'devices_wal.jsonl');
      assert(fs.existsSync(walFile) && fs.readFileSync(walFile, 'utf8').trim().length > 0, 'devices_wal.jsonl missing or empty');

      await stopServer(serverProc);
      port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      srv = startServer(binPath, dataDir, port);
      serverProc = srv.child;
      await waitForHealth(baseUrl);

      const postList = await rawRequest(baseUrl, '/api/v1/devices?page_size=100');
      const byId = new Map(postList.json.items.map((d) => [d.id, d]));
      assert(byId.get('gw-sp-02')?.version === 2 && byId.get('gw-sp-02')?.firmware === 'v2.9.9', 'gw-sp-02 update lost across restart');
      assert(byId.get('gw-eg-01')?.version === 2 && byId.get('gw-eg-01')?.target_mode === 'standby', 'gw-eg-01 sync-queue lost across restart');
      return { restarted: true, persisted_wal_bytes: fs.statSync(walFile).size };
    });

    // C-04: REQ-CAS-SYNC
    await runCheck('C-04', 'REQ-CAS-SYNC', async () => {
      const before = await rawRequest(baseUrl, '/api/v1/devices?q=gw-wt-03');
      const baseVer = before.json.items[0].version;

      const workers = Array.from({ length: 16 }, (_, idx) =>
        rawRequest(baseUrl, '/api/v1/devices/gw-wt-03/command', {
          method: 'POST',
          headers: { 'Idempotency-Key': `cas-race-${idx}` },
          body: { action: 'set_mode', target_mode: idx % 2 === 0 ? 'turbo' : 'eco', expected_version: baseVer },
        })
      );
      const responses = await Promise.all(workers);
      const wins = responses.filter((r) => r.status === 200 || r.status === 201);
      const conflicts = responses.filter((r) => r.status === 409);
      assert(wins.length === 1 && conflicts.length === 15, `CAS race expected 1 win + 15 conflicts, got wins=${wins.length} conflicts=${conflicts.length}`);

      const mid = await rawRequest(baseUrl, '/api/v1/devices?q=gw-wt-03');
      const midVer = mid.json.items[0].version;
      assert(midVer === baseVer + 1, `expected version ${baseVer + 1}, got ${midVer}`);

      const nb2Before = (await rawRequest(baseUrl, '/api/v1/devices?q=gw-nb-02')).json.items[0].version;
      const badQueue = await rawRequest(baseUrl, '/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'atomic-abort-1' },
        body: {
          client_id: 'offline-handset',
          operations: [
            { device_id: 'gw-nb-02', action: 'set_mode', target_mode: 'standby', expected_version: nb2Before },
            { device_id: 'gw-wt-03', action: 'set_mode', target_mode: 'eco', expected_version: baseVer }, // stale!
          ],
        },
      });
      assert(badQueue.status === 409, `expected 409 on stale batch sync-queue, got ${badQueue.status}`);
      const nb2After = (await rawRequest(baseUrl, '/api/v1/devices?q=gw-nb-02')).json.items[0].version;
      assert(nb2After === nb2Before, `sync-queue was not atomic: gw-nb-02 mutated from ${nb2Before} to ${nb2After}`);

      return { wins: wins.length, conflicts: conflicts.length, atomic_abort: true };
    });

    // C-05: REQ-IDEMPOTENCY
    await runCheck('C-05', 'REQ-IDEMPOTENCY', async () => {
      const r1 = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-03/command', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-same-key' },
        body: { action: 'set_mode', target_mode: 'eco', expected_version: 1 },
      });
      assert((r1.status === 200 || r1.status === 201) && r1.json?.device?.version === 2, `idem first call failed: ${r1.text}`);

      const r2 = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-03/command', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-same-key' },
        body: { action: 'set_mode', target_mode: 'eco', expected_version: 1 },
      });
      assert((r2.status === 200 || r2.status === 201) && r2.json?.device?.version === 2, `idem replay mutated version: ${r2.text}`);

      const r3 = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-03/command', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-same-key' },
        body: { action: 'set_mode', target_mode: 'turbo', expected_version: 1 },
      });
      assert(r3.status === 409, `expected 409 on idempotency payload mismatch, got ${r3.status} ${r3.text}`);

      const sq1 = await rawRequest(baseUrl, '/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-sq-key' },
        body: {
          client_id: 'tablet-01',
          operations: [{ device_id: 'gw-sp-04', action: 'set_mode', target_mode: 'turbo', expected_version: 1 }],
        },
      });
      assert(sq1.status === 200 || sq1.status === 201, `sync-queue idem first failed: ${sq1.status}`);
      const sq2 = await rawRequest(baseUrl, '/api/v1/devices/sync-queue', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-sq-key' },
        body: {
          client_id: 'tablet-01',
          operations: [{ device_id: 'gw-sp-04', action: 'set_mode', target_mode: 'turbo', expected_version: 1 }],
        },
      });
      assert((sq2.status === 200 || sq2.status === 201) && sq2.json?.updated_devices?.[0]?.version === 2, `sync-queue replay failed: ${sq2.text}`);
      return { replay_version: 2, mismatch_status: r3.status };
    });

    // C-06: REQ-EXPORT-COMPAT
    await runCheck('C-06', 'REQ-EXPORT-COMPAT', async () => {
      const exp = await rawRequest(baseUrl, '/api/v1/devices/export.csv');
      assert(exp.status === 200, `export.csv status ${exp.status}`);
      assert(exp.buf[0] === 0xef && exp.buf[1] === 0xbb && exp.buf[2] === 0xbf, 'export.csv missing UTF-8 BOM');
      const lines = exp.buf.subarray(3).toString('utf8').trim().split(/\r?\n/);
      assert(lines.length === 33, `expected 33 CSV lines, got ${lines.length}`);
      const nb01 = lines.find((l) => l.startsWith('gw-nb-01,'));
      const sp02 = lines.find((l) => l.startsWith('gw-sp-02,'));
      assert(nb01 && nb01.includes(',eco,') && sp02 && sp02.includes(',v2.9.9,'), `CSV missing mutated persisted fields: ${nb01} | ${sp02}`);
      return { rows: lines.length - 1, bom: true };
    });

    // C-07: REQ-UI-ADAPT
    await runCheck(
      'C-07',
      'REQ-UI-ADAPT',
      async () => {
        const browser = await launchBrowser();
        const absReport = reportPath ? (path.isAbsolute(reportPath) ? reportPath : path.resolve(rootDir, reportPath)) : '';
        const shotsDir = absReport ? path.join(path.dirname(absReport), 'screenshots') : '';
        if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
        try {
          const consoleErrors = [];
          const pageErrors = [];
          const badResponses = [];
          const oversizedListReqs = [];
          let expectingSyncAbort = false;
          const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
          const page = await context.newPage();
          page.on('console', (msg) => {
            if (msg.type() === 'error') {
              if (expectingSyncAbort && msg.text().includes('ERR_FAILED')) return;
              consoleErrors.push(msg.text());
            }
          });
          page.on('pageerror', (err) => pageErrors.push(err.message));
          page.on('response', (res) => {
            if (!res.url().startsWith(baseUrl)) badResponses.push(`external:${res.url()}`);
            if (res.url().includes('/api/v1/devices?') && res.url().includes('page_size=100')) {
              oversizedListReqs.push(res.url());
            }
            if (res.status() >= 400 && !res.url().includes('favicon')) badResponses.push(`${res.status()}:${res.url()}`);
          });

          await page.goto(baseUrl, { waitUntil: 'networkidle' });
          await page.waitForSelector('[data-testid="active-profile"]', { timeout: 5000 });

          // Desktop 1280x800
          const deskCheck = await page.evaluate(() => ({
            profile: document.querySelector('[data-testid="active-profile"]')?.textContent?.trim(),
            layout: document.querySelector('[data-testid="adaptive-shell"]')?.getAttribute('data-layout'),
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            points: Number(document.querySelector('[data-testid="telemetry-sparkline"]')?.getAttribute('data-points') || '0'),
          }));
          assert(deskCheck.profile === 'desktop-wide' && !deskCheck.overflow && deskCheck.points >= 24, `Desktop UI check failed: ${JSON.stringify(deskCheck)}`);
          if (reportPath) await page.screenshot({ path: path.join(shotsDir, 'desktop-1280.png'), fullPage: false });

          // Verify bilingual language toggle + metric tab switching (CPU -> Memory -> RTT -> CPU)
          await page.click('[data-testid="metric-tab-mem"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="chart-axis"]')?.textContent?.includes('Memory:'));
          await page.click('[data-testid="metric-tab-rtt"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="chart-axis"]')?.textContent?.includes('RTT:'));
          await page.click('[data-testid="metric-tab-cpu"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="chart-axis"]')?.textContent?.includes('CPU:'));

          await page.click('[data-testid="lang-toggle"]');
          await page.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('CrossAPI'));
          await page.click('[data-testid="lang-toggle"]');
          await page.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('跨端'));

          // Tablet 768x1024
          await page.setViewportSize({ width: 768, height: 1024 });
          await page.waitForFunction(() => document.querySelector('[data-testid="active-profile"]')?.textContent?.trim() === 'tablet-split');
          const tabOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
          assert(!tabOverflow, 'Tablet 768x1024 horizontal overflow detected');
          if (reportPath) await page.screenshot({ path: path.join(shotsDir, 'tablet-768.png'), fullPage: false });

          // Mobile 390x844 (controls drawer collapses cleanly)
          await page.setViewportSize({ width: 390, height: 844 });
          await page.waitForFunction(() => document.querySelector('[data-testid="active-profile"]')?.textContent?.trim() === 'mobile-compact');
          const mobCheck = await page.evaluate(() => {
            const buttons = [...document.querySelectorAll('.ctrl-touch')].filter((el) => el.getBoundingClientRect().width > 0);
            const minHeight = Math.min(...buttons.map((b) => b.getBoundingClientRect().height));
            const gridRect = document.querySelector('[data-testid="device-grid"]')?.getBoundingClientRect();
            const hasOverflow =
              document.documentElement.scrollWidth > window.innerWidth ||
              (gridRect ? gridRect.right > window.innerWidth + 1 : false);
            return {
              overflow: hasOverflow,
              minHeight,
              controlsCollapsed: !document.querySelector('[data-testid="controls-drawer"]'),
              points: Number(document.querySelector('[data-testid="telemetry-sparkline"]')?.getAttribute('data-points') || '0'),
            };
          });
          assert(!mobCheck.overflow, 'Mobile 390x844 horizontal overflow detected');
          assert(mobCheck.controlsCollapsed, 'Mobile controls drawer should collapse initially to avoid hogging screen');
          assert(mobCheck.minHeight >= 43.5, `Mobile touch targets too small: minHeight=${mobCheck.minHeight}`);
          assert(mobCheck.points <= 12 && mobCheck.points > 0, `Mobile sparkline points not compacted: ${mobCheck.points}`);
          if (reportPath) await page.screenshot({ path: path.join(shotsDir, 'mobile-390.png'), fullPage: false });

          await page.waitForSelector('[data-testid="chart-axis"]', { timeout: 5000 });
          await page.waitForSelector('[data-testid="page-info"]', { timeout: 5000 });
          await page.click('[data-testid="page-next"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="page-info"]')?.textContent?.includes('Page 2/'));
          await page.click('[data-testid="page-prev"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="page-info"]')?.textContent?.includes('Page 1/'));

          // Open mobile filters drawer for manual override + filtering
          await page.click('[data-testid="filters-toggle"]');
          await page.waitForSelector('[data-testid="controls-drawer"]', { timeout: 3000 });

          // Low-bandwidth e-ink manual override + strict contrast check (prevent white-on-white regression)
          await page.selectOption('[data-testid="profile-override"]', 'low-bandwidth-eink');
          await page.waitForFunction(() => document.querySelector('[data-testid="active-profile"]')?.textContent?.trim() === 'low-bandwidth-eink');
          const einkCheck = await page.evaluate(() => {
            const pts = Number(document.querySelector('[data-testid="telemetry-sparkline"]')?.getAttribute('data-points') || '0');
            const strong = document.querySelector('[data-testid="inspector-metrics"] strong');
            const card = document.querySelector('[data-testid="inspector-metrics"] > div');
            return {
              pts,
              strongColor: strong ? getComputedStyle(strong).color : '',
              cardBg: card ? getComputedStyle(card).backgroundColor : '',
            };
          });
          assert(einkCheck.pts > 0 && einkCheck.pts <= 8, `E-ink downsample points expected <=8, got ${einkCheck.pts}`);
          assert(
            einkCheck.strongColor === 'rgb(17, 24, 39)' && einkCheck.cardBg === 'rgb(255, 255, 255)',
            `E-ink metric contrast failed: color=${einkCheck.strongColor} bg=${einkCheck.cardBg}`
          );
          if (reportPath) await page.screenshot({ path: path.join(shotsDir, 'eink-mode.png'), fullPage: true });

          // Interactive command + persistent localStorage offline queue across reload
          await page.selectOption('[data-testid="profile-override"]', 'auto');
          await page.selectOption('[data-testid="zone-filter"]', 'north-bay');
          await page.waitForSelector('[data-testid="device-card-gw-nb-04"]', { timeout: 5000 });
          await page.click('[data-testid="device-card-gw-nb-04"]');
          await page.selectOption('[data-testid="target-mode-select"]', 'turbo');
          await page.click('[data-testid="dispatch-btn"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="inspector-mode"]')?.textContent?.trim() === 'turbo');

          await page.selectOption('[data-testid="target-mode-select"]', 'standby');
          await page.click('[data-testid="queue-add-btn"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="queue-flush-btn"]')?.textContent?.includes('(1)'));

          // Reload BEFORE flushing to verify localStorage queue persistence
          await page.reload({ waitUntil: 'networkidle' });
          await page.waitForFunction(() => document.querySelector('[data-testid="queue-flush-btn"]')?.textContent?.includes('(1)'));
          await page.click('[data-testid="filters-toggle"]');
          await page.selectOption('[data-testid="zone-filter"]', 'north-bay');
          await page.waitForSelector('[data-testid="device-card-gw-nb-04"]', { timeout: 5000 });
          await page.click('[data-testid="device-card-gw-nb-04"]');

          // Simulate dropped HTTP response AFTER server commits sync-queue:
          // first sync hits server and commits, then client sees network abort;
          // after reload, retrying MUST reuse the exact persisted Idempotency-Key & body,
          // returning 200 replay with ZERO duplicate version bump and clearing queue!
          let dropFirstSync = true;
          let firstFetchStatus = 0;
          let firstFetchReplayed = true;
          await page.route('**/api/v1/devices/sync-queue', async (route) => {
            if (dropFirstSync) {
              dropFirstSync = false;
              const fetched = await route.fetch();
              firstFetchStatus = fetched.status();
              const fetchedJson = await fetched.json().catch(() => ({}));
              firstFetchReplayed = Boolean(fetchedJson.replayed);
              expectingSyncAbort = true;
              await route.abort('failed');
              return;
            }
            await route.continue();
          });
          await page.click('[data-testid="queue-flush-btn"]');
          await page.waitForSelector('[data-testid="status-banner"]', { timeout: 5000 });
          expectingSyncAbort = false;
          assert(
            (firstFetchStatus === 200 || firstFetchStatus === 201) && firstFetchReplayed === false,
            `First server commit check failed: status=${firstFetchStatus} replayed=${firstFetchReplayed}`
          );
          await page.waitForFunction(() => document.querySelector('[data-testid="queue-flush-btn"]')?.textContent?.includes('(1)'));

          await page.reload({ waitUntil: 'networkidle' });
          await page.waitForFunction(() => document.querySelector('[data-testid="queue-flush-btn"]')?.textContent?.includes('(1)'));
          await page.click('[data-testid="filters-toggle"]');
          await page.selectOption('[data-testid="zone-filter"]', 'north-bay');
          await page.waitForSelector('[data-testid="device-card-gw-nb-04"]', { timeout: 5000 });
          await page.click('[data-testid="device-card-gw-nb-04"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="device-inspector"] h2')?.textContent?.trim() === 'gw-nb-04');

          // While inFlight batch locks gw-nb-04, appending/dispatching on gw-nb-04 must be disabled
          await page.waitForSelector('[data-testid="inflight-lock-hint"]', { timeout: 5000 });
          const lockState = await page.evaluate(() => ({
            dispatchDisabled: (document.querySelector('[data-testid="dispatch-btn"]') instanceof HTMLButtonElement) && (document.querySelector('[data-testid="dispatch-btn"]')).disabled,
            queueAddDisabled: (document.querySelector('[data-testid="queue-add-btn"]') instanceof HTMLButtonElement) && (document.querySelector('[data-testid="queue-add-btn"]')).disabled,
            lockHintVisible: Boolean(document.querySelector('[data-testid="inflight-lock-hint"]')),
          }));
          assert(lockState.dispatchDisabled && lockState.queueAddDisabled && lockState.lockHintVisible, `Expected device lock while inFlight unconfirmed: ${JSON.stringify(lockState)}`);

          // Retry flush in EN mode and verify actual server response has replayed === true
          await page.click('[data-testid="lang-toggle"]');
          const [retryRes] = await Promise.all([
            page.waitForResponse((res) => res.url().includes('/api/v1/devices/sync-queue') && res.request().method() === 'POST'),
            page.click('[data-testid="queue-flush-btn"]'),
          ]);
          const retryJson = await retryRes.json();
          assert(
            (retryRes.status() === 200 || retryRes.status() === 201) && retryJson.replayed === true,
            `Expected idempotent replay response on retry, got status=${retryRes.status()} body=${JSON.stringify(retryJson)}`
          );
          await page.waitForFunction(() => document.querySelector('[data-testid="queue-flush-btn"]')?.textContent?.includes('(0)'));
          const postReplayCheck = await page.evaluate(() => ({
            mode: document.querySelector('[data-testid="inspector-mode"]')?.textContent?.trim(),
            subline: document.querySelector('.pb-subline')?.textContent?.trim(),
            bannerText: document.querySelector('[data-testid="status-banner"]')?.textContent?.trim() || '',
          }));
          assert(postReplayCheck.mode === 'standby', `Expected standby after replay, got ${postReplayCheck.mode}`);
          assert(postReplayCheck.subline?.includes('v3'), `Expected single version bump v3 (no duplicate bump), got ${postReplayCheck.subline}`);
          assert(!/[\u4e00-\u9fff]/.test(postReplayCheck.bannerText), `EN mode banner leaked Chinese: ${postReplayCheck.bannerText}`);

          await page.unroute('**/api/v1/devices/sync-queue');
          await page.reload({ waitUntil: 'networkidle' });
          await page.click('[data-testid="filters-toggle"]');
          await page.selectOption('[data-testid="zone-filter"]', 'north-bay');
          await page.waitForSelector('[data-testid="device-card-gw-nb-04"]', { timeout: 5000 });
          await page.click('[data-testid="device-card-gw-nb-04"]');
          await page.waitForFunction(() => document.querySelector('[data-testid="inspector-mode"]')?.textContent?.trim() === 'standby');

          const filteredBad = badResponses.filter((x) => !x.includes('sync-queue') || !x.startsWith('net::'));
          assert(oversizedListReqs.length === 0, `UI polled full fleet list unnecessarily: ${oversizedListReqs.join(',')}`);
          assert(consoleErrors.length === 0 && pageErrors.length === 0 && filteredBad.length === 0, `Browser errors: console=${consoleErrors.join(';')} page=${pageErrors.join(';')} net=${filteredBad.join(';')}`);
          return { desk_pts: deskCheck.points, mob_pts: mobCheck.points, eink_pts: einkCheck.pts, min_touch_px: Math.round(mobCheck.minHeight) };
        } finally {
          await browser.close();
        }
      },
      { skip: mode === 'func-only' }
    );

    // C-08: REQ-PERF-BUDGET
    await runCheck(
      'C-08',
      'REQ-PERF-BUDGET',
      async () => {
        const latencies = [];
        for (let i = 0; i < 40; i += 1) {
          const t0 = performance.now();
          const r = await rawRequest(baseUrl, '/api/v1/adapt/negotiate', {
            method: 'POST',
            body: { viewport_width: i % 2 === 0 ? 1280 : 390, network_tier: i % 3 === 0 ? '3g' : '4g' },
          });
          latencies.push(performance.now() - t0);
          assert(r.status === 200, `perf negotiate status ${r.status}`);
        }
        latencies.sort((a, b) => a - b);
        const p95 = latencies[Math.floor(latencies.length * 0.95)];
        assert(p95 < 80, `p95 latency too high: ${p95.toFixed(2)}ms`);

        const listEink = await rawRequest(baseUrl, '/api/v1/devices?page=1&page_size=6');
        assert(listEink.status === 200 && listEink.json?.items?.length === 6, `eink list expected 6 items, got ${listEink.status}`);
        assert(typeof listEink.json?.fleet_summary?.online === 'number', 'list response missing fleet_summary');
        assert(listEink.json.items.every((d) => d.telemetry_series === undefined), 'list endpoint must omit telemetry_series');
        assert(listEink.buf.length < 12 * 1024, `eink 6-item list payload exceeded 12KB budget: ${listEink.buf.length} bytes`);

        const listDefault = await rawRequest(baseUrl, '/api/v1/devices');
        assert(
          listDefault.status === 200 && listDefault.json?.page_size === 16 && listDefault.json?.items?.length === 16 && listDefault.json?.total === 32,
          `default list pagination unexpected: page_size=${listDefault.json?.page_size} items=${listDefault.json?.items?.length}`
        );
        assert(listDefault.json.items.every((d) => d.telemetry_series === undefined), 'default list must omit telemetry_series');
        assert(listDefault.buf.length < 12 * 1024, `default list payload too large: ${listDefault.buf.length} bytes`);

        const listCapped = await rawRequest(baseUrl, '/api/v1/devices?page_size=999');
        assert(
          listCapped.status === 200 && listCapped.json?.page_size === 100 && listCapped.json?.items?.length === 32,
          `oversized page_size must clamp to max cap (100), got page_size=${listCapped.json?.page_size}`
        );
        assert(listCapped.json.items.every((d) => d.telemetry_series === undefined), 'capped list must omit telemetry_series');

        const deskRaw = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?width=1280&network=broadband');
        const einkRaw = await rawRequest(baseUrl, '/api/v1/devices/gw-nb-01/envelope?network=3g');
        assert(
          listEink.buf.length + einkRaw.buf.length < 12 * 1024,
          `eink poll pair (list+envelope) exceeded 12KB budget: ${listEink.buf.length}+${einkRaw.buf.length} bytes`
        );
        const einkGz = await rawSocketHttpGet(port, '/api/v1/devices/gw-nb-01/envelope?network=3g', { 'Accept-Encoding': 'gzip' });
        const ratio = einkGz.body.length / deskRaw.buf.length;
        assert(ratio < 0.5, `eink gzip payload ratio too large: ${einkGz.body.length}/${deskRaw.buf.length} (${ratio.toFixed(2)})`);

        if (strict) {
          const goTest = spawnSync('go', ['test', './...'], { cwd: targetDir, env: { ...process.env, CGO_ENABLED: '0' }, encoding: 'utf8' });
          assert(goTest.status === 0, `go test failed: ${goTest.stderr || goTest.stdout}`);
          const winBuild = spawnSync('go', ['build', '-o', path.join(tmpRoot, 'win.exe'), './cmd/server'], {
            cwd: targetDir,
            env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' },
            encoding: 'utf8',
          });
          assert(winBuild.status === 0, `GOOS=windows build failed: ${winBuild.stderr}`);
          const linBuild = spawnSync('go', ['build', '-o', path.join(tmpRoot, 'lin-bin'), './cmd/server'], {
            cwd: targetDir,
            env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' },
            encoding: 'utf8',
          });
          assert(linBuild.status === 0, `GOOS=linux build failed: ${linBuild.stderr}`);
        }
        return {
          p95_ms: Number(p95.toFixed(2)),
          eink_list_bytes: listEink.buf.length,
          default_list_bytes: listDefault.buf.length,
          desk_bytes: deskRaw.buf.length,
          eink_gzip_bytes: einkGz.body.length,
        };
      },
      { skip: mode === 'func-only' || mode === 'baseline' }
    );

    const passed = results.filter((r) => r.ok).length;
    const summary = { target: targetArg, mode, strict, total: results.length, passed, results };
    if (reportPath) {
      const absReport = path.isAbsolute(reportPath) ? reportPath : path.resolve(rootDir, reportPath);
      fs.mkdirSync(path.dirname(absReport), { recursive: true });
      fs.writeFileSync(absReport, JSON.stringify(summary, null, 2) + '\n');
    }
    console.log(JSON.stringify(summary, null, 2));

    if (mode === 'baseline' && expectFailTags.length > 0) {
      const expectedFailures = results.filter((r) => expectFailTags.includes(r.req));
      const allExpectedFailed = expectedFailures.length > 0 && expectedFailures.every((r) => !r.ok);
      const legacyOk = results.filter((r) => r.req === 'REQ-LEGACY').every((r) => r.ok);
      if (!allExpectedFailed || !legacyOk) {
        process.exitCode = 1;
      }
      return;
    }

    if (passed !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
