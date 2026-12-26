# Agent Installation and Maintenance Guide

本文件面向任意 AI Agent，目标是安装、验证或维护一个无构建步骤的 Chromium Manifest V3 扩展。

指南不绑定任何 Agent 产品、自动化 harness、浏览器控制协议或专用工具。可根据当前环境使用普通的文件操作、命令行、浏览器界面、开发者工具或任何标准自动化方式。若某项操作需要用户登录、人工确认或图形界面，不要假设自己能够绕过。

## 1. 目标与边界

扩展用于恢复北大教学网旧版 HLS 播放器的异常停顿。它只应改善用户已获授权内容的播放体验。

不要添加以下能力：

- 绕过登录、付费、访问控制或版权保护。
- 提供课程视频导出、保存或分享功能，或收集凭据、上传播放数据。为正常播放而进行的浏览器缓存预取不属于导出功能。
- 扩展到无关网站或申请非必要权限。
- 引入远程代码或未经审阅的第三方脚本。

不要在日志、Issue、提交或回复中暴露完整课程 URL、Cookie、令牌或 `auth_data`。

## 2. 项目结构

```text
manifest.json   # 扩展入口与站点匹配规则
content.js      # 全部运行逻辑，无外部依赖
README.md       # 面向人类的安装与使用说明
AGENTS.md       # 本文件
LICENSE         # MIT 许可证
```

无需 `npm install`，没有构建产物，也不要把 ZIP 或本地诊断文件提交到仓库。

## 3. 通用安装流程

### 获取源码

可以下载并解压仓库 ZIP，或使用标准 Git：

```bash
git clone https://github.com/yibotongxue/pku-video-recovery.git
```

安装目录必须是直接包含 `manifest.json` 和 `content.js` 的项目根目录。

### 静态检查

如果环境中有 Node.js，可执行：

```bash
node --check content.js
```

同时确认 `manifest.json` 是合法 JSON，并至少包含：

- `manifest_version: 3`
- 指向 `content.js` 的内容脚本
- `run_at: "document_start"`
- `all_frames: true`
- `world: "MAIN"`
- 匹配范围仅为 `https://onlineroomse.pku.edu.cn/player*`

没有 Node.js 时，可使用浏览器扩展管理页的加载错误或其他通用 JavaScript 解析器进行检查，不需要为此安装大型依赖。

### 加载扩展

在支持的 Chromium 浏览器中：

1. 打开扩展管理页。Chrome 通常为 `chrome://extensions`；其他浏览器可使用其对应扩展管理地址。
2. 启用开发者模式。
3. 选择“加载已解压的扩展程序”或等价功能。
4. 选择项目根目录。
5. 确认扩展已启用，然后刷新教学网播放页。

刷新是必要的：已打开页面不会自动获得一个需要在 `document_start` 注入的脚本。

如果当前环境无法操作扩展管理界面，请向用户提供这些步骤，不要尝试修改浏览器安全策略或静默安装扩展。

## 4. 通用验证流程

只使用用户有权访问的课程页面，并在执行会中断当前播放的测试前获得用户同意。

### 检查扩展是否运行

打开教学网视频。播放器通常位于跨域框架中，因此浏览器开发者工具的控制台上下文必须选择 `onlineroomse.pku.edu.cn` 对应的播放器框架；也可以选择直接打开播放器页面进行测试。

执行：

```js
window.__pkuVideoRecovery.debug()
```

预期结果：

- 返回对象而不是 `undefined`。
- `publicApiFound` 为 `true`。
- `video` 包含 `currentTime`、`readyState`、`seeking` 和 `bufferAhead` 等状态。
- `activeDownload` 反映播放器分片请求的进展；有进展时不应触发重启。
- `prefetch` 包含暂停预取的目标范围、完成数量、字节数和当前请求。
- 正常播放时，`currentTime` 应持续推进。

`hlsFound: false` 不一定表示失败。当前教学网播放器可能把 HLS 对象封装在闭包内，扩展的首选恢复路径是播放器公开接口，而不是直接访问 HLS 对象。

### 验证恢复接口

确认用户允许视频短暂重新缓冲后，记录当前状态：

```js
const before = document.querySelector('video')?.currentTime;
window.__pkuVideoRecovery.recover();
```

等待视频重新加载，然后检查：

```js
const video = document.querySelector('video');
({
  before,
  after: video?.currentTime,
  paused: video?.paused,
  readyState: video?.readyState,
  seeking: video?.seeking,
  debug: window.__pkuVideoRecovery.debug()
})
```

成功标准：

- 没有要求刷新整个课程标签页。
- 恢复位置接近触发前的位置。
- 倍速保持不变。
- 视频最终继续推进，且 `seeking` 不持续停留在 `true`。
- 后续缓冲继续增长。

不要在正常播放的页面上无必要地反复调用恢复接口。

### 验证暂停预取

在用户允许暂停并下载后续分片后：

1. 暂停视频，确认 `video.paused` 为 `true`。
2. 等待若干秒并多次调用 `window.__pkuVideoRecovery.debug()`。
3. 确认 `prefetch.completedCount` 或 `completedBytes` 逐步增加，且视频保持暂停。
4. 如需手动触发一次调度，可运行 `window.__pkuVideoRecovery.prefetch()`；已有请求进行时不要重复调用。
5. 恢复播放后，播放器应能通过浏览器 HTTP 缓存复用已预取分片，避免重复下载。

默认只预取 VOD 当前位置之后约 600 秒，会话内总量上限 200 MB；播放器已有活动分片请求或系统开启节省流量时不要启动额外预取。不要移除这些带宽保护措施，除非用户明确要求。

## 5. 自动检测逻辑

`content.js` 每 2 秒检查一次视频。只有同时满足以下条件才考虑恢复：

- 页面中存在视频。
- 视频没有暂停，也没有播放结束。
- 页面处于可见状态。
- 播放时间至少约 9 秒没有推进。
- 距离上一次恢复动作已超过冷却时间。
- 当前没有仍在正常推进的分片下载；最近 25 秒内有下载进展时应继续等待。

暂停时的预取与自动恢复是两条独立路径：预取不得自动恢复播放，也不得因为用户暂停而触发播放器重启。

恢复级别依次为：

1. 通过播放器公开接口重新初始化视频源，并恢复进度与倍速。
2. 中止仍在更新的 SourceBuffer，再重新初始化。
3. 尝试下一片的位置。
4. 保存进度后刷新播放页，并防止短时间内在同一位置循环刷新。

修改这些阈值时，应避免把正常启动缓冲、用户主动暂停或后台标签页误判为故障。

## 6. 常见问题排查

### `window.__pkuVideoRecovery` 未定义

依次确认：

1. 扩展已加载并启用。
2. 当前页面 URL 符合 manifest 的匹配规则。
3. 安装或重新加载扩展后已刷新页面。
4. 控制台选择的是播放器框架，而不是外层课程页面。

### `publicApiFound` 为 `false`

教学网页面结构或播放器接口可能已经变化。先检查是否仍存在：

```js
document.querySelector('#cmcPlayer_container')?.__vue__?.player
```

以及该对象是否包含 `stopPlay`、`playerPlay` 和 `playervars`。不要盲目调用不存在的接口，也不要在证据不足时扩大站点权限。

### 恢复后仍在同一位置卡住

区分以下情况：

- 后续分片不存在或服务器返回错误：扩展无法修复服务端内容。
- 播放器没有请求后续分片：检查公开恢复接口是否仍然有效。
- 页面完全无响应：可能是浏览器或渲染进程问题，不是本扩展的主要适用范围。
- 视频已暂停：自动检测会按设计跳过，需要用户主动播放。

### 控制台选错框架

外层课程地址和内嵌播放器地址不同。读取不到扩展或视频元素时，先核对当前上下文，不要据此认定安装失败。

## 7. 修改与提交检查清单

- 保持无构建、无远程依赖的结构，除非项目维护者明确接受新的设计。
- 维持最小站点匹配范围与最小权限。
- 不改变正常暂停、倍速和用户主动拖动行为。
- 优先使用可验证的恢复路径，刷新只能作为最后方案。
- 对异步恢复增加冷却和去重，避免循环刷新。
- 修改后检查 JavaScript 语法和 manifest JSON。
- 在真实播放页验证正常播放、手动恢复以及进度和倍速保持。
- 不提交课程 URL、令牌、Cookie、截图中的个人信息或本地诊断文件。
- 文档中如实说明已验证与尚未验证的环境，不承诺能够修复所有播放故障。
