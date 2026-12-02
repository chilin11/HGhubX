# thePorny 视频源接入说明

> 本文记录 `theporny.com` 作为第二个内置视频源的适配方式，以及本地打 Android 包时踩到的坑。

## 1. 为什么不能只加一行 URL

HGhubX 原本只对接黄果 AI 一套后端。thePorny 是**另一套协议**：

| | 黄果 AI | thePorny |
| --- | --- | --- |
| 业务通道 | `GET/POST /api/*` | `POST https://v2.<mirror>/js`（路由放在请求体 `url` 字段） |
| 响应信封 | `{"status":1,"data":...}` | `{"r":"<base64>"}`，AES-256-CBC + OpenSSL `Salted__`，口令硬编码在前端 |
| 视频 id | 数字 | 字符串（`65f0...`） |
| 集数 | 多集，每集一个播放地址 | 单片，详情里直接给 `m3u8s` 数组 |
| 分页 | `pagination.pages` | 裸数组，无总数 |
| 评论 / 帖子 / 榜单 / 专题 / 标签 / 登录 | 有 | 无 |

因此「加源」= 加一个**协议适配层**，不是改个地址。

## 2. 代码结构

### Rust（协议层）

- `src-tauri/src/tp.rs`（新增）
  - AES 信封解密：`decrypt_envelope` / `decode_body`
    - KDF 是 CryptoJS 默认的 `EVP_BytesToKey(MD5, 1 轮)`，不是 PBKDF2
    - 已用线上真实样本与 FIPS-197 向量双向校验
  - 请求构造：`build_body`（`app` / `uuid` / `version` / `theLink` 等字段）
  - 字段映射：`to_card` → `VideoCard`，`to_detail` → `Detail`（恒 1 集）
  - 业务命令：`feed` / `detail` / `play` / `search` / `related` / `categories`
  - `feed(page, pool)`：`pool` 是首页内容池（`home_recent` / `home_hot` / …）
  - 设备号 `device_uuid()`：全进程固定一个，落盘 `device.json`（站点只生成一次
    `uu1d`，每次请求都换新号会被风控判成大量陌生设备）
  - 线路粘滞 `STICKY_HOST` / `STICKY_DNS`：上次成功的镜像与解析模式优先，
    避免每个请求都从死掉的线路开始重试
  - 403 blocked 冷却 `BLOCKED_UNTIL`：命中后 90 秒内不再发任何请求
  - `search_sorted` + `search_body`：站点唯一支持排序的入口
    （`sortBy=time|views` + `filterCategory=all|91|taiwan|japan|eu`），
    白名单收敛，非法值回落默认

- `src-tauri/src/lines.rs`
  - `Protocol` 枚举（`Hg` / `ThePorny`）+ `protocol_of(origin)` 按主机名判定
  - `FIXED` 内置源增加 thePorny
  - 探活按各自协议：thePorny 发一次 `/getWhitelist` 看能不能解密出 JSON
    （只看站点首页会误判——SPA 外壳是静态文件，被 WAF 拦的是 `/js`）

- `src-tauri/src/net.rs`
  - 新增 `post_json`：与 `get` 共用目标校验 / DNS 固定 / 客户端缓存，
    但带 JSON body 且**不跟随重定向**（避免 body 被重放到未校验地址）
  - 4xx/5xx 不当作链路错误抛掉，交给协议层判定（`403 blocked` 是 WAF 语义）

- `src-tauri/src/api.rs`
  - `api_video` / `api_play` / `api_related` / `api_like` / `api_collect` /
    `api_comments` / `api_comment_send` 的 `id` 由 `i64` 改为 `String`
    ——字符串 id 是 thePorny 的硬约束，黄果 AI 侧再 parse 回数字
  - 每个命令按 `current_protocol()` 分发；无对应能力的命令返回明确错误或空结果
  - 新增 `api_protocol`：返回协议标识 + 分类清单（thePorny 的分类由后端给）

### 前端

- `src/protocol.ts`（新增）
  - `ProtocolInfo` / `CAPS` 能力表 / `fetchProtocol()`
  - `ProtocolProvider` + `useCaps()`

  > ⚠️ 关键约束：`Feed` / `Player` 是每帧都在跑的热路径，**不能**在它们内部各自
  > `useProtocol()`。多出来的那一次状态更新会让拿到首片后的 hls 实例被重建，
  > 表现为分片无限重试、`stall` 用例超时。协议只在 `AppProvider` 里读一次，通过
  > Context 下发。

- `src/types.ts`：新增 `VideoId = string`，`VideoCard.id` / `Detail.id` / `PlayInfo.id` / `RankItem.video_id` 改用它
- `src/store.tsx`：`likes` / `favs` / `history` 的 id 统一字符串化（读取时迁移旧数据）
- `src/pages/Category.tsx`：分类来自 `categoriesOf(proto)`；无能力的入口（吃瓜 / 专题 / 标签 / 排行榜）直接不渲染。
  thePorny 的频道页是**纯列表**，不画排序 chip（站点分类页没有排序）
- `src/pages/Home.tsx`：thePorny 首页顶部是站点的 5 个内容池 chip，切换改 `api_feed` 的 `pool`
- `src/pages/Search.tsx` / `src/components/InplaceSearch.tsx`：thePorny 下提供
  「最新 / 最热」+ 分类过滤，直接映射到站点搜索页真实支持的 `sortBy` / `filterCategory`
- `src/components/Feed.tsx`：单片源隐藏「选集 / 集数徽标 / 上下划切集 / 评论」
- `src/pages/Sources.tsx`：源列表显示协议标签（`短剧` / `单片`），添加源时给出协议提示

## 3. 验证

```bash
# Rust：解密、字段映射、端到端密文
cargo test --manifest-path src-tauri/Cargo.toml --lib

# 联网自检（手动，需 --ignored）
cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_hg
cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_hg_covers_concurrent
# 新图封面回归：修复前这页稳定缺几张
cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_hg_fresh_covers_all_resolve -- --nocapture
cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_tp_probe -- --nocapture

# 前端：类型 + 构建
pnpm build

# 浏览器回归（需已安装 Chrome）
export BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
pnpm test:playback          # 5/5
pnpm test:theporny-source   # 协议适配专项
pnpm test:mobile-layout     # 16/16
pnpm test:api-loading
pnpm test:diagnostic-copy
```

`pnpm test:theporny-source` 用 thePorny 真实响应形状驱动真实组件，断言：

1. 分类来自后端且顺序一致
2. 吃瓜 / 专题 / 标签 / 排行榜入口不渲染
3. 播放器不出现选集 / 集数 / 切集 / 评论
4. 分类页是纯列表（无任何排序 chip），分类请求不带 `sort`
5. 首页 5 个内容池都切到了对应 `pool`（`home_hot` / `home_vip` / …）
6. 搜索页点「最热 / 最新」真的传 `sort=views / time`，分类过滤传 `cate=japan` 等
7. `api_protocol` 只读一次，详情按字符串 id 请求
8. 无上游流量、无页面异常

## 4. 打 Android 包的两个坑

`src-tauri/gen/` 已被 gitignore，所以下面两处修改**不会进版本库**；重新
`tauri android init` 后需要再改一次。

### 4.1 `node tauri` 解析不到 CLI

生成的 `app/build.gradle.kts` 里：

```kotlin
rust {
    rootDirRel = "../../../"   // ← 指向 src-tauri
}
```

gradle 的 `rustBuild*` 任务会以该目录为 cwd 执行 `node tauri android android-studio-script`，
而 pnpm 把 `@tauri-apps/cli` 装在仓库根，于是报
`Cannot find module '<repo>/src-tauri/tauri'`。

修法：在 `src-tauri/gen/android/cli/tauri` 放一个转发入口（同时 `chmod +x`），
并把 `rootDirRel` 改成 `"../cli"`：

```js
#!/usr/bin/env node
process.chdir("<repo-root>");        // CLI 靠 cwd 找 tauri.conf.json
await import("file://<repo-root>/node_modules/@tauri-apps/cli/tauri.js");
```

> 必须是 ESM 写法：仓库根 `package.json` 有 `"type": "module"`，
> 无扩展名脚本会被当成 ESM，用 `require` 会报 `require is not defined`。

### 4.2 环境变量

```bash
export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export NDK_HOME="$HOME/Library/Android/sdk/ndk/27.2.12479018"
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
```

### 4.3 构建与签名

```bash
npx tauri android build --apk --target aarch64

BT="$HOME/Library/Android/sdk/build-tools/35.0.0"
SRC=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
"$BT/zipalign" -f -p 4 "$SRC" /tmp/aligned.apk
# 口令走环境变量，不要把 keystore 密码写进仓库
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass env:KEYSTORE_PASS --key-pass env:KEY_PASS \
  --v2-signing-enabled true --v3-signing-enabled true --out out.apk /tmp/aligned.apk
```

最终包约 133 MB（只含 arm64-v8a），体积主要来自仓库自带的 hgvideo 插件
（`libonnxruntime.so` 24 MB + Qualcomm QNN 库约 100 MB），与本改动无关。

## 4.4 两个易错点（都是实测踩出来的）

### 4.4.1 id 类型：服务端给数字，命令签名是 String

黄果 AI 的 `/api/*` 返回 **数字** id（`id: 12`），thePorny 返回 **字符串** id。
Tauri 命令 `api_play(id: String)` 是强类型的，传数字过去 serde 直接报
`invalid type: integer, expected a string`，界面上就是「invalid id / 加载失败」。

TypeScript 的类型注解**不会**在运行时转换，所以必须在 `src/api.ts` 的响应边界
统一归一化（`asCard` / `asPaged` / `asDetail` / `asPlay`）。
`pnpm test:id-coercion` 把这个契约钉死了。

### 4.4.2 排序/内容池：首页 + 搜索，分类页没有

这一条我前后改错两次，最后用站点真实 SPA + mock `/js` 通道跑通才定下来。
三个地方语义完全不同，别混：

| 位置 | 有没有 | 实际是什么 |
| --- | --- | --- |
| 首页 | ✅ 5 个内容池 | `home_recent` / `home_hot` / `home_vip` / `home_japan` / `home_high` |
| 搜索页 | ✅ 2 个排序 | `sortBy=time|views`，另有 `filterCategory` 过滤 |
| 分类页 | ❌ 没有 | 站点就是个纯列表，只有 `page` + `type` |

**首页内容池**来自 a1 模板的 `listHomeVideos()` + `updateTitleNames()`：

```js
[{type:"home_hot",target:"homeHotVideosObject"},
 {type:"home_recent",...}, {type:"home_vip",...},
 {type:"home_japan",...}, {type:"home_high",...}]
```

对应标签：最新上传 / 当前热播 / VIP专区 / 日本高清 / 站长推荐。
切换时 `api_feed` 带上 `pool`，后端转成 `/sevenVideos?page=N&type=<pool>`。

> 注意：`/video/hot`、`/video/recent` 这些路由只在 a1 的 `ui` 路由表里。
> thePorny 走 `originForApp="a2"`（`Qi` 表），那张表**只有**
> `video` / `videos` / `search` / `video/:id`。所以 `/video/hot` 在 thePorny
> 上会被当成 `/video/:id` 解析成**详情页**——实测请求确实变成了
> `/sevenVideos/hot`（详情），不是列表。这就是我第一版错的地方。

**搜索页排序**是站点唯一真正的排序入口，`/search` 把 `sort` 映射成：

| 控件 | 请求字段 |
| --- | --- |
| 最新 / 最热 | `sortBy=time` / `views` |
| 全部分类 / 国产91 / 台湾传媒 / 日本 / 欧美 | `filterCategory=all/91/taiwan/japan/eu` |

`keywords:"1"` 是站点自己的「不带关键词」写法，所以能不带词直接按排序浏览。

**分类页确实没有排序**。实测 `/videos?type=c0`：

```
最热:0  最新:0  排序:0  热门:0
请求只发：/sevenVideos?page=1&type=c0
带 ?sort=views / ?sortBy=views / ?order=views 完全一样
```

所以分类页现在是纯列表，不给任何排序 chip。

### 4.4.3 封面只显示一部分

三个原因叠在一起，前两个是表象，第三个才是主因：

1. `Img` 组件一次失败就永久灰块 → 改为退避重试 400ms / 1.2s / 2.8s，
   并加 cache-buster 绕开 WebView 负缓存。
2. 一屏几十张封面同时打本地 `/img` → 上游 CDN 限速。
   Rust 侧 `load_image` 加信号量（并发 6）+ 单张失败重试一次。
3. **主因：原图床上新图命中空的边缘缓存。** 刚发布的封面在
   `pic.qnlycc.cn` 上返回 `HTTP 200` + `Content-Length: 0` +
   `X-Cache-Lookup: Cache Hit`。状态码是成功的，解密必然失败，于是那张图永久留白；
   **而且重试同一个地址永远是空的**，所以退避重试救不回来。

   站点自己有 `cdn.webp` 配置（`/cdn-config.js`）：
   `base: https://new2.qnlycc.cn`，`hosts: [pic/new/image.qnlycc.cn, pic.aluxvl.cn, huangguoai.com]`。
   候选地址 = `new2.<...>` + **pathname** + `.webp`（保留原扩展名、不带 query）。
   同一时刻候选源是完整的：

   ```
   pic  : 200  len=0       ct=text/html   x-cache-lookup=Cache Hit
   new2 : 200  len=570624  ct=image/jpeg  (解密后 RIFF/WEBP)
   ```

   所以 `media.rs` 现在按站点 `crypto-image-rules.js::webpUrl` 逐条对齐实现了
   `webp_candidate()`：先试原图，失败再试候选源（能用原图就不多下一份，
   与站点顺序一致）。

实测覆盖（`cargo test --lib -- --ignored live_hg_fresh_covers_all_resolve`）：

```
40 张封面全部成功，其中 9 张由候选源救回
```

修复前那 9 张就是「分类里只显示一部分」缺的那些。

### 4.4.3b 用一阵子就断连（换网能恢复）

这是三个 bug 叠加，全部与「被站点风控盯上」有关。共同特征是**换 IP 就恢复**，
所以看起来像本地 DNS 坏了，其实是站点在按 IP 限流。

**① 每次请求都换设备号（主因）**

站点 `tryToVerifyOrAddUuid()` 只在首次生成一次 `uu1d` 写进 localStorage，
之后 `buildJsRequest()` 每次从 localStorage 读**同一个值**：

```js
C = localStorage.getItem("uu1d") || "novalue"
// { endpoint, fields: { app, isStandalone, theLink, uuid: C, url, version } }
```

我们的 `new_uuid()` 是**每个请求都生成一个新的**（还带秒级时间戳）。
站点风控看到的是「同一 IP 上短时间内冒出成千上万个陌生设备」，跑一会儿就拒绝。

修复：设备号改为**全进程固定一个**，首次生成后落盘到 `device.json`
（与 `line.json` 同目录），重启复用。`tp::bind_uuid()` 在 setup 里调用。

**② 每个请求都从第一条镜像重新试**

`post_js` 之前每次都从 `API_HOSTS[0]` 开始，每条镜像再跑 3 种解析模式。
第一条不通时，一个请求就要 **7 × 3 = 21 次失败尝试**，这些失败全部计入风控。

修复：`STICKY_HOST` 记住上次成功的镜像并优先复用；`STICKY_DNS` 同理记住
上次成功的解析模式（默认仍是抗污染的 Pinned）。这与站点自己按
`latency_*` 挑最快线路的做法一致。

**③ 命中 403 blocked 后继续猛打**

站点把 403 blocked 视为「这个 IP 可疑」，而且站点自己还会往 `/banned`
再报一次。我们之前会继续把剩下 6 条镜像全试一遍，越打封得越久。

修复：命中 blocked 后记 90 秒冷却（`BLOCKED_UNTIL`），冷却期内 `post_js`
**不发任何请求**，直接返回带剩余秒数的错误。前端 `RATE_LIMITED` 正则让这类
错误不再进入「网络抖动重试」分支。

顺带把封面前端重试从 3 次收到 2 次（Rust 侧已经对原图/候选源各重试一次，
再叠就是 8 次上游请求）。

实测效果（`cargo test --lib live_tp_probe -- --ignored --nocapture`）：

```
修复前：7 条镜像 × 3 模式，全量打满才返回
修复后：v2.cdn199.com  ERR 270ms  已暂停 90 秒
        v2.kekecdn.net ERR   0ms  临时限制，请 89 秒后再试
        v2.luchu.org   ERR   0ms  ...
```

测试锁死了这三点：`device_uuid_is_stable_across_requests`（含并发）、
`device_uuid_survives_restart`、`host_order_prefers_the_last_good_mirror`、
`dns_mode_order_prefers_the_last_good_mode`、`blocked_enters_cooldown_and_stops_sending`、
`blocked_cooldown_holds_under_concurrency`。

> 注意：设备号是进程级全局状态，涉及它的两个用例用 `UUID_TEST_LOCK` 串行，
> 否则会互相清缓存而偶发失败。

### 4.4.4 打包时前端没被重新嵌入

`tauri::generate_context!` 在**编译期**把 `dist/` 打进二进制。cargo 默认不会因为
`dist/` 变化就重编这个 crate，于是「前端改了、包没变」。已在 `src-tauri/build.rs`
里显式声明 `cargo:rerun-if-changed=../dist`。

## 5. 已知限制

- thePorny 的业务通道有 Cloudflare IP 级拦截。命中时所有镜像都返回
  `403 {"blocked":true}`，此时列表/详情取不到数据，界面会提示换网络；
  这不是解析错误，换出口 IP 即可。
- 站点重建 `main.<hash>.js` 后，AES 口令与 `version` 可能变；
  口令在 `tp.rs::PASS`，版本在 `tp.rs::VERSION`。
- 该源不支持登录，因此点赞 / 收藏 / 评论只在本地生效或被明确拒绝。
