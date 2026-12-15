<template>
  <div>
    <header>
      <h1>Push Relay · 控制台</h1>
      <span class="hint" style="margin:0" :class="state.statusCls">{{ state.status }}</span>
      <button class="ghost" @click="logout">退出登录</button>
    </header>
    <main>
      <div class="card">
        <h2>Webhook 接收地址</h2>
        <div class="row">
          <code>{{ pushUrl }}</code>
          <button class="ghost" @click="copyPush">复制</button>
        </div>
      </div>
      <KeysSection />
      <TargetsSection />
      <SettingsSection />
      <LogsSection />
    </main>
  </div>
</template>

<script setup>
import { computed, onMounted } from 'vue';
import { state, boot, logout, setMsg } from '../store';
import KeysSection from '../components/KeysSection.vue';
import TargetsSection from '../components/TargetsSection.vue';
import SettingsSection from '../components/SettingsSection.vue';
import LogsSection from '../components/LogsSection.vue';

const pushUrl = computed(() => location.origin + state.pushPath);

function copyPush() {
  navigator.clipboard.writeText(pushUrl.value);
  setMsg('已复制', 'ok');
}

onMounted(() => {
  document.title = 'Push Relay · 控制台';
  boot();
});
</script>
