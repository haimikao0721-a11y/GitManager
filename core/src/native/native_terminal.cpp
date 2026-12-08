#include "native_app.hpp"

#include <algorithm>

namespace gs::native {

namespace {

const uint32_t kAnsi16Palette[16] = {
    0x1F2430, 0xF87171, 0x34D399, 0xFBBF24, 0x60A5FA, 0xC084FC, 0x2DD4BF, 0xD1D5DB,
    0x6B7280, 0xFCA5A5, 0x6EE7B7, 0xFDE68A, 0x93C5FD, 0xD8B4FE, 0x5EEAD4, 0xF9FAFB
};

void EnsureLineSize(std::vector<std::vector<TermCell>>& lines, int row, int cols) {
    if (row >= static_cast<int>(lines.size())) {
        lines.resize(static_cast<size_t>(row + 1));
    }
    if (static_cast<int>(lines[static_cast<size_t>(row)].size()) < cols) {
        lines[static_cast<size_t>(row)].resize(static_cast<size_t>(cols));
    }
}

void ApplySgrCodes(const std::string& seq, int& fg, int& bg, bool& bold) {
    if (seq.empty()) {
        fg = -1;
        bg = -1;
        bold = false;
        return;
    }
    size_t pos = 0;
    while (pos <= seq.size()) {
        size_t semi = seq.find(';', pos);
        std::string tok = (semi == std::string::npos) ? seq.substr(pos) : seq.substr(pos, semi - pos);
        int code = tok.empty() ? 0 : std::atoi(tok.c_str());
        if (code == 0) {
            fg = -1;
            bg = -1;
            bold = false;
        } else if (code == 1) {
            bold = true;
        } else if (code == 22) {
            bold = false;
        } else if (code >= 30 && code <= 37) {
            fg = code - 30;
        } else if (code == 39) {
            fg = -1;
        } else if (code >= 40 && code <= 47) {
            bg = code - 40;
        } else if (code == 49) {
            bg = -1;
        } else if (code >= 90 && code <= 97) {
            fg = (code - 90) + 8;
        } else if (code >= 100 && code <= 107) {
            bg = (code - 100) + 8;
        }
        if (semi == std::string::npos) break;
        pos = semi + 1;
    }
}

}  // namespace

void NativeApp::CreateTerminalTab(const std::string& repoPath, const std::string& shell) {
    std::string cwd = repoPath;
    if (cwd.empty() && selectedRepoIndex_ >= 0 && selectedRepoIndex_ < static_cast<int>(repos_.size())) {
        cwd = repos_[static_cast<size_t>(selectedRepoIndex_)].value("path", "");
    }
    if (cwd.empty()) cwd = HomeDir();

    TerminalLaunchOptions opts;
    opts.cwd = cwd;
    opts.shell = shell.empty() ? preferredShell_ : shell;
    opts.cols = 110;
    opts.rows = 30;

    std::string err;
    auto session = TerminalManager::Instance().Start(opts, err);
    if (!session) {
        ShowToast(Utf8ToWide(err.empty() ? "启动 ConPTY 终端失败" : err), true);
        return;
    }

    auto tab = std::make_shared<NativeTerminalTab>();
    TerminalInfo info = session->Info();
    tab->id = info.id;
    tab->shell = info.shell;
    tab->cwd = info.cwd;
    tab->repoPath = repoPath;
    std::string folder = PathToUtf8(PathFromUtf8(cwd).filename());
    tab->title = (folder.empty() ? "shell" : folder) + " (" + info.shell + ")";
    tab->session = session;
    tab->cols = opts.cols;
    tab->rows = opts.rows;
    tab->lines.assign(static_cast<size_t>(tab->rows), std::vector<TermCell>(static_cast<size_t>(tab->cols)));

    std::string tid = tab->id;
    tab->readerThread = std::thread([this, tab, tid]() {
        while (!tab->stopReader.load() && !tab->session->IsClosed()) {
            std::string chunk;
            if (tab->session->Read(chunk, 120) && !chunk.empty()) {
                ProcessTerminalOutput(tid, chunk);
                if (hwnd_ && IsWindow(hwnd_)) {
                    PostMessageW(hwnd_, WM_APP_TERM_DATA, 0, 0);
                }
            }
        }
        tab->exited = true;
        if (hwnd_ && IsWindow(hwnd_)) PostMessageW(hwnd_, WM_APP_TERM_DATA, 0, 0);
    });

    termTabs_.push_back(tab);
    activeTermTabId_ = tab->id;
    if (hwnd_) InvalidateRect(hwnd_, nullptr, FALSE);
}

void NativeApp::CloseTerminalTab(const std::string& id) {
    for (size_t i = 0; i < termTabs_.size(); ++i) {
        if (termTabs_[i]->id == id) {
            auto tab = termTabs_[i];
            tab->stopReader.store(true);
            TerminalManager::Instance().Close(id);
            if (tab->readerThread.joinable()) tab->readerThread.join();
            termTabs_.erase(termTabs_.begin() + static_cast<ptrdiff_t>(i));
            if (activeTermTabId_ == id) {
                activeTermTabId_ = termTabs_.empty() ? std::string{} : termTabs_.back()->id;
            }
            if (hwnd_) InvalidateRect(hwnd_, nullptr, FALSE);
            return;
        }
    }
}

void NativeApp::CloseAllTerminalTabs() {
    for (auto& tab : termTabs_) {
        tab->stopReader.store(true);
    }
    TerminalManager::Instance().CloseAll();
    for (auto& tab : termTabs_) {
        if (tab->readerThread.joinable()) tab->readerThread.join();
    }
    termTabs_.clear();
    activeTermTabId_.clear();
}

void NativeApp::ProcessTerminalOutput(const std::string& tabId, const std::string& bytes) {
    std::shared_ptr<NativeTerminalTab> target;
    for (const auto& t : termTabs_) {
        if (t->id == tabId) {
            target = t;
            break;
        }
    }
    if (!target) return;

    std::lock_guard<std::mutex> lock(target->gridMutex);
    std::wstring wtext = Utf8ToWide(bytes);
    if (wtext.empty()) return;

    auto topRow = [&]() {
        return std::max(0, static_cast<int>(target->lines.size()) - target->rows);
    };

    for (wchar_t ch : wtext) {
        if (target->escState == 1) {
            if (ch == L'[') {
                target->escState = 2;
                target->escBuf.clear();
            } else if (ch == L']') {
                target->escState = 3;
                target->escBuf.clear();
            } else {
                target->escState = 0;
            }
            continue;
        }
        if (target->escState == 2) {
            if (ch >= 0x40 && ch <= 0x7E) {
                char cmd = static_cast<char>(ch);
                std::string arg = target->escBuf;
                target->escState = 0;
                target->escBuf.clear();

                int top = topRow();
                if (cmd == 'm') {
                    ApplySgrCodes(arg, target->curFg, target->curBg, target->curBold);
                } else if (cmd == 'J') {
                    int mode = arg.empty() ? 0 : std::atoi(arg.c_str());
                    if (mode == 2 || mode == 3) {
                        for (int r = top; r < top + target->rows; ++r) {
                            EnsureLineSize(target->lines, r, target->cols);
                            std::fill(target->lines[static_cast<size_t>(r)].begin(),
                                      target->lines[static_cast<size_t>(r)].end(), TermCell{});
                        }
                        target->curCol = 0;
                        target->curRow = top;
                    }
                } else if (cmd == 'K') {
                    int r = top + target->curRow;
                    EnsureLineSize(target->lines, r, target->cols);
                    int mode = arg.empty() ? 0 : std::atoi(arg.c_str());
                    if (mode == 0) {
                        for (int c = target->curCol; c < target->cols; ++c) {
                            target->lines[static_cast<size_t>(r)][static_cast<size_t>(c)] = TermCell{};
                        }
                    } else if (mode == 2) {
                        std::fill(target->lines[static_cast<size_t>(r)].begin(),
                                  target->lines[static_cast<size_t>(r)].end(), TermCell{});
                    }
                } else if (cmd == 'H' || cmd == 'f') {
                    int row = 1;
                    int col = 1;
                    size_t semi = arg.find(';');
                    if (semi == std::string::npos) {
                        if (!arg.empty()) row = std::max(1, std::atoi(arg.c_str()));
                    } else {
                        std::string a = arg.substr(0, semi);
                        std::string b = arg.substr(semi + 1);
                        if (!a.empty()) row = std::max(1, std::atoi(a.c_str()));
                        if (!b.empty()) col = std::max(1, std::atoi(b.c_str()));
                    }
                    target->curRow = std::clamp(row - 1, 0, target->rows - 1);
                    target->curCol = std::clamp(col - 1, 0, target->cols - 1);
                } else if (cmd == 'A') {
                    int n = arg.empty() ? 1 : std::max(1, std::atoi(arg.c_str()));
                    target->curRow = std::max(0, target->curRow - n);
                } else if (cmd == 'B') {
                    int n = arg.empty() ? 1 : std::max(1, std::atoi(arg.c_str()));
                    target->curRow = std::min(target->rows - 1, target->curRow + n);
                } else if (cmd == 'C') {
                    int n = arg.empty() ? 1 : std::max(1, std::atoi(arg.c_str()));
                    target->curCol = std::min(target->cols - 1, target->curCol + n);
                } else if (cmd == 'D') {
                    int n = arg.empty() ? 1 : std::max(1, std::atoi(arg.c_str()));
                    target->curCol = std::max(0, target->curCol - n);
                }
            } else {
                target->escBuf.push_back(static_cast<char>(ch));
            }
            continue;
        }
        if (target->escState == 3) {
            if (ch == L'\x07' || ch == L'\\') target->escState = 0;
            continue;
        }

        if (ch == L'\x1b') {
            target->escState = 1;
            continue;
        }
        if (ch == L'\r') {
            target->curCol = 0;
            continue;
        }
        if (ch == L'\n') {
            target->curCol = 0;
            target->curRow++;
            if (target->curRow >= target->rows) {
                target->lines.emplace_back(static_cast<size_t>(target->cols), TermCell{});
                target->curRow = target->rows - 1;
                if (target->lines.size() > 1500) {
                    target->lines.erase(target->lines.begin(), target->lines.begin() + 200);
                }
            }
            continue;
        }
        if (ch == L'\b') {
            if (target->curCol > 0) --target->curCol;
            continue;
        }
        if (ch == L'\t') {
            int nextStop = ((target->curCol / 8) + 1) * 8;
            target->curCol = std::min(target->cols - 1, nextStop);
            continue;
        }
        if (ch < 32) continue;

        int absRow = topRow() + target->curRow;
        EnsureLineSize(target->lines, absRow, target->cols);
        TermCell cell;
        cell.ch = ch;
        cell.fgIdx = target->curFg;
        cell.bgIdx = target->curBg;
        cell.bold = target->curBold;
        target->lines[static_cast<size_t>(absRow)][static_cast<size_t>(target->curCol)] = cell;
        target->curCol++;
        if (target->curCol >= target->cols) {
            target->curCol = 0;
            target->curRow++;
            if (target->curRow >= target->rows) {
                target->lines.emplace_back(static_cast<size_t>(target->cols), TermCell{});
                target->curRow = target->rows - 1;
            }
        }
    }
}

void NativeApp::SendTerminalInput(const std::string& utf8) {
    if (utf8.empty()) return;
    for (const auto& t : termTabs_) {
        if (t->id == activeTermTabId_ && t->session) {
            t->session->Write(utf8);
            return;
        }
    }
}

void NativeApp::SendTerminalKey(WPARAM vk) {
    if (vk == VK_RETURN) SendTerminalInput("\r");
    else if (vk == VK_BACK) SendTerminalInput("\x7f");
    else if (vk == VK_TAB) SendTerminalInput("\t");
    else if (vk == VK_UP) SendTerminalInput("\x1b[A");
    else if (vk == VK_DOWN) SendTerminalInput("\x1b[B");
    else if (vk == VK_RIGHT) SendTerminalInput("\x1b[C");
    else if (vk == VK_LEFT) SendTerminalInput("\x1b[D");
    else if (vk == VK_HOME) SendTerminalInput("\x1b[H");
    else if (vk == VK_END) SendTerminalInput("\x1b[F");
    else if (vk == VK_DELETE) SendTerminalInput("\x1b[3~");
}

void NativeApp::ResizeActiveTerminal(int cols, int rows) {
    cols = std::clamp(cols, 40, 240);
    rows = std::clamp(rows, 10, 90);
    for (const auto& t : termTabs_) {
        if (t->id == activeTermTabId_) {
            if (t->cols != cols || t->rows != rows) {
                t->cols = cols;
                t->rows = rows;
                if (t->session) t->session->Resize(cols, rows);
            }
            return;
        }
    }
}

void NativeApp::PaintTerminalPage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    const float pad = 10.0f;
    D2D1_RECT_F bar = D2D1::RectF(bounds.left + pad, bounds.top + 8, bounds.right - pad, bounds.top + 44);
    FillRoundRect(bar, 8.0f, pal.panel);
    StrokeRoundRect(bar, 8.0f, pal.border);

    float x = bar.left + 8.0f;
    for (const auto& t : termTabs_) {
        bool act = (t->id == activeTermTabId_);
        std::wstring lbl = Utf8ToWide(t->title + (t->exited ? " [已退出]" : ""));
        float tw = std::clamp(static_cast<float>(lbl.size()) * 7.6f + 38.0f, 110.0f, 220.0f);
        if (x + tw > bar.right - 220) break;
        D2D1_RECT_F tr = D2D1::RectF(x, bar.top + 5, x + tw, bar.bottom - 5);
        FillRoundRect(tr, 5.0f, act ? pal.accentSoft : pal.panelSoft);
        StrokeRoundRect(tr, 5.0f, act ? pal.accentBorder : pal.border);
        DrawTextClipped(lbl, D2D1::RectF(tr.left + 8, tr.top, tr.right - 20, tr.bottom),
                        act ? fmtSmallCenter_ : fmtSmall_, act ? pal.accent : pal.textStrong);
        hits_.push_back({D2D1::RectF(tr.left, tr.top, tr.right - 20, tr.bottom), "term_select_tab", t->id, -1});
        D2D1_RECT_F cr = D2D1::RectF(tr.right - 18, tr.top + 3, tr.right - 2, tr.bottom - 3);
        DrawTextClipped(L"×", cr, fmtSmallCenter_, pal.faint, false);
        hits_.push_back({cr, "term_close_tab", t->id, -1});
        x += tw + 6.0f;
    }

    DrawButton(D2D1::RectF(bar.right - 210, bar.top + 5, bar.right - 110, bar.bottom - 5),
               T(L"+ 新建终端", L"+ New Shell"), "term_new_tab", "", -1, true);
    DrawButton(D2D1::RectF(bar.right - 104, bar.top + 5, bar.right - 8, bar.bottom - 5),
               T(L"回工作区", L"Workspace"), "nav_workspace");

    termBodyRect_ = D2D1::RectF(bounds.left + pad, bar.bottom + 8, bounds.right - pad, bounds.bottom - 8);
    D2D1_COLOR_F termBg = pal.isDark ? Hex(0x0D1117) : Hex(0x14171F);
    FillRoundRect(termBodyRect_, 8.0f, termBg);
    StrokeRoundRect(termBodyRect_, 8.0f, activeFocus_ == "terminal" ? pal.accent : pal.borderStrong,
                    activeFocus_ == "terminal" ? 1.5f : 1.0f);
    hits_.push_back({termBodyRect_, "focus_terminal", "", -1});

    std::shared_ptr<NativeTerminalTab> activeTab;
    for (const auto& t : termTabs_) {
        if (t->id == activeTermTabId_) {
            activeTab = t;
            break;
        }
    }
    if (!activeTab) {
        DrawTextClipped(T(L"点击右上角「+ 新建终端」启动原生 ConPTY 命令行（零浏览器开销，支持彩色输出与交互命令）",
                          L"Click '+ New Shell' to launch a native ConPTY session"),
                        termBodyRect_, fmtSmallCenter_, Hex(0x9CA3AF));
        return;
    }

    float cellW = 7.4f;
    float cellH = 18.0f;
    int fitCols = static_cast<int>((RectW(termBodyRect_) - 20.0f) / cellW);
    int fitRows = static_cast<int>((RectH(termBodyRect_) - 16.0f) / cellH);
    ResizeActiveTerminal(fitCols, fitRows);

    std::lock_guard<std::mutex> lock(activeTab->gridMutex);
    int totalLines = static_cast<int>(activeTab->lines.size());
    int startRow = std::max(0, totalLines - activeTab->rows - activeTab->scrollOffset);

    activeTarget_->PushAxisAlignedClip(ShrinkRect(termBodyRect_, 8, 6), D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    for (int vr = 0; vr < activeTab->rows && (startRow + vr) < totalLines; ++vr) {
        const auto& rowCells = activeTab->lines[static_cast<size_t>(startRow + vr)];
        float ry = termBodyRect_.top + 8.0f + static_cast<float>(vr) * cellH;
        // Batch contiguous characters with identical color for blazing-fast DrawText calls!
        size_t c = 0;
        while (c < rowCells.size()) {
            int fg = rowCells[c].fgIdx;
            int bg = rowCells[c].bgIdx;
            std::wstring run;
            size_t cStart = c;
            while (c < rowCells.size() && rowCells[c].fgIdx == fg && rowCells[c].bgIdx == bg) {
                run.push_back(rowCells[c].ch);
                ++c;
            }
            if (bg >= 0 && bg < 16) {
                activeTarget_->FillRectangle(
                    D2D1::RectF(termBodyRect_.left + 10 + static_cast<float>(cStart) * cellW, ry,
                                termBodyRect_.left + 10 + static_cast<float>(c) * cellW, ry + cellH),
                    Brush(Hex(kAnsi16Palette[bg])));
            }
            bool allSpace = true;
            for (wchar_t ch : run) {
                if (ch != L' ') {
                    allSpace = false;
                    break;
                }
            }
            if (!allSpace) {
                D2D1_COLOR_F col = (fg >= 0 && fg < 16) ? Hex(kAnsi16Palette[fg]) : Hex(0xE5E7EB);
                DrawTextClipped(run,
                                D2D1::RectF(termBodyRect_.left + 10 + static_cast<float>(cStart) * cellW, ry,
                                            termBodyRect_.left + 10 + static_cast<float>(c) * cellW + 4.0f, ry + cellH),
                                fmtTerm_, col, false);
            }
        }
    }

    // Draw cursor caret
    if (activeFocus_ == "terminal" && !activeTab->exited && activeTab->scrollOffset == 0) {
        float cx = termBodyRect_.left + 10.0f + static_cast<float>(activeTab->curCol) * cellW;
        float cy = termBodyRect_.top + 8.0f + static_cast<float>(activeTab->curRow) * cellH;
        activeTarget_->FillRectangle(D2D1::RectF(cx, cy + 2, cx + 2.0f, cy + cellH - 2),
                                     Brush(Hex(0x60A5FA)));
    }
    activeTarget_->PopAxisAlignedClip();
}

bool NativeApp::HandleTerminalAction(const std::string& action, const std::string& arg, int) {
    if (action == "term_new_tab") {
        CreateTerminalTab(arg);
        activeFocus_ = "terminal";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "term_select_tab") {
        activeTermTabId_ = arg;
        activeFocus_ = "terminal";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "term_close_tab") {
        CloseTerminalTab(arg);
        return true;
    }
    if (action == "focus_terminal") {
        activeFocus_ = "terminal";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "open_repo_terminal" || action == "open_terminal_for") {
        std::string rp = arg;
        if (rp.empty() && CurrentRepo()) rp = CurrentRepo()->value("path", "");
        activePage_ = PageId::Terminal;
        CreateTerminalTab(rp);
        activeFocus_ = "terminal";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    return false;
}

}  // namespace gs::native
