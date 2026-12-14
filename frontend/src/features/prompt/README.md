# 提示词与 LLM 编辑

文本生成按目标模型提供 Qwen Image / MiniMax H3 × 润色提示词 / 扩写提示词四个模板。任务模式独立选择，补充要求可编辑。新节点默认 Qwen Image 润色提示词；旧模板、自定义要求及 Seedance 配置保持历史兼容，选择新模板才切换协议。

视频提示词只显示文字润色表单。图片提示词可选润色和反推。点击反推会切换到 Qwen-Image-2.1 PE，切回润色或视频时恢复先前文字模型。没有记录时使用 Qwen3.8-27B。模板和生成任务仅列出当前用途的选项，原配置保留到用户主动切换模板。表格反推仍要求每行有参考图。

新协议返回正文、新增细节与警告，先审阅后同意更改；只将校验通过的正文输出。切换模板、任务、输入或时长使旧建议失效。来源与任务边界见 [提示词改写契约](../../../../docs/architecture/PROMPT_REWRITE.md)。表格 AI 优化的动态引用合同不变。

多维表格保留唯一提示词列：表头按钮只设定该列为提示词，已选列点击不改动状态、不弹出模型配置。整列模型配置入口、事件和弹窗已移除；已有工作流的配置数据仍保留。删除当前提示词列前需先将其他文本列设为提示词。

单格和整列 AI 优化共用改写要求输入框、模型来源标记与操作栏。优化完成后，弹窗默认显示只读改写结果，整列结果按行标注。可切回改写要求。点击「应用」后，仅将仍有效的建议作为一次可撤销的编辑写入表格。关闭弹窗、停止剩余行和恢复批次均不自动写入建议。

负责表格提示词引用、模板、单格覆盖、优化请求、逐行结果审阅以及独立 LLM 面板。

源码入口：table_prompt_model.mjs、table_prompt_template.mjs：片段和展开；prompt_optimization_controller.mjs：请求与审阅；prompt_optimization_model.mjs：身份和输入戳；llm_io_panel.mjs：独立 LLM 交互。

协作边界：编辑通过原生文档控制器；模型运输通过绑定的业务端口。引用顺序、处理要求和上下文上限是请求合同的一部分。


只有列头指定为“提示词”的列可通过 `@` 引用其他列的文字；其他文本列仅提供素材引用，图片引用保持可用。切换提示词列后菜单随新指定更新，已有非法文字引用在展开时提示错误，不静默删改内容。

旧表格没有提示词列声明且仅有一列标量文本／一列图片时，保留原输入解析并遵守勾选状态；现代提示词列丢失或版本不支持时仍报错，不自动猜测。

“文本生成”节点读取多维表格指定的提示词列，仅处理勾选行并保持行序，展开文字引用。表格输入默认使用文字优化；PE 例外按行反推单张参考图，所有勾选行均须具备有效图片，即使只有一行也显示任务列表并输出文本组。多项输入可在顶部切换查看原文。向下游拖线会创建等待结果的文本框或批量素材组。点击生成后，单条结果写入等待框；批量结果按行序加入已连接的输出组。没有等待目标时由画布创建。重新生成按当前输入发起新请求，保留已完成的结果。

文本生成节点与表格优化复用模型列表，支持本地 Qwen、DeepSeek API、GPT-6 Luna（Comfy）。GPT 复用当前 Comfy 工作区登录，不要求 OpenAI 密钥；认证仅通过请求头传递，切换账户或工作区后旧凭据不能继续提交。两处 GPT 共用后端提供方和任务账本，独立节点仍逐项执行，完成后自动输出；图片反推沿用单图输入限制。

视频设置按模型能力显示全能参考和首尾帧。全能参考依据当前任务素材选择实际生成方式。打开旧配置不改写已保存的模式和素材。独立生成节点的参数摘要按文字宽度显示，空间不足时收缩。

本地 Qwen 图片尺寸复用 `table_prompt_settings.mjs` 的自动／可视化比例选择器，固定像素预设读取模型能力的 `config.imageSize`，不在前端另设一套数值。旧手工宽高保留，用户选择比例后才更新；自动模式在新任务预检时按冻结参考图解析。节点、单格及列默认配置使用相同控件。

Comfy GPT Image 设置展示官方尺寸、质量和背景选项；选择 Custom 后显示自定义宽高。参数摘要显示实际图片尺寸和质量，表格与独立生成节点共用设置数据。

本目录的可编辑源位于 `frontend/src/features/prompt/`。若在 `web/` 看到同名文档，它是构建副本；回到源码修改，再从仓库根目录构建。所有下述命令均从仓库根目录执行。

```powershell
node --import ./tests/migrated_business/register.mjs --test tests/migrated_business/prompt_optimization_controller.test.mjs tests/migrated_business/prompt_optimization_history_review.test.mjs tests/migrated_business/table_prompt_template.test.mjs tests/generation_frontend/qwen_contract.test.mjs
```


表格组合经 application/table_model.mjs 和 table_editor.mjs；通用引用菜单与内联控件归 ui。提示词列保留结构化片段、模板及单格覆盖，服务只提供可审阅结果。尚无单独页面，可在 [表格预览](../../../../dev/table/README.md) 检查真实提示词组件；优化服务在该页不可用，不代表两 LLM 宿主验收。

Text model picker: llm_model_picker.ts adapts the existing native select through the shared generation settings popover; it preserves model IDs, availability and change events. B layout scrolls within text surfaces, hides the linked source editor and restores its draft on disconnect.

文本节点的模板与生成任务在用途下方并排显示，宽度不足时换行。原文和处理要求保留最小高度；处理要求至少保留五行可读区，空间不足时表单滚动，长文本在输入框内滚动。图片反推、旧处理要求和新补充要求共用布局。真实几何回归见 `tests/browser/requirements_layout.mjs`。

生成时长选项从左侧开始排列和吸附，不为居中选择预留左侧空白。首次打开及恢复已保存值均保留实际时长，点击、滚轮和拖动继续按整数选项选择。
