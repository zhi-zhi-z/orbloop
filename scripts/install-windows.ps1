#Requires -Version 5.1
<#
  Orbloop Windows 一键安装脚本（给完全没用过命令行的人用）

  它只做四件事：
    1. 检查 Node.js 是否存在、版本是否 >= 22（不会替你安装 Node）
    2. 全局安装 orbloop（连 npm 官方源）
    3. 检查安装结果
    4. 问你要不要现在粘贴 DeepSeek API key，粘了就写进「当前用户」环境变量

  不需要管理员权限；不上传任何东西；不下载除 orbloop 包以外的内容。
  重复运行是安全的：已安装就检查更新，已有 key 就跳过第 4 步。
#>

$ErrorActionPreference = 'Stop'

$Registry = 'https://registry.npmjs.org/'
$MinimumNodeMajor = 22

function Write-Head($text) {
  Write-Host ""
  Write-Host "  ============================================================" -ForegroundColor Cyan
  Write-Host "  $text" -ForegroundColor Cyan
  Write-Host "  ============================================================" -ForegroundColor Cyan
}
function Write-Step($text) {
  Write-Host ""
  Write-Host "  >> $text" -ForegroundColor White
}
function Write-Ok($text) {
  Write-Host "  [成功] $text" -ForegroundColor Green
}
function Write-Bad($text) {
  Write-Host "  [失败] $text" -ForegroundColor Red
}
function Write-Warn($text) {
  Write-Host "  [注意] $text" -ForegroundColor Yellow
}
function Write-Note($text) {
  Write-Host "         $text" -ForegroundColor Gray
}
function Get-MaskedKey($key) {
  if (-not $key) { return '****' }
  if ($key.Length -le 10) { return '****' }
  return $key.Substring(0, 3) + '****' + $key.Substring($key.Length - 4)
}
function Wait-BeforeClose() {
  Write-Host ""
  Write-Host "  按回车键关闭这个窗口（窗口里上面的内容可以往上翻着看）。" -ForegroundColor DarkGray
  try { [void](Read-Host) } catch { }
}
function Finish($code) {
  Write-Host ""
  if ($code -eq 0) {
    Write-Host "  ===== 结论：成功 =====" -ForegroundColor Green
    Write-Host ""
    Write-Host "  接下来怎么用：" -ForegroundColor White
    Write-Note "1) 把这个窗口关掉，重新打开一个 PowerShell（开始菜单搜 powershell 回车）"
    Write-Note "2) 新建一个专门给它干活的空文件夹，例如：mkdir C:\Users\你的用户名\orbloop-test"
    Write-Note "3) 进到这个文件夹：cd C:\Users\你的用户名\orbloop-test"
    Write-Note "4) 输入：orbloop   然后回车"
    Write-Note "界面上每一行是什么意思、报错怎么处理，看仓库里的 docs/getting-started-windows.md"
    Write-Host ""
    Write-Host "  安全提醒：orbloop 的「工作区」就是你启动它时所在的文件夹。" -ForegroundColor Yellow
    Write-Note "别在 C:\ 根目录、桌面、C:\Windows 这些地方启动；先在一个空文件夹里试。"
  } else {
    Write-Host "  ===== 结论：没有装成功 =====" -ForegroundColor Red
    Write-Host ""
    Write-Host "  可以先手动试这两条命令（在 PowerShell 里一行一行输入、回车）：" -ForegroundColor White
    Write-Note 'npm i -g orbloop'
    Write-Note 'setx DEEPSEEK_API_KEY "sk-你的key"'
    Write-Note "更多排查办法：仓库里的 docs/getting-started-windows.md 的「常见错误」一节。"
  }
  Wait-BeforeClose
  exit $code
}

Write-Head "Orbloop Windows 一键安装（检查 Node -> 装 orbloop -> 配 key）"
Write-Note "全程只影响当前用户，不需要管理员权限。任何时候按 Ctrl+C 可以中断。"
Write-Note "脚本不会上传任何东西；你的 API key 只会写进这台电脑的环境变量。"

# ---------------------------------------------------------------------------
# 第 1 步：检查 Node.js
# ---------------------------------------------------------------------------
Write-Step "第 1 步 / 4：检查 Node.js 是不是已经装好（要求 22 或更高）"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Bad "这台电脑上找不到 Node.js（命令 node 不存在）。orbloop 必须有 Node.js 22 或更高版本才能运行。"
  Write-Host ""
  Write-Note "怎么装：浏览器打开 https://nodejs.org/zh-cn/download"
  Write-Note "点「Windows 安装程序(.msi)」里 64 位（x64）那个 -> 下载 -> 双击 -> 一路 Next 到最后 Finish。"
  Write-Note "装完把窗口全关掉，重新打开 PowerShell，再双击运行本脚本。"
  $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue
  if ($wingetCmd) {
    Write-Host ""
    Write-Note "也可以复制下面这一行，自己粘到 PowerShell 里执行（脚本不会替你执行，装什么由你决定）："
    Write-Host '         winget install --id OpenJS.NodeJS.LTS -e --source winget' -ForegroundColor White
  }
  Finish 1
}

$nodeVersionText = ''
try { $nodeVersionText = ((& node -v) -join '').Trim() } catch { $nodeVersionText = '' }
if ($nodeVersionText -notmatch '^v(\d+)\.') {
  Write-Bad "能读到 node 命令，但读不出它的版本号（原始输出：$nodeVersionText）。"
  Write-Note "通常是安装没完成，或者 PATH 里指向了一个坏掉的 node。重装 Node.js 的 .msi 通常能修好。"
  Finish 1
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt $MinimumNodeMajor) {
  Write-Bad "检测到 Node.js $nodeVersionText，版本太低：orbloop 要求 22 或更高。"
  Write-Host ""
  Write-Note "怎么升级：浏览器打开 https://nodejs.org/zh-cn/download"
  Write-Note "点「Windows 安装程序(.msi)」里 64 位（x64）那个，下载后双击，一路 Next（会覆盖旧版本）。"
  Write-Note "装完关掉所有窗口，重新打开 PowerShell，再运行本脚本。"
  $wingetCmd2 = Get-Command winget -ErrorAction SilentlyContinue
  if ($wingetCmd2) {
    Write-Note "或者自己执行：winget upgrade --id OpenJS.NodeJS.LTS -e --source winget"
  }
  Finish 1
}
Write-Ok "Node.js $nodeVersionText（满足 22 以上）"

$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npmCmd) {
  Write-Bad "找不到 npm 命令。npm 是随 Node.js 一起装的，说明 Node.js 安装不完整。"
  Write-Note "重跑一遍 Node.js 的 .msi，选 Repair（修复），装完重开窗口再运行本脚本。"
  Finish 1
}
$npmVersionText = ''
try { $npmVersionText = ((& npm -v) -join '').Trim() } catch { $npmVersionText = '?' }
Write-Ok "npm $npmVersionText"

# ---------------------------------------------------------------------------
# 第 2 步：安装 orbloop
# ---------------------------------------------------------------------------
Write-Step "第 2 步 / 4：全局安装 orbloop（连 npm 官方源）"

$installedBefore = ''
try {
  $beforeText = ((& npm ls -g orbloop --depth=0 2>&1) -join "`n")
  if ($beforeText -match 'orbloop@(\d+\.\d+\.\d+[^\s]*)') { $installedBefore = $Matches[1] }
} catch { $installedBefore = '' }
if ($installedBefore) {
  Write-Note "本机已经装过 orbloop v$installedBefore，这次只做检查/更新，不会装出第二份。"
} else {
  Write-Note "本机还没装过 orbloop，现在开始安装。"
}
Write-Note "正在执行：npm i -g orbloop --registry=$Registry"
Write-Note "过程中出现 npm warn deprecated 之类的黄色警告，可以忽略。"

$npmOutput = ''
$npmExit = 1
try {
  $npmOutput = ((& npm i -g orbloop "--registry=$Registry" 2>&1) -join "`n")
  $npmExit = $LASTEXITCODE
} catch {
  $npmOutput = "$($_.Exception.Message)"
  $npmExit = 1
}
Write-Host ""
Write-Note "npm 的原始输出如下（出问题时这一整段才是有用的信息）："
foreach ($line in ($npmOutput -split "`n")) {
  if ($line.Trim()) { Write-Host "         $line" -ForegroundColor DarkGray }
}
Write-Host ""

if ($npmExit -ne 0) {
  Write-Bad "npm 安装失败（退出码 $npmExit）。上面那段就是 npm 的原话。"
  Write-Host ""
  if ($npmOutput -match 'EACCES|EPERM|permission|拒绝访问') {
    Write-Note "看起来是权限问题：npm 的全局目录不允许当前用户写入。可选办法："
    Write-Note "  a) 关掉窗口，右键开始菜单 -> 终端(管理员)，再运行本脚本；"
    Write-Note "  b) 或者把 npm 全局目录改成自己的目录：npm config set prefix \"$env:APPDATA\npm\""
    Write-Note "     （改完要把 %APPDATA%\npm 加进 PATH，然后重开窗口）"
  } elseif ($npmOutput -match 'ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|网络') {
    Write-Note "看起来是网络问题："
    Write-Note "  a) 先确认浏览器能打开 https://registry.npmjs.org/ ；"
    Write-Note "  b) 如果公司网络有代理，执行 npm config get proxy 看有没有配错；"
    Write-Note "  c) 稍等一会儿重跑本脚本。"
  } elseif ($npmOutput -match 'E404|404') {
    Write-Note "npm 说找不到这个包：可能本机 npm 被配置到了别的源。执行 npm config get registry 看一下，"
    Write-Note "本脚本已经强制用 $Registry ，若仍 404 请把上面输出发出来排查。"
  } else {
    Write-Note "把上面 npm 的原始输出整段复制下来，对照 docs/getting-started-windows.md 的「常见错误」。"
  }
  Finish 1
}

# ---------------------------------------------------------------------------
# 第 3 步：校验安装结果
# ---------------------------------------------------------------------------
Write-Step "第 3 步 / 4：检查 orbloop 是不是真的装好了"

$lsOutput = ''
$lsExit = 1
try {
  $lsOutput = ((& npm ls -g orbloop --depth=0 2>&1) -join "`n")
  $lsExit = $LASTEXITCODE
} catch {
  $lsOutput = "$($_.Exception.Message)"
  $lsExit = 1
}
$installedVersion = ''
if ($lsOutput -match 'orbloop@(\d+\.\d+\.\d+[^\s]*)') { $installedVersion = $Matches[1] }

if ($lsExit -ne 0 -or -not $installedVersion) {
  Write-Bad "npm 装完了，但校验没通过：在全局列表里找不到 orbloop。"
  Write-Note "npm 的原始输出："
  foreach ($line in ($lsOutput -split "`n")) {
    if ($line.Trim()) { Write-Host "         $line" -ForegroundColor DarkGray }
  }
  Write-Note "常见原因：全局目录没写进 PATH，或者被安全软件拦了。可以重跑本脚本，或手动执行 npm i -g orbloop 看报错。"
  Finish 1
}
Write-Ok "已安装 orbloop v$installedVersion"

$orbloopCmd = Get-Command orbloop -ErrorAction SilentlyContinue
if ($orbloopCmd) {
  Write-Ok "命令 orbloop 可用：$($orbloopCmd.Source)"
} else {
  Write-Warn "这个窗口里暂时还找不到 orbloop 命令。"
  Write-Note "一般是环境变量还没刷新：关掉窗口重开一个 PowerShell，输入 where orbloop 应该能看到路径。"
  Write-Note "如果新窗口里仍然找不到，说明 npm 的全局目录不在 PATH 里，手动执行 npm config get prefix 把那个路径加进 PATH。"
}

# ---------------------------------------------------------------------------
# 第 4 步：配置 DeepSeek API key
# ---------------------------------------------------------------------------
Write-Step "第 4 步 / 4：配置 DeepSeek API key（模型调用要用它）"

$keyFromUserEnv = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')
$keyFromProcess = $env:DEEPSEEK_API_KEY
$keyWritten = $false

if ($keyFromUserEnv) {
  Write-Ok "本机已经配置过 DEEPSEEK_API_KEY（$(Get-MaskedKey $keyFromUserEnv)），这一步跳过。"
  Write-Note "想换一个 key：setx DEEPSEEK_API_KEY \"sk-新的key\"，然后重开窗口。"
  $keyWritten = $true
} elseif ($keyFromProcess) {
  Write-Ok "当前窗口里已经有 DEEPSEEK_API_KEY（$(Get-MaskedKey $keyFromProcess)），不需要再写。"
  Write-Note "注意：这只在「设置了它的那个窗口」里有效。想让以后每次都能用，执行一次："
  Write-Host '         setx DEEPSEEK_API_KEY "sk-你的key"' -ForegroundColor White
  $keyWritten = $true
} else {
  Write-Note "怎么拿到 key：浏览器打开 https://platform.deepseek.com/"
  Write-Note "注册/登录后，左侧点「API keys」-> 点「创建 API key」-> 复制 sk- 开头的那串（只显示一次，先存到记事本）。"
  Write-Note "新账号要先充值才能用，否则调用会报 402（余额不足）。"
  Write-Host ""
  Write-Host "  把 key 粘贴到下面按回车（直接按回车 = 先跳过，之后再配）：" -ForegroundColor White
  $typed = ''
  try { $typed = Read-Host "  key" } catch { $typed = '' }
  $typed = "$typed".Trim()
  $typed = $typed.Trim('"').Trim("'").Trim()

  if (-not $typed) {
    Write-Warn "这次先跳过配置 key。没有 key 时 orbloop 启动会提示 DEEPSEEK_API_KEY not set 并以退出码 1 结束。"
    Write-Note "之后随时可以自己补上，二选一（在 PowerShell 里输入、回车，然后重开窗口）："
    Write-Host '         setx DEEPSEEK_API_KEY "sk-你的key"' -ForegroundColor White
    Write-Note "或者在你打算让 orbloop 干活的文件夹里建一个 .env 文件，写一行："
    Write-Host '         DEEPSEEK_API_KEY=sk-你的key' -ForegroundColor White
    Write-Note "两种写法的区别见 docs/getting-started-windows.md。"
  } else {
    if ($typed -notmatch '^sk-') {
      Write-Warn "这串不是以 sk- 开头，可能不是 DeepSeek 的 key。仍然会写进去，之后如果报 401 鉴权失败，请回来换一个。"
    }
    try {
      [Environment]::SetEnvironmentVariable('DEEPSEEK_API_KEY', $typed, 'User')
    } catch {
      Write-Bad "写入环境变量失败：$($_.Exception.Message)"
      Write-Note "可以手动执行：setx DEEPSEEK_API_KEY \"你的key\""
      Finish 1
    }
    $readback = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')
    if ($readback -eq $typed) {
      Write-Ok "已写入用户级环境变量 DEEPSEEK_API_KEY（$(Get-MaskedKey $typed)）。"
      Write-Note "这个 key 只存在这台电脑的「当前用户」环境变量里，脚本不上传任何东西，也没写进任何文件夹。"
      Write-Note "新开一个 PowerShell 窗口才会生效；验证方法：新窗口里输入 echo `$env:DEEPSEEK_API_KEY"
      $keyWritten = $true
    } else {
      Write-Bad "写入后读回来的值和刚才不一样，可能被安全软件拦截了。"
      Write-Note "请手动执行：setx DEEPSEEK_API_KEY \"你的key\"，然后重开窗口。"
      Finish 1
    }
  }
}

if ($keyWritten) {
  Write-Ok "key 已就绪，orbloop 应该能直接启动。"
} else {
  Write-Warn "key 还没配。orbloop 能启动到界面，但会打印 DEEPSEEK_API_KEY not set 然后以退出码 1 退出。"
}

Finish 0
