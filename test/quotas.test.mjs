import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyQuota, codexQuota, createAgyQuotaReader, createDshQuotaReader, quotaChildEnvironment, readAgyQuota, readDshCost } from '../src/quotas.mjs';

test('normalizes legacy and multi-bucket Codex rate limits and unavailable responses', () => {
  const main = { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1800000000 },
    secondary: { usedPercent: 40, windowDurationMins: 10080 } };
  const legacy = codexQuota({ rateLimits: main });
  assert.equal(legacy.status, 'available');
  assert.deepEqual(legacy.windows.map(row => [row.id, row.window_minutes, row.remaining_percent, row.resets_at]), [
    ['codex:primary', 300, 100, new Date(1800000000000).toISOString()], ['codex:secondary', 10080, 60, null],
  ]);
  const additional = { limitName: 'Additional', primary: { usedPercent: 50, windowDurationMins: 300 } };
  assert.deepEqual(codexQuota({ rateLimits: main, rateLimitsByLimitId: { codex: main, other: additional } })
    .windows.map(row => row.group), ['codex', 'codex', 'Additional']);
  assert.equal(codexQuota({ rateLimits: {} }).status, 'unavailable');
});

test('normalizes AGY quota groups, independent resets and incomplete payloads', () => {
  const reset = '2026-12-07T07:00:00+08:00';
  const result = agyQuota({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: reset }] },
    { name: 'Third-party', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'no-data' }, { id: 'credits', remaining_amount: 10 }] },
  ] } } });
  assert.equal(result.status, 'available');
  assert.deepEqual(result.windows.map(row => [row.id, row.group, row.window_minutes, row.used_percent, row.resets_at]), [
    ['gemini-weekly', 'Gemini', 10080, 25, '2026-12-06T23:00:00.000Z'], ['3p-5h', 'Third-party', 300, 100, null],
    ['credits', 'Third-party', null, null, null],
  ]);
  assert.equal(result.windows[2].remaining_amount, 10);
  assert.equal(agyQuota({ status: 'ERROR' }).error.code, 'QUOTA_UNAVAILABLE');
});

test('AGY probes share pending work, cache success for 60 seconds and retry cold failures after 5 seconds', async () => {
  let time = 0;
  let calls = 0;
  const result = { status: 'available', windows: [] };
  const read = createAgyQuotaReader({ now: () => time, read: async () => {
    if (++calls === 2) throw new Error('private error or timeout');
    return result;
  } });
  assert.equal(read('agy', '.', false), undefined);
  const pending = read('agy', '.', true);
  assert.equal(read('agy', '.', true), pending);
  assert.equal(read('agy', '.', false), undefined);
  assert.equal(await pending, result);
  time = 59999;
  assert.equal(read('agy', '.', false), result);
  time++;
  assert.equal(read('agy', '.', false), undefined);
  const failure = await read('agy', '.', true);
  assert.equal(failure.error.code, 'QUOTA_UNAVAILABLE');
  assert.ok(!failure.error.message.includes('private'));
  assert.equal(read('agy', '.', false), failure);
  assert.equal(read('agy', '.', true, { staleOk: true }).stale, true);
  assert.equal(calls, 2);

  const cold = createAgyQuotaReader({ now: () => time, read: async () => ++calls === 3 ? failure : result });
  assert.equal(await cold('agy', '.', true), failure);
  time += 4999;
  assert.equal(cold('agy', '.', true, { staleOk: true }), failure);
  time++;
  assert.equal(await cold('agy', '.', true, { staleOk: true }), result);
  assert.equal(calls, 4);
});

test('AGY SWR keeps the last success through a failed refresh and observes each new success once', async () => {
  let time = 0;
  const first = { status: 'available', windows: [{ remaining_percent: 21 }] };
  const second = { status: 'available', windows: [{ remaining_percent: 19 }] };
  const failure = { status: 'unavailable', error: { code: 'QUOTA_UNAVAILABLE' } };
  const samples = [first, failure, second, failure, failure];
  const observed = [];
  const read = createAgyQuotaReader({ now: () => time, read: async () => samples.shift(),
    onAvailable: snapshot => observed.push(snapshot) });
  assert.equal(await read('agy', '.', true), first);

  time = 60_000;
  assert.deepEqual(read('agy', '.', true, { staleOk: true }), { ...first, stale: true });
  assert.equal(await read('agy', '.', true), failure);
  assert.deepEqual(read('agy', '.', false, { staleOk: true }), { ...first, stale: true });
  assert.deepEqual(observed, [first]);

  time += 5000;
  assert.deepEqual(read('agy', '.', true, { staleOk: true }), { ...first, stale: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observed, [first, second]);
  assert.equal(read('agy', '.', false), second);

  time += 60_000;
  assert.equal(await read('agy', '.', true), failure);
  time = 65_000 + 1_800_000;
  assert.equal(read('agy', '.', false, { staleOk: true }), undefined);
  assert.equal(await read('agy', '.', true, { staleOk: true }), failure);
});

test('AGY uses one version-appropriate quota command and reports safe failure diagnostics', async () => {
  const direct = ['usage', '--json'];
  const legacy = ['-p', '/usage', '--output-format', 'json', '--settings', '{"disableSlashCommands":false}'];
  const payload = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage',
    data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.42 }] }] } } });
  for (const [version, expected, output, reason] of [
    ['1.5.24', direct, payload],
    ['1.5.21', legacy, payload],
    ['1.1.10', null],
    ['1.5.24', direct, '{"status":"ERROR","error":"private upstream detail"}', 'CLI_NO_QUOTA'],
    ['1.5.24', direct, 'private unparseable output', 'CLI_BAD_JSON'],
    ['1.5.24', direct, Object.assign(new Error('private timeout detail'), { killed: true }), 'CLI_TIMEOUT'],
  ]) {
    const calls = [];
    const result = await readAgyQuota('agy', '.', async (_command, args) => {
      calls.push(args);
      if (args[0] === '--version') return version;
      if (output instanceof Error) throw output;
      return output;
    });
    assert.deepEqual(calls, expected ? [['--version'], expected] : [['--version']]);
    if (reason) {
      assert.equal(result.error.code, 'QUOTA_UNAVAILABLE');
      assert.equal(result.error.reason, reason);
      assert.ok(!JSON.stringify(result).includes('private'));
    } else if (expected) {
      assert.equal(result.windows[0].remaining_percent, 42);
    } else {
      assert.equal(result.error.code, 'QUOTA_UNSUPPORTED');
    }
  }
});

function ledgerFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'wb-quota-'));
  const path = join(directory, 'ledger.json');
  t.after(() => {
    try { unlinkSync(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(directory);
  });
  return path;
}

test('DSH coalesces explicit reads, uses a 60-second cache and summarizes the ledger read-only', async t => {
  const path = ledgerFixture(t);
  const original = JSON.stringify({ days: {
    '2026-12-03': { cost: 10, apiCost: 0 },
    '2026-12-01': { cost: 11, apiCost: 1.25, byProviderModel: { sample: { apiCost: 1.25 } } },
    '2026-12-02': { cost: 2.5 },
  } });
  writeFileSync(path, original);
  const before = statSync(path);
  const key = randomUUID();
  let time = Date.parse('2026-12-06T08:00:00Z');
  const started = time;
  let requests = 0;
  let request;
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const read = createDshQuotaReader({ env: { WORKBENCH_DSH_BALANCE_API_KEY: key, WORKBENCH_DSH_LEDGER_PATH: path },
    now: () => time, fetchBalance: async (url, options) => {
      requests++;
      request = { url, options };
      return new Response(JSON.stringify(await response));
    } });

  assert.equal(read(false), undefined);
  assert.equal(requests, 0);
  const pending = read(true);
  assert.equal(read(true), pending);
  assert.equal(read(false), undefined);
  release({ is_available: false, balance_infos: [
    { total_balance: '-0.20', currency: 'CNY' }, { total_balance: '0.00', currency: 'USD' },
  ], authorization: key });
  const result = await pending;
  assert.equal(requests, 1);
  assert.equal(request.url.href === 'https://api.deepseek.com/user/balance', true);
  assert.equal(request.options.method, 'GET');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers.Authorization === 'Bearer ' + key, true);
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.deepEqual(result, { status: 'available',
    balance: { status: 'available', is_available: false, updated_at: new Date(started).toISOString(),
      balances: [{ amount: -0.2, currency: 'CNY' }, { amount: 0, currency: 'USD' }] },
    cost: { status: 'available', amount: 3.75, currency: 'USD', updated_at: before.mtime.toISOString(),
      period: { start_date: '2026-12-01', end_date: '2026-12-03' },
      days: [{ date: '2026-12-01', amount: 1.25 }, { date: '2026-12-02', amount: 2.5 }, { date: '2026-12-03', amount: 0 }] },
  });
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal(statSync(path).mtimeMs, before.mtimeMs);

  time += 59999;
  assert.equal(read(false), result);
  assert.equal(read(true), result);
  unlinkSync(path);
  time++;
  assert.equal(read(false), undefined);
  const refreshed = await read(true);
  assert.equal(refreshed.status, 'available');
  assert.equal(refreshed.balance.updated_at, new Date(time).toISOString());
  assert.equal(refreshed.cost.error.code, 'DSH_LEDGER_NOT_FOUND');
  assert.equal(requests, 2);
});

test('DSH missing credentials and ledger return independent cached errors without fetching', async t => {
  const path = ledgerFixture(t);
  let requests = 0;
  const read = createDshQuotaReader({ env: { WORKBENCH_DSH_LEDGER_PATH: path }, fetchBalance: () => { requests++; } });
  const result = await read(true);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.balance.error.code, 'DSH_BALANCE_NOT_CONFIGURED');
  assert.equal(result.cost.error.code, 'DSH_LEDGER_NOT_FOUND');
  assert.equal(read(false), result);
  assert.equal(read(true), result);
  assert.equal(requests, 0);
});

test('DSH degrades HTTP, transport and payload failures without exposing credentials', async t => {
  const path = ledgerFixture(t);
  writeFileSync(path, '{"days":{}}');
  const secrets = Array.from({ length: 3 }, () => randomUUID());
  const [key, token, cookie] = secrets;
  const diagnostic = JSON.stringify({ apiKey: key, token, cookie });
  const env = { WORKBENCH_DSH_BALANCE_API_KEY: key, WORKBENCH_DSH_LEDGER_PATH: path,
    WORKBENCH_DSH_BALANCE_URL: 'https://balance.example/user/balance' };
  for (const reply of [
    () => new Response(diagnostic, { status: 401 }),
    () => { throw new Error(diagnostic); },
    () => new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: cookie, total_balance: token }] })),
  ]) {
    let host;
    const result = await createDshQuotaReader({ env, fetchBalance: url => { host = url.host; return reply(); } })(true);
    assert.equal(host, 'balance.example');
    assert.equal(secrets.some(secret => JSON.stringify(result).includes(secret)), false);
    assert.deepEqual(result.balance, { status: 'unavailable',
      error: { code: 'DSH_BALANCE_UNAVAILABLE', message: '无法读取 DeepSeek 余额' } });
    assert.equal(result.status, 'available');
    assert.equal(result.cost.amount, 0);
    assert.equal(result.cost.period, null);
  }

  writeFileSync(path, diagnostic.slice(0, -1));
  let requests = 0;
  const invalid = await createDshQuotaReader({
    env: { ...env, WORKBENCH_DSH_BALANCE_URL: 'https://balance.example/widget/refresh' },
    fetchBalance: () => { requests++; },
  })(true);
  assert.equal(requests, 0);
  assert.equal(secrets.some(secret => JSON.stringify(invalid).includes(secret)), false);
  assert.equal(invalid.balance.error.code, 'DSH_BALANCE_INVALID_URL');
  assert.equal(invalid.cost.error.code, 'DSH_LEDGER_UNAVAILABLE');
});

test('the Workbench balance key and push/daemon secrets are excluded from Agent child environments', () => {
  const key = randomUUID();
  const env = {
    workbench_dsh_balance_api_key: key,
    WORKBENCH_TOKEN: 'secret-token',
    WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench',
    WORKBENCH_NTFY_TOKEN_FILE: '/tmp/ntfy-token.txt',
    WORKBENCH_BARK_URL: 'https://bark.example/key',
    WORKBENCH_PUSH_DISCLOSURE: 'minimal',
    WORKBENCH_WEBHOOK_URL: 'https://hook.example/wb',
    WORKBENCH_PUBLIC_BASE_URL_FILE: '/tmp/public-url.txt',
    DSH_HOME: '/dsh',
  };
  const child = quotaChildEnvironment(env);
  assert.equal(Object.values(child).includes(key), false);
  for (const forbidden of [
    'WORKBENCH_TOKEN', 'WORKBENCH_NTFY_URL', 'WORKBENCH_NTFY_TOKEN_FILE',
    'WORKBENCH_BARK_URL', 'WORKBENCH_PUSH_DISCLOSURE', 'WORKBENCH_WEBHOOK_URL', 'WORKBENCH_PUBLIC_BASE_URL_FILE',
  ]) {
    assert.equal(forbidden in child, false, forbidden + ' must be stripped');
  }
  assert.equal(child.DSH_HOME, env.DSH_HOME);
  assert.equal(env.workbench_dsh_balance_api_key === key, true);
});

test('quotaChildEnvironment strips daemon config, security, and gateway env flags', () => {
  const clean = quotaChildEnvironment({
    PATH: '/usr/bin',
    WORKBENCH_DATA: '/tmp/state',
    WORKBENCH_PROJECT_ROOTS: '/projects',
    WORKBENCH_APPROVAL_KEY_SHA256: 'deadbeef',
    WORKBENCH_STRICT_OPERATOR: '1',
    WORKBENCH_OAUTH: '1',
    WORKBENCH_MAINTENANCE: '1',
    WORKBENCH_TURN_MAX_MS: '3600000',
    WORKBENCH_ACP_IDLE_TIMEOUT_MS: '600000',
    GATEWAY_PORT: '38782',
    BRIDGE_TOKEN_FILE: '/tmp/bridge.token',
    NTFY_TOPIC: 'workbench',
  });
  assert.equal(clean.PATH, '/usr/bin');
  for (const k of [
    'WORKBENCH_DATA', 'WORKBENCH_PROJECT_ROOTS', 'WORKBENCH_APPROVAL_KEY_SHA256',
    'WORKBENCH_STRICT_OPERATOR', 'WORKBENCH_OAUTH', 'WORKBENCH_MAINTENANCE',
    'WORKBENCH_TURN_MAX_MS', 'WORKBENCH_ACP_IDLE_TIMEOUT_MS',
    'GATEWAY_PORT', 'BRIDGE_TOKEN_FILE', 'NTFY_TOPIC',
  ]) {
    assert.equal(Object.hasOwn(clean, k), false, `expected ${k} to be stripped`);
  }
});

test('standaloneOnly AGY quota probe refuses legacy prompt fallback (-p /usage) to guarantee zero model inference', async () => {
  const calls = [];
  const res = await readAgyQuota('agy', '.', async (_cmd, args) => {
    calls.push(args);
    if (args[0] === '--version') return '1.5.21';
    throw new Error('must never invoke prompt mode');
  }, undefined, { standaloneOnly: true });
  assert.deepEqual(calls, [['--version']]);
  assert.equal(res.status, 'unavailable');
  assert.equal(res.error.code, 'QUOTA_UNSUPPORTED');
});

test('readAgyQuota aborts immediately when AbortSignal is already aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  const res = await readAgyQuota(process.execPath, '.', undefined, ac.signal, { standaloneOnly: true });
  assert.equal(res.status, 'unavailable');
  assert.equal(res.error.reason, 'CLI_TIMEOUT');
});

test('readDshCost caches parsed ledger by mtime and size and invalidates on modification', async t => {
  const file = ledgerFixture(t);
  writeFileSync(file, JSON.stringify({ days: { '2026-12-10': { apiCost: 1.5, apiCostCny: 10.5 } } }));
  const a = await readDshCost({ WORKBENCH_DSH_LEDGER_PATH: file });
  const b = await readDshCost({ WORKBENCH_DSH_LEDGER_PATH: file });
  assert.equal(a.status, 'available');
  assert.equal(a, b, 'unchanged file should return cached object without reparsing');
  writeFileSync(file, JSON.stringify({ days: { '2026-12-10': { apiCost: 1.5 }, '2026-12-11': { apiCost: 2.0 } } }));
  const c = await readDshCost({ WORKBENCH_DSH_LEDGER_PATH: file });
  assert.notEqual(c, b);
  assert.equal(c.amount, 3.5);
});
