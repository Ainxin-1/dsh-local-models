#!/usr/bin/env bash
#
# dsh-local-models 一键安装脚本
#
# 支持 Linux / macOS / Windows(Git Bash、MSYS2、Cygwin)，只依赖 bash 3.2+ 与 node。
# 做四件事：装 llama-server 二进制、把插件 link 进 DSH profile、写配置层、
# 可选下载一个能直接跑的 GGUF 并登记进模型清单。
#
# 用法：
#   ./install.sh                        # 自动选后端，装二进制 + 插件
#   ./install.sh --backend cpu          # 没有可用加速器时（强制 0 层卸载）
#   ./install.sh --model qwen3-1.7b     # 顺带下载并登记一个小模型
#   ./install.sh --dry-run              # 只打印将要做什么
#   ./install.sh --uninstall            # 撤销（加 --purge 连模型一起删）
#
# 退出码：0 成功，1 用法错误，2 环境不满足，3 下载/安装失败。

set -euo pipefail

PLUGIN_NAME="dsh-local-models"
REPO_SLUG="ggml-org/llama.cpp"
DEFAULT_BUILD="b13070"

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PLUGIN_DIR="$SCRIPT_DIR"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"

BACKEND=""
MODEL=""
MODEL_URL=""
MODEL_REPO=""
MODEL_FILE=""
MIRROR="auto"
LIST_MODELS=0
BUILD="$DEFAULT_BUILD"
PROFILE_DIR=""
SERVER_EXE=""
ASSUME_YES=0
DRY_RUN=0
UNINSTALL=0
PURGE=0
FORCE=0
SKIP_DEPS=0

# ---- 输出 ------------------------------------------------------------

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_INFO=$(printf "\033[36m"); C_OK=$(printf "\033[32m")
  C_WARN=$(printf "\033[33m"); C_ERR=$(printf "\033[31m"); C_OFF=$(printf "\033[0m")
else
  C_INFO=""; C_OK=""; C_WARN=""; C_ERR=""; C_OFF=""
fi

say()  { printf "%s==>%s %s\n" "$C_INFO" "$C_OFF" "$*"; }
ok()   { printf "%s ok %s %s\n" "$C_OK" "$C_OFF" "$*"; }
warn() { printf "%swarn%s %s\n" "$C_WARN" "$C_OFF" "$*" >&2; }
die()  { printf "%sfail%s %s\n" "$C_ERR" "$C_OFF" "$*" >&2; exit "${2:-3}"; }

run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf "    [dry-run] %s\n" "$*"
    return 0
  fi
  "$@"
}

have() { command -v "$1" >/dev/null 2>&1; }

# 非交互（管道/CI）与 --dry-run 视为同意；只有真实终端才停下来问一句。
confirm() {
  if [ "$ASSUME_YES" = 1 ] || [ "$DRY_RUN" = 1 ] || [ ! -t 0 ]; then return 0; fi
  printf "%s [y/N] " "$*"
  local answer=""
  read -r answer || return 1
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# ---- 参数 ------------------------------------------------------------

usage() {
  cat <<"EOF"
dsh-local-models 一键安装脚本（Linux / macOS / Windows Git Bash）

用法：
  ./install.sh                     自动选后端，装二进制 + link 插件
  ./install.sh --backend cpu       强制 CPU 后端
  ./install.sh --model qwen3-1.7b  顺带下载并登记一个小模型
  ./install.sh --dry-run           只打印将要做什么，不改任何文件
  ./install.sh --uninstall         撤销（--purge 连模型与二进制一起删）

选项：
  --backend cpu|vulkan|rocm|cuda|metal   llama.cpp 构建口味，默认自动探测
  --build b13070                        固定构建号，默认 b13070
  --model NAME                          按内置表下载（--list-models 查看全部）
  --model-repo OWNER/REPO               任意 HF 仓库，配合 --model-file
  --model-file FILE[,FILE2]             仓库内文件名，多片模型用逗号分隔
  --model-url URL                       直接指定 GGUF 下载地址
  --mirror auto|hf-mirror|modelscope|huggingface
                                        模型下载源，默认 auto（国内镜像优先）
  --list-models                         列出内置模型表后退出
  --server-exe PATH                     复用现成的 llama-server，不下载
  --profile DIR                         指定 DSH profile（默认自动找 web/default）
  --dsh-home DIR                        指定 DSH_HOME（默认 $HOME/.dsh）
  --skip-deps                           跳过 pnpm/npm install
  --force                               即使已有可用二进制也重新下载
  -y, --yes                             不询问，直接执行
  --dry-run                             干跑
  --uninstall / --purge                 卸载 / 连数据一起删
  -h, --help                            显示本帮助

退出码：0 成功，1 用法错误，2 环境不满足，3 下载或安装失败。
EOF
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backend)   BACKEND="${2:-}"; shift 2 ;;
    --model)     MODEL="${2:-}"; shift 2 ;;
    --model-url) MODEL_URL="${2:-}"; shift 2 ;;
    --model-repo) MODEL_REPO="${2:-}"; shift 2 ;;
    --model-file) MODEL_FILE="${2:-}"; shift 2 ;;
    --mirror)    MIRROR="${2:-}"; shift 2 ;;
    --list-models) LIST_MODELS=1; shift ;;
    --build)     BUILD="${2:-}"; shift 2 ;;
    --profile)   PROFILE_DIR="${2:-}"; shift 2 ;;
    --server-exe) SERVER_EXE="${2:-}"; shift 2 ;;
    --dsh-home)  DSH_HOME="${2:-}"; shift 2 ;;
    -y|--yes)    ASSUME_YES=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge)     PURGE=1; shift ;;
    --force)     FORCE=1; shift ;;
    --skip-deps) SKIP_DEPS=1; shift ;;
    -h|--help)   usage 0 ;;
    *)           printf "未知参数：%s\n" "$1" >&2; usage 1 ;;
  esac
done

[ -n "$DSH_HOME" ] || die "DSH_HOME 为空" 1
STORE_DIR="$DSH_HOME/local-models"
BIN_DIR="$STORE_DIR/bin"

# ---- 平台探测 --------------------------------------------------------

UNAME_S=$(uname -s)
UNAME_M=$(uname -m)

case "$UNAME_S" in
  Linux)  OS=linux ;;
  Darwin) OS=macos ;;
  MINGW*|MSYS*|CYGWIN*) OS=windows ;;
  *) die "不支持的平台：$UNAME_S" 2 ;;
esac

case "$UNAME_M" in
  x86_64|amd64|AMD64) ARCH=x64 ;;
  aarch64|arm64|ARM64) ARCH=arm64 ;;
  *) die "不支持的架构：$UNAME_M" 2 ;;
esac

if [ "$OS" = windows ]; then EXE_SUFFIX=".exe"; else EXE_SUFFIX=""; fi

# Git Bash 下 node 需要 Windows 风格路径才能写进 JSON。
to_node_path() {
  if [ "$OS" = windows ] && have cygpath; then cygpath -m -- "$1"; else printf "%s" "$1"; fi
}

# ---- profile 定位 ----------------------------------------------------

find_profile() {
  if [ -n "$PROFILE_DIR" ]; then printf "%s" "$PROFILE_DIR"; return 0; fi
  local dir
  for dir in "$DSH_HOME/profiles/web" "$DSH_HOME/profiles/default"; do
    if [ -f "$dir/package.json" ]; then printf "%s" "$dir"; return 0; fi
  done
  # 其它 profile：取第一个带 package.json 的
  dir=$(find "$DSH_HOME/profiles" -maxdepth 2 -name package.json 2>/dev/null | head -1 || true)
  if [ -n "$dir" ]; then dirname "$dir"; return 0; fi
  return 1
}

# ---- package.json 读写（用 node，避免依赖 jq）-------------------------

patch_package_json() {
  local file="$1" action="$2" spec="$3"
  node - "$file" "$action" "$PLUGIN_NAME" "$spec" <<"NODE"
const fs = require("node:fs")
const [file, action, name, spec] = process.argv.slice(2)
const raw = fs.readFileSync(file, "utf8")
const pkg = JSON.parse(raw)
const toPosix = (p) => p.replace(/\\/g, "/")

pkg.dependencies = pkg.dependencies || {}
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
const bundles = new Set(pkg.dsh.profile.bundles || [])

if (action === "install") {
  pkg.dependencies[name] = "link:" + toPosix(spec)
  bundles.add(name)
} else {
  delete pkg.dependencies[name]
  bundles.delete(name)
}
pkg.dsh.profile.bundles = [...bundles]

// Keep the file diffable: two spaces, trailing newline, no reordering beyond
// what was already there.
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n")
process.stdout.write((action === "install" ? "added " : "removed ") + name + "\n")
NODE
}

package_has_plugin() {
  node - "$1" "$PLUGIN_NAME" <<"NODE"
const fs = require("node:fs")
const [file, name] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(file, "utf8"))
const inDeps = Boolean(pkg.dependencies && pkg.dependencies[name])
const inBundles = Boolean(pkg.dsh?.profile?.bundles?.includes(name))
process.exit(inDeps && inBundles ? 0 : 1)
NODE
}

# ---- 配置层（cordis.patch.yml）---------------------------------------

MARKER="# >>> dsh-local-models installer <<<"
MARKER_END="# <<< dsh-local-models installer <<<"

write_patch_block() {
  local file="$1" server="$2"
  node - "$file" "$MARKER" "$MARKER_END" "$PLUGIN_NAME" "$server" "$OS" "$BACKEND" <<"NODE"
const fs = require("node:fs")
const [file, begin, end, name, server, os, backend] = process.argv.slice(2)
const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""

// Replace only our own block: the rest of the file belongs to the user.
const strip = (text) => {
  const start = text.indexOf(begin)
  if (start === -1) return text
  const stop = text.indexOf(end, start)
  if (stop === -1) return text.slice(0, start)
  return text.slice(0, start) + text.slice(stop + end.length)
}

const base = strip(current).replace(/\n+$/, "")
const lines = [
  begin,
  "# 由 install.sh 维护，重跑会覆盖这一段；其余内容不受影响。",
  "- id: " + name,
  "  config:",
  "    modelsDir: local-models",
  server ? "    serverExe: " + JSON.stringify(server) : "    serverExe: \"\"",
  "    portStart: 8200",
  "    threads: 8",
  backend === "cpu" ? "    backend: cpu" : "    backend: auto",
  "    vramOverrideMiB: 0",
  "    extraArgs: []",
  "    attachProjector: true",
  "    autoStart: false",
  end,
]
fs.writeFileSync(file, (base ? base + "\n\n" : "") + lines.join("\n") + "\n")
process.stdout.write("patched " + file + "\n")
NODE
}

remove_patch_block() {
  local file="$1"
  [ -f "$file" ] || return 0
  node - "$file" "$MARKER" "$MARKER_END" <<"NODE"
const fs = require("node:fs")
const [file, begin, end] = process.argv.slice(2)
const text = fs.readFileSync(file, "utf8")
const start = text.indexOf(begin)
if (start === -1) process.exit(0)
const stop = text.indexOf(end, start)
const head = stop === -1 ? text.slice(0, start) : text.slice(0, start) + text.slice(stop + end.length)
fs.writeFileSync(file, head.replace(/\n+$/, "") + "\n")
process.stdout.write("removed block from " + file + "\n")
NODE
}

# ---- 二进制定位与安装 ------------------------------------------------

managed_server() {
  local candidate="$BIN_DIR/llama-server$EXE_SUFFIX"
  if [ -f "$candidate" ]; then printf "%s" "$candidate"; return 0; fi
  return 1
}

# 配置里已指定且真实存在 -> 直接用，不重复下载。
configured_server() {
  local file="$1" value=""
  [ -f "$file" ] || return 1
  value=$(sed -n "s/^ *serverExe: *\"\{0,1\}\([^\"\n]*\)\"\{0,1\} *$/\1/p" "$file" | head -1)
  if [ -n "$value" ] && [ -x "$value" ]; then printf "%s" "$value"; return 0; fi
  return 1
}

path_server() {
  if [ -n "${LLAMA_SERVER:-}" ] && [ -x "${LLAMA_SERVER}" ]; then printf "%s" "$LLAMA_SERVER"; return 0; fi
  if have llama-server; then command -v llama-server; return 0; fi
  return 1
}

resolve_backend() {
  if [ -n "$BACKEND" ]; then printf "%s" "$BACKEND"; return 0; fi
  # 顺序有讲究：Vulkan 在 NVIDIA / AMD / Intel 上都能跑，兼容性最好，所以排在
  # ROCm 前面。ROCm 只对部分 gfx 型号（如 780M 的 gfx1103）提供支持，自动选中它
  # 反而更容易装到跑不起来的构建；需要的人自己 --backend rocm。
  if [ "$OS" = macos ]; then printf "metal"; return 0; fi
  if have nvidia-smi && nvidia-smi -L >/dev/null 2>&1; then printf "cuda"; return 0; fi
  if have vulkaninfo && vulkaninfo --summary >/dev/null 2>&1; then printf "vulkan"; return 0; fi
  if have rocminfo && rocminfo >/dev/null 2>&1; then printf "rocm"; return 0; fi
  printf "cpu"
}

asset_pattern() {
  local backend="$1"
  case "$OS:$ARCH" in
    linux:x64)
      case "$backend" in
        cuda)   printf "bin-ubuntu-cuda-[0-9.]+-x64\.tar\.gz" ;;
        rocm)   printf "bin-ubuntu-rocm-[0-9.]+-x64\.tar\.gz" ;;
        vulkan) printf "bin-ubuntu-vulkan-x64\.tar\.gz" ;;
        *)      printf "bin-ubuntu-x64\.tar\.gz" ;;
      esac ;;
    linux:arm64) printf "bin-ubuntu-arm64\.tar\.gz" ;;
    macos:arm64) printf "bin-macos-arm64\.tar\.gz" ;;
    macos:x64)   printf "bin-macos-x64\.tar\.gz" ;;
    windows:x64)
      case "$backend" in
        cuda)   printf "bin-win-cuda-[0-9.]+-x64\.zip" ;;
        vulkan) printf "bin-win-vulkan-x64\.zip" ;;
        *)      printf "bin-win-cpu-x64\.zip" ;;
      esac ;;
    windows:arm64) printf "bin-win-cpu-arm64\.zip" ;;
    *) die "没有适用于 $OS/$ARCH 的预编译包" 2 ;;
  esac
}

fetch_text() {
  local url="$1" out="$2"
  if have curl; then
    curl -fsSL --retry 3 -o "$out" "$url"
  elif have wget; then
    wget -q -O "$out" "$url"
  else
    die "需要 curl 或 wget" 2
  fi
}

download_asset() {
  local url="$1" out="$2"
  say "下载 $(basename -- "$out")" >&2
  if have curl; then
    run curl -fL --retry 3 --progress-bar -o "$out" "$url"
  else
    run wget -q --show-progress -O "$out" "$url"
  fi
}

extract_asset() {
  local archive="$1" dest="$2"
  mkdir -p -- "$dest"
  case "$archive" in
    *.tar.gz)
      run tar -xzf "$archive" -C "$dest" --strip-components=1 ;;
    *.zip)
      if have unzip; then
        run unzip -q -o "$archive" -d "$dest"
      elif [ "$OS" = windows ]; then
        run powershell -NoProfile -Command "Expand-Archive -Force -Path \"$(to_node_path "$archive")\" -DestinationPath \"$(to_node_path "$dest")\""
      else
        die "解压 $archive 需要 unzip" 2
      fi ;;
    *) die "不认识的包格式：$archive" 3 ;;
  esac
  # 包内常见一层 build/bin/ 目录：把二进制与同目录的共享库一起摊平。
  if [ ! -f "$dest/llama-server$EXE_SUFFIX" ]; then
    local inner
    inner=$(find "$dest" -name "llama-server$EXE_SUFFIX" -type f 2>/dev/null | head -1 || true)
    if [ -n "$inner" ]; then
      local dir
      dir=$(dirname -- "$inner")
      run cp -R "$dir/." "$dest/"
    fi
  fi
}

install_server() {
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] 将下载 llama.cpp 构建 $BUILD（后端 $(resolve_backend)）并解压到 $BIN_DIR"
    return 0
  fi
  local backend
  backend=$(resolve_backend)
  say "目标平台 $OS/$ARCH，后端 $backend，llama.cpp 构建 $BUILD"

  local meta="$STORE_DIR/.download/release.json"
  case "$BUILD" in
    b*) TAG="b${BUILD#b}" ;;
    *)  TAG="$BUILD" ;;
  esac
  mkdir -p -- "$STORE_DIR/.download"
  fetch_text "https://api.github.com/repos/$REPO_SLUG/releases/tags/$TAG" "$meta" \
    || die "读不到 release $TAG 的资产列表" 3

  local pattern url
  pattern=$(asset_pattern "$backend")
  url=$(grep -oE "\"browser_download_url\": *\"[^\"]+\"" "$meta" \
        | sed "s/.*\"\(https[^\"]*\)\"/\1/" \
        | grep -E "$pattern" | head -1 || true)
  [ -n "$url" ] || die "release $TAG 里没有匹配 $pattern 的包" 3

  local archive
  archive="$STORE_DIR/.download/$(basename -- "$url")"
  download_asset "$url" "$archive"

  local tmp="$STORE_DIR/.download/extract"
  run rm -rf -- "$tmp"
  extract_asset "$archive" "$tmp"

  run mkdir -p -- "$BIN_DIR"
  run cp -R "$tmp/." "$BIN_DIR/"
  run chmod +x "$BIN_DIR/llama-server$EXE_SUFFIX" 2>/dev/null || true
  run rm -rf -- "$STORE_DIR/.download"

  if [ "$DRY_RUN" = 0 ]; then
    if [ ! -x "$BIN_DIR/llama-server$EXE_SUFFIX" ]; then
      die "解压后没有找到 llama-server，安装失败" 3
    fi
    ok "llama-server 已就位：$BIN_DIR/llama-server$EXE_SUFFIX"
  fi
}

# ---- 模型 ------------------------------------------------------------

# 内置模型表：alias|repo|file|字节数|说明
# 全部用 Q4_K_M（体积/质量平衡点），字节数用于下载后校验，避免半截文件被当成模型。
model_table() {
  cat <<"MODELS"
qwen3-0.6b|unsloth/Qwen3-0.6B-GGUF|Qwen3-0.6B-Q4_K_M.gguf|396705472|0.4GB，最快，适合验证链路
qwen3-1.7b|unsloth/Qwen3-1.7B-GGUF|Qwen3-1.7B-Q4_K_M.gguf|1107409472|1.1GB，通用小模型
qwen3-4b|unsloth/Qwen3-4B-GGUF|Qwen3-4B-Q4_K_M.gguf|2497281312|2.5GB，推荐起步
qwen3-8b|unsloth/Qwen3-8B-GGUF|Qwen3-8B-Q4_K_M.gguf|5027784512|5.0GB，8GB 内存可跑
qwen3-14b|unsloth/Qwen3-14B-GGUF|Qwen3-14B-Q4_K_M.gguf|9001753984|9.0GB，需 16GB 内存
qwen3-32b|unsloth/Qwen3-32B-GGUF|Qwen3-32B-Q4_K_M.gguf|19762150048|19.8GB，需 32GB 内存
qwen3-30b-a3b|unsloth/Qwen3-30B-A3B-GGUF|Qwen3-30B-A3B-Q4_K_M.gguf|18556686912|18.6GB，MoE 激活 3B
qwen2.5-0.5b|Qwen/Qwen2.5-0.5B-Instruct-GGUF|qwen2.5-0.5b-instruct-q4_k_m.gguf|491400032|0.5GB
qwen2.5-1.5b|Qwen/Qwen2.5-1.5B-Instruct-GGUF|qwen2.5-1.5b-instruct-q4_k_m.gguf|1117320736|1.1GB
qwen2.5-3b|Qwen/Qwen2.5-3B-Instruct-GGUF|qwen2.5-3b-instruct-q4_k_m.gguf|2104932768|2.1GB
qwen2.5-7b|bartowski/Qwen2.5-7B-Instruct-GGUF|Qwen2.5-7B-Instruct-Q4_K_M.gguf|4683074240|4.7GB
qwen2.5-coder-1.5b|bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF|Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf|986048800|1.0GB，写代码
qwen2.5-coder-7b|Qwen/Qwen2.5-Coder-7B-Instruct-GGUF|qwen2.5-coder-7b-instruct-q4_k_m.gguf|4683073536|4.7GB，写代码
qwen2.5-coder-14b|bartowski/Qwen2.5-Coder-14B-Instruct-GGUF|Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf|8988111072|9.0GB，写代码
deepseek-r1-qwen-1.5b|bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF|DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf|1117320800|1.1GB，带推理
deepseek-r1-qwen-7b|bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF|DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf|4683073504|4.7GB，带推理
deepseek-r1-0528-qwen3-8b|unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF|DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf|5027785216|5.0GB，带推理
llama-3.2-1b|bartowski/Llama-3.2-1B-Instruct-GGUF|Llama-3.2-1B-Instruct-Q4_K_M.gguf|807694464|0.8GB
llama-3.2-3b|bartowski/Llama-3.2-3B-Instruct-GGUF|Llama-3.2-3B-Instruct-Q4_K_M.gguf|2019377696|2.0GB
gemma-2-2b|bartowski/gemma-2-2b-it-GGUF|gemma-2-2b-it-Q4_K_M.gguf|1708582752|1.7GB
gemma-3-4b|unsloth/gemma-3-4b-it-GGUF|gemma-3-4b-it-Q4_K_M.gguf|2489894016|2.5GB，多模态
phi-4-mini|bartowski/microsoft_Phi-4-mini-instruct-GGUF|microsoft_Phi-4-mini-instruct-Q4_K_M.gguf|2491874688|2.5GB
mistral-7b-v0.3|bartowski/Mistral-7B-Instruct-v0.3-GGUF|Mistral-7B-Instruct-v0.3-Q4_K_M.gguf|4372812000|4.4GB
MODELS
}

list_models() {
  printf "%-22s %-9s %s\n" "别名" "体积" "说明"
  model_table | while IFS='|' read -r alias _repo _file bytes note; do
    gb=$(awk -v b="$bytes" 'BEGIN{printf "%.1fG", b/1024/1024/1024}')
    printf "%-22s %-9s %s\n" "$alias" "$gb" "$note"
  done
  printf "\n任意模型：--model-repo OWNER/REPO --model-file FILE[,FILE2]\n"
  printf "直接地址：--model-url URL\n"
}

# alias -> "repo|file|bytes"
model_entry() {
  model_table | awk -F'|' -v a="$1" '$1 == a { print $2 "|" $3 "|" $4; found=1 } END { exit(found ? 0 : 1) }'
}

# 按 --mirror 生成候选地址；auto 依次尝试 HF_ENDPOINT → hf-mirror → ModelScope → huggingface。
model_url_candidates() {
  local repo="$1" file="$2"
  {
    case "$MIRROR" in
      huggingface) printf '%s\n' "https://huggingface.co/$repo/resolve/main/$file" ;;
      hf-mirror)   printf '%s\n' "https://hf-mirror.com/$repo/resolve/main/$file" ;;
      modelscope)  printf '%s\n' "https://modelscope.cn/models/$repo/resolve/master/$file" ;;
      auto)
        if [ -n "${HF_ENDPOINT:-}" ]; then printf '%s\n' "${HF_ENDPOINT%/}/$repo/resolve/main/$file"; fi
        printf '%s\n' "https://hf-mirror.com/$repo/resolve/main/$file"
        printf '%s\n' "https://modelscope.cn/models/$repo/resolve/master/$file"
        printf '%s\n' "https://huggingface.co/$repo/resolve/main/$file"
        ;;
      *) die "未知镜像：$MIRROR（可用 auto/hf-mirror/modelscope/huggingface）" 1 ;;
    esac
  } | awk '!seen[$0]++'
}

# 断点续传：先写 .part，校验通过才改名，镜像之间共享已下载的部分。
download_file() {
  local url="$1" out="$2" expected="${3:-0}"
  local part="$out.part"
  if [ "$DRY_RUN" = 1 ]; then
    printf "    [dry-run] 下载 %s -> %s\n" "$url" "$out"
    return 0
  fi
  mkdir -p -- "$(dirname -- "$out")"
  # 只在交互式终端画进度条，否则日志里会塞满上千行井号。
  local quiet="-sS"
  if [ -t 2 ]; then quiet=""; fi
  if have curl; then
    run curl -fL --http1.1 --retry 5 --retry-delay 3 --retry-all-errors \
      -C - $quiet --progress-bar -o "$part" "$url" || return 1
  else
    run wget -c $quiet -O "$part" "$url" || return 1
  fi
  if [ "$DRY_RUN" = 1 ]; then return 0; fi
  if [ "$expected" -gt 0 ]; then
    local got
    got=$(wc -c < "$part" | tr -d " ")
    if [ "$got" -ne "$expected" ]; then
      warn "文件大小不符：期望 $expected，实际 $got，保留 $part 以便续传"
      return 1
    fi
  fi
  mv -f -- "$part" "$out"
}

# download_model REPO FILE [BYTES] → 打印本地路径
download_model() {
  local repo="$1" file="$2" expected="${3:-0}"
  local dir="$STORE_DIR/models"
  local dest="$dir/$file"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] 将下载 $repo/$file 到 $dest" >&2
    printf "%s" "$dest"
    return 0
  fi
  mkdir -p -- "$dir"
  if [ -f "$dest" ] && [ "$FORCE" = 0 ]; then
    ok "模型已存在：$dest" >&2
    printf "%s" "$dest"
    return 0
  fi
  local url
  while IFS= read -r url; do
    say "下载 $file" >&2
    say "  源：$url" >&2
    if download_file "$url" "$dest" "$expected"; then
      if [ "$DRY_RUN" = 1 ]; then
        say "  [dry-run] 将保存到：$dest" >&2
      else
        ok "已下载：$dest" >&2
      fi
      printf "%s" "$dest"
      return 0
    fi
    warn "该源失败，换下一个"
  done <<EOF
$(model_url_candidates "$repo" "$file")
EOF
  return 1
}

# 只写清单，不在这里算参数：插件启动时会解析 GGUF 并把 launch 补齐。
register_model() {
  local path="$1"
  node - "$STORE_DIR/models.json" "$path" <<"NODE"
const fs = require("node:fs")
const [file, modelPath] = process.argv.slice(2)
const { randomUUID } = require("node:crypto")
const path = require("node:path")

const state = fs.existsSync(file)
  ? JSON.parse(fs.readFileSync(file, "utf8"))
  : { models: [], currentId: null }
state.models = state.models || []

if (state.models.some((m) => m.path === modelPath)) {
  process.stdout.write("already registered\n")
  process.exit(0)
}

const used = new Set(state.models.map((m) => m.port).filter(Boolean))
let port = 8200
while (used.has(port)) port += 1

state.models.push({
  id: "m_" + randomUUID(),
  path: modelPath,
  name: path.basename(modelPath),
  addedAt: Date.now(),
  port,
})
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
process.stdout.write("registered " + path.basename(modelPath) + " on port " + port + "\n")
NODE
}

# 模型来源优先级：--model-url > --model-repo + --model-file > --model（内置表）
section_model_url() {
  local url="$1" name path
  name=$(basename -- "${url%%\?*}")
  path="$STORE_DIR/models/$name"
  if [ -f "$path" ] && [ "$FORCE" = 0 ]; then
    ok "模型已存在：$path"
  else
    download_file "$url" "$path" 0 || die "下载失败：$url" 3
  fi
  if [ "$DRY_RUN" = 1 ]; then return 0; fi
  register_model "$path"
}

# 多片模型用逗号分隔；只登记第一片，llama.cpp 会自己找其余分片。
download_and_register() {
  local repo="$1" files="$2" expected="$3"
  local -a parts
  IFS="," read -r -a parts <<< "$files"
  local first="" part path
  for part in "${parts[@]}"; do
    [ -n "$part" ] || continue
    path=$(download_model "$repo" "$part" "$expected") || die "下载失败：$repo/$part" 3
    [ -n "$first" ] || first="$path"
  done
  [ -n "$first" ] || die "没有可下载的文件名" 1
  if [ "$DRY_RUN" = 1 ]; then return 0; fi
  register_model "$first"
}

install_models() {
  if [ -z "$MODEL" ] && [ -z "$MODEL_URL" ] && [ -z "$MODEL_REPO" ] && [ -z "$MODEL_FILE" ]; then
    return 0
  fi
  local repo="" files="" expected=0 entry
  if [ -n "$MODEL_URL" ]; then
    section_model_url "$MODEL_URL"
    return 0
  fi
  if [ -n "$MODEL_REPO" ] || [ -n "$MODEL_FILE" ]; then
    if [ -z "$MODEL_REPO" ] || [ -z "$MODEL_FILE" ]; then
      die "--model-repo 与 --model-file 必须一起给出" 1
    fi
    repo="$MODEL_REPO"
    files="$MODEL_FILE"
  else
    entry=$(model_entry "$MODEL") || die "内置模型表里没有 $MODEL；用 --list-models 看全部别名，或用 --model-repo/--model-url 指定任意模型" 1
    repo=$(printf "%s" "$entry" | cut -d'|' -f1)
    files=$(printf "%s" "$entry" | cut -d'|' -f2)
    expected=$(printf "%s" "$entry" | cut -d'|' -f3)
  fi
  download_and_register "$repo" "$files" "$expected"
}

# ---- 主流程 ----------------------------------------------------------

run_install() {
  have node || die "需要 node（DSH 本身就依赖它）" 2
  local profile
  profile=$(find_profile) || die "在 $DSH_HOME 下找不到 DSH profile（可用 --profile 指定）" 2
  local pkg="$profile/package.json"
  local patchfile="$profile/cordis.patch.yml"
  local stamp
  stamp=$(date +%Y%m%dT%H%M%S)
  ok "profile：$profile"
  confirm "将把 $PLUGIN_NAME link 到 $profile 并写入配置层，继续？" || { say "已取消"; exit 0; }

  # 1) 二进制：已能用的就跳过，避免每次重装都重下 35 MB。
  local server=""
  if [ -n "$SERVER_EXE" ]; then
    server="$SERVER_EXE"
    [ -x "$server" ] || die "指定的 serverExe 不可执行：$server" 2
    ok "使用指定 llama-server：$server"
  elif [ "$FORCE" = 0 ] && server=$(managed_server) ; then
    ok "已有托管 llama-server：$server"
  elif [ "$FORCE" = 0 ] && server=$(configured_server "$patchfile") ; then
    ok "沿用配置里的 llama-server：$server"
  elif [ "$FORCE" = 0 ] && server=$(path_server) ; then
    ok "沿用系统里的 llama-server：$server"
  else
    install_server
    server="$(managed_server || true)"
  fi

  # 2) 插件 link 进 profile
  if package_has_plugin "$pkg"; then
    ok "package.json 已包含 $PLUGIN_NAME"
  else
    run cp -a -- "$pkg" "$pkg.bak-$stamp"
    say "写入依赖与 bundles"
    if [ "$DRY_RUN" = 0 ]; then
      patch_package_json "$pkg" install "$PLUGIN_DIR"
    else
      printf "    [dry-run] add link:%s\n" "$(to_node_path "$PLUGIN_DIR")"
    fi
  fi

  # 3) 配置层
  if [ -f "$patchfile" ] && ! grep -q "$MARKER" "$patchfile"; then
    run cp -a -- "$patchfile" "$patchfile.bak-$stamp"
  fi
  say "写入配置层 $patchfile"
  if [ "$DRY_RUN" = 0 ]; then
    write_patch_block "$patchfile" "$server"
  else
    printf "    [dry-run] serverExe=%s\n" "${server:-<自动查找>}"
  fi

  # 4) 依赖安装
  if [ "$SKIP_DEPS" = 1 ]; then
    warn "已跳过 pnpm/npm install（--skip-deps）"
  else
    local pm="pnpm"
    have pnpm || pm="npm"
    have "$pm" || die "需要 pnpm 或 npm 完成 link 安装" 2
    say "在 profile 里执行 $pm install"
    ( cd -- "$profile" && run "$pm" install ) || die "$pm install 失败" 3
  fi

  # 5) 可选模型
  install_models

  verify "$server"
  printf "\n%s完成%s\n" "$C_OK" "$C_OFF"
  printf "下一步：重启 DSH 客户端（加载器只在启动时读 profile），侧栏「本地模型」→ 选上下文档→ 启动。\n"
}

verify() {
  local server="${1:-}"
  [ "$DRY_RUN" = 0 ] || return 0
  local exe="$BIN_DIR/llama-server$EXE_SUFFIX"
  [ -n "${server:-}" ] && exe="$server"
  [ -x "$exe" ] || { warn "跳过校验：找不到可执行的 llama-server"; return 0; }
  say "校验 $exe"
  "$exe" --version 2>/dev/null | head -2 || warn "llama-server --version 失败"
  "$exe" --list-devices 2>/dev/null | head -5 || true
}

run_uninstall() {
  local profile
  profile=$(find_profile) || die "找不到 profile" 2
  local pkg="$profile/package.json"
  say "从 $profile 移除 $PLUGIN_NAME"
  if package_has_plugin "$pkg"; then
    [ "$DRY_RUN" = 1 ] || patch_package_json "$pkg" uninstall ""
  fi
  [ "$DRY_RUN" = 1 ] || remove_patch_block "$profile/cordis.patch.yml"
  local pm="pnpm"
  have pnpm || pm="npm"
  if have "$pm" && [ "$SKIP_DEPS" = 0 ]; then
    ( cd -- "$profile" && run "$pm" install ) || warn "$pm install 失败，请手动检查"
  fi
  if [ "$PURGE" = 1 ]; then
    say "删除 $STORE_DIR（模型清单、日志、二进制）"
    run rm -rf -- "$STORE_DIR"
  fi
  ok "已移除；重启 DSH 生效"
}

case "$MIRROR" in
  auto|hf-mirror|modelscope|huggingface) ;;
  *) die "未知镜像：$MIRROR（可用 auto/hf-mirror/modelscope/huggingface）" 1 ;;
esac

if [ "$LIST_MODELS" = 1 ]; then
  list_models
  exit 0
fi

if [ "$UNINSTALL" = 1 ]; then
  run_uninstall
else
  run_install
fi
