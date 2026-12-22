# Graph Agent 测试与验收手册

[研究执行计划](research-execution-plan.md) · [开发实施说明](development-guide.md) · [现有追踪格式](framework.md#追踪格式和异常处理)

所有命令从 `graph-agent/` 执行。**第 1 节是当前版本可运行的离线检查**。第 2–8 节给出需要补齐的测试、预期行为与后续接口。真实模型测试单独执行，外部模型不可用时标记未测。每项测试分别记录执行成功与否、业务判定、证据、报告及调用次数。

## 1. 当前版本的离线检查

建议使用 Node 22 或更高版本、仓库锁定的依赖和独立输出目录。新环境先执行 `npm ci`。此命令会重建依赖目录，已安装依赖的工作区可直接运行下面的检查。

### 1.1 类型检查与回归

```sh
node --version
./node_modules/.bin/tsc --noEmit -p tsconfig.json
RUN_LIVE=0 LLM_PROVIDER=mock npm test
node --import tsx --test tests/nodes.test.ts tests/route-trace.test.ts
node --import tsx --test tests/core.test.ts tests/assembler.test.ts
node --import tsx --test tests/e2e.test.ts tests/orchestrator.test.ts tests/plugin.test.ts tests/trace.test.ts
```

当前基线共 74 项，72 项通过，2 项实机测试跳过。后续新增用例后以零意外失败、零意外跳过和既有用例仍在执行为准。聚焦测试定位问题，合并前仍跑全量。

### 1.2 查验模型实际输入、报告和贷款路径

下面的脚本读取公开演示数据，临时目录由系统创建。脚本对已知缺陷打印诊断，便于修复前后对照。

```sh
set -e
OUT="$(mktemp -d)"
echo "$OUT"
npm run --silent cli -- validate graphs/demo.yaml
npm run --silent cli -- run demo "为订单 A 制定计划" --llm mock --trace-dir "$OUT/traces" --json > "$OUT/demo.json"
node --input-type=module - "$OUT/demo.json" <<'JS'
import { readFileSync } from 'node:fs'
const run = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const first = run.llmTrace.find(x => x.nodeName === 'planner' && x.callIndex === 1)
if (!first) throw new Error('planner request missing')
console.log('user message', first.input.messages.find(x => x.role === 'user')?.content)
console.log('run directory', run.traceDir, 'step', first.stepId)
JS
npm run --silent example:audit -- --customer-index 2 --llm mock --output-dir "$OUT/audit" --json > "$OUT/audit.json"
node --input-type=module - "$OUT/audit.json" <<'JS'
import { readFileSync } from 'node:fs'
const run = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const files = run.value.value.path
const v = JSON.parse(readFileSync(files.verdict, 'utf8'))
console.log('execution', run.ok, 'business', v.verdict, v.passedCount, v.results.length)
console.log(readFileSync(files.report, 'utf8'))
JS
for i in 0 1 2 3
do
  npm run --silent example:approval -- --company-index "$i" --llm mock --output-dir "$OUT/loan-$i" --json > "$OUT/loan-$i.json"
done
node --input-type=module - "$OUT" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const expected = ['approve', 'review', 'reject', 'review']
const branches = ['approve-flow', 'review-default', 'reject-flow', 'review-flow']
for (const [i, decision] of expected.entries()) {
  const run = JSON.parse(readFileSync(join(process.argv[2], 'loan-' + i + '.json'), 'utf8'))
  assert.equal(run.ok, true)
  assert.equal(run.state['risk-gate'].value.executed, branches[i])
  assert.equal(run.value.value.decision, decision)
}
console.log('loan paths OK')
JS
```

当前可观察到 planner 只有时间戳，审计 JSON 为 fail、6/10，Markdown 为 10/10 通过，贷款四条路径全部符合预期。P2 后任务正文应到达模型，审计关键字段应一致。P3 若更换演示语义响应，将固定 6/10 的控制案例转入专用测试夹具，仍按原输入保存历史故障记录。

### 1.3 当前版本复现 B2–B4

下列脚本绕过示例封装，向同一业务配置注入三类响应。通过重复相同响应或使用一组缺少末次回复的队列复现问题。它用于记录旧版本行为，P3 的新格式需要使用第 2 节的契约夹具。

```sh
node --import tsx --input-type=module <<'JS'
import { mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Orchestrator } from './src/core/orchestrator.ts'
import { MockProvider } from './src/llm/mock.ts'
const app = await Orchestrator.fromBusinessConfig('bank_audit', { llm: 'mock' })
const root = await mkdtemp(join(tmpdir(), 'audit-repro-'))
for (const [name, replies] of [
  ['unknown', [...Array(5).fill('{"verdict":"unknown","reason":"资料不足"}'), '示例报告']],
  ['missing-field', [...Array(5).fill('{}'), '示例报告']],
  ['report-failed', ['fixed','yes','no','no','yes'].map(verdict => JSON.stringify({ verdict }))],
]) {
  const provider = new MockProvider({ responses: replies.map(content => ({ content })) })
  const run = await app.execute('bank_audit', {
    data_file: resolve('examples/bank-audit/sample-customers.xlsx'),
    customer_index: 0,
    output_dir: join(root, name),
  }, { provider })
  const gate = run.state['report-gate']
  const branch = gate?.value?.executed
  console.log(name, {
    runOk: run.ok, verdict: run.state['rule-verdict']?.value?.verdict,
    gateOk: gate?.ok, branchOk: run.state[branch]?.ok, written: run.state['write-report']?.ok,
  })
}
JS
```

修复前前两组均为 `runOk=true, verdict=fail`。第三组出现 `branchOk=false, gateOk=true, runOk=true, written=true`。目标结果见 B2–B4。

### 1.4 当前版本复现 B5

只修改内存中一条工具引用的展示名称。两次使用同一份工作簿、同一客户和同样的六个模型响应。该脚本不会修改仓库中的 YAML。

```sh
node --import tsx --input-type=module <<'JS'
import { mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { loadOrchestrator, buildFromDefinitions } from './src/core/orchestrator.ts'
import { MockProvider } from './src/llm/mock.ts'
const { registry, defs, spec } = await loadOrchestrator('business/bank_audit/orchestrator.yaml')
const root = await mkdtemp(join(tmpdir(), 'audit-alias-'))
for (const name of ['code-check', 'code-v2']) {
  const copy = structuredClone(defs)
  copy.defs.get(spec.entry).spec.children[1] = { ref: 'code-check', name }
  const graph = buildFromDefinitions(registry, copy, spec.entry, { config: spec.config })
  const responses = ['fixed','yes','no','no','yes'].map(verdict => ({
    content: JSON.stringify({ verdict, reason: 'mock' }),
  }))
  responses.push({ content: '模拟报告' })
  const run = await graph.run({
    data_file: resolve('examples/bank-audit/sample-customers.xlsx'),
    customer_index: 2,
    output_dir: join(root, name),
  }, { llm: new MockProvider({ responses }), tools: registry })
  const decision = run.state['rule-verdict']?.value
  console.log(name, {
    ok: run.ok, codeFailures: run.state[name]?.value?.failedCount,
    ruleCount: decision?.results?.length, verdict: decision?.verdict, error: run.error,
  })
}
JS
```

修复前两次 `codeFailures` 都为 4，第一组统计 10 项得到 fail，第二组只统计 5 项得到 pass。若修复后仍有差异，先查看聚合节点的输入与已发布的规则 ID，再查选中的报告路由。

## 2. 统一夹具和断言层次

新增测试文件放在 `tests/*.test.ts`，以匹配 [package.json](../package.json) 当前的测试命令。复用 Node 的 `node:test`、`node:assert/strict` 与 tsx。辅助模块放在 `tests/helpers/`，离线材料放在 `tests/fixtures/`。

| 夹具 | 实现要点 |
|---|---|
| `makeAuditCase(overrides)` | 固定年份 2026，默认 2012 年成立、资本 5000 万、评级 A、员工 320 人、涉诉 0。每次返回独立副本。通过 ExcelJS 在临时目录生成工作簿，禁止修改仓库中的原文件 |
| `makeProvider(script)` | 按唯一请求标识或提示词中的规则 ID 匹配脚本，分开处理报告和工具调用。捕获请求深拷贝、开始与完成顺序、调用次数、用量。未声明的调用立即失败 |
| `runAuditCase(input, options)` | 每次创建独立 provider、trace 和输出目录，收集 result、事件、日志、写入次数与报告。允许注入模拟的读取工具或内存报告收集器。测试结束仅清理该测试创建的临时目录 |
| `assertClosed(events)` | 开始与结束事件一一对应，父步骤覆盖子步骤，seq 单调递增。并行只约束父子关系和结果顺序，不约束相邻分支的完成顺序 |
| `assertDecision(run, expected)` | 连续检查执行状态、规则 ID 集合、各标签和证据、聚合计数、分支、JSON、Markdown。预期值来自测试常量，不能调用被测聚合函数计算 |
| `withNoExternalIO()` | 离线测试注入拒绝联网的 provider 和受控工具。严格回放额外统计网络、外部读取、真实报告写入次数，区分测试临时文件与业务副作用 |

所有失败测试检查**最先失败的步骤**和**不应再执行的步骤**。模拟并发和取消时用可手动释放的 Promise 控制先后，避免靠等待固定毫秒数碰运气。

## 3. P1–P3 引擎与业务测试

### 3.1 组合节点与输入映射

扩展 [nodes.test.ts](../tests/nodes.test.ts)、[route-trace.test.ts](../tests/route-trace.test.ts)、[assembler.test.ts](../tests/assembler.test.ts)，新增 `tests/bindings.test.ts`。

| ID | 输入或操作 | 必须断言 |
|---|---|---|
| G01 | 命中分支返回失败，后面另有可成功分支 | 选中步骤记录成功匹配，执行失败逐层传到根，后续分支和写入均为 0 次 |
| G02 | 默认分支分别返回失败、抛出普通异常 | 两次图都失败，保存实际分支名、失败节点和错误，事件全部闭合 |
| G03 | 分别回答 `yes`、` NO `、空值、`yesterday`、`unknown` 或整句 | 只接受前两项。其他均产生 INVALID_DECISION，不能落入默认分支 |
| G04 | 分支中取消、provider 取消后才返回、并行子任务延迟结束 | 取消继续向上抛出，已启动步骤均有结束事件，根为 aborted，无后续写入 |
| G05 | 并行中一项失败，分别配置 failFast true 和 false | true 使父节点失败。false 保留部分结果和各子项状态。审计聚合不可因部分成功而通过 |
| G06 | 指定不存在的槽位、循环引用、重复生产、并行兄弟读取、仅一条分支有产出 | 组装前拒绝不合法依赖，错误定位到图、节点和路径，模型调用为 0 |
| G07 | 缺运行时输入、值为 0、false 或空字符串 | 缺路径报 INPUT_MISSING，其余值保留，业务层按字段规范处理 |
| G08 | 根输入 flag=false，上游当前值 flag=true，两个路由都映射到当前值 | 模型消息为 true，代码条件读取 true，两者选中同一分支。超长输入执行统一策略 |
| G09 | 打乱两个并行任务完成顺序，同时启动两次运行 | 结果按声明顺序，投影与规则顺序一致，两次运行无状态或模型响应串用 |
| G10 | 未声明任何输入映射的旧图与开启映射的新图并跑 | 旧图保留原传值语义，新图只收到声明字段，使用不同运行目录 |

### 3.2 审计端到端

新增 `tests/bank-audit.test.ts` 与 `tests/audit-rules.test.ts`。B1–B6 的原始输入和周次要求见[主计划第 3 节](research-execution-plan.md#3-w1--先消除会改变结论的执行错误)。

| ID | 操作 | 最终预期 |
|---|---|---|
| B1 | 用固定五项通过的业务夹具制造 6/10，另注入矛盾的 10/10 报告 | 正常报告和 JSON 均为 fail、6/10。矛盾报告要被拒绝或由模板校正，不发布冲突产物 |
| B2 | 五条代码通过，五条模型判断均为 unknown | ok=true、review、passedCount=5、failedCount=0、reviewCount=5 |
| B3 | 对每个模型节点注入 `{}`、非法枚举、非 JSON、provider 异常 | 分别命中 INVALID_OUTPUT、INVALID_OUTPUT、INVALID_JSON、PROVIDER_ERROR。无最终业务判定、无写入 |
| B4 | 分别使 report-brief、report-full 抛错或返回空文本 | 两个分支都不能产生完整成功结果。已有判断仍可从 trace 定位，禁止生成空报告 |
| B5 | 对 `loadOrchestrator()` 的 defs 做深拷贝。替换 audit-pipeline 中第二个引用为 `{ref:'code-check',name:'code-v2'}`，用 `buildFromDefinitions()` 重建 | P2 至少拒绝漏项。P3 后两次都含 R1–R10，4 项不符合、fail，只有显示名变化 |
| B6 | 两个 demo 任务和一条跳过 fanout 的对象输入 | 在 [e2e.test.ts](../tests/e2e.test.ts) 检查实际模型消息、可达的两条分支，原始任务各出现于对应运行 |
| A01 | 分别构造 0、1、3、4、10 项不符合 | 结果依次为 pass、review、review、fail、fail，计数之和等于 10 |
| A02 | 同时有 4 项确认不符合和 1 项证据不足 | 按首轮示例策略为 review，仍显示 4 项不符合，策略版本可查 |
| A03 | 少 R1、重复 R7、插入 R11、用 R8 替换 R9 但条数仍是 10 | 全部失败，分别列出缺少、重复和多余的 ID |
| A04 | 年份 2021/2022，资本 1000/1001，评级 B/C，人数 19/20，诉讼 0/1 | 固定 2026 年，R1–R5 对应结果为 通过/不通过、不通过/通过、通过/不通过、不通过/通过、通过/不通过 |
| A05 | 空白单元格、缺必要列、文件不存在、无工作表、越界索引 | 资料缺失转复核。表结构、读取、索引错误终止运行并说明原因。不得落到另一个客户 |
| A06 | R9 引文来自原文、引文不存在、冲突只有一方证据、轻微同义改写 | 引文必须可以在源字段定位。冲突需要双方原文。同义解释写在 reason，不能冒充原文 |
| A07 | 固定描述，改变员工数、资本和得分 | R6–R10 的请求完全一致，不出现其他结构化字段及代码评分，确定性检查仍随输入变化 |
| A08 | 同时写相同客户两次，第二个文件模拟写入失败 | 成功运行之间路径隔离。失败运行不可见半份已发布报告，首个成功产物内容不变 |

P3 以后 B1 与 B5 另建等价的合成客户，保留样本 2 的数值字段，把描述改为明确支持五个通过项的文本。分开保留旧版样本 2 的故障重现，避免为得到预定计数而让新夹具提供虚假引文。

### 3.3 跨入口与兼容

| ID | 输入或操作 | 必须断言 |
|---|---|---|
| I01 | 对同一图分别调用 Graph.run、CLI 和插件 run_graph | 传入相同任务和 Mock，比较归一化的节点输出、分支、步骤数量和错误。普通 CLI stdout 的 JSON 不受日志污染 |
| I02 | 通过 Orchestrator 和业务 CLI 执行贷款样本 0–3 | 四条路径与第 1 节相同，分析师回复变化不能改变规则路由，外部日志与运行 ID 一致 |
| I03 | 错误参数、未知业务、节点失败、审计业务 fail | 参数错误按已定义命令返回 2，顶层捕获的加载异常和图执行失败返回 1。执行成功且业务结论 fail 返回 0，JSON 明确区分二者 |
| I04 | 工具目录新增适配工具，插件加载、查询与执行，构建后从包入口导入 | 工具扫描清单与 schema 清单分开核对，llm 类型描述正确。源码和编译后入口都能完成一次离线运行 |

插件单元测试使用现有 [stubContext](../tests/plugin.test.ts)。若要声称宿主已兼容，另在满足项目环境要求的独立 dsh 测试配置中执行 `list_graphs` 与一次 Mock `run_graph`，记录宿主版本、工具清单与执行结果。没有对应环境时标记“宿主未测”。

## 4. P4 评分器必须先通过手算

在 `tests/evaluation.test.ts` 写入下列六个计划键，测试聚合逻辑时可直接输入最终结论。每条计划只运行一次。

| caseId | 参考 | 预测 | 应归入 |
|---|---|---|---|
| c1 | pass | pass | 正确通过 |
| c2 | fail | fail | 正确拒绝 |
| c3 | fail | pass | 误放 |
| c4 | pass | fail | 误拒 |
| c5 | pass | review | 复核 |
| c6 | review | 无有效结果 | 执行失败 |

| ID | 操作 | 必须断言 |
|---|---|---|
| V01 | 对上表汇总 | 误放 1/3，误拒 1/4，复核 1/6，未完成 1/6。计划口径正确 2/6，有效输出口径正确 2/5 |
| V02 | 逆序输入，交换两条预测的 caseId，再删去一行 | 逆序不影响结果，交换关联后具体案例差异可见，缺失行保留且计入计划分母 |
| V03 | 提交重复预测、缺参考、未知 caseId、重复规则 | 拒绝生成正式评分，列出导致错误的键 |
| V04 | 同一 familyId 分配到两个分区，或向执行输入增加 expectedVerdict | 数据检查失败，在调用模型前停止，失败样本不含参考答案正文 |
| V05 | 参考全部为 pass，命中数为 0，provider 缺少 token 字段 | 误放率和命中质量为 null，token 缺失标为未知。不能以 0 代替 |
| V06 | 一个样本重复三次、另一样本三次全部失败，给出两组相同预测 | 独立案例数为 2，计划键数按组各为 6。配对差为 0，失败仍计数，不能由零差异推出安全 |

## 5. P5 回放测试

新增 `tests/replay.test.ts`。所有破坏性扰动只作用于测试生成的副本。先保存原目录的文件清单及内容摘要，回放完成后复查。

| ID | 操作 | 必须断言 |
|---|---|---|
| R01 | 同一运行严格回放两遍 | 规则、路由、结论、逻辑调用键均一致，真实模型、Excel 读取和业务写入均为 0 次，源目录未改变 |
| R02 | 反转并行完成顺序，同时存在同名调用和多轮 ReAct | 每个请求得到自己的回复，不依赖全局序号或时间戳，所有录制记录恰好消费一次 |
| R03 | 删掉一份必要快照，或只保留旧版 trace.jsonl | 旧查看命令仍能查看可用部分，严格回放明确拒绝并给出原因 |
| R04 | 修改提示词、模型参数、工具声明或输入字段 | 严格模式指出第一个不匹配的调用键，不进行真实请求 |
| R05 | 外部服务曾抛错、原始运行取消、追踪磁盘写入失败 | 可完整记录的失败按原类型重现。缺记录时不允许判为可回放，业务执行状态与记录完整性分开 |
| R06 | 只替换 R9，将原来的 pass 改成 review | 复用另外九项，重算聚合和路由，旧简报失效，不能把旧报告当成新详报 |
| R07 | 将未声明的黑板依赖或未知副作用工具加入重算路径 | 拒绝局部重算，提示未声明依赖。不得实际执行有副作用的工具 |
| R08 | 取 20 条开发集运行，各重放两遍 | 40 条校验记录均可解释，规范化业务结果差异为 0。回放耗时与原在线耗时分栏 |

## 6. P6 候选规则测试

新增 `tests/r9-candidate.test.ts`。R9 的判定对象始终是给定材料。以下首版候选只处理预先列出的明确语句，其他样本回退。冻结规则后相应冻结测试输入。

| ID | 输入或故障 | 必须断言 |
|---|---|---|
| K01 | “本公司 2025 年曾受行政处罚，现已整改。” | 显式肯定，引用能定位。若属于候选覆盖范围，prefer-rule 中 R9 请求为 0 |
| K02 | “本公司无行政处罚记录。”与“本公司主要生产零件。” | 前者按明确否定处理，后者交给模型，不能从未提及推出否定 |
| K03 | “供应商曾被处罚。”、“本公司可能面临处罚。”、同一时期一肯一否 | 候选均放弃，模型只调用一次。核对主体、推测和冲突标签 |
| K04 | shadow 下候选与原模型相反 | 下游只见原模型结果，差异表同时保留两种判断、证据和独立参考 |
| K05 | 候选抛错、超时或返回不存在的引文，再模拟整个运行取消 | 前三项均记录故障并仅回退一次。整体取消后不能开始新的模型调用 |
| K06 | 相同冻结输入按 off、shadow、prefer-rule、off 顺序执行 | 两次 off 结果一致。shadow 主流程与 off 一致。每次有效命中相对 D 减少一次请求，不改其他四项模型输入 |

## 7. P7–P8 批量运行与真实模型测试

### 7.1 运行器和实验验收

新增 `tests/experiment.test.ts`，用内存时钟、确定的请求用量和小批次验证调度。批量运行不进入常规单元测试。

| ID | 操作 | 必须断言 |
|---|---|---|
| X01 | 同一份配置生成两次计划，另改一次随机种子 | 同种子计划键和顺序相同。改变种子可改变顺序，键集合不变 |
| X02 | Mock 输入按 A–F 各跑一次，B 达到 4 轮上限 | 各组均交付十项结果或明确失败。请求数上限分别为 1、4、1、5、5、5，报告调用单列 |
| X03 | 用相同录制响应执行 D 和 F | 请求内容、规则结果和结论一致，调度耗时单列，F 不依赖图调度 |
| X04 | 仅剩一次请求预算，同时尝试派发三次调用，另测时间和费用上限 | 成功预留最多一次，剩余任务标明未派发原因，缺失用量不能释放全部额度 |
| X05 | 中途终止再续跑，另改模型版本后续跑 | 已完成任务零重复。状态不明的请求列为待核对，版本不符时禁止合并 |
| X06 | 输出目录不可写、运行键重复、混合 Mock 与真实结果 | 明确报错并拒绝发布汇总，不覆盖历史产物 |
| X07 | D/E 每组 60 条各三轮 | 计划为 360 次流程。每行可追溯，配对齐全时有 180 对、最多 60 个独立案例。其余分别报告缺失 |
| X08 | 人为加入新增 fail → pass，或只保留极少命中样本 | 前者触发回退，后者保持 shadow。统计证据不足不能给出扩大替换的结论 |
| X09 | 切回 off 后用原清单回放并重建报告 | 首次和末次 off 的业务结果相同，历史目录完整，恢复过程、耗时与决策均已记录 |

### 7.2 实机检查

以下为独立的可选检查。先确认本地 oMLX 和配置的模型可用，使用合成材料并设调用上限。当前命令会消耗真实推理资源，常规离线测试不触发。

```sh
RUN_LIVE=1 npm run test:live
```

| ID | 实施方式 | 验收 |
|---|---|---|
| L01 | 扩展 [live-omlx.test.ts](../tests/live-omlx.test.ts) 的 pong 任务 | 规范化后等于 pong，真实 provider 名称与模型版本可查，单独记录请求失败和内容不符 |
| L02 | 新增 `tests/live-audit.test.ts`，在 10 条开发样本上跑 D/E | 统计格式错误、原文引用、超时、每条 token 和延迟。逐例检查实际输入。不允许使用留出集排查问题 |
| L03 | 固定配置重复同一批输入，并交错跑 D/E | 报告重复间标签变化率、冷启动、P50/P95、请求量和缺失用量。对不稳定样本给出 trace 引用 |

当前 `test:live` 只指定 `live-omlx.test.ts`。实现 L02 后单独加入 `test:live:audit`，同时要求独立开关和显式 provider，避免把日常连通性检查变成一轮批量实验。真实调用失败不能自动切换成 Mock。

## 8. 实现后的运行步骤和交付检查

### 8.1 按批次执行测试

以下命令依赖[开发实施说明](development-guide.md)中的新增文件，仅在对应批次交付后执行。

```sh
# P1–P3
./node_modules/.bin/tsc --noEmit -p tsconfig.check.json
node --import tsx --test tests/bank-audit.test.ts tests/audit-rules.test.ts tests/bindings.test.ts

# P4–P6
node --import tsx --test tests/evaluation.test.ts tests/replay.test.ts tests/r9-candidate.test.ts

# P7–P8
node --import tsx --test tests/experiment.test.ts
RUN_LIVE=0 RUN_LIVE_AUDIT=0 LLM_PROVIDER=mock npm test
npm run build
node --input-type=module -e "import { Graph, Orchestrator } from './lib/index.js'; if (!Graph || !Orchestrator) process.exit(1)"
```

### 8.2 计划中的离线实验命令

先随 P7 提供 `eval/configs/smoke.yaml`、合成输入和 `tests/fixtures/research/labels.jsonl`。配置指定 D、E、Mock、6 个案例、每例 1 轮及 60 次请求上限。每例只跑判断阶段，R9 至少命中一次、放弃一次。这里的六个案例用于端到端检查，与 V01 的六行手算表分开维护。

```sh
WORK="$(mktemp -d)"
npm run research -- plan --config eval/configs/smoke.yaml --out "$WORK/exp"
npm run research -- run --plan "$WORK/exp/plan.json"
npm run research -- score --plan "$WORK/exp/plan.json" --labels tests/fixtures/research/labels.jsonl
npm run research -- compare --plan "$WORK/exp/plan.json" --base D --candidate E
RUN="$(node -e 'const fs = require("node:fs"); const path = require("node:path"); const root = process.argv[1]; const rows = fs.readFileSync(path.join(root, "predictions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)); const row = rows.find(x => x.variant === "D" && x.execution === "ok"); if (!row) process.exit(1); console.log(path.dirname(path.resolve(root, row.manifestPath)))' "$WORK/exp")"
npm run research -- replay --run "$RUN" --out "$WORK/replayed"
npm run research -- recompute --run "$RUN" --rule R9 --mode prefer-rule --out "$WORK/recomputed"
```

检查 `plan.json` 有 12 个任务、`predictions.jsonl` 有 12 个唯一计划键、配对表有 6 对、未执行数为 0。检查 D 的 R9 至少有一个案例在 E 中省去一次调用，两个方案的其他判断完全相同。最后一次重算如需未录制回复，应明确指出所需调用，不得联网。

### 8.3 验收顺序

| 触发时机 | 运行内容 | 拒绝通过的条件 |
|---|---|---|
| 每次局部修改 | 对应批次的失败复现、最小回归、类型检查 | 断言不可复现，或通过删除断言掩盖错误 |
| 每次合并前 | 全部离线测试、类型检查、构建、包入口、命令行和插件检查 | 失败、意外跳过、联网、历史示例损坏或产物相互覆盖 |
| 改动并发、追踪或回放 | 在常规检查外，重复 G04/G09/R02 至少 20 次 | 偶发失败、事件未闭合、结果顺序漂移或遗留副作用 |
| 改动标注、提示词、解析器、规则或策略 | 数据版本检查、评分器手算、离线 D/E 对照、验证集回归 | 非目标规则发生无法解释的变化、参考答案混入输入、版本未更新 |
| 候选冻结前 | 真实模型开发集检查、并发和预算试跑、独立复核 | 真实环境不可用、输入或成本无法核对时暂缓正式实验 |
| 正式实验结束 | 配对比较、失败清单、关键误判人工复核、off 回退演练 | 未能复现、遗漏失败、出现阻断问题或样本证据不足时不扩大替换 |

### 8.4 失败定位

1. 用 `experimentId / variant / caseId / repeat` 找计划行，核对 provider、源版本、输入和基准年份。先判断本次是没运行、执行错误、标签错误，还是报告错误。
2. 在返回的 `traceDir` 调用 `npm run cli -- trace "$TRACE_DIR"`，再用 `npm run cli -- trace "$TRACE_DIR" --step "$STEP_ID"`。这里将 TRACE_DIR 设为单次运行目录，STEP_ID 取时间线显示的编号。
3. 若整图成功而业务有误，按实际模型输入、原始输出、解析结果、证据、十项集合、聚合、路由、文件依次比较。若整图失败，优先找最内层的失败步骤及其父步骤。
4. 复制最小可公开样本和确定的响应到测试夹具。先证明修复前能触发，再验证修复后同样输入的结果。需要调整标注或规则定义时提高版本号，不能在看过正式结果后直接改答案重算同一轮。
5. 对每个失败登记用例 ID、首个差异、影响范围、修复批次和复测结果。对预算耗尽或设施异常保留原运行，不将其从计划分母中删掉。

### 8.5 每批交付记录

```md
## 批次与版本
- 任务编号、变更文件、源版本、依赖版本
- 输入与策略版本、模型参数、运行环境

## 验证结果
- 修改前的最小复现和实际结果
- 修改后的期望、实际结果和用例编号
- 已执行命令、通过数、失败数、跳过数和原因
- 计划数、有效数、错误数、用量和关键差异
- 证据位置、未测范围、剩余风险

## 结论
- 是否满足本批验收，哪些后续任务可以开始
- 需要回退的条件、恢复方式和最近一次回退结果
```
