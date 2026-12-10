#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ensureNtfyToken } from './gateway/ntfy-server.js';
import { startStandaloneGateway } from './gateway/index.js';
import { stateDirectory } from './paths.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function loadLocalEnv() {
  const localEnv = join(repoRoot, '.env.local');
  if (existsSync(localEnv) && typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(localEnv); } catch {}
  }
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  throw new Error(`Invalid boolean flag: ${raw} (use 0 or 1)`);
}

function ensureSecretFile(filePath, format = 'base64url') {
  if (existsSync(filePath)) return readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  const value = format === 'hex'
    ? randomBytes(32).toString('hex')
    : randomBytes(32).toString('base64url');
  try {
    writeFileSync(filePath, value + '\n', { mode: 0o600, flag: 'wx' });
    return value;
  } catch (err) {
    if (err.code === 'EEXIST') return readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    throw err;
  }
}

function collectJsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, out);
    else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function bindShutdown(stopFn) {
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void Promise.resolve(stopFn()).catch(err => {
      console.error('Shutdown error: ' + err.message);
      process.exitCode = 1;
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, shutdown);
}

export async function startFullStack(env = process.env) {
  const wbPort = Number(env.WORKBENCH_PORT === undefined || env.WORKBENCH_PORT === '' ? 38781 : env.WORKBENCH_PORT);
  const gwPort = Number(env.GATEWAY_PORT ?? env.BRIDGE_PORT ?? 38782);
  if (!Number.isInteger(wbPort) || wbPort < 0 || wbPort > 65535) throw new Error('WORKBENCH_PORT must be 0–65535.');
  if (!Number.isInteger(gwPort) || gwPort < 0 || gwPort > 65535) throw new Error('GATEWAY_PORT / BRIDGE_PORT must be 0–65535.');

  const stateDir = stateDirectory(undefined, env);
  mkdirSync(stateDir, { recursive: true });

  const workbenchTokenFile = env.WORKBENCH_TOKEN_FILE ? resolve(env.WORKBENCH_TOKEN_FILE) : join(stateDir, 'api-token');
  const bridgeTokenFile = env.BRIDGE_TOKEN_FILE ? resolve(env.BRIDGE_TOKEN_FILE) : join(stateDir, 'bridge.token');
  ensureSecretFile(bridgeTokenFile, 'base64url');

  const strictOperator = parseBool(env.WORKBENCH_STRICT_OPERATOR, Boolean(env.WORKBENCH_APPROVAL_KEY_SHA256?.trim()));
  let operatorDigest = env.WORKBENCH_APPROVAL_KEY_SHA256?.trim() || undefined;
  let approvalKeyFile = null;
  if (strictOperator && !operatorDigest) {
    approvalKeyFile = join(stateDir, 'approval.key');
    const key = ensureSecretFile(approvalKeyFile, 'hex');
    operatorDigest = createHash('sha256').update(key).digest('hex');
  }

  const trustMode = env.WORKBENCH_TRUST_MODE?.trim();
  const manualApproval = operatorDigest
    ? true
    : (trustMode === 'full' && env.WORKBENCH_APPROVAL_MODE !== 'manual' ? false : true);

  const enableNtfy = parseBool(env.NTFY_ENABLE, true);
  const ntfyTopic = (env.NTFY_TOPIC || 'workbench').trim() || 'workbench';
  const ntfyTokenFile = env.WORKBENCH_NTFY_TOKEN_FILE
    ? resolve(env.WORKBENCH_NTFY_TOKEN_FILE)
    : join(stateDir, 'ntfy.token');
  if (enableNtfy) ensureNtfyToken(ntfyTokenFile);

  const publicBaseUrl = (env.WORKBENCH_PUBLIC_BASE_URL || '').trim();
  const allowedHosts = env.GATEWAY_ALLOWED_HOSTS ?? env.BRIDGE_ALLOWED_HOSTS ?? '';

  // Bind the daemon first for its actual upstream port. Deliver recovery events once ntfy is listening.
  const pushEnv = { ...env };
  const { createWorkbenchServer } = await import('./server.mjs');
  const workbench = createWorkbenchServer({
    stateDir,
    cwd: env.WORKBENCH_CWD || process.cwd(),
    projectRoots: env.WORKBENCH_PROJECT_ROOTS,
    bind: env.WORKBENCH_BIND || '127.0.0.1',
    port: wbPort,
    token: env.WORKBENCH_TOKEN,
    tokenFile: workbenchTokenFile,
    operatorDigest,
    manualApproval,
    publicBaseUrl,
    pushEnv,
    archivedFeatures: env.WORKBENCH_ARCHIVED_FEATURES === '1',
    deferStartupNotifications: true,
  });

  let gateway;
  try {
    const workbenchUrl = await workbench.start();
    gateway = await startStandaloneGateway({
      host: env.GATEWAY_BIND || '127.0.0.1',
      port: gwPort,
      workbenchBaseUrl: workbenchUrl,
      workbenchTokenFile,
      bridgeTokenFile,
      stateDir,
      publicBaseUrl,
      allowedHosts,
      enableNtfy,
      enableTickets: !strictOperator,
      ntfyTokenFile,
      ntfyTopic,
      env,
    });
    // Wire Workbench's built-in private ntfy URL automatically if user did not specify an external one
    if (enableNtfy && !pushEnv.WORKBENCH_NTFY_URL && gateway.ntfyUrl) {
      pushEnv.WORKBENCH_NTFY_URL = gateway.ntfyUrl;
      pushEnv.WORKBENCH_NTFY_TOKEN_FILE = gateway.ntfyTokenFile;
    pushEnv.WORKBENCH_NTFY_REQUIRE_RECEIPT = '1';
      delete pushEnv.WORKBENCH_NTFY_TOKEN;
    }
    workbench.workbench.deliverStartupNotifications();
    return {
      stateDir,
      workbenchUrl,
      gatewayOrigin: gateway.origin,
      mcpUrl: gateway.mcpUrl,
      ntfyUrl: gateway.ntfyUrl,
      workbenchTokenFile,
      bridgeTokenFile,
      ntfyTokenFile: gateway.ntfyTokenFile,
      approvalKeyFile,
      oauthIssuer: gateway.oauthIssuer,
      oauthOwnerKeyFile: gateway.oauthOwnerKeyFile,
      strictOperator,
      manualApproval,
      publicBaseUrl,
      allowedHosts: gateway.allowedHosts,
      async stop() {
        try { await workbench.stop(); }
        finally { await gateway.close(); }
      },
    };
  } catch (err) {
    await gateway?.close().catch(() => {});
    await workbench.stop().catch(() => {});
    throw err;
  }
}

export async function runSmoke() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-full-smoke-'));
  const workDir = join(dir, 'workspace');
  const home = join(dir, 'home');
  try {
    mkdirSync(workDir);
    mkdirSync(home);
    // The daemon, adapters and gateway also read process.env directly. Start them
    // in a clean process so both configuration and runtime discovery stay isolated.
    const systemEnv = process.platform === 'win32'
      ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
      : {};
    const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'smoke.mjs')], {
      cwd: workDir,
      windowsHide: true,
      timeout: 30_000,
      env: {
        ...systemEnv,
        PATH: '', HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TMP: dir, TEMP: dir, TMPDIR: dir,
        WORKBENCH_DATA: join(dir, 'state'),
        WORKBENCH_PORT: '0',
        GATEWAY_PORT: '0',
        WORKBENCH_DISABLE_WARMUP: '1',
        WORKBENCH_DISABLE_PUSH: '1',
      },
    });
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message, { cause: error });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function runDoctor() {
  const probeCmd = (cmd, arg = '--version') => {
    const res = process.platform === 'win32'
      ? spawnSync(`${cmd} ${arg}`, { encoding: 'utf8', timeout: 3000, shell: true })
      : spawnSync(cmd, [arg], { encoding: 'utf8', timeout: 3000 });
    if (res.error || res.status !== 0) return null;
    return (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'ok';
  };
  const stateDir = stateDirectory();
  const previewHtml = join(repoRoot, 'src', 'gateway', 'preview-app.html');
  const pythonCmd = probeCmd('python3') ? 'python3' : (probeCmd('python') ? 'python' : null);
  let docLibs = [];
  if (pythonCmd) {
    const pyScript = 'import importlib.util; print(",".join(m for m in ["pypdf","docx","openpyxl","pptx"] if importlib.util.find_spec(m)))';
    const pyCheck = spawnSync(pythonCmd, ['-c', pyScript], { encoding: 'utf8', timeout: 3000 });
    if (pyCheck.status === 0 && pyCheck.stdout.trim()) docLibs = pyCheck.stdout.trim().split(',');
  }
  const agents = [
    ['codex', probeCmd('codex')],
    ['agy', probeCmd('agy')],
    ['dsh', probeCmd('dsh')],
  ];
  console.log('ArvoBridge Doctor');
  console.log('----------------------------');
  console.log(`Node.js:      ${process.version} (required >=24)`);
  console.log(`State dir:    ${stateDir} (${existsSync(stateDir) ? 'exists' : 'will be created on start'})`);
  console.log(`Preview UI:   ${existsSync(previewHtml) ? 'ready' : 'MISSING (src/gateway/preview-app.html)'}`);
  console.log(`Local CLIs:   ${agents.map(([id, ver]) => `${id}=${ver ? 'found' : 'not found'}`).join(', ')}`);
  console.log(`Doc extract:  ${pythonCmd ? `${pythonCmd} [${docLibs.length ? docLibs.join(', ') : 'no optional PDF/Office libs installed'}]` : 'python not found (optional)'}`);
  if (!agents.some(([, ver]) => Boolean(ver))) {
    console.log('\nTip: Install at least one CLI agent (e.g. codex or agy) or configure custom ACP agents.');
  }
  console.log('\nNext step: run `npm run smoke` for a zero-side-effect full-stack test, or `npm start` to launch.');
}

function printHelp() {
  console.log([
    'Usage: arvobridge <command>',
    '',
    'Commands:',
    '  start              Start full stack: Workbench + Gateway (9 MCP tools + MCP Apps preview + private ntfy + /a/ & /f/ tickets) [default]',
    '  smoke              Run isolated zero-side-effect full-stack self-check on temp ports',
    '  doctor             Check Node.js, local Agent CLIs, optional document extractors, and state directory',
    '  check              Syntax-check all JS/MJS files',
    '  workbench          Start standalone Workbench HTTP daemon only',
    '  gateway            Start standalone Edge Gateway (MCP + ntfy + ticket proxy) only',
    '  approval-key       Generate a 64-hex local operator key and SHA-256 digest',
    '  restart-when-idle  [Windows] Restart the separately managed HTTP daemon when idle',
    '  status | stop      [Windows] Query or stop the separately managed HTTP daemon',
  ].join('\n'));
}

async function runCli() {
  const command = process.argv[2] || 'start';
  if (command !== 'smoke') loadLocalEnv();
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isInteger(major) || major < 24) {
    throw new Error(`Node.js >= 24 is required (current: ${process.version}).`);
  }

  if (['help', '--help', '-h'].includes(command)) {
    printHelp();
    return;
  }

  if (command === 'check') {
    const files = [
      ...collectJsFiles(join(repoRoot, 'src')),
      ...collectJsFiles(join(repoRoot, 'adapters')),
      ...collectJsFiles(join(repoRoot, 'scripts')),
      ...collectJsFiles(join(repoRoot, 'test')),
    ];
    for (const file of files) {
      const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    console.log(`Syntax check passed (${files.length} files).`);
    return;
  }

  if (command === 'doctor') {
    runDoctor();
    return;
  }

  if (command === 'smoke') {
    const res = await runSmoke();
    console.log(`Full-stack smoke passed: auth(401), host(403), instructions(ok), tools(${res.tools.length}), preview-ui(ok), overview(ok), dry_run(valid), todos(ok), ntfy(401/200), ticket-proxy(410).`);
    console.log('Isolated runtime agent discovery: ' + res.agents.map(a => `${a.id}=${a.installed ? 'installed' : 'not found'}`).join(', '));
    return;
  }

  if (command === 'approval-key') {
    const key = randomBytes(32).toString('hex');
    const digest = createHash('sha256').update(key).digest('hex');
    console.log('Operator key (keep private; enter only in /approvals UI):');
    console.log(key);
    console.log('\nAdd to .env.local to enforce strict local-only /approvals mode:');
    console.log('WORKBENCH_STRICT_OPERATOR=1');
    console.log('WORKBENCH_APPROVAL_KEY_SHA256=' + digest);
    return;
  }

  if (['restart-when-idle', 'status', 'stop'].includes(command)) {
    if (process.platform !== 'win32') {
      throw new Error(`Command "${command}" uses the Windows daemon controller. On macOS/Linux use systemd/launchd or SIGTERM.`);
    }
    const res = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'windows-control.mjs'), ...process.argv.slice(2)], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }

  if (command === 'workbench') {
    const { createWorkbenchServer } = await import('./server.mjs');
    const app = createWorkbenchServer();
    const url = await app.start();
    console.log('ArvoBridge listening at ' + url);
    bindShutdown(() => app.stop());
    return;
  }

  if (command === 'gateway') {
    const stateDir = stateDirectory();
    const gw = await startStandaloneGateway({
      host: process.env.GATEWAY_BIND || '127.0.0.1',
      port: Number(process.env.GATEWAY_PORT ?? process.env.BRIDGE_PORT ?? 38782),
      workbenchBaseUrl: process.env.WORKBENCH_BASE_URL || 'http://127.0.0.1:38781',
      workbenchTokenFile: process.env.WORKBENCH_TOKEN_FILE || join(stateDir, 'api-token'),
      bridgeTokenFile: process.env.BRIDGE_TOKEN_FILE || join(stateDir, 'bridge.token'),
      stateDir,
      publicBaseUrl: process.env.WORKBENCH_PUBLIC_BASE_URL || '',
      allowedHosts: process.env.GATEWAY_ALLOWED_HOSTS ?? process.env.BRIDGE_ALLOWED_HOSTS ?? '',
      enableNtfy: parseBool(process.env.NTFY_ENABLE, true),
      enableTickets: !parseBool(process.env.WORKBENCH_STRICT_OPERATOR, false),
      ntfyTokenFile: process.env.WORKBENCH_NTFY_TOKEN_FILE || join(stateDir, 'ntfy.token'),
      ntfyTopic: process.env.NTFY_TOPIC || 'workbench',
    });
    console.log('Gateway MCP:  ' + gw.mcpUrl);
    if (gw.oauthIssuer) console.log('OAuth issuer: ' + gw.oauthIssuer);
    if (gw.oauthOwnerKeyFile) console.log('OAuth owner key file: ' + gw.oauthOwnerKeyFile);
    if (gw.ntfyUrl) console.log('Private ntfy: ' + gw.ntfyUrl);
    bindShutdown(() => gw.close());
    return;
  }

  if (command === 'start') {
    const stack = await startFullStack();
    console.log('Workbench API:   ' + stack.workbenchUrl);
    console.log('Gateway MCP:     ' + stack.mcpUrl);
    if (stack.ntfyUrl) console.log('Private ntfy:    ' + stack.ntfyUrl);
    console.log('State dir:       ' + stack.stateDir);
    console.log('Bridge token:    ' + stack.bridgeTokenFile);
    if (stack.ntfyTokenFile) console.log('ntfy token:      ' + stack.ntfyTokenFile);
    if (stack.approvalKeyFile) console.log('Approval key:    ' + stack.approvalKeyFile);
    if (stack.oauthIssuer) console.log('OAuth issuer:    ' + stack.oauthIssuer);
    if (stack.oauthOwnerKeyFile) console.log('OAuth owner key file: ' + stack.oauthOwnerKeyFile);
    console.log('Approval mode:   ' + (stack.strictOperator
      ? `STRICT LOCAL-ONLY (${stack.workbenchUrl}/approvals)`
      : (stack.manualApproval ? 'MANUAL (mobile /a/<token> + MCP approve)' : 'FULL TRUST [WORKBENCH_TRUST_MODE=full]')));
    if (stack.publicBaseUrl) console.log('Public base URL: ' + stack.publicBaseUrl);
    if (stack.allowedHosts.length) console.log('Allowed hosts:   ' + stack.allowedHosts.join(', '));
    console.log('Status:          READY (Ctrl+C to stop)');
    bindShutdown(() => stack.stop());
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch(err => {
    console.error('Startup failed: ' + err.message);
    process.exitCode = 1;
  });
}
