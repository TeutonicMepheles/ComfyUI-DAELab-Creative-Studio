# 创作画布核心

新建菜单按“输入 / 生成 / 剪辑”显示分区标题、图标与分隔线。生成分区只列现有文本入口和新增图片、视频入口；旧通用生成类型仍可加载，不再出现在新建菜单。拉线新建继续沿用已有接口兼容检查。

负责卡片位置、视口、选择、导航、真实 Slot 连线和素材投放。节点业务内容由公开适配器声明。

输出入口按适配器 `canConnectOutput` 投影；不可输出时隐藏无连线的入口，已保存槽位及连线保留。点击其他控件或开始拖动时清除画布内的旧文字选区；同一编辑器内选择和画布外选区保留。

源码入口：creative_canvas_view.mjs：视图和布局同步；creative_canvas_model.mjs：daelabCreativeCanvasV1；creative_connections.mjs：原生槽位连接；creative_material_drop.mjs、creative_input_exchange.mjs：素材交换。

协作边界：与 integrations/comfyui/canvas 通过宿主端口连接；与业务通过 adapter v1 交换能力和素材快照。平移缩放只更新创作画布视图，不新增编辑历史。退出创作画布时刷新原生画布。

列目标可声明原生 `inputIndex` 和 `bindMaterialColumn`。素材组接入后，持久线直接锚定对应列头 Slot；抓取列头接收端复用共享断线操作。未声明此能力的投放继续消费快照，核心不解析业务列键。

画布同一文件拖放入口将 DOCX 创建为剧本解析节点，通过解析适配器的 `upload` 复用既有文档导入；图片/视频保持媒体上传路径。混拖保留文件顺序，不支持的表格等文件跳过，不送往图片上传或剧本解析。

文本生成通过 `dropOutput(node)` 创建等待节点。单条结果存入文本节点，批量结果按行序每条独立成组，首条可使用预先连好的未锁定空组。

卡片拖动复用位置同步，移动过程中不重建业务面板。连线在布局通知后测量。平移保留已有缩放控件，缩放时同步反向缩放和紧凑模式。

本目录的可编辑源位于 `frontend/src/canvas/`。若在 `web/` 看到同名文档，它是构建副本；回到源码修改，再从仓库根目录构建。所有下述命令均从仓库根目录执行。

```powershell
node --import ./tests/migrated_business/register.mjs --test tests/migrated_canvas/canvas_navigation_layout.test.mjs tests/migrated_canvas/mixed_selection_drag.test.mjs tests/migrated_canvas/creative_canvas_model.test.mjs tests/migrated_canvas/creative_connections.test.mjs tests/migrated_canvas/creative_material_drop.test.mjs tests/migrated_canvas/creative_navigation.test.mjs
```

Menu entries may declare frontend-owned inputTypes for real runtime sockets not
present in the backend widget schema. Creation compatibility reads this metadata
without constructing nodes; native target matching still uses actual slots and
source target-type restrictions still apply.
