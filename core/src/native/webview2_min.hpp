#pragma once

#include <windows.h>
#include <unknwn.h>
#include <cstdint>

namespace gs::native::wv2 {

enum COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND : int32_t {
    COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY = 0,
    COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW = 1,
    COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY_CORS = 2,
};

enum COREWEBVIEW2_MOVE_FOCUS_REASON : int32_t {
    COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC = 0,
};

// Exact IIDs verified from Microsoft.Web.WebView2.Core ABI
inline const GUID IID_ICoreWebView2Environment = {
    0xb96d755e, 0x0319, 0x4e92, {0xa2, 0x96, 0x23, 0x43, 0x6f, 0x46, 0xa1, 0xfc}};
inline const GUID IID_ICoreWebView2Controller = {
    0x4d00c0d1, 0x9434, 0x4eb6, {0x80, 0x78, 0x86, 0x97, 0xa5, 0x60, 0x33, 0x4f}};
inline const GUID IID_ICoreWebView2 = {
    0x76eceacb, 0x0462, 0x4d94, {0xac, 0x83, 0x42, 0x3a, 0x67, 0x93, 0x77, 0x5e}};
inline const GUID IID_ICoreWebView2_3 = {
    0xa0d6df20, 0x3b92, 0x416d, {0xaa, 0x0c, 0x43, 0x7a, 0x9c, 0x72, 0x78, 0x57}};
inline const GUID IID_ICoreWebView2Settings = {
    0xe562e4f0, 0xd7fa, 0x43ac, {0x8d, 0x71, 0xc0, 0x51, 0x50, 0x49, 0x9f, 0x00}};
inline const GUID IID_ICoreWebView2EnvCompletedHandler = {
    0x4e8a3389, 0xc9d8, 0x4bd2, {0xb6, 0xb5, 0x12, 0x4f, 0xee, 0x6c, 0xc1, 0x4d}};
inline const GUID IID_ICoreWebView2CtrlCompletedHandler = {
    0x6c4819f3, 0xc9b7, 0x4260, {0x81, 0x27, 0xc9, 0xf5, 0xbd, 0xe7, 0xf6, 0x8c}};
inline const GUID IID_ICoreWebView2WebMessageReceivedHandler = {
    0x57213f19, 0x00e6, 0x49fa, {0x8e, 0x07, 0x89, 0x8e, 0xa0, 0x1e, 0xcb, 0xd2}};
inline const GUID IID_ICoreWebView2NavCompletedHandler = {
    0xd33a35bf, 0x1c49, 0x4f98, {0x93, 0xab, 0x00, 0x6e, 0x05, 0x33, 0xfe, 0x1c}};
inline const GUID IID_ICoreWebView2NewWindowHandler = {
    0xd4c185fe, 0xc81c, 0x4989, {0x97, 0xaf, 0x2d, 0x3f, 0xa7, 0xab, 0x56, 0x51}};

struct ICoreWebView2SettingsVtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* get_IsScriptEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsScriptEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_IsWebMessageEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsWebMessageEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_AreDefaultScriptDialogsEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_AreDefaultScriptDialogsEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_IsStatusBarEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsStatusBarEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_AreDevToolsEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_AreDevToolsEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_AreDefaultContextMenusEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_AreDefaultContextMenusEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_AreHostObjectsAllowed)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_AreHostObjectsAllowed)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_IsZoomControlEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsZoomControlEnabled)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_IsBuiltInErrorPageEnabled)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsBuiltInErrorPageEnabled)(void*, BOOL);
};
struct ICoreWebView2Settings { ICoreWebView2SettingsVtbl* lpVtbl; };

struct ICoreWebView2WebMessageReceivedEventArgsVtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* get_Source)(void*, LPWSTR*);
    HRESULT(STDMETHODCALLTYPE* get_WebMessageAsJson)(void*, LPWSTR*);
    HRESULT(STDMETHODCALLTYPE* TryGetWebMessageAsString)(void*, LPWSTR*);
};
struct ICoreWebView2WebMessageReceivedEventArgs { ICoreWebView2WebMessageReceivedEventArgsVtbl* lpVtbl; };

struct ICoreWebView2NewWindowRequestedEventArgsVtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* get_Uri)(void*, LPWSTR*);
    HRESULT(STDMETHODCALLTYPE* put_NewWindow)(void*, void*);
    HRESULT(STDMETHODCALLTYPE* get_NewWindow)(void*, void**);
    HRESULT(STDMETHODCALLTYPE* put_Handled)(void*, BOOL);
};
struct ICoreWebView2NewWindowRequestedEventArgs { ICoreWebView2NewWindowRequestedEventArgsVtbl* lpVtbl; };

struct ICoreWebView2Vtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* get_Settings)(void*, ICoreWebView2Settings**);
    HRESULT(STDMETHODCALLTYPE* get_Source)(void*, LPWSTR*);
    HRESULT(STDMETHODCALLTYPE* Navigate)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* NavigateToString)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* add_NavigationStarting)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_NavigationStarting)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_ContentLoading)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_ContentLoading)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_SourceChanged)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_SourceChanged)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_HistoryChanged)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_HistoryChanged)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_NavigationCompleted)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_NavigationCompleted)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_FrameNavigationStarting)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_FrameNavigationStarting)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_FrameNavigationCompleted)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_FrameNavigationCompleted)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_ScriptDialogOpening)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_ScriptDialogOpening)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_PermissionRequested)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_PermissionRequested)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_ProcessFailed)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_ProcessFailed)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* AddScriptToExecuteOnDocumentCreated)(void*, LPCWSTR, void*);
    HRESULT(STDMETHODCALLTYPE* RemoveScriptToExecuteOnDocumentCreated)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* ExecuteScript)(void*, LPCWSTR, void*);
    HRESULT(STDMETHODCALLTYPE* CapturePreview)(void*, int32_t, void*, void*);
    HRESULT(STDMETHODCALLTYPE* Reload)(void*);
    HRESULT(STDMETHODCALLTYPE* PostWebMessageAsJson)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* PostWebMessageAsString)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* add_WebMessageReceived)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_WebMessageReceived)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* CallDevToolsProtocolMethod)(void*, LPCWSTR, LPCWSTR, void*);
    HRESULT(STDMETHODCALLTYPE* get_BrowserProcessId)(void*, uint32_t*);
    HRESULT(STDMETHODCALLTYPE* get_CanGoBack)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* get_CanGoForward)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* GoBack)(void*);
    HRESULT(STDMETHODCALLTYPE* GoForward)(void*);
    HRESULT(STDMETHODCALLTYPE* GetDevToolsProtocolEventReceiver)(void*, LPCWSTR, void**);
    HRESULT(STDMETHODCALLTYPE* Stop)(void*);
    HRESULT(STDMETHODCALLTYPE* add_NewWindowRequested)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_NewWindowRequested)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_DocumentTitleChanged)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_DocumentTitleChanged)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* get_DocumentTitle)(void*, LPWSTR*);
    HRESULT(STDMETHODCALLTYPE* AddHostObjectToScript)(void*, LPCWSTR, VARIANT*);
    HRESULT(STDMETHODCALLTYPE* RemoveHostObjectFromScript)(void*, LPCWSTR);
    HRESULT(STDMETHODCALLTYPE* OpenDevToolsWindow)(void*);
    HRESULT(STDMETHODCALLTYPE* add_ContainsFullScreenElementChanged)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_ContainsFullScreenElementChanged)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* get_ContainsFullScreenElement)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* add_WebResourceRequested)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_WebResourceRequested)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* AddWebResourceRequestedFilter)(void*, LPCWSTR, int32_t);
    HRESULT(STDMETHODCALLTYPE* RemoveWebResourceRequestedFilter)(void*, LPCWSTR, int32_t);
    HRESULT(STDMETHODCALLTYPE* add_WindowCloseRequested)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_WindowCloseRequested)(void*, int64_t);
};
struct ICoreWebView2 { ICoreWebView2Vtbl* lpVtbl; };

struct ICoreWebView2_2Vtbl {
    ICoreWebView2Vtbl base;
    HRESULT(STDMETHODCALLTYPE* add_WebResourceResponseReceived)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_WebResourceResponseReceived)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* NavigateWithWebResourceRequest)(void*, void*);
    HRESULT(STDMETHODCALLTYPE* add_DOMContentLoaded)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_DOMContentLoaded)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* get_CookieManager)(void*, void**);
    HRESULT(STDMETHODCALLTYPE* get_Environment)(void*, void**);
};

struct ICoreWebView2_3Vtbl {
    ICoreWebView2_2Vtbl base2;
    HRESULT(STDMETHODCALLTYPE* TrySuspend)(void*, void*);
    HRESULT(STDMETHODCALLTYPE* Resume)(void*);
    HRESULT(STDMETHODCALLTYPE* get_IsSuspended)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* SetVirtualHostNameToFolderMapping)(
        void*, LPCWSTR hostName, LPCWSTR folderPath, COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND accessKind);
    HRESULT(STDMETHODCALLTYPE* ClearVirtualHostNameToFolderMapping)(void*, LPCWSTR hostName);
};
struct ICoreWebView2_3 { ICoreWebView2_3Vtbl* lpVtbl; };

struct ICoreWebView2ControllerVtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* get_IsVisible)(void*, BOOL*);
    HRESULT(STDMETHODCALLTYPE* put_IsVisible)(void*, BOOL);
    HRESULT(STDMETHODCALLTYPE* get_Bounds)(void*, RECT*);
    HRESULT(STDMETHODCALLTYPE* put_Bounds)(void*, RECT);
    HRESULT(STDMETHODCALLTYPE* get_ZoomFactor)(void*, double*);
    HRESULT(STDMETHODCALLTYPE* put_ZoomFactor)(void*, double);
    HRESULT(STDMETHODCALLTYPE* add_ZoomFactorChanged)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_ZoomFactorChanged)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* SetBoundsAndZoomFactor)(void*, RECT, double);
    HRESULT(STDMETHODCALLTYPE* MoveFocus)(void*, COREWEBVIEW2_MOVE_FOCUS_REASON);
    HRESULT(STDMETHODCALLTYPE* add_MoveFocusRequested)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_MoveFocusRequested)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_GotFocus)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_GotFocus)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_LostFocus)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_LostFocus)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* add_AcceleratorKeyPressed)(void*, void*, int64_t*);
    HRESULT(STDMETHODCALLTYPE* remove_AcceleratorKeyPressed)(void*, int64_t);
    HRESULT(STDMETHODCALLTYPE* get_ParentWindow)(void*, HWND*);
    HRESULT(STDMETHODCALLTYPE* put_ParentWindow)(void*, HWND);
    HRESULT(STDMETHODCALLTYPE* NotifyParentWindowPositionChanged)(void*);
    HRESULT(STDMETHODCALLTYPE* Close)(void*);
    HRESULT(STDMETHODCALLTYPE* get_CoreWebView2)(void*, ICoreWebView2**);
};
struct ICoreWebView2Controller { ICoreWebView2ControllerVtbl* lpVtbl; };

struct ICoreWebView2EnvironmentVtbl {
    HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
    ULONG(STDMETHODCALLTYPE* AddRef)(void*);
    ULONG(STDMETHODCALLTYPE* Release)(void*);
    HRESULT(STDMETHODCALLTYPE* CreateCoreWebView2Controller)(void*, HWND parentWindow, void* handler);
};
struct ICoreWebView2Environment { ICoreWebView2EnvironmentVtbl* lpVtbl; };

using PFNCreateCoreWebView2EnvironmentWithOptions = HRESULT(STDAPICALLTYPE*)(
    LPCWSTR browserExecutableFolder,
    LPCWSTR userDataFolder,
    void* environmentOptions,
    void* environmentCreatedHandler);

}  // namespace gs::native::wv2
