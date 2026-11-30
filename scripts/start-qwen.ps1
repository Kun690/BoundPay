param(
    [Parameter(Mandatory = $true)][string]$OllamaPath,
    [Parameter(Mandatory = $true)][string]$ModelPath
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$runtimeDir = Join-Path $projectRoot '.boundpay/qwen'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
$executable = (Resolve-Path -LiteralPath $OllamaPath).Path
$modelFile = (Resolve-Path -LiteralPath $ModelPath).Path
$env:OLLAMA_HOST = '127.0.0.1:11435'
$env:OLLAMA_MODELS = Join-Path $runtimeDir 'models'
$env:OLLAMA_NUM_PARALLEL = '1'
$env:OLLAMA_NO_CLOUD = '1'
$env:NO_PROXY = '127.0.0.1,localhost'
try { $null = Invoke-RestMethod -NoProxy 'http://127.0.0.1:11435/api/version' -TimeoutSec 2 }
catch {
    $service = Start-Process -FilePath $executable -ArgumentList 'serve' -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtimeDir 'stdout.log') -RedirectStandardError (Join-Path $runtimeDir 'stderr.log')
    Set-Content -LiteralPath (Join-Path $runtimeDir 'server.pid') -Value $service.Id
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
        if ($service.HasExited) { throw "Ollama exited with code $($service.ExitCode). See .boundpay/qwen/stderr.log" }
        try {
            $null = Invoke-RestMethod -NoProxy 'http://127.0.0.1:11435/api/version' -TimeoutSec 2
            $ready = $true
            break
        } catch { Start-Sleep -Milliseconds 500 }
    }
    if (-not $ready) { throw 'Ollama startup timed out' }
}
$definition = Join-Path $runtimeDir 'Modelfile'
Set-Content -LiteralPath $definition -Encoding utf8 -Value @"
FROM "$($modelFile.Replace('\', '/'))"
PARAMETER num_ctx 4096
PARAMETER temperature 0
PARAMETER seed 11
"@
& $executable create 'boundpay-qwen3-4b:2507-q4km' -f $definition
if ($LASTEXITCODE -ne 0) { throw 'Qwen model import failed' }
Write-Output 'BoundPay Qwen service ready at http://127.0.0.1:11435'
