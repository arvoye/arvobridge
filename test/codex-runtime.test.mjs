import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { findCodex } from '../src/codex-runtime.mjs';
import { Rpc } from '../src/rpc.mjs';

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'wb-codex-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function executableFixture(path, mode = 0o700) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '', { mode });
  return path;
}

test('Codex discovery orders explicit override, Windows PATH shims and desktop executables', t => {
  const home = sandbox(t);
  const local = join(home, 'Local');
  const programFiles = join(home, 'Program Files');
  const path = join(home, 'CLI');
  const override = executableFixture(join(home, 'Custom CLI', 'custom.exe'));
  const shim = executableFixture(join(path, 'codex.cmd'));
  const cache = executableFixture(join(local, 'OpenAI', 'Codex', 'bin', 'cached', 'codex.exe'));
  const settings = { platform: 'win32', home, env: { WORKBENCH_CODEX_BIN: override, Path: path,
    LOCALAPPDATA: local, ProgramFiles: programFiles } };
  assert.equal(findCodex(settings).command, override);
  settings.env.WORKBENCH_CODEX_BIN = join(home, 'absent.exe');
  assert.equal(findCodex(settings).command, shim);
  rmSync(shim);
  assert.equal(findCodex(settings).command, cache);

  rmSync(cache);
  const packaged = version => executableFixture(join(programFiles, 'WindowsApps', 'OpenAI.Codex_' + version + '_x64__example',
    'app', 'resources', 'codex.exe'));
  const old = packaged('26.9.0.0');
  const current = packaged('26.10.0.0');
  assert.equal(findCodex(settings).command, current);
  rmSync(current);
  rmSync(old);
  assert.match(findCodex(settings).diagnostic, /WORKBENCH_CODEX_BIN.*WindowsApps.*npm install -g @openai\/codex/);
});

test('Codex discovery falls back to a macOS desktop bundle and skips directories and non-executable PATH files', t => {
  const home = sandbox(t);
  const path = join(home, 'cli');
  mkdirSync(join(path, 'codex'), { recursive: true });
  const desktop = executableFixture(join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'));
  const settings = { platform: 'darwin', home, env: { PATH: path, WORKBENCH_CODEX_BIN: '~/missing/codex' } };
  assert.equal(findCodex(settings).command, desktop);
  if (process.platform !== 'win32') {
    const denied = executableFixture(join(home, 'denied', 'codex'), 0o600);
    settings.env.PATH = dirname(denied);
    assert.equal(findCodex(settings).command, desktop);
  }
});

test('Codex failed spawn returns actionable diagnostics and preserves them for later initialize calls', async t => {
  const cwd = sandbox(t);
  const rpc = new Rpc({ protocol: 'codex', command: join(cwd, 'missing.exe'), args: ['app-server'] }, cwd);
  t.after(() => rpc.close());
  await assert.rejects(rpc.call('initialize', {}), {
    code: 'CODEX_START_FAILED', message: /Codex App Server.*WORKBENCH_CODEX_BIN/,
  });
  await assert.rejects(rpc.call('initialize', {}), { code: 'CODEX_START_FAILED' });
});

test('Codex reports a desktop lock when the App Server exits with a storage lock error', async t => {
  const cwd = sandbox(t);
  const rpc = new Rpc({ protocol: 'codex', command: process.execPath,
    args: ['-e', 'console.error("database table is locked"); process.exitCode = 1; process.stdin.destroy();'] }, cwd);
  t.after(() => rpc.close());
  await assert.rejects(rpc.call('initialize', {}), { code: 'CODEX_LOCKED', message: /Codex 桌面端/ });
});

test('Codex discovery automatically finds newest VS Code / editor extension bundled binary without manual PATH shim', t => {
  const home = sandbox(t);
  const oldExt = executableFixture(join(home, '.vscode', 'extensions', 'openai.chatgpt-26.513.21555-win32-x64', 'bin', 'windows-x86_64', 'codex.exe'));
  const newExt = executableFixture(join(home, '.vscode', 'extensions', 'openai.chatgpt-26.1201.41126-win32-x64', 'bin', 'windows-x86_64', 'codex.exe'));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{}');

  const res = findCodex({ platform: 'win32', home, env: { Path: join(home, 'empty-path'), LOCALAPPDATA: join(home, 'Local') } });
  assert.equal(res.command, newExt);
  assert.equal(res.source, 'vscode_extension');
  assert.equal(res.auth_detected, true);
  assert.equal(res.candidates_count, 2);

  rmSync(newExt);
  const fallback = findCodex({ platform: 'win32', home, env: { Path: join(home, 'empty-path'), LOCALAPPDATA: join(home, 'Local') } });
  assert.equal(fallback.command, oldExt);
  assert.equal(fallback.source, 'vscode_extension');
});
