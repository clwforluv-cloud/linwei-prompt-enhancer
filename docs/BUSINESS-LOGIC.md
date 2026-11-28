# 业务逻辑：提示词边界器（linwei-prompt-enhancer）

实现对照：`client.js`（按钮 + 草稿读写）、`index.js`（改写路由 + LLM 管线）；
测试：`scripts/smoke-client.mjs`（组件 9 项）。

## 1. 架构与数据流

```
输入框右下角按钮（client，conversation.input.right 槽位）
  点击 ──► 读草稿（渲染期 useInput(s=>s) → ref 快照）
      ──► POST /api/linwei-prompt-enhancer/rewrite  {sessionId, draft}
            （host）
            ├── 会话事实整理：observeSession → 最近 N 条用户消息 + request/context 模型
            ├── executeSessionTitleLlm（DSH 内置管线）：system=七段式指令，input=JSON 帧
            └── ← {rewritten, passthrough, model, historyUsed}
      ──► [PASS] → 提示"保持原样"；否则 存原文 → inputActions.setDraft(rewritten)
      ──► 按钮变「还原」，再点 → setDraft(原文)
```

## 2. 改写规则（host SYSTEM 提示词的规范语义）

1. **性质判断**：确认/致谢/闲聊/简单问答 → 一行 `[PASS]` + 原文，不改写
2. **七段式**：目标 / 现状（已核实）/ 范围 / 红线 / 验收 / 节奏 / 决策点；
   只输出有内容的段落，禁止编造
3. **现状**：仅从【会话历史摘录】整理已明说的事实（路径、分支/部署约束、
   "不许动"的对象、已定口径）；无据可查标"待确认"
4. **范围**：✅ 可改 / ⛔ 不许动 成对出现；用户提过的"不许动/只读/生产"必须列入
5. **红线**：≤3 条违者即停（生产数据、分支推送、删除类操作等）
6. **验收**：可检查形式（命令输出/勾选项/前后值对比）；做不到写"待确认"
7. **节奏**：固定含"计划先行 → 子项汇报 → 15 步无产出即停"
8. **决策点**：固定含"改表结构/引入新依赖/验收做不到 → 必须先问"
9. **忠实原文**：不改目标、不添加用户没提的需求、疑问保持疑问；同语种输出
10. **任务书三倍界**：长度 ≤ 3×草稿；输出纯文本（无代码围栏、无解释）

## 3. 会话事实整理

- 数据源：`sessionQuery.observeSession(sessionId, {projectionMode:'none'})`
- 回看 `historyMessages`（默认 12）条 `user/message`，过滤系统提醒/时间戳类注入
- 同时取最近一条 `request/context` 作为**会话当前模型**（F6）
- 历史以 JSON 帧拼入 LLM 输入（`{"草稿": ...}` 结构化，防注入破坏结构）

## 4. LLM 调用

- 管线：DSH 内置 `executeSessionTitleLlm`（含路由解析、流式、块组装、超时）
- 路由：`preferSessionModel=true` 时用会话模型（request/context），否则配置的
  `provider/model`（默认 workbuddy / deepseek-v4.1-flash）
- 思考档位：取模型最低档（改写不需要深思考）；`maxOutputTokens` 默认 2500
- 输出：文本块拼接；空输出 → 502；`[PASS]` 前缀 → passthrough 语义

## 5. 客户端细节

- **草稿读取必须在渲染期**（hook 契约）：`props.useInput(s=>s)` 取状态存 ref，
  点击处理器只读 ref；失败兜底 `hooks.input.getSnapshot()` 与 props 通用扫描
- **草稿写入**：`inputActions.setDraft(text)` 整体替换 + `persistDraft()`
- **状态机**：`idle → busy → applied ⇄ idle`（applied 态按钮=「还原」）
- **失败提示**：空草稿 / 缺 inputActions / 读不到草稿（附 props 键名自诊断）/
  路由失败（错误信息 5 秒自动消失）

## 6. 边界情况

| 情况 | 处理 |
|---|---|
| 草稿为空 | 提示，不发请求 |
| 闲聊/确认 | 透传，不动草稿 |
| 会话无历史（新会话） | 【现状】全部标"待确认"（烟测已验） |
| 会话历史含系统注入 | 过滤 `<system-reminder>` / `Time sampled` 前缀 |
| 输入框锁定期（模型运行中） | 按钮禁用 |
| hook 不可用的界面 | 提示"读不到草稿 [props: …]" |

## 7. 与同类插件的差异（产品决策）

市面 8+ 提示词优化插件的交互（按钮/替换/还原/闲聊判断）全部沿用成熟做法；
独有差异为：**七段式带边界任务书**（对着实测事故签名设计的段落）、
**会话事实整理**、**"待确认"不编造铁律**。
