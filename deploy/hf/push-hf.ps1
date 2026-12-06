# 把当前项目同步到 Hugging Face Space
# 用法：
#   & "D:\求职\meeting-todo\deploy\hf\push-hf.ps1" -UserName 你的HF用户名 -Token hf_xxxxxxxx
#
# Token 在 HF 网站 Settings → Access Tokens 生成，权限选 Write。

param(
    [Parameter(Mandatory = $true)][string]$UserName,
    [Parameter(Mandatory = $true)][string]$Token,
    [string]$SpaceName = 'meeting-todo'
)

$ErrorActionPreference = 'Stop'

$src = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$tmp = Join-Path $env:TEMP ("hf-space-" + $SpaceName)

Write-Host "源目录: $src" -ForegroundColor Cyan
Write-Host "临时目录: $tmp" -ForegroundColor Cyan

if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }

$remoteUrl = "https://{0}:{1}@huggingface.co/spaces/{0}/{2}" -f $UserName, $Token, $SpaceName
Write-Host "克隆 Space 仓库..." -ForegroundColor Cyan
git clone $remoteUrl $tmp
if ($LASTEXITCODE -ne 0) { throw "克隆失败，检查用户名 / Space 名称 / Token 是否正确" }

Write-Host "复制项目文件..." -ForegroundColor Cyan
# 只推运行必需的代码：Hugging Face 的 git 拒绝普通二进制文件（截图 / PDF / DOCX），
# 而 Space 运行也用不到它们，所以这里用白名单而不是排除法。
$include = @('.dockerignore', 'Dockerfile', 'LICENSE', 'package.json', 'server.js', 'lib', 'public')
foreach ($name in $include) {
    $from = Join-Path $src $name
    if (Test-Path -LiteralPath $from) {
        Copy-Item -LiteralPath $from -Destination $tmp -Recurse -Force
    }
}

# Space 的首页说明必须带 YAML 元信息，用 deploy/hf/README.md 覆盖
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Destination (Join-Path $tmp 'README.md') -Force

Write-Host "提交并推送..." -ForegroundColor Cyan
git -C $tmp add -A
git -C $tmp -c user.name="Troo" -c user.email="2978308900@qq.com" commit -m "部署：同步项目到 Hugging Face Space"
if ($LASTEXITCODE -ne 0) { Write-Host "没有新的变化，跳过提交" -ForegroundColor Yellow }
git -C $tmp push origin main
if ($LASTEXITCODE -ne 0) { throw "推送失败" }

Remove-Item -LiteralPath $tmp -Recurse -Force

$url = "https://{0}-{1}.hf.space" -f $UserName.ToLower(), $SpaceName
Write-Host ""
Write-Host "推送完成。构建需要 2-5 分钟，状态变成 Running 后访问：" -ForegroundColor Green
Write-Host $url -ForegroundColor Green
Write-Host "Space 管理页：https://huggingface.co/spaces/$UserName/$SpaceName" -ForegroundColor Green
