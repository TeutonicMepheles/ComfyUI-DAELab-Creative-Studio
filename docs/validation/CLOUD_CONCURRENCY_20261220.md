# Desktop 云端任务并发核验

2026-12-20，在同一 ComfyUI 页面依次打开徽章、展厅和创作画布三个标签，三项付费任务均成功。三路 API 进度记录的时间区间重叠 28.488 秒。十路上限使用离线接口验证。[配置和诊断](../../backend/integrations/comfyui/README.md) 由宿主集成模块维护。

## 环境与范围

CS `ee762ab`，CNL `0a21fc4`。Windows 上使用 Desktop 安装的 ComfyUI 0.49.0（`3c786618c`）、前端 1.62.3、Python 3.12.11 和 RTX 5080。测试进程直接加载已部署的两个插件和工作流所需的辅助节点，隔离用户、输入、输出和临时目录。未操作日常实例。三个原工作流文件的 SHA-256 保持不变。

原件位于忽略目录 `.local/cloud-concurrency-1220/`。下文文件名默认相对 `evidence/`。夹具为三个工作流副本，原文件摘要见 `deployment-verified.json`。合成输入脚本 `scripts/graphs.mjs` 的 SHA-256 前 12 位为 `4e9aaa5bfe34`，界面脚本 `scripts/desktop.mjs` 为 `fe82df86ad5b`。变更候选、夹具或环境后需重新验证。

## 执行结果

| 范围 | 观察 | 原件 |
| --- | --- | --- |
| 本次授权的付费实测 | 仅使用测试文字，各提交一次。徽章 GPT Image 2 用时 34.085 秒，展厅 GPT Image 2.5 Sunburst 用时 38.168 秒。视频副本的一行从本地配置切到 Seedance 2.5，生成 4 秒 480p 视频，用时 134.917 秒。三项在 5.464 秒内启动，总历时 140.381 秒 | `installed-paid.json`、`paid-verification.json` |
| 回执和结果 | 三项原生历史均有未命中缓存的生成节点。两个图像标签切回后显示各自的输出，PNG 均可解码。视频账本仅一次尝试，MP4 全部 97 帧可解码，结束后队列为空 | `paid-verification-02.log`、`installed-paid-*-return.png` |
| 离线混合负载 | 回放原界面编译的 5 个徽章、4 个展厅和 5 个视频请求。峰值 10 个运行、4 个排队，重复提交同一批视频后共启动 14 次，得到 14 个不同文件。单图需要 11 个并行分支时，入队前拒绝且无调用 | `dev06-full.json`、`dev06-oversized.json`、`../installed-qa/evidence/installed-*.json` |
| 离线调度 | 三个各等待 1 秒的请求在关闭和开启并发时的峰值分别为 1 和 3，用时分别为 3.401 和 1.126 秒。满载时另一个模拟本地任务可运行，第二个本地任务等待。持有本地资源锁时云端可启动 | `baseline-first.json`、`dev06-three.json`、`dev06-saturated.json`、`dev06-gpu.json` |
| 界面隔离 | 同一徽章工作流的两个标签能同时生成，忙碌状态和结果各自保留。检查了应用与画布切换、序列化重载、输入焦点及 1480×940、1180×800 下的面板溢出 | `pair01.json`、`installed-pair.json`、`installed-ui.json` |
| 安装后离线复测 | 使用 Desktop 的完整模型路径复测 12 组调度用例。另用原始参考图设置和测试文字运行三项任务，徽章带图、展厅读取两张参考图，峰值为 3。输出均回到原任务。参考图未发送到外部接口 | `installed-verification.json`、`installed-ref02.json`、`并发核验.html` |

## 首次失败与复测

- `dev01-partial.json` 中一个分支报错后过早归还配额，峰值达到 12。等待其余已启动分支结束后，`dev06-partial.json` 峰值为 10。`dev06-drain.json` 记录失败后只中断同一任务的剩余分支。
- `dev01-cs.json` 中同批远端行串行处理，耗时 22.344 秒。独立调度后，`dev06-cs.json` 同一组模拟请求耗时 3.453 秒。`dev01-scope.log` 把异步中断期间的峰值固定为 3，实测为 4。复测按中断归属和其他任务结果判断，见 `dev06-scope.json`。
- `ui08.json` 中宿主重建提交对象后，已入队任务仍显示未提交。按本次序列化工作流匹配回执后复测，见 `ui09.json` 和付费实测。展厅未启用的转视角分支因隔离配置缺少共享模型目录出现 5 个提示。完整路径下首次只读检查等待初始化超时，补齐隔离用户的引导设置后无缺失提示，见 `warnings-hall*.json`、`warnings-hall-full*.log`。历史输出缩略图未复制。
- CS 首轮导入边界检查和 CNL 首轮文案基线检查失败，见 `cs-generation-initial.log`、`cnl-web-dev06.log`。调整模块依赖及新增独立文案键后，CS 五组后端检查通过 431 项，`npm run check` 两组分别通过 484 和 756 项，跳过 3 项绑定前端 1.53.10 的检查。CNL 前端通过 709 项，模型接入、编辑恢复及并发计数通过 23 项。
- CNL Python 全量执行 629 项，`test_badge_prompt_calls` 有 19 个失败、9 个错误。与未改动的 `e040f50` 上 626 项检查的失败和错误名称逐项相同，见 `cnl-python-baseline.log`、`cnl-python-dev06.log`。
- 带图夹具首次退出时清理脚本对常量赋值，修正后完整复测，见 `installed-ref01.log` 和 `installed-ref02.log`。首次离线汇总假定视频回执直接给出原生任务号，改为核对 SQLite 尝试记录和原生历史后复核，见 `installed-verification-0*.log`。

## 追踪和限制

以下为 `TASK-M4-BACKEND-JOBS` 的部分观察，未变更[验收目录](catalog/README.md)状态。

| F | AC | UC | TC | EV | 原件 |
| --- | --- | --- | --- | --- | --- |
| F-SYS-010 | AC-SYS-010-001 | UC-SYS-008 | TC-SYS-018（M4 P0） | EV-JOBS | `dev06-burst.json`、`dev06-scope.json` |
| F-SYS-010 | AC-SYS-010-001 | UC-SYS-008 | TC-SYS-019（M4 P1） | EV-JOBS | `dev06-mix.json`、`dev06-wake.json`、`dev06-partial.json` |
| F-BIZ-029 | AC-BIZ-029-001 | UC-BIZ-009、UC-BIZ-011 | TC-BIZ-033（M4 P0） | EV-JOBS | `dev06-cs.json`、`dev06-full.json`、`paid-verification.json` |

未进行十路付费压测、本地模型推理压力测试、人工画质评分或账单核对。中断轮询不能证明服务商停止生成或计费。本次核验不授予 M6 通过或发布资格。
