# 播客金句短视频工具（podcast-quote-cf）

把一集播客变成可发布的竖屏金句短视频：粘贴链接 → 自动转写 → 自动提取金句 → 导出 1080×1920 视频与 SRT/VTT 字幕。

技术：Cloudflare Workers + Workers Assets（静态前端）。转写与视频渲染全部在浏览器本地完成（transformers.js Whisper + Canvas + MediaRecorder），服务器只做链接解析与音频代理，不存任何用户数据。线上地址形态：`https://podcast-quote-tool.<你的子域>.workers.dev`

## 目录
- `src/index.js` — Worker：`/api/resolve` 链接解析、`/api/audio` Range 音频代理（含 SSRF 防护、限流、大小上限）
- `public/index.html` — 移动端优先单页前端（导入 → 选金句 → 导出三步）
- `wrangler.toml` — Worker 配置（name = `podcast-quote-tool`，assets 指向 `public`）

## 功能
- **导入三选一**（链接为默认推荐）：粘贴链接 / 上传音频 / 粘贴逐字稿（支持 `[mm:ss]` 时间戳，无时间戳按句分配时间）
- **链接解析**（服务端 `/api/resolve`）：音频直链（mp3/m4a/wav/ogg/aac）、小宇宙单集页（音频+标题/播客名/封面/时长，小宇宙播客主页可列单集）、Apple Podcasts 单集/主页（经 iTunes Lookup + RSS）、RSS feed 列最近 15 集供选；解析失败返回明确中文原因
- **音频代理**（`/api/audio`）：Range 分段下载带进度与取消；防滥用——每 IP 限流、400MB 上限、仅允许音频 content-type、URL 校验防 SSRF（拒绝内网/本机/元数据地址，逐跳校验重定向）
- **转写**：浏览器端 transformers.js Whisper（tiny/base/small 可选，模型走国内镜像 hf-mirror.com 优先、官方源 huggingface.co 回退）；长音频按 4 分钟分段处理防内存爆；下载与转写进度条 + 取消按钮；转写逐段可编辑
- **金句提取**：转写完成或逐字稿生成后**自动提取并直接跳到选金句页**；无标点中文长串先切成金句长度再打分；保证有转写就有候选（弱句标注「备选句」）。打分规则：短句、强观点词、对比句式、数字、疑问/感叹、反复强调、态度词、比喻。候选带分数/时间戳/入选理由，可勾选、改文字/标题/起止秒、试听、手动添加
- **导出**：9:16 竖屏 Canvas 预览（播客名+金句标题、声波、逐句大字字幕当前句高亮）；背景 6 种渐变 + 2 种纯色 + 封面图上传/单集封面；单条逐个导出或多条合并导出；按时间段截取原音频，MediaRecorder 导出 1080×1920 视频（MP4/WebM 按浏览器支持自动选）；SRT/VTT 导出（每条 ≤2 行、每行 ≤16 字），片段字幕与全文字幕都可导
- **项目保存**：标题、转写、金句选择、背景、来源链接存 localStorage；不存音频本体，重开后重新下载/上传音频即可继续
- 界面中文、移动端优先、三步流程；页脚「不会代码，也能做产品」

## 部署步骤（GitHub + Cloudflare Workers Builds）
1. **建 GitHub 仓库**：新建仓库，建议名 `podcast-quote-cf`，把本目录文件推上去（`src/`、`public/`、`wrangler.toml`、`README.md`、`.gitignore`）。
2. **连接 Workers Builds**：Cloudflare 后台 → Workers 和 Pages → 创建 → 连接 GitHub 仓库 `podcast-quote-cf`；构建命令留空，部署命令 `npx wrangler deploy`，根目录 `/`（仓库根即本目录）。首次部署后得到 `podcast-quote-tool.<子域>.workers.dev`。
3. **验证**：打开站点，粘贴一个小宇宙单集链接 → 解析出标题/封面 → 下载音频 → 转写（首次会下载模型）→ 自动跳到选金句页 → 勾选后导出视频与 SRT，确认能下载播放。
4. **（可选）自定义域名**：Worker → 设置 → 触发器 → 自定义域，绑定自己的域名。注意：个别浏览器环境下 workers.dev 域名加载 Hugging Face 模型可能受限，绑自定义域名更稳。

无需任何密钥、数据库或付费服务。

## 本地开发
```bash
npx wrangler dev --port 8789 --local
# 打开 http://127.0.0.1:8789
```

接口自测：
```bash
curl -s -X POST http://127.0.0.1:8789/api/resolve -H 'Content-Type: application/json' \
  -d '{"url":"https://www.xiaoyuzhoufm.com/episode/<单集ID>"}'
curl -s -D - -o /dev/null -H 'Range: bytes=0-1023' \
  'http://127.0.0.1:8789/api/audio?url=<音频直链URL编码>'
```

## 安全说明
- `/api/resolve` 与 `/api/audio` 均做 SSRF 校验：仅 http/https、无账号密码、拒绝内网/本机/链路本地/元数据地址与数字编码 IP，重定向逐跳复检
- 音频代理仅放行音频 content-type（octet-stream 需带音频扩展名），单文件上限 400MB
- 限流为单实例内存实现（尽力而为）：解析 30 次/分钟/IP，音频 240 次/分钟/IP；流量变大后可升级为 Durable Object / KV 计数
- 用户音频与转写不离开浏览器（转写模型从公共 CDN 下载）；请只处理你有权使用的播客内容，发布时注明来源并遵守平台规则

## 已知限制
- 转写质量与速度取决于设备与模型大小；手机建议用 tiny/base，长单集转写耗时较久，可分段等待或改用逐字稿模式
- 视频导出为实时录制（时长与片段等长），导出时需保持页面在前台
- 小宇宙/Apple 解析依赖对方公开页面结构，结构变更时需更新 `src/index.js` 的解析逻辑
