/**
 * 本地测试：桩掉 fetch 与 KV，验证 Worker 的各条链路实际发出的请求是否正确。
 * 运行：node test/run.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src', 'index.js');
const TMP = path.join(__dirname, '_worker_under_test.mjs');

// 复制一份并额外导出内部函数，便于直接断言
fs.writeFileSync(TMP, fs.readFileSync(SRC, 'utf8')
  + '\nexport { md5, parseIncoming, makeSession, verifySession, sealConfig, unsealConfig, isSensitiveField, isUrlField, isLongField, normalizeWebhook, renderTemplate, extractNums, applyTitleRules, applyMessageTemplate, detectGroupByRules, targetGroups, checkSecret, matchKey, groupFromUrl, fetchOut, fetchOnce, recordHealth, usDstAt, nyToUtc, bjToUtc, schedBjDate, schedFirstFriday, schedNthWeekday, buildScheduleEvents, matchScheduleEvents, withCustomNews, SCHED_SESSIONS, SCHED_KZ, SCHED_FOMC_2026 };\n');
const mod = await import('file://' + TMP.replace(/\\/g, '/'));
const worker = mod.default;

// ---------------- 断言工具 ----------------
let pass = 0, fail = 0;
const results = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; results.push(`  ✓ ${name}`); }
  else { fail++; results.push(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
}
function section(t) { results.push(`\n[${t}]`); }

// ---------------- 假 KV ----------------
function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    async get(k, type) {
      if (!m.has(k)) return null;
      const v = m.get(k);
      if (type === 'json') return JSON.parse(v);
      if (type === 'arrayBuffer') {
        const b = typeof v === 'string' ? Buffer.from(v) : v;
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      }
      return v;
    },
    async put(k, v, opts) { m.set(k, v); void opts; },
    async delete(k) { m.delete(k); },
    async list({ prefix } = {}) {
      const keys = [...m.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys };
    },
  };
}

// ---------------- 假 fetch：按 URL 返回不同响应并记录请求 ----------------
const seen = [];
function installFetch() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const rec = { url: u, method: init.method || 'GET', headers: init.headers, body: init.body };
    seen.push(rec);

    const J = (o, status = 200) => new Response(JSON.stringify(o), { status });

    if (u.includes('qyapi.weixin.qq.com/cgi-bin/gettoken')) return J({ errcode: 0, access_token: 'AT_TEST' });
    if (u.includes('qyapi.weixin.qq.com/cgi-bin/media/upload')) return J({ errcode: 0, media_id: 'MEDIA_TEST' });
    if (u.includes('qyapi.weixin.qq.com')) return J({ errcode: 0, errmsg: 'ok' });
    if (u.includes('oapi.dingtalk.com/robot/send')) return J({ errcode: 0 });
    if (u.includes('open.feishu.cn')) return J({ code: 0, StatusCode: 0 });
    if (u.includes('api.telegram.org')) return J({ ok: true, result: { message_id: 1 } });
    if (u.includes('api.day.app')) return J({ code: 200 });
    if (u.includes('sctapi.ftqq.com')) return J({ code: 0 });
    if (u.includes('push.ft07.com')) return J({ code: 0 });
    if (u.includes('pushplus.plus')) return J({ code: 200 });
    if (u.includes('pushdeer.com')) return J({ code: 0 });
    if (u.includes('gotify.example.com')) return J({ id: 1 }, 200);
    if (u.includes('discord.com')) return new Response(null, { status: 200 });
    if (u.includes('ntfy.sh')) return new Response('ok', { status: 200 });
    if (u.includes('wxpusher.zjiecode.com')) return J({ code: 1000 });
    if (u.includes('bots.qq.com/app/getAppAccessToken')) return J({ access_token: 'QQAT_TEST', expires_in: 7200 });
    if (u.includes('api.sgroup.qq.com/v2/users/')) return J({ id: 'QQMSG_TEST', timestamp: '2026-11-14T00:00:00Z' });
    if (u.includes('custom.example.com')) return J({ received: true });
    return J({ ok: true });
  };
}

// ---------------- 假 env ----------------
const SECRET = 'sk_test_123456';
const ADMIN = 'admin_test';
function makeEnv(kv) {
  return { KV: kv, PUSH_SECRET: SECRET, ADMIN_TOKEN: ADMIN };
}

const ORIGIN = 'https://push.example.workers.dev';
const ALL_TARGETS = [
  { id: 'w1', name: '企微群', type: 'wecom_bot', enabled: true, config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1' } },
  { id: 'w2', name: '企微应用', type: 'wecom_app', enabled: true, config: { corpid: 'CID', corpsecret: 'SEC', agentid: '1000002', touser: '@all' } },
  { id: 'd1', name: '钉钉', type: 'dingtalk_bot', enabled: true, config: { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=TOK', secret: 'SECxxx' } },
  { id: 'f1', name: '飞书', type: 'feishu_bot', enabled: true, config: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/HOOK', secret: 'FSEC' } },
  { id: 't1', name: 'TG', type: 'telegram', enabled: true, config: { token: '123:ABC', chat_id: '-100123', thread_id: '7' } },
  { id: 'b1', name: 'Bark', type: 'bark', enabled: true, config: { key: 'BKEY', group: '推送通知' } },
  { id: 's1', name: 'Server酱', type: 'serverchan', enabled: true, config: { sendkey: 'SCT123' } },
  { id: 's3', name: 'Server酱3', type: 'serverchan3', enabled: true, config: { url: 'https://123.push.ft07.com/send/SCT3.send' } },
  { id: 'p1', name: 'PushPlus', type: 'pushplus', enabled: true, config: { token: 'PT' } },
  { id: 'p2', name: 'PushDeer', type: 'pushdeer', enabled: true, config: { pushkey: 'PD' } },
  { id: 'g1', name: 'Gotify', type: 'gotify', enabled: true, config: { url: 'https://gotify.example.com', token: 'GT', priority: '7' } },
  { id: 'dc', name: 'Discord', type: 'discord', enabled: true, config: { webhook: 'https://discord.com/api/webhooks/1/2' } },
  { id: 'n1', name: 'ntfy', type: 'ntfy', enabled: true, config: { url: 'https://ntfy.sh', topic: 'mytopic' } },
  { id: 'x1', name: 'WxPusher', type: 'wxpusher', enabled: true, config: { appToken: 'AT_x', uids: 'UID_a, UID_b' } },
  { id: 'c1', name: '通用', type: 'custom', enabled: true, config: { url: 'https://custom.example.com/hook', method: 'POST', headers: '{"Authorization":"Bearer T"}', body: '{"m":"{title}|{content}"}' } },
  { id: 'off', name: '停用的目标', type: 'wecom_bot', enabled: false, config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=NOPE' } },
];

const TITLE = '推送通知|･ω･)';
const CONTENT = '构建已完成 v1.2.3';

// ---------------- 0. MD5 / base64 正确性 ----------------
section('内部函数正确性');
for (const s of ['', 'abc', 'hello world', '推送通知']) {
  const b = new TextEncoder().encode(s);
  const expect = crypto.createHash('md5').update(Buffer.from(b)).digest('hex');
  check(`md5("${s}")`, mod.md5(b) === expect, `got ${mod.md5(b)} want ${expect}`);
}
{
  const buf = crypto.randomBytes(200000);
  check('md5(200KB 随机)', mod.md5(new Uint8Array(buf)) === crypto.createHash('md5').update(buf).digest('hex'));
}

// ---------------- 1. 纯文本 JSON 载荷 ----------------
section('载荷 A：纯文字 JSON（发送端不带截图）');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: ALL_TARGETS, settings: {} }));
  const env = makeEnv(kv);

  const req = new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: TITLE, content: CONTENT }),
  });
  const res = await worker.fetch(req, env);
  const j = await res.json();

  check('HTTP 200', res.status === 200, String(res.status));
  check('扇出到 15 个启用目标（停用的不计）', j.summary.total === 15, JSON.stringify(j.summary));
  check('全部成功', j.summary.ok === 15, JSON.stringify(j.results.filter(r => !r.ok)));

  const byHost = (frag) => seen.filter((s) => s.url.includes(frag));
  const wecom = byHost('qyapi').filter((s) => s.url.includes('webhook/send'));
  check('企微机器人收到 markdown', wecom.length >= 1 && String(wecom[0].body).includes('"msgtype":"markdown"'));
  check('企微机器人文本含标题与正文', String(wecom[0].body).includes(CONTENT) && String(wecom[0].body).includes(TITLE));
  check('企微机器人未误发图片消息', !String(wecom[0].body).includes('"msgtype":"image"'));

  const dd = byHost('oapi.dingtalk.com')[0];
  check('钉钉已加签（带 timestamp 与 sign）', dd && dd.url.includes('timestamp=') && dd.url.includes('sign='), dd && dd.url);
  check('钉钉发 markdown', dd && String(dd.body).includes('"msgtype":"markdown"'));

  const fs1 = byHost('open.feishu.cn')[0];
  check('飞书带 timestamp + sign', fs1 && String(fs1.body).includes('"timestamp"') && String(fs1.body).includes('"sign"'));

  // 注意：真实 URL 是 /bot<token>/sendMessage，不能整串匹配
  const tg = byHost('/sendMessage')[0];
  check('TG 带 message_thread_id', tg && String(tg.body).includes('"message_thread_id":7'));

  const bark = byHost('api.day.app/push')[0];
  check('Bark 用 device_key 且无 image 字段', bark && String(bark.body).includes('"device_key":"BKEY"') && !String(bark.body).includes('"image"'));

  const ntfy = byHost('ntfy.sh')[0];
  check('ntfy POST 到 topic 且带 Title 头', ntfy && ntfy.url.endsWith('/mytopic') && ntfy.headers && ntfy.headers.Title);

  const wp = byHost('wxpusher')[0];
  check('WxPusher 拆分多个 uid', wp && String(wp.body).includes('"UID_a"') && String(wp.body).includes('"UID_b"'));

  const cu = byHost('custom.example.com')[0];
  check('通用转发渲染了模板占位符', cu && String(cu.body) === JSON.stringify({ m: TITLE + '|' + CONTENT }), cu && String(cu.body));
  check('通用转发带自定义 Authorization', cu && cu.headers && cu.headers.Authorization === 'Bearer T');

  check('停用的目标未被调用', !seen.some((s) => s.url.includes('key=NOPE')));
}

// ---------------- 2. multipart + 截图 ----------------
section('载荷 B：multipart + 附带截图');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: ALL_TARGETS, settings: {} }));
  const env = makeEnv(kv);

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    crypto.randomBytes(4096),
  ]);
  const expectMd5 = crypto.createHash('md5').update(png).digest('hex');
  const expectB64 = png.toString('base64');

  const fd = new FormData();
  fd.append('title', TITLE);
  fd.append('content', CONTENT);
  fd.append('image', new Blob([png], { type: 'image/png' }), 'image.png');

  const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', body: fd }), env);
  const j = await res.json();

  check('HTTP 200 且全部成功', res.status === 200 && j.summary.ok === 15, JSON.stringify(j.results.filter(r => !r.ok)));

  const wecomImg = seen.filter((s) => s.url.includes('qyapi') && String(s.body).includes('"msgtype":"image"'))[0];
  check('企微机器人收到 image 消息', !!wecomImg);
  check('企微 image 的 md5 正确', wecomImg && String(wecomImg.body).includes(expectMd5));
  check('企微 image 的 base64 正确', wecomImg && String(wecomImg.body).includes(expectB64));
  check('企微 image 用的是 input 的 MD5 而非空值', wecomImg && !String(wecomImg.body).includes('"md5":""'));

  const tgPhoto = seen.filter((s) => s.url.includes('/sendPhoto'))[0];
  check('TG 走 sendPhoto 且 body 是 FormData', tgPhoto && (tgPhoto.body instanceof FormData || tgPhoto.body?.constructor?.name === 'FormData'));
  check('TG sendPhoto 带 photo 文件', tgPhoto && String(await tgPhoto.body.get('photo')).length > 0);
  check('TG sendPhoto 带 thread_id', tgPhoto && tgPhoto.body.get('message_thread_id') === '7');

  const dc = seen.filter((s) => s.url.includes('discord.com'))[0];
  check('Discord 用 multipart 且带 payload_json', dc && dc.body instanceof FormData && dc.body.has('payload_json') && dc.body.has('files[0]'));

  const dd = seen.filter((s) => s.url.includes('oapi.dingtalk.com'))[0];
  check('钉钉 markdown 内嵌图片链接', dd && String(dd.body).includes('![](http'), String(dd.body).slice(0, 200));

  const bark = seen.filter((s) => s.url.includes('api.day.app'))[0];
  check('Bark 收到图片 URL', bark && /"image":"http[^"]+\/i\/[^"]+"/.test(String(bark.body)), String(bark.body));

  check('宿主图片已写入 KV', [...kv._m.keys()].some((k) => k.startsWith('img:')));
  check('返回里报告了托管图片数', j.hosted >= 1, String(j.hosted));

  // 图片可被取回
  const imgKey = [...kv._m.keys()].find((k) => k.startsWith('img:'));
  const imgRes = await worker.fetch(new Request(`${ORIGIN}/i/${imgKey.slice(4)}`), env);
  check('托管图片可访问且字节一致', imgRes.status === 200 && (await imgRes.arrayBuffer()).byteLength === png.length);

  const fs1 = seen.filter((s) => s.url.includes('open.feishu.cn'))[0];
  check('飞书只发文字（该平台不支持图片）', fs1 && !String(fs1.body).includes('img'));
}

// ---------------- 3. 自定义 body 模板里的 base64 图片 ----------------
section('载荷 C：自定义 body 模板（JSON 里带 base64 image 字段）');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({
    targets: [{ id: 'w1', name: '企微', type: 'wecom_bot', enabled: true, config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1' } }],
    settings: {},
  }));
  const env = makeEnv(kv);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.randomBytes(2048)]);
  const expectMd5 = crypto.createHash('md5').update(png).digest('hex');

  const req = new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: TITLE, content: CONTENT, image: png.toString('base64') }),
  });
  const res = await worker.fetch(req, env);
  const j = await res.json();
  check('识别 base64 image 字段并转成图片', j.summary.total === 1 && j.summary.ok === 1);
  const wecomImg = seen.filter((s) => String(s.body).includes('"msgtype":"image"'))[0];
  check('解码后的 md5 与原图一致', wecomImg && String(wecomImg.body).includes(expectMd5));
}

// ---------------- 3.5 通用转发（custom）的图片支持 ----------------
section('通用转发 custom 的图片支持');
{
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.randomBytes(1024)]);
  const expectB64 = png.toString('base64');

  async function fire(cfg, withImage = true) {
    const kv = fakeKV();
    installFetch(); seen.length = 0;
    await kv.put('config', JSON.stringify({
      targets: [{ id: 'c', name: '通用', type: 'custom', enabled: true, config: cfg }],
      settings: {},
    }));
    const env = makeEnv(kv);
    const fd = new FormData();
    fd.append('title', TITLE);
    fd.append('content', CONTENT);
    if (withImage) fd.append('image', new Blob([png], { type: 'image/png' }), 'shot.png');
    const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', body: fd }), env);
    const j = await res.json();
    return { kv, j, req: seen[0], hostedKeys: [...kv._m.keys()].filter((k) => k.startsWith('img:')) };
  }

  // a) {image} 占位符 -> 托管地址
  let r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', body: '{"t":"{title}","img":"{image}"}' });
  check('{image} 渲染为托管图片地址', r.req && /"img":"https:\/\/[^"]+\/i\/[^"]+"/.test(String(r.req.body)), String(r.req && r.req.body));
  check('{image} 触发图片落 KV', r.hostedKeys.length === 1, String(r.hostedKeys));
  check('返回的 hosted 计数正确', r.j.hosted === 1, String(r.j.hosted));
  if (r.req) {
    const imgUrl = JSON.parse(String(r.req.body)).img;
    const back = await worker.fetch(new Request(imgUrl), makeEnv(r.kv));
    check('渲染出的图片地址可访问且字节一致',
      back.status === 200 && (await back.arrayBuffer()).byteLength === png.length, String(back.status));
  }

  // b) {image_base64} / {image_name}
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', body: '{"b64":"{image_base64}","name":"{image_name}"}' });
  const bj = JSON.parse(String(r.req.body));
  check('{image_base64} 渲染为原图 base64', bj.b64 === expectB64, `len ${bj.b64 && bj.b64.length}`);
  check('{image_name} 渲染为文件名', bj.name === 'shot.png', String(bj.name));
  check('模板未用 {image} 时不额外托管图片', r.j.hosted === 0, String(r.j.hosted));

  // c) {text} 占位符（用 text 类型，避免把换行塞进 JSON 字符串）
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', body_type: 'text', body: '{text}' }, false);
  check('{text} 渲染为标题+正文', String(r.req.body) === TITLE + '\n' + CONTENT, String(r.req && r.req.body));

  // c2) JSON 模板渲染成非法 JSON 时给出明确报错，而不是把坏载荷发出去
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', body: '{"x":"{text}"}' }, false);
  check('非法 JSON 模板被拦下并给出提示',
    r.j.summary.ok === 0 && r.j.results[0].detail.includes('合法 JSON'), JSON.stringify(r.j.results[0]));
  check('非法 JSON 时未向目标发请求', seen.length === 0, String(seen.length));

  // d) 默认载荷（无 body 模板）+ 图片 -> image_url
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST' });
  const pj = JSON.parse(String(r.req.body));
  check('默认载荷带 title/content', pj.title === TITLE && pj.content === CONTENT, JSON.stringify(pj));
  check('默认载荷附带 image_url', /^https:\/\/[^"]+\/i\/[^"]+$/.test(String(pj.image_url)), String(pj.image_url));
  check('默认载荷的图片已托管', r.j.hosted === 1, String(r.j.hosted));

  // e) with_image=0 关闭
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', with_image: '0' });
  check('with_image=0 时不附带 image_url', !('image_url' in JSON.parse(String(r.req.body))), String(r.req && r.req.body));
  check('with_image=0 时不托管图片', r.j.hosted === 0, String(r.j.hosted));

  // f) 无图片时占位符为空、不报错
  r = await fire({ url: 'https://custom.example.com/hook', method: 'POST', body: '{"img":"{image}"}' }, false);
  check('无图片时 {image} 渲染为空串', JSON.parse(String(r.req.body)).img === '', String(r.req && r.req.body));
  check('无图片时 hosted 为 0', r.j.hosted === 0, String(r.j.hosted));
  check('无图片时仍投递成功', r.j.summary.ok === 1, JSON.stringify(r.j.summary));

  // g) GET + text 类型不应因带 body 而抛异常
  r = await fire({ url: 'https://custom.example.com/hook', method: 'GET', body_type: 'text', body: '{title}' }, false);
  check('GET+text 不发送 body 且不报错', r.j.summary.ok === 1 && r.req && r.req.body === undefined,
    `${JSON.stringify(r.j.summary)} body=${String(r.req && r.req.body)}`);
}

// ---------------- 4. 鉴权 ----------------
section('鉴权');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: ALL_TARGETS, settings: {} }));
  const env = makeEnv(kv);

  const bad = await worker.fetch(new Request(`${ORIGIN}/push/WRONG`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', content: 'y' }),
  }), env);
  check('错误密钥被拒（403）', bad.status === 403, String(bad.status));
  check('被拒时没有发出任何推送请求', seen.length === 0);

  const noSec = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', content: 'y' }),
  }), { KV: kv, ADMIN_TOKEN: ADMIN });  // 未配 PUSH_SECRET
  check('未配置密钥时不拦截（兼容）', noSec.status === 200, String(noSec.status));

  const adm = await worker.fetch(new Request(`${ORIGIN}/admin/api/state`), env);
  check('管理 API 无 key 返回 401', adm.status === 401, String(adm.status));
  const admQ = await worker.fetch(new Request(`${ORIGIN}/admin/api/state?key=${ADMIN}`), env);
  check('管理 API 拒绝 ?key= 传递令牌（防 URL 泄露）', admQ.status === 401, String(admQ.status));
  const adm2 = await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env);
  check('管理 API 带 X-Admin-Key 头可用', adm2.status === 200);
  const st = await adm2.json();
  check('state 返回类型定义与推送地址', Object.keys(st.types).length === 16 && st.pushPath.includes(SECRET), JSON.stringify(Object.keys(st.types).length));
}

// ---------------- 5. 管理操作与日志 ----------------
section('管理操作与日志');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: [], settings: {} }));
  const env = makeEnv(kv);

  await worker.fetch(new Request(`${ORIGIN}/admin/api/targets`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json'},
    body: JSON.stringify({ targets: [{ id: 'a', name: 'A', type: 'bark', enabled: true, config: { key: 'BK' } }] }),
  }), env);
  const st = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env)).json();
  check('新增目标已持久化', st.targets.length === 1 && st.targets[0].id === 'a');

  const t = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/test`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json'}, body: JSON.stringify({ id: 'a' }),
  }), env)).json();
  check('单目标测试返回成功', t.ok === true, JSON.stringify(t));

  await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: TITLE, content: CONTENT }),
  }), env);
  const st2 = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env)).json();
  check('推送后写入日志', st2.logs.length === 1 && st2.logs[0].title === TITLE, JSON.stringify(st2.logs[0]?.title));
  check('日志记录了每个目标的成败', st2.logs[0].results.length === 1 && st2.logs[0].results[0].ok === true);

  const h = await worker.fetch(new Request(`${ORIGIN}/health`), env);
  const hj = await h.json();
  check('/health 正常', h.status === 200 && hj.kv === true && hj.targets === 1, JSON.stringify(hj));
}

// ---------------- 6. 边界与容错 ----------------
section('边界与容错');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: [
    { id: 'bad', name: '坏目标', type: 'wecom_bot', enabled: true, config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1' } },
    { id: 'unk', name: '未知类型', type: 'not_exist', enabled: true, config: {} },
  ], settings: {} }));
  const env = makeEnv(kv);

  // 让企微返回错误，检验单个失败不影响整体
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('qyapi')) return new Response(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' }), { status: 200 });
    return origFetch(url, init);
  };
  const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 't', content: 'c' }),
  }), env);
  const j = await res.json();
  check('单目标失败时整体仍返回 200 但不 ok', res.status === 200 && j.ok === false);
  check('失败原因被记录', j.results.find(r => r.id === undefined || r.name === '坏目标').detail.includes('93000'), JSON.stringify(j.results));

  const empty = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  }), env);
  check('空载荷被拒（400）', empty.status === 400, String(empty.status));

  const plain = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '纯文本内容',
  }), env);
  check('纯文本载荷也能发出去', plain.status === 200, String(plain.status));

  const get = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}?title=T&content=C`), env);
  check('GET 查询参数也能推送（方便浏览器测）', get.status === 200, String(get.status));

  const r404 = await worker.fetch(new Request(`${ORIGIN}/nope`), env);
  check('未知路径回落到登录页', r404.status === 302 && (r404.headers.get('Location') || '').endsWith('/login'));
}

// ---------------- 7. 标题兜底（发送端不给 title 的通用场景） ----------------
section('标题兜底与发送端无关性');
{
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({ targets: [
    { id: 'cu', name: '通用转发', type: 'custom', enabled: true, config: { url: 'https://custom.example.com/hook', method: 'POST', with_image: '0' } },
    { id: 'wb', name: '企微群', type: 'wecom_bot', enabled: true, config: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1' } },
  ], settings: {} }));
  const env = makeEnv(kv);

  // 模拟"只发正文"的发送端（很多监控/脚本只推一句话）
  await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '磁盘使用率 95%' }),
  }), env);

  const cu = seen.find((x) => x.url.includes('custom.example.com'));
  const pj = JSON.parse(String(cu.body));
  check('无标题时通用转发的默认载荷有兜底标题', pj.title === '推送通知', String(cu.body));
  check('无标题时正文原样保留', pj.content === '磁盘使用率 95%', String(cu.body));

  const wb = seen.find((x) => x.url.includes('qyapi') && String(x.body).includes('markdown'));
  const md = JSON.parse(String(wb.body)).markdown.content;
  check('群消息正文不会凭空多出一行标题', md === '磁盘使用率 95%', md);

  // 显式标题不能被兜底覆盖
  seen.length = 0;
  await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '部署完成', content: 'v1.2.3' }),
  }), env);
  const cu2 = seen.find((x) => x.url.includes('custom.example.com'));
  check('显式标题不被兜底覆盖', JSON.parse(String(cu2.body)).title === '部署完成', String(cu2.body));
}


// ---------------- 8. 适配器覆盖度 ----------------
section('适配器覆盖度');
{
  const names = ['wecom_bot','wecom_app','qq_official','dingtalk_bot','feishu_bot','telegram','bark','serverchan','serverchan3','pushplus','pushdeer','gotify','discord','ntfy','wxpusher','custom'];
  const kv = fakeKV();
  await kv.put('config', JSON.stringify({ targets: [], settings: {} }));
  const stt = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), makeEnv(kv))).json();
  for (const n of names) check(`类型 ${n} 已注册`, !!stt.types[n]);
  check('共 16 个适配器', Object.keys(stt.types).length === 16, String(Object.keys(stt.types).length));
  for (const [k, v] of Object.entries(stt.types)) {
    check(`  ${k} 字段定义完整`, Array.isArray(v.fields) && v.fields.length > 0 && v.fields.every(f => f.key && f.label));
  }
}

// ---------------- 9. QQ 官方机器人适配器 ----------------
section('QQ 官方机器人（qq_official）');
{
  const QQ = { id: 'q1', name: 'QQ私聊', type: 'qq_official', enabled: true,
    config: { appid: 'APPID_TEST', client_secret: 'SECRET_TEST', openid: 'OPENID_TEST' } };
  async function fireQQ(targets, body) {
    const kv = fakeKV();
    installFetch(); seen.length = 0;
    await kv.put('config', JSON.stringify({ targets, settings: {} }));
    const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || { title: TITLE, content: CONTENT }),
    }), makeEnv(kv));
    return { j: await res.json(), seen: [...seen] };
  }

  // a) 正常链路：先换 token，再发私聊
  let r = await fireQQ([QQ]);
  check('QQ 目标投递成功', r.j.summary.ok === 1, JSON.stringify(r.j.results));
  const tk = r.seen.find((s) => s.url.includes('getAppAccessToken'));
  check('换 token 用 appId/clientSecret', tk && JSON.parse(String(tk.body)).appId === 'APPID_TEST'
    && JSON.parse(String(tk.body)).clientSecret === 'SECRET_TEST', String(tk && tk.body));
  const dm = r.seen.find((s) => s.url.includes('api.sgroup.qq.com/v2/users/'));
  check('私聊发到对应 openid', dm && dm.url.includes('/v2/users/OPENID_TEST/messages'), dm && dm.url);
  check('私聊带 QQBot 鉴权头', dm && dm.headers && dm.headers.Authorization === 'QQBot QQAT_TEST', JSON.stringify(dm && dm.headers));
  const dmBody = JSON.parse(String(dm.body));
  check('私聊为文本消息且含标题正文', dmBody.msg_type === 0 && dmBody.content === TITLE + '\n' + CONTENT, String(dm.body));
  check('主动消息不带 msg_id/msg_seq', !('msg_id' in dmBody) && !('msg_seq' in dmBody), String(dm.body));

  // b) 配置缺失时不发请求、给出明确原因
  r = await fireQQ([{ ...QQ, config: { appid: 'APPID_TEST' } }]);
  check('缺配置时失败并说明缺什么', r.j.summary.ok === 0 && r.j.results[0].detail.includes('缺少'), JSON.stringify(r.j.results));
  check('缺配置时未向 QQ 发请求', r.seen.length === 0, String(r.seen.length));

  // c) 换 token 失败：不继续发私聊，错误原文带回
  {
    const kv = fakeKV();
    installFetch(); seen.length = 0;
    await kv.put('config', JSON.stringify({ targets: [QQ], settings: {} }));
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('getAppAccessToken')) return new Response(JSON.stringify({ code: 11243, message: 'invalid token' }), { status: 200 });
      return orig(url, init);
    };
    const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 't', content: 'c' }),
    }), makeEnv(kv));
    const j = await res.json();
    check('换 token 失败时 detail 带服务端原文', j.summary.ok === 0 && j.results[0].detail.includes('11243'), JSON.stringify(j.results));
    check('换 token 失败时未发私聊', !seen.some((s) => s.url.includes('sgroup.qq.com')));
    installFetch();
  }

  // d) 私聊接口返回业务错误码（即使 HTTP 200）也判失败
  {
    const kv = fakeKV();
    installFetch(); seen.length = 0;
    await kv.put('config', JSON.stringify({ targets: [QQ], settings: {} }));
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('sgroup.qq.com')) return new Response(JSON.stringify({ code: 40034105, message: 'no permission' }), { status: 200 });
      return orig(url, init);
    };
    const res = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 't', content: 'c' }),
    }), makeEnv(kv));
    const j = await res.json();
    check('业务错误码判失败且原文带回', j.summary.ok === 0 && j.results[0].detail.includes('40034105'), JSON.stringify(j.results));
    installFetch();
  }

  // e) 超长正文截断到 2000 字（同三月七小助手上限）
  r = await fireQQ([QQ], { title: 'T', content: '字'.repeat(2500) });
  const dm2 = r.seen.find((s) => s.url.includes('api.sgroup.qq.com/v2/users/'));
  const c2 = JSON.parse(String(dm2.body)).content;
  check('超长正文截断为 2000 字并以省略号结尾', c2.length === 2000 && c2.endsWith('…'), `len=${c2.length}`);
  check('截断后仍投递成功', r.j.summary.ok === 1, JSON.stringify(r.j.results));
}

// ---------------- 8. 独立登录页与会话 ----------------
section('独立登录页与会话');
{
  const kv = fakeKV();
  await kv.put('config', JSON.stringify({ targets: [], settings: {} }));
  const env = makeEnv(kv);

  const okLogin = await worker.fetch(new Request(`${ORIGIN}/admin/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: ADMIN }),
  }), env);
  check('正确令牌登录成功', okLogin.status === 200, String(okLogin.status));
  const cookie = okLogin.headers.get('Set-Cookie') || '';
  check('下发 HttpOnly + SameSite 会话 Cookie',
    cookie.includes('pr_session=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Lax'), cookie);

  const badLogin = await worker.fetch(new Request(`${ORIGIN}/admin/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'wrong' }),
  }), env);
  check('错误令牌登录被拒', badLogin.status === 401, String(badLogin.status));

  const sess = await mod.makeSession(env);
  const withCookie = (path) => new Request(`${ORIGIN}${path}`, { headers: { Cookie: 'pr_session=' + sess } });
  check('会话可访问管理 API', (await worker.fetch(withCookie('/admin/api/state'), env)).status === 200);
  check('会话可访问控制台页面', (await worker.fetch(withCookie('/admin'), env)).status === 200);

  const noSess = await worker.fetch(new Request(`${ORIGIN}/admin`), env);
  check('未登录访问控制台跳转登录页',
    noSess.status === 302 && (noSess.headers.get('Location') || '').endsWith('/login'), String(noSess.status));

  const loginPage = await worker.fetch(new Request(`${ORIGIN}/login`), env);
  const loginHtml = await loginPage.text();
  check('登录页独立可访问', loginPage.status === 200 && (loginPage.headers.get('Content-Type') || '').includes('text/html'));
  check('登录页有密码框与移动端适配',
    loginHtml.includes('type="password"') && loginHtml.includes('@media') && loginHtml.includes('viewport'));

  const forged = await mod.verifySession(env, new Request(ORIGIN, { headers: { Cookie: 'pr_session=' + sess.slice(0, -1) + 'X' } }));
  check('伪造签名的会话被拒', forged === false);
  const expired = await mod.makeSession(env, -1000);
  check('过期会话被拒',
    (await mod.verifySession(env, new Request(ORIGIN, { headers: { Cookie: 'pr_session=' + expired } }))) === false);

  const logout = await worker.fetch(new Request(`${ORIGIN}/admin/api/logout`, { method: 'POST' }), env);
  check('登出清除 Cookie', (logout.headers.get('Set-Cookie') || '').includes('Max-Age=0'));
}

// ---------------- 9. 配置存储加密 ----------------
section('配置存储加密');
{
  const kv = fakeKV();
  const env = makeEnv(kv);
  const SENS = 'SUPER_SECRET_TOKEN_123456';
  const cfg = { targets: [{ id: 'x', name: 'X', type: 'telegram', enabled: true,
    config: { token: SENS, chat_id: '-100' } }], settings: {} };

  const sealed = await mod.sealConfig(cfg, env);
  check('密文带加密标记', sealed.__pr_enc === 1 && !!sealed.iv && !!sealed.data);
  check('密文中不含明文凭据', !JSON.stringify(sealed).includes(SENS));
  const opened = await mod.unsealConfig(sealed, env);
  check('解密可还原配置', opened.targets[0].config.token === SENS);
  const legacy = await mod.unsealConfig(cfg, env);
  check('历史明文配置仍可读', legacy.targets[0].config.token === SENS);
  const degraded = await mod.unsealConfig(sealed, { ADMIN_TOKEN: 'another_key' });
  check('密钥不符时降级为空配置而不锁死', degraded.targets.length === 0);

  // 端到端：保存 -> KV 落库为密文 -> 读取还原
  const kv2 = fakeKV();
  const env2 = makeEnv(kv2);
  await worker.fetch(new Request(`${ORIGIN}/admin/api/targets`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json'},
    body: JSON.stringify({ targets: cfg.targets }),
  }), env2);
  const stored = await kv2.get('config', 'json');
  check('保存后 KV 中为密文', stored.__pr_enc === 1 && !JSON.stringify(stored).includes(SENS));
  const st = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env2)).json();
  check('读取时还原明文供编辑', st.targets[0].config.token === SENS);

  installFetch(); seen.length = 0;
  const pushed = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: TITLE, content: CONTENT }),
  }), env2);
  check('加密配置不影响实际推送', pushed.status === 200 && seen.some((s) => s.url.includes('api.telegram.org')));
}

// ---------------- 10. 敏感字段标记 ----------------
section('敏感字段标记与移动端');
{
  const kv = fakeKV();
  await kv.put('config', JSON.stringify({ targets: [], settings: {} }));
  const env = makeEnv(kv);
  const st = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env)).json();
  check('webhook 标记为敏感', st.types.wecom_bot.fields[0].sensitive === true);
  check('corpsecret 标记为敏感', st.types.wecom_app.fields.some((f) => f.key === 'corpsecret' && f.sensitive));
  check('非凭据字段不标记', st.types.telegram.fields.find((f) => f.key === 'chat_id').sensitive === false);

  const html = await (await worker.fetch(new Request(`${ORIGIN}/admin`, { headers: { 'X-Admin-Key': ADMIN } }), env)).text();
  check('控制台有敏感字段打码函数', html.includes('function mask(') && html.includes('type="password"'));
  check('控制台有单列移动端布局', html.includes('@media(max-width:640px)') && html.includes('grid-template-columns:1fr'));
  check('控制台移除手工输入令牌框', !html.includes('placeholder="ADMIN_TOKEN"'));
}

// ---------------- 12. webhook 地址字段可填性 ----------------
section('webhook 地址字段可填性');
{
  check('webhook 是地址字段', mod.isUrlField('webhook') === true);
  check('url / base_url 是地址字段', mod.isUrlField('url') === true && mod.isUrlField('base_url') === true);
  check('token 不是地址字段', mod.isUrlField('token') === false);
  check('headers/body 是长文本字段', mod.isLongField('headers') === true && mod.isLongField('body') === true);
  check('webhook 仍保留敏感标记（列表打码）', mod.isSensitiveField('webhook') === true);

  const kv = fakeKV();
  await kv.put('config', JSON.stringify({ targets: [], settings: {} }));
  const env = makeEnv(kv);
  const st = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env)).json();
  check('state 标记 webhook 为 url 类型', st.types.wecom_bot.fields[0].url === true);
  check('state 标记飞书 webhook 为 url 类型', st.types.feishu_bot.fields.find((f) => f.key === 'webhook').url === true);
  check('state 标记 headers 为 long 类型', st.types.custom.fields.find((f) => f.key === 'headers').long === true);
  check('state 标记 body 为 long 类型', st.types.custom.fields.find((f) => f.key === 'body').long === true);
  check('corpsecret 保持纯密钥（非 url/long）', st.types.wecom_app.fields.find((f) => f.key === 'corpsecret').url === false);

  const html = await (await worker.fetch(new Request(`${ORIGIN}/admin`, { headers: { 'X-Admin-Key': ADMIN } }), env)).text();
  check('渲染顺序 long > url > sensitive', html.indexOf('if(f.long)') < html.indexOf('else if(f.url)') && html.indexOf('else if(f.url)') < html.indexOf('else if(f.sensitive)'));
  check('地址字段用可见文本框', html.includes('type="text" inputmode="url"') && html.includes('autocomplete="off"'));
  check('长文本用 textarea', html.includes("rows=\"4\""));
}

// ---------------- 13. webhook 地址规范化 ----------------
section('webhook 地址规范化');
{
  let r = mod.normalizeWebhook('  https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1  ', ['qyapi.weixin.qq.com']);
  check('企微地址去空格', r.url === 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K1' && r.error === '', JSON.stringify(r));
  r = mod.normalizeWebhook('https://open.feishu.cn/open-apis/bot/v2/hook/HOOK/', ['open.feishu.cn', 'open.larksuite.com']);
  check('飞书地址去尾斜杠', r.url === 'https://open.feishu.cn/open-apis/bot/v2/hook/HOOK' && r.error === '', JSON.stringify(r));
  r = mod.normalizeWebhook('https://open.larksuite.com/open-apis/bot/v2/hook/X', ['open.feishu.cn', 'open.larksuite.com']);
  check('飞书国际版域名可用', r.error === '', JSON.stringify(r));
  r = mod.normalizeWebhook('http://qyapi.weixin.qq.com/x', ['qyapi.weixin.qq.com']);
  check('非 HTTPS 被拒且有提示', r.error.includes('HTTPS'), JSON.stringify(r));
  r = mod.normalizeWebhook('https://evil.example.com/x', ['qyapi.weixin.qq.com']);
  check('错误域名被拒且有提示', r.error.includes('域名'), JSON.stringify(r));
  r = mod.normalizeWebhook('not-a-url', ['qyapi.weixin.qq.com']);
  check('非法 URL 被拒且有提示', r.error.includes('URL'), JSON.stringify(r));
}

// ---------------- C1 消息模板 ----------------
section('C1 全局消息模板');
{
  const msg = { title: '构建通知', content: 'v2 已发布', text: '构建通知\nv2 已发布', image: null };
  const vars = { title: '构建通知', content: 'v2 已发布', text: '构建通知\nv2 已发布', date: '2026-12-12', time: '09:30:00', datetime: '2026-12-12 09:30:00', timestamp: '1765503000', host: 'push.example.com', from: 'push.example.com' };
  check('占位符全部替换', mod.renderTemplate('{date} {time} {datetime} {title}: {content} ({from})', vars) === '2026-12-12 09:30:00 2026-12-12 09:30:00 构建通知: v2 已发布 (push.example.com)');
  check('未知占位符原样保留', mod.renderTemplate('{foo} {title}', vars) === '{foo} 构建通知');
  check('无模板时不改动消息', mod.applyMessageTemplate(msg, {}, ORIGIN) === msg);
  const tpl = '[{time}] {title}\\n{content}\\n—— {host}';
  const out = mod.applyMessageTemplate(msg, { msgTemplate: tpl }, ORIGIN);
  check('模板换行被还原为真实换行', out.content.includes('\n') && out.content.startsWith('[') && out.content.includes('—— push.example.workers.dev'), JSON.stringify(out.content));
  check('模板重算 text 保留标题', out.text.startsWith('构建通知\n') && out.text.includes('v2 已发布'));
  check('模板不修改原对象', msg.content === 'v2 已发布');
}

// ---------------- C1b 标题规则 ----------------
section('C1b 标题规则（{num} 抓数字）');
{
  const nums = mod.extractNums('Price is below 47472.43 (at 47466.44)');
  check('{num} 抓第一个数字', nums.num === '47472.43', JSON.stringify(nums));
  check('{num2} 抓第二个数字', nums.num2 === '47466.44', JSON.stringify(nums));
  check('无数字返回空对象', Object.keys(mod.extractNums('无数字')).length === 0);

  const rules = 'below => 价格低于{num}\nabove => 价格高于{num}';
  const msgB = { title: '推送通知', content: 'Price is below 47472.43 (at 47466.44)', text: '推送通知\nPrice is below 47472.43 (at 47466.44)' };
  const outB = mod.applyTitleRules(msgB, { titleRules: rules }, ORIGIN);
  check('below 命中 → 价格低于47472.43', outB.title === '价格低于47472.43', outB.title);
  check('标题规则重算 text', outB.text === '价格低于47472.43\nPrice is below 47472.43 (at 47466.44)', outB.text);
  const msgA = { title: '推送通知', content: 'Price is above 47499.11 (at 47502.13)', text: '' };
  check('above 命中 → 价格高于47499.11', mod.applyTitleRules(msgA, { titleRules: rules }, ORIGIN).title === '价格高于47499.11');
  const msgNone = { title: '普通', content: 'hello world', text: '' };
  check('都不命中保持原标题', mod.applyTitleRules(msgNone, { titleRules: rules }, ORIGIN).title === '普通');
  check('无规则时不改动', mod.applyTitleRules(msgB, {}, ORIGIN) === msgB);
  check('下划线箭头也支持', mod.applyTitleRules(msgB, { titleRules: 'below -> 低位{num}' }, ORIGIN).title === '低位47472.43');

  // 端到端：标题规则 + 正文模板组合，标题规则先于正文模板生效
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  await kv.put('config', JSON.stringify({
    targets: [{ id: 'x', name: 'X', type: 'custom', enabled: true, config: { url: 'https://custom.example.com/t', body: '{title}|{content}', body_type: 'text' } }],
    settings: { titleRules: 'below => 价格低于{num}', msgTemplate: '【{time}】{title}' },
  }));
  await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '推送通知', content: 'Price is below 47472.43 (at 47466.44)' }) }), makeEnv(kv));
  const sent = seen.find((s) => s.url.includes('/t'));
  check('端到端：投递载荷含规则生成的标题', sent && String(sent.body).includes('价格低于47472.43') && String(sent.body).includes('【'), sent && String(sent.body));

  // 日志必须记录改写后的标题（而不是原始"推送通知"）
  const stLog = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), makeEnv(kv))).json();
  check('日志记录改写后的标题', stLog.logs[0] && stLog.logs[0].title.includes('价格低于47472.43'), stLog.logs[0] && stLog.logs[0].title);
}

// ---------------- C2 分组路由 ----------------
section('C2 目标分组与路由');
{
  // 纯函数级
  check('groups 数组解析', JSON.stringify(mod.targetGroups({ groups: ['告警', '运营'] })) === '["告警","运营"]');
  check('groups 字符串解析', JSON.stringify(mod.targetGroups({ groups: '告警, 运营，日常' })) === '["告警","运营","日常"]');
  check('无 groups 返回空数组', mod.targetGroups({}).length === 0);
  const rules = '告警 => 运维群\n磁盘满 -> 存储群\n无效行';
  check('关键词路由命中首个规则', mod.detectGroupByRules({ title: '磁盘告警', content: '' }, { routeRules: rules }) === '运维群');
  check('关键词路由第二条规则', mod.detectGroupByRules({ title: '', content: '磁盘满' }, { routeRules: rules }) === '存储群');
  check('无命中返回空', mod.detectGroupByRules({ title: '普通', content: 'hello' }, { routeRules: rules }) === '');
  check('未配置规则返回空', mod.detectGroupByRules({ title: '告警' }, {}) === '');

  // URL 级：路径分组 / query 分组 / 密钥校验兼容
  const env0 = makeEnv(fakeKV());
  const urlPath = new URL(`${ORIGIN}/push/${SECRET}/运维群`);
  check('路径带分组时密钥仍校验通过', mod.checkSecret(env0, new Request(urlPath), urlPath, '/push/') === true);
  check('路径分组正确解析', mod.groupFromUrl(urlPath, '/push/') === '运维群');
  const urlQ = new URL(`${ORIGIN}/push/${SECRET}?group=${encodeURIComponent('告警群')}`);
  check('query 分组解析并解码', mod.groupFromUrl(urlQ, '/push/') === '告警群');
  check('无分组返回空串', mod.groupFromUrl(new URL(`${ORIGIN}/push/${SECRET}`), '/push/') === '');
  const urlBad = new URL(`${ORIGIN}/push/WRONG/运维群`);
  check('错误密钥仍被拒绝', mod.checkSecret(env0, new Request(urlBad), urlBad, '/push/') === false);

  // 端到端：分组只发给匹配目标，未指定分组全量
  const kv = fakeKV();
  installFetch(); seen.length = 0;
  const targets = [
    { id: 'a', name: '默认目标', type: 'custom', enabled: true, groups: [], config: { url: 'https://custom.example.com/default', body: '' } },
    { id: 'b', name: '告警目标', type: 'custom', enabled: true, groups: ['告警'], config: { url: 'https://custom.example.com/alert', body: '' } },
    { id: 'c', name: '运维目标', type: 'custom', enabled: true, groups: ['告警', '运维'], config: { url: 'https://custom.example.com/ops', body: '' } },
  ];
  await kv.put('config', JSON.stringify({ targets, settings: {} }));
  const env = makeEnv(kv);

  const rAll = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'T', content: 'C' }) }), env);
  const jAll = await rAll.json();
  check('未指定分组时全量扇出（3 个）', jAll.summary.total === 3, JSON.stringify(jAll.summary));

  seen.length = 0;
  const rG = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}/告警`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'T', content: 'C' }) }), env);
  const jG = await rG.json();
  check('指定告警分组只发 2 个匹配目标', jG.summary.total === 2, JSON.stringify(jG.summary));
  check('响应回传匹配到的分组', jG.group === '告警', String(jG.group));
  check('默认目标未被告警分组调用', !seen.some((s) => s.url.includes('/default')), JSON.stringify(seen.map((s) => s.url)));

  seen.length = 0;
  const rK = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '磁盘告警', content: 'C' }) }), makeEnv(fakeKVWithCfg(targets, { routeRules: '告警 => 运维' })));
  const jK = await rK.json();
  check('关键词路由把消息导向运维分组（1 个）', jK.summary.total === 1 && jK.group === '运维', JSON.stringify(jK.summary) + ' group=' + jK.group);

  // 端到端：全局模板真实作用于投递载荷
  const kv2 = fakeKV();
  await kv2.put('config', JSON.stringify({ targets: [{ id: 'x', name: 'X', type: 'custom', enabled: true, config: { url: 'https://custom.example.com/tpl', body: '{content}', body_type: 'text' } }], settings: { msgTemplate: '【{date}】{title} - {content}' } }));
  seen.length = 0;
  const rT = await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '标题A', content: '正文B' }) }), makeEnv(kv2));
  check('全局模板已作用于实际投递 body', seen.some((s) => String(s.body).includes('【') && String(s.body).includes('标题A - 正文B')), JSON.stringify(seen.map((s) => s.body)));

  // 设置接口
  const kv3 = fakeKV();
  await kv3.put('config', JSON.stringify({ targets: [], settings: {} }));
  const e3 = makeEnv(kv3);
  await worker.fetch(new Request(`${ORIGIN}/admin/api/settings`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json'}, body: JSON.stringify({ msgTemplate: 'X{content}', routeRules: 'a=>b' }) }), e3);
  const st3 = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), e3)).json();
  check('设置接口持久化模板与规则', st3.settings.msgTemplate === 'X{content}' && st3.settings.routeRules === 'a=>b');
}

function fakeKVWithCfg(targets, settings) {
  const kv = fakeKV();
  kv.put('config', JSON.stringify({ targets, settings }));
  return kv;
}

// ---------------- 多密钥 ----------------
section('多密钥：鉴权 / 隔离配置 / 管理');
{
  const KEYS = [
    { id: 'k1', name: '价格监控', secret: 'key_price_aaa', enabled: true, groups: '', msgTemplate: '【价格】{content}', titleRules: 'below => 低于{num}', routeRules: '' },
    { id: 'k2', name: '告警专用', secret: 'key_alert_bbb', enabled: true, groups: '告警', msgTemplate: '', titleRules: '', routeRules: '' },
    { id: 'k3', name: '停用密钥', secret: 'key_off_ccc', enabled: false, groups: '', msgTemplate: '', titleRules: '', routeRules: '' },
  ];
  const targets = [
    { id: 'd', name: '默认', type: 'custom', enabled: true, groups: [], config: { url: 'https://custom.example.com/mk_default', body: '{content}', body_type: 'text' } },
    { id: 'a', name: '告警', type: 'custom', enabled: true, groups: ['告警'], config: { url: 'https://custom.example.com/mk_alert', body: '{content}', body_type: 'text' } },
  ];
  // 全局配置带模板，用于验证"新密钥填了模板则用自己、留空才继承"
  const cfg = { targets, settings: { msgTemplate: '【全局】{content}' }, keys: KEYS };

  // matchKey 纯函数级
  const env0 = makeEnv(fakeKV());
  const post = (path, secret, body) => new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Push-Secret': secret || '' }, body: JSON.stringify(body || { title: 'T', content: 'C' }) });
  const uMain = new URL(`${ORIGIN}/push/${SECRET}`);
  check('主密钥命中 __main__', (() => { const m = mod.matchKey(env0, new Request(uMain), uMain, '/push/', KEYS); return m && m.__main__ === true; })());
  const uK1 = new URL(`${ORIGIN}/push/key_price_aaa`);
  check('自定义密钥命中并返回配置', (() => { const m = mod.matchKey(env0, new Request(uK1), uK1, '/push/', KEYS); return m && m.id === 'k1' && m.msgTemplate === '【价格】{content}'; })());
  const uK3 = new URL(`${ORIGIN}/push/key_off_ccc`);
  check('停用密钥被 matchKey 拒绝', mod.matchKey(env0, new Request(uK3), uK3, '/push/', KEYS) === null);
  const uWrong = new URL(`${ORIGIN}/push/nope`);
  check('未知密钥被拒', mod.matchKey(env0, new Request(uWrong), uWrong, '/push/', KEYS) === null);
  check('checkSecret 传 keys 时认自定义密钥', mod.checkSecret(env0, new Request(uK1), uK1, '/push/', KEYS) === true);
  check('checkSecret 不传 keys 时仍只认主密钥（兼容）', mod.checkSecret(env0, new Request(uK1), uK1, '/push/') === false);

  // 端到端：不同密钥独立模板
  const kv = fakeKV();
  await kv.put('config', JSON.stringify(cfg));
  const env = makeEnv(kv);

  seen.length = 0;
  const rMain = await worker.fetch(post(`/push/${SECRET}`), env);
  const jMain = await rMain.json();
  check('主密钥仍用全局模板（历史行为不回归）', seen.some((s) => String(s.body).includes('【全局】')), JSON.stringify(seen.map((s) => s.body)));
  check('主密钥响应 key=主密钥', jMain.key === '主密钥', String(jMain.key));

  seen.length = 0;
  const rK1 = await worker.fetch(post('/push/key_price_aaa', '', { title: '推送通知', content: 'Price is below 47472.43' }), env);
  const jK1 = await rK1.json();
  check('密钥k1使用自己的正文模板（非全局）', seen.some((s) => String(s.body).includes('【价格】') && !String(s.body).includes('【全局】')), JSON.stringify(seen.map((s) => s.body)));
  const stateAfter = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), env)).json();
  check('密钥k1标题规则生效（日志记录改写后标题）', stateAfter.logs[0] && stateAfter.logs[0].title === '低于47472.43', stateAfter.logs[0] && stateAfter.logs[0].title);
  check('日志记录密钥来源', stateAfter.logs[0] && stateAfter.logs[0].keyName === '价格监控', stateAfter.logs[0] && stateAfter.logs[0].keyName);
  check('响应回传密钥名', jK1.key === '价格监控', String(jK1.key));

  seen.length = 0;
  const rK2 = await worker.fetch(post('/push/key_alert_bbb'), env);
  const jK2 = await rK2.json();
  check('密钥默认分组生效（只发告警目标）', jK2.summary.total === 1 && jK2.group === '告警', JSON.stringify(jK2.summary) + ' group=' + jK2.group);
  check('默认分组下默认目标未被调用', !seen.some((s) => s.url.includes('mk_default')), JSON.stringify(seen.map((s) => s.url)));

  seen.length = 0;
  const rOff = await worker.fetch(post('/push/key_off_ccc'), env);
  check('停用密钥推送被拒 403', rOff.status === 403, String(rOff.status));
  check('被拒时无投递请求', seen.length === 0);

  // query/header 传密钥也能命中
  seen.length = 0;
  const rQuery = await worker.fetch(new Request(`${ORIGIN}/push/x?token=key_price_aaa`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'T', content: 'C' }) }), env);
  check('query token 传自定义密钥可用', rQuery.status === 200 && (await rQuery.json()).key === '价格监控', String(rQuery.status));

  // 管理 API：保存密钥、加密落库、state 返回
  const kv2 = fakeKV();
  await kv2.put('config', JSON.stringify({ targets: [], settings: {} }));
  const e2 = makeEnv(kv2);
  const save = await worker.fetch(new Request(`${ORIGIN}/admin/api/keys`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json'}, body: JSON.stringify({ keys: [KEYS[0]] }) }), e2);
  check('密钥保存接口成功', (await save.json()).ok === true);
  const rawStored = await kv2.get('config', 'json');
  check('密钥 secret 加密落库（不出现明文）', !JSON.stringify(rawStored).includes('key_price_aaa'), JSON.stringify(rawStored).slice(0, 80));
  const st2 = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), e2)).json();
  check('state 返回解密后的密钥数组', st2.keys.length === 1 && st2.keys[0].secret === 'key_price_aaa', JSON.stringify(st2.keys));
  check('落库密文不含密钥明文', !JSON.stringify(rawStored).includes('key_price_aaa'), JSON.stringify(rawStored).slice(0, 100));
}

// ---------------- 11. 优化项：超时重试 / 测试链路 / 导出导入 / 健康状态 ----------------
section('优化项');
{
  // (A) fetchOut：4xx 不重试、5xx 与网络错误重试 1 次
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{"e":1}', { status: 400 }); };
  const r400 = await mod.fetchOut('https://x.example/a', { method: 'POST' });
  check('fetchOut：4xx 不重试（只调用 1 次）', calls === 1 && r400.status === 400, String(calls));

  calls = 0;
  globalThis.fetch = async () => { calls++; return calls === 1 ? new Response('err', { status: 503 }) : new Response('ok', { status: 200 }); };
  const r503 = await mod.fetchOut('https://x.example/b');
  check('fetchOut：5xx 重试 1 次后成功', calls === 2 && r503.status === 200, String(calls));

  calls = 0;
  globalThis.fetch = async () => { calls++; if (calls === 1) throw new Error('network down'); return new Response('ok', { status: 200 }); };
  const rNet = await mod.fetchOut('https://x.example/c');
  check('fetchOut：网络错误重试 1 次后成功', calls === 2 && rNet.ok, String(calls));

  calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('always down'); };
  let threw = false;
  try { await mod.fetchOut('https://x.example/d'); } catch { threw = true; }
  check('fetchOut：持续失败重试 1 次后抛出', threw && calls === 2, String(calls));
  globalThis.fetch = realFetch;

  // (B) 测试按钮走完整链路：套用全局标题规则 + 正文模板，返回 preview
  installFetch(); seen.length = 0;
  const kvT = fakeKV();
  await kvT.put('config', JSON.stringify({
    targets: [{ id: 't1', name: 'Bark', type: 'bark', enabled: true, config: { key: 'BK' } }],
    settings: { titleRules: 'below => 价格低于{num}', msgTemplate: '{title}\n{content}' },
  }));
  const eT = makeEnv(kvT);
  const testResp = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/test`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 't1' }) }), eT)).json();
  check('测试按钮返回 preview', !!(testResp.preview && testResp.preview.title && testResp.preview.content), JSON.stringify(testResp.preview));
  check('测试按钮的标题套用了标题规则', testResp.preview && testResp.preview.title === '价格低于47472.43', testResp.preview && testResp.preview.title);
  check('测试按钮投递成功', testResp.ok === true);

  // (C) 健康状态：测试后写入 health key，state 能读回
  const healthRaw = await kvT.get('health:t1', 'json');
  check('测试后写入目标健康状态', healthRaw && healthRaw.lastStatus === 'ok' && healthRaw.okCount === 1, JSON.stringify(healthRaw));
  const stateWithHealth = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), eT)).json();
  check('state 返回 health 映射', stateWithHealth.health && stateWithHealth.health.t1 && stateWithHealth.health.t1.lastStatus === 'ok', JSON.stringify(stateWithHealth.health));

  // (D) 配置导出/导入
  const kvE = fakeKV();
  await kvE.put('config', JSON.stringify({
    targets: [{ id: 'a', name: 'A', type: 'bark', enabled: true, config: { key: 'SECRET_A' } }],
    keys: [{ id: 'k1', secret: 'key_sec_1', name: 'K1' }],
    settings: { maxLogs: 42, msgTemplate: 'M{content}' },
  }));
  const eE = makeEnv(kvE);
  const exp = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/export`, { headers: { 'X-Admin-Key': ADMIN } }), eE)).json();
  check('导出含 targets/keys/settings', Array.isArray(exp.targets) && exp.targets.length === 1 && exp.keys.length === 1 && exp.settings.maxLogs === 42, JSON.stringify(exp).slice(0, 120));
  check('导出带格式标记', exp._format === 'push-relay-config-v1');

  // 导入到空配置
  const kvI = fakeKV();
  await kvI.put('config', JSON.stringify({ targets: [], settings: {} }));
  const eI = makeEnv(kvI);
  const imp = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/import`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json' }, body: JSON.stringify(exp) }), eI)).json();
  check('导入成功并回传数量', imp.ok === true && imp.targets === 1 && imp.keys === 1, JSON.stringify(imp));
  const stI = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), eI)).json();
  check('导入后目标/密钥/设置生效', stI.targets.length === 1 && stI.keys.length === 1 && stI.settings.maxLogs === 42, JSON.stringify({ t: stI.targets.length, k: stI.keys.length, m: stI.settings.maxLogs }));
  const impBad = await worker.fetch(new Request(`${ORIGIN}/admin/api/import`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN, 'Content-Type': 'application/json' }, body: '{"foo":1}' }), eI);
  check('导入非法配置返回 400', impBad.status === 400, String(impBad.status));

  // (E) 日志分片：多次写入都能读回（验证不再丢日志）
  const kvL = fakeKV();
  await kvL.put('config', JSON.stringify({ targets: [], settings: {} }));
  const eL = makeEnv(kvL);
  for (let i = 0; i < 5; i++) {
    await worker.fetch(new Request(`${ORIGIN}/push/${SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'L' + i, content: 'C' }) }), eL);
  }
  const stL = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), eL)).json();
  check('日志分片：连续 5 次推送日志全部保留', stL.logs.length === 5, String(stL.logs.length));
  const logKeys = [...kvL._m.keys()].filter((k) => k.startsWith('log:'));
  check('日志写入独立 key（非单 logs key）', logKeys.length === 5, String(logKeys.length));

  // (E2) 清空日志：必须同时删掉 log: 分片，刷新后才不会重新出现（回归 bug）
  const delRes = await worker.fetch(new Request(`${ORIGIN}/admin/api/logs`, { method: 'DELETE', headers: { 'X-Admin-Key': ADMIN } }), eL);
  check('清空日志接口返回 ok', delRes.status === 200, String(delRes.status));
  const logKeysAfter = [...kvL._m.keys()].filter((k) => k.startsWith('log:'));
  check('清空后 log: 分片全部删除', logKeysAfter.length === 0, String(logKeysAfter.length));
  const stLClear = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers: { 'X-Admin-Key': ADMIN } }), eL)).json();
  check('清空后 state 日志为空', stLClear.logs.length === 0, String(stLClear.logs.length));
}

// ---------------- 交易提醒定时引擎 ----------------
{
  const { usDstAt, nyToUtc, bjToUtc, schedBjDate, schedFirstFriday, buildScheduleEvents, matchScheduleEvents, withCustomNews, SCHED_SESSIONS, SCHED_KZ, SCHED_FOMC_2026 } = mod;
  // 美国夏令时边界
  check('美夏令时：3/7 冬 / 3/9 夏', !usDstAt(Date.UTC(2026,2,7,12)) && usDstAt(Date.UTC(2026,2,9,12)));
  check('美夏令时：11/1 切换', usDstAt(Date.UTC(2026,10,1,5)) && !usDstAt(Date.UTC(2026,10,1,7)));
  // 时区换算
  check('北京08:00=UTC00:00', new Date(bjToUtc(2026,3,15,8,0)).toISOString()==='2026-03-15T00:00:00.000Z');
  check('北京20:30=UTC12:30', new Date(bjToUtc(2026,3,15,20,30)).toISOString()==='2026-03-15T12:30:00.000Z');
  check('纽约07:00夏令=UTC11:00', new Date(nyToUtc(2026,7,15,7,0)).toISOString()==='2026-07-15T11:00:00.000Z');
  check('纽约07:00冬令=UTC12:00', new Date(nyToUtc(2026,1,15,7,0)).toISOString()==='2026-01-15T12:00:00.000Z');
  // 非农第一个周五
  check('2026-01 非农=2日', schedFirstFriday(2026,1)===2);
  check('2026-12 非农=4日', schedFirstFriday(2026,12)===4);
  check('2026-02 非农=6日', schedFirstFriday(2026,2)===6);
  // FOMC 表 8 次且都在 2026
  check('FOMC 2026 共 8 次', SCHED_FOMC_2026.length===8);
  check('FOMC 表全为 2026', SCHED_FOMC_2026.every((d)=>d.startsWith('2026-')));
  // 事件表分类齐全
  const ev = buildScheduleEvents(Date.UTC(2026,2,16,12,0));
  check('事件表含盘口', ev.some((e)=>e.cat==='sessions'));
  check('事件表含 Kill Zone', ev.some((e)=>e.cat==='killzones'));
  check('事件表含新闻', ev.some((e)=>e.cat==='news'));
  check('Kill Zone 有 5 个时段', SCHED_KZ.length===5);
  check('盘口有 5 个时点', SCHED_SESSIONS.length===5);
  check('每个事件都有北京日期', ev.every((e)=>/^\d{4}-\d{2}-\d{2}$/.test(e.bjDate)));
  // 命中匹配：北京 3/16 08:00 命中亚盘开盘；90 秒窗口
  const hit = matchScheduleEvents(ev, bjToUtc(2026,3,16,8,0)+10000);
  check('北京08:00 命中亚盘开盘', hit.some((e)=>e.id==='sess_asia_open'));
  check('命中窗口 90 秒外不触发', matchScheduleEvents(ev, bjToUtc(2026,3,16,8,0)+120000).length===0);
  // 周末不推送盘口
  const evWeekend = buildScheduleEvents(Date.UTC(2026,2,15,4,0)); // 3/15 周日 12:00 北京
  const satSessions = evWeekend.filter((e)=>e.cat==='sessions'&&schedBjDate(e.at)==='2026-03-15');
  check('周日无盘口事件', satSessions.length===0);
  // 自定义新闻并入
  const ev2 = withCustomNews(ev.slice(), { schedule:{ customNews:[{date:'2026-12-10',hh:20,mm:30,title:'CPI'}] } });
  check('自定义新闻并入事件表', ev2.some((e)=>e.title==='CPI'&&e.cat==='news'));
  check('自定义新闻时间=北京20:30', new Date(ev2.find((e)=>e.title==='CPI').at).toISOString()==='2026-12-10T12:30:00.000Z');
  // 管理接口：schedule 保存/读取/测试
  const kvS = fakeKVWithCfg([{ id:'wxpusher_main', name:'WxPusher', type:'wxpusher', enabled:true, config:{ appToken:'AT_x', uids:'UID_a' } }], {});
  const eS = makeEnv(kvS);
  const sSet = await worker.fetch(new Request(`${ORIGIN}/admin/api/schedule`, { method:'POST', headers:{'Content-Type':'application/json','X-Admin-Key':ADMIN}, body:JSON.stringify({ enabled:true, targetId:'wxpusher_main', sessions:true, killzones:false, news:true, customNews:[{date:'2026-12-10',hh:20,mm:30,title:'CPI 测试'}] }) }), eS);
  check('提醒设置保存返回 ok', sSet.status===200 && (await sSet.clone().json()).ok===true);
  const stS = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/state`, { headers:{'X-Admin-Key':ADMIN} }), eS)).json();
  check('state 返回 schedule 配置', stS.schedule && stS.schedule.targetId==='wxpusher_main' && stS.schedule.killzones===false);
  check('自定义新闻落库', stS.schedule.customNews.length===1 && stS.schedule.customNews[0].title==='CPI 测试');
  // 导出包含 schedule
  const exS = await (await worker.fetch(new Request(`${ORIGIN}/admin/api/export`, { headers:{'X-Admin-Key':ADMIN} }), eS)).json();
  check('导出含 schedule 字段', exS.schedule && exS.schedule.targetId==='wxpusher_main');
}

// ---------------- 汇报 ----------------
console.log(results.join('\n'));
console.log(`\n================ ${pass} passed, ${fail} failed ================`);
fs.unlinkSync(TMP);
process.exit(fail ? 1 : 0);
