# graph-agent 框架说明

搭积木式的本地 Node agent 框架。五类节点全部封装成 class、统一实现 `execute(input, ctx)`；
工具类丢进固定文件夹即被扫描成可寻址节点；YAML 负责把节点编排成一张大图；
编排层（Orchestrator）把"扫描位置 + 入口节点 + 默认模型路由"收敛成一份业务配置，
业务代码两行拉起一次完整运行。

既可以脱离 dsh 独立跑（CLI / 编程 API），也作为 out-of-tree 插件挂进
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，复用其 Cordis 容器与
`dsh-tools` 工具管线（第三方 npm 包形式）。

---

## 目录

1. [总览与设计原则](#1-总览与设计原则)
2. [快速开始](#2-快速开始)
3. [核心概念（引擎层）](#3-核心概念引擎层)
4. [编排方式 A：单文件 YAML 图](#4-编排方式-a单文件-yaml-图)
5. [编排方式 B：编排层与业务配置](#5-编排方式-b编排层与业务配置)
6. [Orchestrator 编程 API](#6-orchestrator-编程-api)
7. [loan_approval 示例走读](#7-loan_approval-示例走读)
8. [写一个工具节点](#8-写一个工具节点)
9. [LLM provider seam](#9-llm-provider-seam)
10. [挂进 DeepSeek Harness](#10-挂进-deepseek-harness)
11. [CLI 参考](#11-cli-参考)
12. [测试策略](#12-测试策略)
13. [项目结构](#13-项目结构)

---

## 1. 总览与设计原则

```
业务代码                编排层（Orchestrator）           引擎层
──────────            ─────────────────────           ──────────────────────────────
Orchestrator          business/<name>/                NodeRegistry（type → factory，
  .fromBusinessConfig   orchestrator.yaml               注册即 effect，返回 disposer）
  .execute(name, in)    nodes/*.yaml（编排节点）        sequence/parallel/switch/react
                       tools/*.ts（工具类，扫描）        │
                            │  parse + scan + expand    ▼
                            └──────────────────►  Graph.run(input, ctx)
                                                  ctx = { state 黑板, llm seam,
                                                          tools, signal, config, log }
                                                       │
                          ┌────────────────────────────┼───────────────────────────┐
                          ▼                            ▼                           ▼
                    确定性部分（代码）           不确定部分（模型）           LLM provider seam
                    sequence/parallel/switch    react：tool-calling 循环     openai-compatible（DeepSeek /
                    条件语言、fan-out、路由      工具经同一 registry 执行     oMLX / 任意 /v1 服务）+ mock
```

五条设计原则（借鉴 DeepSeek Harness）：

| 原则 | 含义 |
|---|---|
| **失败是值，不是异常** | 节点返回 `{ ok, value, error }` 信封，`{ ok: false, error }` 逐层向上传染；工具错误变成 react 节点里模型可恢复的 error 消息。只有编程错误（未知类型、坏 YAML）才 throw。 |
| **注册即 effect** | `registry.register()` 返回 disposer，删除注册是一等公民，不是生命周期意外。 |
| **取消贯穿** | `AbortSignal` 放进 ctx，节点在每段工作之间检查（`throwIfAborted`）。 |
| **确定性与不确定性显式分界** | switch 的 `when`（确定性条件）与 `whenLlm`（模型判断）并列；今天让模型判断的，稳定后就能改写成确定性条件——progressive crystallization。 |
| **叶子是代码，YAML 只编排** | ToolNode 是 class，丢进文件夹即被扫描、按名字直接引用，**不需要 YAML 包装**；YAML 只描述节点之间的组合（sequence/parallel/switch/react）。 |

---

## 2. 快速开始

环境：Node ≥ 22（独立运行）；挂进 dsh 需要 Node ≥ 24.22.3。

```sh
npm install
npm test                        # 离线测试（mock provider，无需任何 API key）
npm run demo -- --llm mock      # 离线跑通 graphs/demo.yaml
npm run demo -- --llm omlx      # 用本地 oMLX（Qwen4）真实运行
npm run example:approval -- --company-index 0 --llm mock   # 跑通 loan_approval 业务配置
npm run cli -- list-tools       # 查看扫描到的工具节点
npm run cli -- list-businesses  # 查看可用业务配置
npm run cli -- validate graphs/demo.yaml   # 只组装不执行，校验 YAML
```

### LLM provider 选择

`--llm` / 配置 `llmProvider` / `OrchestratorOptions.llm`：

| kind | 说明 |
|---|---|
| `auto`（默认） | 依次探测：`LLM_PROVIDER` 环境变量 → 有 `DEEPSEEK_API_KEY` 用 deepseek → 本地 oMLX 配置文件存在用 omlx → 否则 mock（离线安全） |
| `deepseek` | DeepSeek API（需 `DEEPSEEK_API_KEY`），默认模型 `deepseek-chat` |
| `omlx` | 本地 oMLX：`http://127.0.0.1:8000/v1`，模型 `Qwen4-35B-A3B-oQ4e-mtp`，key 自动读 `~/.omlx/settings.json` |
| `openai` | 任意 OpenAI 兼容端点，配 `--base-url` / `--model` / `--api-key`（或 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`） |
| `mock` | 确定性脚本响应，离线测试与演示用 |

---

## 3. 核心概念（引擎层）

### 3.1 节点契约：GraphNode

每个积木——内置组合节点和用户写的工具节点——都是 `GraphNode` 的子类，实现同一个方法：

```ts
abstract execute(input: unknown, ctx: GraphContext): Promise<NodeResult>
```

这是全部契约：assembler、scanner、runner 只调用它。子类用 `this.pass(value)` /
`this.fail(error)` 构造结果；预期失败**不要 throw**，返回 `{ ok: false, error }`。
组合节点会把孩子的意外 throw 收容成失败结果，一个坏孩子不会炸掉整次运行。

#### 追踪格式和异常处理

引擎通过 `_execute(input, ctx)` 调用节点。基类在执行前保存输入和共享黑板 `ctx.state` 的快照，
在执行后保存结果。节点抛出异常时，基类先记录失败，再继续抛出。自定义组合节点应通过
`child._execute(input, ctx)` 调用子节点，直接调用 `execute` 会跳过该节点的追踪。

| 运行结果 | 记录内容 | 顺序 |
|---|---|---|
| `events` | 整次运行、节点、模型请求、工具请求、路由判断的起止事件 | `seq` 递增，体现并发交错 |
| `trace` | 每次节点执行的输入、上下文、输出、起止时间和耗时 | 节点完成顺序 |
| `llmTrace` | 模型调用的消息、工具声明、参数、响应或错误、上下文，提供方可用时还含模型名和用量 | 请求完成顺序 |

每条事件用 `runId` 关联运行，用 `stepId` 配对同一次调用的 `start` 和 `end`，用
`parentStepId` 找到调用者。只有根运行没有父步骤。并行任务共享黑板，每条分支独立传递父步骤。
同名调用和同毫秒调用各自分配编号。结束事件含 `ok` 和 `durationMs`，失败时附带错误，
取消时可见 `aborted`。步骤表中 `open` 表示还没有读到结束事件。

- `node` 的 `nodeName` 代表实例名。工具引用还会保留注册名 `toolName`。
  `ToolNode` 记录静态参数与运行输入合并后的对象，重名字段以运行输入为准。
- `llm` 记录 `callKind`、`callIndex`、`provider`。ReAct 的 `tool-call` 使用同一父步骤和
  `callIndex` 关联这轮请求，`toolCallId` 对应模型返回的调用编号。未知工具或参数错误也会记录，
  即使模型随后恢复。实际执行的工具节点是 `tool-call` 的子步骤。
- `decision` 记录实际检查的条件、目标、匹配结果和未命中原因。分支编号从 1 起算。
  `whenLlm` 下有独立的模型调用。默认分支和无匹配直通分别记作 `default` 和 `none`。
  条件计算成功时 `ok` 为真，是否命中看 `value.matched`。

```ts
const result = await graph.run(input, {
  llm, tools,
  traceDir: './output/traces',
  onTraceEvent(event) {
    if (event.phase === 'end' && !event.ok) {
      console.error(event.runId, event.stepId, event.error)
    }
  },
})
```

`onTraceEvent` 同步接收事件副本，根节点异常或取消导致调用抛出时也能观察到结束事件。
内置模型节点统一通过 `traceLlmCall` 调用 provider。自定义节点可从包入口导入该函数记录内部请求。

指定 `traceDir` 后，使用返回的 `result.traceDir` 定位实际目录。重复指定同一 `runId`
时会为新目录添加后缀，避免两次运行混写。

```text
<traceDir>/<runId>/
  events.jsonl                         全部事件，每行一条
  trace.jsonl                          节点快照，seq 单独按节点完成顺序编号
  <nodeName>_<timestamp>/              每次节点执行一个目录
  <nodeName>_llm-<kind>-<index>_<timestamp>/
    input.json                         节点输入或模型请求
    context.json                       调用前的共享黑板快照
    output.json                        { ok, value?, error? }
    meta.json                          调用身份、父步骤、时间与耗时
```

节点和模型目录内都使用上面四个 JSON 文件。开始事件的 `folder` 直接指向快照目录。
写入按事件顺序排队，运行返回或抛出前等待写入完成。目录不可写时保留内存追踪并记录警告。
进程被强制终止时，尚未写完的记录可能丢失。查看命令会提示并跳过最后一条未写完的 JSON，
已损坏或缺少的快照会在详情中标为 `unreadable` 或 `missing`。

**数据保留**　默认关闭磁盘追踪。快照和 `--json` 输出可能含有完整提示词、模型回复和业务数据，
请限制访问并按需清理。模型连接配置中的 API key 和 `AbortSignal` 不作为调用参数保存，
输入、输出和错误文本中自行携带的敏感信息不会自动脱敏。

### 3.2 结果信封：NodeResult

```ts
interface NodeResult {
  ok: boolean        // true = 达成契约；false 携带 error
  value?: unknown    // 节点输出，形状由节点类型决定（见 3.4）
  error?: string     // 恰在 ok 为 false 时存在
}
```

### 3.3 运行上下文：GraphContext 与状态黑板

```ts
interface GraphContext {
  readonly runId: string            // 本次运行的唯一 id，日志关联用
  readonly signal?: AbortSignal     // 调用方取消信号
  readonly state: Record<string, unknown>  // 共享黑板（所有节点同一棵树）
  readonly trace?: NodeExecutionRecord[]   // 执行轨迹：每个节点 _execute 一条记录
  readonly llmTrace?: LlmCallRecord[]     // 每次模型请求的快照
  readonly step?: StepStart               // 本分支当前步骤
  readonly traceDir?: string        // 每节点 JSON 落盘的根目录；缺席=仅内存轨迹
  readonly input: unknown           // 本次运行的原始输入（payload）
  readonly config: Record<string, unknown> // 图级配置（YAML config + 运行覆盖）
  llm?: LLMProvider                 // 模型 seam；未挂 provider 时缺席
  tools?: NodeRegistry               // 扫描所得工具注册表
  log(message: string): void         // 结构化日志 sink
}
```

**状态黑板**是数据流的核心：每个节点把自己的 `{ ok, value, error }` 记到
`ctx.state[节点名]` 下；后续节点的 `when` 条件、下游节点都从黑板取。
节点名因此是图的公共契约——条件语言和聚合工具都按名字读黑板。

另外两个常用通道：

- `ctx.input`：**原始运行 payload** 永远可达（sequence 的线程化会丢字段，payload 不会）。
  需要 `output_dir` 这类环境参数的工具从这里读。
- `ctx.config`：图级配置（`orchestrator.yaml` 的 `config:` 块 + `execute` 的 `config` 覆盖）。

### 3.4 五类内置节点

| 类型 | 角色 | 输入 → 输出 |
|---|---|---|
| `sequence` | 确定性脊柱 | 顺序执行孩子，上一个的输出串给下一个（fail-fast）。输出 `{ value, outputs }`：最后一个孩子的值 + 全部孩子的值列表 |
| `parallel` | 有界 fan-out | 所有孩子收到**同一输入**，并发执行（`config.maxConcurrency`，默认 5；`config.failFast` 默认 true）。输出 `{ results, values }`，按孩子顺序收集 |
| `switch` | 条件路由 | 按分支顺序评估，第一个命中者执行（否则 `default`）。输出 `{ matched, executed, value, usedDefault? }`：`matched` = 命中的分支节点名（default/无命中为 null），`executed` = **实际执行的节点名**（下游聚合据此定位状态记录），`usedDefault: true` 标记走了 default |
| `react` | 模型驱动叶子 | 有界 tool-calling 循环（ReAct）：把扫描到的工具 schema 递给模型，执行模型请求的调用（经同一 registry），结果回喂，直到最终文本或步数上限（`config.maxSteps`，默认 8）。输出 `{ content, steps, traces }` |
| `tool` | 叶子（代码） | 用户写的 ToolNode 子类；YAML 里 `type: tool, tool: <名字>` 引用，或编排层直接按名字引用。输出由工具自己决定 |

switch 的两种条件并列——这就是 crystallization 的缩影：

```yaml
branches:
  - when: "score-risk.value.band == high"   # 确定性：点路径真值 / == / !=（JSON 字面量）
    ...
  - whenLlm: "结果是否令人满意？"            # 不确定：交给模型 yes/no
    ...
```

今天用 `whenLlm` 让模型判断的，判断模式稳定后就能改写成 `when` 确定性条件。

### 3.5 注册表 NodeRegistry 与文件夹扫描

`NodeRegistry` 是 name → factory 的映射，内置组合类型和扫描所得工具类都注册在这里，
assembler 的每个 `type:` 都经它解析。`register()` 返回 disposer（注册即 effect）。

**扫描**是"固定文件夹"那一半：往工具文件夹放一个 `GraphNode` 子类（通常 extends
`ToolNode`），无需任何注册代码，重启即被动态 import 并按 `static toolName`（缺省用
文件名 kebab-case）注册。扫描逐文件收容失败：一个坏工具不会阻塞其余，失败进
`ScanReport`。

扫描器用品牌符号（`Symbol.for('graph-agent.GraphNode')`）而不是 `instanceof` 识别节点——
针对 `src/` 编译的工具文件和从 `lib/` 加载的引擎是不同模块实例，`instanceof` 会失效，
但继承的静态成员不会。

### 3.6 条件语言（when）

刻意微小、无 eval。支持：

- `path` —— 解析点路径，测真值
- `path == value` / `path != value` —— 与 JSON 字面量比较（`true` / `false` / `null` /
  数字 / `"字符串"`；非 JSON 右操作数按字符串字面量处理）

路径解析于 `{ state, input }`：首段可以是显式的 `state.` / `input.`，否则在 `state` 内解析。
更 expressive 的逻辑属于 react 节点（问模型）或专门的工具，不属于这门语言。

---

## 4. 编排方式 A：单文件 YAML 图

轻量场景：一张图一个文件（`graphs/*.yaml`），适合 demo 与独立 CLI 运行。

```yaml
name: my-graph
config: { anyGraphLevelValue: 1 }        # 进 ctx.config
root:
  type: sequence                          # sequence | parallel | switch | react | tool
  name: pipeline                          # 缺省自动命名（type+序号）；state 黑板的键
  children:                               # sequence 顺序执行、输出串给下一个；parallel 有界并发
    - type: tool
      tool: current-time                  # 引用扫描所得工具；config 为其静态参数
      name: now
    - type: react
      name: planner
      config:
        system: "系统提示词"
        tools: [echo, current-time]       # 允许模型看到的工具（缺省全部）
        maxSteps: 4                       # tool-calling 循环上限
    - type: parallel
      config: { maxConcurrency: 2, failFast: true }
      children: [ ... ]
    - type: switch
      branches:
        - when: "planner.ok == true"      # 确定性条件
          node: { ... }
        - whenLlm: "结果是否令人满意？"    # 不确定条件
          node: { ... }
      default: { ... }                    # 无分支命中时
```

节点把 `{ ok, value, error }` 记到 `ctx.state[节点名]`；后续节点的 `when` 条件、
下游输入都从黑板取。

---

## 5. 编排方式 B：编排层与业务配置

业务场景的推荐形态：**一个业务一份配置，节点定义按文件拆分，工具叶子纯代码**。

### 5.1 目录约定

```
business/<name>/
  orchestrator.yaml    # 扫描位置、入口节点、默认模型路由、图级配置
  nodes/               # 每个 YAML 文件定义一个【编排】节点（sequence/parallel/switch/react）
  tools/               # ToolNode 类；按名字直接引用，永远不需要 YAML 包装
```

`<name>` 即业务配置名（如 `loan_approval`）。查找顺序：显式 `businessDir` 选项 →
环境变量 `GRAPH_AGENT_BUSINESS_DIR` → 包根目录 `business/`。

### 5.2 orchestrator.yaml

```yaml
name: loan_approval          # 图名；缺省用文件名
toolsDir:                    # 工具类文件夹；相对路径相对本文件解析。支持多个：
  - ./tools                  #   业务专属工具
  - ../../tools              #   共享示例工具（echo / current-time / …）
nodesDir: ./nodes            # 节点定义文件夹
entry: approval-pipeline     # 入口节点定义名 = 图根
llm: auto                    # 默认 provider kind（运行时可覆盖）
model: ""                    # 可选：默认模型路由覆盖
config:                      # 图级配置，进每次运行的 ctx.config
  output_filename: loan-approval
```

### 5.3 nodes/ 只放编排节点

**叶子 ToolNode 是代码，不是 YAML。** 一个工具类放进 `tools/` 即被扫描、即按名字可引用；
`nodes/` 里只写需要编排语义的节点（组合结构、条件路由、react 的模型配置）：

```yaml
# nodes/approval-pipeline.yaml —— 入口：确定性脊柱
name: approval-pipeline
type: sequence
children:
  - load-application      # 扫描所得工具，直接按名字引用（无 YAML 包装）
  - evidence              # 另一个节点定义（parallel）
  - credit-analyst        # 另一个节点定义（react）
  - risk-gate             # 另一个节点定义（switch）
  - write-decision        # 扫描所得工具
```

```yaml
# nodes/risk-gate.yaml —— 同一个工具类引用三次：不同实例名 + 各自 config
name: risk-gate
type: switch
branches:
  - when: 'document-check.value.complete == false'
    ref: stamp-decision
    name: review-flow
    config: { decision: review, label: 'Needs manual review — documents incomplete' }
  - when: 'risk-score.value.band == "high"'
    ref: stamp-decision
    name: reject-flow
    config: { decision: reject, label: 'Rejected — high risk band' }
default:
  ref: stamp-decision
  name: review-default
  config: { decision: review, label: 'Needs manual review — medium risk band' }
```

### 5.4 引用解析与展开

引用行（children 的元素、switch 的 branches/default）两种写法：

- 裸名字：`- load-application`
- 对象：`{ ref: stamp-decision, name: approve-flow, config: { … } }`
  —— `name` 重命名实例（黑板键），`config` 覆盖/提供静态参数

解析顺序：**节点定义优先，其次扫描所得工具**（内置类型 sequence/parallel/switch/react
不参与工具回退，引用永远不会静默内联引擎类型）。展开时做两件事：

- **环检测**：引用链成环（a → b → a）直接报错，报出完整链；
- **重名检测**：同一实例名在一张图里出现两次即报错，提示用 `name:` 区分。

展开产物是一棵纯 spec 树，交给既有 assembler 原样构建——编排层不改动引擎。

定义引用也可带 `config`：按 key 覆盖定义自身的 `config`（实例级参数化，一个定义多处复用）。

### 5.5 与单文件图的关系

两种形态共用同一引擎：单文件图适合快速实验与 demo；业务配置适合多节点复用、
按文件评审变更（一个节点一个 YAML，diff 清晰）、以及编程式调用（第 6 节）。

---

## 6. Orchestrator 编程 API

业务代码的标准入口——加载一次，运行任意多次：

```ts
import { Orchestrator } from 'graph-agent'

async function runApproval(dataFile: string, companyIndex: number, outputDir: string) {
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
    externalLogDir: outputDir,
  })
  return await orchestrator.execute('loan_approval', {
    data_file: resolve(dataFile),
    company_index: companyIndex,
    output_dir: resolve(outputDir),
  })
}
```

对应的 Python 参考用法（语义一一对应）：

```python
async def run_approval(data_file: str, company_index: int, output_dir: str) -> dict:
    orchestrator = await Orchestrator.from_business_config('loan_approval', external_log_dir=output_dir)
    return await orchestrator.execute('loan_approval', {
        "data_file": os.path.abspath(data_file),
        "company_index": company_index,
        "output_dir": os.path.abspath(output_dir),
    })
```

仓库内可直接运行的版本：`examples/loan-approval/run-approval.ts`（`npm run example:approval`）。

### 6.1 工厂方法

| 方法 | 说明 |
|---|---|
| `Orchestrator.fromBusinessConfig(name, options?)` | 加载 `<businessDir>/<name>/orchestrator.yaml`。名字不存在时报错并列出可用业务配置 |
| `Orchestrator.fromFile(file, options?)` | 直接加载任意 orchestrator YAML，绕过业务目录约定；`name` 取 `spec.name` 或文件名 |

### 6.2 加载选项（OrchestratorOptions）

| 选项 | 说明 |
|---|---|
| `businessDir` | 业务配置根目录；缺省 `$GRAPH_AGENT_BUSINESS_DIR` → `<package>/business` |
| `externalLogDir` | 外部日志目录：每次运行写一个日志文件（见 6.4），目录按需创建 |
| `traceDir` | 每节点 JSON 落盘根目录：`<traceDir>/<runId>/<节点名>_<时间戳>/`（见 3.1），按需创建 |
| `llm` | provider kind 字符串（`mock`/`deepseek`/`omlx`/`openai`/`auto`）**或**现成的 `LLMProvider` 实例 |
| `model` / `baseUrl` / `apiKey` | 模型路由与 openai kind 的端点覆盖 |

kind 字符串在加载时即校验（写错立刻报错）；provider 实例在每次运行时创建
（`mock` 的脚本队列因此每次运行独立）。实例形式适合注入脚本化 mock 做测试。

### 6.3 execute(name, input, runOptions?)

- `name` 必须等于加载时的业务名——防止误跑错图的守卫，不匹配直接 throw。
- `input` 是交给图根节点的运行 payload（loan_approval 即 `{ data_file, company_index, output_dir }`）。
- 预期的图级失败返回 `{ ok: false, error }`。取消和未被收容的异常会继续抛出。

运行选项（OrchestratorRunOptions）：

| 选项 | 说明 |
|---|---|
| `signal` | `AbortSignal`，贯穿节点间隙 |
| `config` | 覆盖图级配置的键值 |
| `provider` | 仅本次运行使用的 `LLMProvider` 实例（优先级最高） |
| `onTraceEvent` | 按顺序接收每个步骤的开始和结束事件副本 |
| `log` | 额外日志 sink（与捕获日志、外部日志文件并行） |

### 6.4 返回形状（OrchestratorRunResult）

```ts
interface OrchestratorRunResult extends GraphRunResult {   // ok / value / error / state / trace / llmTrace / events / logs / runId / traceDir?
  business: string          // 业务配置名
  orchestratorFile: string  // 图由哪个文件组装而来
  logFile?: string          // externalLogDir 启用时的本次日志文件路径
}
```

`trace` 是 `GraphNode._execute` 为每个节点记录的执行轨迹（`{ nodeType, nodeName, input, output, context }`，
按完成顺序；`context` 是调用当时的共享黑板快照），用于观测与调试；`state` 仍是条件与
下游读取的数据流黑板。启用 `traceDir` 时每条轨迹同时落盘为
`<traceDir>/<runId>/<节点名>_<时间戳>/{input,output,context,meta}.json`（见 3.1），
结果的 `traceDir` 字段即本次运行的落盘目录。

**外部日志文件**：`<externalLogDir>/<business>-<runId>.log`，含头部（business/runId/
orchestrator 路径/启动时间）、逐行 `[ISO 时间] 消息`、启用追踪时的运行目录和尾部 `# status: ok|failed|aborted`。
日志写入逐行追加、失败收容——日志目录不可写永远不会拖垮一次本来正常的运行
（会在 `logs` 里留一条说明）。

### 6.5 辅助 API

- `listBusinesses(businessDir?)` —— 列出业务配置（名字/文件/entry/llm，坏文件带 `error`）
- `loadOrchestrator(file)` —— 只要组装产物（graph/registry/defs/scanReports），不要 Orchestrator 封装
- `buildFromDefinitions(registry, defs, entry, meta?)` —— 从已有注册表与定义图构建

---

## 7. loan_approval 示例走读

完整的业务配置示例：一个贷款审批流，五类节点全部用到，离线可跑（mock provider），
接真模型即变成 LLM 辅助审批。

```
business/loan_approval/
  orchestrator.yaml
  nodes/
    approval-pipeline.yaml   # sequence（入口）
    evidence.yaml            # parallel（有界 fan-out）
    credit-analyst.yaml      # react（模型评估）
    risk-gate.yaml           # switch（黑板条件路由）
  tools/                     # 纯代码叶子，无 YAML
    load-application.ts      # 读数据文件，按 company_index 取记录
    risk-score.ts            # 确定性风险打分（0-100，band low/medium/high）
    document-check.ts        # 必填字段与文档列表完整性
    stamp-decision.ts        # 决策盖章（一个类被引用三次，各自 config）
    write-decision.ts        # 聚合黑板 → 决策工件落盘
examples/loan-approval/
  sample-data.json           # 4 条申请记录，覆盖全部 4 条路由路径
  run-approval.ts            # 编程入口（= 第 6 节示例）
```

### 数据流

```
run payload { data_file, company_index, output_dir }
        │
        ▼
approval-pipeline（sequence）
  1. load-application（tool）     读数据文件 → 输出选中记录（裸 record 线程化下去）
  2. evidence（parallel ×2）      两个工具收到同一输入（record）：
                                  risk-score → { score, band, factors }
                                  document-check → { complete, missing }
  3. credit-analyst（react）      模型读证据 → 一句话评估（advisory，记入黑板）
  4. risk-gate（switch）          确定性路由（条件读黑板）：
        ├─ 文档不完整        → review-flow    （stamp-decision: review）
        ├─ band == high      → reject-flow    （stamp-decision: reject）
        ├─ band == low       → approve-flow   （stamp-decision: approve）
        └─ default（medium） → review-default （stamp-decision: review）
  5. write-decision（tool）       聚合黑板（record/risk/documents/notes/stamp）
                                  + ctx.input 的 output_dir → 落盘决策工件
```

四条路由路径（sample-data.json 的 4 条记录各命中一条）：

| company_index | 记录 | 路径 | decision |
|---|---|---|---|
| 0 | Acme Manufacturing（低风险） | band low → approve-flow | `approve` |
| 1 | Borealis Foods（中风险） | default → review-default | `review` |
| 2 | Cinder Logistics（高风险） | band high → reject-flow | `reject` |
| 3 | Delta Print（文档缺失） | 文档分支优先 → review-flow | `review` |

### 运行

```sh
npm run example:approval -- --company-index 0 --llm mock     # 离线
npm run example:approval -- --company-index 2 --llm omlx     # 本地真模型
npm run cli -- business-run loan_approval --llm mock \
  --input '{"data_file":"'"$PWD"'/examples/loan-approval/sample-data.json","company_index":0,"output_dir":"'"$PWD"'/output/loan-approval"}'
```

产出（`output/loan-approval/` 下，即示例默认的 `--output-dir`）：

- `loan-approval-<index>.json` —— 决策工件：decision/label/record/risk/documents/analyst_notes/decided_at
- `loan_approval-<runId>.log` —— 外部运行日志（externalLogDir = output_dir）

### 示例里值得模仿的三个模式

1. **叶子工具按名字直接引用**——`load-application`、`write-decision` 没有任何 YAML 包装；
2. **一个工具类多处复用**——`stamp-decision` 被 risk-gate 引用三次，实例名与 config 各异；
3. **聚合工具读黑板**——`write-decision` 从 `ctx.state` 按节点名取各阶段结果，
   从 `ctx.input` 取原始 payload 的 `output_dir`；switch 输出的 `executed` 字段
   让它对分支/default 两条路径都能定位到实际盖章的节点。

---

## 8. 写一个工具节点

往 `tools/` 放一个 class 即可，无需注册代码、无需 YAML：

```ts
// tools/my-tool.ts
import { ToolNode } from '../src/nodes/tool.ts'

export class MyTool extends ToolNode {
  static override toolName = 'my-tool'            // 缺省用文件名 kebab-case
  static override toolSchema = {                   // 面向模型的声明；缺省则仅编排可用（不给模型）
    description: 'What this tool does.',
    parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
  }
  override async execute(input, ctx) {
    const args = this.mergedArgs(input)            // YAML/引用行 config 与运行时输入合并
    return this.pass({ echoed: args.x })           // 或 this.fail('原因')
  }
}
```

重启（重新扫描）即生效：单文件图里 `type: tool, tool: my-tool` 可引用；
编排层里直接写 `- my-tool`；react 节点的模型也能看到它的 schema（有 `toolSchema` 时）。

要点：

- **`mergedArgs`**：静态 config（引用行/`config:` 块）与运行时输入合并；输入是对象时按 key
  覆盖，标量输入放进 `input` 键。
- **`ctx.state[节点名]`**：读上游节点的记录（黑板模式）；**`ctx.input`**：读原始运行 payload。
- **`ctx.config`**：图级配置。
- 预期失败返回 `this.fail(...)`——react 节点会把它变成模型可恢复的 error 消息；
  不要 throw（throw 会被组合节点收容，但语义上 fail 更干净）。
- 不给 `toolSchema` = 纯编排叶子（如 `stamp-decision`），模型永远看不到它。

---

## 9. LLM provider seam

一个接口，多个实现。react 节点只跟接口说话，换 provider 是配置不是代码：

```ts
interface LLMProvider {
  readonly name: string
  complete(messages, tools?, options?): Promise<LLMResponse>   // 单次、不重试
}
```

- `OpenAICompatibleProvider`：一个 `/v1/chat/completions` 客户端服务所有 OpenAI 协议后端
  （DeepSeek API、本地 oMLX、vLLM、LM Studio）。构造参数 → 环境变量 → 预设三级回退。
- `MockProvider`：脚本化响应，离线测试与演示；记录收到的每次对话与工具声明，供断言。

实现约定：**单次尝试**——重试与策略属于 seam 之上，不属于 provider 内部。

`auto` 选择顺序：`LLM_PROVIDER` 环境变量 → `DEEPSEEK_API_KEY` → oMLX 本地配置 → `mock`。

---

## 10. 挂进 DeepSeek Harness

本包复用 dsh 框架为第三方依赖：`@deepseek-ai/cordis`（插件容器）、
`@deepseek-ai/dsh-tools`（`defineTool` → run_graph/list_graphs 进入 dsh 的工具管线，
审批/沙箱/日志全部免费获得）、`@deepseek-ai/schemastery`（Config schema）。
`cordis.patch.yml` 声明 bundle 插入行。

```sh
npm run build
dsh plugin --profile headless add link:/absolute/path/to/graph-agent
# 会话里模型即可调用 run_graph / list_graphs
```

插件配置（`cordis.patch.yml` 的 `config` 行）：`graphsDir` / `toolsDir`（相对路径解析到
包根）、`defaultGraph`、`llmProvider`、`model` 和可选的 `traceDir`。
`run_graph` 返回 `stepCount`（含运行本身）和已启用的追踪目录。插件挂载的是引擎层的图；编排层
（Orchestrator/业务配置）目前面向独立运行与编程调用，dsh 侧经 `run_graph` 走单文件图。

---

## 11. CLI 参考

```sh
npm run cli -- run <graph.yaml|name> [task] [--llm kind] [--model m] [--base-url u] [--api-key k] [--trace-dir d] [--json]
npm run cli -- trace <run-dir> [--step N] [--json]
npm run cli -- validate <graph.yaml>
npm run cli -- list-tools [--tools-dir d]
npm run cli -- list-businesses [--business-dir d]
npm run cli -- business-run <name> [--input <json>] [--llm kind] [--model m]
                       [--external-log-dir d] [--business-dir d] [--trace-dir d] [--json]
```

- `trace` 读取一次运行的目录，默认按开始顺序显示步骤，`--json` 打印原始事件数组。
  `--step N` 输出指定步骤详情，包含父子关系以及可用的输入、上下文和输出。旧版目录仅有
  `trace.jsonl` 时按节点完成顺序查看，`--step` 使用该文件的 `seq`。
- `run` / `validate`：单文件图（`graphs/` 目录约定，`--graphs-dir` 可改）。
- `business-run`：编排层入口，`--input` 是 JSON payload；`--external-log-dir` 启用外部日志。
- 退出码：`0` 成功，`1` 图级失败（`ok: false`），`2` 用法/加载错误。

---

## 12. 测试策略

**离线全量，无 API key**：所有常规测试走 `MockProvider`，覆盖引擎（core/nodes）、
组装（assembler）、e2e（demo.yaml）、插件（plugin.test）、编排层（orchestrator.test：
解析/定义加载/引用展开/环与重名/业务全路径/外部日志）。

```sh
npm test                    # 离线测试
RUN_LIVE=1 npm run test:live   # 本地 oMLX Qwen4 实测（需 oMLX 运行）
```

约定：测试断言黑板状态与日志行，而非仅断言"没抛错"；失败路径（未知引用、环、
重名、越界索引）与成功路径同等覆盖。

---

## 13. 项目结构

```
src/core/          node.ts（基类）registry.ts（注册表）scanner.ts（文件夹扫描）
                   assembler.ts（YAML→节点树）graph.ts（运行入口）expr.ts（条件语言）
                   types.ts（信封/上下文）orchestrator.ts（编排层 + Orchestrator 类）
src/nodes/         sequence / parallel / switch / react / tool（五个内置节点）
src/llm/           provider.ts（seam）openai.ts（DeepSeek/oMLX/任意兼容端点）mock.ts（离线脚本）
src/plugin/        cordis-plugin.ts（dsh 函数插件：name/inject/Config/apply）
src/cli.ts         独立 CLI（run / validate / list-tools / list-businesses / business-run）
tools/             共享工具文件夹（示例：current-time / echo / text-stats）
graphs/            单文件 YAML 图（demo.yaml 完整走一遍五类节点）
business/          业务配置（loan_approval：orchestrator.yaml + nodes/ + tools/）
examples/          可运行示例（loan-approval：编程入口 + 样例数据）
tests/             离线测试 + live-omlx 实测（RUN_LIVE=1）
docs/              本文档（framework.md）
cordis.patch.yml   dsh bundle 插入行
```
