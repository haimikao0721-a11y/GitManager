#include "native_app.hpp"
#include "webview2_host.hpp"
#include <shellapi.h>

int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE, LPSTR, int nCmdShow) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    std::vector<std::string> args;
    if (argv) {
        for (int i = 0; i < argc; ++i) {
            args.push_back(gs::WideToUtf8(argv[i]));
        }
        LocalFree(argv);
    }

    std::string smokeRepo;
    std::string smokeOut;
    std::string smokePage = "workspace";
    std::string smokeSplashOut;
    std::string initialRepo;
    bool forceD2D = false;

    for (size_t i = 1; i < args.size(); ++i) {
        if (args[i] == "--smoke" && i + 2 < args.size()) {
            smokeRepo = args[++i];
            smokeOut = args[++i];
        } else if (args[i] == "--smoke-page" && i + 1 < args.size()) {
            smokePage = args[++i];
        } else if (args[i] == "--smoke-splash" && i + 1 < args.size()) {
            smokeSplashOut = args[++i];
        } else if (args[i] == "--repo" && i + 1 < args.size()) {
            initialRepo = args[++i];
        } else if (args[i] == "--d2d") {
            forceD2D = true;
        }
    }

    int exitCode = 0;
    if (!smokeSplashOut.empty()) {
        gs::native::WebView2Host host;
        exitCode = host.RenderSplashSmoke(smokeSplashOut) ? 0 : 1;
    } else if (!smokeRepo.empty() && !smokeOut.empty()) {
        gs::native::NativeApp app;
        exitCode = app.RunSmokeRender(smokeRepo, smokeOut, smokePage) ? 0 : 1;
    } else if (!forceD2D && gs::native::WebView2Host::IsRuntimeAvailable()) {
        gs::native::WebView2Host host;
        if (host.InitAndShow(hInstance, nCmdShow, initialRepo)) {
            exitCode = host.RunMessageLoop();
        } else {
            // Automatic fallback to pure Direct2D UI if loader/web assets missing
            gs::native::NativeApp app;
            if (!app.InitWindow(hInstance, nCmdShow, initialRepo)) {
                MessageBoxW(nullptr, L"无法初始化原生窗口。", L"Git管理器", MB_OK | MB_ICONERROR);
                exitCode = 1;
            } else {
                exitCode = app.RunMessageLoop();
            }
        }
    } else {
        gs::native::NativeApp app;
        if (!app.InitWindow(hInstance, nCmdShow, initialRepo)) {
            MessageBoxW(nullptr, L"无法初始化 Direct2D 原生窗口。", L"Git管理器", MB_OK | MB_ICONERROR);
            exitCode = 1;
        } else {
            exitCode = app.RunMessageLoop();
        }
    }

    CoUninitialize();
    return exitCode;
}
