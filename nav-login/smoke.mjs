// 书院导航自动登录桥的冒烟：假导航 + 假 GoTrue，不碰线上。跑法：node nav-login/smoke.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp, loadConfig } from './server.mjs';

const CODE = 'c'.repeat(64);
const ACCESS = 'a'.repeat(64);
const SECRET = 'academy-client-secret';
const SERVICE = 'service-role-key-for-test';
const ALICE = '11111111-2222-4333-8444-555555555555';
const users = {
  [ALICE]: { id: ALICE, email: 'alice@test.com', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
  '22222222-2222-4333-8444-555555555555': { id: '22222222-2222-4333-8444-555555555555', email: 'b@test.com', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: '2999-01-01T00:00:00Z' },
  '33333333-2222-4333-8444-555555555555': { id: '33333333-2222-4333-8444-555555555555', email: 'c@test.com', email_confirmed_at: null, banned_until: null },
};
const nav = { account: ALICE, clientId: 'academy', fail: false, tokenCalls: 0 };
// 假 GoTrue：generate_link 发 hash<n>，/verify 一次性兑换；verifyAs 可以让它回别的用户
const gt = { linkFail: false, links: 0, live: new Map(), verifyFail: false, verifyAs: null, lastVerifyHeaders: null };

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const body = (req) => new Promise((r) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => r(b)); });
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

const navPort = await listen(http.createServer(async (req, res) => {
  const b = await body(req);
  if (req.method === 'POST' && req.url === '/api/oauth/token') {
    nav.tokenCalls++;
    const j = JSON.parse(b || '{}');
    const ok = j.code === CODE && j.client_id === 'academy' && j.client_secret === SECRET && j.redirect_uri === 'https://academy.test/lotus-nav/callback';
    return nav.fail || !ok ? send(res, 400, { error: 'invalid_grant' }) : send(res, 200, { access_token: ACCESS, expires_in: 60 });
  }
  if (req.url === '/api/oauth/userinfo') {
    if (req.headers.authorization !== `Bearer ${ACCESS}`) return send(res, 401, {});
    return send(res, 200, { sub: nav.sub || 'n1', client_id: nav.clientId, site: 'academy', account_id: nav.account, account_name: 'x' });
  }
  send(res, 404, {});
}));

const gotruePort = await listen(http.createServer(async (req, res) => {
  const b = await body(req);
  if (req.headers.apikey !== SERVICE) return send(res, 401, { msg: 'no apikey' });
  if (req.method === 'POST' && req.url === '/auth/v1/verify') {
    gt.lastVerifyHeaders = req.headers;
    const j = JSON.parse(b);
    const uid = gt.live.get(j.token_hash);
    gt.live.delete(j.token_hash);
    if (gt.verifyFail || j.type !== 'magiclink' || !uid) return send(res, 403, { error_code: 'otp_expired' });
    return send(res, 200, { access_token: `at-${uid}`, refresh_token: `rt-${uid}`, token_type: 'bearer', expires_in: 3600, expires_at: 9999999999, user: { id: gt.verifyAs || uid } });
  }
  if (req.headers.authorization !== `Bearer ${SERVICE}`) return send(res, 401, { msg: 'no admin' });
  const m = req.url.match(/^\/auth\/v1\/admin\/users\/([0-9a-f-]+)$/);
  if (req.method === 'GET' && m) return users[m[1]] ? send(res, 200, users[m[1]]) : send(res, 404, { msg: 'User not found' });
  if (req.method === 'POST' && req.url === '/auth/v1/admin/generate_link') {
    const j = JSON.parse(b);
    const u = Object.values(users).find((x) => x.email === j.email);
    if (gt.linkFail || j.type !== 'magiclink' || !u) return send(res, 500, { msg: 'boom' });
    gt.links++;
    const hashed = `hash${gt.links}`;
    gt.live.set(hashed, u.id);
    return send(res, 200, { ...u, hashed_token: hashed, action_link: 'https://x', verification_type: 'magiclink' });
  }
  send(res, 404, {});
}));

const C = loadConfig({
  PORT: '0', SITE_URL: 'https://academy.test', NAV_LOGIN_PUBLIC: 'https://index.test', NAV_LOGIN_API: `http://127.0.0.1:${navPort}`,
  NAV_LOGIN_SECRET: SECRET, GOTRUE_URL: `http://127.0.0.1:${gotruePort}/auth/v1`, SUPABASE_SERVICE_ROLE_KEY: SERVICE,
});
const app = createApp(C);
const port = await listen(app);
const base = `http://127.0.0.1:${port}`;
const get = (path, cookie) => fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
const hashOf = (r) => new URLSearchParams(String(r.headers.get('location')).split('#')[1] || '');
const cookiesOf = (r) => Object.fromEntries((r.headers.getSetCookie() || []).map((c) => { const [kv, ...attrs] = c.split('; '); const i = kv.indexOf('='); return [kv.slice(0, i), { value: kv.slice(i + 1), attrs: attrs.join('; ') }]; }));
const redeem = (ticket, binder, extra = {}) => fetch(`${base}/lotus-nav/redeem`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(binder ? { cookie: `__Host-academy_navt=${binder}` } : {}), ...extra },
  body: typeof ticket === 'string' ? JSON.stringify({ ticket }) : ticket,
});

async function start(next = '/') {
  const r = await get(`/lotus-nav/start?next=${encodeURIComponent(next)}`);
  assert.equal(r.status, 302);
  const ck = (r.headers.getSetCookie() || [])[0] || '';
  const loc = new URL(r.headers.get('location'));
  return { loc, state: loc.searchParams.get('state'), cookie: ck.split(';')[0], raw: ck };
}
const cb = (q, cookie) => get(`/lotus-nav/callback?${q}`, cookie);
// 走一遍 start + callback，拿到票据和绑定 cookie
async function login(next = '/') {
  const s = await start(next);
  const r = await cb(`code=${CODE}&state=${s.state}`, s.cookie);
  const h = hashOf(r);
  return { r, ticket: h.get('ticket'), next: h.get('next'), binder: cookiesOf(r)['__Host-academy_navt']?.value };
}

// 1 start
let s = await start('/reader/abc');
assert.equal(s.loc.origin + s.loc.pathname, 'https://index.test/oauth/authorize');
assert.equal(s.loc.searchParams.get('client_id'), 'academy');
assert.equal(s.loc.searchParams.get('redirect_uri'), 'https://academy.test/lotus-nav/callback');
assert.match(s.state, /^[0-9a-f]{48}$/);
assert.match(s.raw, /^__Host-academy_nav=[0-9a-f]{48}\.[\w-]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', '/a b']) {
  const b = await start(bad);
  assert.equal(Buffer.from(b.cookie.split('.')[1], 'base64url').toString(), '/bookshelf', bad);
}

// 2 成功：网址里只有 60 秒票据，hashed_token 不出服务器；绑定 cookie 60 秒；state cookie 清掉
let L = await login('/reader/abc');
assert.ok(L.r.headers.get('location').startsWith('/nav-login#'));
assert.match(L.ticket, /^[0-9a-f]{64}$/);
assert.equal(L.next, '/reader/abc');
assert.ok(!L.r.headers.get('location').includes('hash1'), 'hashed_token 不能进网址');
let ck = cookiesOf(L.r);
assert.equal(ck['__Host-academy_nav'].value, '');
assert.match(ck['__Host-academy_nav'].attrs, /^Max-Age=0/);
assert.match(L.binder, /^[0-9a-f]{48}$/);
assert.equal(ck['__Host-academy_navt'].attrs, 'Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Lax');
assert.equal(L.r.headers.get('cache-control'), 'no-store');
assert.equal(gt.live.size, 1, '签票时只生成链接，不兑换');

// 3 兑换：带对的 cookie 才行；拿到会话；把 UA 和来源 IP 转给 GoTrue；verify 不带管理员令牌；绑定 cookie 清掉
let x = await redeem(L.ticket, L.binder, { 'user-agent': 'TestUA/1', 'x-real-ip': '203.0.113.9' });
assert.equal(x.status, 200);
assert.equal(x.headers.get('cache-control'), 'no-store');
assert.match(cookiesOf(x)['__Host-academy_navt'].attrs, /^Max-Age=0/);
assert.deepEqual(await x.json(), { nav: '', access_token: `at-${ALICE}`, refresh_token: `rt-${ALICE}`, expires_in: 3600, expires_at: 9999999999, token_type: 'bearer' });
assert.equal(gt.lastVerifyHeaders['user-agent'], 'TestUA/1');
assert.equal(gt.lastVerifyHeaders['x-forwarded-for'], '203.0.113.9');
assert.equal(gt.lastVerifyHeaders.authorization, undefined);
assert.equal(gt.live.size, 0);
assert.equal((await redeem(L.ticket, L.binder)).status, 410, '同一张票只能兑一次');

// 4 别的浏览器拿到票据：没 cookie / cookie 不对 都兑不了，而且票据就此作废
L = await login();
assert.equal((await redeem(L.ticket)).status, 410);
assert.equal((await redeem(L.ticket, L.binder)).status, 410, '没 cookie 试过一次后，带对的 cookie 也兑不了了');
L = await login();
assert.equal((await redeem(L.ticket, 'f'.repeat(48))).status, 410);
assert.equal(app.tickets.size, 0);

// 5 过期；同时兑三次只成一次
L = await login();
app.tickets.get(L.ticket).exp = Date.now() - 1;
assert.equal((await redeem(L.ticket, L.binder)).status, 410);
L = await login();
const all = await Promise.all([redeem(L.ticket, L.binder), redeem(L.ticket, L.binder), redeem(L.ticket, L.binder)]);
assert.deepEqual(all.map((y) => y.status).sort(), [200, 410, 410]);

// 6 请求体不对
assert.equal((await redeem('zz', 'b')).status, 400);
assert.equal((await redeem('{not json', 'b')).status, 400);
assert.equal((await redeem(JSON.stringify({ ticket: 'a'.repeat(5000) }), 'b')).status, 413);
assert.equal((await fetch(`${base}/lotus-nav/redeem`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ ticket: 'a'.repeat(64) }) })).status, 415);
assert.equal((await get('/lotus-nav/redeem')).status, 404, 'GET 兑换不行');

// 7 GoTrue /verify 失败、回来的不是这个号：502，不给会话
L = await login();
gt.verifyFail = true;
assert.equal((await redeem(L.ticket, L.binder)).status, 502);
gt.verifyFail = false;
L = await login();
gt.verifyAs = '99999999-2222-4333-8444-555555555555';
assert.equal((await redeem(L.ticket, L.binder)).status, 502);
gt.verifyAs = null;

// 8 重放回调 / state 不符：不去导航换码、不生成链接
const calls = nav.tokenCalls;
const links = gt.links;
s = await start();
let r = await cb(`code=${CODE}&state=${s.state}`);
assert.equal(hashOf(r).get('error'), 'failed');
r = await cb(`code=${CODE}&state=${'0'.repeat(48)}`, s.cookie);
assert.equal(hashOf(r).get('error'), 'failed');
assert.equal(hashOf(r).get('ticket'), null);
assert.equal(cookiesOf(r)['__Host-academy_navt'], undefined, '没成不发绑定 cookie');
assert.equal(nav.tokenCalls, calls);
assert.equal(gt.links, links);

// 9 导航说没绑定 / 换码失败 / 不是发给本站的
s = await start('/p');
r = await cb(`error=access_denied&error_description=not_bound&state=${s.state}`, s.cookie);
assert.equal(hashOf(r).get('error'), 'not_bound');
assert.equal(hashOf(r).get('next'), '/p');
nav.fail = true;
s = await start();
assert.equal(hashOf(await cb(`code=${CODE}&state=${s.state}`, s.cookie)).get('error'), 'failed');
nav.fail = false;
nav.clientId = 'dl';
s = await start();
assert.equal(hashOf(await cb(`code=${CODE}&state=${s.state}`, s.cookie)).get('error'), 'failed');
nav.clientId = 'academy';

// 10 号封禁 / 邮箱没验证 / 不存在：unavailable，不生成链接
const linksBefore = gt.links;
for (const acc of ['22222222-2222-4333-8444-555555555555', '33333333-2222-4333-8444-555555555555', '44444444-2222-4333-8444-555555555555']) {
  nav.account = acc;
  s = await start();
  assert.equal(hashOf(await cb(`code=${CODE}&state=${s.state}`, s.cookie)).get('error'), 'unavailable', acc);
}
assert.equal(gt.links, linksBefore);

// 11 generate_link 失败：failed
nav.account = ALICE;
gt.linkFail = true;
s = await start();
assert.equal(hashOf(await cb(`code=${CODE}&state=${s.state}`, s.cookie)).get('error'), 'failed');
gt.linkFail = false;

// 11b 已有凭据不重复获取：start 带 nu 先跳前端 check（不发 cookie）；skip=0 / nu 不对照旧去导航；兑票回带导航账号
{
  const NU = '0123456789abcdef01234567';
  let r2 = await get(`/lotus-nav/start?next=%2Freader%2Fx&nu=${NU}`);
  assert.equal(r2.status, 302);
  const h2 = new URLSearchParams(r2.headers.get('location').split('#')[1]);
  assert.ok(r2.headers.get('location').startsWith('/nav-login#'));
  assert.deepEqual([h2.get('check'), h2.get('nu'), h2.get('next')], ['1', NU, '/reader/x']);
  assert.equal(r2.headers.get('set-cookie'), null, 'check 这一跳不发 cookie');
  for (const q of [`nu=${NU}&skip=0`, 'nu=xyz', 'nu=']) {
    r2 = await get(`/lotus-nav/start?next=%2F&${q}`);
    assert.ok(r2.headers.get('location').startsWith('https://index.test/oauth/authorize?'), q);
  }
  nav.account = ALICE;
  nav.sub = NU;
  const L2 = await login('/');
  const x2 = await redeem(L2.ticket, L2.binder);
  assert.equal((await x2.json()).nav, NU);
  nav.sub = '';
}

// 12 健康检查、未知路径；没配密钥时 start 直接进 next
assert.deepEqual(await (await get('/lotus-nav/health')).json(), { ok: true, enabled: true });
assert.equal((await get('/lotus-nav/nope')).status, 404);
C.secret = '';
r = await get('/lotus-nav/start?next=%2Fprofile');
assert.equal(r.headers.get('location'), '/profile');
assert.equal(r.headers.get('set-cookie'), null);

app.close();
console.log('academy nav-login smoke: 全部通过');
process.exit(0);
