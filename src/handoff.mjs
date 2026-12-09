import { randomBytes } from 'node:crypto';
import { readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isInside, pathKey } from './paths.mjs';

const HANDOFF_PREFIX = '.workbench-handoff-';
const HANDOFF_RE = /^\.workbench-handoff-[a-z0-9_-]{4,48}\.md$/i;
const STALE_MS = 24 * 60 * 60 * 1000;

export function buildHandoffMarkdown({ sourceSessionId, sourceAgent, targetAgent, projectName, cwd, title, messages = [], changedFiles = [], sourceTaskId }) {
  const lines = [
    '# 跨 Agent 临时交接文档',
    '',
    `- **来源会话**: \`${sourceSessionId}\`${sourceAgent ? ` (${sourceAgent})` : ''}`,
    ...(sourceTaskId ? [`- **来源任务**: \`${sourceTaskId}\``] : []),
    ...(targetAgent ? [`- **目标 Agent**: \`${targetAgent}\``] : []),
    ...(projectName ? [`- **项目**: ${projectName}`] : []),
    ...(cwd ? [`- **工作目录**: \`${cwd}\``] : []),
    ...(title ? [`- **原会话标题**: ${title}`] : []),
    `- **生成时间**: ${new Date().toISOString()}`,
    '',
    '> 此文件为工作台自动生成的临时交接文档，非长期项目文档。阅读并确认上下文后可随时删除；任务完成后工作台也会自动清理。',
    '',
  ];
  if (changedFiles.length) {
    lines.push('## 来源任务已改动文件', '');
    for (const file of changedFiles.slice(0, 40)) lines.push(`- \`${file}\``);
    lines.push('');
  }
  const turns = messages.slice(-10);
  if (turns.length) {
    lines.push('## 最近上下文摘录', '');
    let budget = 16000;
    const blocks = [];
    for (let i = turns.length - 1; i >= 0 && budget > 0; i--) {
      const role = turns[i].role === 'user' ? 'User' : turns[i].role === 'assistant' ? 'Assistant' : String(turns[i].role || 'Message');
      const text = String(turns[i].text || '').trim().slice(0, 3000);
      if (!text) continue;
      const block = `### ${role}\n\n${text}\n`;
      if (block.length > budget) {
        blocks.unshift(block.slice(0, budget) + '\n…(已截断)\n');
        budget = 0;
      } else {
        blocks.unshift(block);
        budget -= block.length;
      }
    }
    lines.push(...blocks);
  }
  return lines.join('\n');
}

export function writeTempHandoffFile(cwd, payload) {
  const shortId = randomBytes(4).toString('hex');
  const relPath = `${HANDOFF_PREFIX}${shortId}.md`;
  const fullPath = join(cwd, relPath);
  const content = buildHandoffMarkdown({ ...payload, cwd });
  writeFileSync(fullPath, content, { encoding: 'utf8', mode: 0o600 });
  return { relPath, fullPath, bytes: Buffer.byteLength(content, 'utf8') };
}

export function resolveExplicitHandoffFile(cwd, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const trimmed = relPath.trim();
  const fullPath = resolve(cwd, trimmed);
  let realCwd;
  let realFile;
  try {
    realCwd = realpathSync.native(cwd);
    realFile = realpathSync.native(fullPath);
  } catch {
    return null;
  }
  if (!isInside(realCwd, realFile) || !statSync(realFile).isFile()) return null;
  const autoClean = HANDOFF_RE.test(basename(realFile));
  return { relPath: trimmed, fullPath: realFile, autoClean };
}

export function cleanupHandoffFile(fullPath, cwd) {
  if (typeof fullPath !== 'string' || !fullPath) return false;
  if (!HANDOFF_RE.test(basename(fullPath))) return false;
  try {
    if (cwd) {
      const realCwd = realpathSync.native(cwd);
      const realFile = realpathSync.native(fullPath);
      if (!isInside(realCwd, realFile) && pathKey(realCwd) !== pathKey(realFile)) return false;
    }
    unlinkSync(fullPath);
    return true;
  } catch {
    return false;
  }
}

export function sweepStaleHandoffFiles(directories = [], now = Date.now()) {
  let removed = 0;
  const seen = new Set();
  for (const dir of directories) {
    if (typeof dir !== 'string' || !dir) continue;
    const key = pathKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !HANDOFF_RE.test(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      try {
        const st = statSync(fullPath);
        if (now - st.mtimeMs >= STALE_MS) {
          unlinkSync(fullPath);
          removed++;
        }
      } catch {}
    }
  }
  return removed;
}
