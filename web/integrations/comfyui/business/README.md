# 业务节点宿主适配

把表格、分镜、文稿、LLM 和独立生成功能绑定到原生节点、widget、编辑历史和公开画布适配器。

源码入口：business_bootstrap.js：端口装配；business_document_host.ts：原生文档绑定；data_table_nodes.mjs、table_serializer.ts：表格；video_generate.js：生成节点唯一面板所有者；dynamic_widget_lifecycle.mjs：动态控件清理。

协作边界：原生图负责编辑数据；业务面板必须取得文档绑定和稳定身份。正式生成入口为 video_generate.js，旧重复 libtv_panel.js 已移除。

`column_group_binding.ts` 将原生 `columns.*` 输入映射到稳定列 ID；画布把真实连线终点投影到列头 Slot。来源组与列按引用实例双向更新，断线仅清该列引用。节点属性保存列到输入名、原生 link ID、引用映射和同步摘要；原生 IO 恢复会丢弃自定义字段，因此输入上的列标记只是可重建的运行时投影。`canvasHistory.end` 在原工作流事务结束前同步，恢复期间不写派生数据；原生画布变更使用同一历史的派生修订。复制表格不继承旧组绑定摘要，复制的原生连线按新图恢复；列输出为组保持独立快照。

`table_column_targets.ts` 为普通表与剧本解析表共享列输入描述符，Slot 外观和定位由画布统一投影。解析表仅接收已有列类型允许的素材，通过原编辑器执行 `fillMaterialColumn`。新导入以四列初始化，源表分别保留章节身份；明确章节不按 10 行切开，无章节源表分别按 10 行分页。导入后的表格沿用普通编辑和输出能力。

生成面板由 `workflow_node_lifecycle.ts` 合并安装请求：原生工作流加载及历史恢复完成后再安装，按当前图和节点身份丢弃过期请求；加载期间停止自动输入同步。真正缺少历史方法时仍由历史桥可见拒绝编辑。

生成面板在线路变更完成后同步输入；创作画布通过适配器 `refresh` 继续同步表格内容，不依赖原生画布绘制。

文本节点在原生 `onConfigure` 载入数据后重建面板与文档绑定，撤销配置前的票据并清理旧 DOM widget。这样 `onAdded` 提前安装的空面板不会阻止已保存批量结果确认；输入签名、当前工作流与文档票据仍需匹配。

提交云端任务和主动核对原云端视频时，`comfy_submission_auth.ts` 读取当前 ComfyUI 工作区凭据。凭据仅放入请求头，不进入工作流或任务数据。Desktop 的云端视频提交优先使用宿主为当前工作区签发的合作伙伴节点令牌，供 Comfy 后端在执行中续期。宿主未提供该能力时沿用工作区凭据。本地生成不读取云端凭据。

`comfy_pricing.ts` 读取已安装官方节点的 `price_badge`，用本地 JSONata 计算当前参数和参考素材的预计积分。复用官方公式和默认值，不保存价格、不发起计费请求。定向检查：`tests/migrated_business/comfy_pricing.test.mjs`。

创作画布中多维表格与剧本解析表的输出仅可新建并连接图片生成、视频生成节点；拉线新建菜单将其他类型置灰，拖向已有节点也遵守同一限制。已有工作流连线保留。

表格列头末尾的“＋”接收素材连线，按内容新建图片／视频列或文本列，从首行按组内顺序填充，行数不足时补行；单个内容仅填首格。混合组分列填入。使用现有可撤销的快照填充，不创建持续同步的隐藏输入。

多维表格的原生 `source_table` 仅接受表格输出。恢复旧工作流时断开误接的文本等非表格来源，保留本地表格内容及有效表格连接，避免隐藏旧连线阻塞生成节点读取。

本目录的可编辑源位于 `frontend/src/integrations/comfyui/business/`。若在 `web/` 看到同名文档，它是构建副本；回到源码修改，再从仓库根目录构建。所有下述命令均从仓库根目录执行。

```powershell
node --import ./tests/migrated_business/register.mjs --test tests/migrated_business/business_entrypoints.test.mjs tests/migrated_business/generation_entrypoints.test.mjs tests/migrated_business/table_widget_serializer.test.mjs tests/migrated_business/dynamic_widget_lifecycle.test.mjs
```


`generation_output_nodes.ts` 负责生成请求的自动占位、真实来源连线、状态回填与输出组排序。创建归入提交编辑，回执投影经宿主历史合并；轮询只更新已存在且仍连接原来源的目标。行为与验证见 [生成模块](../../../../frontend/src/features/generation/README.md#自动输出素材)。
