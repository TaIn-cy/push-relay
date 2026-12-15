/**
 * 端到端测试：用「我们自己的 webhook 接收端」验证企微/飞书适配器。
 * 起一个本地 HTTP 服务器当接收端；覆盖 fetch 让适配器的真实请求
 * 转发过去（URL 仍保留官方域名以通过白名单校验）。
 * 这样可直接检查请求体、签名，并测通成功路径（本地端返回 errcode/code=0）。
 * 运行：node test/e2e-live.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src', 'index.js');
const TMP = path.join(__dirname, '_worker_e2e.mjs');
fs.writeFileSync(TMP, fs.readFileSync(SRC, 'utf8') + '\nexport { ADAPTERS };\n');
const { ADAPTERS } = await import('file://' + TMP.replace(/\\/g, '/'));

const msg = { text: 'push-relay 自有 webhook 接收测试' };
const FAKE_WC = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=MY_OWN_KEY_123';
const FAKE_FS = 'https://open.feishu.cn/open-apis/bot/v2/hook/MY_OWN_KEY_123';
const FAKE_LK = 'https://open.larksuite.com/open-apis/bot/v2/hook/MY_OWN_KEY_123';
const SECRET = 'MY_SIGN_SECRET';

// ---------- 我们自己的 webhook 接收端 ----------
const received = [];       // { url, path, method, headers, body(parsed) }
const rawUrls = [];        // 适配器实际请求使用的（规范化后）URL
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let parsed = raw;
    try { parsed = JSON.parse(raw); } catch {}
    const isWc = req.url.startsWith('/cgi-bin/webhook');
    received.push({ path: req.url, method: req.method, headers: req.headers, body: parsed });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // 模拟平台成功响应：企微 errcode=0 / 飞书 code=0，走通适配器成功分支
    res.end(isWc ? '{"errcode":0,"errmsg":"ok"}' : '{"code":0,"msg":"ok","data":{}}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(String(input));
  rawUrls.push(String(input));
  return origFetch(`http://127.0.0.1:${PORT}${u.pathname}${u.search}`, init);
};

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
}

try {
  console.log('\n===== 企业微信机器人 → 自有 webhook =====');
  const wc = ADAPTERS.wecom_bot;
  const r1 = await wc.send({ webhook: FAKE_WC }, msg);
  const b1 = received[received.length - 1]?.body;
  console.log('  收到请求体:', JSON.stringify(b1));
  check('企微请求成功送达自有 webhook，适配器判定 ok=true', r1.ok === true, JSON.stringify(r1));
  check('企微 msgtype=markdown', b1?.msgtype === 'markdown');
  check('企微 markdown.content = 消息正文', b1?.markdown?.content === msg.text);
  check('企微使用 POST + application/json',
    received[received.length - 1]?.method === 'POST' &&
    /application\/json/.test(received[received.length - 1]?.headers?.['content-type'] || ''));

  // 带首尾空格 + 尾斜杠的粘贴场景（上次修复的规范化）
  const r2 = await wc.send({ webhook: '  ' + FAKE_WC + '///  ' }, msg);
  check('企微带空格/尾斜杠的地址被规范化后正常送达', r2.ok === true && rawUrls[rawUrls.length - 1] === FAKE_WC, rawUrls[rawUrls.length - 1]);

  const r3 = await wc.send({ webhook: FAKE_FS }, msg);
  check('企微填错域名（飞书地址）被本地拦截', r3.ok === false && /域名应为/.test(r3.detail || ''), r3.detail);
  const r4 = await wc.send({ webhook: FAKE_WC.replace('https:', 'http:') }, msg);
  check('企微 http 地址被本地拦截', r4.ok === false && /HTTPS/.test(r4.detail || ''), r4.detail);

  console.log('\n===== 飞书机器人 → 自有 webhook =====');
  const feishu = ADAPTERS.feishu_bot;
  const r5 = await feishu.send({ webhook: FAKE_FS }, msg);
  const b5 = received[received.length - 1]?.body;
  console.log('  收到请求体:', JSON.stringify(b5));
  check('飞书请求成功送达自有 webhook，适配器判定 ok=true', r5.ok === true, JSON.stringify(r5));
  check('飞书 msg_type=text', b5?.msg_type === 'text');
  check('飞书 content.text = 消息正文', b5?.content?.text === msg.text);
  check('飞书未提供密钥时不带 sign 字段', b5?.sign === undefined && b5?.timestamp === undefined);

  // 带签名密钥：独立复现飞书签名算法 HMAC-SHA256(key=`ts\nsecret`, data='') base64
  const r6 = await feishu.send({ webhook: FAKE_FS, secret: SECRET }, msg);
  const b6 = received[received.length - 1]?.body;
  console.log('  带签名请求体:', JSON.stringify(b6));
  const expectedSign = crypto.createHmac('sha256', `${b6?.timestamp}\n${SECRET}`).update('').digest('base64');
  check('飞书带签名时 timestamp 为当前秒级时间戳', Math.abs(Number(b6?.timestamp) - Math.floor(Date.now() / 1000)) <= 5, b6?.timestamp);
  check('飞书 sign = Base64(HMAC-SHA256(ts+换行+secret, 空串))，与官方算法一致', b6?.sign === expectedSign, `got=${b6?.sign} exp=${expectedSign}`);
  check('飞书带签名仍能成功送达', r6.ok === true, JSON.stringify(r6));

  // 国际版
  const r7 = await feishu.send({ webhook: FAKE_LK }, msg);
  check('飞书国际版 open.larksuite.com 被支持并成功送达', r7.ok === true, JSON.stringify(r7));

  // 规范化与拦截
  const r8 = await feishu.send({ webhook: '  ' + FAKE_FS + '///  ' }, msg);
  check('飞书带空格/尾斜杠的地址被规范化后正常送达', r8.ok === true && rawUrls[rawUrls.length - 1] === FAKE_FS, rawUrls[rawUrls.length - 1]);
  const r9 = await feishu.send({ webhook: FAKE_WC }, msg);
  check('飞书填错域名（企微地址）被本地拦截', r9.ok === false && /域名应为/.test(r9.detail || ''), r9.detail);
  const r10 = await feishu.send({ webhook: FAKE_FS.replace('https:', 'http:') }, msg);
  check('飞书 http 地址被本地拦截', r10.ok === false && /HTTPS/.test(r10.detail || ''), r10.detail);

  console.log(`\n自有 webhook 共收到 ${received.length} 个请求`);
  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====\n`);
} finally {
  globalThis.fetch = origFetch;
  server.close();
}
process.exit(fail ? 1 : 0);
