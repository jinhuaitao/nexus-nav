<div align="center">

# Nexus 智能导航

**部署在 Cloudflare Worker 上的个人导航站**  
分组书签 · 即时搜索 · 快速便签 · 玻璃拟态外观 · 安全加固

[![Version](https://img.shields.io/badge/version-22.12.0-6366f1?style=flat-square)](package.json)
[![Runtime](https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?style=flat-square&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Storage](https://img.shields.io/badge/storage-R2%20Bucket-0ea5e9?style=flat-square)](https://developers.cloudflare.com/r2/)
[![Tests](https://img.shields.io/badge/tests-53%20passed-10b981?style=flat-square)](scripts/selftest.mjs)

</div>

---

## ✨ 特性一览

| | |
| :-- | :-- |
| 🔍 **即时搜索** | 输入即筛选分组与卡片（名称 / 标题 / 描述 / 网址），回车跳转搜索引擎，支持自定义引擎 |
| 🗂 **分组管理** | 分组与卡片均可拖拽排序（组内 / 跨组），支持私密分组、右键菜单、编辑模式 |
| 📝 **快速便签** | `Shift+N` 随时记录，自动保存，仅登录后可见 |
| 🎨 **外观定制** | Bing 每日壁纸或自定义图片 / 视频背景、毛玻璃、卡片浓度、图标尺寸、深浅主题 |
| 🔐 **安全加固** | PBKDF2 口令、应用内修改密码（自动吊销其他会话）、哈希会话、登录限流、CSP + SRI、SSRF 防护、可选 Turnstile |
| 📦 **导入导出** | Chrome / Edge 书签按文件夹自动分组，JSON 备份与恢复（覆盖前二次确认，仅接受 http/https 链接） |
| 🛡 **可靠保存** | 保存失败不再静默丢数据：保持「待保存」提示，恢复在线 / 切回页面自动补发 |
| 📱 **PWA** | 可安装到桌面 / 主屏；Service Worker 只缓存白名单 CDN 静态资源 |

---

## 🚀 快速部署

> **为什么是 Workers 而不是 Pages？**  
> Pages 构建环境不注入可建桶的 API Token，也不会自动创建 R2 资源；Workers Builds 会注入账号凭据，配合 `scripts/ensure-r2.mjs` 即可实现 **自动建桶 + 自动绑定**。

1. 将本仓库推送到 GitHub。
2. 打开 Cloudflare 控制台 → **Workers & Pages** → **Create application** → **Workers** → **Connect to Git**，选择仓库。
3. 按下表填写构建配置，点击 **Save and Deploy**。

| 配置项 | 填写内容 |
| --- | --- |
| Worker 名称 | `nexus-nav`（必须与 `wrangler.toml` 的 `name` 一致） |
| Build command | `npm install` |
| Deploy command | `npm run deploy` ← 会先幂等建桶再部署，**不要用默认的 `npx wrangler deploy`** |
| API Token | 保持默认（已包含 Workers R2 Storage 编辑权限） |

部署完成后访问 `https://nexus-nav.<你的子域>.workers.dev`，首次打开会引导创建管理员账号（口令至少 8 位）。

<details>
<summary><b>备选方案与兜底</b>（一键部署按钮 / 手动建桶 / 更换桶名）</summary>

<br>

- **一键部署给他人**：在 README 放 `[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/你的用户名/nexus-nav)`。该按钮会自动 provision 并绑定 R2，但要求仓库公开，且会先克隆到部署者自己的 GitHub 账号下。
- **手动兜底**：若构建日志报 `R2 bucket not found`，到控制台 **R2 → Create bucket**，名称填 `nexus-nav-data`，然后到 Worker 的 **Deployments → Retry build**。
- **更换桶名**：修改 `wrangler.toml` 的 `bucket_name` 即可，`scripts/ensure-r2.mjs` 会自动跟随解析。

</details>

---

## ⚙️ 系统设置

设置面板按四类组织，顶部标签切换，底部「恢复默认 / 保存更改」始终可见。面板为固定尺寸（宽 672px、高 640px，小屏由 88vh 封顶），切换分类时不会上下跳动，内容超出时仅中间内容区滚动。

| 分类 | 内容 |
| --- | --- |
| 🎨 **外观** | 背景源（Bing / 自定义 URL）、布局宽度、顶部栏透明度、图标大小、背景模糊、图标透明度、卡片浓度、浅色模式保留壁纸 |
| 🔍 **搜索** | 默认搜索引擎（与顶部快捷标签同步）、自定义搜索引擎地址前缀 |
| 🛡 **安全** | 修改登录密码（校验当前密码，成功后吊销其他设备会话）、人机验证（Turnstile）密钥与容错模式、保存 / 自检 / 清空，标签带状态圆点 |
| 💾 **数据** | 导入 Chrome / Edge 书签、备份（JSON）、恢复；附明文备份风险提示 |

> **提示**：设置面板是「事务式」的——打开时对可编辑字段做快照，面板内的改动（包括「恢复默认」）先只做预览并显示「未保存」标记；点「保存更改」才提交，点 × / 遮罩 / Esc 关闭会自动回滚，存在未保存改动时会先弹出确认。「恢复默认」只重置外观与搜索设置，**不会删除链接与便签**；备份文件为明文 JSON，包含私有链接与便签，请勿公开分享。

---

## 🛡 人机验证（Turnstile）

登录与初始化页面支持 Cloudflare Turnstile，**密钥可直接在应用内配置，保存后立即生效，无需刷新**。

<details>
<summary><b>配置步骤与优先级</b></summary>

<br>

1. Cloudflare 控制台 → **Turnstile** → **Add widget**（模式选 **Managed**），获取 Site Key 与 Secret Key。
2. 在该 widget 的 **Hostname Management** 中加入实际域名。⚠️ `*.workers.dev` 不会自动匹配，必须显式填写 `你的Worker名.你的子域.workers.dev`。
3. 登录导航站 → **系统设置 → 安全 → 人机验证**，填入两把密钥并保存。

| 优先级 | 来源 | 说明 |
| --- | --- | --- |
| 1 | 应用内设置（R2 `sys_settings`） | 设置页填写，未加密存储，掩码回显 |
| 2 | 环境变量 `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Dashboard Secret 或 `wrangler secret put`，加密存储 |
| — | 均未配置 | 自动关闭，登录不做人机校验 |

设置页会做**成对校验**（只配一半直接报错）与**填反拦截**（两把密钥相同直接拒绝）。

</details>

<details>
<summary><b>容错设计、自检与破窗</b></summary>

<br>

只对**非请求方原因**的失败降级放行（请求方无法主动制造，不会引入绕过）：

| 情况 | 处理 |
| --- | --- |
| Secret Key 无效 / 验证服务不可达 | **放行** + 顶部橙色告警，持续到配置修复 |
| 用户未验证、令牌过期或重复使用 | **拦截**（403），并返回具体错误码 |
| 开启「宽松模式」（仅排障用） | 未通过也放行，防护强度降低 |

**登不进去时**：

1. 打开 `/api/turnstile/diagnose`（无需登录，按 IP 限流），查看结论与修复建议：`not-configured` / `emergency-off` / `secret-invalid` / `secret-ok` / `unreachable`。
2. 控制台破窗：R2 桶中新增对象 `sys_turnstile_off`，内容填 `1` → **立即关闭**人机验证；删除或改为 `0` 即恢复。

常见错误码：`110100 / 400020` Site Key 无效或填反 · `110200 / 400021` 域名未授权 · `110500` 模式应为 Managed · `110600` 验证超时 · `400070` Site Key 已停用 · `missing-input-response` 页面未拿到令牌（先强制刷新）· `invalid-input-response` 两把密钥可能不同源。

</details>

---

## ⌨️ 快捷键

| 按键 | 作用 |
| --- | --- |
| `/` 或 `Ctrl / ⌘ + K` | 聚焦搜索框（弹窗打开时这些全局快捷键会被屏蔽，Esc 只关闭最上层弹窗） |
| `Enter` | 跳转搜索引擎（含 `.` 且无空格时直接打开网址） |
| `Esc` | 清空搜索 / 关闭弹窗 / 退出禅模式 / 退出编辑模式 |
| `Shift + Z` | 切换禅模式（搜索框聚焦 3 秒也会自动进入） |
| `Shift + N` | 打开快速便签（需登录） |

---

## 🔐 安全设计

| 方面 | 实现 |
| --- | --- |
| 口令存储 | PBKDF2-HMAC-SHA256，100,000 次迭代 + 16 字节随机盐；旧格式登录后透明升级；用户名不匹配时也执行等成本哈希，降低计时枚举 |
| 口令修改 | `POST /api/password` 校验当前密码（接入登录限流）后重写凭据，并吊销除当前会话外的全部会话；重新初始化也会清空旧会话 |
| 会话令牌 | 服务端 32 字节随机令牌，R2 只存 `sha256(token)`，30 天过期，登出即吊销 |
| 登录限流 | 同 IP 10 分钟失败 8 次临时锁定（429），成功即清零 |
| 页面安全 | 每请求随机 nonce 的 CSP、`frame-ancestors 'none'`、HSTS、Permissions-Policy、Alpine / Sortable / FontAwesome 的 SRI、无内联事件处理器 |
| 防自动填充 | 页面不常驻任何 `type="password"`：登录弹窗按需渲染；设置面板的登录密码 / Turnstile Secret Key 使用 `type="text"` + CSS 遮蔽（`.secret-input`）并带显示切换；搜索框另有常驻运行时守护，非用户输入导致的赋值会回滚到用户确认过的搜索词 |
| 元数据抓取 | `/api/meta` 需登录 + 限流；URL ≤ 2048 字符；逐跳校验重定向（≤ 3 跳）；仅解析 HTML，响应体超 512 KB 截断；图标只接受 http/https |
| SSRF 防护 | 仅放行 http/https，拦截 localhost、内网与保留地址段；IPv6 仅允许全球单播 `2000::/3`；补充 `.localdomain` / `.svc` / `.cluster.local` / `192.88.99.0/24` |
| 私密内容 | 匿名读取过滤私有分组 / 链接，不下发便签 `memo`；API 无通配 CORS，全部 `no-store`；404 同样带安全头 |
| 写入保护 | `/api/data` 4 MB 上限（按 UTF-8 字节计算）与结构校验（groups 必须为数组、settings 必须为对象）；初始化要求口令 ≥ 8 位并做写后回读 |

> 仍请注意：导出备份会把私有链接与便签以明文写入 JSON；当前为**单管理员模型**，多用户隔离需自行扩展。

---

## 🏗 架构与数据

```
nexus-nav-main/
├── _worker.js            # Worker 入口：路由 + API + 安全逻辑 + 前端页面模板
├── wrangler.toml         # name / main / R2 绑定（env.NAV_R2）
├── package.json          # deploy / dev / ensure-r2 / test / check
├── scripts/
│   ├── ensure-r2.mjs     # 部署前幂等建桶
│   └── selftest.mjs      # 53 项零依赖自测
└── README.md
```

<details>
<summary><b>路由与 R2 存储键</b></summary>

<br>

| 路由 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/` | GET | 否 | 单页应用（带 nonce CSP） |
| `/manifest.json` `/sw.js` | GET | 否 | PWA 清单与 Service Worker |
| `/api/status` | GET | 否 | 是否已初始化 |
| `/api/data` | GET / POST | GET 可选 / POST 必须 | 读取（匿名过滤私有内容）/ 保存导航与设置 |
| `/api/setup` `/api/login` `/api/logout` | POST | 否 / 否 / 是 | 初始化（清空旧会话）、登录、登出 |
| `/api/password` | POST | 是 | 修改登录密码（校验当前密码，吊销其他会话） |
| `/api/check` | GET | 是 | 校验会话 |
| `/api/meta` | GET | 是 | 抓取网页标题 / 描述 / 图标 |
| `/api/settings/turnstile` | GET / POST | 是 | 读取 / 保存 Turnstile 配置 |
| `/api/turnstile/config` | GET | 否 | 登录弹窗实时拉取配置（仅 Site Key） |
| `/api/turnstile/diagnose` | GET | 否 | 人机验证自检 |

| R2 Key | 内容 |
| --- | --- |
| `admin_hash` | 管理员用户名与 PBKDF2 口令记录 |
| `nav_data` / `nav_settings` | 分组链接数据 / 视觉与搜索设置（含 `memo`） |
| `sys_settings` | Turnstile 密钥与模式 |
| `sys_turnstile_off` | 应急关闭开关（控制台写入） |
| `session_<sha256>` / `login_fail_<ip>` / `meta_<ip>` / `diag_<ip>` | 会话、限流计数（登录成功时自动清理过期项） |

</details>

---

## 🧪 本地开发与自测

```bash
npm install       # 安装 wrangler
npm run dev       # 本地启动 wrangler dev
npm run deploy    # 自动建桶并部署
npm test          # 运行 53 项自测断言（零依赖、无需网络）
npm run check     # wrangler 干跑校验
```

自测覆盖（53 项）：SSRF 过滤（含 IPv4 映射 IPv6 绕过与新增保留域名）、PBKDF2 与旧格式升级、修改密码与多会话吊销、会话哈希存储 / 过期 / 吊销 / 清理、setup 与 login 限流、Turnstile 严格 / 宽松 / 降级、匿名数据过滤、`/api/meta` 鉴权与重定向拦截、损坏 R2 数据容错、JSON 体与 4MB 字节级限制、CSP / nonce / SRI / HSTS / Permissions-Policy / 无 CORS、登录弹窗不变量、设置面板无 `type="password"` 不变量、搜索框防自动填充不变量与版本一致性；设置面板事务回滚与快捷键守卫（弹窗打开时屏蔽全局快捷键、Esc 只关最上层、needsSetup 不可被 Esc 关闭）、IME 组合保护；并会真实执行页面脚本验证前端 `normalizeUrl` 白名单（防止模板字符串吞掉正则转义）与搜索框守护的回滚行为（自动填充前后、非聚焦注入、清空后重灌）。

---

## ❓ 常见问题

<details>
<summary><b>背景图 / 视频不显示？</b></summary>
<br>在「系统设置 → 外观」确认壁纸类型；自定义地址需填直链（图片 `.jpg` / `.png`，视频 `.mp4` / `.webm`）。CSP 仅允许 `https:` 图片与媒体，请使用 https 地址。
</details>

<details>
<summary><b>拖动排序松手后顺序不对 / 拖动时看不到卡片？</b></summary>
<br>v22.6 已修复。编辑模式下：组内拖动会同步 `x-for` 内部顺序，跨组拖动交给 Alpine 重建，并在每次拖放后比对 DOM 与数据顺序兜底。若仍复现，请检查是否安装了改写 DOM 的浏览器扩展。
</details>

<details>
<summary><b>搜索框被自动填充了账号？</b></summary>
<br>v22.11.3 已修复「打开系统设置后搜索框被灌值」：v22.11 在设置面板「安全」分类新增的修改密码输入框（加上 Turnstile Secret Key 共 4 个 `type="password"`）会在打开设置的瞬间进入 DOM，Chrome 密码管理器扫到密码框后会把页面第一个可见文本框（顶部搜索框）当「用户名框」填充。现在设置面板内所有敏感输入框都改为 `type="text"` + CSS 遮蔽（`.secret-input`）并带显示/隐藏切换，页面源码中不存在任何静态 `type="password"`；唯一的口令框在登录弹窗内（用户主动打开，且带标准 `autocomplete="username"` 框，浏览器会填对地方）。
<br>运行时守护（v22.11.3 重做）常驻且不再自动退出：只有「搜索框聚焦 + 可信输入事件（`inputType` 不是 `insertReplacementText`）」才更新基准搜索词，其余任何 DOM 值偏离（轮询 / `input` / `change` / `focus` / `pageshow` / `visibilitychange`）都会回滚到基准值；因此用户搜过一次之后再打开设置被灌值同样会被清掉。修改弹窗时请保持 `<template x-if="modals.login">`、`autocomplete` 标注与设置面板无 `type="password"`（均已写入自测）。
</details>

<details>
<summary><b>设置改乱了想还原？</b></summary>
<br>「系统设置」底部「恢复默认」只重置背景 / 布局 / 外观 / 搜索引擎，不会动链接与便签；重置后需要点「保存更改」才落库，直接关闭面板（会先确认「放弃更改」）即可恢复原设置。
</details>

<details>
<summary><b>能装到桌面 / 手机主屏吗？</b></summary>
<br>可以。站点自带 `manifest.json` 与 Service Worker（`/sw.js`），用浏览器「安装应用 / 添加到主屏幕」即可；Service Worker 只缓存白名单 CDN 静态资源，页面与接口始终走网络。
</details>

<details>
<summary><b>忘记密码 / 想换管理员账号？</b></summary>
<br>到 Cloudflare 控制台 → R2 桶 <code>nexus-nav-data</code> → 删除对象 <code>admin_hash</code>（链接、设置与便签都保存在 <code>nav_data</code> / <code>nav_settings</code>，不受影响），刷新站点即可重新进入「初始化管理员」流程。重新初始化会自动清空此前残留的全部会话令牌。
</details>

<details>
<summary><b>数据存在哪？会丢吗？</b></summary>
<br>导航与设置存 R2 的 `nav_data` / `nav_settings`，管理员凭据存 `admin_hash`，会话存 `session_*`（30 天过期）。建议定期在「系统设置 → 数据」导出 JSON 备份。
</details>

---

## 🗓 版本演进

| 版本 | 主题 | 摘要 |
| --- | --- | --- |
| **v22.12.0** | 设置事务与快捷键 | 设置面板改为快照 / 预览 / 保存事务：未保存关闭先确认并自动回滚，新增「未保存」提示；新增 `Ctrl / ⌘ + K` 聚焦搜索；弹窗打开时屏蔽全局快捷键、Esc 只关最上层、初始化流程不可被 Esc 跳过；修复输入法组合期间 Enter 误触发搜索 / 保存 |
| **v22.11.3** | 设置防填充 | 修复「打开设置后搜索框被灌入账号」：设置面板密码框全部改为 `type="text"` + CSS 遮蔽（页面无静态 `type="password"`），并加显示/隐藏切换；搜索框守护改为常驻 + 基准值回滚，不再因用户输入过一次或 60 秒超时失效 |
| **v22.11.2** | 设置面板 | 系统设置改为固定尺寸（宽 672px / 高 640px，小屏 88vh 封顶），切换分类不跳动，内容区独立滚动 |
| **v22.11.1** | 防填充加固 | 搜索框运行时守护升级为「事件拦截 + 持续检查（60 秒）」，覆盖 input / change / focus / pageshow / visibilitychange；其它常驻文本框补齐 autocomplete=off 与密码管理器忽略标记 |
| **v22.11** | 密码与可靠性 | 应用内修改密码并吊销其他会话；统一 JSON 体校验与 4MB 字节级限制；损坏数据容错；保存失败提示与自动重试；链接仅允许 http/https；HSTS / Permissions-Policy；弹窗无障碍属性 |
| v22.10 | 设置分类 | 设置面板拆分为 外观 / 搜索 / 安全 / 数据 四类；新增默认引擎切换与备份风险提示 |
| v22.9.2 | 安全加固 | PBKDF2 口令、会话哈希存储、CSP + SRI、`/api/meta` 限流与逐跳校验、移除通配 CORS |
| v22.9 | 登录体验 | 登录弹窗重做、密码可见性、Caps Lock 提示、Turnstile 配置即时生效 |
| v22.8 | 点击修复 | 遮罩 `@click.self` 替代全局监听，修复弹窗打开即关闭 |
| v22.7 | 防自动填充 | 密码框按需进 DOM，根治账号被填进搜索框 |
| v22.6 | 拖拽修复 | 修复跟手克隆体被隐藏、`x-for` 顺序错乱 |
| v22.5 | 人机验证 | Turnstile 应用内配置、容错降级、自检与破窗开关 |
| v22.2 | 安全加固 | 随机会话令牌、加盐口令、SSRF 防护、匿名隐藏便签 |

> 更详细的设计取舍与排障记录见 `_worker.js` 头部的版本注释。
