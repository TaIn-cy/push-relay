<template>
  <div class="login-page">
    <div class="wrap">
      <h1>Push Relay 登录</h1>
      <label for="key">管理令牌</label>
      <div class="pw">
        <input
          id="key"
          :type="showPw ? 'text' : 'password'"
          v-model="key"
          placeholder="请输入 ADMIN_TOKEN"
          autocomplete="current-password"
          @keydown.enter="doLogin"
        />
        <button class="ghost pwbtn" type="button" @click="showPw = !showPw">{{ showPw ? '隐藏' : '显示' }}</button>
      </div>
      <button class="btn" :disabled="busy" @click="doLogin">{{ busy ? '登录中…' : '登 录' }}</button>
      <div class="msg">{{ msg }}</div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue';

const key = ref('');
const showPw = ref(false);
const busy = ref(false);
const msg = ref('');

onMounted(() => {
  document.title = 'Push Relay · 登录';
});

async function doLogin() {
  if (busy.value) return;
  const v = key.value.trim();
  if (!v) {
    msg.value = '请输入管理令牌';
    return;
  }
  busy.value = true;
  msg.value = '';
  try {
    const r = await fetch('/admin/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: v }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) {
      msg.value = '登录成功，正在进入…';
      location.href = '/admin';
    } else {
      msg.value = '登录失败：' + (j.error || 'HTTP ' + r.status);
      busy.value = false;
    }
  } catch (e) {
    msg.value = '网络错误：' + e.message;
    busy.value = false;
  }
}
</script>
