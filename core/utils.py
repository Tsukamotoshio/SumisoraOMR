# core/utils.py — Shared utility functions.
# Split from convert.py.
import hashlib
import json
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Callable, Optional

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont

try:
    import pymupdf as _pymupdf  # PyMuPDF; the legacy `fitz` alias is deprecated since 1.28
except Exception:
    _pymupdf = None  # type: ignore

from .config import (
    AUDIVERIS_RUNTIME_DIR_NAME,
    AUDIVERIS_SOURCE_DIR_NAMES,
    CJK_FONT_CANDIDATES,
    CONVERSION_HISTORY_FILE,
    CONVERSION_PIPELINE_VERSION,
    LOGGER,
    OMR_ENGINE_DIR_NAME,
    RUNTIME_ASSETS_DIR_NAME,
    SUPPORTED_AUDIO_SUFFIXES,
    SUPPORTED_INPUT_SUFFIXES,
    AppConfig,
    ConversionSummary,
)

# 可变全局：由 setup_logging 在首次调用时赋值
LOG_FILE_PATH: Optional[Path] = None

USER_CONFIG_DIR_NAME = 'SumisoraOMR'


def get_app_base_dir() -> Path:
    """Return the application root directory (exe parent when frozen, script parent otherwise)."""
    if getattr(sys, 'frozen', False):
        return Path(sys.executable).resolve().parent
    # core/utils.py is one level below the project root
    return Path(__file__).resolve().parent.parent


def get_user_config_dir() -> Path:
    """Return a per-user config directory outside the packaged app installation."""
    if platform.system() == 'Windows':
        local_app_data = os.environ.get('LOCALAPPDATA', '')
        if local_app_data:
            return Path(local_app_data) / USER_CONFIG_DIR_NAME
    elif platform.system() == 'Darwin':
        return Path.home() / 'Library' / 'Application Support' / USER_CONFIG_DIR_NAME

    xdg_config = os.environ.get('XDG_CONFIG_HOME')
    if xdg_config:
        return Path(xdg_config) / USER_CONFIG_DIR_NAME
    return Path.home() / '.config' / USER_CONFIG_DIR_NAME


def get_runtime_search_roots() -> list[Path]:
    """Return a deduplicated list of runtime asset search roots."""
    roots: list[Path] = []
    seen: set[str] = set()
    base_dir = get_app_base_dir()
    candidates: list[Path] = [base_dir, base_dir / '_internal']

    meipass = getattr(sys, '_MEIPASS', None)
    if meipass:
        candidates.append(Path(meipass))

    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            resolved = candidate
        key = str(resolved)
        if key in seen:
            continue
        seen.add(key)
        roots.append(resolved)
    return roots


def _get_logs_dir(base_dir: Path) -> Path:
    """Return the logs directory.

    When frozen (installed under a protected path such as C:\\Program Files),
    redirect logs to %LOCALAPPDATA%\\SumisoraOMR\\logs so that normal users can
    write log files without requiring administrator privileges.
    """
    if getattr(sys, 'frozen', False):
        local_app_data = os.environ.get('LOCALAPPDATA', '')
        if local_app_data:
            return Path(local_app_data) / 'SumisoraOMR' / AppConfig().logs_dir_name
    return base_dir / AppConfig().logs_dir_name


def setup_logging(base_dir: Path) -> Optional[Path]:
    """Initialise logging to a timestamped file under logs/; return the log file path."""
    global LOG_FILE_PATH

    if LOGGER.handlers:
        return LOG_FILE_PATH

    logs_dir = _get_logs_dir(base_dir)
    logs_dir.mkdir(parents=True, exist_ok=True)
    LOG_FILE_PATH = logs_dir / f'convert-{time.strftime("%Y%m%d-%H%M%S")}.log'

    LOGGER.setLevel(logging.INFO)
    LOGGER.propagate = False

    file_handler = logging.FileHandler(LOG_FILE_PATH, encoding='utf-8')
    file_handler.setFormatter(logging.Formatter('%(asctime)s [%(levelname)s] %(message)s'))
    LOGGER.addHandler(file_handler)
    return LOG_FILE_PATH


def log_message(message: str, level: int = logging.INFO) -> None:
    """Print message to stdout and write it to the log file, initialising logging lazily if needed."""
    try:
        sys.stdout.buffer.write((message + '\n').encode('utf-8', errors='replace'))
    except Exception:
        try:
            print(message)
        except Exception:
            pass
    if not LOGGER.handlers:
        try:
            setup_logging(get_app_base_dir())
        except OSError:
            return
    if LOGGER.handlers:
        LOGGER.log(level, message)


def safe_remove_file(path: Path) -> None:
    """Delete a file silently, ignoring missing-file or OS errors."""
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def safe_remove_tree(path: Path) -> None:
    """Delete an entire directory tree, silently ignoring errors."""
    shutil.rmtree(path, ignore_errors=True)


def get_pdf_page_count(pdf_path: Path) -> int:
    """Return the page count of a PDF, or 0 if unreadable."""
    if _pymupdf is None or pdf_path.suffix.lower() != '.pdf' or not pdf_path.exists():
        return 0
    try:
        with _pymupdf.open(str(pdf_path)) as doc:
            return doc.page_count
    except Exception:
        return 0


def compute_file_sha256(file_path: Path) -> str:
    """Compute the SHA-256 hex digest of a file."""
    hasher = hashlib.sha256()
    with file_path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            hasher.update(chunk)
    return hasher.hexdigest()


def load_conversion_history(base_dir: Path) -> dict[str, dict]:
    """Load the conversion history from JSON."""
    history_path = base_dir / CONVERSION_HISTORY_FILE
    if not history_path.exists():
        return {}
    try:
        data = json.loads(history_path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError) as exc:
        log_message(f'读取转换记录失败，将忽略旧记录：{exc}', logging.WARNING)
        return {}


def atomic_write_text(path: Path, text: str, encoding: str = 'utf-8') -> None:
    """Write *text* to *path* atomically: write a temp file, then os.replace().

    A direct ``write_text`` truncates the target before writing, so a crash or
    power loss mid-write leaves an empty/half-written file. Writing to a sibling
    temp file and renaming means readers ever only see the old file or the new
    one — never a partial one (os.replace is atomic on the same filesystem).
    Raises on failure so callers can decide how to report it.
    """
    path = Path(path)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=path.name + '.', suffix='.tmp'
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, 'w', encoding=encoding) as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def save_conversion_history(base_dir: Path, history: dict[str, dict]) -> None:
    """Serialise the conversion history dict to JSON and write it to disk atomically."""
    history_path = base_dir / CONVERSION_HISTORY_FILE
    try:
        atomic_write_text(history_path, json.dumps(history, ensure_ascii=False, indent=2))
    except OSError as exc:
        log_message(f'保存转换记录失败: {exc}', logging.WARNING)


def has_existing_output_match(pdf_file: Path, output_pdf: Path, output_midi: Optional[Path], history: dict[str, dict]) -> bool:
    """Return True if the output files already exist and the source file is unchanged.

    Duplicate detection is based purely on:
      1. The final output PDF (and MIDI if requested) must exist in Output/.
      2. The source file SHA-256 must match the recorded value.

    Pipeline version is intentionally NOT checked here — algorithm updates do NOT
    force re-conversion.  If a user wants to regenerate output after an algorithm
    update they should delete the relevant Output/ files manually.
    Intermediate files (editor-workspace .jianpu.txt) are always overwritten by
    _save_editor_files whenever a conversion actually runs.
    """
    if not output_pdf.exists():
        return False
    if output_midi is not None and not output_midi.exists():
        return False
    record = history.get(pdf_file.name)
    if not isinstance(record, dict):
        return False
    try:
        current_sha256 = compute_file_sha256(pdf_file)
    except OSError as exc:
        log_message(f'计算文件摘要失败，将继续转换 {pdf_file.name}：{exc}', logging.WARNING)
        return False
    return record.get('sha256') == current_sha256


def confirm_skip_all_existing(duplicate_names: list[str]) -> bool:
    """Show the user a list of files with existing outputs and ask whether to skip all."""
    if not duplicate_names:
        return False
    log_message('检测到以下文件在 Output 中已存在与上次相同的转换结果:')
    for name in duplicate_names:
        log_message(f'  - {name}')
    answer = input('是否全部跳过这些重复文件？（Y/N） ').strip().upper()
    return answer == 'Y'


def update_conversion_history(history: dict[str, dict], pdf_file: Path, output_pdf: Path, output_midi: Optional[Path]) -> None:
    """Record the conversion result for a file in the history dict."""
    try:
        source_stat = pdf_file.stat()
        sha256 = compute_file_sha256(pdf_file)
    except OSError as exc:
        log_message(f'更新转换记录失败: {pdf_file.name}，原因: {exc}', logging.WARNING)
        return
    history[pdf_file.name] = {
        'sha256': sha256,
        'pipeline_version': CONVERSION_PIPELINE_VERSION,
        'source_size': source_stat.st_size,
        'source_mtime_ns': source_stat.st_mtime_ns,
        'output_pdf': output_pdf.name,
        'output_midi': output_midi.name if output_midi is not None and output_midi.exists() else '',
        'updated_at': time.strftime('%Y-%m-%d %H:%M:%S'),
    }


def _resolve_cjk_font() -> Optional[tuple[str, Path]]:
    for font_name, candidate in CJK_FONT_CANDIDATES:
        path = Path(os.path.expandvars(candidate))
        if path.exists():
            return font_name, path
    return None


def resolve_font_path() -> Optional[Path]:
    """Return the first available CJK font file path for direct PDF rendering."""
    r = _resolve_cjk_font()
    return r[1] if r else None


def resolve_lilypond_font_name() -> Optional[str]:
    """Return the first available CJK font name for LilyPond font configuration."""
    r = _resolve_cjk_font()
    return r[0] if r else None


def register_pdf_font() -> str:
    """Register a CJK font with reportlab and return the font name used; falls back to Helvetica."""
    font_path = resolve_font_path()
    if font_path is not None:
        font_name = 'ChineseFont'
        try:
            if font_path.suffix.lower() == '.ttc':
                pdfmetrics.registerFont(TTFont(font_name, str(font_path), subfontIndex=0))
            else:
                pdfmetrics.registerFont(TTFont(font_name, str(font_path)))
            return font_name
        except Exception as exc:
            LOGGER.debug('register_pdf_font: 注册 CJK 字体 %s 失败，尝试 CID 回退: %s', font_path.name, exc)
    try:
        pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
        return 'STSong-Light'
    except Exception as exc:
        LOGGER.debug('register_pdf_font: CID 字体回退失败，使用 Helvetica: %s', exc)
        return 'Helvetica'


def build_safe_ascii_name(name: str, fallback: str = 'file') -> str:
    """Convert a string to a safe ASCII filename."""
    safe_name = re.sub(r'[^A-Za-z0-9._-]+', '_', name).strip('._-')
    return safe_name or fallback


def is_supported_score_file(path: Path) -> bool:
    """Return True if the path is a supported input file (score image/PDF or audio)."""
    if not path.is_file():
        return False
    suffix = path.suffix.lower()
    return suffix in SUPPORTED_INPUT_SUFFIXES or suffix in SUPPORTED_AUDIO_SUFFIXES


def find_packaged_runtime_dir(dir_name: str) -> Optional[Path]:
    """Find a named subdirectory under any runtime search root."""
    for root in get_runtime_search_roots():
        for candidate in [root / dir_name, root / RUNTIME_ASSETS_DIR_NAME / dir_name]:
            if candidate.exists() and candidate.is_dir():
                return candidate
    return None


def find_local_tessdata_dir() -> Optional[Path]:
    """Locate the local Tesseract tessdata directory used by Audiveris for OCR."""
    candidates: list[Path] = []
    for base_dir in get_runtime_search_roots():
        omr_engine_dir = base_dir / OMR_ENGINE_DIR_NAME
        candidates.extend([
            base_dir / 'tessdata',
            base_dir / RUNTIME_ASSETS_DIR_NAME / 'tessdata',
        ])
        # 源码树里的 tessdata：目录名可能是子模块的 'audiveris'，也可能是官方源码包
        # 解出来的 'audiveris-<版本>'——两者都试，名字统一由 config 的
        # AUDIVERIS_SOURCE_DIR_NAMES 提供，避免版本号散落在各处。
        for source_name in AUDIVERIS_SOURCE_DIR_NAMES:
            candidates.extend([
                base_dir / source_name / 'app' / 'dev' / 'tessdata',
                base_dir / source_name / 'dev' / 'tessdata',
                omr_engine_dir / source_name / 'app' / 'dev' / 'tessdata',
                omr_engine_dir / source_name / 'dev' / 'tessdata',
            ])

    packaged_audiveris_dir = find_packaged_runtime_dir(AUDIVERIS_RUNTIME_DIR_NAME)
    if packaged_audiveris_dir is not None:
        candidates.append(packaged_audiveris_dir / 'tessdata')

    for candidate in candidates:
        if candidate.exists() and candidate.is_dir():
            return candidate
    return None


def build_runtime_paths(base_dir: Path, config: AppConfig) -> tuple[Path, Path, Path]:
    """Build Path objects for the input, output, and temp directories."""
    input_dir = base_dir / config.input_dir_name
    output_dir = base_dir / config.output_dir_name
    temp_dir = base_dir / config.temp_dir_name
    return input_dir, output_dir, temp_dir


def find_first_musicxml_file(audiveris_out: Path, preferred_stem: str) -> Optional[Path]:
    """Find the first MXL/MusicXML in an Audiveris output dir, preferring the given stem."""
    candidates = sorted(
        list(audiveris_out.rglob(f'{preferred_stem}*.mxl')) +
        list(audiveris_out.rglob(f'{preferred_stem}*.musicxml'))
    )
    if not candidates:
        candidates = sorted(
            list(audiveris_out.rglob('*.mxl')) +
            list(audiveris_out.rglob('*.musicxml'))
        )
    return candidates[0] if candidates else None


def count_musicxml_notes(mxl_path: Path) -> tuple[int, int, int]:
    """Count note and rest elements in a MusicXML/MXL file.

    Returns
    -------
    (non_rest_notes, total_notes, measures)
    """
    try:
        from music21 import converter as _conv
        score = _conv.parse(str(mxl_path))
        notes = list(score.recurse().notesAndRests)
        non_rest = sum(1 for n in notes if not getattr(n, 'isRest', False))
        total = len(notes)
        measures = len(list(score.recurse().getElementsByClass('Measure')))
        return non_rest, total, measures
    except Exception as exc:
        LOGGER.debug('count_musicxml_notes(%s) 解析失败，返回 (0,0,0): %s', mxl_path.name, exc)
        return 0, 0, 0


def collect_duplicate_names(
    source_files: list[Path],
    output_dir: Path,
    generate_midi: bool,
    history: dict[str, dict],
) -> list[str]:
    """Return input filenames that already have matching outputs in the conversion history."""
    duplicate_names: list[str] = []
    for source_file in source_files:
        output_pdf = output_dir / f'{source_file.stem}.jianpu.pdf'
        output_midi = output_dir / f'{source_file.stem}.mid' if generate_midi else None
        if has_existing_output_match(source_file, output_pdf, output_midi, history):
            duplicate_names.append(source_file.name)
    return duplicate_names


def cleanup_old_temporary_paths(paths: list[Path], max_age_days: int = 7) -> None:
    """Remove files and directories older than max_age_days under the given roots."""
    threshold = time.time() - max_age_days * 86400
    for root in paths:
        if not root.exists() or not root.is_dir():
            continue
        for entry in root.iterdir():
            try:
                if entry.stat().st_mtime >= threshold:
                    continue
            except OSError:
                continue
            if entry.is_dir():
                safe_remove_tree(entry)
            else:
                safe_remove_file(entry)


# Render byproducts this pipeline may leave in the output dir. Deliberately a
# denylist of things we emit — not "everything that isn't a PDF/MIDI" — so a
# file the user dropped into Output/ is never mistaken for our garbage.
_OUTPUT_INTERMEDIATE_SUFFIXES = {
    '.ly', '.musicxml', '.mxl',                         # jianpu-ly / MusicXML intermediates
    '.ps', '.eps', '.log', '.count', '.tex', '.texi',  # LilyPond aux files
}


def cleanup_output_directory(output_dir: Path) -> None:
    """Remove only this pipeline's known intermediate artifacts from the output dir.

    The previous implementation deleted every subdirectory and every file that
    wasn't a .pdf/.mid — so anything a user parked in Output/ (their own notes,
    folders, unrelated files) got silently wiped. Modern conversions write all
    intermediates to the temp dir, so a denylist of the render byproducts we
    actually emit is both sufficient and safe: subdirectories and unrecognised
    files are never touched.
    """
    if not output_dir.is_dir():
        return
    for path in output_dir.iterdir():
        if not path.is_file():
            continue  # never recurse into subdirectories — they may be the user's
        name = path.name.lower()
        if name.endswith('.jianpu.txt') or path.suffix.lower() in _OUTPUT_INTERMEDIATE_SUFFIXES:
            safe_remove_file(path)


def open_in_file_manager(path: Path) -> None:
    """Open a directory in the OS file manager, creating it first (cross-platform).

    os.startfile is Windows-only; this consolidates the platform branch so callers
    (backend.open_directory, the batch-summary reveal) work on macOS/Linux too.
    Best-effort: never raises.
    """
    try:
        path.mkdir(parents=True, exist_ok=True)
        if sys.platform == 'win32':
            os.startfile(str(path))
        else:
            import subprocess
            opener = 'open' if sys.platform == 'darwin' else 'xdg-open'
            subprocess.Popen([opener, str(path)])
    except Exception:
        pass


def print_conversion_summary(summary: ConversionSummary, generate_midi: bool, output_dir: Path) -> None:
    """Print the batch conversion summary."""
    log_message('\n处理汇总:')
    log_message(f'  - 总文件数: {summary.total}')
    log_message(f'  - 成功: {summary.success}')
    log_message(f'  - 跳过: {summary.skipped}')
    log_message(f'  - 失败: {summary.failed}')
    if summary.skipped_files:
        log_message('本次已跳过以下文件:')
        for skipped_name in summary.skipped_files:
            log_message(f'  - {skipped_name}')
    if summary.failed_files:
        log_message('本次失败文件:')
        for failed_name in summary.failed_files:
            log_message(f'  - {failed_name}', logging.WARNING)
    if summary.success == 0:
        log_message('已完成，但无新增文件。')
    else:
        if generate_midi:
            log_message('已完成。简谱 PDF 和 MIDI 文件已保存在 Output 文件夹。')
        else:
            log_message('已完成。简谱 PDF 文件已保存在 Output 文件夹，仅保留 PDF 文件。')
        open_in_file_manager(output_dir)


def kill_with_this_process(proc: 'subprocess.Popen') -> Callable[[], None]:
    """
    (Windows-only) Add *proc* to a Job Object with KillOnJobClose set.
    When the current process (Worker) exits, the OS automatically closes the Job
    handle, recursively terminating proc and all its children (e.g. java.exe
    launched by Audiveris.bat). Returns a function that ends them now instead;
    it does nothing on non-Windows or when the job could not be set up.
    """
    def nothing() -> None:
        pass

    if os.name != 'nt':
        return nothing
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
        JobObjectExtendedLimitInformation = 9

        class _BasicLimit(ctypes.Structure):
            _fields_ = [
                ('PerProcessUserTimeLimit', ctypes.c_int64),
                ('PerJobUserTimeLimit',     ctypes.c_int64),
                ('LimitFlags',             wintypes.DWORD),
                ('MinimumWorkingSetSize',   ctypes.c_size_t),
                ('MaximumWorkingSetSize',   ctypes.c_size_t),
                ('ActiveProcessLimit',      wintypes.DWORD),
                ('Affinity',               ctypes.c_void_p),
                ('PriorityClass',          wintypes.DWORD),
                ('SchedulingClass',        wintypes.DWORD),
            ]

        class _IOCounters(ctypes.Structure):
            _fields_ = [
                ('ReadOperationCount',  ctypes.c_uint64),
                ('WriteOperationCount', ctypes.c_uint64),
                ('OtherOperationCount', ctypes.c_uint64),
                ('ReadTransferCount',   ctypes.c_uint64),
                ('WriteTransferCount',  ctypes.c_uint64),
                ('OtherTransferCount',  ctypes.c_uint64),
            ]

        class _ExtLimit(ctypes.Structure):
            _fields_ = [
                ('BasicLimitInformation', _BasicLimit),
                ('IoInfo',                _IOCounters),
                ('ProcessMemoryLimit',    ctypes.c_size_t),
                ('JobMemoryLimit',        ctypes.c_size_t),
                ('PeakProcessMemoryUsed', ctypes.c_size_t),
                ('PeakJobMemoryUsed',     ctypes.c_size_t),
            ]

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return nothing
        info = _ExtLimit()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        kernel32.SetInformationJobObject(
            job, JobObjectExtendedLimitInformation,
            ctypes.byref(info), ctypes.sizeof(info),
        )
        PROCESS_ALL_ACCESS = 0x1FFFFF
        handle = kernel32.OpenProcess(PROCESS_ALL_ACCESS, False, proc.pid)
        if handle:
            kernel32.AssignProcessToJobObject(job, handle)
            kernel32.CloseHandle(handle)
        # 这里不 CloseHandle(job)：调用方不用返回值时，Job 句柄保持开放直到本进程退出，
        # 届时 OS 自动关闭所有句柄并触发 KillOnJobClose。
        return lambda: kernel32.CloseHandle(job)
    except Exception:
        return nothing
