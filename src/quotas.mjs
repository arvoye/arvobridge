import { execFile, spawn } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dshBalanceKey = 'WORKBENCH_DSH_BALANCE_API_KEY';
const CHILD_ENV_STRIP_RE = /^(?:WORKBENCH_(?:DSH_BALANCE_API_KEY|TOKEN(?:_FILE)?$|AGY_|NTFY_|BARK_|PUSH_|PUSHOVER_|TELEGRAM_|WEBHOOK_|PUBLIC_BASE_URL(?:_FILE)?$|PROJECT_ROOTS$|APPROVAL_KEY_SHA256$|APPROVAL_MODE$|TRUST_MODE$|STRICT_OPERATOR$|OAUTH$|MAINTENANCE(?:_|$)|TURN_MAX_MS$|ACP_IDLE_TIMEOUT_MS$|PYTHON$|CONFIG$|STATE_DIR$|DATA$|BIND$|PORT$|CWD$|DISABLE_WARMUP$|DISABLE_PUSH$|BASE_URL$|PREVIEW_APP_HTML$)|GATEWAY_(?:BIND|PORT|ALLOWED_HOSTS|OAUTH_TRUST_LOOPBACK_PROXY)$|BRIDGE_(?:PORT|TOKEN_FILE|ALLOWED_HOSTS)$|NTFY_(?:ENABLE|TOPIC)$)/i;

export function quotaChildEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CHILD_ENV_STRIP_RE.test(key)));
}

export const quotaUnavailable = (message = '当前无法读取额度', code = 'QUOTA_UNAVAILABLE') =>
  ({ status: 'unavailable', error: { code, message } });

function timestamp(value) {
  const time = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(time);
  return date.valueOf() > 0 ? date.toISOString() : null;
}

function quota(windows) {
  return windows.length ? { status: 'available', windows } : quotaUnavailable('运行时未返回额度窗口');
}

export function codexQuota(result) {
  const snapshots = new Map(Object.entries(result?.rateLimitsByLimitId ?? {}));
  if (result?.rateLimits) {
    const id = result.rateLimits.limitId ?? 'codex';
    if (!snapshots.get(id)) snapshots.set(id, result.rateLimits);
  }
  const windows = [];
  for (const [id, snapshot] of snapshots) {
    for (const [slot, row] of [['primary', snapshot?.primary], ['secondary', snapshot?.secondary]]) {
      if (!Number.isFinite(row?.usedPercent) || row.usedPercent < 0) continue;
      windows.push({ id: id + ':' + slot, group: snapshot.limitName || id,
        window_minutes: row.windowDurationMins ?? null, used_percent: row.usedPercent,
        remaining_percent: Math.max(0, 100 - row.usedPercent), resets_at: timestamp(row.resetsAt) });
    }
  }
  return quota(windows);
}

export function agyQuota(result) {
  const groups = result?.command?.data?.groups;
  if (result?.status !== 'SUCCESS' || result.command?.name !== 'usage' || !Array.isArray(groups)) return quotaUnavailable();
  const windows = [];
  for (const group of groups) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof bucket?.id !== 'string') continue;
      const fraction = bucket.remaining_fraction;
      const remaining = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction * 100 : null;
      const amount = Number.isFinite(bucket.remaining_amount) ? bucket.remaining_amount : null;
      if (remaining === null && amount === null) continue;
      const window = bucket.window || bucket.id.split('-').at(-1);
      const minutes = window === 'weekly' ? 10080 : window === '5h' ? 300 : null;
      windows.push({ id: bucket.id, group: group.name ?? null, name: bucket.name ?? null, window_minutes: minutes,
        used_percent: remaining === null ? null : 100 - remaining, remaining_percent: remaining,
        ...(amount === null ? {} : { remaining_amount: amount }), resets_at: timestamp(bucket.reset_time) });
    }
  }
  return quota(windows);
}

function killQuotaTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true, env: quotaChildEnvironment() });
    killer.on('error', () => {});
    killer.unref();
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

function runAgyQuotaCommand(command, args, cwd, timeout, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('Quota aborted'), { aborted: true, killed: true })); return; }
    if (timeout <= 0) { reject(Object.assign(new Error('Quota timeout'), { killed: true })); return; }
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      killQuotaTree(child.pid);
      try { child.kill('SIGKILL'); } catch {}
      reject(Object.assign(new Error('Quota aborted'), { aborted: true, killed: true }));
    };
    const child = execFile(command, args, { cwd, timeout, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 256 * 1024,
      env: { ...quotaChildEnvironment(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      (error, stdout) => {
        signal?.removeEventListener('abort', onAbort);
        if (done) return;
        done = true;
        if (error) reject(error);
        else resolve(stdout);
      });
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

const agyVersionCache = new Map();

async function resolveAgyVersion(command, exec, useCache) {
  let cacheKey = null;
  if (useCache && typeof command === 'string') {
    try {
      const st = await stat(command);
      cacheKey = `${command}|${st.mtimeMs}|${st.size}`;
      const hit = agyVersionCache.get(cacheKey);
      if (hit) return hit;
    } catch {}
  }
  const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(await exec(['--version']));
  if (!version) return null;
  const parsed = version.slice(1, 4).map(Number);
  if (cacheKey) {
    if (agyVersionCache.size >= 8) agyVersionCache.clear();
    agyVersionCache.set(cacheKey, parsed);
  }
  return parsed;
}

export async function readAgyQuota(command, cwd, run = runAgyQuotaCommand, signal, { standaloneOnly = false } = {}) {
  const deadline = Date.now() + 30_000;
  const exec = args => run(command, args, cwd, deadline - Date.now(), signal);
  const unavailable = (reason, message) => {
    const result = quotaUnavailable(message);
    result.error.reason = reason;
    return result;
  };
  let output;
  try {
    const parsedVersion = await resolveAgyVersion(command, exec, run === runAgyQuotaCommand);
    if (!parsedVersion) return unavailable('CLI_BAD_VERSION', '无法识别 AGY CLI 版本');
    const [major, minor, patch] = parsedVersion;
    if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) {
      return quotaUnavailable('当前 AGY 版本不支持可确认的只读额度查询', 'QUOTA_UNSUPPORTED');
    }
    const standalone = major > 1 || minor > 5 || (minor === 5 && patch >= 22);
    if (standaloneOnly && !standalone) {
      return quotaUnavailable('当前 AGY 版本缺少独立只读 usage 子命令，已拒绝回退到对话模式', 'QUOTA_UNSUPPORTED');
    }
    output = await exec(standalone ? ['usage', '--json']
      : ['-p', '/usage', '--output-format', 'json', '--settings', '{"disableSlashCommands":false}']);
  } catch (error) {
    return error.killed ? unavailable('CLI_TIMEOUT', 'AGY CLI 额度查询超时')
      : unavailable('CLI_EXIT', 'AGY CLI 额度查询进程异常退出');
  }
  let payload;
  try { payload = JSON.parse(output); }
  catch { return unavailable('CLI_BAD_JSON', 'AGY CLI 未返回有效的额度 JSON'); }
  const result = agyQuota(payload);
  return result.status === 'available' ? result : unavailable('CLI_NO_QUOTA', 'AGY CLI 未返回可用额度窗口');
}

const QUOTA_FRESH_MS = 60_000;
const QUOTA_STALE_MS = 1_800_000;

function cachedQuotaReader(read, now, { freshTtl = QUOTA_FRESH_MS, failureTtl = QUOTA_FRESH_MS, onAvailable } = {}) {
  let cache;
  return (key, probe, staleOk, ...args) => {
    const t = now();
    if (cache?.key !== key) {
      if (!probe) return undefined;
      cache = { key };
    }
    const entry = cache;
    const fresh = entry.expires > t;
    if (fresh && entry.value.status === 'available') return entry.value;
    if (!fresh && probe && !entry.pending) {
      entry.pending = Promise.resolve().then(() => read(...args)).catch(() => quotaUnavailable())
        .then(value => {
          const sampled = now();
          entry.value = value;
          entry.pending = undefined;
          if (value.status === 'available') {
            entry.expires = sampled + freshTtl;
            entry.stale = { ...value, stale: true };
            entry.staleUntil = sampled + QUOTA_STALE_MS;
            try { onAvailable?.(value); }
            catch { console.error('Failed to observe quota snapshot'); }
          } else {
            entry.expires = sampled + failureTtl;
          }
          return value;
        });
    }
    if (staleOk && entry.staleUntil > t) return entry.stale;
    return fresh ? entry.value : probe ? entry.pending : undefined;
  };
}

export function createAgyQuotaReader({ read = readAgyQuota, now = Date.now, onAvailable, freshTtl = QUOTA_FRESH_MS, failureTtl = 5000, standaloneOnly = false } = {}) {
  const cached = cachedQuotaReader(
    (command, cwd, signal) => read(command, cwd, undefined, signal, standaloneOnly ? { standaloneOnly: true } : undefined),
    now,
    { freshTtl, failureTtl, onAvailable },
  );
  return (command, cwd, probe, { staleOk = false, signal } = {}) => cached(command, probe, staleOk, command, cwd, signal);
}

async function readDshBalance(env, fetchBalance, now) {
  const key = env[dshBalanceKey]?.trim();
  if (!key) return quotaUnavailable('未配置 DeepSeek 余额查询凭据', 'DSH_BALANCE_NOT_CONFIGURED');
  let url;
  try { url = new URL(env.WORKBENCH_DSH_BALANCE_URL?.trim() || 'https://api.deepseek.com/user/balance'); }
  catch {}
  if (!url || url.protocol !== 'https:' || url.pathname !== '/user/balance' ||
      url.username || url.password || url.search || url.hash) {
    return quotaUnavailable('DeepSeek 余额查询地址无效', 'DSH_BALANCE_INVALID_URL');
  }
  try {
    const response = await fetchBalance(url, { method: 'GET', redirect: 'error',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(3000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    const result = await response.json();
    if (typeof result?.is_available !== 'boolean' || !Array.isArray(result.balance_infos) || !result.balance_infos.length) {
      throw new Error();
    }
    const balances = result.balance_infos.map(row => {
      const value = row?.total_balance;
      const amount = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
      if (!['CNY', 'USD'].includes(row?.currency) || !Number.isFinite(amount)) throw new Error();
      return { amount, currency: row.currency };
    });
    return { status: 'available', is_available: result.is_available, balances, updated_at: new Date(now()).toISOString() };
  } catch {
    return quotaUnavailable('无法读取 DeepSeek 余额', 'DSH_BALANCE_UNAVAILABLE');
  }
}

const dshLedgerCache = new Map();

export async function readDshCost(env = process.env) {
  const path = env.WORKBENCH_DSH_LEDGER_PATH?.trim() ||
    join(env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'cost-meter', 'ledger.json');
  try {
    const st = await stat(path);
    const cached = dshLedgerCache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.value;
    }
    await using file = await open(path, 'r');
    const { mtime, mtimeMs, size } = await file.stat();
    const { days } = JSON.parse(await file.readFile('utf8'));
    if (!days || typeof days !== 'object' || Array.isArray(days)) throw new Error();
    let totalCny = 0;
    let hasCny = false;
    const daily = Object.keys(days).sort().map(date => {
      const time = new Date(date + 'T00:00:00Z');
      const amount = days[date]?.apiCost ?? days[date]?.cost;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time.valueOf()) ||
          !time.toISOString().startsWith(date) || !Number.isFinite(amount) || amount < 0) throw new Error();
      const cny = days[date]?.apiCostCny ?? days[date]?.costCny;
      if (Number.isFinite(cny) && cny >= 0) { hasCny = true; totalCny += cny; }
      return { date, amount };
    });
    const amount = daily.reduce((sum, day) => sum + day.amount, 0);
    if (!Number.isFinite(amount)) throw new Error();
    const period = daily.length ? { start_date: daily[0].date, end_date: daily.at(-1).date } : null;
    const value = { status: 'available', amount, currency: 'USD', ...(hasCny ? { amount_cny: Math.round(totalCny * 10000) / 10000 } : {}), period, days: daily, updated_at: mtime.toISOString() };
    if (dshLedgerCache.size >= 4) dshLedgerCache.clear();
    dshLedgerCache.set(path, { mtimeMs, size, value });
    return value;
  } catch (error) {
    dshLedgerCache.delete(path);
    return error.code === 'ENOENT' ? quotaUnavailable('未找到 DSH 费用账本', 'DSH_LEDGER_NOT_FOUND') :
      quotaUnavailable('无法读取 DSH 费用账本', 'DSH_LEDGER_UNAVAILABLE');
  }
}

export function createDshQuotaReader({ env = process.env, fetchBalance = fetch, now = Date.now } = {}) {
  const cached = cachedQuotaReader(async () => {
    const [balance, cost] = await Promise.all([readDshBalance(env, fetchBalance, now), readDshCost(env)]);
    const result = balance.status === 'available' || cost.status === 'available' ?
      { status: 'available' } : quotaUnavailable('无法读取 DSH 余额与费用', 'DSH_QUOTA_UNAVAILABLE');
    return { ...result, balance, cost };
  }, now);
  return (probe, { staleOk = false } = {}) => cached('dsh', probe, staleOk);
}
