# new-api local API test (ASCII-only, safe for Windows PowerShell 5.1)
$baseUrl = "http://localhost:3000/v1"
# Set your API key via: $env:NEW_API_KEY = "sk-your-key-here"
$token   = if ($env:NEW_API_KEY) { $env:NEW_API_KEY } else { "sk-your-key-here" }
$model   = "grok-4.7"
$headers = @{ "Authorization" = "Bearer $token"; "Content-Type" = "application/json" }

Write-Host "=== 1. List models ===" -ForegroundColor Cyan
try {
    $models = Invoke-RestMethod -Uri "$baseUrl/models" -Headers $headers -Method Get
    $models.data | Select-Object id, owned_by | Format-Table -AutoSize
} catch {
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
}

Write-Host ""
Write-Host "=== 2. Chat completion (non-stream) ===" -ForegroundColor Cyan
$bodyObj = @{
    model = $model
    messages = @(
        @{ role = "user"; content = "Hello, introduce yourself in one sentence." }
    )
    stream = $false
}
$body = $bodyObj | ConvertTo-Json -Depth 10

try {
    $resp = Invoke-RestMethod -Uri "$baseUrl/chat/completions" -Headers $headers -Method Post -Body $body -TimeoutSec 120
    Write-Host "REPLY: $($resp.choices[0].message.content)" -ForegroundColor Green
    Write-Host "USAGE: prompt=$($resp.usage.prompt_tokens) completion=$($resp.usage.completion_tokens)"
} catch {
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
}
