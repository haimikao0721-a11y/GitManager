#include "native_app.hpp"
#include "webview2_host.hpp"
#include "../rpc_engine.hpp"
#include <shellapi.h>

namespace {

bool LaunchBrowserUiFallback() {
    wchar_t modulePath[MAX_PATH]{};
    if (GetModuleFileNameW(nullptr, modulePath, MAX_PATH) == 0) return false;
    fs::path exeDir = fs::path(modulePath).parent_path();
    fs::path corePath = exeDir / L"gitcore.exe";
    if (!fs::exists(corePath)) corePath = exeDir.parent_path() / L"gitcore.exe";
    if (!fs::exists(corePath)) return false;

    std::vector<fs::path> webCandidates{
        exeDir / L"web",
        exeDir.parent_path() / L"web",
        fs::current_path() / L"web",
        fs::current_path() / L"app" / L"out" / L"renderer",
        exeDir.parent_path().parent_path() / L"app" / L"out" / L"renderer",
    };
    for (const auto& candidate : webCandidates) {
        std::error_code ec;
        if (!fs::exists(candidate / L"index.html", ec)) continue;
        return gs::LaunchDetached(
            corePath.wstring(),
            {L"--serve", L"--open", L"--web-root", candidate.wstring()},
            exeDir.wstring(), true);
    }
    return false;
}

}  // namespace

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

    const bool smokeMode = !smokeSplashOut.empty() ||
                           (!smokeRepo.empty() && !smokeOut.empty());
    HANDLE instanceMutex = nullptr;
    if (!smokeMode) {
        std::wstring mutexName = L"Local\\GitAccountSwitcherV2";
        std::string instance = gs::GetEnvUtf8("GIT_SWITCHER_V2_INSTANCE");
        if (!instance.empty()) mutexName += L"_" + gs::Utf8ToWide(instance);
        instanceMutex = CreateMutexW(nullptr, FALSE, mutexName.c_str());
        if (instanceMutex && GetLastError() == ERROR_ALREADY_EXISTS) {
            HWND existing = FindWindowW(L"GitManagerNativeD2DWindow", L"Git管理器");
            if (existing) {
                ShowWindow(existing, SW_RESTORE);
                SetForegroundWindow(existing);
            } else {
                MessageBoxW(nullptr,
                            L"Git管理器已经在另一个窗口或浏览器中运行。\n"
                            L"请先关闭现有实例，或从现有窗口继续使用。",
                            L"Git管理器", MB_OK | MB_ICONINFORMATION);
            }
            CloseHandle(instanceMutex);
            CoUninitialize();
            return 0;
        }
        std::string dataDir = gs::Config::DataDir();
        if (!dataDir.empty()) {
            gs::EnsureDirectory(gs::PathFromUtf8(dataDir));
            gs::InstallCrashHandler(dataDir);
            gs::WriteFileUtf8(gs::PathFromUtf8(dataDir) / L"runtime.json",
                              nlohmann::json{{"port", 0},
                                             {"pid", static_cast<long long>(GetCurrentProcessId())},
                                             {"mode", "native"}}
                                  .dump());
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
            // Keep one UI implementation whenever possible: fall back to the
            // browser/WebView2 React app instead of the legacy Direct2D shell.
            if (instanceMutex) {
                CloseHandle(instanceMutex);
                instanceMutex = nullptr;
            }
            if (LaunchBrowserUiFallback()) {
                exitCode = 0;
            } else {
                gs::native::NativeApp app;
                if (!app.InitWindow(hInstance, nCmdShow, initialRepo)) {
                    MessageBoxW(nullptr, L"无法初始化原生窗口。", L"Git管理器", MB_OK | MB_ICONERROR);
                    exitCode = 1;
                } else {
                    exitCode = app.RunMessageLoop();
                }
            }
        }
    } else {
        // --d2d remains available as an explicit diagnostic mode; the normal
        // compatible fallback is the same React UI in Edge/Chrome.
        bool launched = false;
        if (!forceD2D) {
            if (instanceMutex) {
                CloseHandle(instanceMutex);
                instanceMutex = nullptr;
            }
            launched = LaunchBrowserUiFallback();
            exitCode = launched ? 0 : 1;
        }
        if (!launched) {
            gs::native::NativeApp app;
            if (!app.InitWindow(hInstance, nCmdShow, initialRepo)) {
                MessageBoxW(nullptr, L"无法初始化 Direct2D 原生窗口。", L"Git管理器", MB_OK | MB_ICONERROR);
                exitCode = 1;
            } else {
                exitCode = app.RunMessageLoop();
            }
        }
    }

    if (instanceMutex) CloseHandle(instanceMutex);
    CoUninitialize();
    return exitCode;
}
