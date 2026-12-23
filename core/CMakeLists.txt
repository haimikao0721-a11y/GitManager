cmake_minimum_required(VERSION 3.20)
project(GitAccountSwitcherV2Core LANGUAGES C CXX RC)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_library(gmsqlite STATIC
    third_party/sqlite/sqlite3.c
)
target_include_directories(gmsqlite PUBLIC third_party/sqlite)
target_compile_definitions(gmsqlite PRIVATE
    SQLITE_THREADSAFE=1
    SQLITE_OMIT_LOAD_EXTENSION
    SQLITE_DQS=0
    SQLITE_ENABLE_FTS5
    SQLITE_DEFAULT_WAL_SYNCHRONOUS=1
)

add_executable(gitcore
    src/main.cpp
    src/rpc_engine.cpp
    src/acp_probe.cpp
    src/acp_task_manager.cpp
    src/mcp_bridge.cpp
    src/mcp_server.cpp
    src/agent_index.cpp
    src/agent_index_checkpoints.cpp
    src/agent_index_usage.cpp
    src/agent_index_tasks.cpp
    src/agent_index_artifacts.cpp
    src/host_ipc.cpp
    src/config.cpp
    src/git.cpp
    src/platform.cpp
    src/terminal.cpp
    src/watcher.cpp
    src/thread_pool.cpp
    src/app.rc
)

target_include_directories(gitcore PRIVATE src)
target_compile_definitions(gitcore PRIVATE UNICODE _UNICODE
    CPPHTTPLIB_THREAD_POOL_COUNT=24
)
target_link_libraries(gitcore PRIVATE gmsqlite advapi32 bcrypt winhttp wininet ole32 shell32 user32 ws2_32 comdlg32 uuid gdi32 dbghelp psapi)

if(MINGW)
    target_link_options(gitcore PRIVATE -static -static-libgcc -static-libstdc++)
endif()

if(MSVC)
    target_compile_options(gitcore PRIVATE /W4 /utf-8)
else()
    target_compile_options(gitcore PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()

set_target_properties(gitcore PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    OUTPUT_NAME "gitcore"
)

add_executable(launcher WIN32
    src/launcher.cpp
    src/app.rc
)
target_compile_definitions(launcher PRIVATE UNICODE _UNICODE)
target_link_libraries(launcher PRIVATE ws2_32 shell32 advapi32 user32)
if(MINGW)
    target_link_options(launcher PRIVATE -mwindows -static -static-libgcc -static-libstdc++)
endif()
if(MSVC)
    target_compile_options(launcher PRIVATE /W4 /utf-8)
else()
    target_compile_options(launcher PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()
set_target_properties(launcher PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    OUTPUT_NAME "launcher"
)

add_executable(gitnative WIN32
    src/native/native_main.cpp
    src/native/native_app.cpp
    src/native/native_sidebar.cpp
    src/native/native_workspace.cpp
    src/native/native_pages.cpp
    src/native/native_terminal.cpp
    src/native/webview2_host.cpp
    src/rpc_engine.cpp
    src/acp_probe.cpp
    src/acp_task_manager.cpp
    src/mcp_bridge.cpp
    src/agent_index.cpp
    src/agent_index_checkpoints.cpp
    src/agent_index_usage.cpp
    src/agent_index_tasks.cpp
    src/agent_index_artifacts.cpp
    src/host_ipc.cpp
    src/config.cpp
    src/git.cpp
    src/platform.cpp
    src/terminal.cpp
    src/watcher.cpp
    src/thread_pool.cpp
    src/app.rc
)
add_custom_command(TARGET gitnative POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
        "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webview2/WebView2Loader.dll"
        "$<TARGET_FILE_DIR:gitnative>/WebView2Loader.dll"
)
target_include_directories(gitnative PRIVATE src)
target_compile_definitions(gitnative PRIVATE UNICODE _UNICODE)
target_link_libraries(gitnative PRIVATE
    gmsqlite
    d2d1 dwrite dwmapi imm32 windowscodecs
    advapi32 bcrypt winhttp wininet ole32 shell32 user32 ws2_32 comdlg32 uuid gdi32 dbghelp psapi
)
if(MINGW)
    target_link_options(gitnative PRIVATE -mwindows -static -static-libgcc -static-libstdc++)
endif()
if(MSVC)
    target_compile_options(gitnative PRIVATE /W4 /utf-8)
else()
    target_compile_options(gitnative PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()
set_target_properties(gitnative PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    OUTPUT_NAME "GitNative"
)

enable_testing()

add_executable(gitcore_unit_tests
    tests/unit_tests.cpp
    src/thread_pool.cpp
)
target_include_directories(gitcore_unit_tests PRIVATE src)
if(MINGW)
    target_link_options(gitcore_unit_tests PRIVATE -static -static-libgcc -static-libstdc++)
endif()
if(MSVC)
    target_compile_options(gitcore_unit_tests PRIVATE /W4 /utf-8)
else()
    target_compile_options(gitcore_unit_tests PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()
set_target_properties(gitcore_unit_tests PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    OUTPUT_NAME "gitcore_unit_tests"
)
add_test(NAME gitcore_unit_tests COMMAND $<TARGET_FILE:gitcore_unit_tests>)
