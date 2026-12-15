<template>
  <div class="card">
    <h2>最近推送记录</h2>
    <div class="row" style="margin-bottom:10px">
      <button class="ghost" @click="reloadLogs">刷新</button>
      <button class="danger" @click="clearLogs">清空</button>
    </div>
    <div>
      <div v-if="!state.logs.length" class="hint">暂无记录</div>
      <div v-for="(l, idx) in state.logs" :key="idx" class="log">
        <b>{{ l.title || '(无标题)' }}</b>
        <span class="pill">{{ fmtDate(l.at) }}</span>
        <span v-if="l.hasImage" class="pill">含图 {{ Math.round((l.imageBytes || 0) / 1024) }}KB</span>
        <div class="meta">
          成功 {{ (l.summary || {}).ok || 0 }}/{{ (l.summary || {}).total || 0 }} ·
          <span v-for="(r, ri) in (l.results || [])" :key="ri" :class="r.ok ? 'ok' : 'err'">{{ r.name }} </span>
        </div>
        <div class="meta">{{ l.content || '' }}</div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { state, reloadLogs, clearLogs } from '../store';

function fmtDate(at) {
  return new Date(at).toLocaleString('zh-CN');
}
</script>
