# WebView2 Loader (vendored)

`WebView2Loader.dll` is the native loader shipped with the Microsoft Edge WebView2 SDK. `GitNative.exe` loads it at runtime, and `core/CMakeLists.txt` copies it next to the built executable.

- File: `WebView2Loader.dll`
- Version: `1.0.3800.47`
- Company: Microsoft Corporation
- SHA256: `86545B66CDB0603BC26B626FB9AD610CB6E71F28D468F5EA66DF23B03DDA96D5`
- Source: Microsoft.Web.WebView2 NuGet package / WebView2 SDK (x64)
- License: Microsoft WebView2 SDK license (redistributable with applications that use WebView2)

The file is intentionally committed because `*.dll` is ignored globally and a fresh clone or CI runner must be able to build `GitNative.exe` without a separately installed WebView2 SDK.

## Updating

1. Replace the DLL with the x64 loader from the desired WebView2 SDK.
2. Update the version and SHA256 above.
3. Rebuild and run the integration tests:

```powershell
python tools/pipeline/build.py --package
```
