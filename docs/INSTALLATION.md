# 安装开发版

当前为 `0.1.0-dev.0`，尚未通过 M6。请在独立 ComfyUI 环境安装，保留现用安装和数据。Studio 可单独使用，也支持下述配套安装。

在独立 ComfyUI 根目录执行以下命令，`python` 必须属于该 ComfyUI 的环境：

```powershell
git clone https://github.com/TeutonicMepheles/ComfyUI-DAELab-Creative-Studio.git custom_nodes/ComfyUI-DAELab-Creative-Studio
python -m pip install -r custom_nodes/ComfyUI-DAELab-Creative-Studio/requirements.txt
```

仓库带有已生成的 `web/`，只运行产品无需 npm 构建。修改前端才需要 Node 24 与 `npm ci`、`npm run build`，见 [开发指南](DEVELOPMENT.md)。已验证的宿主条件及限制见 [T4 记录](validation/MODULARITY_T4_20261027.md)，不能据此推断所有 ComfyUI 版本均已验证。

启动该独立 ComfyUI。打开页面，在顶部“图形”菜单切换“创作画布”；双击空白处新建节点，或按 [使用指南](USAGE.md) 打开 Showcase。没有模型时可编辑、导入素材和保存工作流；生成能力需另行配置。

ComfyTV 是可选上游，不是安装依赖。Studio 的兼容适配不复制或修改上游源码；其依赖和可执行工作流仍由 ComfyTV 管理。本次组合安装只验证编辑与保存，未验证全部 ComfyTV 执行能力。

更新前先保存工作流，核对运行任务。源码更新后，前端修改需构建并刷新，后端修改需重启独立宿主；在途任务的核对要求见 [开发指南](DEVELOPMENT.md#独立宿主与重启)。不要通过重新生成掩盖尚未核对的原任务。

## 云端任务并发

已能运行工作流的机器只需更新已安装的插件包。保留标准目录名，每个包只启用一份。更新后重启 ComfyUI 后端并刷新页面。

| 安装目录（相对 `custom_nodes/`） | 执行范围 |
| --- | --- |
| `ComfyUI-DAELab-Creative-Studio` | 创作画布和表格的媒体生成、提示词任务 |
| `ComfyUI-DAELab-Custom-Nodes-Library` | 徽章、展厅、局部编辑及本库表格和提示词任务 |
| 上述两包同时启用 | 同步更新两包。Studio 接管画布、表格和提示词，CNL 保留徽章和展厅。两个包共用一个上限 |

两包各自内置调度代码。配套版本能自动确定注册归属，无需第三个插件、额外配置文件、补丁或新 Python 依赖。原有的登录凭据、工作流依赖、模型和本地生成配置仍按各自要求准备。已有有效的 `user/daelab/coexistence.json` 在共存时优先使用。旧 Canvas 同装仍需[显式仲裁](../backend/integrations/comfyui/README.md)，请勿混用不配套的版本。

验证环境为 ComfyUI 0.49.0，保留宿主默认的 `--max-concurrent-workflows 1`。每个后端进程最多同时分配 10 个云端请求，另允许一个本地或未识别的工作流。多分支可能占多个名额。同一次 API 请求返回多张图只占一个名额。供应商和账户还可能限流。

用浏览器访问当前后端的 `/daelab/cloud-concurrency`。启用时应见 `enabled=true`、`limit=10` 和对应的 `plugins`。如需关闭，在 `user/daelab/cloud-concurrency.json` 写入 `{"version":1,"enabled":false}` 后重启。删除文件恢复默认。配置无效、宿主功能不足或并发参数冲突时保留宿主调度，查看 `reason`。

### 取消和取回原视频

原生队列仍负责排队、取消和历史。启用共享队列时，单路 GPT Image 在下一次轮询请求取消。云端拒绝、待确认或取消请求超时，队列继续跟踪原单。只有明确确认才记为已取消。同一原生任务有多个分支时，取消可阻止尚未提交的分支。已提交的分支继续等待云端结果。没有云端取消接口的已提交视频继续跟踪。取消不保证退款。

Seedance 2.5 和 MiniMax 云端视频在提交后记录原任务编号。登录失效时，重新登录原 Comfy 账户及工作区，在原工作流点击“核对原任务”。核对只查询原编号。同一行多次抽卡按原编号逐单核对，未确认的任务仍会阻止重新生成。视频仍在生成时继续跟踪，成功后校验视频并登记素材。重新打开工作流后，明确核对可将结果写回输入一致的原空目标。若输入或目标已变化，保留历史结果。

原视频校验通过并登记成功后，Studio 会更新仍在本机原生历史中的同一条失败记录。队列显示已完成，可从原条目预览视频。首次失败时间保留在历史详情中。手动删除、已淘汰或重启后缺失的历史不会重建。身份不符、原生任务仍在执行或结果未通过校验时，原生记录保持不变。

升级前的任务需要本机仍有唯一配对的原生请求和响应日志。若回执缺失或归属不明，保留待核对状态。宿主重启可能清理临时日志，请先保存工作流并核对在途任务。核对不创建新订单，“重新生成”可能再次收费。
