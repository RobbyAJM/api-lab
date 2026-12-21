# API Lab performance: installer size and memory

API Lab is a Rust + Tauri v2 desktop API client. It does not bundle Chromium or Node.js. The UI renders in the operating system's WebView (WebView2 on Windows, WebKit on macOS and Linux), and HTTP, gRPC and FIX traffic is handled by compiled Rust code. This page records how that shows up in numbers and how to reproduce them.

## Installer size

Sizes as shown on each project's GitHub Releases page (MB = 1,048,576 bytes), checked in December 2026.

| API client | Version | Built with | Windows | macOS | Linux |
|---|---|---|---|---|---|
| **API Lab** | 0.1.274 | Rust + Tauri v2 | **10.4 MB** `.exe` · 13.7 MB `.msi` | **31.7 MB** universal `.dmg` | **16.2 MB** `.deb` · 16.2 MB `.rpm` · 89.7 MB `.AppImage` |
| Hoppscotch Desktop | 26.11.1 | Tauri | 45.4 MB `.msi` | 46.7 MB (arm64) · 47.4 MB (x64) `.dmg` | 47.4 MB `.deb` · 113.8 MB `.AppImage` |
| Bruno | 4.4.0 | Electron | 143.0 MB `.exe` · 150.5 MB `.msi` | 174.8 MB (arm64) · 180.5 MB (x64) `.dmg` | 134.1 MB `.deb` · 111.4 MB `.rpm` · 166.7 MB `.AppImage` |
| Insomnia | 13.5.0 | Electron | 548.8 MB NSIS `.exe` · 644.0 MB `.exe` | 386.9 MB `.dmg` | 463.6 MB `.deb` · 397.6 MB `.rpm` · 646.1 MB `.AppImage` |

Postman does not publish its installers on GitHub, so it is not listed.

The Windows installer for API Lab is about 14× smaller than Bruno's and about 53× smaller than Insomnia's. The Linux `.AppImage` is larger than the `.deb` because it bundles the WebKitGTK libraries that `.deb` and `.rpm` installs take from the system.

## Memory use

Measured on Windows 11 with the installed API Lab 0.1.209 release, after 24 minutes of normal use with a workspace open.

| Process | Private memory | Working set |
|---|---|---|
| `api-lab-desktop.exe` (Rust core: networking, FIX engine, crypto) | 12.8 MB | 47.4 MB |
| `msedgewebview2.exe` × 6 (system WebView2 running the UI) | 254.6 MB | 501.6 MB |
| **Total** | **267.4 MB** | 549.0 MB |

Private memory is the fairer total, because working set counts pages shared between WebView2 processes more than once. The Rust core itself is small. Most of the footprint is the system WebView rendering the UI, and Windows shares its runtime with other apps that use WebView2.

Much of the UI's logic (cURL, OpenAPI spec sync, FIX, workflows, editor autocomplete, script chains and the response viewer) is Rust compiled to WebAssembly from `packages/app-logic`, and it runs inside the WebView process rather than in the Rust core. The 0.1.209 measurement above predates it. That module is 2.3 MB, about 0.4 MB of the compressed installer. Measured with V8 in Node.js (the engine WebView2 also uses), it adds about 6 MB of memory when it loads and about 15 MB after heavy use, such as parsing large cURL commands repeatedly. WebAssembly memory only grows, so it stays at the session's largest size until the app restarts.

### Reproduce it

Run this in PowerShell while the app is open. Change `-Name` to measure another client the same way, for example `Postman`, `Insomnia` or `Bruno`. Electron apps start several child processes, and the script includes all of them.

```powershell
function Measure-ProcessTreeMemory([string]$Name) {
  $all = Get-CimInstance Win32_Process
  function Get-Children($id) { foreach ($c in $all | Where-Object ParentProcessId -eq $id) { $c; Get-Children $c.ProcessId } }
  $root = Get-Process -Name $Name | Select-Object -First 1
  $ids  = @($root.Id) + @(Get-Children $root.Id | ForEach-Object ProcessId)
  $rows = foreach ($id in $ids) { Get-Process -Id $id -ErrorAction SilentlyContinue }
  $rows | Select-Object ProcessName,
    @{ n = 'Private_MB'; e = { [math]::Round($_.PrivateMemorySize64 / 1MB, 1) } },
    @{ n = 'WorkingSet_MB'; e = { [math]::Round($_.WorkingSet64 / 1MB, 1) } } | Format-Table -AutoSize
  'Total private MB: {0:N1}' -f (($rows | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)
}
Measure-ProcessTreeMemory -Name 'api-lab-desktop'
```

## Why requests are fast

- **Native networking.** HTTP runs on `reqwest` with `rustls`, gRPC on `tonic` with `prost-reflect` for dynamic Protobuf, and FIX on API Lab's own Rust session engine. All of them run on the `tokio` async runtime.
- **Nothing in between.** Requests do not pass through a browser `fetch`, a CORS proxy, a browser extension or a Node.js process. The UI sends a command to the Rust core and gets the result back.
- **No Electron start-up cost.** No second browser engine or Node.js runtime has to load before the window appears.

Have a measurement from another OS or another client? Open an issue or a pull request to add it here.
