#!/usr/bin/env bash
set -euo pipefail

app_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/graph-agent" && pwd)"
trace_dir="${TRACE_DIR:-$app_dir/output/traces}"
[[ "$trace_dir" == /* ]] || trace_dir="$PWD/$trace_dir"

usage() {
  cat <<'HELP'
./trace.sh                              用 mock 运行 demo 并保存追踪
./trace.sh run demo "任务内容"          运行指定图，可追加 --llm、--json 等参数
./trace.sh show                         查看最近一次运行
./trace.sh show <runId> --step 5        查看指定运行的第 5 步
./trace.sh show graph-agent/output/traces/<runId>  也可以传入相对路径或绝对路径
./trace.sh --step 5                     查看最近一次运行的第 5 步

默认保存到 graph-agent/output/traces。自定义目录可先执行
export TRACE_DIR=graph-agent/output/traces，让运行和查询使用同一目录。
HELP
}

# macOS 自带的 Bash 3.2 用 -nt 比较时会漏掉同一秒内的先后顺序。
latest_run() {
  node - "$trace_dir" <<'JS'
const fs = require('node:fs')
const { join } = require('node:path')
const root = process.argv[2]
let latest = ''
let time = -1n
if (fs.existsSync(root)) {
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const path = join(root, dir.name)
    for (const name of ['events.jsonl', 'trace.jsonl']) {
      const file = fs.statSync(join(path, name), { bigint: true, throwIfNoEntry: false })
      if (!file?.isFile()) continue
      if (file.mtimeNs > time) {
        time = file.mtimeNs
        latest = path
      }
      break
    }
  }
}
process.stdout.write(latest)
JS
}

case "${1:-run}" in
  -h|--help) usage; exit 0 ;;
  run)
    if (( $# )); then shift; fi
    graph=demo
    if (( $# )) && [[ "$1" != --* ]]; then
      graph="$1"
      shift
      if [[ -f "$graph" && "$graph" != /* ]]; then graph="$PWD/$graph"; fi
    fi
    set -- run "$graph" --llm mock --trace-dir "$trace_dir" "$@"
    ;;
  show|--step)
    if [[ "$1" == show ]]; then shift; fi
    if (( $# )) && [[ "$1" != --* ]]; then
      run_dir="$1"
      shift
      if [[ "$run_dir" != */* ]]; then
        run_dir="$trace_dir/$run_dir"
      elif [[ "$run_dir" != /* ]]; then
        run_dir="$PWD/$run_dir"
      fi
    else
      run_dir="$(latest_run)"
      if [[ -z "$run_dir" ]]; then
        printf '在 %s 中没有找到追踪记录，请先运行 ./trace.sh\n' "$trace_dir" >&2
        exit 1
      fi
    fi
    set -- trace "$run_dir" "$@"
    ;;
  *) usage >&2; exit 2 ;;
esac

cd -- "$app_dir"
exec node --import tsx src/cli.ts "$@"
