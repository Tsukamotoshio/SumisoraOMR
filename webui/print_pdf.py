# webui/print_pdf.py — print the page shown in the window to a PDF file.
"""WebView2's own print-to-PDF, for the editor's "export as laid out here" (V5a).

What gets printed is up to the page's ``@media print`` rules (app.css): the
editor puts the score's pages into ``#score-print`` and everything else is
hidden on paper.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path
from typing import Any, Optional

_TIMEOUT_S = 60.0


def print_window_to_pdf(window: Any, dest: Path) -> Optional[str]:
    """Print *window*'s page to *dest* as A4 without margins; returns the reason on failure.

    Must not be called on the UI thread: it waits for the print to finish,
    which needs that thread's message loop.
    """
    form = getattr(window, 'native', None)
    if sys.platform != 'win32' or form is None:
        return 'no window'
    started: dict[str, Any] = {}
    try:
        from System import Action  # noqa: PLC0415  # pyright: ignore[reportMissingImports] — pythonnet

        def _start() -> None:
            # 异常不能穿过 Invoke 抛回来（会成为 .NET 侧的未处理异常），所以记下来再判断
            try:
                core = form.browser.webview.CoreWebView2
                settings = core.Environment.CreatePrintSettings()
                settings.PageWidth, settings.PageHeight = 210 / 25.4, 297 / 25.4   # 英寸
                settings.MarginTop = settings.MarginBottom = settings.MarginLeft = settings.MarginRight = 0.0
                settings.ShouldPrintHeaderAndFooter = False
                settings.ShouldPrintBackgrounds = False
                started['task'] = core.PrintToPdfAsync(str(dest), settings)
            except Exception as exc:  # noqa: BLE001
                started['error'] = str(exc)

        form.Invoke(Action(_start))
        task = started.get('task')
        if task is None:
            return started.get('error') or 'print did not start'
        deadline = time.monotonic() + _TIMEOUT_S
        while not task.IsCompleted:    # 轮询而不是 task.Wait()：后者可能攥着 GIL 等 UI 线程
            if time.monotonic() > deadline:
                return 'timeout'
            time.sleep(0.05)
        if task.IsFaulted or task.IsCanceled or not task.Result:
            return str(task.Exception.InnerException.Message) if task.IsFaulted else 'print failed'
        return None
    except Exception as exc:  # noqa: BLE001 — a failed export must reach the user as a message
        return str(exc)
