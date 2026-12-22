# agent_framewrok

Agent 框架实验场：自研搭积木式 graph agent，加上两个上游框架的 submodule 追踪。

## 目录结构

```
graph-agent/            自研：搭积木式 graph agent
                        （react/switch/sequence/parallel/tool 五类节点 class，
                         固定文件夹扫描 + YAML 组装；业务编排层 Orchestrator：
                         business/<name>/ 配置 + 编程 API + 外部日志；
                         独立 CLI 运行，也可作为 out-of-tree 插件挂进 DeepSeek Harness）
third_party/
  claude-code/          submodule → github.com/ustcjasonliu/claude-code（Claude Code 文档/插件仓库）
  deepseek-harness/     submodule → github.com/ustcjasonliu/deepseek-harness（DeepSeek Harness 源码，
                        graph-agent 复用的 Cordis/dsh-tools 框架参考与挂载目标）
```

## 克隆与初始化

```sh
git clone --recurse-submodules https://github.com/ustcjasonliu/agent_framewrok.git
# 已克隆过但 submodule 为空：
git submodule update --init --recursive
```

submodule 使用 SSH 地址（`git@github.com:ustcjasonliu/...`），需要本机配置 GitHub SSH key。

## graph-agent

见 [graph-agent/README.md](graph-agent/README.md) 与完整框架说明
[graph-agent/docs/framework.md](graph-agent/docs/framework.md)：快速开始、工具节点写法、
YAML 图语法、业务编排层（Orchestrator + business/ 配置）、LLM provider
（DeepSeek API / 本地 oMLX / mock）、挂进 dsh 的步骤、测试说明。

```sh
cd graph-agent
npm install
npm test                    # 离线测试（无需 API key）
npm run demo -- --llm mock --trace-dir ./output/traces  # 离线跑通 demo 并保存逐步追踪
npm run example:approval -- --company-index 0 --llm mock   # 跑通 loan_approval 业务配置
```

查看[逐步追踪说明](graph-agent/README.md#逐步追踪)，了解如何按步骤编号检查节点输入输出、模型请求、工具调用和分支选择。
