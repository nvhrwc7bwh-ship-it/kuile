# ============================================================================
# 亏了 · 本地调试环境 · 自测脚本
# ----------------------------------------------------------------------------
# 【怎么用】
#   在 PowerShell 里运行：  .\test-local.ps1
#
# 【测什么】（5 项，全过说明本地环境完全可用）
#   ① 后端进程活着吗
#   ② 数据库连上了吗（隧道通了吗）
#   ③ 测试账号通道能用吗（能拉到 10 个测试号）
#   ④ 用测试号登录，能拿到 token 吗
#   ⑤ 拿 token 能查到广场数据吗
#
# 【怎么看结果】
#   每项后面有 [通过] / [失败] / [跳过]
#   出现 [失败] 时，脚本会直接告诉你下一步该干什么。
# ============================================================================

$ErrorActionPreference = 'Continue'
$BASE = 'http://127.0.0.1:3000/api'

function Say ($msg) { Write-Host $msg }
function Ok   ($msg) { Write-Host "  [通过] $msg" -ForegroundColor Green }
function Bad  ($msg) { Write-Host "  [失败] $msg" -ForegroundColor Red }
function Skip ($msg) { Write-Host "  [跳过] $msg" -ForegroundColor Yellow }
function Hint ($msg) { Write-Host "        -> $msg" -ForegroundColor DarkYellow }

Say ""
Say "==========================================="
Say "  亏了 · 本地环境自测"
Say "==========================================="
Say ""

# ---------------------------------------------------------------------------
# ① 后端活着吗
# ---------------------------------------------------------------------------
Say "[1/5] 后端健康检查"
$health = $null
try {
    $health = Invoke-RestMethod -Uri "$BASE/health" -TimeoutSec 10
    if ($health.code -eq 0) {
        Ok "后端活着（版本 $($health.data.version)，环境 $($health.data.env)）"
    } else {
        Bad "后端返回了错误：$($health.msg)"
    }
} catch {
    Bad "连不上后端：$($_.Exception.Message)"
    Hint "检查后端窗口（窗口 B）还开着吗？"
    Hint "手动再试：curl.exe $BASE/health"
    Say ""
    exit 1
}

# ---------------------------------------------------------------------------
# ② 数据库
# ---------------------------------------------------------------------------
Say "[2/5] 数据库连接"
if ($health.data.db -eq $true) {
    Ok "数据库连上了（SSH 隧道正常）"
} else {
    Bad "数据库连不上 —— SSH 隧道断了"
    Hint "重开隧道：ssh -N -L 13306:127.0.0.1:3306 ubuntu@你的服务器IP"
    Hint "验证隧道：Test-NetConnection -ComputerName 127.0.0.1 -Port 13306"
    Say ""
    exit 1
}

# ---------------------------------------------------------------------------
# ③ 测试账号列表
# ---------------------------------------------------------------------------
Say "[3/5] 测试账号通道"
$accounts = $null
try {
    $r = Invoke-RestMethod -Uri "$BASE/test/accounts" -TimeoutSec 10
    if ($r.code -eq 0 -and $r.data -and $r.data.Count -gt 0) {
        $accounts = $r.data
        Ok "拿到 $($accounts.Count) 个测试账号"
        Write-Host "        （如 $($accounts[0].id) / $($accounts[0].nickname)）" -ForegroundColor DarkGray
    } else {
        Bad "拿不到测试账号（CODE=$($r.code)）"
        Hint "检查 .env 里有没有 TEST_MODE=true"
    }
} catch {
    Bad "调用失败：$($_.Exception.Message)"
    Hint "检查 .env 里有没有 TEST_MODE=true"
}

# ---------------------------------------------------------------------------
# ④ 测试账号登录
# ---------------------------------------------------------------------------
Say "[4/5] 测试账号登录"
$token = $null
if ($accounts -and $accounts.Count -gt 0) {
    $uid = $accounts[0].id
    try {
        # 中文参数名要做 URL 编码
        $enc  = [System.Uri]::EscapeDataString('测试账号编号')
        $body = @{ '测试账号编号' = $uid }
        $login = Invoke-RestMethod -Uri "$BASE/test/login?$enc=$uid" -Method Post `
                              -ContentType 'application/json' `
                              -Body ($body | ConvertTo-Json) -TimeoutSec 10
        if ($login.code -eq 0 -and $login.data.token) {
            $token = $login.data.token
            $short = if ($token.Length -gt 20) { $token.Substring(0, 20) } else { $token }
            Ok "登录成功，拿到 token（前 20 位：$short…）"
        } else {
            Bad "登录失败：$($login.msg)"
        }
    } catch {
        Bad "登录调用失败：$($_.Exception.Message)"
    }
} else {
    Skip "没有可用测试账号，跳过"
}

# ---------------------------------------------------------------------------
# ⑤ 带 token 查广场
# ---------------------------------------------------------------------------
Say "[5/5] 带 token 查广场数据"
if ($token) {
    try {
        $flags = Invoke-RestMethod -Uri "$BASE/flags?page=1&size=5" `
                                 -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 10
        if ($flags.code -eq 0) {
            $n = 0
            if ($flags.data) {
                if ($flags.data.items) { $n = $flags.data.items.Count }
                elseif ($flags.data.Count -ne $null) { $n = $flags.data.Count }
            }
            Ok "广场接口正常，返回 $n 条 Flag"
        } else {
            Bad "广场接口返回错误：$($flags.msg)"
        }
    } catch {
        Bad "调用失败：$($_.Exception.Message)"
    }
} else {
    Skip "没有 token，跳过"
}

Say ""
Say "==========================================="
Say "  自测结束"
Say "==========================================="
Say ""
Say "全部 [通过] -> 本地环境可用，去微信开发者工具里调试吧。"
Say ""
