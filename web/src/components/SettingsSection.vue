<template>
  <div class="card">
    <h2>消息模板与路由</h2>
    <div class="grid">
      <label>标题规则</label>
      <div>
        <textarea v-model="form.titleRules" placeholder="每行一条：关键词 => 标题模板&#10;例如：below => 价格低于{num}&#10;      above => 价格高于{num}"></textarea>
        <div class="hint">标题/正文命中关键词时，按模板重写标题（{num} 从正文抓数字）；都不命中则保持原标题。留空不启用。</div>
      </div>
      <label>正文模板</label>
      <div>
        <textarea v-model="form.msgTemplate" placeholder="留空 = 保持发送端原文。例：{time} {title}&#10;{content}&#10;—— 来自 {from}"></textarea>
        <div class="hint">按模板重新排版正文，对所有目标生效。\n 表示换行。留空不启用。</div>
      </div>
      <label>关键词路由</label>
      <div>
        <textarea v-model="form.routeRules" placeholder="每行一条：关键词 => 分组名&#10;例如：告警 => 运营群"></textarea>
        <div class="hint">入站标题/正文命中关键词时，只推给该分组的目标；留空则全量推送。URL 里显式指定的分组优先。</div>
      </div>
    </div>
    <details>
      <summary>占位符速查表 · 点开查看怎么用</summary>
      <div class="ref">
        <table>
          <tr><th>占位符</th><th>说明</th><th>示例结果</th></tr>
          <tr><td><code>{title}</code></td><td>原标题（未给时是「推送通知」）</td><td class="eg">推送通知</td></tr>
          <tr><td><code>{content}</code></td><td>通知正文</td><td class="eg">Price is below 47472.43…</td></tr>
          <tr><td><code>{text}</code></td><td>标题 + 换行 + 正文</td><td class="eg">含换行，别放 JSON 字符串里</td></tr>
          <tr><td><code>{num}</code></td><td>正文里第 1 个数字</td><td class="eg">47472.43</td></tr>
          <tr><td><code>{num2}</code></td><td>正文里第 2 个数字</td><td class="eg">47466.44</td></tr>
          <tr><td><code>{num3}…</code></td><td>第 3 个及以后的数字</td><td class="eg">依次抓取</td></tr>
          <tr><td><code>{date}</code></td><td>日期（北京时间）</td><td class="eg">2026-12-12</td></tr>
          <tr><td><code>{time}</code></td><td>时分秒（北京时间）</td><td class="eg">09:30:22</td></tr>
          <tr><td><code>{datetime}</code></td><td>日期 + 时间</td><td class="eg">2026-12-12 09:30:22</td></tr>
          <tr><td><code>{timestamp}</code></td><td>Unix 秒级时间戳</td><td class="eg">1765503022</td></tr>
          <tr><td><code>{from}</code> / <code>{host}</code></td><td>入站请求的域名</td><td class="eg">push.benttey.de5.net</td></tr>
          <tr><td><code>\n</code></td><td>换行符</td><td class="eg">拆成多行</td></tr>
        </table>
        <div class="hint" style="line-height:1.9">
          <b>标题规则怎么填</b>：每行「关键词 =&gt; 标题模板」，正文含关键词即命中。<br>
          例：<code>below =&gt; 价格低于{num}</code> 配合正文 <code>Price is below 47472.43 (at 47466.44)</code>，得到标题 <b>价格低于47472.43</b>。<br>
          <b>分组路由怎么填</b>：每行「关键词 =&gt; 分组名」，命中后只推给该分组目标。<br>
          规则之间用 <code>=&gt;</code> 或 <code>-&gt;</code> 分隔；留空即关闭对应功能。
        </div>
      </div>
    </details>
    <div class="row" style="margin-top:12px"><button @click="save">保存设置</button></div>
  </div>
</template>

<script setup>
import { reactive, watch } from 'vue';
import { state, saveSettings } from '../store';

const form = reactive({ titleRules: '', msgTemplate: '', routeRules: '' });

watch(
  () => state.settings,
  (s) => {
    if (!s) return;
    form.titleRules = s.titleRules || '';
    form.msgTemplate = s.msgTemplate || '';
    form.routeRules = s.routeRules || '';
  },
  { immediate: true }
);

async function save() {
  await saveSettings({
    titleRules: form.titleRules,
    msgTemplate: form.msgTemplate,
    routeRules: form.routeRules,
  });
}
</script>
