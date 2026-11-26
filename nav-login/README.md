# 书院从莲花导航自动登录

人员管理（index.ssbx.site/member-manage/）里给成员的书院号开了「自动登录」后，从莲花导航点书院会直接登成那个号。
整体方案在 ssbx 仓库 `docs/2026-11-26-nav-auto-login-plan.md`。

链路：导航项地址 `https://academy.ssbx.site/lotus-nav/start?next=/` → 导航授权页 → `/lotus-nav/callback`（本服务：核 state、
找导航换码取 userinfo、用 service_role 查号并 `generate_link` 生成 magiclink，存在内存里换一张 60 秒票据，
另发 cookie 把票据绑在这个浏览器上）→ 前端 `/nav-login#ticket=…` → `POST /lotus-nav/redeem`（本服务调 GoTrue `/verify`
换成会话）→ 前端 `setSession` 后整页跳到 next。

- 代码：`server.mjs`（零依赖，Node 22），冒烟 `node nav-login/smoke.mjs`（假导航 + 假 GoTrue）。
- 线上：academy 机 `/opt/academy-nav-login/server.mjs`，systemd `academy-nav-login`（`academy-nav-login.service`，DynamicUser），
  只听 127.0.0.1:8806；密钥在 `/etc/academy-nav-login.env`（root 600，见 unit 文件注释）。
- nginx：`/etc/nginx/conf.d/academy.ssbx.site.conf` 的 `location ^~ /lotus-nav/`，限速区 `navlogin`（`00-ratelimit.conf`，每 IP 每分钟 30 次）。
- 更新：`scp nav-login/server.mjs academy.ssbx.site:/opt/academy-nav-login/ && ssh academy.ssbx.site systemctl restart academy-nav-login`。
- 关掉：导航项地址改回 `https://academy.ssbx.site`；要彻底停就 `systemctl disable --now academy-nav-login`。
- 副作用：生成 magiclink 会顶掉这个号还没点的「重置密码」邮件链接（GoTrue 两者共用一个 recovery token）。
