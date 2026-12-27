# Serves the viewer folder on this PC only and opens it in the browser. Browsers don't run the
# viewer from a file. The port is fixed because the browser keeps the viewer's settings and UDIMs
# per address.
param([int]$Port = 8017, [switch]$NoBrowser)

$ErrorActionPreference = "Stop"
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "viewer")) + "\"
$url = "http://localhost:$Port/"
$types = @{
    ".html" = "text/html; charset=utf-8"; ".js" = "text/javascript; charset=utf-8"; ".css" = "text/css; charset=utf-8"
    ".json" = "application/json"; ".wasm" = "application/wasm"; ".svg" = "image/svg+xml"
    ".png" = "image/png"; ".jpg" = "image/jpeg"; ".ico" = "image/x-icon"
}

$listener = New-Object Net.HttpListener
$listener.Prefixes.Add($url)
try {
    $listener.Start()
} catch {
    # Already started: just show it
    $page = try { (Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5).Content } catch { "" }
    if ($page -like "*glTF Sample Viewer*") {
        Write-Host "The viewer is already running."
        if (-not $NoBrowser) { Start-Process $url }
        exit 0
    }
    Write-Host "Could not start the viewer on $url ($($_.Exception.Message))"
    Write-Host "Another program may be using port $Port."
    exit 1
}

Write-Host "The viewer runs at $url"
Write-Host "Keep this window open while you use it, close it to stop."
if (-not $NoBrowser) { Start-Process $url }

try {
    while ($true) {
        # Waiting in steps lets Ctrl+C through
        $request = $listener.GetContextAsync()
        while (-not $request.Wait(300)) { }
        $context = $request.Result
        $response = $context.Response
        try {
            $path = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart("/")
            if ($path -eq "") { $path = "index.html" }
            $file = [IO.Path]::GetFullPath((Join-Path $root $path))
            $response.Headers.Add("Cache-Control", "no-cache")
            if ($context.Request.HttpMethod -notin "GET", "HEAD") {
                $response.StatusCode = 405
            } elseif (-not $file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or -not [IO.File]::Exists($file)) {
                $response.StatusCode = 404
            } else {
                $type = $types[[IO.Path]::GetExtension($file).ToLowerInvariant()]
                $response.ContentType = if ($type) { $type } else { "application/octet-stream" }
                $bytes = [IO.File]::ReadAllBytes($file)
                $response.ContentLength64 = $bytes.Length
                if ($context.Request.HttpMethod -eq "GET") {
                    $response.OutputStream.Write($bytes, 0, $bytes.Length)
                }
            }
        } catch {
            # The address is not a valid path, or the browser went away (then this fails too)
            try { $response.StatusCode = 404 } catch { }
        } finally {
            try { $response.Close() } catch { }
        }
    }
} finally {
    $listener.Close()
}
