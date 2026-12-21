# new-api multi-turn chat with context display (ASCII-only)
$baseUrl = "http://localhost:3000/v1"
# Set your API key via: $env:NEW_API_KEY = "sk-your-key-here"
$token   = if ($env:NEW_API_KEY) { $env:NEW_API_KEY } else { "sk-your-key-here" }
$model   = "grok-4.7"
$headers = @{ "Authorization" = "Bearer $token"; "Content-Type" = "application/json" }

$messages = @()
Write-Host "Multi-turn chat. Type 'exit' to quit, 'ctx' to show context, 'clear' to reset." -ForegroundColor Cyan
Write-Host ""

while ($true) {
    $q = Read-Host "You"
    if ($q -eq "exit") { break }
    if ($q -eq "clear") { $messages = @(); Write-Host "Context cleared." -ForegroundColor Yellow; continue }
    if ($q -eq "ctx") {
        Write-Host "=== CURRENT CONTEXT ===" -ForegroundColor Cyan
        $messages | ConvertTo-Json -Depth 10
        continue
    }

    $messages += @{ role = "user"; content = $q }

    Write-Host "--- CONTEXT SENT TO $model ---" -ForegroundColor DarkGray
    $messages | ConvertTo-Json -Depth 10 | Write-Host

    $body = @{ model = $model; messages = $messages; stream = $false } | ConvertTo-Json -Depth 10
    try {
        $resp = Invoke-RestMethod -Uri "$baseUrl/chat/completions" -Headers $headers -Method Post -Body $body -TimeoutSec 120
        $answer = $resp.choices[0].message.content
        Write-Host "Assistant: $answer" -ForegroundColor Green
        Write-Host "Tokens: prompt=$($resp.usage.prompt_tokens) completion=$($resp.usage.completion_tokens)" -ForegroundColor DarkGray
        $messages += @{ role = "assistant"; content = $answer }
    } catch {
        Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
        if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
        $messages = $messages[0..($messages.Count - 2)]
    }
    Write-Host ""
}
