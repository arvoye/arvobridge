import { createRequire } from 'node:module';
import { join } from 'node:path';

export const TEXT_LIMIT = 100000;
export const LEGACY_WEB_LIMIT = 10000;

const require = createRequire(import.meta.url);
export const playwrightLocation = process.env.WORKBENCH_PLAYWRIGHT || (process.env.APPDATA
  ? join(process.env.APPDATA, 'npm', 'node_modules', 'ai-browser-bridge', 'node_modules', 'playwright-core') : 'playwright-core');

function hasPlaywright() {
  try { return Boolean(require.resolve(playwrightLocation)); }
  catch { return false; }
}

export const useDirectBrowser = process.env.WORKBENCH_WEB_CDP === '1' ||
  (process.env.WORKBENCH_WEB_CDP !== '0' && !process.env.WEBASK_SCRIPT && hasPlaywright());
