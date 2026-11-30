/**
 * 插件 UI 扩展的前端渲染（v1.18.0）。
 *
 * 服务端 `/api/cpl/ui` 下发两类东西：
 *   - panel：{ slot, html, css }            直接插进插槽
 *   - settingItem：{ key, type, section, ... } 由宿主渲染成真正的控件，值写回插件 config
 *
 * 插件是用户主动安装的代码，等同扩展权限，所以 panel 的 html 按原样插入；
 * 但只允许白名单插槽，且单个片段大小在服务端已限制。
 */

const EXT_CACHE = { at: 0, list: [] };
const CSS_DONE = new Set();

function el(tag, attrs = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
  }
  for (const k of [].concat(kids)) if (k) n.append(k);
  return n;
}

export async function loadPluginUi(force = false) {
  if (!force && Date.now() - EXT_CACHE.at < 15000) return EXT_CACHE.list;
  try {
    const r = await fetch('/api/cpl/ui');
    const j = await r.json();
    EXT_CACHE.list = Array.isArray(j.extensions) ? j.extensions : [];
    EXT_CACHE.at = Date.now();
  } catch {
    EXT_CACHE.list = [];
  }
  return EXT_CACHE.list;
}

function panelList(slot) {
  return EXT_CACHE.list.filter((x) => x.kind === 'panel' && x.slot === slot);
}
function itemList(section) {
  return EXT_CACHE.list.filter((x) => x.kind === 'settingItem' && x.section === section);
}

/** 插槽里的 HTML 片段 */
export function panelNodes(slot) {
  const out = [];
  for (const p of panelList(slot)) {
    const key = p.plugin + ':' + (p.id || '');
    if (p.css && !CSS_DONE.has(key)) {
      CSS_DONE.add(key);
      const st = document.createElement('style');
      st.setAttribute('data-plugin-css', key);
      st.textContent = p.css;
      document.head.append(st);
    }
    const wrap = el('div', { class: 'plugin-panel', 'data-plugin': p.plugin, 'data-panel': p.id || '' });
    wrap.innerHTML = p.html;   // 插件即扩展，等同安装权限
    out.push(wrap);
  }
  return out;
}

async function pushValue(plugin, key, value) {
  try {
    await fetch('/api/cpl/ui/value', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugin, key, value }),
    });
  } catch { /* 忽略：下次改值会再写 */ }
}

async function runAction(plugin, key, btn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '执行中…';
  try {
    const r = await fetch('/api/cpl/ui/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugin, key }),
    });
    const j = await r.json();
    btn.textContent = j.ok ? '完成' : ('失败：' + (j.error || '未知错误'));
  } catch (e) {
    btn.textContent = '失败：' + e.message;
  }
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1500);
}

function currentValue(plugin, item) {
  const p = (globalThis.__CPL_PLUGIN_CONFIG__ || {})[plugin];
  if (p && Object.prototype.hasOwnProperty.call(p, item.key)) return p[item.key];
  return item.default;
}

/** 设置分区里的插件控件 */
export function settingItemNodes(section) {
  const items = itemList(section);
  if (!items.length) return [];
  const box = el('div', { class: 'plugin-items' });
  for (const it of items) {
    const id = `pi-${it.plugin}-${it.key}`.replace(/[^\w-]/g, '-');
    let control;
    if (it.type === 'button') {
      control = el('button', { class: 'btn sm', type: 'button', text: it.label, onclick: (e) => runAction(it.plugin, it.key, e.currentTarget) });
    } else if (it.type === 'switch') {
      control = el('input', { type: 'checkbox', id });
      control.checked = Boolean(currentValue(it.plugin, it));
      control.addEventListener('change', () => pushValue(it.plugin, it.key, control.checked));
    } else if (it.type === 'select') {
      control = el('select', { id });
      for (const o of it.options || []) {
        const opt = el('option', { value: o.value, text: o.label });
        if (String(currentValue(it.plugin, it)) === String(o.value)) opt.selected = true;
        control.append(opt);
      }
      control.addEventListener('change', () => pushValue(it.plugin, it.key, control.value));
    } else if (it.type === 'textarea') {
      control = el('textarea', { id, rows: 3 });
      control.value = currentValue(it.plugin, it) ?? '';
      control.addEventListener('change', () => pushValue(it.plugin, it.key, control.value));
    } else {
      control = el('input', { id, type: it.type === 'number' ? 'number' : (it.type === 'color' ? 'color' : 'text') });
      if (it.type === 'number') {
        if (it.min !== undefined) control.min = it.min;
        if (it.max !== undefined) control.max = it.max;
        if (it.step !== undefined) control.step = it.step;
      }
      control.value = currentValue(it.plugin, it) ?? '';
      control.addEventListener('change', () => {
        pushValue(it.plugin, it.key, it.type === 'number' ? Number(control.value) : control.value);
      });
    }
    const row = el('div', { class: 'field plugin-field' }, [
      it.type === 'button' ? null : el('label', { for: id, text: it.label }),
      control,
      it.hint ? el('div', { class: 'help', text: it.hint }) : null,
    ]);
    box.append(row);
  }
  return [el('div', { class: 'section' }, [el('h3', { text: '插件' }), box])];
}

/** 让控件能读到插件当前配置（设置页打开时调一次） */
export async function primePluginConfig() {
  try {
    const r = await fetch('/api/cpl/plugins');
    const j = await r.json();
    const map = {};
    for (const p of j.plugins || []) map[p.id] = p.config || {};
    globalThis.__CPL_PLUGIN_CONFIG__ = map;
  } catch { /* 读不到就用默认值渲染 */ }
}
