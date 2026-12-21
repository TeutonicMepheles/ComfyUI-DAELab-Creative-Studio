# Desktop 独立安装与任务队列复测

2026-12-21，单装 CNL、单装 CS、双装及交换加载顺序均能启用并发。双装时共用 10 个云端名额。真实付费测试验证三个工作流同时运行，十路上限用离线接口验证。[安装条件](../INSTALLATION.md)和[上轮记录](CLOUD_CONCURRENCY_20261220.md)分别维护。

## 受测版本

- CS `9ab69a9`、CNL `232c4d0`。原版对照为 `6eb16a1`、`e040f50`。Windows，Desktop 的 ComfyUI 0.49.0（`3c786618c`）、前端 1.62.3、Python 3.12.11、RTX 5080。使用独立用户、输入、输出和临时目录，未修改日常工作流。
- 原件位于忽略目录 `.local/cloud-standalone-1221/`。下文 `E` 表示 `evidence/`，`H/<实例>` 表示 `hosts/<实例>/evidence/`。工作流摘要、部署和复核见 `E/deployment-verified.json`、`E/certified.json`。归档 SHA-256 见 `packages/rc1/checksums.json`，按统一换行比对两包 867 个运行文件，均与部署目录一致。
- 脚本 SHA-256 前 12 位为 `graphs.mjs 21d0f57f5a9a`、`desktop.mjs 8cb4e92245cf`、`paid_edits.mjs f74085a92a74`、`probe.py ff713779f3a5`、`native.py 31ab6d2af471`、`stable.mjs c49331cf9676`。变更代码、夹具或宿主后须重新验证。

## 观察结果

| 范围 | 结果 | 证据 |
| --- | --- | --- |
| 独立安装 | 从两个压缩包分别解压启动。无并发、共存配置时，单装、双装和反向加载均只注册一套调度。禁用任一包并保留旧配置时另一包仍可用。显式关闭、无效配置、宿主自定义并发均保留宿主调度 | `E/certified.json` 的 `layouts` |
| 原工作流 | 在同一页面依次用原按钮提交测试文字。徽章 18.015 秒、展厅 29.452 秒、视频 121.371 秒。三路进度重叠 11.423 秒。核对原生历史、视频单次尝试、两个标签回显和 97 帧视频解码 | `E/paid-verification.json` |
| 真实取消 | 用本轮两张生成图做遮罩修改。在原生队列取消第三笔云端任务后，其他两笔继续并各出一张，遮罩外像素未变。随后本地出图与两项修改重叠 15.815 秒。被取消任务的远端状态保留待核验，无自动重发 | `E/edits-real.json`、`E/edits-verified.json` |
| 单装付费 | CS 的文生图、图生图、润色和图片反推同时运行且各成功一次。CNL 的表格生图及两项文本服务调用完成 | `H/text-cs/supplement-verified.json`、`H/text-cnl/supplement.json` |
| 本地推理 | Qwen3.5 9B 润色和反推、Qwen-Image 2.1 Turbo 文生图和图生图、MiniMax H3 FL 文生视频和首帧、尾帧、首尾帧、H3 Ref 图像及图像与视频混合输入均有结果。低负载图像 256×256，视频 256×160。CNL 单装另验抠图和转视角 | `H/qwen-both/prod-q.json`、`H/qwen-cnl/prod-q.json`、`H/live/`、`H/local-cnl/exhibition-verified.json` |
| 界面对照 | 原工作流和已结束的关联记录在两套隔离实例加载。1620×990 下，三个原视角分别核对 73、45、69 个可见控件，成对截图像素差均为 0。另验 78% 视频视角，53 个控件一致，24 个像素有色差 | `E/screens-new5-vs-screens-old5-compare.json`、`E/certified.json` 的 `rawUI` |
| 离线压力 | 16 组部署后检查通过。14 个云端请求中同时运行 10 个，另 4 个等待。分支失败、中断、满载和本地混合任务结束后归还名额。两个徽章实例互不覆盖 | `H/installed-qa/final-*.json`、`E/pair-final.json` |
| 原生队列 | 刷新后仍有 3 项，取消 1 项后另 2 项继续。重开已取消工作流后重新生成成功。满载时移除排队任务后原按钮恢复。模拟进程退出后，两项远端任务转为待核验，无法确认时保留未知状态，没有重发 | `E/native-index.json`、`E/pending-final.json`、`H/restart-rc/{crash1,resume1}.json` |

## 首次失败和复核

- 原生中断一度把本地任务记成失败，修复后原任务为已取消，重启任务获得新编号并成功。见 `H/native1/cancel1.json`、`H/native2/cancel2.json`、`H/live/cancel3.json`。CNL 表格的远端中断曾误记为本地失败，见 `H/cnl5/cnl-table-stop.json` 和 `H/cnl6/native-table-stop.json`。
- 重开工作流时展厅参数错位，修复后原按钮可重新提交。参考视频过短时被拒绝，换用已生成的 2.2 秒视频后通过。CNL 缺少可选 8 步加速权重，标准设置可用。见 `E/queue07*` 至 `E/queue09*`、`H/native1/mix1.json`、`H/live/mix2.json`、`H/cnl6/cnfl*.log`。
- 单装 CS 的早期夹具误用 CNL 节点和路由。改用 Studio 入口后验证了持有本地锁时的云端调度。文本断言误把公开字符串当作对象，改为只读核对原有记录和结果。见 `H/zip-cs/`、`H/text-cs/supplement*.json`。
- 初次截图缺少引用素材和任务索引。按工作流筛出 15 个已结束任务和 6 个结果引用，核对文件摘要后复测。见 `E/screens-*`、`H/screens-new/receipt-sha256.json`。保留了初次截图和独立视角的差异。
- CS 后端 13 组 764 项通过。前端两组分别通过 484 和 756 项，跳过 3 项版本绑定检查。表格浏览器 10 项通过。CNL Node 713 项通过。CNL Python 执行 638 项，旧徽章提示词的 19 个失败和 9 个错误与原版逐项相同，另对照 19 组输入的 30 次模型调用，参数无差异。六组旧界面检查在两版本的失败日志相同，含旧选择器超时、模板溢出及字号断言。默认巡检停在旧 SAM3 选择器。见 `E/cs-v2/`、`E/npm-v2/`、`E/cnl-final/`、`E/parity-installed-*.json`、`E/base7-*`、`E/v6-*`、`E/lint-*`。

## 追踪边界

下表记录 `TASK-M4-BACKEND-JOBS` 的部分观察，未修改[验收目录](catalog/README.md)状态。未核对账单、所有模型规格、十路同时付费、人工画质评分或 M6 发布资格。中断本机轮询不能证明服务商终止计费。

| F | AC | UC | TC | EV | 原件 |
| --- | --- | --- | --- | --- | --- |
| F-SYS-010 | AC-SYS-010-001 | UC-SYS-008 | TC-SYS-018（M4 P0） | EV-JOBS | `H/installed-qa/final-burst.json`、`E/native-index.json` |
| F-SYS-010 | AC-SYS-010-001 | UC-SYS-008 | TC-SYS-019（M4 P1） | EV-JOBS | `H/installed-qa/final-partial.json`、`H/restart-rc/resume1.json` |
| F-BIZ-029 | AC-BIZ-029-001 | UC-BIZ-009、UC-BIZ-011 | TC-BIZ-033（M4 P0） | EV-JOBS | `E/paid-verification.json`、`E/edits-verified.json`、`H/live/cancel3.json` |
