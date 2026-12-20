# 一句话出动画的原理

记录时间：2026-12-19

这份文档回答一个问题：**为什么跟 AI 说一句话，就能出来一条视频？**

结论先放这里：**它不是"生成画面"，而是"把这句话翻译成一个能自动播放的网页，再把这个网页按时间逐帧截图，最后连成视频"。**

---

## 一、整条链路

```
一句话
  │  ① 翻译层：LLM 拆成分镜 JSON（时长/文案/主体/配色/动效）
  ▼
分镜结构（examples/storyboard-30s.json 就是这个形状）
  │  ② 表达层：每段分镜 → 一个网页（HTML/CSS/JS 或 Next.js 页面）
  ▼
可寻址的页面：暴露 window.__seek(tMs)
  │  ③ 采样层：把时钟拨到 t → 截图 → t += 1/fps → 重复
  ▼
frames/ 下的 jpg 序列
  │  ④ 编码层：ffmpeg 按 fps 编码 H.264，混一条音频轨
  ▼
MP4
```

对应到代码：

| 层 | 位置 |
| --- | --- |
| ① 翻译 | LLM 自己完成，提示词见 `src/index.ts` 里 `render_storyboard` 的引导文案 |
| ② 表达 | `site/src/app/render/demo/page.tsx`（Next.js）、`examples/inline-motion.html`（纯 HTML） |
| ③ 采样 | `src/render.ts` 的 `captureFrames` + `SEEK_HOOK` |
| ④ 编码 | `src/render.ts` 的 `encode`（ffmpeg） |

**核心判断：只有第 ① 层是"智能"的，第 ②③④ 层是 100% 确定的执行器。** 不确定性被关在"生成网页"这一步里，出片这一步没有任何随机性。所以同一句话跑两遍，成片能一模一样——这不是运气，是设计。

---

## 二、为什么能"一句话"

动画的自由度其实很少，只有四个：**什么时候、出现什么、怎么动、动多久**。这四个都能参数化，LLM 只是往槽位里填值。

它填的不是像素，是一张分镜表：

```json
{
  "durationSec": 30,
  "size": "vertical",
  "segments": [
    { "page": "/render/demo", "durationSec": 6, "text": "..." }
  ]
}
```

这就是为什么 `render_storyboard` 可以只收一段文案就出片——模型产出的中间产物是结构，不是画面。

**代价也在这里**：一句话到分镜之间必然有信息缺口，模型会自己补默认值。不锁死风格模板，同一句话每次出来的配色、节奏、镜头都会漂。

---

## 三、为什么是"逐帧定位"，不是录屏

这是整个方案成立的关键，也是它和"录屏出片"最大的区别。

`render.ts` 注入了一段时钟接管代码（`SEEK_HOOK`），逻辑等价于：

```js
window.__mcpSeek = (tMs) => {
  window.__seek?.(tMs);                    // 页面自定义的定位函数
  for (const anim of document.getAnimations()) {
    anim.pause();
    anim.currentTime = tMs;                // CSS 动画 / WAAPI
  }
  for (const v of document.querySelectorAll("video")) {
    v.pause();
    v.currentTime = tMs / 1000;            // <video>
  }
};
```

抓帧循环就是：拨时钟 → 截一张 → 下一帧。

**用逻辑时间代替真实时间**，所以：

- 机器卡一下，不影响第 137 帧长什么样
- 不出掉帧，不会因为渲染慢导致成片时长变长
- 可以任意跳转，从第 3 秒开拍也行（`startOffsetSec`）

录屏是反过来的：真实时间驱动，掉一帧就是画面抖动 + 时长漂移，而且永远不可复现。

---

## 四、硬规矩：画面状态 = 时间的纯函数

`examples/inline-motion.html` 开头写死了一条注释：

> 规矩：画面状态只能由时间纯函数推导，禁止 `Math.random` / `setTimeout` 驱动视觉。

两种写法都在遵守这条：

**纯 CSS（inline-motion.html）**——交给浏览器合成器，服务自动定位它的时间轴。

```css
.title { animation: rise 1s 0.25s cubic-bezier(.2,.8,.2,1) both; }
@keyframes rise {
  from { opacity: 0; transform: translateY(56px); }
  to   { opacity: 1; transform: none; }
}
```

**React 状态驱动（demo/page.tsx）**——每一帧都是算出来的，不是播出来的。

```ts
const p = t / DURATION_MS;
const titleIn = easeOut(t / 900);
const hue = 200 + 90 * p;
const spin = p * 360;
```

页面整体就是一个 `f(t)`。给任意 t，直接算出那一帧的完整状态。

**违反这条会怎样**：`setTimeout` 驱动的动效，帧和时间的对应关系断掉，`__seek` 拨过去看到的是上一步的残留，成片就会跳帧、错位、内容叠在错误的位置。这比用哪个框架重要得多。

---

## 五、Next.js 和浏览器，谁在画

容易误会的一点：**Next.js 不画动画，它只是把画布送到浏览器面前。**

Next.js 在这个链路里只干两件事：

1. 把 TSX 编译成浏览器能跑的 HTML/CSS/JS
2. 起一个服务，让渲染器能用 `http://localhost:3000/render/demo` 访问到

真正让东西动起来的是浏览器内置的三层之一：

| 动效来源 | 谁在算 | 例子 |
| --- | --- | --- |
| CSS 动画引擎 | 浏览器合成器 | `.glow { animation: drift 6s infinite alternate }` |
| requestAnimationFrame | JS 主线程 | `setT(ms)` 每帧重渲染 React |
| Web Animations API / `<video>` / Canvas | 浏览器 | `SEEK_HOOK` 里那三段 |

**用 Next.js 写动画，准确说法是：用 Next.js 写了一个时间的函数。**

### 本项目里哪些目录用 Next.js

| 路径 | 版本 | 用途 |
| --- | --- | --- |
| `site/` | Next 16.5.3 | **动画画布**，唯一动画路由 `/render/demo` |
| （`E:\ai\model\model-compass`） | Next 15.5.29 | 模型罗盘内容站，与出片无关 |

`site/` 是可选外壳：不跑 Next.js 时，`render_video` 直接吃 `html` 参数或任意 `file://` 页面，一样出片。

启动画布：

```bash
npm run site        # 3000 端口，VIDEO_MCP_BASE_URL 默认指向这里
```

3000 一断，所有渲染报"连不上"，这是最常见的故障。

---

## 六、和扩散模型文生视频的区别

| | 本方案（代码即动画） | 扩散模型文生视频 |
| --- | --- | --- |
| 画面怎么来 | 浏览器真的把网页画出来 | 潜空间去噪，直接生成像素 |
| 一句话的作用 | 填分镜参数 | 作为条件引导采样 |
| 可复现 | 逐帧完全一致 | 每次都不一样 |
| 能改一句吗 | 改那段分镜，重渲那几秒 | 基本要整条重生成 |
| 画面质感上限 | 取决于网页能做到什么 | 写实、材质、光照更强 |
| 弱点 | 3D/粒子/物理较弱 | 物理不连贯、文字易糊、时长不可控 |

判断标准：**画面能用"时间 → 属性"的纯函数描述，就走 HTML；描述不了（写实人物、真实材质、物理演算），才需要换扩散模型。**

---

## 七、为什么 AI 默认吐 HTML

因为同时满足三件事，而别的格式都差一项：

1. **自带动画引擎**——CSS/rAF/Canvas 原生就有，不用装渲染器
2. **能被截图**——只有浏览器能保证"任意一刻 = 确定像素"
3. **训练数据最多**——网页代码数量天文数字，模型对 CSS 动效手感最熟

第 3 点是决定性的：这是数据分布的结果，不是 HTML 更先进。

其他常见产出：

| 输出 | 谁在跑 | 典型场景 | 弱点 |
| --- | --- | --- | --- |
| HTML/CSS/JS | 浏览器 | 片头、信息图、字幕、竖版短视频 | 3D/粒子弱，字体跨机器会飘 |
| React/TSX（Remotion） | Node + 浏览器 | 组件复用、数据驱动、批量 | 工程环境重 |
| Manim（Python） | Python + ffmpeg | 数学/物理/算法讲解 | 内容类型窄 |
| Lottie JSON | 移动端/网页播放器 | 设计师交付、App 内动效 | 受 AE 能力限制 |
| 扩散模型直出 | 模型推理 | 实拍质感、人物、写实镜头 | 不可复现、改不动 |

**"AI 生成 HTML"的完整版是：AI 生成浏览器能跑的东西，因为你用浏览器出片。**

---

## 八、已知的坑

- **字体**：本机有、CI 没有，会掉成宋体。必须 `@font-face` 内嵌，或只用系统通用字体。
- **3D / 粒子 / 流体**：纯 CSS 做不到，要上 Three.js；但 WebGL 的渲染循环不受 `currentTime` 控制，必须在 `__seek` 里手动调 `render()`。
- **带状态的交互**：页面状态必须全靠 `t` 推导，一旦有"点击展开""hover"这类依赖历史的状态，逐帧定位就会错乱。
- **长片拼接**：每段独立编码后拼接时，AAC 帧填充会让每段多几毫秒，拼到第十段就明显对不上。用 `silenceSec` 补等长静音 + `trimSec` 精确截断。
- **音频**：人声原音量，BGM 循环铺满并压到约 -18dB（`bgmVolume` 默认 0.12）。

---

## 九、相关文件

| 文件 | 内容 |
| --- | --- |
| `src/render.ts` | 抓帧、时钟接管、ffmpeg 编码 |
| `src/index.ts` | MCP 工具注册：`render_video` / `render_storyboard` / `render_still` / `get_render` / `check_dev_server` |
| `site/src/app/render/demo/page.tsx` | Next.js 画布，`f(t)` 写法参考 |
| `examples/inline-motion.html` | 纯 CSS 单文件示例，含硬规矩注释 |
| `examples/storyboard-30s.json` | 分镜结构示例 |
| `docs/mcp-usage.md` | 面向使用者的照抄版说明 |
