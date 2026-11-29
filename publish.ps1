param(
    [Parameter(Position = 0)]
    [string]$Message = "更新博客"
)

Set-Location -LiteralPath $PSScriptRoot
$ErrorActionPreference = "Continue"

if (-not (Test-Path ".git")) {
    Write-Host "这里不是 git 仓库：$PSScriptRoot" -ForegroundColor Red
    exit 1
}

git add -A 2>&1 | Out-Null
$changes = git status --porcelain 2>&1
if (-not $changes) {
    Write-Host "没有改动，不需要发布。" -ForegroundColor Yellow
    exit 0
}

Write-Host "即将提交：" -ForegroundColor Cyan
$changes | ForEach-Object { Write-Host "  $_" }

git commit -m $Message 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host "提交失败，检查上面的输出。" -ForegroundColor Red
    exit 1
}
Write-Host "已提交：$Message" -ForegroundColor Green

$ok = $false
for ($i = 1; $i -le 5; $i++) {
    Write-Host "推送中（第 $i 次）..." -ForegroundColor Cyan
    $out = git push 2>&1 | Out-String
    if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    $lastLine = ($out -split "`n" | Where-Object { $_.Trim() } | Select-Object -Last 1)
    Write-Host "  失败：$lastLine" -ForegroundColor DarkYellow
    Start-Sleep -Seconds (3 * $i)
}

if (-not $ok) {
    Write-Host "推送失败。改动已在本地提交，网络好了再跑一次本脚本即可。" -ForegroundColor Red
    exit 1
}

Write-Host "推送成功，Cloudflare Pages 会自动构建，1-2 分钟后生效。" -ForegroundColor Green
Write-Host "线上地址：https://casblog.pages.dev" -ForegroundColor Green