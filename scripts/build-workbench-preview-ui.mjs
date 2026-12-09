import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const buildTools = new URL('.preview-build/', root);
const requireBuildTool = createRequire(new URL('package.json', buildTools));
const { build } = requireBuildTool('esbuild');

const result = await build({
  entryPoints: ['src/ui/workbench-preview/main.js'],
  absWorkingDir: fileURLToPath(root),
  nodePaths: [fileURLToPath(new URL('node_modules/', buildTools))],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
});

const js = result.outputFiles[0].text.replaceAll('</script', '<\\/script');
const css = (await readFile(new URL('src/ui/workbench-preview/styles.css', root), 'utf8'))
  .replaceAll('</style', '<\\/style');
const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>ArvoBridge Artifact Preview</title>
  <style>${css}</style>
</head>
<body>
  <div id="app"><div class="empty">正在连接预览画廊…</div></div>
  <script>${js}</script>
</body>
</html>
`;

await writeFile(new URL('src/gateway/preview-app.html', root), html, 'utf8');
