import { reactive } from 'vue';
import { apiFetch, postJson } from './api';

export const state = reactive({
  ready: false,
  status: '',
  statusCls: '',
  targets: [],
  settings: {},
  types: {},
  logs: [],
  keys: [],
  health: {},
  pushPath: '',
  targetReveal: {},
  keyReveal: {},
  targetTest: {},
});

export function setMsg(s, cls = '') {
  state.status = s || '';
  state.statusCls = cls || '';
}

export function mask(s) {
  s = String(s == null ? '' : s);
  if (!s) return '';
  return s.length <= 8 ? '••••••' : s.slice(0, 4) + '••••' + s.slice(-4);
}

export function keyCfgSummary(k) {
  const parts = [];
  if (k.groups) parts.push('分组:' + k.groups);
  if (k.titleRules) parts.push('标题规则');
  if (k.msgTemplate) parts.push('正文模板');
  if (k.routeRules) parts.push('路由规则');
  return parts.length ? parts.join(' · ') : '继承全局配置';
}

export function hasSensitive(type) {
  const f = (state.types[type] || {}).fields || [];
  return f.some((x) => x.sensitive);
}

export function healthFor(id) {
  return (state.health || {})[id];
}

export async function boot() {
  setMsg('载入中...');
  try {
    const r = await apiFetch('state');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    state.targets = j.targets || [];
    state.settings = j.settings || {};
    state.types = j.types || {};
    state.logs = j.logs || [];
    state.keys = j.keys || [];
    state.health = j.health || {};
    state.pushPath = j.pushPath || '';
    state.ready = true;
    setMsg('已载入 · ' + state.targets.length + ' 个目标 / ' + (state.keys.length + 1) + ' 个密钥', 'ok');
  } catch (e) {
    if (String(e && e.message) === 'unauthorized') return;
    setMsg('载入失败：' + e.message, 'err');
  }
}

export async function saveSettings(body) {
  const r = await postJson('settings', body);
  if (r.ok) {
    Object.assign(state.settings, body);
    setMsg('设置已保存', 'ok');
    return true;
  }
  setMsg('保存失败 HTTP ' + r.status, 'err');
  return false;
}

export async function pushTargets() {
  const r = await postJson('targets', { targets: state.targets });
  if (!r.ok) setMsg('保存失败 HTTP ' + r.status, 'err');
  return r.ok;
}

export async function saveTarget(t, editingId) {
  const list = state.targets.slice();
  if (editingId) {
    const i = list.findIndex((x) => x.id === editingId);
    if (i >= 0) list[i] = t;
    else list.push(t);
  } else {
    list.push(t);
  }
  state.targets = list;
  await pushTargets();
  setMsg('已保存（凭据已加密存储）', 'ok');
}

export async function deleteTarget(id) {
  if (!confirm('确认删除这个目标？')) return;
  state.targets = state.targets.filter((x) => x.id !== id);
  await pushTargets();
  setMsg('已删除', 'ok');
}

export async function toggleTarget(id) {
  const t = state.targets.find((x) => x.id === id);
  if (!t) return;
  t.enabled = t.enabled === false;
  await pushTargets();
}

export async function testTarget(id) {
  state.targetTest[id] = { pending: true };
  try {
    const r = await postJson('test', { id });
    const j = await r.json().catch(() => ({}));
    state.targetTest[id] = j;
  } catch (e) {
    if (String(e && e.message) === 'unauthorized') return;
    state.targetTest[id] = { ok: false, detail: String((e && e.message) || e) };
  }
}

export async function saveKeys(keys) {
  const r = await postJson('keys', { keys });
  if (!r.ok) {
    setMsg('保存失败 HTTP ' + r.status, 'err');
    return false;
  }
  const j = await r.json();
  state.keys = j.keys || [];
  return true;
}

export async function reloadLogs() {
  const r = await apiFetch('state');
  if (!r.ok) return;
  const j = await r.json();
  state.logs = j.logs || [];
}

export async function clearLogs() {
  if (!confirm('清空推送记录？')) return;
  await apiFetch('logs', { method: 'DELETE' });
  await reloadLogs();
}

export async function logout() {
  try {
    await fetch('/admin/api/logout', { method: 'POST' });
  } finally {
    location.href = '/login';
  }
}
