param(
    [switch]$Execute
)

$ErrorActionPreference = 'Stop'
$candidateRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../plugins/videoflowcut/runtime/candidates')).Path
$expectedRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../plugins/videoflowcut/runtime/candidates'))
if ($candidateRoot -ne $expectedRoot -or ((Get-Item -LiteralPath $candidateRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "候选目录路径异常：$candidateRoot"
}

# 只处理本次盘点中 2026 年 12 月 3 日以前的候选目录。
$cutoff = [datetime]'2026-12-03'
$targets = @(Get-ChildItem -LiteralPath $candidateRoot -Directory -Force | Where-Object { $_.LastWriteTime -lt $cutoff })
foreach ($target in $targets) {
    $resolved = (Resolve-Path -LiteralPath $target.FullName).Path
    if ([IO.Path]::GetDirectoryName($resolved) -ne $candidateRoot -or ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "候选目录路径异常：$resolved"
    }
}

Write-Host "候选目录：$candidateRoot"
Write-Host "待删除目录数：$($targets.Count)"
$targets | Select-Object Name, LastWriteTime | Format-Table -AutoSize
if (-not $Execute) {
    Write-Host '以上为预览。确认后使用 -Execute 执行删除。'
    return
}

$processes = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine })
$driveName = ([IO.Path]::GetPathRoot($candidateRoot)).Substring(0, 1)
$beforeFree = (Get-PSDrive -Name $driveName).Free
$removed = 0
$failed = @()
foreach ($target in $targets) {
    $path = $target.FullName
    $slashPath = $path.Replace('\', '/')
    if ($processes | Where-Object { $_.CommandLine.IndexOf($path, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($slashPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) {
        $failed += "仍被进程引用：$path"
        continue
    }
    try {
        Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
        $removed++
        Write-Host "已删除：$($target.Name)"
    } catch {
        $failed += "删除失败：$path，$($_.Exception.Message)"
    }
}
$afterFree = (Get-PSDrive -Name $driveName).Free
Write-Host "已删除 $removed 个目录，磁盘可用空间增加 $([math]::Round(($afterFree - $beforeFree) / 1GB, 2)) GiB。"
if ($failed.Count) {
    $failed | ForEach-Object { Write-Warning $_ }
    exit 1
}
