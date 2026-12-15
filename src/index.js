/**
 * Push Relay · 一个 Webhook 扇出到多个推送平台 (Cloudflare Worker)
 * ---------------------------------------------------------------
 * 任何能发自定义 Webhook 的服务（监控告警、CI、定时脚本、自动化工具…）
 * 都只需填一个地址，本服务把同一条通知并发扇出到你配置的多个推送渠道。
 *
 * 入站载荷自适应，发送端通常无需任何额外配置：
 *   1) JSON         POST application/json     {"title":..., "content":...}
 *   2) multipart    POST multipart/form-data  字段 title/content + 文件 image
 *   3) 表单         POST application/x-www-form-urlencoded
 *   4) 纯文本       body 直接作为正文
 *   5) GET 查询     ?title=&content=
 * 另支持自定义 body 模板模式（JSON 里的 {image} 为 base64 字符串）。
 *
 * 路由：
 *   POST /push/<PUSH_SECRET>       推送入口（填到发送端）
 *   GET  /login                    独立登录页（输入 ADMIN_TOKEN）
 *   POST /admin/api/login          登录，换取签名会话 Cookie（7 天）
 *   POST /admin/api/logout         登出
 *   GET  /admin                    控制台（需会话）
 *   GET  /health                   健康检查
 *   GET  /i/<id>                   临时图片托管（供 Bark/钉钉 等需要图片 URL 的平台）
 *
 * 安全：KV 中的推送配置用 AES-GCM 加密落库；兼容历史明文；管理界面敏感字段默认打码。
 * 兼容：管理 API 仍接受 ?key= 与 X-Admin-Key（供脚本/测试使用）。
 */

// ============================ 基础工具 ============================

/** 发送端未提供标题时的兜底标题，避免部分平台显示空白 */
const DEFAULT_TITLE = '推送通知';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Admin-Key',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });

const text = (s, status = 200, extra = {}) =>
  new Response(s, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS, ...extra } });

function b64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

function b64FromArrayBuffer(buf) {
  return b64(new Uint8Array(buf));
}

async function hmacSha256B64(keyStr, dataStr) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dataStr));
  return b64FromArrayBuffer(sig);
}

// ---------------- base64url / 常量时间比较 ----------------
function b64urlEncode(bytes) {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  let x = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (x.length % 4) x += '=';
  const bin = atob(x);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64ToUrl(std) {
  return String(std).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------------- 会话令牌（无状态，签名覆盖 payload） ----------------
const SESSION_COOKIE = 'pr_session';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7 天

async function makeSession(env, ttlMs = SESSION_TTL) {
  const payload = b64urlEncode(
    new TextEncoder().encode(JSON.stringify({ v: 1, exp: Date.now() + ttlMs }))
  );
  const sig = b64ToUrl(await hmacSha256B64(env.ADMIN_TOKEN, payload));
  return payload + '.' + sig;
}

async function verifySession(env, request) {
  if (!env.ADMIN_TOKEN) return false;
  const cookie = request.headers.get('Cookie') || '';
  const m = new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)').exec(cookie);
  if (!m) return false;
  const token = m[1];
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = b64ToUrl(await hmacSha256B64(env.ADMIN_TOKEN, payload));
  if (!constantEqual(sig, expect)) return false;
  try {
    const obj = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    return !!(obj && obj.v === 1 && typeof obj.exp === 'number' && obj.exp > Date.now());
  } catch {
    return false;
  }
}

function sessionCookieHeader(token, maxAgeSec, secure) {
  return [
    SESSION_COOKIE + '=' + token,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    secure ? 'Secure' : '',
    'Max-Age=' + maxAgeSec,
  ].filter(Boolean).join('; ');
}

// ---------------- 配置存储加密（AES-GCM，整包封装） ----------------
const ENC_MAGIC = '__pr_enc';

async function configKey(env) {
  const seed = env.ENC_KEY || env.ADMIN_TOKEN || 'push-relay-default';
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealConfig(cfg, env) {
  const key = await configKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = new TextEncoder().encode(JSON.stringify(cfg));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
  return { [ENC_MAGIC]: 1, iv: b64(iv), data: b64FromArrayBuffer(ct) };
}

async function unsealConfig(raw, env) {
  // 明文直读：兼容历史数据与 TARGETS 环境变量
  if (!raw || typeof raw !== 'object' || raw[ENC_MAGIC] !== 1) return raw;
  try {
    const key = await configKey(env);
    const iv = Uint8Array.from(atob(raw.iv), (c) => c.charCodeAt(0));
    const ct = Uint8Array.from(atob(raw.data), (c) => c.charCodeAt(0));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(pt));
  } catch {
    // 密钥变更或数据损坏时降级为空配置，避免整个管理界面被锁死
    return { targets: [], settings: {} };
  }
}

/** 纯 JS MD5（企业微信 image 消息必须带 md5，WebCrypto 不支持 MD5） */
function md5(bytes) {
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;

  const len = bytes.length;
  const bitLen = len * 8;
  const total = (((len + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(total);
  padded.set(bytes);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const w = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    const v = new DataView(padded.buffer, off, 64);
    for (let i = 0; i < 16; i++) w[i] = v.getUint32(i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + w[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + (((F << S[i]) | (F >>> (32 - S[i]))) >>> 0)) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true); ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true); ov.setUint32(12, d0, true);
  return [...out].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 统一出站请求：超时 + 有限重试。
// - 网络错误、429、5xx 视为可重试，Retry-After 未解析时用 300ms 固定退避（最多 1 次重试）。
// - 4xx（含企微 93000、飞书 19001 这类无效 key）不重试，避免被平台判为滥用。
// - 同时给每次 fetch 挂 AbortSignal 超时，防止单个慢目标拖垮整批（Worker 有 30s CPU 上限）。
const FETCH_TIMEOUT_MS = 10000;
const FETCH_RETRY_MS = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchOnce(url, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}
async function fetchOut(url, init = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetchOnce(url, init);
      const retryable = r.status === 429 || (r.status >= 500 && r.status < 600);
      if (retryable && attempt === 0) { await sleep(FETCH_RETRY_MS); continue; }
      return r;
    } catch (e) {
      if (attempt === 0) { await sleep(FETCH_RETRY_MS); continue; }
      throw e;
    }
  }
  // 理论上不可达
  throw new Error('fetchOut exhausted');
}

async function postJson(url, obj, headers = {}, method = 'POST') {
  const r = await fetchOut(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(obj),
  });
  const body = await r.text();
  return { status: r.status, ok: r.ok, body };
}

async function postForm(url, obj, method = 'POST') {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.append(k, String(v));
  const r = await fetchOut(url, { method, body: fd });
  const body = await r.text();
  return { status: r.status, ok: r.ok, body };
}

function clip(s, n = 300) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '...' : s;
}

// Uint8Array -> base64（分块避免 apply 参数过多导致栈溢出）
function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ============================ 平台适配器 ============================

/**
 * 每个适配器：
 *   label    界面显示名
 *   fields   配置字段定义（管理界面据此渲染表单）
 *   image    'native' | 'url' | false  —— 图片支持方式
 *   send(cfg, msg, ctx) -> {ok, detail}
 *     msg: {title, content, text, image:{bytes,mime,filename}|null}
 *     ctx: {origin, hostImage(bytes,mime)->url|null}
 */
const ADAPTERS = {
  wecom_bot: {
    label: '企业微信机器人',
    image: 'native',
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, ph: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx' },
    ],
    async send(cfg, msg) {
      const { url: hook, error } = normalizeWebhook(cfg.webhook, ['qyapi.weixin.qq.com']);
      if (error) return { ok: false, detail: error };
      const r1 = await postJson(hook, { msgtype: 'markdown', markdown: { content: msg.text } });
      const j1 = safeJson(r1.body);
      if (j1 && j1.errcode !== 0) return { ok: false, detail: '文本 ' + clip(r1.body) };
      if (msg.image) {
        const r2 = await postJson(hook, {
          msgtype: 'image',
          image: { base64: b64(msg.image.bytes), md5: md5(msg.image.bytes) },
        });
        const j2 = safeJson(r2.body);
        if (j2 && j2.errcode !== 0) return { ok: false, detail: '文本OK / 图片 ' + clip(r2.body) };
        return { ok: true, detail: '文本+图片' };
      }
      return { ok: true, detail: '文本' };
    },
  },

  wecom_app: {
    label: '企业微信应用',
    image: 'native',
    fields: [
      { key: 'corpid', label: '企业 ID (corpid)', required: true },
      { key: 'corpsecret', label: '应用密钥 (corpsecret)', required: true },
      { key: 'agentid', label: '应用 AgentId', required: true },
      { key: 'touser', label: '接收人', ph: '@all 或 用户账号，多个用 | 分隔', def: '@all' },
    ],
    async send(cfg, msg) {
      const tk = safeJson((await fetchOut(
        `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpid)}&corpsecret=${encodeURIComponent(cfg.corpsecret)}`
      ).then((r) => r.text())));
      if (!tk || !tk.access_token) return { ok: false, detail: '取 token 失败 ' + clip(JSON.stringify(tk)) };
      const at = tk.access_token;
      const r1 = await postJson(`https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${at}`, {
        touser: cfg.touser || '@all', msgtype: 'text', agentid: Number(cfg.agentid), text: { content: msg.text },
      });
      const j1 = safeJson(r1.body);
      if (j1 && j1.errcode !== 0) return { ok: false, detail: clip(r1.body) };
      if (msg.image) {
        const fd = new FormData();
        fd.append('media', new Blob([msg.image.bytes], { type: msg.image.mime }), msg.image.filename);
        const up = safeJson(await (await fetchOut(
          `https://qyapi.weixin.qq.com/cgi-bin/media/upload?access_token=${at}&type=image`,
          { method: 'POST', body: fd }
        )).text());
        if (!up || !up.media_id) return { ok: true, detail: '文本OK / 图片上传失败' };
        const r2 = await postJson(`https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${at}`, {
          touser: cfg.touser || '@all', msgtype: 'image', agentid: Number(cfg.agentid), image: { media_id: up.media_id },
        });
        const j2 = safeJson(r2.body);
        if (j2 && j2.errcode !== 0) return { ok: true, detail: '文本OK / 图片 ' + clip(r2.body) };
        return { ok: true, detail: '文本+图片' };
      }
      return { ok: true, detail: '文本' };
    },
  },

  qq_official: {
    label: 'QQ 机器人（官方 API 私聊）',
    image: false,
    fields: [
      { key: 'appid', label: '机器人 AppID', required: true },
      { key: 'client_secret', label: '机器人 ClientSecret', required: true },
      { key: 'openid', label: '接收人 openid（私聊）', required: true, ph: '用户在该机器人下的 openid，从机器人收到的事件里取' },
    ],
    async send(cfg, msg) {
      // 与三月七小助手 QqBotNotifier 的做法一致：先换 token，再发 C2C 主动消息，
      // 不带 msg_id/msg_seq（主动消息不需要被动回复字段）；正文上限 2000 字。
      const appid = String(cfg.appid || '').trim();
      const clientSecret = String(cfg.client_secret || '').trim();
      const openid = String(cfg.openid || '').trim();
      if (!appid || !clientSecret || !openid) return { ok: false, detail: '缺少 appid / client_secret / openid' };
      const tk = await postJson('https://bots.qq.com/app/getAppAccessToken', { appId: appid, clientSecret });
      const tj = safeJson(tk.body);
      if (!tj || !tj.access_token) return { ok: false, detail: '取 token 失败 ' + clip(tk.body) };
      let content = msg.text || '';
      if (content.length > 2000) content = content.slice(0, 1999) + '…';
      const r = await postJson(
        `https://api.sgroup.qq.com/v2/users/${encodeURIComponent(openid)}/messages`,
        { content, msg_type: 0 },
        { Authorization: `QQBot ${tj.access_token}` }
      );
      const j = safeJson(r.body);
      // 业务错误可能随 HTTP 200 返回（响应体带 code），与取 token 时同理按 code 判失败
      if (!r.ok || (j && j.code)) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  dingtalk_bot: {
    label: '钉钉机器人',
    image: 'url',
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, ph: 'https://oapi.dingtalk.com/robot/send?access_token=xxx' },
      { key: 'secret', label: '加签密钥', ph: '安全设置选「加签」时填，其余留空' },
    ],
    async send(cfg, msg, ctx) {
      let url = cfg.webhook;
      if (cfg.secret) {
        const ts = Date.now();
        const sign = await hmacSha256B64(cfg.secret, `${ts}\n${cfg.secret}`);
        url += `&timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
      }
      let md = msg.text;
      if (msg.image) {
        const u = await ctx.hostImage(msg.image.bytes, msg.image.mime);
        if (u) md += `\n\n![](${u})`;
      }
      const r = await postJson(url, { msgtype: 'markdown', markdown: { title: msg.title || DEFAULT_TITLE, text: md } });
      const j = safeJson(r.body);
      if (j && j.errcode !== 0) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: msg.image ? 'markdown(含图片链接)' : 'markdown' };
    },
  },

  feishu_bot: {
    label: '飞书机器人',
    image: false,
    fields: [
      { key: 'webhook', label: 'Webhook 地址', required: true, ph: 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx' },
      { key: 'secret', label: '签名校验密钥', ph: '开启「签名校验」时填，否则留空' },
    ],
    async send(cfg, msg) {
      const { url: hook, error } = normalizeWebhook(cfg.webhook, ['open.feishu.cn', 'open.larksuite.com']);
      if (error) return { ok: false, detail: error };
      const body = { msg_type: 'text', content: { text: msg.text } };
      if (cfg.secret) {
        const ts = Math.floor(Date.now() / 1000);
        body.timestamp = String(ts);
        body.sign = await hmacSha256B64(`${ts}\n${cfg.secret}`, '');
      }
      const r = await postJson(hook, body);
      const j = safeJson(r.body);
      if (j && j.code !== 0 && j.StatusCode !== 0) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  telegram: {
    label: 'Telegram',
    image: 'native',
    fields: [
      { key: 'token', label: 'Bot Token', required: true, ph: '123456:ABC-DEF...' },
      { key: 'chat_id', label: 'Chat / 用户 / 群组 ID', required: true },
      { key: 'thread_id', label: 'Topics 群组 thread_id（可选）' },
    ],
    async send(cfg, msg) {
      const base = `https://api.telegram.org/bot${cfg.token}`;
      const r1 = await postJson(`${base}/sendMessage`, {
        chat_id: cfg.chat_id, text: msg.text, disable_web_page_preview: true,
        ...(cfg.thread_id ? { message_thread_id: Number(cfg.thread_id) } : {}),
      });
      const j1 = safeJson(r1.body);
      if (j1 && j1.ok === false) return { ok: false, detail: clip(r1.body) };
      if (msg.image) {
        const fd = new FormData();
        fd.append('chat_id', String(cfg.chat_id));
        if (cfg.thread_id) fd.append('message_thread_id', String(cfg.thread_id));
        fd.append('photo', new Blob([msg.image.bytes], { type: msg.image.mime }), msg.image.filename);
        const r2 = await fetchOut(`${base}/sendPhoto`, { method: 'POST', body: fd });
        const j2 = safeJson(await r2.text());
        if (j2 && j2.ok === false) return { ok: true, detail: '文本OK / 图片失败' };
        return { ok: true, detail: '文本+图片' };
      }
      return { ok: true, detail: '文本' };
    },
  },

  bark: {
    label: 'Bark (iOS)',
    image: 'url',
    fields: [
      { key: 'key', label: 'device key', required: true },
      { key: 'base_url', label: '自建服务地址（可选）', ph: '默认 https://api.day.app' },
      { key: 'group', label: '分组名（可选）', def: DEFAULT_TITLE },
      { key: 'sound', label: '铃声（可选）' },
      { key: 'level', label: '中断级别（可选）', ph: 'active / timeSensitive / critical' },
    ],
    async send(cfg, msg, ctx) {
      const base = (cfg.base_url || 'https://api.day.app').replace(/\/+$/, '');
      const body = { device_key: cfg.key, title: msg.title || DEFAULT_TITLE, body: msg.content || '' };
      if (cfg.group) body.group = cfg.group;
      if (cfg.sound) body.sound = cfg.sound;
      if (cfg.level) body.level = cfg.level;
      if (msg.image) {
        const u = await ctx.hostImage(msg.image.bytes, msg.image.mime);
        if (u) body.image = u;
      }
      const r = await postJson(`${base}/push`, body);
      const j = safeJson(r.body);
      if (j && j.code !== 200) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: body.image ? '文本+图片' : '文本' };
    },
  },

  serverchan: {
    label: 'Server酱·Turbo',
    image: false,
    fields: [{ key: 'sendkey', label: 'SendKey', required: true, ph: 'SCT...' }],
    async send(cfg, msg) {
      const r = await postForm(`https://sctapi.ftqq.com/${cfg.sendkey}.send`, {
        title: msg.title || DEFAULT_TITLE, desp: msg.content || '',
      });
      const j = safeJson(r.body);
      if (j && j.code !== 0) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  serverchan3: {
    label: 'Server酱³',
    image: false,
    fields: [
      { key: 'url', label: '发送地址', required: true, ph: 'https://<uid>.push.ft07.com/send/<sendkey>.send' },
    ],
    async send(cfg, msg) {
      const r = await postForm(cfg.url, { title: msg.title || DEFAULT_TITLE, desp: msg.content || '' });
      const j = safeJson(r.body);
      if (j && j.code !== 0) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  pushplus: {
    label: 'PushPlus',
    image: false,
    fields: [
      { key: 'token', label: 'Token', required: true },
      { key: 'topic', label: '群组编码（可选）' },
      { key: 'template', label: '模板', def: 'markdown', ph: 'html / txt / markdown' },
    ],
    async send(cfg, msg) {
      const body = {
        token: cfg.token, title: msg.title || DEFAULT_TITLE,
        content: msg.content || msg.text, template: cfg.template || 'markdown',
      };
      if (cfg.topic) body.topic = cfg.topic;
      const r = await postJson('https://www.pushplus.plus/send', body);
      const j = safeJson(r.body);
      if (j && j.code !== 200) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  pushdeer: {
    label: 'PushDeer',
    image: false,
    fields: [
      { key: 'pushkey', label: 'PushKey', required: true },
      { key: 'url', label: '自建服务地址（可选）', ph: '默认 https://api2.pushdeer.com' },
    ],
    async send(cfg, msg) {
      const base = (cfg.url || 'https://api2.pushdeer.com').replace(/\/+$/, '');
      const r = await postForm(`${base}/message/push`, {
        pushkey: cfg.pushkey, text: msg.title || DEFAULT_TITLE, desp: msg.content || '',
      });
      const j = safeJson(r.body);
      if (j && j.code !== 0) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  gotify: {
    label: 'Gotify',
    image: false,
    fields: [
      { key: 'url', label: '服务地址', required: true, ph: 'https://gotify.example.com' },
      { key: 'token', label: '应用 Token', required: true },
      { key: 'priority', label: '优先级 1-10', def: '5' },
    ],
    async send(cfg, msg) {
      const base = cfg.url.replace(/\/+$/, '');
      const r = await postJson(`${base}/message?token=${encodeURIComponent(cfg.token)}`, {
        title: msg.title || DEFAULT_TITLE, message: msg.content || '',
        priority: Number(cfg.priority || 5),
      });
      if (!r.ok) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  discord: {
    label: 'Discord',
    image: 'native',
    fields: [
      { key: 'webhook', label: 'Webhook URL', required: true, ph: 'https://discord.com/api/webhooks/...' },
      { key: 'username', label: '自定义用户名（可选）' },
    ],
    async send(cfg, msg) {
      if (msg.image) {
        const fd = new FormData();
        fd.append('payload_json', JSON.stringify({
          content: msg.text,
          ...(cfg.username ? { username: cfg.username } : {}),
        }));
        fd.append('files[0]', new Blob([msg.image.bytes], { type: msg.image.mime }), msg.image.filename);
        const r = await fetchOut(cfg.webhook, { method: 'POST', body: fd });
        if (!r.ok) return { ok: false, detail: clip(await r.text()) };
        return { ok: true, detail: '文本+图片' };
      }
      const r = await postJson(cfg.webhook, {
        content: msg.text, ...(cfg.username ? { username: cfg.username } : {}),
      });
      if (!r.ok) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  ntfy: {
    label: 'ntfy',
    image: 'url',
    fields: [
      { key: 'url', label: '服务地址', required: true, def: 'https://ntfy.sh' },
      { key: 'topic', label: 'Topic', required: true },
      { key: 'token', label: '访问令牌（可选，私有 Topic）' },
    ],
    async send(cfg, msg, ctx) {
      const base = cfg.url.replace(/\/+$/, '');
      const headers = {
        Title: encodeURIComponent(msg.title || DEFAULT_TITLE),
        'Content-Type': 'text/plain; charset=utf-8',
      };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      if (msg.image) {
        const u = await ctx.hostImage(msg.image.bytes, msg.image.mime);
        if (u) headers.Attach = u;
      }
      const r = await fetchOut(`${base}/${encodeURIComponent(cfg.topic)}`, {
        method: 'POST', headers, body: msg.text,
      });
      if (!r.ok) return { ok: false, detail: clip(await r.text()) };
      return { ok: true, detail: '文本' };
    },
  },

  wxpusher: {
    label: 'WxPusher',
    image: false,
    fields: [
      { key: 'appToken', label: 'appToken', required: true, ph: 'AT_xxx' },
      { key: 'uids', label: 'UID', required: true, ph: 'UID_xxx，多个用英文逗号分隔' },
    ],
    async send(cfg, msg) {
      const uids = cfg.uids.split(',').map((s) => s.trim()).filter(Boolean);
      const r = await postJson('https://wxpusher.zjiecode.com/api/send/message', {
        appToken: cfg.appToken, content: msg.text, summary: msg.title || DEFAULT_TITLE,
        contentType: 1, uids,
      });
      const j = safeJson(r.body);
      if (j && j.code !== 1000) return { ok: false, detail: clip(r.body) };
      return { ok: true, detail: '文本' };
    },
  },

  custom: {
    label: '通用转发（自定义 HTTP）',
    image: 'url',
    fields: [
      { key: 'url', label: '目标地址', required: true },
      { key: 'method', label: '请求方法', def: 'POST', ph: 'GET / POST / PUT' },
      { key: 'headers', label: 'Headers (JSON)', ph: '{"Authorization":"Bearer xxx"}' },
      { key: 'body', label: 'Body 模板', ph: '{"msg":"{title}: {content}","img":"{image}"}  占位符：{title} {content} {text} {image} {image_base64} {image_name}，留空则发 {title,content}' },
      { key: 'body_type', label: 'Body 类型', def: 'json', ph: 'json / text' },
      { key: 'with_image', label: '默认载荷附带图片链接', def: '1', ph: 'Body 模板留空时生效：1 附带 image_url，0 关闭' },
    ],
    async send(cfg, msg, ctx) {
      const method = (cfg.method || 'POST').toUpperCase();
      const img = msg.image || null;
      const rawBody = String(cfg.body || '');

      // 惰性转换：只有模板里真的用到对应占位符时才做（base64 对大图开销显著）
      let imgUrl = '';
      if (img && rawBody.includes('{image}') && ctx) {
        imgUrl = (await ctx.hostImage(img.bytes, img.mime)) || '';
      }
      const imgB64 = (img && rawBody.includes('{image_base64}')) ? bytesToBase64(img.bytes) : '';

      const tpl = (s) => String(s)
        .split('{title}').join(msg.title || '')
        .split('{content}').join(msg.content || '')
        .split('{text}').join(msg.text || '')
        .split('{image_base64}').join(imgB64)
        .split('{image_name}').join((img && img.filename) || '')
        .split('{image}').join(imgUrl);

      let headers = {};
      if (cfg.headers) { try { headers = JSON.parse(tpl(cfg.headers)); } catch { headers = {}; } }

      if (!cfg.body) {
        const payload = { title: msg.title, content: msg.content };
        let extra = '';
        if (img && String(cfg.with_image ?? '1') !== '0' && ctx) {
          const u = await ctx.hostImage(img.bytes, img.mime);
          if (u) { payload.image_url = u; extra = ' · 含图片链接'; }
        }
        if ((cfg.body_type || 'json') === 'text') {
          let textBody = tpl('{title}\n{content}');
          if (payload.image_url) textBody += '\n' + payload.image_url;
          // GET 不能带 body，否则 Workers 的 fetch 会直接抛异常
          const r = await fetchOut(cfg.url, {
            method,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers },
            body: method === 'GET' ? undefined : textBody,
          });
          if (!r.ok) return { ok: false, detail: clip(await r.text()) };
          return { ok: true, detail: 'text' + extra };
        }
        const r = await postJson(cfg.url, payload, headers, method);
        if (!r.ok) return { ok: false, detail: clip(r.body) };
        return { ok: true, detail: 'json · ' + clip(r.body, 160) + extra };
      }

      const rendered = tpl(rawBody);
      const isJson = (cfg.body_type || 'json') === 'json';
      // 预校验：标题/正文里的引号或换行会把 JSON 模板渲染坏。与其把非法载荷
      // 发给目标再收到一个含糊的 400，不如在这里给出可执行的提示。
      if (isJson && rendered.trim() && safeJson(rendered) === null) {
        return {
          ok: false,
          detail: 'Body 模板渲染后不是合法 JSON（{title}/{content} 里可能含引号或换行）；'
            + '可改用 body_type=text，或去掉模板里的 {text}',
        };
      }
      const r = await fetchOut(cfg.url, {
        method,
        headers: isJson ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: method === 'GET' ? undefined : rendered,
      });
      if (!r.ok) return { ok: false, detail: clip(await r.text()) };
      return { ok: true, detail: 'custom · ' + clip(await r.text(), 160) };
    },
  },
};

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// ============================ 配置与日志 ============================

const KEY_CONFIG = 'config';
const KEY_LOGS = 'logs';          // 历史单 key，仅用于兼容旧数据读取
const LOG_PREFIX = 'log:';        // 新：每条日志独立 key，避免同 key 每秒 1 次写限制
const LOG_TTL_SEC = 7 * 24 * 3600; // 日志保留 7 天
const healthKey = (id) => 'health:' + id;

const DEFAULT_SETTINGS = { hostImage: true, imageTtl: 3600, maxLogs: 50, msgTemplate: '', routeRules: '', titleRules: '' };
// 交易提醒默认配置：默认开启，推送到首个/指定目标；三类提醒全开，无自定义新闻。
const DEFAULT_SCHEDULE = { enabled: true, targetId: '', sessions: true, killzones: true, news: true, customNews: [] };
// 单个推送密钥的独立配置（叠加在全局 settings 之上）。主密钥用 PUSH_SECRET 环境变量 + 全局 settings，
// 不进这个数组；这里只放用户额外添加的密钥，因此旧配置没有此字段时完全兼容。
const DEFAULT_KEY_FIELDS = { name: '', enabled: true, groups: '', msgTemplate: '', titleRules: '', routeRules: '' };

async function loadConfig(env) {
  let raw = null;
  if (env.KV) {
    // 配置是唯一的启动依赖：读取异常或内容不是对象时必须降级为默认值，
    // 否则每次请求都在这里抛错，连管理界面都会 401/500，无法自救。
    try { raw = await env.KV.get(KEY_CONFIG, 'json'); } catch { raw = null; }
  }
  if (!raw && env.TARGETS) {
    try { raw = { targets: JSON.parse(env.TARGETS), settings: {} }; } catch { /* ignore */ }
  }
  // 存储层解密：兼容历史明文数据；解密失败降级为空配置。
  let cfg = await unsealConfig(raw, env);
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    cfg = { targets: [], settings: {} };
  }
  cfg.targets = Array.isArray(cfg.targets) ? cfg.targets : [];
  cfg.keys = Array.isArray(cfg.keys) ? cfg.keys : []; // 多密钥：旧配置无此字段时视为空
  cfg.keys = cfg.keys
    .filter((k) => k && typeof k === 'object' && k.secret)
    .map((k) => ({ ...DEFAULT_KEY_FIELDS, ...k, secret: String(k.secret) }));
  cfg.settings = { ...DEFAULT_SETTINGS, ...(cfg.settings || {}) };
  cfg.schedule = { ...DEFAULT_SCHEDULE, ...(cfg.schedule || {}) };
  if (!Array.isArray(cfg.schedule.customNews)) cfg.schedule.customNews = [];
  return cfg;
}

async function saveConfig(env, cfg) {
  if (!env.KV) throw new Error('未绑定 KV 命名空间，无法保存配置（请改用 TARGETS 环境变量）');
  // 落库前整包加密：推送目标里的 key/token/webhook/secret 不再以明文出现在 KV。
  const sealed = await sealConfig(cfg, env);
  await env.KV.put(KEY_CONFIG, JSON.stringify(sealed));
}

// 每条日志独立 key：key 后缀用「零填充时间 + 随机」，list 后按 key 倒序即最新在前。
// 彻底避开旧方案所有日志抢一个 logs key、被 KV「每秒 1 写」限流而静默丢失的问题。
async function appendLog(env, record) {
  if (!env.KV) return;
  const cfg = await loadConfig(env);
  const ts = String(Date.now()).padStart(13, '0');
  const rand = Math.random().toString(36).slice(2, 8);
  const k = LOG_PREFIX + ts + '-' + rand;
  try {
    await env.KV.put(k, JSON.stringify(record), { expirationTtl: LOG_TTL_SEC });
  } catch { return; }
  // 异步best-effort 清理超出上限的旧日志，不阻塞投递
  try {
    const listed = await env.KV.list({ prefix: LOG_PREFIX });
    const max = cfg.settings.maxLogs || 50;
    if (listed.keys.length > max) {
      const old = listed.keys
        .slice(0, Math.max(0, listed.keys.length - max))
        .map((x) => x.name);
      for (let i = 0; i < old.length; i += 25) {
        await Promise.all(old.slice(i, i + 25).map((n) => env.KV.delete(n)));
      }
    }
  } catch { /* 清理失败无害，TTL 也会兜底 */ }
}

// 读取日志：新的分片 key（倒序取最新）+ 兼容旧单 key；合并后按 at 排序，取 limit 条。
async function readLogs(env, limit = 50) {
  if (!env.KV) return [];
  let newer = [];
  try {
    const listed = await env.KV.list({ prefix: LOG_PREFIX });
    const keys = listed.keys.map((x) => x.name).sort().reverse().slice(0, limit);
    newer = (await Promise.all(keys.map((k) => env.KV.get(k, 'json')))).filter(Boolean);
  } catch { /* 无 list 能力时降级到旧 key */ }
  let legacy = [];
  try { legacy = (await env.KV.get(KEY_LOGS, 'json')) || []; } catch { /* ignore */ }
  const all = newer.concat(Array.isArray(legacy) ? legacy : []);
  all.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return all.slice(0, limit);
}

// ---------------- 目标健康状态（每目标独立 key，避免单 key 写竞争） ----------------
const KEY_HEALTH = 'health:';
async function recordHealth(env, cfg, targetId, ok, detail) {
  if (!env.KV || !targetId) return;
  try {
    const k = KEY_HEALTH + targetId;
    const prev = (await env.KV.get(k, 'json')) || {};
    const now = new Date().toISOString();
    const h = {
      lastAt: now,
      lastStatus: ok ? 'ok' : 'fail',
      lastOk: ok ? now : (prev.lastOk || ''),
      lastFail: ok ? (prev.lastFail || '') : now,
      lastError: ok ? '' : clip(String(detail || ''), 200),
      okCount: (prev.okCount || 0) + (ok ? 1 : 0),
      failCount: (prev.failCount || 0) + (ok ? 0 : 1),
    };
    await env.KV.put(k, JSON.stringify(h));
  } catch { /* 健康状态是旁路，失败不影响投递 */ }
}
async function loadHealth(env, targets) {
  if (!env.KV || !Array.isArray(targets)) return {};
  const entries = await Promise.all(targets.map(async (t) => {
    try {
      const h = await env.KV.get(KEY_HEALTH + t.id, 'json');
      return h ? [t.id, h] : null;
    } catch { return null; }
  }));
  return Object.fromEntries(entries.filter(Boolean));
}

// ============================ 载荷解析 ============================

/**
 * 把入站请求归一化成 {title, content, text, image}
 * 兼容：JSON / multipart / urlencoded / GET query
 */
async function parseIncoming(request) {
  const url = new URL(request.url);
  const ct = (request.headers.get('Content-Type') || '').toLowerCase();
  let title = '', content = '', image = null;

  const fromBase64 = (s, mime) => {
    try {
      const bin = atob(String(s).replace(/^data:[^,]+,/, '').replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (!bytes.length) return null;
      const m = /^data:(image\/[a-z0-9.+-]+)/i.exec(String(s)) || [];
      return { bytes, mime: mime || m[1] || 'image/png', filename: 'image.png' };
    } catch { return null; }
  };

  const normContent = (v) => Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') : (v == null ? '' : String(v));

  if (request.method === 'GET') {
    title = url.searchParams.get('title') || url.searchParams.get('text') || '';
    content = url.searchParams.get('content') || url.searchParams.get('desp') || '';
  } else if (ct.includes('multipart/form-data') || ct.includes('application/x-www-form-urlencoded')) {
    const fd = await request.formData();
    title = normContent(fd.get('title'));
    content = normContent(fd.get('content'));
    const f = fd.get('image') || fd.get('img') || fd.get('file');
    if (f && typeof f === 'object' && typeof f.arrayBuffer === 'function') {
      const buf = await f.arrayBuffer();
      if (buf.byteLength) {
        image = {
          bytes: new Uint8Array(buf),
          mime: f.type || 'image/png',
          filename: f.name || 'image.png',
        };
      }
    }
    if (!title && !content) {
      const alt = fd.get('message') || fd.get('text') || fd.get('msg');
      if (alt) content = normContent(alt);
    }
  } else {
    const raw = await request.text();
    let data = safeJson(raw);
    if (data === null) {
      // 不是 JSON，当纯文本处理
      title = '';
      content = raw;
    } else {
      if (typeof data === 'string' || Array.isArray(data)) {
        content = normContent(data);
      } else {
        title = normContent(data.title ?? data.Title ?? data.subject ?? data.msg_title ?? '');
        content = normContent(data.content ?? data.Content ?? data.desp ?? data.message ?? data.body ?? data.msg ?? '');
        if (!title && !content && data.text != null) content = normContent(data.text);
        if (!title && !content) {
          // 未识别出任何已知字段时，只有原始载荷里确实含字面内容才回落到原文。
          // 否则空对象 {} 或纯结构字符会被当成一条消息推出去。
          const stripped = String(raw).replace(/[{}\[\]",:\s]/g, '');
          if (stripped.length > 0) content = String(raw).trim();
        }
        const imgField = data.image ?? data.Image ?? data.img ?? data.image_base64;
        if (typeof imgField === 'string' && imgField.length > 32) {
          image = fromBase64(imgField, data.image_mime);
        }
      }
    }
    if (!title && !content) {
      const q = url.searchParams;
      title = q.get('title') || '';
      content = q.get('content') || '';
    }
  }

  const text = [title, content].filter((s) => s && s.trim()).join('\n');
  return { title, content, text, image };
}

// ============================ 消息模板与分组路由 ============================

// 模板占位符：正文 {content} / 标题 {title} / 合并文本 {text}，
// 时间按北京时间（Asia/Shanghai）取，来源 {from} 为入站 Host。
// {num} / {num2} / {num3} … 是从正文按顺序抓到的第 1/2/3 个数字。
function renderTemplate(str, vars) {
  return String(str == null ? '' : str).replace(/\{(title|content|text|date|time|datetime|timestamp|host|from|num\d*)\}/g, (_, k) => {
    const v = vars[k];
    return v == null ? '' : String(v);
  });
}

// 从正文按顺序抓数字（含负数与小数），用于 {num} {num2} … 占位符。
function extractNums(content) {
  const found = String(content || '').match(/-?\d+(?:\.\d+)?/g) || [];
  const vars = {};
  found.forEach((n, i) => { vars['num' + (i + 1)] = n; });
  if (found.length) vars.num = found[0];
  return vars;
}

// 标题规则：每行 "关键词 => 标题模板"，第一个命中（含关键词）的规则生效。
// 模板走 renderTemplate，因此能用 {num} 抓正文里的价格等数字。都不命中则保持原标题。
function applyTitleRules(msg, settings, origin) {
  const rules = String((settings && settings.titleRules) || '').trim();
  if (!rules) return msg;
  const hay = `${msg.title || ''}\n${msg.content || ''}`.toLowerCase();
  const vars = { ...nowVars(msg, origin), ...extractNums(msg.content) };
  for (const line of rules.split(/\r?\n/)) {
    const parts = line.split(/=>|->/).map((s) => s.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) continue;
    if (hay.includes(parts[0].toLowerCase())) {
      const title = renderTemplate(parts.slice(1).join('=>'), vars).trim();
      if (title) return { ...msg, title, text: [title, msg.content || ''].filter(Boolean).join('\n') };
    }
  }
  return msg;
}

function nowVars(msg, origin) {
  const d = new Date();
  let date = '', time = '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(d);
    const g = (t) => { const p = parts.find((x) => x.type === t); return p ? p.value : ''; };
    date = `${g('year')}-${g('month')}-${g('day')}`;
    time = `${g('hour')}:${g('minute')}:${g('second')}`;
  } catch {
    date = d.toISOString().slice(0, 10);
    time = d.toISOString().slice(11, 19);
  }
  let host = '';
  try { host = new URL(origin).host; } catch { /* ignore */ }
  return {
    title: msg.title || '', content: msg.content || '', text: msg.text || '',
    date, time, datetime: `${date} ${time}`, timestamp: String(Math.floor(d.getTime() / 1000)),
    host, from: host,
  };
}

// 应用全局正文模板。返回新的 msg，不改动入站原对象。
// 模板里支持字面 \n 表示换行，方便在单行输入里写多行模板。
function applyMessageTemplate(msg, settings, origin) {
  const tpl = String((settings && settings.msgTemplate) || '').trim();
  if (!tpl) return msg;
  const rendered = renderTemplate(tpl.replace(/\\n/g, '\n'), nowVars(msg, origin));
  if (!rendered.trim()) return msg;
  return { ...msg, content: rendered, text: [msg.title, rendered].filter(Boolean).join('\n') };
}

// 按标题/正文关键词自动选分组（可选增强，默认关闭）。规则每行 "关键词 => 分组名"。
function detectGroupByRules(msg, settings) {
  const rules = String((settings && settings.routeRules) || '').trim();
  if (!rules) return '';
  const hay = `${msg.title || ''}\n${msg.content || ''}`.toLowerCase();
  for (const line of rules.split(/\r?\n/)) {
    const parts = line.split(/=>|->/).map((s) => s.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) continue;
    if (hay.includes(parts[0].toLowerCase())) return parts[1];
  }
  return '';
}

function targetGroups(target) {
  if (Array.isArray(target.groups)) return target.groups.map(String).filter(Boolean);
  return String(target.groups || '').split(/[,，\s]+/).filter(Boolean);
}

// ============================ 扇出 ============================

// keyCfg 是本次推送命中的密钥对象（含独立 msgTemplate/titleRules/routeRules/groups），
// 主密钥传 null —— 此时完全沿用全局 settings，保持历史行为零回归。
async function fanOut(env, msg, origin, explicitGroup, keyCfg) {
  const cfg = await loadConfig(env);
  // 构造本次生效的设置：平台级项（图片托管/日志上限）始终用全局；
  // 三项消息配置若密钥有定义（含空串=关闭）则用密钥自己的，否则继承全局。
  const eff = keyCfg ? {
    ...cfg.settings,
    ...(keyCfg.msgTemplate !== undefined ? { msgTemplate: keyCfg.msgTemplate } : {}),
    ...(keyCfg.titleRules !== undefined ? { titleRules: keyCfg.titleRules } : {}),
    ...(keyCfg.routeRules !== undefined ? { routeRules: keyCfg.routeRules } : {}),
  } : cfg.settings;
  // 分组优先级：URL 显式指定 > 密钥默认分组 > 关键词规则 > 全量（历史行为）。
  const group = String(explicitGroup || '').trim()
    || String((keyCfg && keyCfg.groups) || '').trim()
    || detectGroupByRules(msg, eff);
  let targets = cfg.targets.filter((t) => t.enabled !== false);
  if (group) targets = targets.filter((t) => targetGroups(t).includes(group));
  const hosted = [];

  // 发送端未提供标题时统一兜底。放在扇出入口而不是逐个适配器里，是为了让
  // 「通用转发」的默认载荷也能带上标题（它不做 title 兜底，会原样发出空串）。
  // 刻意不重算 msg.text —— 正文保持发送端原样，不会凭空多出一行标题。
  if (!msg.title) msg.title = DEFAULT_TITLE;
  // 标题规则（如 below => 价格低于{num}）先套用，生成有意义的标题；
  // 之后正文模板里的 {title} 就能拿到这个新标题。
  msg = applyTitleRules(msg, eff, origin);
  // 正文模板在兜底标题之后套用，让模板里的 {title} 也能拿到兜底值。
  msg = applyMessageTemplate(msg, eff, origin);

  const ctx = {
    origin,
    async hostImage(bytes, mime) {
      if (!cfg.settings.hostImage || !env.KV) return null;
      try {
        const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
        const ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').split('+')[0];
        const key = `img:${id}.${ext}`;
        await env.KV.put(key, bytes, { expirationTtl: Math.max(60, cfg.settings.imageTtl || 3600) });
        hosted.push(key);
        return `${origin}/i/${id}.${ext}`;
      } catch { return null; }
    },
  };

  const results = await Promise.allSettled(
    targets.map(async (t) => {
      const ad = ADAPTERS[t.type];
      if (!ad) return { id: t.id, name: t.name, type: t.type, ok: false, detail: '未知类型 ' + t.type };
      try {
        const r = await ad.send(t.config || {}, msg, ctx);
        return { id: t.id, name: t.name || ad.label, type: t.type, ok: !!r.ok, detail: r.detail || '' };
      } catch (e) {
        return { id: t.id, name: t.name || ad.label, type: t.type, ok: false, detail: '异常 ' + String(e && e.message || e) };
      }
    })
  );

  const out = results.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, detail: 'rejected ' + String(r.reason) }));
  const okCount = out.filter((r) => r.ok).length;
  // 逐一记录健康状态（旁路，失败不影响投递结果）。与日志分片一样并行写入。
  await Promise.allSettled(out.map((r) => r.id ? recordHealth(env, cfg, r.id, r.ok, r.detail) : Promise.resolve()));

  return {
    out,
    summary: { total: out.length, ok: okCount, failed: out.length - okCount },
    hosted,
    group,
    msg, // 返回经过标题规则/正文模板处理后的最终消息，供日志记录
  };
}

// ============================ 交易时段提醒（定时引擎） ============================
// 全部时刻为「事件本地时间」，运行时换算成 UTC 与当前时间比对。
// 盘口用固定北京时间（UTC+8，无夏令时）；Kill Zone / 新闻按纽约时间定义，
// 通过 usDstAt() 自动处理美国夏令时（EDT=UTC-4 / EST=UTC-5），无需外部 API。

const SCHED_SESSIONS = [
  { id: 'sess_asia_open', cat: 'sessions', h: 8, m: 0, title: '亚盘开盘 · XAUUSD', body: '亚洲时段开始（北京时间 08:00），关注日内高低点形成。' },
  { id: 'sess_eu_open', cat: 'sessions', h: 15, m: 0, title: '亚盘收盘 / 欧盘开盘 · XAUUSD', body: '亚洲时段结束、伦敦时段开始（北京时间 15:00），波动通常放大。' },
  { id: 'sess_eu_close', cat: 'sessions', h: 20, m: 0, title: '欧盘收盘 · XAUUSD', body: '伦敦时段结束（北京时间 20:00），等待美盘接力。' },
  { id: 'sess_us_open', cat: 'sessions', h: 20, m: 30, title: '美盘开盘 · XAUUSD', body: '纽约时段开始（北京时间 20:30），当日波动高峰将至。' },
  { id: 'sess_us_close', cat: 'sessions', h: 4, m: 0, title: '美盘收盘 · XAUUSD', body: '纽约时段结束（北京时间 04:00），日内交易接近尾声。' },
];

// ICT Kill Zone：纽约本地时间，提醒点在时段「开始」时刻。
const SCHED_KZ = [
  { id: 'kz_asia', cat: 'killzones', h: 20, m: 0, title: '亚洲 Kill Zone 开启', body: '亚洲 Kill Zone（纽约 20:00）开始，留意隔夜流动性扫单。' },
  { id: 'kz_london', cat: 'killzones', h: 2, m: 0, title: '伦敦 Kill Zone 开启', body: '伦敦 Kill Zone（纽约 02:00）开始，欧洲机构资金入场。' },
  { id: 'kz_ny_am', cat: 'killzones', h: 7, m: 0, title: '纽约 AM Kill Zone 开启', body: '纽约上午 Kill Zone（纽约 07:00）开始，全天流动性高峰窗口。' },
  { id: 'kz_lon_close', cat: 'killzones', h: 10, m: 0, title: '伦敦收盘 Kill Zone 开启', body: '伦敦收盘 Kill Zone（纽约 10:00）开始。' },
  { id: 'kz_ny_pm', cat: 'killzones', h: 13, m: 30, title: '纽约 PM Kill Zone 开启', body: '纽约下午 Kill Zone（纽约 13:30）开始。' },
];

// 2026 FOMC 利率决议「决定日」（会议第二天，美东 14:00 公布）。跨年需更新此表。
const SCHED_FOMC_2026 = ['2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09'];

/** 第 n 个星期几（weekday: 0=周日；month0: 0-based 月份） */
function schedNthWeekday(y, month0, weekday, n) {
  const first = new Date(Date.UTC(y, month0, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}

/** 某个 UTC 时刻美国是否处于夏令时（3月第二个周日 07:00Z ~ 11月第一个周日 06:00Z） */
function usDstAt(utcMs) {
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const start = Date.UTC(y, 2, schedNthWeekday(y, 2, 0, 2), 7);
  const end = Date.UTC(y, 10, schedNthWeekday(y, 10, 0, 1), 6);
  return utcMs >= start && utcMs < end;
}

/** 纽约本地时刻 → UTC 毫秒 */
function nyToUtc(y, mo, d, hh, mm) {
  const dst = usDstAt(Date.UTC(y, mo - 1, d, 12));
  return Date.UTC(y, mo - 1, d, hh + (dst ? 4 : 5), mm);
}

/** 北京本地时刻 → UTC 毫秒 */
function bjToUtc(y, mo, d, hh, mm) {
  return Date.UTC(y, mo - 1, d, hh - 8, mm);
}

/** 某 UTC 时刻对应的北京日期 YYYY-MM-DD（用于当天去重） */
function schedBjDate(utcMs) {
  return new Date(utcMs + 8 * 3600e3).toISOString().slice(0, 10);
}

/** 每月第一个周五的日号（mo 为 1-based） */
function schedFirstFriday(y, mo) {
  return schedNthWeekday(y, mo - 1, 5, 1);
}

/**
 * 生成 now 前后各 2 天内的所有提醒事件（绝对 UTC 时间戳）。
 * 遍历多天是因为美盘收盘/部分 Kill Zone/FOMC 会落在北京次日凌晨。
 */
function buildScheduleEvents(nowMs) {
  const base = new Date(nowMs);
  const y0 = base.getUTCFullYear(), m0 = base.getUTCMonth(), d0 = base.getUTCDate();
  const out = [];
  const push = (e) => out.push({ ...e, at: e.at, bjDate: schedBjDate(e.at) });

  for (let delta = -2; delta <= 2; delta++) {
    const b = new Date(Date.UTC(y0, m0, d0 + delta));
    const y = b.getUTCFullYear(), mo = b.getUTCMonth() + 1, d = b.getUTCDate();

    // 盘口：按北京工作日（周一~周五）
    const bjDow = b.getUTCDay();
    if (bjDow >= 1 && bjDow <= 5) {
      SCHED_SESSIONS.forEach((s) => push({ ...s, at: bjToUtc(y, mo, d, s.h, s.m) }));
    }

    // Kill Zone / 初请：按纽约工作日（用当日正午判定星期，避开夏令时边界）
    const nyDow = new Date(nyToUtc(y, mo, d, 12, 0)).getUTCDay();
    if (nyDow >= 1 && nyDow <= 5) {
      SCHED_KZ.forEach((k) => push({ ...k, at: nyToUtc(y, mo, d, k.h, k.m) }));
    }
    if (nyDow === 4) {
      push({ id: 'news_claims', cat: 'news', title: '初请失业金人数公布', body: '美国初请失业金人数（纽约 08:30），注意短时波动。', at: nyToUtc(y, mo, d, 8, 30) });
    }
  }

  // 非农：当月第一个周五 08:30 ET（本月与上个月各算一次，覆盖跨月）
  for (let delta = -1; delta <= 1; delta++) {
    const b = new Date(Date.UTC(y0, m0 + delta, 1));
    const y = b.getUTCFullYear(), mo = b.getUTCMonth() + 1;
    push({ id: 'news_nfp_' + y + '-' + mo, cat: 'news', title: '非农 NFP 公布', body: '美国非农就业数据（纽约 08:30），高影响事件，注意滑点与剧烈波动。', at: nyToUtc(y, mo, schedFirstFriday(y, mo), 8, 30) });
  }

  // FOMC：2026 固定表，纽约 14:00 公布
  for (const ds of SCHED_FOMC_2026) {
    const [y, mo, d] = ds.split('-').map(Number);
    push({ id: 'news_fomc_' + ds, cat: 'news', title: 'FOMC 利率决议', body: '美联储 FOMC 利率决议 + 鲍威尔发布会（纽约 14:00），高影响事件。', at: nyToUtc(y, mo, d, 14, 0) });
  }

  // 用户在配置里自定义的带日期新闻（如 CPI）：{ id, date:'YYYY-MM-DD', hh, mm, title, body }（纽约时间，默认 08:30）
  return out;
}

/** 把自定义新闻事件（北京时间 date + hh:mm）并入事件表 */
function withCustomNews(events, cfg) {
  const list = cfg.schedule && Array.isArray(cfg.schedule.customNews) ? cfg.schedule.customNews : [];
  for (const n of list) {
    if (!n || !/^\d{4}-\d{2}-\d{2}$/.test(String(n.date || ''))) continue;
    const [y, mo, d] = String(n.date).split('-').map(Number);
    const hh = Number(n.hh || 20), mm = Number(n.mm || 30); // 默认北京时间 20:30
    const at = bjToUtc(y, mo, d, hh, mm);
    events.push({ id: 'news_custom_' + n.date + '_' + hh + '' + mm, cat: 'news',
      title: String(n.title || '重要新闻提醒'), body: String(n.body || ''), at, bjDate: schedBjDate(at) });
  }
  return events;
}

/** 当前时刻命中的事件（触发后 90 秒内到达均算，靠去重避免重复） */
function matchScheduleEvents(events, nowMs) {
  return events.filter((e) => e.at <= nowMs && nowMs - e.at < 90 * 1000);
}

/** 投递一条提醒到指定目标（不经 fanOut，避免套用告警的标题规则/正文模板） */
async function deliverReminder(env, cfg, targetId, msg) {
  const list = (cfg.targets || []).filter((t) => t.enabled !== false);
  const t = list.find((x) => x.id === targetId) || list[0];
  if (!t) return { ok: false, detail: '无可用推送目标' };
  const ad = ADAPTERS[t.type];
  if (!ad) return { ok: false, detail: '未知目标类型 ' + t.type };
  const ctx = { origin: '', async hostImage() { return null; } };
  try {
    const r = await ad.send(t.config || {}, msg, ctx);
    return { ok: !!r.ok, detail: r.detail || '', target: t.name || t.id, targetId: t.id };
  } catch (e) {
    return { ok: false, detail: String((e && e.message) || e) };
  }
}

/** 去重：同一事件同一北京日期只发一次 */
async function schedShouldSend(env, eventId, bjDate) {
  if (!env.KV) return true;
  const k = 'sched:' + bjDate + ':' + eventId;
  try {
    if (await env.KV.get(k)) return false;
    await env.KV.put(k, '1', { expirationTtl: 3 * 86400 });
    return true;
  } catch { return true; }
}

/** Cron 主流程 */
async function runSchedule(env) {
  const cfg = await loadConfig(env);
  const sc = cfg.schedule || {};
  const now = Date.now();
  let events = buildScheduleEvents(now);
  events = withCustomNews(events, cfg);
  const hits = matchScheduleEvents(events, now);
  // 心跳：每次 cron 触发都留痕（含命中详情），便于排障确认触发与匹配链路
  try {
    if (env.KV) await env.KV.put('sched:lastrun', JSON.stringify({
      at: new Date(now).toISOString(), enabled: sc.enabled, enabledCats: { sessions: sc.sessions, killzones: sc.killzones, news: sc.news },
      customCount: (cfg.schedule && cfg.schedule.customNews || []).length,
      hits: hits.map((e) => ({ id: e.id, cat: e.cat, title: e.title, at: new Date(e.at).toISOString() })),
    }), { expirationTtl: 600 });
  } catch { /* 心跳失败不影响主流程 */ }
  if (!sc.enabled) return { skipped: 'disabled' };
  const results = [];
  for (const e of hits) {
    if (sc[e.cat] === false) continue; // 分类开关
    const should = await schedShouldSend(env, e.id, e.bjDate);
    if (!should) continue;
    const msg = { title: e.title, content: e.body, text: e.title + '\n' + e.body, image: null };
    const r = await deliverReminder(env, cfg, sc.targetId, msg);
    results.push({ id: e.id, ...r });
    await appendLog(env, { at: Date.now(), type: 'schedule', title: e.title, detail: r.detail, ok: r.ok, target: r.target || '' });
  }
  // 心跳追加投递结果，便于排障
  try {
    if (env.KV) {
      const prev = JSON.parse((await env.KV.get('sched:lastrun')) || '{}');
      prev.results = results;
      await env.KV.put('sched:lastrun', JSON.stringify(prev), { expirationTtl: 600 });
    }
  } catch { /* ignore */ }
  return { hits: results };
}

// ============================ 路由 ============================

// 从各处提取候选密钥：路径第一段（/push/<secret>/<group>）、query、header、Bearer。
function secretCandidates(request, url, pathPrefix) {
  const fromPath = pathPrefix ? url.pathname.slice(pathPrefix.length).replace(/^\/+/, '').split('/')[0] : '';
  const fromQuery = url.searchParams.get('token') || url.searchParams.get('key') || '';
  const fromHeader = request.headers.get('X-Push-Secret') || '';
  const fromAuth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  return [fromPath, fromQuery, fromHeader, fromAuth].filter(Boolean);
}

// 匹配本次推送使用的密钥。返回：
//   - { __main__: true }  命中主密钥（PUSH_SECRET 环境变量），沿用全局配置
//   - 自定义密钥对象        命中 cfg.keys 中的某项，使用其独立配置
//   - null                 未匹配（应 403）
// keys 由调用方从已解密的配置传入，保持同步（checkSecret 有大量同步调用方）。
function matchKey(env, request, url, pathPrefix, keys) {
  const candidates = secretCandidates(request, url, pathPrefix);
  const main = env.PUSH_SECRET;
  const list = Array.isArray(keys) ? keys : [];
  for (const v of candidates) {
    // 常量时间比对，避免通过响应耗时逐字节猜出密钥
    if (main && constantEqual(String(v), String(main))) return { __main__: true };
    const hit = list.find((k) => k && k.enabled !== false && constantEqual(String(k.secret), String(v)));
    if (hit) return hit;
  }
  // 主密钥未设置且没有任何自定义密钥：历史行为为不校验（兼容旧部署）。
  if (!main && !list.length) return { __main__: true };
  return null;
}

// 保留同步布尔签名（兼容既有调用方与测试）：keys 可选，不传则只认主密钥。
function checkSecret(env, request, url, pathPrefix, keys) {
  return !!matchKey(env, request, url, pathPrefix, keys);
}

// 从路径第二段或 ?group= 取目标分组；解码并做基本清洗。
function groupFromUrl(url, pathPrefix) {
  let g = '';
  if (pathPrefix) {
    const segs = url.pathname.slice(pathPrefix.length).replace(/^\/+|\/+$/g, '').split('/');
    if (segs.length > 1) g = segs.slice(1).join('/');
  }
  if (!g) g = url.searchParams.get('group') || url.searchParams.get('to') || '';
  try { g = decodeURIComponent(String(g)); } catch { /* ignore */ }
  return String(g).trim().slice(0, 64);
}

async function checkAdmin(env, request, url) {
  const t = env.ADMIN_TOKEN;
  if (!t) return false;
  // 不再接受 ?key=<ADMIN_TOKEN>：URL 会进浏览器历史、服务器日志、Referer，泄露管理令牌。
  // 脚本化访问请用 X-Admin-Key 头；浏览器用独立登录页签发的会话 Cookie。
  const k = request.headers.get('X-Admin-Key') || '';
  if (k && constantEqual(k, t)) return true;
  return verifySession(env, request);
}

function routePushPath(pathname) {
  for (const p of ['/push/', '/notify/', '/webhook/']) {
    if (pathname.startsWith(p)) return p;
  }
  return null;
}

// 字段名命中这些关键词即视为凭据：列表打码、编辑用密码框。
// 覆盖 token / secret / key / webhook / 自建地址 / 自定义 headers+body（可能含授权头）。
function isSensitiveField(key) {
  return /(token|secret|pass|key|webhook|auth|corpid|appid|openid|uid|sendkey|pushkey|headers|body|url)/i.test(String(key));
}

// webhook / 服务地址虽然含 token，但属于"地址"：用户必须能看见、能粘贴。
// type=password + autocomplete=new-password 会让浏览器密码管理器弹出"生成密码"，
// 把粘贴进来的企微/飞书长 webhook 地址直接覆盖 —— 这是"填不进去"的根因。
function isUrlField(key) {
  return /(webhook|url|base_url)/i.test(String(key));
}

// JSON / 模板这类长文本必须是 textarea；若被当成密码框会退化成单行输入框。
function isLongField(key) {
  return /(headers|body)/i.test(String(key));
}

// 企微/飞书 webhook 地址规范化：去首尾空白、去多余斜杠，校验协议与域名，
// 返回可直接 fetch 的地址或明确的中文错误（便于在"测试"按钮里看到原因）。
function normalizeWebhook(raw, allowedHosts) {
  const url = String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(url); } catch { return { url, error: 'Webhook 地址不是合法 URL' }; }
  if (parsed.protocol !== 'https:') return { url, error: 'Webhook 地址必须使用 HTTPS' };
  if (allowedHosts && allowedHosts.length && !allowedHosts.includes(parsed.hostname.toLowerCase()))
    return { url, error: 'Webhook 域名应为 ' + allowedHosts.join(' / ') };
  return { url, error: '' };
}

export default {
  // Cron 定时触发：交易时段 / Kill Zone / 重大新闻提醒
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runSchedule(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = `${url.protocol}//${url.host}`;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const jsonWithHeaders = (data, status, headers) =>
      new Response(JSON.stringify(data, null, 2), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...headers },
      });

    // 独立登录页：输入 ADMIN_TOKEN，换取签名会话 Cookie
    if (url.pathname === '/admin/api/login' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const k = String(body.key || body.token || '');
      if (!env.ADMIN_TOKEN || !k || !constantEqual(k, env.ADMIN_TOKEN)) {
        return json({ error: 'unauthorized' }, 401);
      }
      const token = await makeSession(env);
      return jsonWithHeaders({ ok: true }, 200, {
        'Set-Cookie': sessionCookieHeader(token, Math.floor(SESSION_TTL / 1000), url.protocol === 'https:'),
      });
    }

    // 登出：清除会话 Cookie
    if (url.pathname === '/admin/api/logout' && request.method === 'POST') {
      return jsonWithHeaders({ ok: true }, 200, {
        'Set-Cookie': sessionCookieHeader('', 0, url.protocol === 'https:'),
      });
    }

    // 登录页面（独立页面，与控制台分离）
    if (url.pathname === '/login' || url.pathname === '/login/') {
      return new Response(LOGIN_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }

    // 健康检查
    if (url.pathname === '/health') {
      const cfg = await loadConfig(env);
      return json({
        ok: true,
        kv: !!env.KV,
        targets: cfg.targets.length,
        enabled: cfg.targets.filter((t) => t.enabled !== false).length,
        secretRequired: !!env.PUSH_SECRET,
      });
    }

    // 临时图片托管
    if (url.pathname.startsWith('/i/')) {
      if (!env.KV) return text('no kv', 500);
      const key = 'img:' + url.pathname.slice(3);
      const buf = await env.KV.get(key, 'arrayBuffer');
      if (!buf) return text('image expired or not found', 404);
      return new Response(buf, {
        headers: { 'Content-Type': 'image/' + (key.split('.').pop() === 'jpg' ? 'jpeg' : key.split('.').pop()), 'Cache-Control': 'public, max-age=300', ...CORS },
      });
    }

    // 管理 API
    if (url.pathname.startsWith('/admin/api/')) {
      if (!(await checkAdmin(env, request, url))) return json({ error: 'unauthorized' }, 401);
      const cfg = await loadConfig(env);

      if (url.pathname === '/admin/api/state') {
        const logs = await readLogs(env, cfg.settings.maxLogs || 50);
        const health = {};
        if (env.KV) {
          await Promise.all(cfg.targets.map(async (t) => {
            if (!t.id) return;
            try {
              const h = await env.KV.get(healthKey(t.id), 'json');
              if (h) health[t.id] = h;
            } catch { /* 单个读取失败跳过 */ }
          }));
        }
        const types = Object.fromEntries(
          Object.entries(ADAPTERS).map(([k, v]) => [k, { label: v.label, image: v.image,
            fields: v.fields.map((f) => ({ ...f, sensitive: isSensitiveField(f.key), url: isUrlField(f.key), long: isLongField(f.key) })) }])
        );
        return json({
          targets: cfg.targets, settings: cfg.settings, types, logs, keys: cfg.keys, health,
          schedule: cfg.schedule,
          schedLastRun: env.KV ? await env.KV.get('sched:lastrun') : null,
          pushPath: `/push/${env.PUSH_SECRET || '<未设置密钥>'}`,
        });
      }
      // 交易提醒配置保存
      if (url.pathname === '/admin/api/schedule' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const sc = { ...cfg.schedule };
        if (typeof body.enabled === 'boolean') sc.enabled = body.enabled;
        if (typeof body.targetId === 'string') sc.targetId = body.targetId;
        ['sessions', 'killzones', 'news'].forEach((k) => {
          if (typeof body[k] === 'boolean') sc[k] = body[k];
        });
        if (Array.isArray(body.customNews)) {
          sc.customNews = body.customNews
            .filter((n) => n && /^\d{4}-\d{2}-\d{2}$/.test(String(n.date || '')))
            .slice(0, 50)
            .map((n) => ({
              date: String(n.date),
              hh: Math.max(0, Math.min(23, Number(n.hh) || 0)),
              mm: Math.max(0, Math.min(59, Number(n.mm) || 0)),
              title: String(n.title || '重要新闻提醒').slice(0, 80),
              body: String(n.body || '').slice(0, 300),
            }));
        }
        cfg.schedule = sc;
        await saveConfig(env, cfg);
        return json({ ok: true, schedule: cfg.schedule });
      }
      // 交易提醒：手动执行一次调度检查（管理员排障用，返回本次命中与投递结果）
      if (url.pathname === '/admin/api/schedule/run' && request.method === 'POST') {
        const now = Date.now();
        const sc = cfg.schedule || {};
        const events = withCustomNews(buildScheduleEvents(now), cfg);
        const hits = matchScheduleEvents(events, now);
        const delivered = [];
        if (sc.enabled !== false) {
          for (const e of hits) {
            if (sc[e.cat] === false) continue;
            if (!(await schedShouldSend(env, e.id, e.bjDate))) continue;
            const msg = { title: e.title, content: e.body, text: e.title + '\n' + e.body, image: null };
            const r = await deliverReminder(env, cfg, sc.targetId, msg);
            delivered.push({ id: e.id, title: e.title, ok: r.ok, detail: r.detail });
          }
        }
        return json({ ok: true, now: new Date(now).toISOString(), hitCount: hits.length,
          hits: hits.map((e) => ({ id: e.id, cat: e.cat, title: e.title, at: new Date(e.at).toISOString(), enabled: sc[e.cat] !== false })),
          delivered });
      }
      // 交易提醒：立即发送一条指定类型的示例，用于验证目标配置
      if (url.pathname === '/admin/api/schedule/test' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const samples = {
          session: { title: '亚盘开盘 · XAUUSD', body: '亚洲时段开始（北京时间 08:00），关注日内高低点形成。' },
          killzone: { title: '伦敦 Kill Zone 开启', body: '伦敦 Kill Zone（纽约 02:00）开始，欧洲机构资金入场。' },
          news: { title: '非农 NFP 公布', body: '美国非农就业数据（纽约 08:30），这是一条测试提醒。' },
        };
        const s = samples[body.kind] || samples.session;
        const msg = { title: s.title, content: s.body, text: s.title + '\n' + s.body, image: null };
        const r = await deliverReminder(env, cfg, (cfg.schedule || {}).targetId, msg);
        return json({ ok: r.ok, detail: r.detail, target: r.target || '' });
      }
      // 多密钥：保存自定义密钥数组（规范化字段，密钥 secret 保留原样，整包加密由 saveConfig 负责）
      if (url.pathname === '/admin/api/keys' && request.method === 'POST') {
        const body = await request.json();
        const list = Array.isArray(body.keys) ? body.keys : cfg.keys;
        cfg.keys = list
          .filter((k) => k && typeof k === 'object' && k.secret)
          .map((k) => {
            const out = { ...DEFAULT_KEY_FIELDS };
            out.id = String(k.id || Math.random().toString(36).slice(2, 10));
            out.secret = String(k.secret).trim();
            out.name = String(k.name || '').slice(0, 60);
            out.enabled = k.enabled !== false;
            ['groups', 'msgTemplate', 'titleRules', 'routeRules'].forEach((f) => {
              if (k[f] !== undefined && k[f] !== null) out[f] = String(k[f]);
            });
            return out;
          });
        await saveConfig(env, cfg);
        return json({ ok: true, keys: cfg.keys });
      }
      if (url.pathname === '/admin/api/targets' && request.method === 'POST') {
        const body = await request.json();
        const list = Array.isArray(body.targets) ? body.targets : cfg.targets;
        cfg.targets = list;
        await saveConfig(env, cfg);
        return json({ ok: true, targets: cfg.targets });
      }
      if (url.pathname === '/admin/api/settings' && request.method === 'POST') {
        const body = await request.json();
        cfg.settings = { ...cfg.settings, ...body };
        await saveConfig(env, cfg);
        return json({ ok: true, settings: cfg.settings });
      }
      if (url.pathname === '/admin/api/test' && request.method === 'POST') {
        const body = await request.json();
        const t = (cfg.targets || []).find((x) => x.id === body.id);
        if (!t) return json({ error: 'target not found' }, 404);
        const ad = ADAPTERS[t.type];
        if (!ad) return json({ error: 'unknown type' }, 400);
        // 用固定示例消息触发规则（below/above + {num}），并套用全局标题规则与正文模板，
        // 让「测试」按钮能直接展示规则套完后的最终效果，避免只能靠真实告警去试错。
        let msg = {
          title: DEFAULT_TITLE,
          content: 'Price is below 47472.43 (at 47466.44)',
          text: DEFAULT_TITLE + '\nPrice is below 47472.43 (at 47466.44)',
          image: null,
        };
        msg = applyTitleRules(msg, cfg.settings, origin);
        msg = applyMessageTemplate(msg, cfg.settings, origin);
        const ctx = { origin, hostImage: async () => null };
        let result;
        try {
          const r = await ad.send(t.config || {}, msg, ctx);
          result = { ok: !!r.ok, detail: r.detail || '' };
        } catch (e) {
          result = { ok: false, detail: String(e && e.message || e) };
        }
        // 同步更新目标健康状态（无论成功失败）
        await recordHealth(env, cfg, t.id, result.ok, result.detail);
        return json({ ...result, preview: { title: msg.title, content: msg.content } });
      }
      if (url.pathname === '/admin/api/logs' && request.method === 'DELETE') {
        if (env.KV) {
          // 兼容旧的单 key；当前日志为 log: 前缀分片，必须逐条删除，否则「清空」后刷新又回来。
          try { await env.KV.delete(KEY_LOGS); } catch { /* ignore */ }
          try {
            let cursor = null;
            do {
              const page = await env.KV.list({ prefix: LOG_PREFIX, ...(cursor ? { cursor } : {}) });
              const names = (page.keys || []).map((x) => x.name);
              for (let i = 0; i < names.length; i += 25) {
                await Promise.all(names.slice(i, i + 25).map((n) => env.KV.delete(n)));
              }
              cursor = page.list_complete ? null : (page.cursor || null);
            } while (cursor);
          } catch { /* 清理失败无害：日志有 TTL 兜底 */ }
        }
        return json({ ok: true });
      }
      if (url.pathname === '/admin/api/cleartargets' && request.method === 'POST') {
        cfg.targets = [];
        await saveConfig(env, cfg);
        return json({ ok: true });
      }
      // 配置导出：返回解密后的明文（已鉴权的管理员可见）。含目标凭据与密钥 secret，
      // 前端以文件下载呈现；响应加 no-store 避免进入缓存。
      if (url.pathname === '/admin/api/export' && request.method === 'GET') {
        const payload = {
          _format: 'push-relay-config-v1',
          exportedAt: new Date().toISOString(),
          targets: cfg.targets,
          keys: cfg.keys,
          settings: cfg.settings,
          schedule: cfg.schedule,
        };
        return jsonWithHeaders(payload, 200, { 'Cache-Control': 'no-store' });
      }
      // 配置导入：整体替换 targets/keys/settings。严格校验结构，未知字段忽略；
      // 导入后整包加密落库。主密钥 PUSH_SECRET 属环境变量，不在导入范围。
      if (url.pathname === '/admin/api/import' && request.method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        if (!body || typeof body !== 'object' || !Array.isArray(body.targets)) {
          return json({ error: 'invalid config: targets must be an array' }, 400);
        }
        const cleanTargets = body.targets
          .filter((t) => t && typeof t === 'object' && t.type && ADAPTERS[t.type])
          .map((t) => ({
            id: String(t.id || Math.random().toString(36).slice(2, 10)),
            name: String(t.name || '').slice(0, 80),
            type: String(t.type),
            enabled: t.enabled !== false,
            groups: Array.isArray(t.groups) ? t.groups.map(String) : String(t.groups || '').slice(0, 200),
            config: t.config && typeof t.config === 'object' ? t.config : {},
          }));
        const cleanKeys = (Array.isArray(body.keys) ? body.keys : [])
          .filter((k) => k && typeof k === 'object' && k.secret)
          .map((k) => ({
            ...DEFAULT_KEY_FIELDS,
            id: String(k.id || Math.random().toString(36).slice(2, 10)),
            secret: String(k.secret).trim(),
            name: String(k.name || '').slice(0, 60),
            enabled: k.enabled !== false,
            groups: String(k.groups || ''),
            msgTemplate: String(k.msgTemplate || ''),
            titleRules: String(k.titleRules || ''),
            routeRules: String(k.routeRules || ''),
          }));
        const cleanSettings = { ...DEFAULT_SETTINGS };
        if (body.settings && typeof body.settings === 'object') {
          for (const k of Object.keys(DEFAULT_SETTINGS)) {
            if (body.settings[k] !== undefined && body.settings[k] !== null) {
              cleanSettings[k] = typeof DEFAULT_SETTINGS[k] === 'number'
                ? Number(body.settings[k]) || 0
                : String(body.settings[k]);
            }
          }
        }
        const cleanSchedule = { ...DEFAULT_SCHEDULE };
        if (body.schedule && typeof body.schedule === 'object') {
          const s = body.schedule;
          if (typeof s.enabled === 'boolean') cleanSchedule.enabled = s.enabled;
          if (typeof s.targetId === 'string') cleanSchedule.targetId = s.targetId;
          ['sessions', 'killzones', 'news'].forEach((k) => {
            if (typeof s[k] === 'boolean') cleanSchedule[k] = s[k];
          });
          if (Array.isArray(s.customNews)) {
            cleanSchedule.customNews = s.customNews
              .filter((n) => n && /^\d{4}-\d{2}-\d{2}$/.test(String(n.date || '')))
              .slice(0, 50)
              .map((n) => ({
                date: String(n.date),
                hh: Math.max(0, Math.min(23, Number(n.hh) || 0)),
                mm: Math.max(0, Math.min(59, Number(n.mm) || 0)),
                title: String(n.title || '重要新闻提醒').slice(0, 80),
                body: String(n.body || '').slice(0, 300),
              }));
          }
        }
        cfg.targets = cleanTargets;
        cfg.keys = cleanKeys;
        cfg.settings = cleanSettings;
        cfg.schedule = cleanSchedule;
        await saveConfig(env, cfg);
        return json({ ok: true, targets: cleanTargets.length, keys: cleanKeys.length });
      }
      return json({ error: 'not found' }, 404);
    }

    // 管理界面（需会话；未登录跳转独立登录页）
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      if (!(await checkAdmin(env, request, url))) {
        return Response.redirect(new URL('/login', origin).toString(), 302);
      }
      return new Response(ADMIN_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }

    // 推送入口：/push/<secret>
    const prefix = routePushPath(url.pathname);
    if (prefix) {
      const cfg = await loadConfig(env);
      const keyCfg = matchKey(env, request, url, prefix, cfg.keys);
      if (!keyCfg) {
        return json({ ok: false, error: 'forbidden: bad or missing secret' }, 403);
      }
      let msg;
      try {
        msg = await parseIncoming(request);
      } catch (e) {
        return json({ ok: false, error: 'bad payload: ' + String(e && e.message || e) }, 400);
      }
      if (!msg.text && !msg.image) return json({ ok: false, error: 'empty message' }, 400);

      const explicitGroup = groupFromUrl(url, prefix);
      const { out, summary, hosted, group, msg: finalMsg } = await fanOut(env, msg, origin, explicitGroup, keyCfg);
      // 日志属于旁路能力，不能影响投递结果。Cloudflare KV 对同一个 key 有
      // 「每秒最多写 1 次」的限制，告警密集时 logs 这个 key 必然被限流。
      // 此时消息其实已经发出去了，若让异常冒出去会返回 500，发送端会误判
      // 失败并重试，造成重复推送 —— 所以这里吞掉异常，只打警告。
      try {
        await appendLog(env, {
          at: new Date().toISOString(),
          title: clip(finalMsg.title, 80),
          content: clip(finalMsg.content, 200),
          hasImage: !!finalMsg.image,
          imageBytes: finalMsg.image ? finalMsg.image.bytes.length : 0,
          group: group || '',
          keyName: keyCfg.__main__ ? '主密钥' : (keyCfg.name || '自定义密钥'),
          summary,
          results: out,
        });
      } catch (e) {
        console.warn('appendLog failed (不影响投递):', String(e && e.message || e));
      }
      return json({ ok: summary.failed === 0, summary, results: out, hosted: hosted.length, group: group || '', key: keyCfg.__main__ ? '主密钥' : (keyCfg.name || '自定义密钥') });
    }

    // 根路径：已登录进控制台，否则去登录页
    if (await checkAdmin(env, request, url)) {
      return Response.redirect(new URL('/admin', origin).toString(), 302);
    }
    return Response.redirect(new URL('/login', origin).toString(), 302);
  },
};

// ============================ 管理界面 ============================

/** 独立登录页：输入 ADMIN_TOKEN，换取签名会话 Cookie */
const LOGIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#ffffff">
<title>Push Relay · 登录</title>
<style>
  :root{--fg:#1f2328;--dim:#6b7280;--line:#e3e6ea;--pri:#2563eb;--err:#dc2626}
  *{box-sizing:border-box}
  html,body{min-height:100%}
  body{margin:0;background:#fff;color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;padding:24px 18px;padding-bottom:calc(24px + env(safe-area-inset-bottom))}
  .wrap{width:100%;max-width:380px}
  h1{font-size:22px;font-weight:600;letter-spacing:-.01em;margin:0 0 24px}
  label{display:block;font-size:13px;color:var(--dim);margin-bottom:8px}
  .pw{display:flex;gap:8px}
  input{flex:1;min-width:0;padding:12px 14px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--fg);font:inherit;outline:none}
  input:focus{border-color:var(--pri)}
  button{cursor:pointer;font:inherit;border:0;border-radius:8px;padding:12px 16px;background:var(--pri);color:#fff;font-weight:600}
  button.ghost{background:#fff;border:1px solid var(--line);color:var(--dim);font-weight:500}
  .pwbtn{flex:0 0 auto}
  .btn{width:100%;margin-top:16px;font-size:16px;padding:14px}
  button:disabled{opacity:.6;cursor:not-allowed}
  .msg{min-height:20px;margin-top:12px;font-size:13px;color:var(--err)}
  @media(max-width:480px){.wrap{max-width:100%}h1{font-size:20px;margin-bottom:20px}}
</style></head><body>
<div class="wrap">
  <h1>Push Relay 登录</h1>
  <label for="key">管理令牌</label>
  <div class="pw">
    <input id="key" type="password" placeholder="请输入 ADMIN_TOKEN" autocomplete="current-password" onkeydown="if(event.key==='Enter')login()">
    <button class="ghost pwbtn" type="button" onclick="togglePw()" id="eye">显示</button>
  </div>
  <button class="btn" onclick="login()" id="go">登 录</button>
  <div class="msg" id="msg"></div>
</div>
<script>
function togglePw(){var e=document.getElementById('key'),b=document.getElementById('eye');if(e.type==='password'){e.type='text';b.textContent='隐藏'}else{e.type='password';b.textContent='显示'}}
function setMsg(s,cls){var e=document.getElementById('msg');e.textContent=s||'';e.className='msg '+(cls||'')}
async function login(){
  var key=document.getElementById('key').value.trim();
  if(!key){setMsg('请输入管理令牌');return}
  var go=document.getElementById('go');go.disabled=true;go.textContent='登录中…';setMsg('');
  try{
    var r=await fetch('/admin/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:key})});
    var j=await r.json().catch(function(){return{}});
    if(r.ok&&j.ok){setMsg('登录成功，正在进入…');location.href='/admin'}
    else{setMsg('登录失败：'+(j.error||('HTTP '+r.status)));go.disabled=false;go.textContent='登 录'}
  }catch(e){setMsg('网络错误：'+e.message);go.disabled=false;go.textContent='登 录'}
}
</script>
</body></html>`;

/** 控制台：会话鉴权由 Cookie 承担，敏感字段打码显示，编辑时用密码框 */
const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#2563eb">
<title>Push Relay · 控制台</title>
<style>
  :root{--bg:#f6f7f9;--card:#fff;--line:#e3e6ea;--fg:#1f2328;--dim:#6b7280;--pri:#2563eb;--ok:#16a34a;--err:#dc2626}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;padding-bottom:env(safe-area-inset-bottom)}
  header{background:var(--card);border-bottom:1px solid var(--line);padding:12px 20px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;position:sticky;top:0;z-index:5}
  header h1{font-size:16px;margin:0;font-weight:600;flex:1;min-width:120px}
  main{max-width:1080px;margin:0 auto;padding:20px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px}
  .card h2{font-size:14px;margin:0 0 12px;font-weight:600;color:var(--dim);text-transform:uppercase;letter-spacing:.04em}
  input,select,textarea,button{font:inherit;padding:9px 11px;border:1px solid var(--line);border-radius:7px;background:#fff;color:var(--fg)}
  input,select,textarea{width:100%}
  textarea{min-height:60px;font-family:ui-monospace,Consolas,monospace;font-size:12px}
  button{cursor:pointer;background:var(--pri);color:#fff;border-color:var(--pri);white-space:nowrap}
  button.ghost{background:#fff;color:var(--fg);border-color:var(--line)}
  button.danger{background:#fff;color:var(--err);border-color:#f2c4c4}
  button:disabled{opacity:.5;cursor:not-allowed}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .grid{display:grid;grid-template-columns:150px 1fr;gap:8px 12px;align-items:center}
  .grid label{color:var(--dim);font-size:13px}
  .grid label.inline{display:inline-flex;align-items:center;gap:5px;margin-right:14px;color:var(--fg);cursor:pointer}
  .pw{display:flex;gap:6px;align-items:center}
  .pw input{flex:1;min-width:0}
  .pw button{flex:0 0 auto;padding:9px 12px;font-size:12px}
  .t{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;padding:12px 0;border-bottom:1px solid var(--line)}
  .t:last-child{border-bottom:0}
  .t .meta{font-size:12px;color:var(--dim);word-break:break-all}
  .pill{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--dim);margin-left:6px}
  .ok{color:var(--ok)}.err{color:var(--err)}
  .hint{font-size:12px;color:var(--dim);margin-top:6px}
  code{background:#f0f2f5;padding:1px 5px;border-radius:4px;font-size:12px;word-break:break-all}
  details{border:1px solid var(--line);border-radius:8px;margin-top:12px;background:#fafbfc}
  details summary{cursor:pointer;padding:10px 12px;font-size:13px;color:var(--pri);font-weight:500;user-select:none}
  details .ref{padding:0 12px 12px}
  .ref table{width:100%;border-collapse:collapse;font-size:12px}
  .ref th,.ref td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
  .ref th{color:var(--dim);font-weight:600}
  .ref code{white-space:nowrap}
  .ref .eg{color:var(--dim)}
  dialog{border:1px solid var(--line);border-radius:12px;padding:0;max-width:620px;width:92%}
  dialog::backdrop{background:rgba(0,0,0,.35)}
  .dlg-h{padding:14px 18px;border-bottom:1px solid var(--line);font-weight:600}
  .dlg-b{padding:18px;max-height:60vh;overflow:auto}
  .dlg-f{padding:14px 18px;border-top:1px solid var(--line);display:flex;justify-content:flex-end;gap:8px}
  pre{background:#0f172a;color:#e2e8f0;padding:10px;border-radius:8px;overflow:auto;font-size:12px;max-height:260px}
  .log{border-bottom:1px solid var(--line);padding:10px 0;font-size:13px}
  .log:last-child{border-bottom:0}
  .eye-off{filter:grayscale(1);opacity:.7}
  @media(max-width:640px){
    header{padding:10px 14px}
    header h1{font-size:15px}
    main{padding:14px}
    .card{padding:14px}
    .grid{grid-template-columns:1fr;gap:2px}
    .grid label{margin-top:8px}
    .t{flex-direction:column;gap:10px}
    .t>.row{width:100%}
    .t>.row button{flex:1}
    dialog{width:100%;max-width:100%;height:100%;max-height:100%;margin:0;border-radius:0}
    .dlg-b{max-height:none;flex:1}
    .dlg-f button{flex:1}
    .btn-block{width:100%}
  }
</style></head><body>
<header>
  <h1>Push Relay · 控制台</h1>
  <span id="status" class="hint" style="margin:0"></span>
  <button class="ghost" onclick="logout()">退出登录</button>
</header>
<main>
  <div class="card">
    <h2>Webhook 接收地址</h2>
    <div class="row"><code id="pushurl">载入后显示</code>
      <button class="ghost" onclick="copyUrl()">复制</button></div>
  </div>

  <div class="card">
    <h2>推送密钥 <span id="keycnt" class="pill"></span></h2>
    <div class="hint" style="margin-bottom:10px">每个密钥可独立配置目标分组 / 标题规则 / 正文模板 / 关键词路由。主密钥使用下方「消息模板与路由」的全局配置。</div>
    <div id="keys"></div>
    <div class="row" style="margin-top:12px">
      <button onclick="openKeyAdd()">+ 添加密钥</button>
    </div>
  </div>

  <div class="card">
    <h2>推送目标 <span id="cnt" class="pill"></span></h2>
    <div id="targets"></div>
    <div class="row" style="margin-top:14px">
      <button onclick="openAdd()">+ 添加目标</button>
      <button class="ghost" onclick="testAll()">全部测试</button>
      <button class="ghost" onclick="exportConfig()">导出配置</button>
      <button class="ghost" onclick="document.getElementById('import_file').click()">导入配置</button>
      <input type="file" id="import_file" accept="application/json,.json" style="display:none" onchange="importConfig(this)">
    </div>
  </div>

  <div class="card">
    <h2>交易提醒 <span class="pill">XAUUSD · 周一至周五</span></h2>
    <div class="hint" style="margin-bottom:10px">
      定时推送盘口开收、ICT Kill Zone 与重大新闻。盘口按<b>北京时间</b>固定；Kill Zone / 新闻按<b>纽约时间</b>定义并自动处理美国夏令时。Cron 每分钟检查一次，同一事件当天只发一次。
    </div>
    <div class="grid">
      <label>启用提醒</label>
      <div><label class="inline"><input type="checkbox" id="sc_enabled"> 开启定时推送</label></div>
      <label>推送目标</label>
      <div><select id="sc_target"></select><div class="hint">留空默认推到第一个启用目标。建议用专用目标或密钥便于分组。</div></div>
      <label>提醒类别</label>
      <div>
        <label class="inline"><input type="checkbox" id="sc_sessions"> 盘口开收（亚/欧/美盘）</label>
        <label class="inline"><input type="checkbox" id="sc_killzones"> ICT Kill Zone（5 个时段开启）</label>
        <label class="inline"><input type="checkbox" id="sc_news"> 重大新闻（非农/FOMC/初请）</label>
      </div>
    </div>
    <details style="margin:10px 0">
      <summary class="hint" style="cursor:pointer">内置时刻表（点击展开）</summary>
      <div class="hint" style="line-height:1.9;margin-top:6px">
        <b>盘口（北京）</b>：08:00 亚盘开盘 · 15:00 亚盘收/欧盘开 · 20:00 欧盘收 · 20:30 美盘开 · 04:00 美盘收<br>
        <b>Kill Zone（纽约）</b>：20:00 亚洲 · 02:00 伦敦 · 07:00 纽约AM · 10:00 伦敦收 · 13:30 纽约PM<br>
        <b>新闻</b>：非农=每月第一个周五 08:30 ET · FOMC=2026 年 8 次决定日 14:00 ET · 初请=每周四 08:30 ET
      </div>
    </details>
    <label class="hint">自定义新闻（北京时间，每行一条：<code>YYYY-MM-DD HH:MM 标题</code>；如 CPI）</label>
    <textarea id="sc_custom" rows="3" placeholder="2026-12-10 20:30 CPI 消费者物价指数&#10;2027-01-13 21:30 CPI 消费者物价指数"></textarea>
    <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:6px">
      <button onclick="saveSchedule()">保存提醒设置</button>
      <button class="ghost" onclick="testSchedule('session')">测试·盘口</button>
      <button class="ghost" onclick="testSchedule('killzone')">测试·KZ</button>
      <button class="ghost" onclick="testSchedule('news')">测试·新闻</button>
    </div>
  </div>

  <div class="card">
    <h2>消息模板与路由</h2>
    <div class="grid">
      <label>标题规则</label>
      <div><textarea id="set_titlerules" placeholder="每行一条：关键词 => 标题模板&#10;例如：below => 价格低于{num}&#10;      above => 价格高于{num}"></textarea>
        <div class="hint">标题/正文命中关键词时，按模板重写标题（{num} 从正文抓数字）；都不命中则保持原标题。留空不启用。</div>
      </div>
      <label>正文模板</label>
      <div><textarea id="set_tpl" placeholder="留空 = 保持发送端原文。例：{time} {title}\n{content}\n—— 来自 {from}"></textarea>
        <div class="hint">按模板重新排版正文，对所有目标生效。\n 表示换行。留空不启用。</div>
      </div>
      <label>关键词路由</label>
      <div><textarea id="set_rules" placeholder="每行一条：关键词 => 分组名&#10;例如：告警 => 运营群"></textarea>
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
    <div class="row" style="margin-top:12px"><button onclick="saveSettings()">保存设置</button></div>
  </div>

  <div class="card">
    <h2>最近推送记录</h2>
    <div class="row" style="margin-bottom:10px">
      <button class="ghost" onclick="loadLogs()">刷新</button>
      <button class="danger" onclick="clearLogs()">清空</button>
    </div>
    <div id="logs"></div>
  </div>
</main>

<dialog id="dlg">
  <div class="dlg-h" id="dlgTitle">添加目标</div>
  <div class="dlg-b">
    <div class="grid">
      <label>名称</label><input id="f_name" placeholder="例如：我的企微群">
      <label>类型</label><select id="f_type" onchange="renderFields()"></select>
      <label>启用</label><select id="f_enabled"><option value="1">启用</option><option value="0">停用</option></select>
      <label>分组</label><input id="f_groups" placeholder="例如：告警,日常（逗号分隔；留空=默认分组）">
    </div>
    <div id="f_fields" style="margin-top:12px"></div>
  </div>
  <div class="dlg-f">
    <button class="ghost" onclick="dlg.close()">取消</button>
    <button onclick="saveTarget()">保存</button>
  </div>
</dialog>

<dialog id="keydlg">
  <div class="dlg-h" id="keyDlgTitle">添加密钥</div>
  <div class="dlg-b">
    <div class="grid">
      <label>名称</label><input id="k_name" placeholder="例如：价格监控（留空自动生成）">
      <label>密钥</label>
      <div class="pw"><input id="k_secret" placeholder="推送时使用的密钥" autocomplete="off"><button type="button" class="ghost" onclick="genSecret()">生成</button></div>
      <label>启用</label><select id="k_enabled"><option value="1">启用</option><option value="0">停用</option></select>
      <label>默认分组</label><input id="k_groups" placeholder="例如：告警（留空=全量；可用 /push/密钥/分组 临时指定）">
      <label>标题规则</label>
      <div><textarea id="k_titlerules" placeholder="每行：关键词 => 标题模板&#10;例：below => 价格低于{num}"></textarea>
        <div class="hint">留空=继承全局；填内容=只用本密钥规则（清空即关闭）。{num} 抓正文数字。</div></div>
      <label>正文模板</label>
      <div><textarea id="k_tpl" placeholder="例：【{time}】{title}\n{content}"></textarea>
        <div class="hint">留空=继承全局；填内容=只用本密钥模板（清空即关闭）。\n 换行。</div></div>
      <label>关键词路由</label>
      <div><textarea id="k_rules" placeholder="每行：关键词 => 分组名"></textarea>
        <div class="hint">留空=继承全局；填内容=只用本密钥规则（清空即关闭）。</div></div>
    </div>
    <div class="hint" style="margin-top:10px">三项配置留空表示继承全局设置；一旦填入内容则本密钥独立使用（即使内容清空也是"关闭"，不会回退全局）。占位符用法见控制台下方速查表。</div>
  </div>
  <div class="dlg-f">
    <button class="ghost" onclick="keydlg.close()">取消</button>
    <button onclick="saveKey()">保存</button>
  </div>
</dialog>

<script>
var STATE=null, EDIT=null, KEYEDIT=null, REVEAL={}, KEYREVEAL={};

// ---------- 交易提醒 ----------
function fillSchedule(sc){
  document.getElementById('sc_enabled').checked=sc.enabled!==false;
  document.getElementById('sc_sessions').checked=sc.sessions!==false;
  document.getElementById('sc_killzones').checked=sc.killzones!==false;
  document.getElementById('sc_news').checked=sc.news!==false;
  var ts=STATE.targets||[];
  var sel=document.getElementById('sc_target');
  sel.innerHTML='<option value="">（默认：第一个启用目标）</option>'
    +ts.map(function(t){return '<option value="'+h(t.id)+'"'+((sc.targetId===t.id)?' selected':'')+'>'+h(t.name||t.type)+'</option>'}).join('');
  var lines=(sc.customNews||[]).map(function(n){
    var hh=String(n.hh||0).padStart(2,'0'), mm=String(n.mm||0).padStart(2,'0');
    return n.date+' '+hh+':'+mm+' '+(n.title||'');
  });
  document.getElementById('sc_custom').value=lines.join('\n');
}
function parseCustomNews(txt){
  return String(txt||'').split('\n').map(function(l){return l.trim()}).filter(Boolean).map(function(line){
    var m=line.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s+(.+)$/);
    if(!m) return null;
    return {date:m[1],hh:Number(m[2]),mm:Number(m[3]),title:m[4].trim()};
  }).filter(Boolean);
}
async function saveSchedule(){
  var body={
    enabled:document.getElementById('sc_enabled').checked,
    targetId:document.getElementById('sc_target').value,
    sessions:document.getElementById('sc_sessions').checked,
    killzones:document.getElementById('sc_killzones').checked,
    news:document.getElementById('sc_news').checked,
    customNews:parseCustomNews(document.getElementById('sc_custom').value)
  };
  var r=await fetch(api('schedule'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.status===401){location.href='/login';return}
  if(r.ok){var j=await r.json();STATE.schedule=j.schedule;setMsg('提醒设置已保存','ok')}
  else setMsg('保存失败 HTTP '+r.status,'err');
}
async function testSchedule(kind){
  setMsg('发送测试提醒...');
  var r=await fetch(api('schedule/test'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:kind})});
  if(r.status===401){location.href='/login';return}
  var j=await r.json().catch(function(){return{}});
  setMsg(j.ok?('测试已推送 → '+(j.target||'目标')):('测试失败：'+(j.detail||('HTTP '+r.status))), j.ok?'ok':'err');
}
function h(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function api(q){return '/admin/api/'+q}
function setMsg(s,cls){var e=document.getElementById('status');e.textContent=s||'';e.className='hint '+(cls||'')}
function mask(s){s=String(s==null?'':s);if(!s)return'';return s.length<=8?'••••••':s.slice(0,4)+'••••'+s.slice(-4)}

async function boot(){
  setMsg('载入中...');
  try{
    var r=await fetch(api('state'));
    if(r.status===401){location.href='/login';return}
    if(!r.ok) throw new Error('HTTP '+r.status);
    STATE=await r.json();
    document.getElementById('pushurl').textContent=location.origin+STATE.pushPath;
    document.getElementById('set_titlerules').value=STATE.settings.titleRules||'';
    document.getElementById('set_tpl').value=STATE.settings.msgTemplate||'';
    document.getElementById('set_rules').value=STATE.settings.routeRules||'';
    var sel=document.getElementById('f_type');
    sel.innerHTML=Object.keys(STATE.types).map(function(k){return '<option value="'+k+'">'+h(STATE.types[k].label)+'</option>'}).join('');
    fillSchedule(STATE.schedule||{});
    renderKeys(); renderTargets(); renderLogs(STATE.logs);
    setMsg('已载入 · '+STATE.targets.length+' 个目标 / '+((STATE.keys||[]).length+1)+' 个密钥','ok');
  }catch(e){ setMsg('载入失败：'+e.message,'err') }
}

function healthPill(id){
  var h=(STATE.health||{})[id]; if(!h||!h.lastAt)return '';
  var ok=h.lastStatus==='ok';
  var when=new Date(h.lastAt).toLocaleString('zh-CN');
  var cnt='成功 '+(h.okCount||0)+' / 失败 '+(h.failCount||0);
  var err=ok?'':' · '+h(h.lastError||'');
  return '<div class="meta"><span class="pill '+(ok?'ok':'err')+'">'+(ok?'● 最近成功':'● 最近失败')
    +'</span> '+h(when+' · '+cnt+err)+'</div>';
}
function renderTargets(){
  var box=document.getElementById('targets');
  var ts=STATE.targets||[];
  document.getElementById('cnt').textContent=ts.length+' 个';
  if(!ts.length){box.innerHTML='<div class="hint">还没有目标。点下面的「添加目标」开始配置。</div>';return}
  box.innerHTML=ts.map(function(t){
    var def=STATE.types[t.type]||{};
    var lab=def.label||t.type;
    var fields=def.fields||[];
    var keys=fields.filter(function(f){return t.config&&t.config[f.key]}).map(function(f){
      var show=REVEAL[t.id+'|'+f.key];
      var v=(f.sensitive&&!show)?mask(t.config[f.key]):String(t.config[f.key]).slice(0,80);
      return h(f.label||f.key)+'='+h(v);
    }).join(' · ');
    return '<div class="t"><div style="flex:1;min-width:0"><b>'+h(t.name||lab)+'</b>'
      +'<span class="pill">'+h(lab)+'</span>'
      +'<span class="pill '+(t.enabled===false?'err':'ok')+'">'+(t.enabled===false?'停用':'启用')+'</span>'
      +((t.groups&&t.groups.length)?'<span class="pill">分组: '+h(Array.isArray(t.groups)?t.groups.join(','):t.groups)+'</span>':'')
      +'<div class="meta">'+keys+'</div>'
      +healthPill(t.id)
      +'<div class="meta" id="tr_'+h(t.id)+'"></div></div>'
      +'<div class="row">'
      +'<button class="ghost" onclick="toggleReveal(&quot;'+h(t.id)+'&quot;)">'+(hasSensitive(t.type)?'显示密钥':'详情')+'</button>'
      +'<button class="ghost" onclick="testOne(&quot;'+h(t.id)+'&quot;)">测试</button>'
      +'<button class="ghost" onclick="toggle(&quot;'+h(t.id)+'&quot;)">'+(t.enabled===false?'启用':'停用')+'</button>'
      +'<button class="ghost" onclick="openEdit(&quot;'+h(t.id)+'&quot;)">编辑</button>'
      +'<button class="danger" onclick="del(&quot;'+h(t.id)+'&quot;)">删除</button></div></div>';
  }).join('');
}
// ---------- 多密钥管理 ----------
function keyCfgSummary(k){
  var parts=[];
  if(k.groups)parts.push('分组:'+k.groups);
  if(k.titleRules)parts.push('标题规则');
  if(k.msgTemplate)parts.push('正文模板');
  if(k.routeRules)parts.push('路由规则');
  return parts.length?parts.join(' · '):'继承全局配置';
}
function renderKeys(){
  var box=document.getElementById('keys');
  var keys=STATE.keys||[];
  document.getElementById('keycnt').textContent=(keys.length+1)+' 个';
  var main='<div class="t"><div style="flex:1;min-width:0"><b>主密钥</b>'
    +'<span class="pill">环境变量</span><span class="pill ok">启用</span>'
    +'<div class="meta">地址: '+h(location.origin+STATE.pushPath)+'</div>'
    +'<div class="meta">配置: 继承全局消息模板与路由</div></div>'
    +'<div class="row"><button class="ghost" onclick="copyMainUrl()">复制地址</button></div></div>';
  var rows=keys.map(function(k){
    var show=KEYREVEAL[k.id];
    var sec=show?k.secret:mask(k.secret);
    return '<div class="t"><div style="flex:1;min-width:0"><b>'+h(k.name||'未命名密钥')+'</b>'
      +'<span class="pill '+(k.enabled===false?'err':'ok')+'">'+(k.enabled===false?'停用':'启用')+'</span>'
      +'<div class="meta">密钥: <code>'+h(sec)+'</code></div>'
      +'<div class="meta">地址: '+h(location.origin+'/push/'+k.secret)+'</div>'
      +'<div class="meta">'+h(keyCfgSummary(k))+'</div></div>'
      +'<div class="row">'
      +'<button class="ghost" onclick="toggleKeyReveal(&quot;'+h(k.id)+'&quot;)">'+(show?'隐藏':'显示')+'</button>'
      +'<button class="ghost" onclick="copyKeyUrl(&quot;'+h(k.id)+'&quot;)">复制地址</button>'
      +'<button class="ghost" onclick="toggleKey(&quot;'+h(k.id)+'&quot;)">'+(k.enabled===false?'启用':'停用')+'</button>'
      +'<button class="ghost" onclick="openKeyEdit(&quot;'+h(k.id)+'&quot;)">编辑</button>'
      +'<button class="danger" onclick="delKey(&quot;'+h(k.id)+'&quot;)">删除</button></div></div>';
  }).join('');
  box.innerHTML=main+(rows||'<div class="hint" style="padding-top:10px">还没有自定义密钥。主密钥始终可用；添加密钥可给不同来源独立配置路由与模板。</div>');
}
function toggleKeyReveal(id){KEYREVEAL[id]=!KEYREVEAL[id];renderKeys()}
function genSecret(){
  var a=new Uint8Array(16);(crypto.getRandomValues?crypto.getRandomValues(a):a);
  var s=Array.from(a).map(function(b){return ('0'+b.toString(16)).slice(-2)}).join('');
  document.getElementById('k_secret').value=s;
}
function openKeyAdd(){
  KEYEDIT=null;document.getElementById('keyDlgTitle').textContent='添加密钥';
  ['k_name','k_secret','k_groups','k_titlerules','k_tpl','k_rules'].forEach(function(id){document.getElementById(id).value=''});
  document.getElementById('k_enabled').value='1';genSecret();keydlg.showModal();
}
function openKeyEdit(id){
  var k=(STATE.keys||[]).find(function(x){return x.id===id});if(!k)return;
  KEYEDIT=k;document.getElementById('keyDlgTitle').textContent='编辑密钥';
  document.getElementById('k_name').value=k.name||'';
  document.getElementById('k_secret').value=k.secret||'';
  document.getElementById('k_enabled').value=k.enabled===false?'0':'1';
  document.getElementById('k_groups').value=k.groups||'';
  document.getElementById('k_titlerules').value=k.titleRules||'';
  document.getElementById('k_tpl').value=k.msgTemplate||'';
  document.getElementById('k_rules').value=k.routeRules||'';
  keydlg.showModal();
}
async function saveKey(){
  var k={
    name:document.getElementById('k_name').value.trim(),
    secret:document.getElementById('k_secret').value.trim(),
    enabled:document.getElementById('k_enabled').value==='1',
    groups:document.getElementById('k_groups').value.trim(),
    titleRules:document.getElementById('k_titlerules').value,
    msgTemplate:document.getElementById('k_tpl').value,
    routeRules:document.getElementById('k_rules').value,
    id:(KEYEDIT&&KEYEDIT.id)||''
  };
  if(!k.secret){setMsg('密钥不能为空','err');return}
  var dup=(STATE.keys||[]).some(function(x){return x.secret===k.secret&&x.id!==k.id})||k.secret===STATE.pushPath.replace('/push/','');
  if(dup){setMsg('密钥与已有密钥重复','err');return}
  var keys=STATE.keys?STATE.keys.slice():[];
  if(KEYEDIT){var i=keys.findIndex(function(x){return x.id===KEYEDIT.id});if(i>=0)keys[i]=k;else keys.push(k)}
  else{k.id=Math.random().toString(36).slice(2,10);keys.push(k)}
  var r=await fetch(api('keys'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:keys})});
  if(r.status===401){location.href='/login';return}
  if(r.ok){var j=await r.json();STATE.keys=j.keys;keydlg.close();renderKeys();setMsg('密钥已保存（加密存储）','ok')}
  else setMsg('保存失败 HTTP '+r.status,'err');
}
async function delKey(id){if(!confirm('确认删除这个密钥？使用它的发送端将立即失效。'))return;
  var keys=(STATE.keys||[]).filter(function(x){return x.id!==id});
  var r=await fetch(api('keys'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:keys})});
  if(r.ok){var j=await r.json();STATE.keys=j.keys;renderKeys();setMsg('已删除','ok')}}
async function toggleKey(id){
  var k=(STATE.keys||[]).find(function(x){return x.id===id});if(!k)return;
  k.enabled=(k.enabled===false);
  var r=await fetch(api('keys'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:STATE.keys})});
  if(r.ok){var j=await r.json();STATE.keys=j.keys;renderKeys()}}
function copyMainUrl(){navigator.clipboard.writeText(location.origin+STATE.pushPath);setMsg('已复制主密钥地址','ok')}
function copyKeyUrl(id){var k=(STATE.keys||[]).find(function(x){return x.id===id});if(k){navigator.clipboard.writeText(location.origin+'/push/'+k.secret);setMsg('已复制密钥地址','ok')}}
function hasSensitive(type){var f=(STATE.types[type]||{}).fields||[];return f.some(function(x){return x.sensitive})}
function toggleReveal(id){var t=STATE.targets.find(function(x){return x.id===id});if(!t)return;var f=(STATE.types[t.type]||{}).fields||[];var any=f.some(function(x){return x.sensitive&&REVEAL[id+'|'+x.key]});f.forEach(function(x){if(x.sensitive)REVEAL[id+'|'+x.key]=!any});renderTargets()}

function renderFields(prefill){
  var type=document.getElementById('f_type').value;
  var def=STATE.types[type]; if(!def) return;
  document.getElementById('f_fields').innerHTML='<div class="grid">'+def.fields.map(function(f){
    var v=prefill&&prefill[f.key]!=null?prefill[f.key]:(f.def||'');
    var inp;
    // 顺序很关键：长文本 > 地址 > 密钥。
    // 地址类（webhook/url/base_url）用可见的普通文本框，避免密码管理器劫持粘贴；
    // 长文本（headers/body）用 textarea，否则 JSON/模板只能单行输入。
    if(f.long){
      inp='<textarea id="c_'+f.key+'" rows="4" '+(f.required?'required':'')+' placeholder="'+h(f.ph||'')+'" spellcheck="false">'+h(v)+'</textarea>';
    }else if(f.url){
      inp='<input id="c_'+f.key+'" type="text" inputmode="url" value="'+h(v)+'" '+(f.required?'required':'')+' placeholder="'+h(f.ph||'')+'" autocomplete="off" spellcheck="false">';
    }else if(f.sensitive){
      inp='<div class="pw"><input id="c_'+f.key+'" type="password" value="'+h(v)+'" '+(f.required?'required':'')+' placeholder="'+h(f.ph||'')+'" autocomplete="new-password"><button type="button" class="ghost" onclick="toggleField(&quot;'+f.key+'&quot;)">显示</button></div>';
    }else{
      inp='<input id="c_'+f.key+'" '+(f.required?'required':'')+' value="'+h(v)+'" placeholder="'+h(f.ph||'')+'">';
    }
    return '<label>'+h(f.label)+(f.required?' *':'')+'</label>'+inp;
  }).join('')+'</div>'+(def.image?'<div class="hint">该平台支持图片：'+({native:'直接上传',url:'转图片链接后附带'}[def.image]||'')+'</div>':'<div class="hint">该平台不支持图片，只发文字。</div>');
}
function toggleField(k){var e=document.getElementById('c_'+k),b=e.nextElementSibling;if(e.type==='password'){e.type='text';b.textContent='隐藏'}else{e.type='password';b.textContent='显示'}}

function openAdd(){
  EDIT=null; document.getElementById('dlgTitle').textContent='添加目标';
  document.getElementById('f_name').value=''; document.getElementById('f_enabled').value='1';
  document.getElementById('f_groups').value='';
  renderFields(null); dlg.showModal();
}
function openEdit(id){
  var t=STATE.targets.find(function(x){return x.id===id}); if(!t) return;
  EDIT=t; document.getElementById('dlgTitle').textContent='编辑目标';
  document.getElementById('f_name').value=t.name||'';
  document.getElementById('f_type').value=t.type;
  document.getElementById('f_enabled').value=t.enabled===false?'0':'1';
  document.getElementById('f_groups').value=Array.isArray(t.groups)?t.groups.join(','):(t.groups||'');
  renderFields(t.config||{}); dlg.showModal();
}
function collect(){
  var type=document.getElementById('f_type').value, cfg={};
  STATE.types[type].fields.forEach(function(f){
    var el=document.getElementById('c_'+f.key); if(el) cfg[f.key]=el.value.trim();
  });
  var g=document.getElementById('f_groups').value.split(/[,，]/).map(function(s){return s.trim()}).filter(Boolean);
  return {name:document.getElementById('f_name').value.trim(),type:type,
          enabled:document.getElementById('f_enabled').value==='1',groups:g,config:cfg};
}
async function saveSettings(){
  var body={titleRules:document.getElementById('set_titlerules').value,msgTemplate:document.getElementById('set_tpl').value,routeRules:document.getElementById('set_rules').value};
  var r=await fetch(api('settings'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(r.status===401){location.href='/login';return}
  if(r.ok){STATE.settings=Object.assign(STATE.settings,body);setMsg('设置已保存','ok')}
  else setMsg('保存失败 HTTP '+r.status,'err');
}
async function saveTarget(){
  var t=collect(); if(!t.name) t.name=STATE.types[t.type].label;
  if(EDIT){ t.id=EDIT.id; var i=STATE.targets.indexOf(EDIT); STATE.targets[i]=t }
  else { t.id=Math.random().toString(36).slice(2,10); STATE.targets.push(t) }
  await pushTargets(); dlg.close(); renderTargets(); setMsg('已保存（凭据已加密存储）','ok');
}
async function pushTargets(){
  var r=await fetch(api('targets'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({targets:STATE.targets})});
  if(r.status===401){location.href='/login';return}
  if(!r.ok) setMsg('保存失败 HTTP '+r.status,'err');
}
async function del(id){ if(!confirm('确认删除这个目标？')) return;
  STATE.targets=STATE.targets.filter(function(x){return x.id!==id}); await pushTargets(); renderTargets(); setMsg('已删除','ok') }
async function toggle(id){ var t=STATE.targets.find(function(x){return x.id===id});
  t.enabled=(t.enabled===false); await pushTargets(); renderTargets() }
async function testOne(id){
  var el=document.getElementById('tr_'+id); if(el) el.innerHTML='测试中...';
  var r=await fetch(api('test'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id})});
  var j=await r.json().catch(function(){return{}});
  var out='<span class="'+(j.ok?'ok':'err')+'">'+(j.ok?'投递成功':'失败')+'</span> '+(j.detail?'· '+h(j.detail):'');
  if(j.preview) out+='<div class="meta">示例标题：'+h(j.preview.title)+'</div><div class="meta">示例正文：'+h(j.preview.content)+'</div>';
  if(el) el.innerHTML=out;
}
async function testAll(){ for(var i=0;i<STATE.targets.length;i++){ await testOne(STATE.targets[i].id) } }
function renderLogs(logs){
  var box=document.getElementById('logs');
  if(!logs||!logs.length){box.innerHTML='<div class="hint">暂无记录</div>';return}
  box.innerHTML=logs.map(function(l){
    var s=l.summary||{};
    var detail=(l.results||[]).map(function(r){return '<span class="'+(r.ok?'ok':'err')+'">'+h(r.name)+'</span>'}).join(' ');
    return '<div class="log"><b>'+h(l.title||'(无标题)')+'</b> <span class="pill">'+h(new Date(l.at).toLocaleString('zh-CN'))+'</span>'
      +(l.hasImage?'<span class="pill">含图 '+Math.round((l.imageBytes||0)/1024)+'KB</span>':'')
      +'<div class="meta">成功 '+(s.ok||0)+'/'+(s.total||0)+' · '+detail+'</div>'
      +'<div class="meta">'+h(l.content||'')+'</div></div>';
  }).join('');
}
async function loadLogs(){ var r=await fetch(api('state'));if(r.status===401){location.href='/login';return} var j=await r.json(); renderLogs(j.logs) }
async function clearLogs(){ if(!confirm('清空推送记录？')) return;
  await fetch(api('logs'),{method:'DELETE'}); loadLogs() }
async function exportConfig(){
  var r=await fetch(api('export'));
  if(r.status===401){location.href='/login';return}
  if(!r.ok){setMsg('导出失败 HTTP '+r.status,'err');return}
  var text=await r.text();
  var blob=new Blob([text],{type:'application/json'});
  var a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download='push-relay-config-'+new Date().toISOString().slice(0,10)+'.json';
  document.body.appendChild(a);a.click();a.remove();
  setTimeout(function(){URL.revokeObjectURL(a.href)},1000);
  setMsg('配置已导出（含密钥，请妥善保管）','ok');
}
async function importConfig(input){
  var f=input.files&&input.files[0]; input.value='';
  if(!f)return;
  var txt;
  try{txt=await f.text()}catch(e){setMsg('读取文件失败','err');return}
  var data;
  try{data=JSON.parse(txt)}catch(e){setMsg('不是合法 JSON','err');return}
  if(!data||!Array.isArray(data.targets)){setMsg('配置格式不对：缺少 targets 数组','err');return}
  if(!confirm('导入将覆盖当前全部目标、密钥和设置（主密钥不受影响）。确认继续？'))return;
  var r=await fetch(api('import'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  if(r.status===401){location.href='/login';return}
  var j=await r.json().catch(function(){return {}});
  if(r.ok){setMsg('导入成功：'+j.targets+' 个目标 / '+j.keys+' 个密钥','ok');boot()}
  else setMsg('导入失败：'+(j.error||('HTTP '+r.status)),'err');
}
function copyUrl(){ navigator.clipboard.writeText(document.getElementById('pushurl').textContent); setMsg('已复制','ok') }
async function logout(){ await fetch(api('logout'),{method:'POST'}); location.href='/login' }
boot();
</script></body></html>`;
