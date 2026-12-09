const visible = selector => selector.filter({ visible: true });

export const GEMINI_TOOL_MODES = {
  deep_research: { icon: 'deep_research', name: 'Deep Research', submenu: true },
  canvas: { icon: 'canvas', name: 'Canvas', submenu: false },
  image_create: { icon: 'image_create', name: '制作图片', submenu: false },
  search: { icon: 'search', name: '在 Google 上搜索', submenu: false },
  guided_learning: { icon: 'guided_learning', name: '学习辅导', submenu: true },
};

export const CHATGPT_TOOL_MODES = {
  temporary: { name: '临时聊天' },
};

export function supportedWebModes(provider) {
  if (provider === 'gemini') return Object.keys(GEMINI_TOOL_MODES);
  if (provider === 'chatgpt') return Object.keys(CHATGPT_TOOL_MODES);
  return [];
}

export function webModeLabel(provider, mode) {
  if (provider === 'gemini') return GEMINI_TOOL_MODES[mode]?.name || mode;
  if (provider === 'chatgpt') return CHATGPT_TOOL_MODES[mode]?.name || mode;
  return mode;
}

function optionId(provider, label) {
  if (provider !== 'gemini') return label;
  if (/^(自动|auto)$/i.test(label)) return 'auto';
  return label.replace(/^\d+(?:\.\d+)?\s+/, '');
}

function failure(message, code = 'WEB_MODEL') {
  return Object.assign(new Error(message), { code });
}

async function modeRows(page, provider) {
  return visible(page.locator('[role="menuitemradio"]')).evaluateAll((nodes, provider) => nodes.map(node => {
    const labels = node.innerText.trim().split(/\n+/).map(x => x.trim()).filter(Boolean);
    const label = provider === 'gemini' ? labels.find(x => /^\d+(?:\.\d+)?\s+/.test(x)) ?? labels[0] : labels[0];
    return { label, name: labels.join(' · '), selected: node.getAttribute('aria-checked') === 'true',
      unavailable: node.getAttribute('aria-disabled') === 'true' || node.disabled ||
        Boolean(node.querySelector('[data-mat-icon-name="lock"]')) || node.getAttribute('data-test-id')?.includes('upsell') };
  }), provider);
}

export async function browserModels(page, provider, selector, { model, effort } = {}) {
  const picker = visible(page.locator(selector)).first();
  await picker.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (!await picker.count()) {
    if (model || effort) throw failure('网页暂未提供所选模型或强度的选择器。');
    return { options: [], efforts: [] };
  }
  const menuRows = visible(page.locator('[role="menuitemradio"]'));
  const open = async () => {
    if (!await menuRows.count()) await picker.click({ timeout: 4000 });
    await menuRows.first().waitFor({ timeout: 4000 });
  };
  await open();
  try {
    let rows = await modeRows(page, provider);
    let selected = rows.find(row => row.label && row.selected && !row.unavailable);
    if (model) {
      const index = rows.findIndex(row => row.label && !row.unavailable &&
        [optionId(provider, row.label), row.label].some(label => label.toLowerCase() === model.toLowerCase()));
      if (index === -1) throw failure('此账号当前没有可选择的该网页模型或模式。');
      if (!rows[index].selected) {
        const expected = rows[index].label;
        await menuRows.nth(index).click({ timeout: 5000 });
        const checked = menuRows.nth(index).and(page.locator('[aria-checked="true"]'));
        await Promise.race([checked.waitFor({ timeout: 4000 }), menuRows.first().waitFor({ state: 'hidden', timeout: 4000 })])
          .catch(() => { throw failure('网页未确认切换模型，本轮尚未发送。'); });
        await open();
        // Confirm with the radio selection even when the picker button only displays the effort.
        await checked.waitFor({ timeout: 4000 })
          .catch(() => { throw failure('网页未确认切换模型，本轮尚未发送。'); });
        rows = await modeRows(page, provider);
        selected = rows.find(row => row.selected && row.label === expected);
        if (!selected) throw failure('网页未确认切换模型，本轮尚未发送。');
      }
    }
    const thinking = provider === 'chatgpt' ? await chatgptEffort(page, effort) : { efforts: [] };
    if (provider === 'gemini' && effort) throw failure('Gemini 的推理档位由网页模式选择器控制。');
    return { current: selected && optionId(provider, selected.label), label: selected?.label,
      options: rows.filter(row => row.label && !row.unavailable)
        .map(row => ({ id: optionId(provider, row.label), name: row.name, selected: row.selected })), ...thinking };
  } finally {
    if (await menuRows.count()) await page.keyboard.press('Escape');
  }
}

async function chatgptEffort(page, requested) {
  const slider = visible(page.locator('[role="menuitem"] [role="slider"]'));
  if (await slider.count() !== 1) {
    if (requested) throw failure('选定的 ChatGPT 模型未提供强度控制。');
    return { efforts: [] };
  }
  const attributes = () => slider.evaluate(node => ({
      min: Number(node.getAttribute('aria-valuemin') ?? NaN), max: Number(node.getAttribute('aria-valuemax') ?? NaN),
      value: Number(node.getAttribute('aria-valuenow') ?? NaN),
  }));
  let state = await attributes();
  if (![state.min, state.max, state.value].every(Number.isInteger) || state.max < state.min || state.max - state.min > 10) {
    if (requested) throw failure('无法核对 ChatGPT 当前强度档位。');
    return { efforts: [] };
  }
  if (requested && requested !== String(state.value)) {
    const target = /^\d+$/.test(requested) ? Number(requested) : NaN;
    if (!Number.isInteger(target) || target < state.min || target > state.max) throw failure('请输入模型强度清单中的档位编号。');
    await slider.focus();
    const key = target > state.value ? 'ArrowRight' : 'ArrowLeft';
    for (let n = 0; n < Math.abs(target - state.value); n++) await page.keyboard.press(key);
    state = await attributes();
    if (state.value !== target) throw failure('网页未确认切换推理强度，本轮尚未发送。');
  }
  return { effort: String(state.value),
    efforts: Array.from({ length: state.max - state.min + 1 }, (_, i) => {
      const value = i + state.min;
      return { id: String(value), name: String(value), selected: value === state.value };
    }) };
}

export async function geminiToolMode(page, mode = 'deep_research', enable = false) {
  const spec = GEMINI_TOOL_MODES[mode];
  if (!spec) {
    if (enable) throw failure(`Gemini 网页不支持该工具模式: ${mode}`, 'WEB_MODE');
    return false;
  }
  const trigger = visible(page.getByRole('button', { name: /^(上传和工具|Upload and tools)$/i })).first();
  if (!await trigger.count()) {
    if (enable) throw failure('网页未显示 Gemini 工具菜单。', 'WEB_MODE');
    return false;
  }
  await trigger.click({ timeout: 4000 });
  const tool = visible(page.getByRole('menuitemcheckbox').filter({ has: page.locator(`[data-mat-icon-name="${spec.icon}"]`) }));
  try {
    const more = visible(page.getByRole('menuitem', { name: /^(更多工具|More tools)$/i })).first();
    if (!await tool.count() && await more.count()) await more.hover({ timeout: 3000 });
    if (!await tool.waitFor({ timeout: 1800 }).then(() => true, () => false) ||
      await tool.getAttribute('aria-disabled') === 'true' ||
      await tool.locator('[data-mat-icon-name="lock"]').count()) {
      if (enable) throw failure(`当前 Gemini 网页未提供可用的 ${spec.name}。`, 'WEB_MODE');
      return false;
    }
    if (enable && await tool.getAttribute('aria-checked') !== 'true') await tool.click({ timeout: 5000 });
    return true;
  } finally {
    for (let n = 0; n < 2 && await visible(page.getByRole('menuitemcheckbox')).count(); n++) await page.keyboard.press('Escape');
  }
}

export async function geminiResearchTool(page, enable = false) {
  return geminiToolMode(page, 'deep_research', enable);
}

export async function chatgptTemporaryMode(page, enable = false) {
  const btn = visible(page.getByRole('button', { name: /^(临时聊天|Temporary chat|打开临时聊天|Turn on temporary chat)$/i })).first();
  if (!await btn.count()) {
    if (enable) throw failure('当前 ChatGPT 页面未提供临时聊天按钮（仅新会话可用）。', 'WEB_MODE');
    return false;
  }
  if (enable) {
    const pressed = await btn.getAttribute('aria-pressed');
    if (pressed !== 'true') await btn.click({ timeout: 4000 });
  }
  return true;
}

export async function detectAvailableModes(page, provider) {
  if (provider === 'chatgpt') {
    const hasTemp = await chatgptTemporaryMode(page, false).catch(() => false);
    return hasTemp ? ['temporary'] : [];
  }
  if (provider !== 'gemini') return [];
  const trigger = visible(page.getByRole('button', { name: /^(上传和工具|Upload and tools)$/i })).first();
  if (!await trigger.count()) return [];
  await trigger.click({ timeout: 4000 }).catch(() => {});
  try {
    const more = visible(page.getByRole('menuitem', { name: /^(更多工具|More tools)$/i })).first();
    if (await more.count()) await more.hover({ timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(350);
    const available = [];
    for (const [mode, spec] of Object.entries(GEMINI_TOOL_MODES)) {
      const item = visible(page.getByRole('menuitemcheckbox').filter({ has: page.locator(`[data-mat-icon-name="${spec.icon}"]`) }));
      if (await item.count() && await item.first().getAttribute('aria-disabled') !== 'true' && !(await item.first().locator('[data-mat-icon-name="lock"]').count())) {
        available.push(mode);
      }
    }
    return available;
  } finally {
    for (let n = 0; n < 2 && await visible(page.getByRole('menuitemcheckbox')).count(); n++) await page.keyboard.press('Escape');
  }
}
