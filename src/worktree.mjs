import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { canonicalPathForCreate } from './paths.mjs';

/**
 * Fair Reader-Writer lock per canonical workspace + strict FIFO per session.
 * - Same sessionId ALWAYS serializes strictly (protects native session DB / rollout write locks).
 * - Multiple 'read' tasks (read_only / plan / web) on different sessions in the same workspace run concurrently.
 * - Any 'write' task acquires exclusive workspace access and blocks subsequent readers/writers until done (no writer starvation).
 */
export class WorkspaceLockManager {
  #workspaces = new Map();
  #sessions = new Map();
  #allPending = new Set();

  #wsState(workspace) {
    let state = this.#workspaces.get(workspace);
    if (!state) {
      state = { readers: 0, writer: false, queue: [] };
      this.#workspaces.set(workspace, state);
    }
    return state;
  }

  hasContention(workspace, mode = 'write') {
    const state = this.#workspaces.get(workspace);
    if (!state) return false;
    if (mode === 'read') return state.writer || state.queue.some(item => item.mode === 'write');
    return state.writer || state.readers > 0 || state.queue.length > 0;
  }

  hasActive(workspace) {
    const state = this.#workspaces.get(workspace);
    if (!state) return false;
    return state.writer || state.readers > 0 || state.queue.length > 0;
  }

  #drain(workspace) {
    const state = this.#workspaces.get(workspace);
    if (!state) return;
    while (state.queue.length) {
      const head = state.queue[0];
      if (head.mode === 'read') {
        if (state.writer) break;
        state.queue.shift();
        state.readers++;
        head.grant();
      } else {
        if (state.writer || state.readers > 0) break;
        state.queue.shift();
        state.writer = true;
        head.grant();
        break;
      }
    }
    if (!state.writer && state.readers === 0 && state.queue.length === 0) {
      this.#workspaces.delete(workspace);
    }
  }

  #acquireWorkspace(workspace, mode) {
    const state = this.#wsState(workspace);
    return new Promise(resolve => {
      const grant = () => resolve(() => {
        if (mode === 'read') state.readers = Math.max(0, state.readers - 1);
        else state.writer = false;
        this.#drain(workspace);
      });
      if (mode === 'read' && !state.writer && state.queue.length === 0) {
        state.readers++;
        grant();
      } else if (mode === 'write' && !state.writer && state.readers === 0 && state.queue.length === 0) {
        state.writer = true;
        grant();
      } else {
        state.queue.push({ mode, grant });
      }
    });
  }

  schedule({ workspace, sessionId, mode = 'write' }, action) {
    const runWithWsLock = async () => {
      await new Promise(resolve => setImmediate(resolve));
      const release = await this.#acquireWorkspace(workspace, mode);
      try { return await action(); }
      finally { release(); }
    };

    let taskPromise;
    if (sessionId) {
      const priorSession = this.#sessions.get(sessionId) ?? Promise.resolve();
      taskPromise = priorSession.then(runWithWsLock);
      const tail = taskPromise.then(() => {}, () => {});
      this.#sessions.set(sessionId, tail);
      void tail.then(() => {
        if (this.#sessions.get(sessionId) === tail) this.#sessions.delete(sessionId);
      });
    } else {
      taskPromise = runWithWsLock();
    }

    const settled = taskPromise.then(() => {}, () => {});
    this.#allPending.add(settled);
    void settled.then(() => this.#allPending.delete(settled));
    return taskPromise;
  }

  async drainAll() {
    await Promise.allSettled([...this.#allPending]);
  }
}

function sanitizeLabel(raw) {
  const s = typeof raw === 'string' ? raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) : '';
  return s || 'task';
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function createIsolatedWorktree(repoCwd, label = 'task', { baseRoot, validatePath } = {}) {
  let topLevel;
  try {
    topLevel = runGit(repoCwd, ['rev-parse', '--show-toplevel']);
  } catch {
    throw Object.assign(new Error('目标目录不是 Git 仓库，无法创建隔离 worktree'), { code: 'NOT_A_GIT_REPO', status: 400 });
  }
  const realRepo = realpathSync.native(topLevel);
  const baseCommit = runGit(realRepo, ['rev-parse', '--short', 'HEAD']);
  const rootDir = baseRoot || join(dirname(realRepo), '.workbench-worktrees');
  if (validatePath) {
    validatePath(realRepo);
    validatePath(canonicalPathForCreate(rootDir));
  }
  mkdirSync(rootDir, { recursive: true });
  const slug = `${basename(realRepo)}-${sanitizeLabel(label)}-${randomBytes(3).toString('hex')}`;
  const worktreePath = join(rootDir, slug);
  try {
    runGit(realRepo, ['worktree', 'add', '--detach', worktreePath, 'HEAD']);
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim().slice(0, 240) : (err?.message || 'git worktree add failed');
    throw Object.assign(new Error('创建隔离 worktree 失败：' + detail), { code: 'WORKTREE_CREATE_FAILED', status: 500 });
  }
  return {
    repo_root: realRepo,
    worktree_path: realpathSync.native(worktreePath),
    base_commit: baseCommit,
  };
}

export function removeIsolatedWorktree(repoCwd, worktreePath, { force = false } = {}) {
  if (!worktreePath || !existsSync(worktreePath)) return { removed: false, reason: 'not_found' };
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath];
  try {
    runGit(repoCwd, args);
    return { removed: true };
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim().slice(0, 240) : (err?.message || 'git worktree remove failed');
    return { removed: false, reason: detail };
  }
}
