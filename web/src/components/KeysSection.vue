<template>
  <div class="card">
    <h2>推送密钥 <span class="pill">{{ state.keys.length + 1 }} 个</span></h2>
    <div class="hint" style="margin-bottom:10px">每个密钥可独立配置目标分组 / 标题规则 / 正文模板 / 关键词路由。主密钥使用下方「消息模板与路由」的全局配置。</div>
    <div>
      <div class="t">
        <div class="grow">
          <b>主密钥</b>
          <span class="pill">环境变量</span><span class="pill ok">启用</span>
          <div class="meta">地址: {{ origin + state.pushPath }}</div>
          <div class="meta">配置: 继承全局消息模板与路由</div>
        </div>
        <div class="row">
          <button class="ghost" @click="copyText(origin + state.pushPath, '已复制主密钥地址')">复制地址</button>
        </div>
      </div>
      <div v-for="k in state.keys" :key="k.id" class="t">
        <div class="grow">
          <b>{{ k.name || '未命名密钥' }}</b>
          <span class="pill" :class="k.enabled === false ? 'err' : 'ok'">{{ k.enabled === false ? '停用' : '启用' }}</span>
          <div class="meta">密钥: <code>{{ state.keyReveal[k.id] ? k.secret : mask(k.secret) }}</code></div>
          <div class="meta">地址: {{ origin + '/push/' + k.secret }}</div>
          <div class="meta">{{ keyCfgSummary(k) }}</div>
        </div>
        <div class="row">
          <button class="ghost" @click="state.keyReveal[k.id] = !state.keyReveal[k.id]">{{ state.keyReveal[k.id] ? '隐藏' : '显示' }}</button>
          <button class="ghost" @click="copyText(origin + '/push/' + k.secret, '已复制密钥地址')">复制地址</button>
          <button class="ghost" @click="toggleKey(k)">{{ k.enabled === false ? '启用' : '停用' }}</button>
          <button class="ghost" @click="openEdit(k)">编辑</button>
          <button class="danger" @click="delKey(k)">删除</button>
        </div>
      </div>
      <div v-if="!state.keys.length" class="hint" style="padding-top:10px">还没有自定义密钥。主密钥始终可用；添加密钥可给不同来源独立配置路由与模板。</div>
    </div>
    <div class="row" style="margin-top:12px">
      <button @click="openAdd">+ 添加密钥</button>
    </div>

    <div v-if="open" class="modal-mask" @click.self="close">
      <div class="modal">
        <div class="modal-h">{{ editing ? '编辑密钥' : '添加密钥' }}</div>
        <div class="modal-b">
          <div class="grid">
            <label>名称</label><input v-model="form.name" placeholder="例如：价格监控（留空自动生成）">
            <label>密钥</label>
            <div class="pw">
              <input v-model="form.secret" placeholder="推送时使用的密钥" autocomplete="off">
              <button type="button" class="ghost" @click="genSecret">生成</button>
            </div>
            <label>启用</label>
            <select v-model="form.enabled">
              <option value="1">启用</option>
              <option value="0">停用</option>
            </select>
            <label>默认分组</label><input v-model="form.groups" placeholder="例如：告警（留空=全量；可用 /push/密钥/分组 临时指定）">
            <label>标题规则</label>
            <div>
              <textarea v-model="form.titleRules" placeholder="每行：关键词 => 标题模板&#10;例：below => 价格低于{num}"></textarea>
              <div class="hint">留空=继承全局；填内容=只用本密钥规则（清空即关闭）。{num} 抓正文数字。</div>
            </div>
            <label>正文模板</label>
            <div>
              <textarea v-model="form.msgTemplate" placeholder="例：【{time}】{title}&#10;{content}"></textarea>
              <div class="hint">留空=继承全局；填内容=只用本密钥模板（清空即关闭）。\n 换行。</div>
            </div>
            <label>关键词路由</label>
            <div>
              <textarea v-model="form.routeRules" placeholder="每行：关键词 => 分组名"></textarea>
              <div class="hint">留空=继承全局；填内容=只用本密钥规则（清空即关闭）。</div>
            </div>
          </div>
          <div class="hint" style="margin-top:10px">三项配置留空表示继承全局设置；一旦填入内容则本密钥独立使用（即使内容清空也是"关闭"，不会回退全局）。占位符用法见控制台下方速查表。</div>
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
import { ref, reactive } from 'vue';
import { state, mask, keyCfgSummary, setMsg, saveKeys } from '../store';

const origin = location.origin;
const open = ref(false);
const editing = ref(null);
const form = reactive({
  name: '',
  secret: '',
  enabled: '1',
  groups: '',
  titleRules: '',
  msgTemplate: '',
  routeRules: '',
});

function genSecret() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  form.secret = Array.from(a).map((b) => ('0' + b.toString(16)).slice(-2)).join('');
}

function copyText(text, okMsg) {
  navigator.clipboard.writeText(text);
  setMsg(okMsg, 'ok');
}

function openAdd() {
  editing.value = null;
  Object.assign(form, {
    name: '',
    secret: '',
    enabled: '1',
    groups: '',
    titleRules: '',
    msgTemplate: '',
    routeRules: '',
  });
  genSecret();
  open.value = true;
}

function openEdit(k) {
  editing.value = { ...k };
  Object.assign(form, {
    name: k.name || '',
    secret: k.secret || '',
    enabled: k.enabled === false ? '0' : '1',
    groups: k.groups || '',
    titleRules: k.titleRules || '',
    msgTemplate: k.msgTemplate || '',
    routeRules: k.routeRules || '',
  });
  open.value = true;
}

function close() {
  open.value = false;
}

async function save() {
  const k = {
    name: form.name.trim(),
    secret: form.secret.trim(),
    enabled: form.enabled === '1',
    groups: form.groups.trim(),
    titleRules: form.titleRules,
    msgTemplate: form.msgTemplate,
    routeRules: form.routeRules,
    id: editing.value ? editing.value.id : '',
  };
  if (!k.secret) {
    setMsg('密钥不能为空', 'err');
    return;
  }
  const dup =
    state.keys.some((x) => x.secret === k.secret && x.id !== k.id) ||
    k.secret === state.pushPath.replace('/push/', '');
  if (dup) {
    setMsg('密钥与已有密钥重复', 'err');
    return;
  }
  const keys = state.keys.slice();
  if (editing.value) {
    const i = keys.findIndex((x) => x.id === editing.value.id);
    if (i >= 0) keys[i] = k;
    else keys.push(k);
  } else {
    k.id = Math.random().toString(36).slice(2, 10);
    keys.push(k);
  }
  if (await saveKeys(keys)) {
    close();
    setMsg('密钥已保存（加密存储）', 'ok');
  }
}

async function delKey(k) {
  if (!confirm('确认删除这个密钥？使用它的发送端将立即失效。')) return;
  const keys = state.keys.filter((x) => x.id !== k.id);
  if (await saveKeys(keys)) setMsg('已删除', 'ok');
}

async function toggleKey(k) {
  const keys = state.keys.map((x) => (x.id === k.id ? { ...x, enabled: x.enabled === false } : x));
  await saveKeys(keys);
}
</script>
