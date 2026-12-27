# Windows 上从零开始用 orbloop

这份文档写给没用过命令行的人。照着编号一步一步做就行，每一步都写了三件事：

- 在**哪里**输入**什么**
- 屏幕上出现**什么**才算成功
- 没出现**怎么办**

全文只讲 Windows。所有命令都在 **PowerShell** 窗口里输入，输入完按回车。

> 怎么打开 PowerShell：按一下键盘上的 `Win` 键（或者点开始菜单），输入 `powershell`，在弹出的「Windows PowerShell」上回车。
> 怎么粘贴：在窗口里点一下**右键**就是粘贴（Windows 终端里也可以用 `Ctrl+V`）。
> 需要输入的命令都写成了灰底代码块，复制过去粘贴即可。

最后还有两件事别跳过：**第 9 步**（常见错误对照表）和**第 10 步**（安全提醒）。

---

## 第 1 步 安装 Node.js（只做一次）

orbloop 是一个 Node.js 程序，所以要先把 Node.js 装上。orbloop 要求 **Node.js 22 或更高**。

1. 打开浏览器，访问 <https://nodejs.org/zh-cn/download>
2. 页面顶部会显示当前推荐的 Long Term Support（LTS，长期支持）版本号。只要数字 ≥ 22 就行（比如 v22.x、v24.x、v26.x 都可以）。
3. 在"或者获得适用于 Windows...的构建"这一栏里，点 **「Windows 安装程序(.msi)」** 下面的 **64 位（x64）** 那个链接。
   - 文件名类似 `node-v24.x.x-x64.msi`。
   - **不要**选「独立文件(.zip)」，zip 解压了也不会自动装好。
4. 等下载完，双击这个 `.msi` 文件：
   - 弹出「用户账户控制」问是否允许 → 点 **是**
   - 勾上 **I accept the terms in the License Agreement** → 点 **Next**
   - 安装位置不用改 → **Next**
   - 「Custom Setup」那一页也点 **Next**（其中有个 "Tools for Native Modules" 的勾选框，**不用勾**）
   - 点 **Install**，等进度条走完 → 点 **Finish**

**出现什么算成功**：安装向导最后显示 `Completed`（完成），并且窗口自己关掉了。

**没出现怎么办**：
- 浏览器提示"这种类型的文件可能会损害你的计算机" → 选「保留」。
- 下载下来是 `.zip` → 删掉，回到下载页重新选 `.msi`。
- 向导卡在中间报错 → 关掉重跑一次；再不行重启电脑后再装。

---

## 第 2 步 验证 `node -v`

1. 把**所有**已打开的 PowerShell 窗口关掉，重新打开一个（开始菜单搜 `powershell` 回车）。这一步很重要，新装的程序要新开窗口才认得。
2. 输入下面这行，回车：

```powershell
node -v
```

**出现什么算成功**：屏幕上打印出一行版本号，形如 `v24.14.0`（`v22.x` / `v24.x` / `v26.x` 都算成功）。

3. 顺手再验证 npm（装 Node.js 时一起装好的）：输入 `npm -v`，回车。

**出现什么算成功**：打印出形如 `11.9.0` 的版本号（10 以上都行）。

**没出现怎么办**：
- 提示 `'node' 不是内部或外部命令，也不是可运行的程序或批处理文件。` → 说明安装没生效。先关掉**所有**窗口重开一次；仍不行就重新双击那个 `.msi`，选 **Repair**（修复）；再不行就卸载 Node.js 后重装。
- 版本号低于 22（比如 `v18.x`）→ 回到第 1 步，下载最新 LTS 的 `.msi` 覆盖安装，装完重开窗口再验证一次。

---

## 第 3 步 双击一键安装脚本（装 orbloop + 配 API key）

这一步用一个脚本完成两件事：装 orbloop、把 API key 写进本机环境变量。脚本在**仓库的 `scripts` 目录**里，文件名是：

- `install-windows.cmd`（双击这个）
- `install-windows.ps1`（脚本本体，双击上面那个 `.cmd` 时会自动调用它）

这两个文件**不在 npm 包里**，要从项目仓库下载。

### 3.1 把两个文件下载到同一个文件夹

1. 在浏览器里打开这两个文件的页面：
   - <https://github.com/zhi-zhi-z/orbloop/blob/main/scripts/install-windows.cmd>
   - <https://github.com/zhi-zhi-z/orbloop/blob/main/scripts/install-windows.ps1>
2. 每个页面的内容区右上角有一个**下载图标**（下载原始文件 / Download raw file），点它，把文件保存到同一个文件夹里，例如 `桌面\orbloop-install\`。
3. 确认这个文件夹里同时有 `install-windows.cmd` 和 `install-windows.ps1`（**两个都要**，`.cmd` 找不到 `.ps1` 会立刻闪退）。

> 也可以直接下载整个仓库：仓库首页点绿色 **Code** 按钮 → **Download ZIP** → 解压后进 `scripts` 文件夹，效果一样。

**出现什么算成功**：文件夹里能看到这两个文件名，且 `.ps1` 的大小在 10 KB 以上。

### 3.2 双击 `install-windows.cmd`

如果 Windows 弹出蓝色的「**Windows 已保护你的电脑**」：

1. 点左边的 **更多信息**
2. 点右下角的 **仍要运行**

（这是因为从网上下载的脚本默认被系统标记为"来历不明"，不是病毒提示。）

然后会弹出一个黑色的 PowerShell 窗口，脚本自己往下跑，依次显示：

```
  ============================================================
  Orbloop Windows 一键安装（检查 Node -> 装 orbloop -> 配 key）
  ============================================================
  >> 第 1 步 / 4：检查 Node.js 是不是已经装好（要求 22 或更高）
  [成功] Node.js v24.14.0（满足 22 以上）
  [成功] npm 11.9.0

  >> 第 2 步 / 4：全局安装 orbloop（连 npm 官方源）
         正在执行：npm i -g orbloop --registry=https://registry.npmjs.org/
         ...（这里是 npm 的原始输出，行数不一定一样）

  >> 第 3 步 / 4：检查 orbloop 是不是真的装好了
  [成功] 已安装 orbloop v1.25.10
  [成功] 命令 orbloop 可用：...

  >> 第 4 步 / 4：配置 DeepSeek API key（模型调用要用它）
  把 key 粘贴到下面按回车（直接按回车 = 先跳过，之后再配）：
  key:
```

到 `key:` 这里会停下来等你。这时候：

- **手里已经有 key**（`sk-` 开头那串）：粘贴进去，回车。
- **还没有 key**：直接按**回车**跳过，等脚本结束，先去第 4 步拿 key，再回第 5 步配。

**出现什么算成功**：窗口最下面出现

```
  ===== 结论：成功 =====
```

并且最后一行提示「按回车键关闭这个窗口」。看完按回车即可。

**出现什么算失败**：窗口最后是 `===== 结论：没有装成功 =====`，并且上面有一段 `[失败] ...` 说明 + npm 的原始输出。处理方式：

1. 把 `npm 的原始输出如下` 后面那几行完整复制下来，对照第 9 步的表；
2. 也可以先自己手动执行下面两条命令，看报什么错（见 3.5）。

### 3.3 这个脚本到底做了什么

| 脚本里的步骤 | 具体动作 | 会不会问你 |
| --- | --- | --- |
| 第 1 步 检查 Node | 读 `node -v`、`npm -v`；低于 22 就停下，告诉你去 nodejs.org 装哪个安装包；**不会**替你装 Node | 不会 |
| 第 2 步 安装 orbloop | 执行 `npm i -g orbloop --registry=https://registry.npmjs.org/` | 不会 |
| 第 3 步 校验 | 执行 `npm ls -g orbloop --depth=0`，确认真的装上了；失败时把 npm 的原话完整打出来 | 不会 |
| 第 4 步 配 key | 如果本机还没有 `DEEPSEEK_API_KEY`，问你要不要现在粘贴；粘了就写进**当前用户**的环境变量 | 会，只问一次 |

另外几条它刻意**不做**的事：

- 不申请管理员权限（不需要提权）
- 不修改系统的「执行策略」（`ExecutionPolicy`），`.cmd` 里用 `-ExecutionPolicy Bypass` 只对这一次生效
- 不自动安装 Node.js，也不装 orbloop 以外的东西（orbloop 自己的依赖由 npm 随包装好）
- 不上传任何东西，也不把 key 写进任何文件夹

重复双击是安全的：已经装过就只检查更新，已经配过 key 就跳过第 4 步。

**为什么需要这些权限**：

- 写 `npm` 的全局安装目录：这个目录在你自己用户目录下（用 `npm config get prefix` 可以看在哪），普通用户就能写，不需要管理员；
- 写「用户级环境变量」：相当于把 key 存在当前 Windows 账户的配置里（`HKEY_CURRENT_USER\Environment`），所以**换一个 Windows 账户就看不到它**，别的账户也看不到你的 key。

如果脚本的**第 2 步**（安装 orbloop）因为权限失败（输出里出现 `EACCES` / `EPERM`），脚本会告诉你两条出路：用管理员终端重跑，或者把 npm 全局目录改到自己有权限的位置。脚本自己不会去提权。

### 3.4 key 的两种存法怎么选

脚本写的是**用户级环境变量**，也就是「永久、对所有文件夹生效」。这是推荐做法。

如果你只想在某个项目里用 key，可以用项目内的 `.env` 文件（见第 5 步写法 B）。两种都配了的话，**环境变量优先**，`.env` 里同名的值不会覆盖它。

### 3.5 不想双击：手动两条命令

在 PowerShell 里一行一行输入、回车：

```powershell
npm i -g orbloop
setx DEEPSEEK_API_KEY "sk-你的key"
```

- 第一条装 orbloop。成功时会出现类似 `added 9 packages in 12s` 或 `changed 9 packages in 6s` 的结尾。
- 第二条把 key 写进用户环境变量。成功时会出现 `成功: 指定的值已得到保存。`（英文系统是 `SUCCESS: Specified value was saved.`）。
- 两条都执行完，**关掉所有 PowerShell 窗口，重新开一个**，才算生效（`setx` 只影响以后新开的窗口）。

---

## 第 4 步 去 DeepSeek 官网注册并拿到 API key

orbloop 默认用 DeepSeek 当模型提供方（请求发到 `https://api.deepseek.com`），所以需要一把 DeepSeek 的 key。

1. 浏览器打开 <https://platform.deepseek.com/>
2. 手机上会看到登录框：填 **+86 手机号** → 点获取**验证码** → 填收到的短信验证码 → 登录。第一次登录就是自动注册。
3. 登录后进到控制台，在**左侧菜单**里找到 **API keys** 并点进去（也可以直接打开 <https://platform.deepseek.com/api_keys>）。
4. 点页面上创建 key 的按钮（文案是 **创建 API key** / **Create new API key** 一类）。
5. 在弹窗里给 key 起个名字，随便填，比如 `orbloop`，然后确认创建。
6. 弹窗里会出现一串 `sk-` 开头的字符串，点旁边的**复制**按钮复制它。

**出现什么算成功**：你手里有了一串 `sk-` 开头、很长的字符串（这串**只完整显示这一次**，先粘到记事本里临时存着）。

7. 顺手确认余额：左侧菜单点「**充值**」（或直接打开 <https://platform.deepseek.com/top_up>），页面能看到余额金额。**新账号没有余额时，orbloop 调用模型会报 402**，所以先充一点。

**没出现怎么办**：
- 看不到 API keys 菜单 → 说明还没登录成功，刷新页面重新登录。
- 创建后弹窗被关掉了、没复制到 → 再创建一把新的即可（旧的那把可以在同一页删掉）。
- 短信收不到 → 换个网络/稍等重试，或者用邮箱方式登录（按页面提示切换）。

**不要把 key 发给任何人**。它等于你账户里的钱。

---

## 第 5 步 把 key 配置好（两种写法，选一种）

如果第 3 步的脚本里已经粘贴过 key，这一步可以跳过，只做最后的「确认配好了」。

### 写法 A：永久环境变量（推荐，一次配好所有文件夹都能用）

在 PowerShell 里输入（把 `sk-你的key` 换成第 4 步拿到的那串，**保留英文双引号**）：

```powershell
setx DEEPSEEK_API_KEY "sk-你的key"
```

**出现什么算成功**：屏幕上出现 `成功: 指定的值已得到保存。`

**然后必须做的一步**：关掉**所有** PowerShell 窗口，重新打开一个，输入：

```powershell
$env:DEEPSEEK_API_KEY
```

**出现什么算成功**：打印出你那串 `sk-...`。打印为空说明没生效（多半是没重开窗口）。

**没出现怎么办**：
- 打印为空 → 重开窗口再试；仍然为空就再执行一次 `setx`，注意 key 两边要有英文双引号，中间不要有空格或换行。
- 提示 `'setx' 不是内部或外部命令` → 现在的窗口不是 CMD/PowerShell 环境，重新从开始菜单打开 PowerShell。
- 想换一把 key：用 `setx` 再写一次就覆盖了。
- 想删掉：开始菜单搜「环境变量」→ **编辑账户的环境变量** → 选中 `DEEPSEEK_API_KEY` → **删除** → 确定。

CMD 里的等价写法（如果你更习惯用 CMD 窗口）：`setx DEEPSEEK_API_KEY "sk-你的key"`，验证用 `echo %DEEPSEEK_API_KEY%`。

### 写法 B：项目内 `.env` 文件（只对某个文件夹生效）

适合「只在一个项目里用这个 key」的情况。

1. 先做第 6 步，建好那个专用的空文件夹（下面以 `C:\Users\你的用户名\orbloop-test` 为例）。
2. 打开**记事本**，输入一行（不要加引号、不要加空格）：

```
DEEPSEEK_API_KEY=sk-你的key
```

3. 记事本菜单 **文件 → 另存为**：
   - 「保存到」选那个文件夹
   - 「文件名」填 `.env`（**开头有个英文句点**，且不要变成 `.env.txt`）
   - 「保存类型」选 **所有文件 (\*.\*)**
   - 「编码」选 **UTF-8**
   - 点保存
4. 如果系统提示"文件名以点开头，可能无法使用"之类 → 选**是/仍要保存**。

**出现什么算成功**：在那个文件夹的 PowerShell 里输入 `Get-Content .env`，能看到 `DEEPSEEK_API_KEY=sk-...` 这一行。

**注意**：
- `.env` 必须放在**你启动 orbloop 时所在的那个文件夹**（也就是工作区根目录），放别处不会被读到。
- 不要把 `.env` 发给别人、上传网盘、提交到 git（项目的 `.gitignore` 默认已忽略 `.env`）。

### 怎么确认 key 真的配好了

不用猜，直接看第 6 步启动时会不会打印下面的红字提示：

```
  ✕ 还没设置访问密钥（API key），启动停在这里
  · 原因：模型调用要靠它确认身份，环境变量和 .env 里都没有
  · 下一步：四选一，先把 sk-你的密钥 换成你自己的密钥，设好后重新运行
  → PowerShell：$env:DEEPSEEK_API_KEY="sk-你的密钥"
```

打印了就是没读到 key（回第 5 步）；没打印、直接出现界面就是配好了。

---

## 第 6 步 先在一个新建的空文件夹里试跑

**为什么要在空文件夹里试**：orbloop 的「工作区」就是你启动它时所在的文件夹。在空文件夹里试，它没有东西可以改坏；等熟悉了再进真正的项目文件夹。

1. 新建一个专用文件夹（在 PowerShell 里执行，或者用资源管理器手动新建都一样）：

```powershell
mkdir "$env:USERPROFILE\orbloop-test"
```

2. 进入这个文件夹：

```powershell
cd "$env:USERPROFILE\orbloop-test"
```

（`cd` 后面这串意思是「C:\Users\你的用户名\orbloop-test」。可以输入 `cd ` 之后按 `Tab` 键自动补全。）

3. 启动：

```powershell
orbloop
```

**出现什么算成功**：屏幕上出现紫蓝色的大字 `ORBLOOP`、版本号、两行模型信息，最后停在一个提示符 `◇ You >`（第 7 步逐行解释）。这时它就等你在 `>` 后面输入要求了。

**没出现怎么办**：
- `'orbloop' 不是内部或外部命令` → 见第 9 步第 1 条。
- 出现红字 `✕ 还没设置访问密钥（API key），启动停在这里` 然后窗口退出 → key 没配好，回第 5 步。
- 没有任何反应、卡住 → 关掉窗口重开，再输一次 `orbloop`；仍是卡住就把输出复制下来对照第 9 步。

**第一次运行后，这个文件夹里会多出两个隐藏文件夹**（资源管理器里默认看不见，`Get-ChildItem -Force` 能看到）：

- `.orbloop\`：这个项目的索引等数据
- `.claude\`：技能（skills）目录

想彻底清掉，直接把整个 `orbloop-test` 文件夹删了就行。

**你的数据存在哪**：

- 会话、配置、记忆：`C:\Users\你的用户名\.orbloop\`
- 项目级索引：`<你启动时所在的那个文件夹>\.orbloop\`

---

## 第 7 步 首次界面每一行是什么

启动成功后，从上往下会看到这些（颜色、宽度可能随窗口不同而略有差别）：

```
   ____  _____  ____  _      ____   ____  _____
  / __ \|  __ \|  _ \| |    / __ \ / __ \|  __ \
 | |  | | |__) | |_) | |   | |  | | |  | | |__) |
 | |  | |  _  /|  _ <| |   | |  | | |  | |  ___/
 | |__| | | \ \| |_) | |___| |__| | |__| | |
  \____/|_|  \_\____/|______\____/ \____/|_|
  ═══════════════════════════════════════════════════════════════
  Orbloop v1.25.10 — a local-first coding agent for your terminal

当前工作区：C:\Users\<你的用户名>\orbloop-test
  · 这个目录还没有项目文件，可以直接照着问：
    "做一个记账网页，双击就能打开，不用装任何东西"
    "帮我用 Node.js 写一个 hello world，并运行它"
    "初始化一个 git 仓库，加一个 README 文件"
Coordinator: deepseek/deepseek-v4-pro | Worker: deepseek/deepseek-v4-flash
Tools: 38 built-in | Skills: 0 installed | Project: 0 files
                                                  ◎ [idle] ░░░░░░░░░░
◇ You >
```

逐行含义：

1. **紫/蓝色大字 `ORBLOOP`**：logo，纯装饰。
2. **`═══════` 分隔线**：也是装饰。
3. **`Orbloop v1.25.10 — a local-first coding agent for your terminal`**：你的版本号。以后升级了这里会变。
4. **`当前工作区：C:\Users\...\orbloop-test`**：它把你的启动文件夹当成工作区（读写都在这里）。所以启动前先 `cd` 到项目目录；如果这里是磁盘根目录、用户目录或系统目录，它会在上面多打几行警告。
5. **`· 这个目录还没有项目文件…` + 三条例句**：只会在这个文件夹第一次启动、而且里面没有文件时出现；照着改一句就能试。有项目文件后不会再显示。
6. **`Coordinator: deepseek/deepseek-v4-pro | Worker: deepseek/deepseek-v4-flash`**：它内部有两个角色，以及各自用的模型。Coordinator 负责听你的要求、拆成步骤、调度；Worker 负责具体动手（读文件、改文件、跑命令）。两者都由你配置的那一个 provider 提供。
7. **`Tools: 38 built-in | Skills: 0 installed | Project: 0 files`**：可用内置工具数量 / 已安装技能数量 / 当前文件夹扫描到的文件数（空文件夹所以是 0）。
8. **右边 `◎ [idle] ░░░░░░░░░░`**：状态条。`idle` = 空闲等指令；它在思考或干活时会变成别的状态。后面那排格子是**上下文用量**，越满说明这次对话塞进去的内容越接近上限（快满时它会自动压缩历史）。
9. **`◇ You >`**：提示符。要它干什么，就在这后面输入，回车发送。

---

## 第 8 步 几个最常用的操作和退出

### 直接用中文说你要什么

不用记什么特殊语法，像跟人说话一样，例如（在 `◇ You >` 后面输入后回车）：

```
这个文件夹里有什么文件？
```

```
帮我新建一个 hello.txt，里面写一行 hello
```

```
读一下 README.md，用中文告诉我它是干什么的
```

### 权限确认弹窗怎么回

它要**写文件或执行命令**之前，会先问你一句（这是它的安全闸门）：

```
  ⚠ Allow write? {"path":"hello.txt","content":"hello"}                     
  [y]es / [a]lways / [A]ll / [n]o:
```

- `y`：**只允许这一次**
- `a`：**这个工具**在本次会话里以后都允许（不再问）
- `A`：本次会话里**所有**工具都允许（最省事也最危险，不熟就别按）
- `n`：拒绝，它不会做这个动作

**只按一个字母就行，不用回车**（按完它自己往下走）。

看不懂弹窗时：先看后面那行 JSON 里的 `path`（要动的文件）和 `command`（要跑的命令），确认没问题再按 `y`；不确定就按 `n`。

### 几个常用斜杠命令

在 `◇ You >` 后面输入（这类以 `/` 开头的命令不需要权限确认）：

| 输入 | 作用 |
| --- | --- |
| `/help` | 列出所有命令 |
| `/memory` | 看它记住了你什么（工作记忆 / 长期记忆条数） |
| `/sessions` | 看最近的会话记录 |
| `/checkpoint` | 给当前会话存一个存档点 |
| `/clear` | 清屏（不清会话） |
| `/exit` 或 `/quit` | 保存并退出 |

### 退出和中断

- **退出**：输入 `/exit` 回车。它会打印类似 `Saved · orbloop continue 20261227-154738-ec55` 的一行，说明会话已保存。
- **下次接着聊**：在同一个文件夹里执行 `orbloop continue 20261227-154738-ec55`（把 ID 换成上面那行里的）。
- **`Ctrl+C`**：
  - 它正在干活 / 正在思考时按一次 = **打断当前动作**，人还在（回到 `◇ You >`）；
  - 空闲时按一次 = **保存并退出**（和 `/exit` 一样）。

---

## 第 9 步 常见错误 → 原因 → 怎么修

| 你在屏幕上看到 | 原因 | 怎么修 |
| --- | --- | --- |
| `'orbloop' 不是内部或外部命令，也不是可运行的程序或批处理文件。` | 还没装成功；或装成功了但这个窗口是装之前开的；或 npm 的全局目录不在 PATH 里 | 先关掉窗口重开一个再试。仍然报错就执行 `where orbloop`：<br>· 有路径 → 直接重开窗口即可；<br>· 没路径 → 重跑第 3 步脚本，或执行 `npm i -g orbloop`；<br>· 装完仍没路径 → 执行 `npm config get prefix` 看全局目录在哪，手动把它加进 PATH 后重开窗口 |
| `✕ 还没设置访问密钥（API key），启动停在这里`，然后窗口自己关掉（退出码 1） | 没配置 key；或配了但当前窗口没刷新；或 `.env` 不在启动时所在的文件夹里 | `setx` 之后必须**重开窗口**；用 `.env` 的话确认它就在你 `cd` 进去的那个文件夹里；用 `$env:DEEPSEEK_API_KEY`（PowerShell）或 `echo %DEEPSEEK_API_KEY%`（CMD）验证是否读到 |
| `✕ 还没有可用的模型服务商，启动停在这里` | providers 为空，或其中没有一项的 key 能解析出来 | 按屏幕提示在 `.orbloop\config.yaml` 的 `providers` 里补一项；如果用 OpenAI/硅基流动等其他服务商，`apiKey` 写 `${OPENAI_API_KEY}` 等并设置对应环境变量即可（不要求 `DEEPSEEK_API_KEY`） |
| `⚠ 输入不会回显，也没有提示符，看起来像卡住了` | 通过管道、后台或部分编辑器面板启动，stdin 不是真终端 | 换一个 PowerShell 窗口重新运行 `orbloop`；管道输入仍会逐行读取，只是没有回显和提示符 |
| `✕ Authentication failed: 401 Authentication Fails, Your api key: ****xxxx is invalid` | key 不对：复制漏了字符、key 已被删除、或者粘到了引号/空格 | 去 <https://platform.deepseek.com/api_keys> 重新创建一把，用 `setx DEEPSEEK_API_KEY "sk-新的key"` 覆盖，**重开窗口**再启动 |
| `402`、`Insufficient Balance`（余额不足） | DeepSeek 账户没钱了 | 去 <https://platform.deepseek.com/top_up> 充值。这个错误它**不会**重试，充完值重开一次对话即可 |
| 中文显示成乱码、方块、问号 | 老式控制台的代码页/字体不支持 UTF-8 | 优先用 **Windows Terminal**（开始菜单搜 Terminal）。或在启动前执行 `chcp 65001`；PowerShell 里也可以先执行 `[Console]::OutputEncoding=[Text.Encoding]::UTF8`。字体换成 `Cascadia Mono` 或 `Consolas` |
| 弹窗 `⚠ Allow ...? [y]es / [a]lways / [A]ll / [n]o`，不知道按哪个 | 它在请求你允许做某个动作（写文件 / 执行命令） | 它就是「允许这一次 / 这个工具以后都允许 / 全部允许 / 拒绝」。看清后面的 `path`、`command`：认可就按 `y`，只想给它一次机会就按 `y` 而不是 `a`，拿不准按 `n` |
| `⟳ 550 status code (no body)` / `⟳ Root cause: Transient provider error — retrying in 1.0s (1/3)` | 网络抖动或提供商临时故障，它在自动重试（最多 3 次） | 一般等它自己重试就好；连续失败再检查网络/代理，或稍后再试 |
| `npm ERR! code EACCES` / `EPERM` / `拒绝访问` | 当前用户没权限写 npm 全局目录 | 用管理员身份打开 PowerShell 再跑脚本；或执行 `npm config set prefix "$env:APPDATA\npm"` 换到自己有权限的目录（之后要把该目录加进 PATH） |
| `npm ERR! code E404` | npm 指向了一个没有 orbloop 的源（被改成内网源/镜像） | 执行 `npm config get registry` 看当前源；直接用官方源安装：`npm i -g orbloop --registry=https://registry.npmjs.org/` |
| `npm ERR! code ETIMEDOUT` / `ECONNRESET` / `ENOTFOUND` | 网络不通或被代理拦了 | 先用浏览器打开 <https://registry.npmjs.org/> 确认能访问；检查 `npm config get proxy` 是否配错；换个网络重试 |
| `Orbloop dependencies are missing (tsx not installed).` | 安装包不完整（下载中断过） | 重新装一次：`npm i -g orbloop`（必要时先 `npm uninstall -g orbloop`） |
| 脚本窗口一闪就没了 | 双击的是 `.ps1`，或 `.ps1` 没和 `.cmd` 放在一起 | 双击 **`install-windows.cmd`**，并确认同文件夹里有 `install-windows.ps1` |

---

## 第 10 步 安全与边界（请务必看）

1. **工作区 = 你启动 orbloop 时所在的文件夹。** 它对文件的读写、命令的执行都以这里为范围：越出这个范围的写操作会单独再问你一次，系统目录（如 `C:\Windows`）会被直接拒绝。
2. **别在这些地方启动**：`C:\` 根目录、桌面、下载文件夹、`C:\Windows`、`C:\Program Files`。先在专用空文件夹里试，例如 `C:\Users\你的用户名\orbloop-test`。
3. **它会在你允许后读写文件、执行命令。** 那个 `[y]es / [a]lways / [A]ll / [n]o` 弹窗就是你唯一的闸门：不认识的、看不懂的，按 `n` 拒绝，然后换个说法让它只做你明确要的那件事。按 `A`（全部允许）请慎用。
4. **数据留在本机，但推理请求会发出去。** 会话、配置、记忆都在 `C:\Users\你的用户名\.orbloop\`，项目索引在 `<你的文件夹>\.orbloop\`；但模型推理是发往**你自己配置的那个 provider**（默认是 DeepSeek 的 `https://api.deepseek.com`）——你输入的内容、它读到的相关文件片段会随请求一起发出去。涉密、涉及个人隐私的内容不要喂给它。
5. **key 等于你账户里的余额。** 不要贴到聊天群、issue、截图里，不要提交到 git 仓库。怀疑泄露就去 <https://platform.deepseek.com/api_keys> 删掉重建。
6. **不需要管理员权限。** 装 Node.js 时需要一次「用户账户控制」确认，那是 Node.js 安装包本身的要求；orbloop 和这个安装脚本都不需要管理员。某条命令因为权限失败是正常的，不要为了让它过而长期用管理员窗口。

---

## 附：想在浏览器界面里用（可选，不影响上面的用法）

orbloop 还有一个网页版界面。用 npm 安装的用户只有这一个图形入口（Electron 桌面端只随源码仓库提供，不随 npm 包发布）。

1. 先查包装在哪：

```powershell
npm root -g
```

它会打印一个目录，例如 `D:\Tools\nodejs\node_global\node_modules`。

2. 用这个路径启动（`--open` 会自动打开浏览器）：

```powershell
node "$(npm root -g)\orbloop\desktop\server.mjs" --open
```

**出现什么算成功**：终端里打印

```
Orbloop desktop (local only)
  http://127.0.0.1:56102/?token=...
  workspace: <你的工作区路径>
```

并且浏览器自动打开这个地址。这个地址带一个 token，只给本机用，别把它发出去。

3. 关掉：在那个终端窗口按 `Ctrl+C`；浏览器标签页直接关掉即可。

需要 Node 和 key 都已经配好；key 没配时它会报 `engine exited while waiting for ready` 然后退出——先回去做第 5 步。
