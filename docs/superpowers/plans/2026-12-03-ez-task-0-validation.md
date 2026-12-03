# EZ包地线任务 0 实测记录

日期 2026-12-03。嘉立创 EDA 客户端及实际编辑器版本均为 `4.1.117`。通过内置 CLI 在独立测试工程 `EZ_TASK0` 的 `PCB1` 上调用探针包里的入口。测试结束后关闭了 CLI 测试会话。

| 检查 | 实测结果 |
| --- | --- |
| 读取选择的铜线 | 两段顶层 GND，线宽 `40 mil`，端点 `(1000, 1000) → (1160, 1000) → (1160, 1120)`。API 回读与测试输入一致。 |
| 两孔提交及 API 整批撤销 | 提交后两颗孔均可按 ID 回读，内外径 `12/24 mil`。`undoLastCommandGroup()` 返回成功，过孔数回到零，线路快照一致。 |
| 写入中途失败的回滚 | 第一颗孔写入并回读后主动注入异常。`rollbackCommandGroup()` 返回成功，孔位及线路快照恢复到操作前。 |
| `Ctrl+Z` | 通过。在可见的 `EZ_TASK0 / PCB1` 画布上确认两颗测试孔后，实际按一次 `Ctrl+Z`，两孔同时消失。CLI 回读确认过孔数 `2 → 0`，原两段 GND 走线的 ID、端点和线宽均与写孔前一致。已保存恢复后的测试板。 |
| DRC 的检查时机 | 基线 1 项，组内暂写异网冲突孔后仍为 1 项，提交后为 3 项。新增两项包含铜线与测试孔 ID、板上坐标和规则名称。回读完成后再整批撤销测试孔。任务 1 采用预览几何检查、应用后复核原生 DRC 的路径。 |
| 隐藏导引及重开 | 创建名为「包地导引」的自定义层，层 ID `71`，返回状态 `2`。一条开放折线保存为单个原生图元，重开测试工程后取回相同的层名、隐藏状态和有序顶点。 |
| Gerber API | `getGerberFile()` 使用默认参数时，ZIP 内有 `Gerber_CustomLayer1.GCL`。PTH 钻孔文件包含 `0.30480 mm` 测试孔。编辑器导出界面的默认图层范围和 API 显式图层过滤仍待复核。 |
| 画布交互 | CLI 中能访问鼠标事件和鼠标位置接口。过孔右键菜单、真实画布事件、临时预览显示及吸附由可见编辑器验收。 |

## 用独立探针复现 Ctrl+Z 验收

导入 `build/dist/ez-ground-via-fence-probe_v0.1.0.eext`，打开已保存的 `EZ_TASK0` 测试工程及 `PCB1`，选中两段顶层 GND 测试线。若需要在空白测试板重建夹具，先点「EZ包地线探针」里的「准备 L 形测试走线」。

点击「写入两孔以测试 Ctrl+Z」，关闭提示，让 PCB 画布取得焦点，按一次 `Ctrl+Z`，再点「核验 Ctrl+Z」。成功提示要求过孔数和原走线快照都恢复。

## 重建探针

```powershell
node tools/task-0/build.mjs
node --test tools/task-0/via-group.test.ts
npm run lint -- tools/task-0
```

打包同时生成 `build/dist/ez-task-0-script.js`，可用于独立脚本测试。日常 SDK 开发模式 `npm run debug` 会监听编译并通过本地 WebSocket 推送更新，前提是 EDA 的开发模式接收端已连接。使用内置 CLI `invoke` 调用脚本时，可以直接验证 API。 [嘉立创 EDA 命令行文档](https://prodocs.easyeda.com/cn/api/guide/cli.html)
