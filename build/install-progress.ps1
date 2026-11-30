# Agent Deck 설치 진행 화면.
# 설치 파일이 이 창을 띄우고 자신은 화면 없이 설치한다. 여기서는 풀리고 복사되는 파일의 크기를 재서 진행률을 보여 준다.
# 색은 콘솔 기본 16색과 배경색 칸만 쓴다(글꼴이나 터미널 종류에 따라 깨지지 않게).
param(
  [string]$Dir,        # 설치 폴더
  [string]$Temp,       # 설치 파일이 압축을 푸는 임시 폴더
  [string]$Done,       # 설치가 끝나면 생기는 표시 파일
  [string]$Ready,      # 이 창이 떴다고 설치 파일에 알리는 표시 파일
  [string]$Skip,       # 설치 파일이 기다리다 포기했을 때 생기는 표시 파일(그러면 바로 닫는다)
  [string]$Exe,        # 설치된 실행 파일
  [int]$InstallerPid,  # 설치 파일의 프로세스
  [int]$TotalKb = 370000,
  [string]$Version = ''
)

$ErrorActionPreference = 'SilentlyContinue'
if ($Skip -and (Test-Path -LiteralPath $Skip)) { exit }
if ($Ready) { Set-Content -LiteralPath $Ready -Value '1' }
$Host.UI.RawUI.WindowTitle = 'Agent Deck 설치'
try { [Console]::CursorVisible = $false } catch {}
try {
  $size = $Host.UI.RawUI.WindowSize
  $size.Width = 72; $size.Height = 20
  $Host.UI.RawUI.WindowSize = $size
} catch {}
Clear-Host

$BarWidth = 50
$Colors = @('DarkCyan', 'Cyan', 'Blue', 'DarkMagenta', 'Magenta')
$Steps = @('준비', '파일 풀기', '파일 복사', '바로가기 만들기')

# 화면에서 차지하는 칸 수(한글 등은 두 칸).
function Get-Cells([string]$Text) {
  $n = 0
  foreach ($ch in $Text.ToCharArray()) { if ([int]$ch -ge 0x1100) { $n += 2 } else { $n += 1 } }
  return $n
}

$BlockWidth = $BarWidth + 6   # 막대와 퍼센트를 합친 폭. 모든 줄을 이 폭의 가운데 묶음에 맞춘다.
$Rows = 12                    # 그리는 내용의 전체 줄 수

function Get-Origin {
  $w = 72; $h = 20
  try { $w = [Console]::WindowWidth; $h = [Console]::WindowHeight } catch {}
  return @{ Left = [Math]::Max(0, [int](($w - $BlockWidth) / 2)); Top = [Math]::Max(0, [int](($h - $Rows) / 2)); Width = $w }
}

# 한 줄을 그린다. Segments: @(@{ T = 글; F = 글자색; B = 배경색 }, ...)
# Align: 'center'면 창 가운데에, 'block'이면 가운데 묶음의 왼쪽 끝에서 Indent만큼 들여서 그린다.
function Write-Line([int]$Row, [object[]]$Segments, [string]$Align = 'center', [int]$Indent = 0) {
  $origin = Get-Origin
  $cells = 0
  foreach ($seg in $Segments) { $cells += Get-Cells $seg.T }
  $left = if ($Align -eq 'center') { [Math]::Max(0, [int](($origin.Width - $cells) / 2)) } else { $origin.Left + $Indent }
  try { [Console]::SetCursorPosition(0, $origin.Top + $Row) } catch {}
  Write-Host (' ' * $left) -NoNewline
  foreach ($seg in $Segments) {
    $fg = if ($seg.F) { $seg.F } else { 'Gray' }
    if ($seg.B) { Write-Host $seg.T -ForegroundColor $fg -BackgroundColor $seg.B -NoNewline }
    else { Write-Host $seg.T -ForegroundColor $fg -NoNewline }
  }
  $rest = $origin.Width - $left - $cells - 1
  if ($rest -gt 0) { Write-Host (' ' * $rest) -NoNewline }
}

function Measure-Kb([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return 0 }
  $sum = (Get-ChildItem -LiteralPath $Path -Recurse -File -Force | Measure-Object -Property Length -Sum).Sum
  if (-not $sum) { return 0 }
  return [int]($sum / 1KB)
}

function Show-Header {
  Write-Line 0 @(
    @{ T = ' A '; F = 'Black'; B = 'Cyan' },
    @{ T = ' G '; F = 'White'; B = 'Blue' },
    @{ T = ' E '; F = 'White'; B = 'DarkMagenta' },
    @{ T = ' N '; F = 'White'; B = 'Magenta' },
    @{ T = ' T '; F = 'Black'; B = 'DarkYellow' },
    @{ T = '   D E C K'; F = 'White' }
  )
  Write-Line 2 @(
    @{ T = 'Agent Deck '; F = 'Gray' },
    @{ T = $Version; F = 'Cyan' },
    @{ T = ' 설치'; F = 'Gray' }
  )
}

function Show-Bar([int]$Percent, [bool]$Finished) {
  $filled = [int][Math]::Floor($BarWidth * $Percent / 100)
  $segments = @()
  # 같은 색이 이어지는 구간을 한 번에 그린다.
  $per = [int][Math]::Ceiling($BarWidth / $Colors.Count)
  for ($i = 0; $i -lt $filled; $i += $per) {
    $color = if ($Finished) { 'Green' } else { $Colors[[Math]::Min($Colors.Count - 1, [int][Math]::Floor($i / $per))] }
    $segments += @{ T = (' ' * [Math]::Min($per, $filled - $i)); B = $color }
  }
  if ($filled -lt $BarWidth) { $segments += @{ T = (' ' * ($BarWidth - $filled)); B = 'DarkGray' } }
  $segments += @{ T = ('  {0,3}%' -f $Percent); F = $(if ($Finished) { 'Green' } else { 'White' }) }
  Write-Line 4 $segments 'block'
}

function Show-Steps([int]$Current, [bool]$Failed) {
  # 단계 목록은 묶음 가운데에 오도록 들여 쓴다(가장 긴 줄 기준).
  $widest = 0
  foreach ($name in $Steps) { $widest = [Math]::Max($widest, 5 + (Get-Cells $name)) }
  $indent = [Math]::Max(0, [int](($BlockWidth - $widest) / 2))
  for ($i = 0; $i -lt $Steps.Count; $i++) {
    $name = $Steps[$i]
    if ($i -lt $Current) { $mark = @{ T = '[OK] '; F = 'Green' }; $color = 'Gray' }
    elseif ($i -eq $Current -and $Failed) { $mark = @{ T = '[!!] '; F = 'Red' }; $color = 'Red' }
    elseif ($i -eq $Current) { $mark = @{ T = '[>>] '; F = 'Yellow' }; $color = 'White' }
    else { $mark = @{ T = '[  ] '; F = 'DarkGray' }; $color = 'DarkGray' }
    Write-Line (6 + $i) @($mark, @{ T = $name; F = $color }) 'block' $indent
  }
}

function Show-Note([string]$Text, [string]$Color = 'Gray') {
  Write-Line 11 @(@{ T = $Text; F = $Color })
}

Show-Header
$shown = 0
$step = 0
$extractPeak = 0
$started = Get-Date
$result = 'running'

while ($true) {
  if ($Skip -and (Test-Path -LiteralPath $Skip)) { exit }
  if (Test-Path -LiteralPath $Done) { $result = 'done'; break }
  if ($InstallerPid -gt 0 -and -not (Get-Process -Id $InstallerPid)) {
    # 설치 파일이 끝났는데 완료 표시가 없으면 잠깐 더 기다려 보고 중단으로 본다.
    Start-Sleep -Milliseconds 400
    if (Test-Path -LiteralPath $Done) { $result = 'done' } else { $result = 'stopped' }
    break
  }
  if (((Get-Date) - $started).TotalMinutes -gt 15) { $result = 'stopped'; break }

  $extracted = Measure-Kb (Join-Path $Temp '7z-out')
  if ($extracted -gt $extractPeak) { $extractPeak = $extracted }
  $extractRatio = [Math]::Min(1.0, $extractPeak / $TotalKb)
  $copyRatio = 0.0
  if ($extractRatio -gt 0.97) {
    # 다 풀렸으면 설치 폴더로 복사된 만큼을 잰다(이전 버전은 그 전에 지워진다).
    $installed = Measure-Kb $Dir
    $copyRatio = [Math]::Min(1.0, $installed / $TotalKb)
    if ($copyRatio -gt 0.97) { $copyRatio = 1.0 }
  }
  $target = [int](3 + 57 * $extractRatio + 37 * $copyRatio)
  if ($target -gt 97) { $target = 97 }
  if ($target -gt $shown) { $shown = $target }
  $step = if ($copyRatio -ge 0.999) { 3 } elseif ($extractRatio -gt 0.97) { 2 } elseif ($extractPeak -gt 0) { 1 } else { 0 }

  Show-Bar $shown $false
  Show-Steps $step $false
  $mb = [int](($TotalKb * ($extractRatio * 0.6 + $copyRatio * 0.4)) / 1024)
  Show-Note ('{0} / {1} MB' -f $mb, [int]($TotalKb / 1024)) 'DarkGray'
  Start-Sleep -Milliseconds 250
}

if ($result -eq 'done') {
  Remove-Item -LiteralPath $Done -Force
  Show-Bar 100 $true
  Show-Steps $Steps.Count $false
  Show-Note '설치를 마쳤습니다. Agent Deck을 시작합니다.' 'Green'
  if ($Exe -and (Test-Path -LiteralPath $Exe)) { Start-Process -FilePath $Exe }
  Start-Sleep -Seconds 2
} else {
  Show-Bar $shown $false
  Show-Steps $step $true
  Show-Note '설치가 끝나지 않았습니다. 설치 파일을 다시 실행해 주세요.' 'Red'
  Start-Sleep -Seconds 8
}
try { [Console]::CursorVisible = $true } catch {}
