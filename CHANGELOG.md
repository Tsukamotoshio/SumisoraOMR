# Changelog

All notable changes to SumisoraOMR are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); versions follow the
`APP_VERSION` in `core/config.py` (the single source of truth — run
`python scripts/sync_version.py` after bumping it).

## [Unreleased]

## [0.6.0] - 2026-12-26

Jianpu output now keeps much more of the staff score — triplets, slurs,
dynamics, articulations, endings and mid-score changes — and a graphical
editor that works on the score itself arrives as an experimental option.

### Added
- **Graphical jianpu editor (experimental, off by default).** Switched on under
  About → Experimental, from the next score opened. Notes are selected and
  edited on the drawn score with the keyboard, a context menu and a palette of
  marks; lyrics are typed under the notes; title, key, meter and tempo are
  changed by clicking them, and can also change from any measure on. It plays
  the score with adjustable speed, looping and a metronome. The page view lays
  out A4 pages, and the PDF breaks its lines and pages in the same places. With
  the switch off the editor page is the text editor and preview, as before.
- **Triplets, slurs, dynamics, hairpins and articulations are read from the
  staff score** into the jianpu text and PDF. They were dropped before.
- **Meter, key and tempo changes inside a score** appear where they happen. The
  first tempo found used to be taken as the opening tempo wherever it stood.
- **First and second endings are drawn in the jianpu PDF.** The repeat signs
  printed before, but not the brackets saying which bar to take.
- **The text editor colours its syntax and checks measure lengths** while you
  type, and exports MIDI from the current text.
- **A wizard for a blank score**: key, meter, pickup, tempo, measures, parts.

### Changed
- When LilyPond cannot engrave a score, conversion prints the score as the
  graphical editor lays it out, instead of going straight to the plain fallback
  PDF. This uses the installed Microsoft Edge.

### Fixed
- **HOMR on the GPU could fail a file with "cannot convert float NaN to
  integer"** although the notes were read correctly: the position it notes down
  for each symbol overflowed. Such a position is now left out.
- **Lyrics slipped onto the wrong notes after a held note**, which used up a
  syllable for every dash. A Chinese verse with an unsung note in it is no
  longer dropped whole.
- A dynamic that OMR read as a lyric (`mf`, `pp`) is a dynamic again.
- "Re-render" on the preview page lost repeats and merged staves.
- A closing repeat on the last measure was overwritten by the final barline.
- HOMR scores with grace notes keep them in the archived MusicXML; a grace note or
  a stray slur ending is no longer taken as evidence of a tie.
- HOMR scores whose two hands move independently keep their note timing.
- Long titles ran off the page, and a composer without a title was not printed.

### Security
- **Bundled CA certificates updated (certifi 2026.7.22 → 2026.10.19).** After
  the private keys of eight eMudhra (emSign) intermediate CAs were found to be
  recoverable, certifi dropped their root, emSign ECC Root CA - G3. Packaged
  builds ship certifi's bundle and hand it to requests, so the old bundle kept
  that root trusted even with the OS trust store active. None of the model
  download sources (ModelScope, GitHub, Zenodo) use an emSign chain, so
  downloads are unaffected, and downloaded weights were already SHA256-checked.

## [0.5.3] - 2026-09-29

Recognition-quality work on the HOMR engine, which moves to upstream's latest
commits and to its new transformer model 465; plus security updates to the
bundled pdf.js and JDK, and an installer that no longer assumes a D: drive.

### Changed
- **HOMR upgraded to upstream homr through `93e17ba`, with transformer model
  465** (v0.7.0 plus its post-release commits). Taken in two steps, each
  measured by converting all 21 sample inputs before and after, and neither
  crashed on any of them:
  - Through `457e7c6`, still on model 426: the engine now decides for itself
    which curves are ties, at the point where it still knows which notehead
    each curve touched. 5 of 21 outputs changed, all for the better (see the
    two tie and multi-staff entries under Fixed); the other 16 were
    byte-identical.
  - Model 465 through `93e17ba`: stray mid-score time-signature changes such as
    `12/16` and `16/16`, which 426 invented on 3 of the 21 inputs, are gone, and
    first/second-ending brackets are now read where 426 missed them. Bar counts
    shift on about half the inputs as the model reads rests differently. 465 can
    also give one staff two voices, but none of the 21 inputs came out with a
    different voice layout, so that part is not yet exercised. The new weights
    are fetched on first use and are mirrored on ModelScope as well as GitHub.
- **The audio-to-jianpu install instructions now list `audioread` and
  `pretty_midi`.** Following the documented install in a fresh environment left
  audio transcription unusable: librosa 1.0 stopped pulling in `audioread`,
  which piano_transcription_inference imports without declaring, and
  `pretty_midi` was only ever present if installed by hand. A missing package
  is now reported up front with the install hint, instead of as a bare error
  after the model has already spent half a minute on inference.
- **noteDigger updated to upstream `006a515`.** Carries a fix for MIDI export
  from a score whose time signature has a denominator other than 4, where the
  written tempo was wrong — that MIDI is the input to this project's
  noteDigger-to-jianpu path.

### Fixed
- **HOMR could crash while writing MusicXML** for a chord whose notes had
  durations with different denominators: the shared division ignored them, a
  duration truncated to zero, and the MusicXML writer rejected it. Also fixed
  upstream: multi-measure rests came out with the wrong duration.
- **Ties were silently disappearing from some scores.** HOMR is trained to emit
  ties and slurs as one class, so a tie arrives as a curve; the curve carried no
  pairing number, and music21 discards a curve it cannot pair up. On one sample
  five ties vanished that way — the notes were right, the held note was not.
  Upstream now resolves the curve into a tie before music21 ever sees it, so it
  survives. On three further samples a curve joining two notes of the same pitch
  is now read as the tie it almost certainly is (8 more ties across them) rather
  than drawn as a phrase mark.
- **Multi-staff scores grew a part made almost entirely of rests.** On a
  two-staff canon, notes that belonged on the real staves were split off into a
  trailing voice group of `0 - -` bars with a few notes scattered through it.
  Upstream's staff detection fix folds them back where they belong: four voice
  groups become three, and the 163 notes that included those duplicates become
  158. Checked against the source by eye before accepting.
- **Scores with a repeat mark and a volta produced no MIDI at all.** music21
  expands repeats before writing MIDI and refuses a set it cannot resolve, which
  killed the export outright — the jianpu PDF appeared, the `.mid` silently did
  not. 4 of 40 archived scores were affected. A closing repeat alone is fine and
  a volta alone is fine; only a volta following the repeat fails, and OMR reads
  those two far more reliably than the opening `|:` that would balance them. The
  export now retries with the repeat marks dropped, so the MIDI plays straight
  through while the PDF still shows the repeats. Inventing the missing `|:`
  instead was rejected: OMR's repeat marks are often wrong (one sample has one on
  two adjacent measures), and a section repeated that was never marked sounds
  deliberate, where playing straight through is audibly checkable against the
  score. Verified across all 40: 36 byte-identical, 4 newly exportable, none
  lost or altered.
- **HOMR wrote `<voice>` in a position MusicXML does not allow**, after
  `<time-modification>` instead of between `<duration>` and `<type>`. Fixed in
  the fork. On two sample scores 67 and 234 notes were affected; jianpu and MIDI
  output is byte-identical either way, and a score that passes through music21 was
  already being silently renormalised, so only the archived copy changes.
- **Archived MusicXML was invalid in three ways**, all in the copy kept for the
  transposer — the jianpu and MIDI output was never affected. Seven scores
  carried a second, empty `<work-title>`; eleven placed `<work>` after
  `<movement-title>`, which the format does not allow; and reconstructed ties
  wrote their `<tie>` element after `<staff>` instead of directly after
  `<duration>`, the one position the format permits.
- **A crashing parallel worker re-counted files that had already finished.** The
  attribution check compared a filename against a list of result dictionaries,
  which never matches, so every file in a dead worker's chunk was counted as
  failed even when it had already reported success — and the error branch added
  the whole chunk's size to the failure total unconditionally. Batch totals now
  reflect what actually happened.
- **The installer defaulted to `D:\SumisoraOMR` even on machines without a D:
  drive**, and nothing stopped a user from picking `C:\Program Files` instead.
  The app keeps its inputs, outputs, models and settings inside its own install
  directory and installs without administrator rights, so a Program Files
  install could not write any of them and misbehaved in many small ways. The
  default is now `D:\SumisoraOMR` only when D: is a local fixed disk with room
  and write access, falling back to `C:\SumisoraOMR`, then to the per-user
  programs folder; Program Files, the Windows directory and bare drive roots
  are refused with an explanation.
- **Upgrading moved the install to `D:\SumisoraOMR` regardless of where the
  previous version lived, and could lose user data doing so.** An upgrade now
  stays in the existing location unless that location is unusable. When it
  does move, the migration now carries over the jianpu editor workspace, the
  MusicXML archive the transposer reads, downloaded models and UI settings —
  previously only Input, Output and the conversion history were copied before
  the old directory was deleted. That delete also no longer runs when the old
  location is a drive root or contains the new one.

### Security
- **setuptools 70.2.0 → 81.0.0** in both lock files, clearing
  GHSA-5rjg-fvgr-3xxf (HIGH, path traversal). The usable window is
  `78.1.1 <= x < 82`: below that the advisory stands, and at 82 torch 2.12.1
  stops resolving.
- **pdf.js 6.1.200 → 6.3.289**, clearing CVE-2026-16633 (HIGH): opening a
  crafted PDF could run arbitrary JavaScript in the page. That page is the one
  holding the bridge into the Python side, and user-supplied PDFs do reach
  pdf.js — the jianpu editor's reference pane opens the score's source file
  directly. The preview uses only pdf.js's core API, not the viewer whose
  scripting the advisory names, so exposure was probably limited, but the page
  sets no CSP either, so nothing else stood in the way. Verified as a drop-in:
  the old and new builds render the same pages to identical canvases.
- **Bundled JDK: Temurin 25.0.2 → 25.0.4.1**, picking up the April and July
  2026 quarterly Java security updates. This is the runtime Audiveris uses to
  read user-supplied scores. Same module set as before; an end-to-end Audiveris
  conversion completes on it.
- Checked and not applicable: setuptools CVE-2026-59890 affects only sdist
  builds on macOS, and torch CVE-2025-3000 only `torch.jit.script`, which
  neither this project nor the audio libraries it ships call.

### Known issues
- **A repeat written as `:|` with first/second endings but no opening `|:`
  plays straight through in the MIDI**, sounding both endings in turn. Scores
  conventionally omit `|:` when the repeat goes back to the start, but the
  MIDI export cannot expand that shape and falls back to dropping the repeats;
  the jianpu PDF still shows them. Model 465 reads endings that 426 missed, so
  this now affects 6 of the 21 sample inputs rather than 4.
- **A multi-measure rest counts as a single bar** in the jianpu output and the
  MIDI, so the other bars of rest it stands for are missing. This predates
  model 465.

## [0.5.2] - 2026-08-15

Fidelity and hardening release: lyrics reach the jianpu output, Audiveris
moves to 5.11.0, and the jianpu editor stops silently dropping repeat
barlines and merged voices on re-render. Underneath, the dependency set was
audited end to end and the CI gates were widened to type-checking and the
JavaScript front-end.

### Added
- **Lyrics are emitted into the jianpu score.** `JianpuNote` now carries
  per-note lyrics from music21's `Lyric` objects, and the generated jianpu-ly
  text uses native `L:` / `H:` lines, so LilyPond aligns syllables to notes
  instead of gluing a text block under the staff. Real scores do not tag every
  note, so untagged notes emit LilyPond's `_` skip token to keep later
  syllables on the right note; a CJK (`H:`) verse containing a gap is dropped
  with a log line instead, since jianpu-ly's hanzi-spacing pass strips a
  bare `_`.

### Changed
- **Audiveris 5.10.2 → 5.11.0.** A/B'd on three vector PDFs, the input class
  this project actually aims Audiveris at, after confirming both versions are
  deterministic across repeated runs. Whole bars of melody that 5.10.2 dropped
  are recovered, spurious empty bars disappear, and more dynamics, tenuto
  marks and volta endings are read; the cost is one sixteenth note lost on one
  score. A newly-detected triplet renders as padded sixteenths — that is our
  own gap, since the jianpu converter has no time-modification handling yet.
  The JDK floor does not move; it is 25 on both sides.
- **A failed upscale is now reported as an error rather than a warning.**
  When neither Real-ESRGAN nor waifu2x can run, the log says so explicitly and
  names both engines, plus a once-per-process hint distinguishing "no
  executable found" from "found it, the run failed". The old fallback chain
  logged one mild warning per engine, and the first line read as though the
  second engine had taken over — so a machine missing both binaries silently
  converted every score from the un-upscaled image.
- **PyMuPDF 1.27.2.3 → 1.28.2**, with every call site renamed from the
  deprecated `fitz` alias to `pymupdf`. The alias prints a deprecation warning
  on stdout as of 1.28; the worker's JSON IPC was never at risk, but it did put
  one spurious line in the GUI log panel per worker start.
- Both READMEs now state the real prerequisites: **JDK 25+** (not 17+, which
  `find_java_executable()` rejects) and **Python 3.12-3.14** (not 3.10+, which
  `requirements.lock.txt` does not resolve on).

### Fixed
- **The jianpu editor dropped repeat barlines and merged voices on
  re-render.** Both are computed from the MusicXML score, which the editor
  never sees — it only has the saved `.jianpu.txt` — so opening a multi-voice
  or repeat-containing score, changing nothing and hitting render silently
  stripped repeat marks and flattened merged voices onto separate staves. The
  main pipeline now persists both into a `#__jianpu_meta__` header line that
  the editor parses back and replays.
- **Uncaught exceptions failed silently.** The crash-log-and-notify safety net
  (`sys.excepthook` / `threading.excepthook`) was lost when `app.py` was
  deleted in the 0.5.0 rewrite and never reinstated in `webui/main.py`.
  Main-thread exceptions now log at CRITICAL and raise a native dialog;
  background-thread exceptions log at ERROR without one, to avoid a dialog
  storm from a single misbehaving worker thread.
- **Neither lock file was reproducible.** `requirements.lock.directml.txt`
  never pinned `sympy` / `mpmath`, which `onnxruntime-directml` requires
  outright while `onnxruntime-gpu` puts them behind an optional extra — so
  they were absent from the venv the DirectML lock was derived from. Both
  locks additionally disagreed with the audio-transcription stack, which is
  installed by hand per `requirements.txt` and deliberately absent from them:
  `numpy` was pinned at 2.5.0 where numba requires `<2.5`, and `setuptools` at
  82.0.1 where torch requires `<82`, so pip quietly resolved around the lock on
  any machine that had the stack. All four pins corrected, and the lock headers
  now record that these files cannot be derived purely mechanically and that
  dependency changes need a `pip check` in a venv that *has* the audio stack.

### Internal
- **Dependency audit across the whole manifest.** Dropped `musicxml` (no
  import anywhere, and unupgradable — 1.5 through 1.6.1 all cap at Python
  <3.13), `pypdfium2` (zero call sites since 0.5.0 moved PDF preview to pdf.js
  in the WebView), `pypdf` (its only caller was a dead CJK-title overlay
  superseded by LilyPond `\markup` injection), and six Flet-era transitive
  packages that `pip freeze` had carried into the lock after Flet was removed.
  14 patch/minor bumps alongside; a JS devDependency refresh clears a
  high-severity `brace-expansion` advisory.
- **CI gains a pyright type-check job**, pinned to `pythonPlatform: "Windows"`
  so it analyses the same target as a local run — the runner is Linux, where
  typeshed hides `msvcrt` / `os.startfile` / `ctypes.windll` and six
  correctly-guarded Windows-only call sites looked like errors. Also fixed:
  `tests/test_homr_downloader_url.py` imported the homr submodule
  unconditionally, which CI never checks out, failing collection for the
  entire suite.
- **`webui/static/js/` gains lint and test tooling** (eslint + `node --test`,
  two new CI jobs), and the 1806-line `app.js` is split into 12 ES modules
  mirroring `webui/`'s Python service boundaries.
- **Test coverage** for three behaviours previously guarded only by prose: the
  golden-file corpus grows from 7 to 11 fixtures (adding tempo, lyrics, a
  second multi-voice shape, and anacrusis-plus-minor-key), the transposer's
  rest-position and `--nrp` constraints, and the HOMR flat-layout URL builder
  on both mirrors.
- `THIRD_PARTY_NOTICES.md` brought current: version drift corrected on five
  entries, and the three web components vendored since 0.5.0 (noteDigger,
  pdf.js, webaudio-tinysynth) are now attributed.
- `scripts/sync_version.py` also updates `README.zh.md`'s badge and the npm
  manifests, all of which were manual steps at every release.

## [0.5.1] - 2026-07-25

Recognition-quality and GPU release: the HOMR engine moves to model 426,
whose dedicated slur channel makes tie reconstruction reliable for the
first time, and the Windows build now ships a working DirectML GPU path
(~3x faster than CPU on an integrated GPU).

### Added
- **DirectML GPU inference** for HOMR on Windows. `requirements.lock.directml.txt`
  pins the DirectML distribution target (onnxruntime-directml 1.24.4);
  `requirements.txt` documents the three mutually-exclusive ONNX Runtime
  backends (directml = Windows distribution default, gpu = dev/CI, cpu).
- **noteDigger help overlay** — a Help button on the transcription editor page
  opens a guide (basic flow, mouse, shortcuts, tips) adapted from noteDigger's
  own documentation, with attribution and a link to its project page.
- **Import MIDI into noteDigger** from the editor's header, with the file dialog
  defaulting to `Output/` (where auto-transcription MIDIs land) — the embedded
  editor's own file input cannot set a default directory.

### Changed
- **HOMR transcription model 367 → 426**, which emits a dedicated slur channel.
  Validated on a 5-score golden set: Scarborough Fair recovers 19/20 gold tie
  pairs (model 367 emitted no slurs at all, so tie reconstruction never fired);
  note counts stay stable across the set. Known trade-off: 426 reads one test
  score's time signature as 3/4 where Audiveris and 367 say 6/8.
  Upgrading users will be prompted to re-download the changed encoder/decoder
  weights (~220 MB; the segmentation weights are unchanged, and the superseded
  367 files are pruned automatically once the new set verifies).
- **Tie reconstruction now trusts HOMR's slur output as primary evidence.**
  HOMR's training pipelines encode MusicXML `<tied>` as a `<slur>` token, so a
  matched slur pair on adjacent same-pitch notes is direct evidence of a tie
  rather than the weak signal the old heuristic assumed. Measured on 9 real
  Audiveris-sourced scores (86 gold tie pairs): precision 0.448 → 1.000,
  F1 0.575 → 1.000 (full curve detection) / 0.918 (70% detection, closer to
  realistic HOMR recall).
- MIDI playback now stops when you select a different file in the jianpu or
  staff preview list, instead of playing over the newly opened score.

### Fixed
- **DirectML was silently falling back to CPU.** Two independent causes: the
  PyInstaller spec's DLL-exclusion regex stripped `DirectML.dll` from the
  bundle, and `ort.preload_dlls()` (a CUDA/cuDNN helper absent from
  onnxruntime-directml builds) raised on attribute lookup. Both fixed, so the
  DirectML execution provider actually engages in the shipped build.
- Hardened the local preview server's `/file` endpoint against a path-injection
  pattern flagged by CodeQL: the byte read now targets a whitelist-sourced
  canonical path rather than the request's raw query string, which also closes
  a resolved-vs-raw mismatch that symlinks could have exploited.
- Re-tracked `SumisoraOMR.spec` in git. It is the hand-maintained build
  authority (DLL exclusion, hooks, version binding) with no machine-specific
  paths, and had been swept into `.gitignore` by an earlier broad untrack of
  packaging files.

## [0.5.0] - 2026-07-20

Major release: the GUI is rebuilt from Flet to a pywebview shell
(HTML/CSS/JS + WebView2), unlocking a rich web front-end. The conversion
pipeline (`core/`) and the worker subprocess are unchanged. Adds the
noteDigger audio transcription editor, a built-in MIDI player, and MIDI
file input.

### Added
- **New GUI shell (`webui/`, pywebview + WebView2)** replacing the Flet UI:
  frameless custom titlebar, card-style pages, pdf.js preview, file
  drag-and-drop with real filesystem paths, and true CJK font weights.
- **noteDigger audio transcription editor** — an embedded piano-roll
  transcription/correction tool (vendored GPL-3.0 fork), reached from the
  audio page. Export a MIDI in noteDigger and generate jianpu in one click
  (MIDI → MusicXML → jianpu, reusing the pipeline).
- **Built-in MIDI player** in the jianpu/staff preview pages
  (WebAudioTinySynth): play/pause, stop, volume, and a seekable progress
  bar with current/total time — replaces the external OS player.
- **MIDI file input** to the conversion pipeline (`.mid`/`.midi` → music21
  → MusicXML → jianpu).
- **System trust store SSL** via truststore, fixing download failures
  behind MITM proxies whose root CA is absent from certifi's bundle.

### Changed
- Audio page redesigned into two focal cards (automatic recognition +
  transcription editor); transposer control bar compacted to a single row;
  the about page fully localizes (including the license text).
- Windows packaging switched to the pywebview entry (`run_webui.py`,
  PyInstaller). The installer detects the WebView2 Evergreen runtime and
  silently installs it when missing (Windows 11 ships it built in).

### Removed
- The legacy Flet GUI (`app.py`, `gui/pages/`, `gui/components/`,
  `gui/theme.py`, `core/app/win_exe_patch.py`) — the pywebview shell fully
  replaces it, and the Flet runtime (~40 MB) is dropped from the build. The
  shared `gui/` modules the new shell reuses (strings, settings, app_state,
  worker_launcher) are kept.

## [0.4.2] - 2026-07-10

Fixes an intermittent hang in packaged-build audio recognition. Rolls up
the 0.4.1.1 packaging fixes (audio recognition was never shipped working
before this). Source-level fixes only — no new features.

### Fixed
- **Audio recognition intermittently hung** in the installer/portable
  build (roughly 1 in 6 files), stuck at "正在识别音符" and never
  finishing. Root cause: in the packaged process the piano-transcription
  model (a CRNN) runs its GRU on torch's Intel OpenMP (`libiomp5md`),
  and torch defaults to one thread per *logical* core (16 threads on an
  8-core CPU — 2× oversubscribed); the GRU's per-timestep fork/join
  parallel regions occasionally deadlock under that oversubscription —
  the process pins several CPU cores at 100% but never returns (a
  native-level deadlock; py-spy in blocking mode can't even read its
  stack). Fixed by capping torch's CPU thread count to
  `min(4, cpu_count)` for the audio worker via `torch.set_num_threads()`
  — note that the `OMP_NUM_THREADS` environment variable does **not**
  limit torch's thread count in this build (measured: still 7+ cores
  with `OMP_NUM_THREADS=1`), so torch's own API is required; OpenBLAS is
  also pinned to one thread so its separate pool doesn't re-compete.
  Verified on the packaged build: the deadlock reproduced ~1/6 before
  the fix and 0 times across 10 post-fix runs at 4 threads. Four threads
  keeps transcription reasonably fast (~2–3 min/file) while staying
  under the oversubscription that triggers the deadlock. Applies only to
  the CPU audio path — GPU inference and image OMR (Homr/ONNX, which uses
  its own thread pool) are unaffected.

## [0.4.1.1] - 2026-07-10

Critical packaging fix for 0.4.1: audio recognition was completely
non-functional in the installer/portable build (worked fine in dev mode).
Source-level fixes only — no new features.

### Fixed
- **Packaging**: `piano_transcription_inference` (the audio-recognition
  engine) hard-imports `matplotlib`, but `SumisoraOMR.spec`'s `Analysis()`
  still had `matplotlib`/`mpl_toolkits` in `excludes` (left over from before
  the audio feature existed, when it was only music21's unused optional
  dependency). `excludes` overrides `hiddenimports`, so matplotlib was
  silently absent from every 0.4.1 build — every audio transcription failed
  immediately with `No module named 'matplotlib'`. Verified against a real
  packaged build with a real MP3 before and after the fix.
- **UI**: the audio recognition page showed only a transient toast on
  failure, with no reason, that disappeared on its own — the underlying
  per-file failure detail was already being sent over IPC but never read.
  Now shows a persistent results dialog listing each failed file and its
  reason (mirrors the score-recognition page's results dialog).
- **Worker**: `worker_main.py` hardcoded `"转换失败"` (generic "conversion
  failed") as the reason whenever a conversion returned failure without
  raising an exception, discarding the actual error already present in the
  log stream. It now surfaces the first `✗`-prefixed log line for that file
  as the real reason — this also improves failure messages on the
  score-recognition page, not just audio.
- `scripts/sync_version.py` and `app.py`'s VERSIONINFO derivation only read
  the first 3 dot-separated segments of `APP_VERSION`, silently dropping a
  4th (patch-of-patch) segment — needed for this release. Both now carry a
  4th segment through instead of always forcing it to 0.

## [0.4.1] - 2026-07-09

Headline feature: audio-to-notation transcription. Convert a piano
recording (mp3/wav/flac/m4a/ogg) straight to Jianpu, alongside the
existing image/PDF pipeline.

### Added
- **Audio recognition**: new dedicated "音频识别" / "Audio Recognition"
  page — drop in a piano recording and get Jianpu out, using ByteDance's
  `piano_transcription_inference` (PyTorch CRNN) for MIDI transcription,
  routed through the same MusicXML → Jianpu pipeline as OMR. The
  ~172 MB model weight is downloaded on demand (not bundled in the
  installer), with SHA256-verified download from a ModelScope mirror
  (China-reachable) with Zenodo as fallback — same pattern already used
  for HOMR weights.
- **Melody-only mode**: optional skyline-based reduction to the
  predominant melody line, for recordings where only the top voice
  matters.
- **Beat-grid quantization**: transcribed note timing is snapped to a
  detected beat grid (noteDigger-inspired) instead of raw wall-clock
  MIDI timing, producing much cleaner rhythm/rest notation on
  rubato-affected recordings.
- Duplicate-output detection on the audio page now matches the
  existing OMR page behavior (skip/overwrite prompt).
- Auto-scans `Input/` for existing audio files, same as the OMR page.
- Concurrent conversion now defaults to "auto" worker count
  (`max(1, min(4, cpu_count // 2))`) instead of always running
  sequentially.

### Fixed
- **Security**: bumped `msgpack` (transitive dependency of `flet`) to
  1.2.1, patching a known CVE (GHSA-6v7p-g79w-8964 — Unpacker reuse
  after error can crash or enable a DoS on untrusted input); removed
  unrelated `llama-cpp-python`-branch packages that had contaminated
  `requirements.lock.txt` and would have broken a fresh-clone install.
- Staff-notation (five-line) output for audio results is disabled by
  default — the auto-generated staff view for transcribed audio was
  visually noisy; Jianpu output is unaffected. Reversible via a single
  flag in `core/app/pipeline.py`.
- `ConversionRunner.terminate()`'s `taskkill` call now has a timeout, so
  a stuck process-tree kill can no longer delay app shutdown.
- Audio-page file sidebar now shows audio-appropriate labels ("音频文件"
  / "Audio Files", audio-format empty-state hint) instead of the
  score-page wording it inherited from the shared component; language
  switching now correctly refreshes the sidebar on this page.
- File-type filtering on the audio page no longer leaks PDF/image files
  into the picker; English localization completed for the audio page.

### Changed / Internal
- Renamed a few technical-sounding UI labels to be clearer to end users
  (e.g. "OMR 模型权重" → "OMR 引擎 Homr"; piano engine label now reads
  "字节跳动 Piano Transcription").
- `SumisoraOMR.spec` (local, gitignored packaging file) needs manual
  `hiddenimports` additions for the audio stack (torch/librosa/numba/
  etc., several of which are lazily imported and invisible to
  PyInstaller's static scan); the exact required block is documented in
  `requirements.txt` since the spec itself isn't tracked in the repo.

## [0.4.0] - 2026-07-06

A large stability, infrastructure, and hardening release: the full P0/P1
correctness backlog, plus CI, regression tests, a dependency lockfile, and
several UX fixes.

### Added
- Global uncaught-exception handling — main-thread crashes log the full
  traceback and show a dialog with the log path; background-thread and asyncio
  exceptions are logged instead of vanishing.
- Preview pane shows a loading spinner while a file renders.
- About page: one-click **Copy Diagnostics** (version / OS / Python / GPU
  providers / dependency versions / model state / latest log path) for bug reports.
- Preview play button generates MIDI on demand when none exists yet.
- Landing page shows the installed HOMR model-weight version.
- Logs older than 30 days are cleaned up automatically.

### Fixed
- **Hangs**: LilyPond, jianpu-ly, and Homr subprocess calls now have real
  timeouts; the previous Homr "timeout" was decorative and never interrupted a
  stuck run.
- **Security**: `jianpu-ly.py` is now vendored into the repo; the runtime
  download-and-execute path (no hash check, one plaintext `http://` fallback)
  was removed.
- **Data safety**: `conversion_history.json` and `ui-settings.json` are written
  atomically (temp + `os.replace`), so a crash mid-write no longer corrupts them.
- **Output cleanup** no longer deletes files or folders the user placed in
  `Output/` — it removes only this pipeline's own intermediates.
- **Startup**: the GUI process no longer imports onnxruntime/CUDA at startup (a
  cause of "the window never appears"); the venv bootstrap now re-execs by
  interpreter identity, so installing deps outside the venv can't hijack startup.
- SnackBar toasts now actually display (they were silently failing through a
  Flet API that does not exist in this build); the diagnostics clipboard copy
  uses the OS clipboard directly.
- jianpu extraction boundary/dedup fixes (zero-duration chunking, triplet-offset
  float dictionary keys) — verified byte-identical on 40 real scores.
- MXL repack hygiene: mimetype written first and stored, temp directory no
  longer leaks on error.
- Audiveris→Homr fallback attempts are no longer mislabeled as failures.

### Performance
- Parallel-batch conversion now genuinely speeds up: each worker's ONNX
  intra-op thread count is capped to its CPU share, so N workers no longer
  oversubscribe the cores (previously it was slower than sequential).

### Changed / Internal
- Refactor: worker-subprocess orchestration extracted to `gui/worker_launcher.py`;
  Windows EXE-resource patching to `core/app/win_exe_patch.py`; key-tonic
  detection deduplicated. Cross-platform file-manager open helper.
- Quality gates: `ruff` config + one-pass cleanup; dead code removed; stale docs
  aligned.
- Tests: golden-file regression suite for jianpu extraction (`tests/`).
- Reproducibility: `requirements.lock.txt` (exact pins); `requirements-ci.txt`.
- CI: GitHub Actions running `ruff check` + `pytest` on every push/PR to `main`.
- Tooling: `.pre-commit-config.yaml` (ruff), `CONTRIBUTING.md`, single-source
  version with `scripts/sync_version.py`.

[0.4.0]: https://github.com/Tsukamotoshio/SumisoraOMR/compare/v0.3.6...v0.4.0
