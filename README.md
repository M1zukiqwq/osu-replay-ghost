<div align="center">

# osu-replay-ghost

**在浏览器里分析 osu! stable 与 osu!lazer 回放：按时间片定位 Miss，多条回放影子车轨迹叠加，K1/K2 逐帧回放**

简体中文 | [English](README.en.md)

![License](https://img.shields.io/badge/license-MIT-green)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)
![Vite](https://img.shields.io/badge/Vite-8-646cff)
![Offline](https://img.shields.io/badge/离线可用-✓-34d399)

</div>

![界面截图](docs/screenshot.png)

## 这是什么

打完一张图，想知道到底是哪几秒断的、是拉过头还是没拉到位、是不是单指连打跟不上？这个工具把 osu! stable 或 osu!lazer 的 `.osr` 回放和 `.osu` 谱面读进浏览器，把整张图切成若干时间片统计 Miss，然后在 512×384 的 playfield 上逐帧回放。你可以把最新一局和个人最佳叠在一起看，两条轨迹在哪里分开一目了然。

所有解析和计算都在本地浏览器里完成，**不上传任何文件**，构建后断网也能使用。

## 功能

- **谱面浏览与按需读取回放**（谱面信息和回放预览完全分开）
  - 绑定 osu! 根目录后读取 `osu!.db`，并列出一次 `Data/r/` 的文件名。文件名就是「谱面 MD5-时间戳」，所以不用打开任何回放就能得到「最近游玩」列表。
  - 「搜索」支持 Beatmap ID、谱面集 ID、osu! 链接（`/b/`、`/beatmapsets/…#osu/…`、`b:123`、`s:123`）、MD5，以及标题、艺术家、作者、难度名、标签关键词。
  - 选中一张谱面后，才从 `Songs/` 读取它的 `.osu`，再临时读取它在 `Data/r/` 和 `Replays/` 中的本地回放（先读最新 30 条，可以继续加载更早的）。`Replays/` 的文件名不含 MD5，第一次会读取每个文件开头 128 字节来匹配，之后只读新增的文件。
  - 打完一局后，这张图会出现在「最近游玩」顶部并标「新」。如果当前正在预览的就是这张图，新回放会直接加入对比，并设为主视角。
  - 新成绩靠 `FileSystemObserver`（Chrome / Edge 133+）的文件变化事件发现，平时不扫描目录。不支持该 API 的浏览器改为定时列出文件名：没有变化时间隔从 3 秒逐渐放宽到 15 秒，页面在后台时暂停，回到页面立即检查。
  - 重新绑定会清空旧目录的索引和本地回放，保留手动导入的数据。读取失败的文件会显示失败数，继续翻页时跳过，重新打开谱面可以重试。定时检查模式会比对当前谱面已加载回放的大小和修改时间，以发现同名覆盖。
  - 游戏退出时才会写入 `osu!.db`，所以本次游戏期间新下载的谱面可能还不在里面。打开这种谱面时，只会计算 `Songs/` 中 `osu!.db` 未收录的文件夹的 MD5 来查找。
  - 从浏览器打开的谱面只在内存里保留最近几张，更早的会连同回放一起释放。
  - 也可以手动选择文件，或直接把 `.osr` / `.osu` / `osu!.db` 拖到页面任意位置。
- **osu!lazer 支持**
  - 直接绑定 lazer 的数据目录（含 `client.realm` 和 `files/`），不用逐个导出回放。lazer 把所有文件按 SHA-256 存在 `files/` 里且没有扩展名，`client.realm` 又无法在浏览器里读取，所以首次绑定时会读取每个文件开头的几十字节来区分谱面、回放和其他文件（在后台线程中进行，可以边索引边浏览），结果按文件哈希缓存在 IndexedDB 里，之后再绑定几乎瞬间完成。
  - 新成绩同样通过 `FileSystemObserver` 实时发现；不支持时每 10–60 秒检查一次。
  - lazer 导出的 `.osr`（版本号 ≥ 30000000）也可以直接拖进页面，会读取文件末尾的成绩 JSON：完整 Mod 设置（自定义倍速、Difficulty Adjust、Mirror、Classic）、lazer 准确率（计入滑条 tick 和滑条尾）、评级。
  - 回放卡片带「lazer」标记，悬停可以看到按哪套规则模拟判定；Random、Wiggle、Magnetised、Relax 等会改变物件位置或输入的 Mod 会标出警告。
- **按谱面分组**：以谱面 MD5 分组，同一个 BeatmapID 的不同版本会分开显示；找不到谱面的回放进入「待匹配」列表，导入对应 `.osu` 后自动归位。
- **时间片诊断**
  - 按 1 / 2 / 3 / 5 秒切片。灰色表示没有判定，其余颜色区分 Miss、滑条断连、100/50 和全部 300。长谱面默认显示全图，点「放大」可逐片查看。
  - 滑条断连按首次断连的实际时间归入时间片，跳转、标记和区间统计使用同一时间。按键及落点仍按各自的按键或物件时间统计。
  - 一键定位 Miss 最多的时间片（Miss 数相同时看断连）。
  - 也可以在进度条上拖选任意区间（支持触屏）。
  - 主进度条下方有一条「区间细分条」，只显示当前区间（两侧各留 10%、至少 100 ms 的余量），并标出主视角回放的 Miss、断连和 100/50，鼠标悬停可以看原因。点击跳转；拖动框选一个子区间就放大到它，可以一层层往下细分，用「返回上一区间」逐级退回；拖两端手柄微调起止点。
- **影子车回放**
  - 顶栏可收起谱面库和分析面板。窄屏默认收起谱面库，保留播放器和逐帧按钮。
  - 回放列表、光标和实时按键卡片使用同一编号。多条回放的光标轨迹叠加显示，同时标出 K1/K2 按下点和圆心到落点的偏差线。
  - 滑条断连处会画出跟随圈，并标出没跟住的 tick / 折返 / 滑条尾、当时光标的位置和原因（松键、出跟随圈、没跟上）。
  - 按回放的真实帧逐帧步进，可以跳到上一个/下一个 Miss 或断连，0.1x–1.0x 变速播放，并带合成打击音效。
- **区间分析**
  - K1/K2 数量与比例、KPS、UR、双指交替率、平均偏差。
  - Overaim / Underaim 落点雷达图。
  - 打击误差直方图、按下时长。
  - 光标速度曲线（多条回放在同一时间轴上对齐）与连打间隔。
- **Mods**：HR / EZ / Difficulty Adjust 会修正 CS、AR、OD；HR 和 lazer 的 Mirror 回放的坐标会翻转回谱面坐标系；DT / HT 支持 lazer 的自定义倍速。所以开不同 mods 的回放也能叠在一起对比。
- **演示模式**：内置 2 张演示谱面和 5 条合成回放，打开页面就能看到效果。所有演示数据都标有「演示」，导入真实数据后可以一键清除。

## 快速开始

### 直接使用（推荐）

1. 在 [Releases](https://github.com/M1zukiqwq/osu-replay-ghost/releases/latest) 下载 `osu-replay-ghost.html`。
2. 用 Chrome 或 Edge 双击打开。

这是一个单独的 HTML 文件，脚本、样式、字体和后台线程都打包在里面，不需要安装 Node.js，也不需要联网。绑定 osu! 目录需要 Chrome / Edge 86 及以上版本（File System Access API）；Firefox 和 Safari 只能手动导入或拖入文件。

### 从源码运行

需要 Node.js 20.19+ 或 22.12+。

```bash
git clone https://github.com/M1zukiqwq/osu-replay-ghost.git
cd osu-replay-ghost
npm install
npm run dev
```

用浏览器打开 <http://localhost:5173>。

构建可以离线使用的静态版本：

```bash
npm run build         # 输出到 dist/
npm run preview       # 本地预览 dist/
npm run build:single  # 输出单文件版本 dist-single/osu-replay-ghost.html，可直接双击打开
```

`dist/` 是纯静态文件，可以部署到任何静态托管服务（需要 HTTPS 才能使用目录绑定）。

## 使用方法

### 方式一：绑定 osu! 目录（推荐）

1. 用 **Chrome 或 Edge** 打开页面（目录绑定依赖 File System Access API）。
2. 点击顶栏「绑定 osu! 目录」，在弹出的窗口里选择你用的客户端：
   - **osu! stable**：选择游戏安装目录（包含 `osu!.exe`、`osu!.db`、`Songs`）。
   - **osu!lazer**：选择**数据目录**（包含 `client.realm` 和 `files`），不是安装目录。在 lazer 里点「设置 → 常规 → 安装 → 打开 osu! 文件夹」可以找到它。也可以直接选择其中的 `files` 文件夹。

   选错了也没关系，页面会按目录内容自动识别客户端。
3. 绑定后，左侧「谱面浏览」会切到「最近游玩」。点一张谱面，右侧才会读取它的本地回放；也可以在「搜索」里按 ID 或关键词找谱面。
4. 之后每打完一局，这张图会出现在「最近游玩」顶部。如果当前正在看的就是这张图，新回放会直接加进来。
5. 如果 osu! 配置里的 Songs 目录在根目录之外，顶栏会出现「授权 Songs 目录」按钮；如果没有 `osu!.db`，可以点「扫描 Songs」逐个计算 MD5 来匹配谱面（较慢，在后台线程中进行）。

刷新页面后，点击「恢复绑定」并重新授权即可，不用重新选择目录。

#### 选择目录时提示「包含系统文件」？

出于安全考虑，Chrome / Edge 不允许网页绑定系统目录及其子目录：Windows 的 `AppData`（Roaming 和 Local）、`Program Files`，macOS 的 `~/Library`、`/Applications`。这恰好包括两个客户端的默认位置：

| 客户端 | 默认位置 | 能否直接绑定 |
| --- | --- | --- |
| stable（Windows） | `%LOCALAPPDATA%\osu!` | 不能 |
| stable（macOS Wine 封装版） | `/Applications/osu!.app/…/drive_c/Program Files/osu!` | 不能 |
| lazer（Windows） | `%APPDATA%\osu` | 不能 |
| lazer（macOS） | `~/Library/Application Support/osu` | 不能 |
| lazer（Linux） | `~/.local/share/osu` | 可以 |

解决办法：

- **lazer**：在游戏里打开「设置 → 常规 → 安装 → 更改文件夹位置…」，把数据迁到普通位置（例如 `D:\osu-lazer`），然后绑定新目录。lazer 会自动迁移并记住新位置。
- **stable**：把整个 osu! 文件夹移到普通位置（例如 `D:\Games\osu!`），之后从新位置启动 `osu!.exe`。
- 或者在弹窗里点「一次性读取」：通过文件夹上传读取目录快照，不受这个限制，但不会发现之后的新成绩。

### 方式二：手动导入

点击「导入文件」，或者直接把文件拖进页面。回放会按谱面 MD5 自动找到对应的谱面。导入结束后会弹出汇总通知，点「查看明细」可以看到每个文件的结果和失败原因。

### 分析一局回放

1. 在左侧选择谱面，勾选要对比的回放，点 ★ 设置主视角（播放音效、跳 Miss / 断连、UR 等以主视角为准）。新打开的谱面默认选中「最新一局」和「结算准确率最高的一局」。
2. 在时间片图上点 Miss 最多的柱子，或者点「⚡ 定位最高 Miss 时间片」。
3. 用 <kbd>Space</kbd> 播放/暂停，<kbd>←</kbd> / <kbd>→</kbd> 逐帧，<kbd>Shift</kbd> + 方向键一次跳 10 帧。
4. 在右侧切换 Aim / 按键 / 速度三个 Tab 查看这个区间的统计。

## 数据口径

- **结算数据与模拟判定是两套数据。**
  - 回放卡片和谱面卡片上的 300 / 100 / Miss 来自 `.osr` 文件头，即游戏的结算结果，标注为「结算」。
  - 时间片和分析面板里的 Miss、偏差、打击误差，则来自本工具对光标轨迹重新做的判定，标注为「模拟」，两者可能不一致。
- **记录范围**。最后一帧之后不补记超时 Miss，检查点未录全的滑条跳过判定。漏按不会产生落点样本。仅统计已记录的物件，短回放的零失误不能代表整张谱面全连。
- **模拟判定是近似模型**：
  - 判定圆圈和滑条头，带 notelock；点到圈外不算数，可以补点；提前 400 ms 以内按到算 Miss。
  - 滑条按 stable 规则模拟：
    - 滑条头只要落在 50 的时间窗内就算命中。
    - 滑条身用跟随圈判定：开始后按住任一键且光标进入圆圈半径才算抓住滑条球，之后只要一直按住、光标不离开 2.4 倍半径就保持跟随。
    - tick 和折返的位置与 osu! 的生成规则一致；版本低于 v8 的谱面计算 tick 间距时不乘 SV。滑条尾在结束前 36 ms 检查（但不早于滑条中点）。
    - 结果按命中部分的比例给出：全部命中为 300，至少一半为 100，有命中为 50，全部没中为 Miss。
  - **滑条断连**：滑条头、tick 或折返没跟住（滑条尾除外），但整条滑条不是 Miss。断连单独计数，不算进 Miss，这与游戏结算里的 Miss 数口径一致。
  - 转盘不参与 Aim 和时间判定。
  - **lazer 回放按 lazer 的规则模拟**（不开 Classic 时）：
    - 判定顺序为 StartTimeOrderedHitPolicy：按到后面的圆圈时，之前还没判定的圆圈直接判 Miss；只有前一个物件的开始时间还没到时才会挡住点击。
    - 滑条头按时间判定（300 / 100 / 50），整条滑条的结果就是滑条头的结果；滑条身的 tick / 折返 / 滑条尾只影响断连和连击。
    - 滑条尾的检查时间沿用 lazer 的规则。
    - 开了 Classic Mod 时，按它的设置改回 stable 的 notelock 和滑条结算方式。
  - Random、Target Practice、Wiggle、Magnetised、Repel、Wind Up / Down、Adaptive Speed、Relax、Autopilot 等 Mod 会改变物件位置、时间或输入，模拟结果仅供参考（卡片上有 ⚠ 标记）。
  - 暂未计算堆叠偏移。
- **算不出来的数值一律显示「—」**，不会用默认值填充。例如区间内少于 2 个命中时，UR 显示「—」。
- 所有区间统计都使用半开区间 `[开始, 结束)`，落在分片边界上的物件只会计入一个分片。

## 开发

```bash
npm test             # 单元测试（Vitest）
npm run typecheck    # 类型检查
npm run smoke        # 构建后用无头 Chrome 跑端到端检查（屏蔽外网）
npm run smoke:single # 对单文件版本以 file:// 方式打开跑同样的检查
npm run perf         # 长谱面（5 分钟 / 1500 物件）的播放帧率与拖选卡顿检查
npm run e2e:lazer    # 用模拟的 lazer 数据目录跑绑定、索引、新成绩监听和重建索引流程
npm run fixtures     # 重新生成测试样本（需要 Python 3）
npm run screenshot   # 重新生成 docs/screenshot.png
```

`smoke`、`e2e:lazer`、`perf`、`screenshot` 会查找 Windows、macOS 和 Linux 的常见浏览器安装路径。可用 `CHROME_PATH` 指定浏览器，用 `PYTHON` 指定 Python 3。性能测试默认叠加 4 条回放，在 PowerShell 中运行 `$env:REPLAY_COUNT=30` 后执行 `npm run perf` 可测试 30 条回放。

### 项目结构

```
src/
  core/        纯逻辑，不依赖 DOM，可在 Node 中测试
    binary/      带越界检查的二进制读写、MD5
    lzma/        LZMA 解码 / 编码（无第三方依赖）
    formats/     .osr / .osu / osu!.db 的解析与写出
    beatmap/     timing（红线 / 绿线）、滑条路径（L / P / B / C）、mods 难度修正
    replay/      帧解码、HR / Mirror 坐标翻转、按键事件、lazer 成绩 JSON 与 Mod
    analysis/    判定、Aim 分解、统计指标、时间片、速度重采样
    demo/        种子随机数、合成回放、演示谱面
  worker/      Web Worker：谱面解析、谱面库索引与搜索、LZMA 解压、判定分析
  app/         状态与 action、导入流程、谱面库、目录监听（只记文件名）、lazer 文件库索引、谱面浏览、回放预览
  ui/          界面渲染（画布、图表、面板）
scripts/       测试样本生成、端到端检查、性能检查、截图
tests/         单元测试与样本（样本全部由脚本生成）
```

### 技术说明

- 技术栈：TypeScript、Vite、Tailwind CSS、Chart.js。字体和图表库都随项目打包，运行时不访问任何 CDN。
- 所有外部文本（谱面标题、玩家名、文件名等）都按纯文本渲染，代码中不使用 `innerHTML`，测试会检查这一点。
- 滑条路径的近似算法与 osu-framework 的 `PathApproximator` 一致（Catmull 型滑条使用和游戏相同的均匀 Catmull-Rom）。
- LZMA 读到 `.osr` 声明的解压大小即停止，与游戏使用的 7-Zip SDK 行为一致。
- Web Worker 负责解析谱面、建立谱面库搜索索引、解压和判定。已匹配谱面的回放在同一次后台任务中完成解压与判定，连续导入同一张谱面的回放可复用谱面数据。

## 已知限制

- 只支持 osu!standard 模式，taiko / catch / mania 回放会被跳过并注明原因。
- lazer 的 `client.realm` 无法在浏览器里读取，所以拿不到 lazer 的收藏、谱面集分组和在线状态；谱面信息直接从 `.osu` 文件读取。lazer 首次索引需要读取文件库里每个文件的开头，大文件库可能要一两分钟。
- 判定是近似模型（见「数据口径」），结果不一定和游戏完全一致。
- 目录绑定依赖 File System Access API，目前只有 Chromium 系浏览器（Chrome、Edge 等）支持；实时监听还需要 133 及以上版本的 `FileSystemObserver`，更早的版本会退回定时检查。其他浏览器只能通过文件夹选择框读取一次目录快照。
- `Data/r/` 文件名里的时间戳按 Windows FILETIME 或 .NET ticks 解析，取落在合理年份内的那一个，只用于「最近游玩」排序。
- 以下几项目前只用合成数据测试过，欢迎用真实数据反馈：
  - 绑定真实 stable 目录和 lazer 数据目录后的完整流程
  - lazer 规则下的判定（判定顺序、滑条头结算）与游戏结果的一致性
  - HR 回放的坐标翻转
  - 在触屏设备上拖选区间

## 许可证与声明

本项目以 [MIT License](LICENSE) 开源。

osu! 是 ppy Pty Ltd 的商标。本项目是社区作品，与 ppy 没有任何关联，也未获得其认可。
