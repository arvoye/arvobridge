import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectTaskCacheAnomaly, QuotaAlertTracker } from '../src/quota-alerts.mjs';
import { formatPushMessage, PushNotifier } from '../src/push-notifier.mjs';
import { Workbench } from '../src/workbench.mjs';
import { agyQuota, codexQuota } from '../src/quotas.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'wb-quota-alerts-'));
}

test('QuotaAlertTracker fires 20% and 5% once per window, persists across restarts, and ignores jitter/epoch', () => {
  const dir = makeTempDir();
  try {
    const tracker = new QuotaAlertTracker(dir);
    const reset1 = '2026-12-14T03:57:19.000Z';
    const reset1Jitter = '2026-12-14T03:57:42.000Z';

    // Healthy start + unused 3p-5h at epoch 1970 -> zero alerts
    let alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-weekly', group: 'Gemini Models', window_minutes: 10080, remaining_percent: 42, resets_at: reset1 },
        { id: '3p-5h', group: 'Claude and GPT models', window_minutes: 300, remaining_percent: 100, resets_at: '1970-01-01T00:00:00.000Z' },
      ],
    }, Date.UTC(2026, 11, 8, 8, 0, 0));
    assert.equal(alerts.length, 0);

    // Crosses <= 20% -> fires exactly one warning alert
    alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-weekly', group: 'Gemini Models', window_minutes: 10080, remaining_percent: 19.4, resets_at: reset1 },
      ],
    }, Date.UTC(2026, 11, 8, 9, 0, 0));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'quota.low');
    assert.equal(alerts[0].quota.threshold, 20);
    assert.equal(alerts[0].quota.urgent, false);

    // Same window with minor server reset_time jitter & restart -> zero duplicate alerts
    const reloaded = new QuotaAlertTracker(dir);
    alerts = reloaded.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-weekly', group: 'Gemini Models', window_minutes: 10080, remaining_percent: 14.2, resets_at: reset1Jitter },
      ],
    }, Date.UTC(2026, 11, 8, 10, 0, 0));
    assert.equal(alerts.length, 0);

    // Crosses <= 5% -> fires urgent alert once
    alerts = reloaded.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-weekly', group: 'Gemini Models', window_minutes: 10080, remaining_percent: 4.1, resets_at: reset1Jitter },
      ],
    }, Date.UTC(2026, 11, 8, 11, 0, 0));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'quota.low');
    assert.equal(alerts[0].quota.threshold, 5);
    assert.equal(alerts[0].quota.urgent, true);

    // Further drop to 1% -> still deduped
    alerts = reloaded.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-weekly', group: 'Gemini Models', window_minutes: 10080, remaining_percent: 1.0, resets_at: reset1Jitter },
      ],
    }, Date.UTC(2026, 11, 8, 11, 30, 0));
    assert.equal(alerts.length, 0);

    // Earliest wakeup is scheduled right after reset1
    const wakeup = reloaded.nextResetWakeupMs(Date.UTC(2026, 11, 8, 12, 0, 0));
    assert.equal(wakeup, Date.parse(reset1) + 30_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QuotaAlertTracker suppresses double ping on steep drop and fires single recovery on window reset', () => {
  const dir = makeTempDir();
  try {
    const tracker = new QuotaAlertTracker(dir);
    const reset1 = '2026-12-08T12:50:45.000Z';
    const reset2 = '2026-12-08T17:50:45.000Z';

    // Healthy 5h buckets: gemini-5h drops steeply from 55% -> 3%; minor-5h stays high (86% -> 100%)
    tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 55, resets_at: reset1 },
        { id: 'minor-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 86, resets_at: reset1 },
      ],
    }, Date.UTC(2026, 11, 8, 9, 0, 0));

    // Steep drop straight to 3% -> emits ONLY urgent 5% (not both 20% and 5%)
    let alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 3, resets_at: reset1 },
        { id: 'minor-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 86, resets_at: reset1 },
      ],
    }, Date.UTC(2026, 11, 8, 10, 0, 0));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].quota.threshold, 5);

    // Window resets: gemini-5h recovers to 100% -> fires ONCE; minor-5h (86% -> 100%) stays silent (no spam!)
    alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 100, resets_at: reset2 },
        { id: 'minor-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 100, resets_at: reset2 },
      ],
    }, Date.UTC(2026, 11, 8, 12, 52, 0));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'quota.recovered');
    assert.equal(alerts[0].quota.bucket_id, 'gemini-5h');
    assert.equal(alerts[0].quota.remaining_percent, 100);

    // Re-observing the recovered window does NOT duplicate recovery alert
    alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 100, resets_at: reset2 },
      ],
    }, Date.UTC(2026, 11, 8, 13, 0, 0));
    assert.equal(alerts.length, 0);

    // New window re-arms 20% threshold cleanly
    alerts = tracker.observe('agy', {
      status: 'available',
      windows: [
        { id: 'gemini-5h', group: 'Gemini Models', window_minutes: 300, remaining_percent: 18, resets_at: reset2 },
      ],
    }, Date.UTC(2026, 11, 8, 14, 0, 0));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'quota.low');
    assert.equal(alerts[0].quota.threshold, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5h recovery pairs weekly quota by AGY bucket and Codex limit ID from the same snapshot', () => {
  const dir = makeTempDir();
  try {
    const tracker = new QuotaAlertTracker(dir);
    const now = Date.UTC(2026, 11, 8, 12);
    const oldReset = new Date(now - 1000).toISOString();
    const newReset = new Date(now + 5 * 3600_000).toISOString();
    const geminiReset = new Date(2026, 11, 14, 11, 57).toISOString();
    const codexReset = new Date(2026, 11, 13, 20, 15).toISOString();
    const agyWindow = (id, percent, reset_time) => ({ id, remaining_fraction: percent / 100, reset_time });
    const agy = (percent, reset) => agyQuota({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [agyWindow('gemini-5h', percent, reset), agyWindow('gemini-weekly', 31.5, geminiReset)] },
      { name: 'Claude and GPT models', buckets: [agyWindow('3p-weekly', 82), agyWindow('3p-5h', percent, reset)] },
    ] } } });
    const rateWindow = (remaining, windowDurationMins, resetsAt) => ({
      usedPercent: 100 - remaining, windowDurationMins, resetsAt,
    });
    const codex = (percent, reset) => codexQuota({ rateLimitsByLimitId: {
      codex: { limitName: 'Codex', primary: rateWindow(percent, 300, reset), secondary: rateWindow(56, 10080, codexReset) },
      'other:limit': { limitName: 'Codex', primary: rateWindow(74, 10080), secondary: rateWindow(percent, 300, reset) },
    } });
    for (const [provider, read, expected] of [
      ['agy', agy, {
        'gemini-5h': '周额度剩余 31.5%（预计 12-14 11:57 重置）',
        '3p-5h': '周额度剩余 82%',
      }],
      ['codex', codex, {
        'codex:primary': '周额度剩余 56%（预计 12-13 20:15 重置）',
        'other:limit:secondary': '周额度剩余 74%',
      }],
    ]) {
      tracker.observe(provider, read(18, oldReset), now - 2000);
      const refreshed = read(100, newReset);
      const events = tracker.observe(provider, refreshed, now);
      assert.equal(events.length, 2);
      for (const event of events) {
        assert.equal(event.type, 'quota.recovered');
        assert.equal(formatPushMessage(event).body.split('\n').at(-1), expected[event.quota.bucket_id]);
      }
      assert.deepEqual(tracker.observe(provider, refreshed, now + 1000), []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5h recovery omits absent weekly buckets and withholds unusable percentages', () => {
  const now = Date.UTC(2026, 11, 8, 12);
  const previousReset = new Date(now - 1000).toISOString();
  const nextReset = new Date(now + 5 * 3600_000).toISOString();
  const fresh = { id: 'gemini-weekly', window_minutes: 10080, remaining_percent: 71,
    resets_at: new Date(now + 100 * 3600_000).toISOString() };
  const differentModel = { ...fresh, id: '3p-weekly', remaining_percent: 54 };
  for (const [weekly, stale, expected] of [
    [[], false, undefined],
    [[{ ...fresh, remaining_percent: null }], false, '周额度未知'],
    [[fresh], true, '周额度缓存待刷新'],
    [[{ ...fresh, resets_at: previousReset }], false, '周额度已到重置时间，待刷新'],
    [[{ ...fresh, id: 'gemini-5h-extra' }], false, undefined],
    [[fresh, { ...fresh, remaining_percent: 50 }], false, undefined],
  ]) {
    const dir = makeTempDir();
    try {
      const tracker = new QuotaAlertTracker(dir);
      const short = { id: 'gemini-5h', group: 'Gemini', window_minutes: 300, remaining_percent: 10, resets_at: previousReset };
      tracker.observe('agy', { status: 'available', windows: [short, fresh, differentModel] }, now - 2000);
      assert.deepEqual(tracker.observe('agy', { status: 'unavailable' }, now), []);
      const events = tracker.observe('agy', { status: 'available', stale, windows: [
        { ...short, remaining_percent: 100, resets_at: nextReset }, ...weekly, differentModel,
      ] }, now);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'quota.recovered');
      assert.equal(events[0].summary.split('\n')[1], expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Codex SWR marks the expired quota snapshot while the existing probe refreshes it', { timeout: 10_000 }, async t => {
  const dir = makeTempDir();
  const wb = new Workbench(dir, dir, () => []);
  t.after(async () => {
    await wb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.UTC(2026, 11, 4);
  t.mock.method(Date, 'now', () => now);
  wb.agents = () => [{
    id: 'codex', name: 'Codex', protocol: 'codex', command: process.execPath,
    args: [fileURLToPath(new URL('./fixture-codex.mjs', import.meta.url))],
    installed: true, enabled: true,
  }];
  const read = async () => (await wb.describeAgents({ agentId: 'codex', staleOk: true }))[0].quota;
  const initial = await read();
  assert.equal(initial.status, 'available');
  assert.equal(initial.stale, undefined);
  assert.equal((await read()).stale, undefined);
  now += 60_001;
  const stale = await read();
  assert.deepEqual(stale, { ...initial, stale: true });
  assert.equal(initial.stale, undefined);

  for (let i = 0; i < 200; i++) {
    const refreshed = await read();
    if (!refreshed.stale) {
      assert.deepEqual(refreshed, initial);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Codex probe did not replace the stale snapshot');
});

test('detectTaskCacheAnomaly flags sustained cold-cache burn while staying silent on healthy & compacted runs', () => {
  const session = { id: 's1', native: 'nat-1', model: 'gemini-4-neon-high' };
  const baseJob = {
    id: 'j1',
    agentId: 'agy',
    sessionId: 's1',
    projectId: 'local',
    status: 'completed',
    startedAt: 1000,
    finishedAt: 5000,
  };

  // Healthy 92% cache hit -> null
  assert.equal(detectTaskCacheAnomaly({
    job: { ...baseJob, usage: { inputTokens: 450_000, cachedReadTokens: 5_200_000 } },
    session,
    priorCompletedCount: 3,
  }), null);

  // Small first-turn / low uncached -> null
  assert.equal(detectTaskCacheAnomaly({
    job: { ...baseJob, usage: { inputTokens: 90_000, cachedReadTokens: 10_000 } },
    session,
    priorCompletedCount: 3,
  }), null);

  // Severe cold-cache burn on resumed session without compaction -> triggers alert
  const anomaly = detectTaskCacheAnomaly({
    job: { ...baseJob, usage: { inputTokens: 340_000, cachedReadTokens: 40_000 } },
    session,
    priorCompletedCount: 3,
    readable: { task_title: '长会话代码改造', project_name: 'workbench' },
  });
  assert.ok(anomaly);
  assert.equal(anomaly.type, 'cache.anomaly');
  assert.equal(anomaly.cache_anomaly.hit_percent, 11);

  // Suppressed if confirmed native compaction happened in this task
  assert.equal(detectTaskCacheAnomaly({
    job: { ...baseJob, usage: { inputTokens: 340_000, cachedReadTokens: 40_000 } },
    session,
    priorCompletedCount: 3,
    observability: {
      events: [{ kind: 'compaction', confidence: 'confirmed', at: 3000 }],
    },
  }), null);
});

test('Workbench observeQuotaSnapshot formats and dispatches ntfy notifications with persisted dedupe', async () => {
  const dir = makeTempDir();
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: 'msg_' + sent.length, event: 'message' }), { status: 200 });
  };
  let wb;
  try {
    wb = new Workbench(dir, process.cwd(), () => [], {
      pushEnv: {
        WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench',
        WORKBENCH_NTFY_TOKEN: 'secret-token-123456',
      },
      pushFetch: fakeFetch,
      pushRetryDelaysMs: [],
    });

    const baseNow = Date.now();
    const firstReset = new Date(baseNow + 3 * 3600_000).toISOString();
    const emitted = wb.observeQuotaSnapshot('codex', {
      status: 'available',
      windows: [
        { id: 'codex:primary', group: 'codex', window_minutes: 300, remaining_percent: 4, resets_at: firstReset },
      ],
    }, baseNow);

    assert.equal(emitted.length, 1);
    await wb.pushNotifier.flush(2000);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body.title, /\[额度告急 4%\] CODEX/);
    assert.equal(sent[0].body.priority, 5);

    const futureResetDate = new Date(baseNow + 72 * 3600_000);
    futureResetDate.setSeconds(0, 0);
    const pad2 = n => String(n).padStart(2, '0');
    const expectedResetLabel = `${pad2(futureResetDate.getMonth() + 1)}-${pad2(futureResetDate.getDate())} ${pad2(futureResetDate.getHours())}:${pad2(futureResetDate.getMinutes())}`;
    const reset = futureResetDate.toISOString();
    const snapshot = {
      status: 'available',
      windows: [
        { id: 'codex:primary', group: 'codex', window_minutes: 300, remaining_percent: 100, resets_at: new Date(baseNow + 8 * 3600_000).toISOString() },
        { id: 'codex:secondary', group: 'codex', window_minutes: 10080, remaining_percent: 56, resets_at: reset },
      ],
    };
    const observedAt = Date.parse(firstReset) + 60_000;
    const [recovery] = wb.observeQuotaSnapshot('codex', snapshot, observedAt);
    assert.equal(recovery.type, 'quota.recovered');
    assert.deepEqual(wb.observeQuotaSnapshot('codex', snapshot, observedAt + 1000), []);
    await wb.pushNotifier.flush(2000);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.title, '[额度已恢复] CODEX · 5h');
    assert.equal(sent[1].body.priority, 3);
    assert.equal(sent[1].body.message, `5h 额度窗口已重置恢复至 100%（此前最低 4%）\n周额度剩余 56%（预计 ${expectedResetLabel} 重置）`);

    // 20% warning uses elevated priority 4 so it never hides behind routine progress/restart pushes
    const warnMsg = formatPushMessage({ type: 'quota.low', agent: 'agy', summary: 'Gemini 周额度 19%', quota: { label: 'Gemini 周额度', remaining_percent: 19, threshold: 20, urgent: false } });
    assert.equal(warnMsg.title, '[额度预警 19%] AGY · Gemini 周额度');
    assert.equal(warnMsg.priority, 4);

    // Format check for recovered & cache anomaly
    const recMsg = formatPushMessage({ type: 'quota.recovered', agent: 'agy', summary: 'Gemini 5h 已恢复 100%', quota: { label: 'Gemini 5h' } });
    assert.equal(recMsg.title, '[额度已恢复] AGY · Gemini 5h');
    assert.equal(recMsg.priority, 3);

    const cacheMsg = formatPushMessage({ type: 'cache.anomaly', agent: 'agy', project_name: 'workbench', summary: '命中 15%' });
    assert.equal(cacheMsg.title, '[缓存异常] AGY · workbench');
    assert.equal(cacheMsg.priority, 4);

    // Per-agent notification override + reset to defaults
    wb.setDefaults({ agent: 'agy', notifications: { progress_interval_min: 15 } });
    assert.equal(wb.notificationStatus().agent_notifications.agy.progress_tiers[0].interval_min, 15);
    wb.setDefaults({ agent: 'agy', notifications: null });
    assert.equal(wb.notificationStatus().agent_notifications, undefined);
  } finally {
    await wb?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
