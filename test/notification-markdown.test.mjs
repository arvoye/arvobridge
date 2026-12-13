import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderNotificationDetailHtml } from '../src/approval-tickets.mjs';
const render = result => renderNotificationDetailHtml({ event:{type:'task.completed'}, task:{status:'completed', title:'Table fixture'}, result });
test('delivery Markdown renders a table with alignment, inline markup and escaped pipes', () => {
  const html = render(['### 验证结果','', '| 项目 | 结果 |', '| --- | ---: |', '| npm test | **125/125 通过** |', '| \x60a|b\x60 | x\\|y |','', '后续说明'].join('\n').replaceAll('\\x60','\x60'));
  assert.match(html, /<table><thead><tr><th class="align-left" scope="col">项目<\/th><th class="align-right" scope="col">结果<\/th>/);
  assert.match(html, /<td class="align-right"><strong>125\/125 通过<\/strong><\/td>/);
  assert.match(html, /<code>a\|b<\/code>/);
  assert.match(html, />x\|y<\/td>/);
  assert.match(html, /<\/table><\/div><p>后续说明<\/p>/);
});
test('table markup remains escaped and fenced or malformed examples remain text', () => {
  const html = render(['| 项目 | 结果 |','| --- | --- |','| <img src=x onerror=alert(1)> | <script>alert(1)</script> |','','\x60\x60\x60md','| A | B |','| --- | --- |','\x60\x60\x60','','a | b','--- | --- | ---'].join('\n'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal((html.match(/<table>/g)||[]).length,1);
  assert.match(html, /<pre><code>\| A \| B \|/);
  assert.match(html, /<p>a \| b<\/p>/);
});
