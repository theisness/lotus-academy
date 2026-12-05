// 书院从莲花导航自动登录的桥（2026-11-26）。零依赖、单进程，只听 127.0.0.1，nginx 把 /lotus-nav/ 转过来。
// 方案：ssbx/docs/2026-11-26-nav-auto-login-plan.md
//
// start：发 state（__Host-academy_nav cookie，兄弟子域写不进来），302 到导航授权页。
// callback：核 state → 服务器拿 code 去导航换 token、取 userinfo（核对 client_id / site 是书院）→
//   用 service_role 调 GoTrue 管理接口查这个号（在、没封禁、邮箱已验证）→ generate_link（magiclink，不发信）拿 hashed_token，
//   留在本进程内存里，换一张 60 秒一次性票据；另发 __Host-academy_navt cookie 把票据绑在这个浏览器上；
//   跳前端 /nav-login#ticket=…（票据在 # 后面，不进日志和 Referer）。
// redeem：前端 POST 票据 → 取出即删 → 核 cookie → 服务器自己调 GoTrue /verify 把 hashed_token 换成会话 → 回给前端 setSession。
//   hashed_token 在 GoTrue 里能活 MAILER_OTP_EXP（默认 24 小时），所以它不出服务器；网址里只有 60 秒的票据，
//   换个浏览器拿着票据也兑不了（防止把别人登进自己的号）。
// service_role 只给这个小服务（EnvironmentFile，root 600）。
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const trimEnd = (v) => String(v).replace(/\/+$/, '');

export function loadConfig(env = process.env) {
  const get = (k, d = '') => String(env[k] ?? d).trim();
  const navPublic = trimEnd(get('NAV_LOGIN_PUBLIC', 'https://index.ssbx.site'));
  return {
    host: get('HOST', '127.0.0.1'),
    port: Number(get('PORT', '8806')),
    siteUrl: trimEnd(get('SITE_URL', 'https://academy.ssbx.site')),
    navPublic,
    navApi: trimEnd(get('NAV_LOGIN_API', navPublic)),
    clientId: get('NAV_LOGIN_CLIENT_ID', 'academy'),
    site: get('NAV_LOGIN_SITE', 'academy'),
    secret: get('NAV_LOGIN_SECRET'),
    gotrue: trimEnd(get('GOTRUE_URL', 'http://127.0.0.1:8003/auth/v1')),
    serviceKey: get('SUPABASE_SERVICE_ROLE_KEY'),
  };
}

const STATE_COOKIE = '__Host-academy_nav';
const BIND_COOKIE = '__Host-academy_navt';
const STATE_TTL = 600;
const TICKET_TTL = 60;
const MAX_TICKETS = 1000;
const DEFAULT_NEXT = '/bookshelf';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAV_ID = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export function safeNext(raw) {
  const v = typeof raw === 'string' ? raw : '';
  if (v.length > 512 || !/^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(v)) return DEFAULT_NEXT;
  return v;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

// 超过上限就不再收，交给调用方回 413（先回应答再断开，别直接 destroy，否则对方只看到连接被掐）
function readBody(req, limit) {
  const tooLarge = () => Object.assign(new Error('too large'), { status: 413 });
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] || 0) > limit) return reject(tooLarge());
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', (d) => {
      if (over) return;
      size += d.length;
      if (size > limit) { over = true; reject(tooLarge()); return; }
      chunks.push(d);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

export function createApp(C) {
  const callbackUrl = `${C.siteUrl}/lotus-nav/callback`;
  const enabled = () => C.secret.length > 0 && C.serviceKey.length > 0;
  // 票据 → { hashed, accountId, binder, exp }。只在本进程内存里，重启即全部作废（最多让正在登录的人再点一次）
  const tickets = new Map();
  const sweep = () => {
    const now = Date.now();
    for (const [k, v] of tickets) if (v.exp <= now) tickets.delete(k);
  };
  const sweeper = setInterval(sweep, 30_000);
  sweeper.unref();

  const cookie = (name, value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const redirect = (res, location, cookies = []) => {
    const headers = { Location: location, 'Cache-Control': 'no-store' };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    res.writeHead(302, headers);
    res.end();
  };
  const json = (res, status, obj, cookies = []) => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    if (status === 413) headers.Connection = 'close';
    res.writeHead(status, headers);
    res.end(JSON.stringify(obj));
  };
  // 跳前端落点：票据和没成的原因都放 # 后面
  const toFront = (res, params, cookies = [cookie(STATE_COOKIE, '', 0)]) =>
    redirect(res, `/nav-login#${new URLSearchParams(params).toString()}`, cookies);

  const gotrue = async (path, init = {}, extra = {}) => {
    const headers = { apikey: C.serviceKey, 'Content-Type': 'application/json', ...extra };
    if (path.startsWith('/admin/')) headers.Authorization = `Bearer ${C.serviceKey}`;
    const r = await fetch(`${C.gotrue}${path}`, { ...init, headers, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, body: j };
  };

  async function fetchIdentity(code) {
    const t = await fetch(`${C.navApi}/api/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl, client_id: C.clientId, client_secret: C.secret }),
      signal: AbortSignal.timeout(8000),
    });
    const tj = await t.json().catch(() => ({}));
    if (!t.ok || typeof tj.access_token !== 'string') throw new Error(`token ${t.status}`);
    const u = await fetch(`${C.navApi}/api/oauth/userinfo`, {
      headers: { authorization: `Bearer ${tj.access_token}` },
      signal: AbortSignal.timeout(8000),
    });
    const uj = await u.json().catch(() => ({}));
    if (!u.ok) throw new Error(`userinfo ${u.status}`);
    if (uj.client_id !== C.clientId || uj.site !== C.site) throw new Error('userinfo 不是发给本站的');
    if (typeof uj.account_id !== 'string' || !UUID.test(uj.account_id)) throw new Error('userinfo 账号 id 不对');
    return { sub: String(uj.sub || ''), accountId: uj.account_id };
  }

  // 已有凭据不重复获取（2026-12-05）：导航打开入口带 nu=导航账号 id。会话在浏览器 localStorage 里，这里看不到，
  // 先跳前端 /nav-login#check=1 看：会话还在、兑票时记下的导航账号和本站号都对得上（24 小时内）就直接进 next，
  // 否则前端带 skip=0 回到这里走完整流程
  async function start(req, res, url) {
    const next = safeNext(url.searchParams.get('next'));
    if (!enabled()) return redirect(res, next);
    const nu = url.searchParams.get('nu') || '';
    if (NAV_ID.test(nu) && url.searchParams.get('skip') !== '0') {
      return redirect(res, `/nav-login#${new URLSearchParams({ check: '1', nu, next }).toString()}`);
    }
    const state = crypto.randomBytes(24).toString('hex');
    const u = new URL('/oauth/authorize', C.navPublic);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', C.clientId);
    u.searchParams.set('redirect_uri', callbackUrl);
    u.searchParams.set('state', state);
    redirect(res, u.toString(), [cookie(STATE_COOKIE, `${state}.${Buffer.from(next).toString('base64url')}`, STATE_TTL)]);
  }

  async function callback(req, res, url) {
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    const raw = readCookie(req, STATE_COOKIE);
    const [state = '', nextB64 = ''] = raw.split('.');
    const next = safeNext(nextB64 ? Buffer.from(nextB64, 'base64url').toString() : DEFAULT_NEXT);
    const q = (k) => url.searchParams.get(k);
    if (!enabled() || !state || !q('state') || !same(state, q('state'))) {
      log(`state 对不上 ip=${ip} cookie=${raw ? '有' : '无'}`);
      return toFront(res, { error: 'failed', next });
    }
    if (q('error')) {
      log(`导航没给码 ip=${ip} error=${q('error')} desc=${q('error_description')}`);
      return toFront(res, { error: q('error_description') === 'not_bound' ? 'not_bound' : 'failed', next });
    }
    const code = q('code') || '';
    if (!HEX64.test(code)) return toFront(res, { error: 'failed', next });

    let who;
    try {
      who = await fetchIdentity(code);
    } catch (err) {
      log(`换码失败 ip=${ip} ${String(err)}`);
      return toFront(res, { error: 'failed', next });
    }
    try {
      const u = await gotrue(`/admin/users/${who.accountId}`);
      const user = u.body || {};
      const banned = Boolean(user.banned_until) && Date.parse(user.banned_until) > Date.now();
      if (u.status !== 200 || user.id !== who.accountId || !user.email || !user.email_confirmed_at || banned) {
        log(`绑定的号不能用 ip=${ip} nav=${who.sub} account=${who.accountId} status=${u.status}${banned ? ' 已封禁' : ''}${u.status === 200 && !user.email_confirmed_at ? ' 邮箱未验证' : ''}`);
        return toFront(res, { error: 'unavailable', next });
      }
      // magiclink 只生成、不发信
      const g = await gotrue('/admin/generate_link', { method: 'POST', body: JSON.stringify({ type: 'magiclink', email: user.email }) });
      const hashed = g.body && g.body.hashed_token;
      if (g.status !== 200 || typeof hashed !== 'string' || !hashed || g.body.id !== who.accountId) {
        log(`generate_link 失败 ip=${ip} account=${who.accountId} status=${g.status}`);
        return toFront(res, { error: 'failed', next });
      }
      sweep();
      if (tickets.size >= MAX_TICKETS) {
        log(`票据太多 ${tickets.size}，拒绝签新票 ip=${ip}`);
        return toFront(res, { error: 'failed', next });
      }
      const ticket = crypto.randomBytes(32).toString('hex');
      const binder = crypto.randomBytes(24).toString('hex');
      tickets.set(ticket, { hashed, accountId: who.accountId, nav: NAV_ID.test(who.sub) ? who.sub : '', binder, exp: Date.now() + TICKET_TTL * 1000 });
      log(`签票 ip=${ip} nav=${who.sub} account=${who.accountId}`);
      return toFront(res, { ticket, next }, [cookie(STATE_COOKIE, '', 0), cookie(BIND_COOKIE, binder, TICKET_TTL)]);
    } catch (err) {
      log(`GoTrue 出错 ip=${ip} ${String(err)}`);
      return toFront(res, { error: 'failed', next });
    }
  }

  // 失败一律 410 / 400，不分「票据不存在」和「浏览器不对」，前端都按没成处理
  async function redeem(req, res) {
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    const clear = [cookie(BIND_COOKIE, '', 0)];
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'json_only' }, clear);
    let ticket = '';
    try {
      ticket = JSON.parse(await readBody(req, 2048)).ticket;
    } catch (err) {
      return json(res, err && err.status === 413 ? 413 : 400, { error: 'bad_request' }, clear);
    }
    if (typeof ticket !== 'string' || !HEX64.test(ticket)) return json(res, 400, { error: 'bad_request' }, clear);
    const rec = tickets.get(ticket);
    tickets.delete(ticket); // 取出即删：同一张票只能兑一次，兑不成也作废
    const binder = readCookie(req, BIND_COOKIE);
    if (!rec || rec.exp <= Date.now()) {
      log(`票据失效 ip=${ip}`);
      return json(res, 410, { error: 'expired' }, clear);
    }
    if (!binder || !same(binder, rec.binder)) {
      log(`票据不是这个浏览器的 ip=${ip} account=${rec.accountId} cookie=${binder ? '对不上' : '无'}`);
      return json(res, 410, { error: 'expired' }, clear);
    }
    try {
      const extra = {};
      if (req.headers['user-agent']) extra['User-Agent'] = String(req.headers['user-agent']).slice(0, 400);
      if (req.headers['x-real-ip']) extra['X-Forwarded-For'] = String(req.headers['x-real-ip']);
      const v = await gotrue('/verify', { method: 'POST', body: JSON.stringify({ type: 'magiclink', token_hash: rec.hashed }) }, extra);
      const s = v.body || {};
      if (v.status !== 200 || typeof s.access_token !== 'string' || typeof s.refresh_token !== 'string' || !s.user || s.user.id !== rec.accountId) {
        log(`verify 失败 ip=${ip} account=${rec.accountId} status=${v.status}`);
        return json(res, 502, { error: 'failed' }, clear);
      }
      log(`登录 ip=${ip} account=${rec.accountId}`);
      return json(res, 200, { nav: rec.nav, access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, expires_at: s.expires_at, token_type: s.token_type }, clear);
    } catch (err) {
      log(`verify 出错 ip=${ip} ${String(err)}`);
      return json(res, 502, { error: 'failed' }, clear);
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const done = (p) => p.catch((err) => {
      log(`出错 ${String(err)}`);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    });
    if (req.method === 'GET' && url.pathname === '/lotus-nav/start') return done(start(req, res, url));
    if (req.method === 'GET' && url.pathname === '/lotus-nav/callback') return done(callback(req, res, url));
    if (req.method === 'POST' && url.pathname === '/lotus-nav/redeem') return done(redeem(req, res));
    if (req.method === 'GET' && url.pathname === '/lotus-nav/health') return json(res, 200, { ok: true, enabled: enabled() });
    json(res, 404, { error: 'not_found' });
  });
  server.tickets = tickets; // 给冒烟测试看
  server.on('close', () => clearInterval(sweeper));
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const C = loadConfig();
  createApp(C).listen(C.port, C.host, () => log(`academy-nav-login 听 ${C.host}:${C.port}，${C.secret && C.serviceKey ? '已启用' : '未启用（缺密钥）'}`));
}
