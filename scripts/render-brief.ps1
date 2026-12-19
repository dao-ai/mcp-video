param(
  [string]$Date = (Get-Date -Format 'yyyy-MM-dd'),
  [switch]$Force,
  [switch]$DryRun,
  [switch]$KeepServer,
  [switch]$NoVoice,
  [switch]$NoBgm,
  [switch]$NoPush,
  [switch]$NoPack,
  [switch]$Douyin,
  [string]$TargetSec = '',
  [string]$BgmPath = '',
  [string]$BgmVolume = '0.25'
)

# 每日「机枢日报」→ 竖版视频：解析 md → 旁白与镜头时长 → 渲染页面 → ffmpeg 出片
# 用法： powershell -ExecutionPolicy Bypass -File E:\ai\mcp-video\scripts\render-brief.ps1
# 退出码：0 成功或已出过片；3 缺日报；4 渲染失败；5 依赖缺失

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 默认用 OEM 代码页解码子进程输出，中文会变乱码（璋锋瓕…），这里强制 UTF-8
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch { }
$ProjectDir = 'E:\ai\mcp-video'
$NextDir = 'E:\ai\mcp-video\site'
$OutputDir = Join-Path $ProjectDir 'renders'
$LogDir = Join-Path $ProjectDir 'logs'
$LogFile = Join-Path $LogDir ("brief-video-{0}.log" -f (Get-Date -Format 'yyyyMMdd'))
$LockFile = Join-Path $LogDir (".brief-video-{0}.done" -f $Date)
$MdPath = "E:\ai\ainews\公众号\$Date-机枢日报.md"
$BaseUrl = 'http://localhost:3000'
$PagePath = '/render/brief'

New-Item -ItemType Directory -Force -Path $LogDir, $OutputDir | Out-Null
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Log([string]$Message) {
  $line = "[{0}] {1}`r`n" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  [IO.File]::AppendAllText($LogFile, $line, $Utf8)
  Write-Output $Message
}

function Find-Node {
  # 先认真装路径：交互 shell 里的 node 可能是豆包沙箱运行时，服务账户/计划任务下拿不到
  foreach ($p in @('E:\Program Files\nodejs\node.exe', 'C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\nvm\nodejs\node.exe")) {
    if (Test-Path $p) { return $p }
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and ($cmd.Source -notlike '*sandbox_runtime*')) { return $cmd.Source }
  return $null
}

function Test-Server {
  try {
    $r = Invoke-WebRequest -Uri "$BaseUrl$PagePath" -TimeoutSec 45 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

try {
  Write-Log "=== 晨报视频开始 · 日期 $Date ==="

  if ((Test-Path $LockFile) -and (-not $Force)) {
    Write-Log "今日已出片（$LockFile），跳过。需要重出加 -Force"
    exit 0
  }
  if (-not (Test-Path $MdPath)) {
    Write-Log "缺日报：$MdPath，等生成后再跑"
    exit 3
  }

  $node = Find-Node
  if (-not $node) { Write-Log "找不到 node.exe"; exit 5 }
  $npm = Join-Path (Split-Path $node) 'npm.cmd'

  $env:VIDEO_MCP_BASE_URL = $BaseUrl
  $env:VIDEO_MCP_OUTPUT_DIR = $OutputDir
  $env:BRIEF_JSON = Join-Path $ProjectDir 'data\brief-latest.json'

  # 1. 解析日报
  Push-Location $ProjectDir
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'   # 原生命令往 stderr 写进度时，Stop 会把每一行当成异常
  try {
    $json = & $node 'scripts\brief-json.mjs' --date $Date 2>&1 | Out-String
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $oldEap
    Pop-Location
  }
  if ($code -ne 0) {
    Write-Log "解析日报失败（exit $code）：$json"
    exit 4
  }
  Write-Log ("解析完成：" + ($json -replace '\s+', ' ').Trim())

  if ($DryRun) {
    Write-Log 'DryRun：数据已生成，跳过渲染'
    exit 0
  }

  # 1.5 旁白与镜头时长（edge-tts，免费；失败则退回纯字卡版）
  $narrationPath = $null
  if (-not $NoVoice) {
    $voiceJson = Join-Path $LogDir 'brief-narrate-last.json'
    $voiceErr = Join-Path $LogDir 'brief-narrate-last.err.log'
    Push-Location $ProjectDir
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $narrateArgs = @('scripts\narrate.mjs', '--date', $Date)
      if ($TargetSec) { $narrateArgs += @('--target', $TargetSec) }
      & $node @narrateArgs 1> $voiceJson 2> $voiceErr
      $voiceCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $oldEap
      Pop-Location
    }
    $voiceOut = if (Test-Path $voiceJson) { Get-Content $voiceJson -Raw -Encoding UTF8 } else { '' }
    if ($voiceCode -eq 0) {
      try {
        $narrationPath = (Get-Content (Join-Path $ProjectDir 'data\brief-latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).narration.path
      } catch { $narrationPath = $null }
      $voiceSum = try { $voiceOut | ConvertFrom-Json } catch { $null }
      if ($voiceSum) {
        Write-Log ("旁白合成完成：{0} 段 · {1}s · 音色 {2} {3}" -f $voiceSum.blocks, $voiceSum.durationSec, $voiceSum.voice, $voiceSum.rate)
      } else {
        Write-Log ("旁白合成完成：" + ($voiceOut -replace '\s+', ' ').Trim())
      }
      $segLines = if (Test-Path $voiceErr) { (Get-Content $voiceErr -Encoding UTF8 | Where-Object { $_ -match '镜头' }) -join '；' } else { '' }
      if ($segLines) { Write-Log ("各段时长：" + $segLines) }
    } else {
      $tail = if (Test-Path $voiceErr) { (Get-Content $voiceErr -Tail 5 -Encoding UTF8) -join ' | ' } else { '' }
      Write-Log ("旁白合成失败（exit $voiceCode），改出纯字卡版：$tail")
    }
  } else {
    Write-Log 'NoVoice：跳过旁白，出纯字卡版'
  }

  # 2. 确保 Next.js 服务在跑
  $serverStarted = $false
  if (-not (Test-Server)) {
    Write-Log "Next.js 未响应，启动 dev server（$NextDir）"
    $devOut = Join-Path $LogDir 'next-dev.log'
    $devErr = Join-Path $LogDir 'next-dev.err.log'
    $proc = Start-Process -FilePath $npm -ArgumentList 'run', 'dev' -WorkingDirectory $NextDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $devOut -RedirectStandardError $devErr
    $serverStarted = $true
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Seconds 5
      if (Test-Server) { $ready = $true; break }
    }
    if (-not $ready) {
      Write-Log 'dev server 120 秒内没起来，退出（见 logs\next-dev.err.log）'
      exit 4
    }
    Write-Log "dev server 就绪（PID $($proc.Id)）"
  } else {
    Write-Log 'dev server 已在运行，直接复用'
  }

  # 3. 出片（stdout 拿 JSON 回执，stderr 落文件）
  $jsonOut = Join-Path $LogDir 'brief-render-last.json'
  $errOut = Join-Path $LogDir 'brief-render-last.err.log'
  $renderArgs = @('dist\index.js', 'render', '--page', $PagePath, '--duration', 'auto', '--fps', '30', '--size', 'vertical', '--name', "brief-$Date", '--out-dir', $OutputDir)
  if ($narrationPath) { $renderArgs += @('--audio', $narrationPath) }
  $bgmPath = if ($BgmPath) { $BgmPath } else { Join-Path $ProjectDir 'assets\bgm\tech-news.m4a' }
  if (-not $NoBgm -and (Test-Path $bgmPath)) {
    $renderArgs += @('--bgm', $bgmPath, '--bgm-volume', $BgmVolume)
    Write-Log ("BGM：{0}（增益 {1}）" -f (Split-Path $bgmPath -Leaf), $BgmVolume)
  } elseif (-not $NoBgm) {
    Write-Log "BGM 文件缺失（$bgmPath），本次不垫乐"
  }
  # 2.5 预热页面：刚拉起的 dev server 首次访问要现编译，不预热的话
  # `--duration auto` 会读不到 window.__meta.durationSec 直接退出码 3
  $warmUrl = "http://localhost:3000$PagePath"
  for ($w = 1; $w -le 10; $w++) {
    try {
      $null = Invoke-WebRequest -Uri $warmUrl -UseBasicParsing -TimeoutSec 30
      Write-Log "页面已预热（$warmUrl）"
      break
    } catch {
      if ($w -eq 10) { Write-Log "预热 10 次仍未成功，继续尝试出片" } else { Start-Sleep -Seconds 3 }
    }
  }
  Start-Sleep -Seconds 2

  Push-Location $ProjectDir
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $attempt = 0
  do {
    $attempt++
    try {
      & $node @renderArgs 1> $jsonOut 2> $errOut
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = 'Continue'
    }
    if ($code -eq 3 -and $attempt -lt 3) {
      Write-Log "渲染退出码 3（页面时钟未就绪），10 秒后重试（第 $attempt 次）"
      Start-Sleep -Seconds 10
      try { $null = Invoke-WebRequest -Uri $warmUrl -UseBasicParsing -TimeoutSec 30 } catch { }
    }
  } while ($code -eq 3 -and $attempt -lt 3)
  $ErrorActionPreference = $oldEap
  Pop-Location
  $renderOut = if (Test-Path $jsonOut) { Get-Content $jsonOut -Raw -Encoding UTF8 } else { '' }
  Write-Log "渲染退出码 $code"
  if ($code -ne 0) {
    $tail = if (Test-Path $errOut) { (Get-Content $errOut -Tail 5 -Encoding UTF8) -join ' | ' } else { '' }
    Write-Log "渲染失败：$tail"
    exit 4
  }

  $result = $null
  try { $result = $renderOut | ConvertFrom-Json } catch { }
  if (-not $result -or -not $result.output) {
    Write-Log "渲染回执无法解析：$renderOut"
    exit 4
  }
  if (-not (Test-Path $result.output)) {
    Write-Log "回执里有路径但文件不存在：$($result.output)"
    exit 4
  }

  $sizeMB = [math]::Round((Get-Item $result.output).Length / 1MB, 2)
  Set-Content -Path $LockFile -Value ("{0}`t{1}" -f $Date, $result.output) -Encoding UTF8
  Write-Log ("出片完成：{0} · {1} MB · {2} 帧 · 耗时 {3}s" -f $result.output, $sizeMB, $result.frames, $result.elapsedSec)

  # 3.5 同步出一张竖版封面（静态页 /render/cover，失败不影响成片）
  try {
    $coverJson = Join-Path $LogDir 'brief-cover-last.json'
    $coverErr = Join-Path $LogDir 'brief-cover-last.err.log'
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location $ProjectDir
    try {
      & $node 'dist\index.js' 'still' '--page' '/render/cover' '--size' 'vertical' '--name' "brief-$Date-cover" '--out-dir' $OutputDir 1> $coverJson 2> $coverErr
      $coverCode = $LASTEXITCODE
    } finally {
      Pop-Location
      $ErrorActionPreference = $oldEap
    }
    if ($coverCode -eq 0 -and (Test-Path $coverJson)) {
      $cover = (Get-Content $coverJson -Raw -Encoding UTF8 | ConvertFrom-Json).output
      Write-Log ("封面已出：{0}" -f $cover)
      Add-Content -Path $LockFile -Value ("cover`t{0}" -f $cover) -Encoding UTF8
    } else {
      $tail = if (Test-Path $coverErr) { (Get-Content $coverErr -Tail 3 -Encoding UTF8) -join ' | ' } else { '' }
      Write-Log ("封面生成失败（exit $coverCode），成片不受影响：$tail")
    }
  } catch {
    Write-Log ("封面生成异常，成片不受影响：" + $_.Exception.Message)
  }

  # 3.6 推送：飞书视频消息 + 云盘归档（失败只记日志，成片和锁已写好）
  if (-not $NoPush) {
    try {
      $pushJson = Join-Path $LogDir 'brief-push-last.json'
      $pushErr = Join-Path $LogDir 'brief-push-last.err.log'
      $pushArgs = @('scripts\push-brief.mjs', '--video', $result.output, '--date', $Date)
      if ($cover -and (Test-Path $cover)) { $pushArgs += @('--cover', $cover) }
      $oldEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      Push-Location $ProjectDir
      try {
        & $node @pushArgs 1> $pushJson 2> $pushErr
        $pushCode = $LASTEXITCODE
      } finally {
        Pop-Location
        $ErrorActionPreference = $oldEap
      }
      $push = $null
      try { $push = Get-Content $pushJson -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
      if ($pushCode -eq 0 -and $push.ok) {
        Write-Log ("已推送飞书：{0}（消息 {1}）" -f $push.message.chatId, $push.message.messageId)
        if ($push.archive.video.url) { Write-Log ("云盘链接（成片）：" + $push.archive.video.url) }
        if ($push.archive.cover.url) { Write-Log ("云盘链接（封面）：" + $push.archive.cover.url) }
        if ($push.archive.video.url) { Add-Content -Path $LockFile -Value ("push`t{0}" -f $push.archive.video.url) -Encoding UTF8 }
      } else {
        $why = if ($push -and $push.message.error) { $push.message.error } elseif (Test-Path $pushErr) { (Get-Content $pushErr -Tail 3 -Encoding UTF8) -join ' | ' } else { "exit $pushCode" }
        Write-Log ("推送失败，成片不受影响：$why")
      }
    } catch {
      Write-Log ("推送异常，成片不受影响：" + $_.Exception.Message)
    }
  }

  # 3.7 发布包：成片 + 封面 + 标题 + 简介 + 标签 + 上传清单（手动发抖音/视频号用）
  if (-not $NoPack) {
    try {
      $packJson = Join-Path $LogDir 'brief-pack-last.json'
      $packErr = Join-Path $LogDir 'brief-pack-last.err.log'
      $packArgs = @('scripts\publish-pack.mjs', '--video', $result.output, '--date', $Date, '--zip')
      if ($cover -and (Test-Path $cover)) { $packArgs += @('--cover', $cover) }
      $oldEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      Push-Location $ProjectDir
      try {
        & $node @packArgs 1> $packJson 2> $packErr
        $packCode = $LASTEXITCODE
      } finally {
        Pop-Location
        $ErrorActionPreference = $oldEap
      }
      $pack = $null
      try { $pack = Get-Content $packJson -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
      if ($packCode -eq 0 -and $pack.ok) {
        Write-Log ("发布包已生成：{0}" -f $pack.zip)
        Add-Content -Path $LockFile -Value ("pack`t{0}" -f $pack.zip) -Encoding UTF8
        $packDir = $pack.dir
      } else {
        $tail = if (Test-Path $packErr) { (Get-Content $packErr -Tail 3 -Encoding UTF8) -join ' | ' } else { '' }
        Write-Log ("发布包生成失败（exit $packCode），不影响成片：$tail")
      }
    } catch {
      Write-Log ("发布包异常，不影响成片：" + $_.Exception.Message)
    }
  }

  # 3.8 抖音开放平台发布（需要 client_key/client_secret 与 video.create.bind 权限，未配就跳过）
  if ($Douyin) {
    $tokenFile = Join-Path $ProjectDir 'config\douyin-token.json'
    if (-not (Test-Path $tokenFile) -and -not ($env:DOUYIN_CLIENT_KEY -and $env:DOUYIN_CLIENT_SECRET)) {
      Write-Log '抖音发布跳过：没有授权令牌（先跑 scripts\douyin-publish.mjs auth-url → auth --code）'
    } elseif (-not $packDir -or -not (Test-Path $packDir)) {
      Write-Log '抖音发布跳过：没有可用的发布包目录'
    } else {
      try {
        $dyJson = Join-Path $LogDir 'brief-douyin-last.json'
        $dyErr = Join-Path $LogDir 'brief-douyin-last.err.log'
        $oldEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        Push-Location $ProjectDir
        try {
          & $node 'scripts\douyin-publish.mjs' 'upload' '--from-pack' $packDir 1> $dyJson 2> $dyErr
          $dyCode = $LASTEXITCODE
        } finally {
          Pop-Location
          $ErrorActionPreference = $oldEap
        }
        $dy = $null
        try { $dy = Get-Content $dyJson -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
        if ($dyCode -eq 0 -and $dy.ok) {
          Write-Log ("抖音已发布：item_id {0}" -f $dy.itemId)
          Add-Content -Path $LockFile -Value ("douyin`t{0}" -f $dy.itemId) -Encoding UTF8
        } else {
          $tail = if (Test-Path $dyErr) { (Get-Content $dyErr -Tail 3 -Encoding UTF8) -join ' | ' } else { "exit $dyCode" }
          Write-Log ("抖音发布失败，不影响成片：$tail")
        }
      } catch {
        Write-Log ("抖音发布异常，不影响成片：" + $_.Exception.Message)
      }
    }
  }

  if ($serverStarted -and (-not $KeepServer)) {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
      Where-Object { $_.CommandLine -like "*$NextDir*" } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Log '已停掉本次拉起的 dev server'
  }
  exit 0
} catch {
  Write-Log ("异常：" + $_.Exception.Message)
  exit 4
}
