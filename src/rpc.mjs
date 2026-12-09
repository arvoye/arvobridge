import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { codexEnvironment, codexLockError, codexStartupError } from './codex-runtime.mjs';
import { quotaChildEnvironment } from './quotas.mjs';

export function spawnLocal(command, args, options) {
  // Only locally configured commands and arguments go through cmd.exe. Prompt text uses stdin.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const values = [command, ...args];
    if (values.some(s => /["%!\r\n^]/.test(s))) throw new Error('Use an executable or a simple Windows launcher path');
    const line = '"' + values.map(s => '"' + s + '"').join(' ') + '"';
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line],
      { ...options, windowsVerbatimArguments: true, windowsHide: true });
  }
  return spawn(command, args, { ...options, windowsHide: true });
}

export class Rpc extends EventEmitter {
  #pending = new Map();
  #requests = new Map();
  #counter = 0;
  #disconnectError;
  #initialized = false;

  constructor(spec, cwd, onRequest, { extraArgs = [], stripArgs = [], extraEnv = {} } = {}) {
    super();
    this.#onRequest = onRequest;
    this.codex = spec.protocol === 'codex';
    const baseEnv = this.codex ? codexEnvironment() : process.env;
    const env = quotaChildEnvironment({ ...baseEnv, ...extraEnv });
    const args = [...(spec.args || []).filter(arg => !stripArgs.includes(arg)), ...extraArgs];
    try { this.child = spawnLocal(spec.command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { throw this.codex ? codexStartupError() : error; }
    this.exited = new Promise(resolve => this.child.once('close', resolve));
    let stderr = '';
    if (this.codex) {
      this.child.stderr.setEncoding('utf8');
      this.child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    } else this.child.stderr.resume();
    this.child.on('error', error => this.#disconnect(this.codex ? codexStartupError() : error));
    this.child.stdin.on('error', () => { if (!this.codex) this.close(); });
    this.child.on('close', code => this.#disconnect(
      (this.codex && (codexLockError(stderr) || (!this.#initialized && codexStartupError()))) ||
      new Error('Agent disconnected (' + code + ')')));
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => this.#receive(line));
  }

  #onRequest;

  get closed() { return Boolean(this.#disconnectError); }

  send(frame) {
    if (this.#disconnectError) throw this.#disconnectError;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  #paused = 0;

  pauseTimers() {
    this.#paused++;
    if (this.#paused !== 1) return;
    const now = Date.now();
    for (const item of this.#pending.values()) {
      if (!item.timer) continue;
      clearTimeout(item.timer);
      item.timer = undefined;
      item.remaining = Math.max(1000, item.deadline - now);
    }
  }

  resumeTimers() {
    if (this.#paused <= 0) return;
    this.#paused--;
    if (this.#paused !== 0 || this.closed) return;
    const now = Date.now();
    for (const [id, item] of this.#pending) {
      if (item.timer || item.remaining === undefined) continue;
      item.deadline = now + item.remaining;
      item.timer = setTimeout(() => {
        this.#pending.delete(id);
        this.close();
        item.reject(this.codex && item.method === 'initialize' ? codexStartupError() : new Error(item.method + ': response timeout'));
      }, item.remaining);
      item.remaining = undefined;
    }
  }

  touchCall(method, idleMs, maxDeadline) {
    if (this.#paused > 0 || this.closed) return;
    const now = Date.now();
    for (const [id, item] of this.#pending) {
      if (item.method !== method || !item.timer) continue;
      const nextDeadline = Math.min(now + idleMs, maxDeadline ?? (now + idleMs));
      if (nextDeadline <= item.deadline) continue;
      clearTimeout(item.timer);
      item.deadline = nextDeadline;
      const remaining = Math.max(1000, nextDeadline - now);
      item.timer = setTimeout(() => {
        this.#pending.delete(id);
        this.close();
        item.reject(this.codex && item.method === 'initialize' ? codexStartupError() : new Error(item.method + ': response timeout'));
      }, remaining);
    }
  }

  call(method, params, timeout = 25000) {
    return new Promise((resolve, reject) => {
      const id = ++this.#counter;
      const entry = { resolve, reject, timer: undefined, method, deadline: Date.now() + timeout, remaining: undefined };
      if (this.#paused > 0) {
        entry.remaining = timeout;
      } else {
        entry.timer = setTimeout(() => {
          this.#pending.delete(id);
          this.close();
          reject(this.codex && method === 'initialize' ? codexStartupError() : new Error(method + ': response timeout'));
        }, timeout);
      }
      this.#pending.set(id, entry);
      try { this.send({ id, method, params }); }
      catch (error) {
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  async #receive(line) {
    let data;
    try { data = JSON.parse(line); } catch { return; }
    if (!data || typeof data !== 'object') return;
    if (data.method && 'id' in data) {
      if (!['string', 'number'].includes(typeof data.id) || this.#requests.has(data.id) || this.closed) return;
      const controller = new AbortController();
      this.#requests.set(data.id, { controller, threadId: data.params?.threadId });
      try {
        const result = await this.#onRequest(data.method, data.params ?? {}, controller.signal);
        if (!controller.signal.aborted && !this.closed) this.send({ id: data.id, result });
      } catch {
        if (!controller.signal.aborted && !this.closed) this.send({ id: data.id, error: { code: -32601, message: 'Unsupported client request' } });
      } finally { this.#requests.delete(data.id); }
    } else if (data.method) {
      if (this.codex && data.method === 'serverRequest/resolved') {
        const request = this.#requests.get(data.params?.requestId);
        if (request && request.threadId === data.params?.threadId) request.controller.abort();
      }
      this.emit('notification', data.method, data.params ?? {});
    } else {
      const pending = this.#pending.get(data.id);
      if (!pending) return;
      this.#pending.delete(data.id);
      clearTimeout(pending.timer);
      if (data.error) {
        const error = (this.codex && codexLockError(data.error.message)) || new Error(data.error.message);
        pending.reject(Object.assign(error, { rpcCode: data.error.code, rpcData: data.error.data }));
      } else {
        if (pending.method === 'initialize') this.#initialized = true;
        pending.resolve(data.result);
      }
    }
  }

  #disconnect(error) {
    if (this.#disconnectError) return;
    this.#disconnectError = error;
    for (const request of this.#requests.values()) request.controller.abort();
    for (const item of this.#pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.#pending.clear();
    this.emit('disconnected', error);
  }

  close() {
    this.#disconnect(new Error('Agent connection closed'));
    if (this.stopping || !this.child.pid) return this.stopping ?? this.exited;
    const child = this.child;
    const isRunning = () => child.exitCode === null && child.signalCode === null;
    const terminate = setTimeout(() => {
      if (!isRunning()) return;
      if (process.platform !== 'win32') { child.kill('SIGKILL'); return; }
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true, env: quotaChildEnvironment() });
      killer.on('error', () => { if (isRunning()) child.kill(); });
      killer.on('exit', code => { if (code && isRunning()) child.kill(); });
      killer.unref();
    }, 1000).unref();
    let detach;
    const deadline = new Promise(resolve => {
      detach = setTimeout(() => {
        // A descendant can hold inherited stdio open after the RPC child has exited.
        this.lines.close();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve();
      }, 3000).unref();
    });
    this.stopping = Promise.race([this.exited, deadline]).finally(() => {
      clearTimeout(terminate);
      clearTimeout(detach);
    });
    child.stdin.end();
    return this.stopping;
  }
}
