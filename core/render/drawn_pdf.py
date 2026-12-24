# core/render/drawn_pdf.py — the editor's drawing of a score as a PDF, without LilyPond.
"""Fallback of the batch conversion when jianpu-ly or LilyPond fails (stage V5b).

The conversion worker has no window to print from, so headless Edge -- part of
Windows, though it can be uninstalled in the EU -- lays the score out with the
very scripts of the editor's page view and prints it. Whatever goes wrong (no
Edge, a text the parser cannot read, a time signature change inside a part) is
a False, and the caller goes on to the plainer fallbacks.
"""
import base64
import html
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Optional

from ..notation.jianpu import (
    JianpuParseError,
    jianpu_section_to_render_json,
    parse_jianpu_ly_text,
    score_header,
    score_repeats,
)
from ..utils import kill_with_this_process, log_message

_TIMEOUT_S = 60
_PROFILE_PREFIX = 'sumisora-edge-'
_edge_hung = False    # 本进程里 Edge 超时过一次：后面的文件不再各等一分钟


def _static_dir() -> Path:
    """The web UI's static files, which hold the drawing scripts and the score fonts."""
    root = Path(getattr(sys, '_MEIPASS', '') or Path(__file__).resolve().parents[2])
    return root / 'webui' / 'static'


def find_edge() -> Optional[Path]:
    """The installed Microsoft Edge, or None."""
    if os.name != 'nt':
        return None
    candidates: list[Path] = []
    try:
        import winreg
        for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            try:
                candidates.append(Path(winreg.QueryValue(
                    root, r'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe')))
            except OSError:
                pass
    except ImportError:
        pass
    for var in ('ProgramFiles(x86)', 'ProgramFiles', 'LocalAppData'):
        if os.environ.get(var):
            candidates.append(Path(os.environ[var]) / 'Microsoft' / 'Edge' / 'Application' / 'msedge.exe')
    return next((p for p in candidates if p.is_file()), None)


def _score_page(renders: list, title: str) -> str:
    """The HTML page that draws *renders* and nothing else, complete in itself."""
    static = _static_dir()
    css = (static / 'app.css').read_text(encoding='utf-8')

    def embedded(match: re.Match) -> str:
        data = base64.b64encode((static / match.group(1)).read_bytes()).decode('ascii')
        return f"url('data:font/otf;base64,{data}')"

    # 字体内嵌：file:// 页面跨文件取字体会被浏览器按跨源拦下
    fonts = '\n'.join(re.sub(r"url\('(fonts/[^']+)'\)", embedded, rule)
                      for rule in re.findall(r'@font-face \{[^}]*\}', css))
    library = (static / 'vendor' / 'jianpu-render' / 'dist' / 'jianpurender.js').read_text(encoding='utf-8')
    layout = (static / 'js' / 'scorepage.js').read_text(encoding='utf-8')
    data = json.dumps(renders).replace('<', '\\u003c')    # 歌词里的 </script> 不能截断脚本
    return f"""<!doctype html><html><head><meta charset="utf-8"><title>{html.escape(title)}</title><style>
{fonts}
@page {{ size: 210mm 297mm; margin: 0; }}
body {{ margin: 0; }}
body > svg {{ display: block; break-inside: avoid; }}
body > svg + svg {{ break-before: page; }}
#draft {{ width: 1600px; }}
@media print {{ #draft {{ display: none; }} }}   /* 脚本中途出错时印出白页，见 _has_text */
</style></head><body><div id="draft"></div>
<script>{library}</script>
<script type="module">
{layout}
await loadScoreFonts();
const draft = document.getElementById('draft');
const sheets = printSheets(jr, drawPages(jr, {data}, draft));
draft.replaceWith(...sheets);
</script></body></html>"""


def _remove_profile(profile: Path) -> None:
    """Delete a browser profile, waiting for processes that are still ending to let go of its files."""
    for _ in range(50):
        shutil.rmtree(profile, ignore_errors=True)
        if not profile.exists():
            return
        time.sleep(0.2)
    log_message(f'浏览器临时目录未能删除：{profile}', logging.WARNING)


def sweep_profiles() -> None:
    """Remove the browser profiles of conversions that were killed before they could."""
    for left in Path(tempfile.gettempdir()).glob(f'{_PROFILE_PREFIX}*'):
        try:
            if time.time() - left.stat().st_mtime > 10 * _TIMEOUT_S:   # 更新的可能正被另一个转换使用
                shutil.rmtree(left, ignore_errors=True)
        except OSError:
            pass


def _print_with_edge(edge: Path, page: Path, pdf: Path) -> bool:
    """Have headless *edge* print *page* to *pdf*; never leaves a browser process behind."""
    global _edge_hung
    # 配置目录用完即删；作业对象保证超时、或转换进程被结束时，浏览器的子进程也一起结束
    profile = Path(tempfile.mkdtemp(prefix=_PROFILE_PREFIX))
    try:
        proc = subprocess.Popen(
            [str(edge), '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
             f'--user-data-dir={profile}', '--no-pdf-header-footer', '--virtual-time-budget=30000',
             f'--print-to-pdf={pdf}', page.as_uri()],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        end_all = kill_with_this_process(proc)
        try:
            proc.wait(timeout=_TIMEOUT_S)
            # 启动的那个进程可能把活交给另一个再退出，所以再等一会儿文件
            for _ in range(100):
                if pdf.exists() or proc.returncode != 0:
                    break
                time.sleep(0.1)
        except subprocess.TimeoutExpired:
            _edge_hung = True
            log_message('无界面 Edge 打印超时。', logging.WARNING)
            return False
        finally:
            if proc.poll() is None:
                proc.kill()
            end_all()
            proc.wait(timeout=10)
    finally:
        _remove_profile(profile)
    return pdf.exists()


def _has_text(pdf: Path) -> bool:
    """Whether *pdf* opens and has text on every page: a page that failed to draw prints blank."""
    import pymupdf
    try:
        with pymupdf.open(str(pdf)) as doc:
            return len(doc) > 0 and all(str(p.get_text()).strip() for p in doc)
    except Exception:  # noqa: BLE001 — 打不开就是不能用
        return False


def render_drawn_pdf(
    text: str,
    title: str,
    output_pdf: Path,
    work_dir: Path,
    repeat_barlines: Optional[dict[int, dict[str, bool]]] = None,
    volta_brackets: Optional[list[dict]] = None,
) -> bool:
    """Draw the jianpu-ly *text* as the editor's page view does and save it as *output_pdf*."""
    if _edge_hung:
        return False
    edge = find_edge()
    if edge is None:
        log_message('未找到 Microsoft Edge，不能按编辑器排版输出。', logging.WARNING)
        return False
    try:
        doc = parse_jianpu_ly_text(text)
        if not doc.sections or any(not s.opens_part for s in doc.sections[1:]):
            log_message('谱中途换了拍号或没有音符，不能按编辑器排版输出。', logging.WARNING)
            return False
        renders = [jianpu_section_to_render_json(s, doc.key_header, doc.tempo) for s in doc.sections]
        renders[0]['header'] = score_header(doc)
        for render, marks in zip(renders, score_repeats(doc.sections, repeat_barlines, volta_brackets), strict=True):
            if marks:
                render['repeats'] = marks
        page = work_dir / 'drawn.html'
        printed = work_dir / 'drawn.pdf'
        printed.unlink(missing_ok=True)
        page.write_text(_score_page(renders, title), encoding='utf-8')
        if not _print_with_edge(edge, page.resolve(), printed.resolve()) or not _has_text(printed):
            log_message('无界面 Edge 没有印出谱面。', logging.WARNING)
            return False
        output_pdf.write_bytes(printed.read_bytes())
        return True
    except (JianpuParseError, OSError, subprocess.SubprocessError) as exc:
        log_message(f'按编辑器排版输出失败：{exc}', logging.WARNING)
        return False
