# Graph Agent 开发实施说明

[研究执行计划](research-execution-plan.md) · [测试与验收手册](test-plan.md) · [现有框架](framework.md)

这份说明约定每批改动的接口、实现顺序和兼容方式。路径相对 `graph-agent/`。带链接的是现有文件，新文件名、类型和配置是建议设计，待按批次实现。首个目标是用 R9 走完开发、评测、替换、回退全过程。

## 1. 按可单独验证的批次开发

| 批次 | 任务 | 依赖 | 主要交付 | 对应测试编号 |
|---|---|---|---|---|
| P1 | T01–T02 | 当前代码 | 业务测试夹具、分支失败传播、严格路由 | G01–G05、B4 |
| P2 | T03–T05 | P1 | 完整性校验、报告写入、任务传递 | B1–B6、I01–I04 |
| P3 | T06–T09 | P2 | 输入映射、规则结果、证据、迁移 | G06–G10、A01–A08 |
| P4 | T10–T13 | P3 的数据契约 | 独立数据、评分器、手算样本 | V01–V06 |
| P5 | T14–T18 | P3 | 严格回放、局部重算、差异表 | R01–R08 |
| P6 | T19–T22 | P4、P5 | R9 候选与三种执行模式 | K01–K06 |
| P7 | T23–T26 | P6 | 对照组、批量运行器、预算、冻结方案 | X01–X06、L01–L03 |
| P8 | T27–T32 | P7 | 正式实验、报告、决策、回退 | X07–X09、全量回归 |

每批提交包含一组最小输入、修复前的失败断言、实现、修复后的验证结果和必要迁移说明。P4 与 P5 可以并行。若只有一名开发者，按表顺序推进。不要将运行目录、完整历史 trace 或留出答案打包进 npm 产物。

## 2. P1–P2 执行、报告与示例

### 2.1 失败如何穿过组合节点

1. 在 [types.ts](../src/core/types.ts) 给 `NodeResult` 与 `StateRecord` 增加可选 `errorCode` 和 `failedNode`。保留现有 `ok / value / error`。同步修改 `snapshotResult`、`summarizeResult`、[StepEnd](../src/core/trace.ts) 和 [GraphNode.fail](../src/core/node.ts)，避免复制时丢失错误码。
2. 在 [switch.ts](../src/nodes/switch.ts) 合并命中和默认分支的执行逻辑。先结束 decision 事件，执行分支并写入分支状态。若子节点失败，返回原始错误码和失败节点。成功时沿用 `matched / executed / usedDefault / value`。不尝试下一条分支。没有匹配且未设默认分支时保留直通语义。
3. 将 `whenLlm` 的回复去空白并转为小写，只接受完整的 `yes`、`no`。其他回答产生 `INVALID_DECISION`。同时提供 `when` 和 `whenLlm` 的新配置在装配期报错，防止静默忽略一个条件。
4. 在 [sequence.ts](../src/nodes/sequence.ts) 与 [parallel.ts](../src/nodes/parallel.ts) 保留最内层失败标识。并行任务等待已启动的分支结束，按声明顺序返回结果。首轮维持现有 `failFast` 对父节点成功与否的控制，另测 `failFast: false` 下的部分失败。需要十项结果的审计流程仍要校验全部子结果。
5. `ABORTED` 和已触发的 `AbortSignal` 延续取消路径。即使模型迟到返回，也不能写入成功产物。追踪写入失败沿用告警降级，业务报告写入失败必须向上传播。

| 情形 | 建议标识 | 调用方动作 |
|---|---|---|
| 缺输入路径、缺必要字段 | `INPUT_MISSING` | 报节点、字段及来源，停止当前流水线 |
| 模型调用异常或超时 | `PROVIDER_ERROR`、`TIMEOUT` | 保存错误类别和调用编号，当前实验不自动重试 |
| 无法解析、字段非法、证据不存在 | `INVALID_JSON`、`INVALID_OUTPUT`、`INVALID_EVIDENCE` | 不产生该项业务判断 |
| 规则缺失、重复、多余 | `RULE_SET_MISMATCH` | 报告三个 ID 列表，禁止聚合 |
| 报告内容无效、写入失败 | `INVALID_REPORT`、`WRITE_FAILED` | 留下失败记录，禁止发布完整报告 |
| 原文未提及或矛盾 | 合法 `finding`，无错误码 | 执行成功，业务转复核 |

### 2.2 审计报告与工件

- 将 [rule-verdict.ts](../business/bank_audit/tools/rule-verdict.ts) 中的聚合拆成纯函数 `validateRuleSet` 和 `decide`。对照预定义集合验证十个 ID，不能只看数组长度。保留 `verdict / results / passedCount / failedCount` 并增加 `reviewCount / policyVersion`。满足 `passedCount + failedCount + reviewCount === 10`。
- 修改 [简报](../business/bank_audit/nodes/report-brief.yaml) 与 [详报](../business/bank_audit/nodes/report-full.yaml)，将模型输出限制为可选叙述字段。客户名、总判定、规则清单、证据、计数来自已校验对象。首版优先用模板生成完整正文。启用润色时只接收允许的说明字段，出现额外结论、数字冲突、空文本或未引用规则时拒绝。完整业务示例保留必需的报告模型调用和失败测试，实验的纯判断路径单独关闭润色。
- [write-report.ts](../business/bank_audit/tools/write-report.ts) 先在内存构造 JSON 和 Markdown，再写到同一输出目录下的临时子目录。校验两者一致后，在同一文件系统内改名为 `<output_dir>/<runId>/`。调用方从返回的 `path.report / path.verdict` 取文件，CLI 输出新路径。旧文件不覆盖，不再假定文件直接位于输出根。失败的临时目录不得被读者当作完成结果。
- [run-audit.ts](../examples/bank-audit/run-audit.ts) 用按样本和规则匹配的离线响应替代固定结论。旧的“10/10 通过”文本只在故障测试里注入。保留六条工作簿样本作为演示，参考答案另行维护。

### 2.3 demo 与兼容入口

在 [demo.yaml](../graphs/demo.yaml) 的 `now` 后增加一个无模型工具，例如 `tools/prepare-task.ts`。它从 `ctx.input` 读取原始任务，从当前输入取得时间，返回 `{ task, now }` 给 planner。将 gate 改成能显式选择的条件，例如 `input.skipFanout == true` 走 skipped，默认走 fanout。给编程入口传对象覆盖跳过分支，保留 CLI 的纯文本任务路径。适配工具不声明模型工具 schema。

变更会影响工具枚举、步骤编号和默认分支名称。更新 [core.test.ts](../tests/core.test.ts)、[e2e.test.ts](../tests/e2e.test.ts)、[trace.test.ts](../tests/trace.test.ts)、[plugin.test.ts](../tests/plugin.test.ts)、[README](../README.md) 及 [插件描述](../src/plugin/cordis-plugin.ts)。测试按事件类型、节点名、调用序号找步骤，避免写死第 5 步。保留单独测试验证步骤编号能够配对。

## 3. P3 明确输入、输出与依赖

### 3.1 统一装配入口

在 [NodeSpec](../src/core/assembler.ts) 与 [RefRow](../src/core/orchestrator.ts) 增加可选 `inputs`、`produces` 和 `outputContract`。展开引用时保留这些字段，实例改名只影响展示名。先把单文件和业务配置都展开成树，再运行同一份校验逻辑。将不可变的绑定信息附在构建后的节点上，扫描工具与内置节点都经过同一个执行入口。

下面的 YAML 为**拟议格式**，当前运行器尚未实现。将既有 `load-customer` 的结果发布为 `customer`，之后的 R9 只取一个字段。

```yaml
# audit-pipeline.yaml 中的一行引用
ref: load-customer
produces: customer
---
# compliance-risk-check.yaml 的关键字段
name: compliance-risk-check
type: llm
inputs:
  business_description: slots.customer.business_description
produces: audit.R9
outputContract: audit.R9.v1
config:
  json: true
  temperature: 0
  prompt: "判断材料是否明确陈述本企业的处罚或合规问题。按约定格式给出证据。材料为 {input}"
```

实际配置还需写全模型输出字段、标签定义、时态和主体的判例。输入路径只支持 `root`、`current`、`slots` 三个来源，分别指运行原始输入、当前流入值、先前成功发布的结果。将 `audit.R9` 解析为嵌套路径。拒绝同时声明同一路径和它的父路径。路径缺失与合法的空字符串、0、false 分开处理。

| 实现位置 | 具体行为 |
|---|---|
| 新增 `src/core/bindings.ts` | 编译路径、检查依赖与重复产出、提取已声明字段。顺序节点只读先前产出，分支后只保证每条可达路径都有的产出，并行子节点只读进入并行前的快照 |
| [types.ts](../src/core/types.ts) 与 [graph.ts](../src/core/graph.ts) | 每次运行创建独立 `slots` 和契约校验器映射。保留既有 `state` 供调试和旧图使用，禁止跨运行共享可变值 |
| [node.ts](../src/core/node.ts) | 在 `_execute` 统一处理投影、调用、输出校验和发布。投影失败也要形成失败步骤。记录实际输入和声明来源，发布前复制结果，未通过校验时不写入槽位 |
| [parallel.ts](../src/nodes/parallel.ts) | 各分支使用隔离的槽位增量。完成后按声明顺序合并，冲突报错，不能因完成先后改变输入。失败节点没有有效产出 |
| [switch.ts](../src/nodes/switch.ts) 与 [expr.ts](../src/core/expr.ts) | 显式映射的路由让 `when` 的 `input`、`whenLlm` 的消息读取同一份投影。只在旧图兼容模式保留原语义，超长输入用共同上限处理 |
| [orchestrator.ts](../src/core/orchestrator.ts) 与 [index.ts](../src/index.ts) | 在实例与单次运行选项中透传契约表。业务 CLI 和示例共用同一份业务加载入口。仅导出已稳定的通用类型 |

### 3.2 规则数据与运行时验证

在 `business/bank_audit/rules/` 新增 `contracts.ts`、`catalog.ts`、`decide.ts`，与自动扫描的 `tools/` 隔离。引擎只认识校验器的输入、成功值和错误。业务层约定以下类型。

```ts
type RuleId = `R${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10}`
type Finding = 'affirmed' | 'denied' | 'unknown' | 'conflicting'
type RuleStatus = 'met' | 'not_met' | 'needs_review'
type Evidence = { field: string, quote: string }
type RuleResult = {
  ruleId: RuleId
  implementation: string
  status: RuleStatus
  finding?: Finding
  evidence: Evidence[]
  reason: string
}
type Decision = {
  verdict: 'pass' | 'review' | 'fail'
  results: RuleResult[]
  passedCount: number
  failedCount: number
  reviewCount: number
  policyVersion: string
}
```

1. [LLMNode](../src/nodes/llm.ts) 保留原始响应及解析结果。审计校验器读取 `value.parsed`，逐字段检查枚举、证据数组、原文匹配与理由。模型只提供 finding、evidence 和 reason，宿主从规则目录补充 ruleId、claim、implementation 和 status，忽略或拒绝模型越权指定的策略字段。
2. [code-check.ts](../business/bank_audit/tools/code-check.ts) 一次产出 R1–R5，发布至 `audit.code`。保留原字段和值作为结构化依据。合法缺值按 `needs_review` 处理，无法读取工作簿或未提供必要列属于输入错误。文本节点分别产出 `audit.R6` 至 `audit.R10`。
3. 聚合工具通过输入映射接收 `slots.customer`、`slots.audit.code` 和五个文本结果，先校验完整性再按数字 ID 顺序聚合。报告路由读取已发布的 `decision`。写入工具从当前 switch 输出取被选中的正文，从绑定结果取决策和客户信息，不按实例名查找模型节点。
4. 迁移 [贷款示例](../business/loan_approval/nodes/approval-pipeline.yaml) 时先保持旧图运行，记录四条路径作为对照。新图通过一致性检查后再迁移，不把分析师意见并入既有风险评分。

**兼容与构建**　保留原 `execute(input, ctx)`、默认无映射、可选的工具继承方式和原 trace 格式。新增 `tsconfig.check.json` 继承现有配置，设 `rootDir: "."`、`noEmit: true`，包含 src、business、examples、eval、tests，覆盖原来的 tests 排除项。单独保留 `npm run build` 的发布输出路径。修复新增检查暴露的类型问题，记录原有问题归属。

## 4. P4 评测数据与评分器

| 新文件 | 输入 | 输出与约束 |
|---|---|---|
| `eval/bank_audit/rubric.md` | 业务语义和反例 | 逐项事实、标签方向、证据要求、政策版本、争议裁决方式 |
| `eval/dataset.ts` | `inputs.jsonl`、`splits.json` | 只返回指定分区的输入，校验重复 caseId、跨区 familyId 以及额外答案字段 |
| `eval/score.ts` | 已冻结的预测、计划行、独立参考文件 | 逐项记录正确、错误、缺失、无效、未运行，保留首个差异和理由 |
| `eval/metrics.ts` | 逐例评分、用量、耗时、独立样本组 | 计算主计划规定的分子、分母、分组差异、耗用和区间。零分母返回 null |
| `eval/report.ts` | 已评分结果 | 只读生成汇总、差异和失败清单。记录输入版本，重复生成不发起模型调用 |

### 文件间如何关联

- 输入行含 `caseId / familyId / asOfYear / record`。运行器将 `record` 限定为允许的业务字段。模型看不到分区和类别。对照例的原始数据、同源变体共享 `familyId`。
- 参考行含 `caseId / labelVersion / policyVersion / expectedRules / expectedVerdict / adjudication`。每条参考规则含 `ruleId / status / finding / acceptableEvidence`。同义证据可以有多个可接受片段。证据原文匹配只验证引用存在，语义支持由标注或复核判定。
- 预测行含 `experimentId / variant / caseId / repeat / runId / execution / rules / verdict / usage / durationMs / manifestPath`。用前四项组成计划键，执行失败保留已完成的规则和首个错误。被取消和未派发分别记录。评分时用计划清单左连接预测，再关联参考答案。
- 独立参考文件只由评分命令读取。发现重复预测、未知案例、规则目录不匹配或缺少参考答案时拒绝发布评分。存在预期执行失败或漏跑时照常生成诊断表，整体标记不完整。

先用六条手算样本验收计算，在评分器中保留独立的人工预期结果。不要调用被测的 `decide()` 生成标签或代替最终结论核对。

## 5. P5 录制、严格回放与局部重算

### 5.1 录制

扩展 [TraceJournal](../src/core/trace.ts) 和 [trace-writer.ts](../src/core/trace-writer.ts)，将写入失败状态单独暴露。创建运行目录后写入未完成的 `manifest.json`，在所有记录落盘后校验文件和步骤配对，最后更新完整性。图运行失败且事件齐全时依然可回放。缺失记录的成功运行不能标记为可回放。

| 清单区块 | 最低内容 |
|---|---|
| identity | 格式版本、运行 ID、实验计划键、开始与结束时刻、执行状态、记录完整性 |
| inputs | 样本内容或可还原引用、输入摘要、基础年份和时钟、图覆盖配置 |
| implementation | 可用的源版本、工作区差异及新增源文件快照、依赖锁文件、展开图、契约和策略版本 |
| model | 实际使用的模型标识、参数、工具声明、提示词与请求快照引用、调用序号、响应或错误、用量 |
| calls | 稳定逻辑路径、并行分支、局部调用序号、请求摘要、产出摘要、依赖、工具副作用类型 |

只归档重建需要的文件。模型连接密钥、完整环境变量和与任务无关的工作区文件不进入快照。脱敏后无法还原的材料标明仅供查看。普通 CLI 的已有追踪方式继续可用，实验运行器强制检查可回放性。

### 5.2 严格回放

新增 `src/core/replay.ts` 和 `src/llm/replay.ts`。从 [trace-reader.ts](../src/core/trace-reader.ts) 抽出结构化读取函数，保持 `inspectTrace` 的显示接口。严格回放按以下顺序实现。

1. 核对清单、代码与展开图版本、所有必要文件和 schema。旧版没有完整清单时显示缺失项，不猜测调用配对。
2. 使用显式选择的本地实现与回放专用注册表。禁止从历史路径自动加载并执行任意工具。将外部读取替换成录制值，写报告改为内存渲染，纯函数使用冻结输入重算。
3. 在 [traceLlmCall](../src/core/trace-writer.ts) 所在的调用边界提供稳定调用标识。按分支给回放 provider 绑定局部键，继续兼容 [LLMProvider.complete](../src/llm/provider.ts) 的普通调用。数组保持原顺序，对象键规范化，排除信号和运行时间。内容、工具声明和请求参数均参与比对。
4. 每条记录只能被消费一次。缺记录、多消费、剩余未用或请求不匹配均报告 `REPLAY_MISMATCH`。终止回放，绝不回退到真实 provider。错误记录按原始失败类型重现。
5. 对比规则、路由、工具参数、业务结论和预期错误。只排除运行 ID、落盘路径、观测时间、耗时等非业务字段。业务年份、输入引文和模型判断不得被归一化删除。

### 5.3 局部重算

新增 `eval/recompute.ts`。对首版审计流程只允许替换单项 R9，通过显式依赖找出受影响的后续值。复制冻结的其他九项，运行候选，重新聚合、路由并渲染结构化摘要。记录每条输出是复用、新算还是待新模型响应。输入或路径发生变化时不能使用旧回复。新增分支需要调用模型时停止离线计算，另建在线实验行。保留 `parentRunId`，不覆盖原始清单。

## 6. P6 R9 候选与回退

候选实现放在 `business/bank_audit/rules/r9-candidate.ts`。先写成无 I/O 的纯函数，返回以下两种结果之一。每个命中规则有唯一版本和反例。

```ts
type Candidate =
  | { kind: 'hit', result: RuleResult, version: string }
  | { kind: 'abstain', reason: string, version: string }
```

用业务层包装节点调用候选和原 [R9 节点](../business/bank_audit/nodes/compliance-risk-check.yaml)。包装节点独占 `audit.R9` 的发布权。内部模型节点通过 `_execute` 记录独立追踪，但不重复发布。实例级默认模式为 off，每次执行通过 `config.r9Mode` 指定覆盖，禁止修改共享节点实例。

| 模式 | 候选行为 | 最终采用 | 模型调用 |
|---|---|---|---|
| off | 不运行 | 原模型 | 1 |
| shadow | 记录命中、放弃或错误，独立保存差异 | 原模型 | 1 |
| prefer-rule，命中且证据有效 | 发布校验通过的结果 | 候选 | 0 |
| prefer-rule，放弃或本地候选异常 | 记录原因，调用一次原模型 | 原模型 | 1 |
| 任意模式，整次运行已取消 | 立即终止，禁止继续回退 | 无 | 不再发起 |

候选超时与整图取消分开处理。同步纯函数应限制输入与计算量，若需强制中断耗时计算，放进可终止的独立执行单元。候选异常单列为故障，即使模型补救成功也要能被发现。模型失败时遵循 P1 的错误传播。

## 7. P7–P8 批量运行、评分和恢复

在 `eval/cli.ts` 新增独立命令入口，计划在 [package.json](../package.json) 加入 `"research": "node --import tsx eval/cli.ts"`。常规 CLI 与插件无需加载评测数据。以下命令均为**拟开发接口**，示例见[测试手册](test-plan.md)。

| 子命令 | 核心操作 | 出错时 |
|---|---|---|
| `plan --config FILE --out DIR` | 校验显式模型、冻结版本、运行顺序与预算，生成 plan.json 和任务表 | 缺必填项、重复计划键或已有非空目录时停止 |
| `run --plan FILE [--resume]` | 读取冻结输入和实现，按预算派发。默认只接受 Mock，真实调用另需 `--live` 与已冻结的真实 provider | 保留每次尝试和完成状态。续跑跳过已完成任务，未确认结果的外部调用标记待核对，不自动重复花费 |
| `replay --run DIR --out DIR` | 严格回放一次运行并输出差异 | 版本、快照、配对不符时输出具体调用键 |
| `recompute --run DIR --rule R9 --mode prefer-rule --out DIR` | 局部重算和差异定位 | 需要新证据或新回复时报告未完成 |
| `score --plan FILE --labels FILE` | 在独立评分阶段生成逐例评分和聚合指标 | 缺失和失败计入结果，数据关联错误停止评分 |
| `compare --plan FILE --base D --candidate E` | 按样本配对，输出区间、改善、退化、未变和未完成数 | 无对应配对或未完成时禁止给出替换通过结论 |

**实现顺序**　先完成 D、E 的相同输入执行，再接 F、C、A、B。各组实现 `runCase(record, context)`，返回相同的已校验结构。F 调用相同纯函数、请求构造器和模型，绕开图调度。B 限定只读工具和 4 次请求上限。Mock、回放、真实运行分别记账，严禁用回放延迟估计在线延迟。

首个配置放在 `eval/configs/smoke.yaml`。输入路径相对配置文件，输出路径相对命令执行目录。把手算评分表留给单元测试，另备含完整业务字段和独立答案的六条端到端数据。

```yaml
experimentId: audit-smoke-v1
inputs: ../../tests/fixtures/research/inputs.jsonl
split: smoke
variants: [D, E]
repeat: 1
seed: 17
provider: mock
model: audit-script-v1
asOfYear: 2026
reportMode: disabled
maxConcurrency: 3
timeoutMs: 30000
maxRetries: 0
budget:
  maxRequests: 60
  maxDurationMs: 120000
  maxCost: 0
```

Mock 成本按零计，只核对请求和时间上限。真实配置必须指定计费单位或本地计算资源预算。`plan.json` 固定展开后的运行参数和任务清单，`predictions.jsonl` 每个计划键只保留一条最终记录。执行状态取 `ok / failed / cancelled / not_started`，用 `manifestPath` 保存相对实验根目录的清单路径。评分命令和比较命令在同一根目录生成结果，旧结果按版本归档。

**预算与恢复**　每次发起请求前先预留请求、时间和用量额度，完成后根据实际记录结算。提供方未返回用量时保留未知状态，使用预设保守上限控制余量。到达上限停止派发，等待已在途的工作结束或按超时取消。每条尝试写到独立目录，完成标记最后写。续跑校验计划摘要和输入版本，不能混用其他版本的结果。

**交付前检查**　将可复现命令、源版本、数据版本、主比较、指标分母、区间、失败案例和回退记录写入决策文档。将最终稳定的字段、返回值和命令同步到 [framework.md](framework.md)。尚未实现的选项保留在计划文档中，避免被当成已发布功能。
