<template>
  <div class="card">
    <h2>推送目标 <span class="pill">{{ state.targets.length }} 个</span></h2>
    <div>
      <div v-if="!state.targets.length" class="hint">还没有目标。点下面的「添加目标」开始配置。</div>
      <div v-for="t in state.targets" :key="t.id" class="t">
        <div class="grow">
          <b>{{ t.name || labelOf(t.type) }}</b>
          <span class="pill">{{ labelOf(t.type) }}</span>
          <span class="pill" :class="t.enabled === false ? 'err' : 'ok'">{{ t.enabled === false ? '停用' : '启用' }}</span>
          <span v-if="groupsText(t)" class="pill">分组: {{ groupsText(t) }}</span>
          <div class="meta">{{ summary(t) }}</div>
          <div v-if="healthFor(t.id)" class="meta">
            <span class="pill" :class="healthFor(t.id).lastStatus === 'ok' ? 'ok' : 'err'">{{ healthFor(t.id).lastStatus === 'ok' ? '● 最近成功' : '● 最近失败' }}</span>
            {{ formatHealth(healthFor(t.id)) }}
          </div>
          <div class="meta">
            <template v-if="state.targetTest[t.id]">
              <template v-if="state.targetTest[t.id].pending">测试中...</template>
              <template v-else>
                <span :class="state.targetTest[t.id].ok ? 'ok' : 'err'">{{ state.targetTest[t.id].ok ? '投递成功' : '失败' }}</span>
                <template v-if="state.targetTest[t.id].detail"> · {{ state.targetTest[t.id].detail }}</template>
                <template v-if="state.targetTest[t.id].preview">
                  <div class="meta">示例标题：{{ state.targetTest[t.id].preview.title }}</div>
                  <div class="meta">示例正文：{{ state.targetTest[t.id].preview.content }}</div>
                </template>
              </template>
            </template>
          </div>
        </div>
        <div class="row">
          <button class="ghost" @click="toggleReveal(t)">{{ state.targetReveal[t.id] ? '隐藏密钥' : (hasSensitive(t.type) ? '显示密钥' : '详情') }}</button>
          <button class="ghost" @click="testTarget(t.id)">测试</button>
          <button class="ghost" @click="toggleTarget(t.id)">{{ t.enabled === false ? '启用' : '停用' }}</button>
          <button class="ghost" @click="openEdit(t)">编辑</button>
          <button class="danger" @click="deleteTarget(t.id)">删除</button>
        </div>
      </div>
    </div>
    <div class="row" style="margin-top:14px">
      <button @click="openAdd">+ 添加目标</button>
      <button class="ghost" @click="testAll">全部测试</button>
      <button class="ghost" @click="exportConfig">导出配置</button>
      <button class="ghost" @click="pickFile">导入配置</button>
      <input type="file" ref="fileInput" accept="application/json,.json" style="display:none" @change="importConfig">
    </div>

    <div v-if="open" class="modal-mask" @click.self="close">
      <div class="modal">
        <div class="modal-h">{{ editing ? '编辑目标' : '添加目标' }}</div>
        <div class="modal-b">
          <div class="grid">
            <label>名称</label><input v-model="form.name" placeholder="例如：我的企微群">
            <label>类型</label>
            <select v-model="form.type">
              <option v-for="(def, key) in state.types" :key="key" :value="key">{{ def.label }}</option>
            </select>
            <label>启用</label>
            <select v-model="form.enabled">
              <option value="1">启用</option>
              <option value="0">停用</option>
            </select>
            <label>分组</label><input v-model="form.groups" placeholder="例如：告警,日常（逗号分隔；留空=默认分组）">
          </div>
          <div v-if="currentDef" class="grid" style="margin-top:12px">
            <template v-for="f in currentDef.fields" :key="f.key">
              <label>{{ f.label }}<span v-if="f.required"> *</span></label>
              <textarea v-if="f.long" v-model="form.config[f.key]" rows="4" :placeholder="f.ph || ''" :required="!!f.required" spellcheck="false"></textarea>
              <input v-else-if="f.url" type="text" inputmode="url" v-model="form.config[f.key]" :placeholder="f.ph || ''" :required="!!f.required" autocomplete="off" spellcheck="false">
              <div v-else-if="f.sensitive" class="pw">
                <input :type="fieldShow[f.key] ? 'text' : 'password'" v-model="form.config[f.key]" :placeholder="f.ph || ''" :required="!!f.required" autocomplete="new-password">
                <button type="button" class="ghost" @click="fieldShow[f.key] = !fieldShow[f.key]">{{ fieldShow[f.key] ? '隐藏' : '显示' }}</button>
              </div>
              <input v-else v-model="form.config[f.key]" :placeholder="f.ph || ''" :required="!!f.required">
            </template>
          </div>
          <div v-if="currentDef" class="hint">{{ imageHint(currentDef) }}</div>
        </div>
        <div class="modal-f">
          <button class="ghost" @click="close">取消</button>
          <button @click="save">保存</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch } from 'vue';
import { apiFetch, postJson } from '../api';
import {
  state,
  mask,
  hasSensitive,
  healthFor,
  setMsg,
  boot,
  saveTarget,
  deleteTarget,
  toggleTarget,
  testTarget,
} from '../store';

const open = ref(false);
const editing = ref(null);
const fileInput = ref(null);
const fieldShow = ref({});

const form = reactive({
  name: '',
  type: '',
  enabled: '1',
  groups: '',
  config: {},
});

const currentDef = computed(() => state.types[form.type] || null);

watch(
  () => form.type,
  (type) => {
    const def = state.types[type];
    if (!def) return;
    const cfg = {};
    (def.fields || []).forEach((f) => {
      cfg[f.key] = f.def || '';
    });
    form.config = cfg;
    fieldShow.value = {};
  },
  { flush: 'sync' }
);

function labelOf(type) {
  return (state.types[type] || {}).label || type;
}

function groupsText(t) {
  if (!t.groups || !t.groups.length) return '';
  return Array.isArray(t.groups) ? t.groups.join(',') : t.groups;
}

function summary(t) {
  const def = state.types[t.type] || {};
  const fields = def.fields || [];
  const show = !!state.targetReveal[t.id];
  return fields
    .filter((f) => t.config && t.config[f.key])
    .map((f) => {
      const v = f.sensitive && !show ? mask(t.config[f.key]) : String(t.config[f.key]).slice(0, 80);
      return (f.label || f.key) + '=' + v;
    })
    .join(' · ');
}

function formatHealth(h) {
  const when = new Date(h.lastAt).toLocaleString('zh-CN');
  const cnt = '成功 ' + (h.okCount || 0) + ' / 失败 ' + (h.failCount || 0);
  const err = h.lastStatus === 'ok' ? '' : ' · ' + (h.lastError || '');
  return when + ' · ' + cnt + err;
}

function imageHint(def) {
  if (def.image) {
    return '该平台支持图片：' + ({ native: '直接上传', url: '转图片链接后附带' }[def.image] || '');
  }
  return '该平台不支持图片，只发文字。';
}

function toggleReveal(t) {
  state.targetReveal[t.id] = !state.targetReveal[t.id];
}

function openAdd() {
  editing.value = null;
  const firstType = Object.keys(state.types)[0] || '';
  Object.assign(form, { name: '', type: firstType, enabled: '1', groups: '' });
  open.value = true;
}

function openEdit(t) {
  editing.value = { ...t };
  Object.assign(form, {
    name: t.name || '',
    type: t.type,
    enabled: t.enabled === false ? '0' : '1',
    groups: Array.isArray(t.groups) ? t.groups.join(',') : (t.groups || ''),
  });
  const cfg = {};
  const def = state.types[t.type] || {};
  (def.fields || []).forEach((f) => {
    cfg[f.key] = t.config && t.config[f.key] != null ? t.config[f.key] : (f.def || '');
  });
  form.config = cfg;
  open.value = true;
}

function close() {
  open.value = false;
}

async function save() {
  const def = state.types[form.type];
  if (!def) return;
  const cfg = {};
  (def.fields || []).forEach((f) => {
    cfg[f.key] = String(form.config[f.key] == null ? '' : form.config[f.key]).trim();
  });
  const groups = form.groups.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const name = form.name.trim() || def.label;
  const t = {
    name,
    type: form.type,
    enabled: form.enabled === '1',
    groups,
    config: cfg,
  };
  if (editing.value) t.id = editing.value.id;
  else t.id = Math.random().toString(36).slice(2, 10);
  await saveTarget(t, editing.value ? editing.value.id : '');
  close();
}

async function testAll() {
  for (const t of state.targets) {
    await testTarget(t.id);
  }
}

function pickFile() {
  if (fileInput.value) fileInput.value.click();
}

async function exportConfig() {
  const r = await apiFetch('export');
  if (!r.ok) {
    setMsg('导出失败 HTTP ' + r.status, 'err');
    return;
  }
  const text = await r.text();
  const blob = new Blob([text], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'push-relay-config-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setMsg('配置已导出（含密钥，请妥善保管）', 'ok');
}

async function importConfig(e) {
  const input = e.target;
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  let txt;
  try {
    txt = await f.text();
  } catch (err) {
    setMsg('读取文件失败', 'err');
    return;
  }
  let data;
  try {
    data = JSON.parse(txt);
  } catch (err) {
    setMsg('不是合法 JSON', 'err');
    return;
  }
  if (!data || !Array.isArray(data.targets)) {
    setMsg('配置格式不对：缺少 targets 数组', 'err');
    return;
  }
  if (!confirm('导入将覆盖当前全部目标、密钥和设置（主密钥不受影响）。确认继续？')) return;
  const r = await postJson('import', data);
  const j = await r.json().catch(() => ({}));
  if (r.ok) {
    setMsg('导入成功：' + j.targets + ' 个目标 / ' + j.keys + ' 个密钥', 'ok');
    boot();
  } else {
    setMsg('导入失败：' + (j.error || 'HTTP ' + r.status), 'err');
  }
}
</script>
