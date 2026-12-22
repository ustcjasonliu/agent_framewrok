# graph-agent

搭积木式的本地 Node agent 框架：五类节点（react / switch / sequence / parallel / tool）全部封装成 class、统一实现 `execute(input, ctx)`；工具类丢进固定文件夹即被扫描成可寻址节点；YAML 把节点组装成一张大图。既可以脱离 dsh 独立跑（CLI / 编程 API），也作为 out-of-tree 插件挂进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，复用其 Cordis 容器与 `dsh-tools` 工具管线（第三方 npm 包形式）。

在此之上还有一层**编排层（Orchestrator）**：一份 `business/<name>/orchestrator.yaml` 收敛扫描位置、入口节点与默认模型路由；节点定义按文件拆分、只负责编排（叶子 ToolNode 是代码，按名字直接引用，无需 YAML）；业务代码 `Orchestrator.fromBusinessConfig(name)` + `execute(name, input)` 两行拉起一次完整运行（含外部日志目录）。完整框架说明见 **[docs/framework.md](docs/framework.md)**。

```
YAML 大图                 扫描文件夹
graphs/demo.yaml          tools/*.ts (class extends ToolNode)
      │  parse + assemble        │  scanToolFolder → 动态 import
      ▼                          ▼
┌─────────────────── NodeRegistry（type → factory，注册即 effect，返回 disposer）───────────────────┐
│  sequence   parallel   switch   react   ← 内置组合节点          current-time / echo / …（扫描所得） │
└──────────────────────────────────────┬──────────────────────────────────────────────┘
                                       ▼
                              Graph.run(input, ctx)
                     ctx = { state 黑板, llm seam, tools, signal, log }
                                       │
        ┌──────────────────────────────┼───────────────────────────────┐
        ▼                              ▼                               ▼
  确定性部分（代码）            不确定部分（模型）                LLM provider seam
  sequence/parallel/switch     react：tool-calling 循环      openai-compatible（DeepSeek API /
  条件语言、fan-out、路由        工具经同一 registry 执行        本地 oMLX / 任意 /v1 服务）+ mock
```

## 快速开始（独立运行，Node ≥ 22）

```sh
npm install
npm test                      # 离线测试（mock provider，无需任何 API key）
npm run demo -- --llm mock    # 离线跑通 graphs/demo.yaml
npm run demo -- --llm omlx    # 用本地 oMLX（Qwen4）真实运行
npm run example:approval -- --company-index 0 --llm mock   # 跑通 loan_approval 业务配置
npm run cli -- run graphs/demo.yaml "你的任务" --llm deepseek   # DeepSeek API（需 DEEPSEEK_API_KEY）
npm run cli -- list-tools     # 查看扫描到的工具节点
npm run cli -- list-businesses   # 查看可用业务配置
npm run cli -- validate graphs/demo.yaml   # 只组装不执行，校验 YAML
```

### 逐步追踪

在 `graph-agent/` 下运行 demo，终端会打印本次运行的目录和按开始顺序排列的步骤表。

```sh
npm run demo -- --llm mock --trace-dir ./output/traces
# 将下面的 <runId> 替换为本次运行的编号
npm run cli -- trace ./output/traces/<runId>
npm run cli -- trace ./output/traces/<runId> --step 5
```

在 demo 中，第 5 步是模型第一次请求，第 6 步是模型提出的 `echo` 调用，第 7 步是实际工具执行。
第 10 步记录了 `planner.ok == true` 的判断和选中的分支。用 `parent` 列向上查调用者，
用 `--step` 查看开始和结束事件、直接子步骤，以及节点或模型调用的输入、上下文与输出。
查看历史记录只读本地文件，工具和模型都不会重新运行。

- `run`、`business-run`、`example:approval` 和 `example:audit` 都支持 `--trace-dir`。
- `Graph.run` 和 `Orchestrator.execute` 返回 `events`、`trace` 和 `llmTrace`。传入 `onTraceEvent` 可在运行中接收事件。
- 默认只在内存中记录。指定目录后会保存完整提示词、业务数据和工具参数，请使用受控目录。详见 [追踪格式和异常处理](docs/framework.md#追踪格式和异常处理)。

### LLM provider 选择

`--llm` / 配置 `llmProvider`：`auto`（默认：有 `DEEPSEEK_API_KEY` 用 deepseek，否则探测本地 oMLX，再否则 mock）| `deepseek` | `omlx` | `openai`（配 `--base-url` / `--model` / `--api-key`）| `mock`。oMLX 的 key 自动从 `~/.omlx/settings.json` 读取，默认端点 `http://127.0.0.1:8000/v1`、模型 `Qwen4-35B-A3B-oQ4e-mtp`。

## 写一个工具节点（固定文件夹扫描）

往 `tools/` 放一个 class 即可，无需注册代码：

```ts
// tools/my-tool.ts
import { ToolNode } from '../src/nodes/tool.ts'

export class MyTool extends ToolNode {
  static override toolName = 'my-tool'            // 缺省用文件名 kebab-case
  static override toolSchema = {                   // 面向模型的声明；缺省则仅 YAML 可用
    description: 'What this tool does.',
    parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
  }
  override async execute(input, ctx) {
    const args = this.mergedArgs(input)            // YAML config 与运行时输入合并
    return this.pass({ echoed: args.x })           // 或 this.fail('原因')
  }
}
```

重启即生效：YAML 里 `type: tool, tool: my-tool` 可引用，react 节点的模型也能看到它的 schema。

## YAML 图语法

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
        - when: "planner.ok == true"      # 确定性条件：点路径真值 / == / !=（JSON 字面量）
          node: { ... }
        - whenLlm: "结果是否令人满意？"    # 不确定条件：交给模型 yes/no（结晶前夜）
          node: { ... }
      default: { ... }                    # 无分支命中时
```

**数据流**：每个节点把 `{ ok, value, error }` 记到 `ctx.state[节点名]`；后续节点的 `when` 条件、下游输入都从黑板取。sequence 把上一个孩子的输出作为下一个的输入；parallel 把所有孩子收到同一输入（fan-out），结果按孩子顺序收集。

**设计原则**（借鉴 DeepSeek Harness）：失败是值不是异常（`{ ok: false, error }` 逐层向上传染，工具错误变成模型可恢复的 error 消息）；注册即 effect（disposer 可逆）；取消贯穿（`AbortSignal` 在节点间隙检查）；确定性与不确定性显式分界——switch 的 `when` 与 `whenLlm` 并列，今天让模型判断的，稳定后就能改写成确定性条件（progressive crystallization）。

## 业务编排层（Orchestrator）

业务场景的推荐形态：一个业务一份配置，**YAML 只编排节点，叶子 ToolNode 是代码**：

```
business/loan_approval/
  orchestrator.yaml    # toolsDir（可多个）/ nodesDir / entry / llm / config
  nodes/               # 每个 YAML 定义一个编排节点（sequence/parallel/switch/react）
  tools/               # ToolNode 类，按名字直接引用——永远不需要 YAML 包装
```

```ts
import { Orchestrator } from 'graph-agent'

const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
  externalLogDir: outputDir,            // 每次运行写一个日志文件到这里
  traceDir: './output/traces',          // 可选，保存每一步的详细记录
})
const result = await orchestrator.execute('loan_approval', {
  data_file: '/abs/applications.json',
  company_index: 0,
  output_dir: '/abs/results',
})
// result: { ok, value, state, events, trace, llmTrace, logs, runId, business, orchestratorFile, logFile, traceDir }
```

引用行解析顺序：节点定义 → 扫描所得工具；支持 `{ ref, name?, config? }` 重命名与
参数覆盖；环与重名在展开期报错。`examples/loan-approval/` 是完整可跑的示例
（四条路由路径：approve / review×2 / reject），走读见 [docs/framework.md](docs/framework.md) 第 7 节。

```sh
npm run cli -- business-run loan_approval --llm mock \
  --input '{"data_file":"...","company_index":0,"output_dir":"..."}'
```

## 挂进 DeepSeek Harness（out-of-tree 插件）

本包复用 dsh 框架为第三方依赖：`@deepseek-ai/cordis`（插件容器）、`@deepseek-ai/dsh-tools`（`defineTool` → run_graph/list_graphs 进入 dsh 的工具管线，审批/沙箱/日志全部免费获得）、`@deepseek-ai/schemastery`（Config schema）。`cordis.patch.yml` 声明 bundle 插入行。

前提：dsh 运行时要求 Node ≥ 24.22.3（本机当前 22 需先升级，如 `brew install node@24`）；`dsh plugin` 安装需要 pnpm 在 PATH。

```sh
# 1. 构建
npm run build
# 2. 挂到某个 profile（以 headless 为例）
dsh plugin --profile headless add link:/absolute/path/to/graph-agent
# 3. 会话里模型即可调用 run_graph / list_graphs
```

插件配置（`cordis.patch.yml` 的 `config` 行）：`graphsDir` / `toolsDir`（相对路径解析到包根）、`defaultGraph`、`llmProvider`、`model`、`traceDir`（可选，默认关闭落盘）。

## 项目结构

```
src/core/       node.ts（基类）registry.ts（注册表）scanner.ts（文件夹扫描）
                assembler.ts（YAML→节点树）graph.ts（运行入口）expr.ts（条件语言）types.ts
                orchestrator.ts（编排层：业务配置加载/引用展开 + Orchestrator 类）
src/nodes/      sequence / parallel / switch / react / tool（五个内置节点）
src/llm/        provider.ts（seam）openai.ts（DeepSeek/oMLX/任意兼容端点）mock.ts（离线脚本）
src/plugin/     cordis-plugin.ts（dsh 函数插件：name/inject/Config/apply）
src/cli.ts      独立 CLI（run / trace / validate / list-tools / list-businesses / business-run）
tools/          共享工具文件夹（示例：current-time / echo / text-stats）
graphs/         单文件 YAML 图（demo.yaml 完整走一遍五类节点）
business/       业务配置（loan_approval：orchestrator.yaml + nodes/ + tools/）
examples/       可运行示例（loan-approval：编程入口 + 样例数据）
docs/           framework.md（完整框架说明）
tests/          离线测试 + live-omlx 实测（RUN_LIVE=1）
cordis.patch.yml  dsh bundle 插入行
```

## 测试

```sh
npm test            # 离线全量（core/nodes/assembler/e2e/plugin/orchestrator）
RUN_LIVE=1 npm run test:live   # 本地 oMLX Qwen4 实测（需 oMLX 运行）
```