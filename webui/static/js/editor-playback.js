// webui/static/js/editor-playback.js — 播放控件与播放高亮。
'use strict';

import { $, t, toast } from './core.js';
import { jianpuPlayer, activeNotesAt } from './jianpu-play.js';
import { ed } from './editor-state.js';
import { edReveal } from './editor-score.js';
import { edSeekToSelection, edSelectionRange } from './editor-select.js';

// ── 播放控件（阶段4.1）───────────────────────────────────────────────────────
function edFmtTime(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function edSyncTransport() {
  // 播放条在谱面工具条里常驻（8.0c），音频没准备好时置灰，不隐藏——隐藏会让工具条跳动。
  const ready = !!jianpuPlayer.notes.length;
  $('ed-gr-play').disabled = !ready;
  $('ed-gr-stop').disabled = !ready;
  const playing = jianpuPlayer.isPlaying;
  const btn = $('ed-gr-play');
  btn.innerHTML = playing
    ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  btn.title = t(playing ? 'w.ed.pause' : 'w.ed.play');
  $('ed-gr-time').textContent = `${edFmtTime(jianpuPlayer.positionSec)} / ${edFmtTime(jianpuPlayer.duration)}`;
}

// ── 播放高亮 + 自动滚动（阶段4.2）─────────────────────────────────────────────
// 每帧读一次 AudioContext 时钟算出"此刻哪个音符在响"，再交给对应分段的
// renderer 高亮。**位置来自发声用的同一个时钟**，不是另起一套定时器自己数拍子——
// 这正是"误差 < 1 帧"能成立的原因：高亮误差的上界就是一帧的间隔本身，掉帧只会
// 让高亮少更新几次，不会让它跟声音越漂越远。
// `redraw(note, true)` 的第二个参数是 fork 自带的横向自动滚动——只在谱面没法换行、
// 是一长行时起作用；换行后由 edUpdateHighlight 自己纵向跟随（阶段 V2e）。

function edUpdateHighlight() {
  if (!ed.renderers.length) return;
  const active = activeNotesAt(jianpuPlayer.notes, jianpuPlayer.positionSec);
  let follow = null;
  for (let i = 0; i < ed.renderers.length; i++) {
    const note = active.get(i);
    if (note === ed.highlighted[i]) continue;   // 这一分段没换音符，不必重画
    ed.highlighted[i] = note;
    if (note) ed.renderers[i].redraw(note, true);
    else ed.renderers[i].clearHighlight();
    if (note && !follow) follow = { section: i, note };
  }
  // 阶段 V2e：换行后 fork 自己的横向跟随不起作用了，谱面要纵向跟着走。跟最上面那个声部
  // （几个声部各自换行、上下隔得远时没法同时跟，V2h 合成谱表组后自然一起走）；放到离视野
  // 上沿四分之一处，翻到新的一行时后面几行也看得见。
  if (follow) {
    const staff = $('ed-gr-container').children[follow.section];
    const id = window.jr.noteElementId(follow.note.start, follow.note.pitch);
    edReveal(staff && staff.querySelector(`g[data-id="${CSS.escape(id)}"]`), { lead: 0.25 });
  }
}

function edClearHighlight() {
  for (const r of ed.renderers) r.clearHighlight();
  ed.highlighted = [];
}

// 播放期间用 rAF 刷新读数：位置直接读 AudioContext 时钟，不自己数拍子，
// 所以即使这个循环被掉帧拖慢，显示的位置也不会漂。
let edTransportRaf = 0;
function edTransportLoop() {
  edSyncTransport();
  edUpdateHighlight();
  edTransportRaf = jianpuPlayer.isPlaying ? requestAnimationFrame(edTransportLoop) : 0;
}
jianpuPlayer.onstate = () => {
  edSyncTransport();
  if (jianpuPlayer.isPlaying && !edTransportRaf) edTransportRaf = requestAnimationFrame(edTransportLoop);
  if (!jianpuPlayer.isPlaying) edClearHighlight();
};

// ── 播放选项（阶段8.8）────────────────────────────────────────────────────────
let edLooping = false;

/** What a loop goes over: the selected notes when there are several, else the whole score. */
function edLoopRange() {
  const range = ed.inputMode ? null : edSelectionRange();
  const notes = range && range.to > range.from ? ed.sectionNotes[range.section].slice(range.from, range.to + 1) : [];
  const timed = jianpuPlayer.notes.filter((n) => n.section === range?.section && notes.includes(n.note));
  if (!timed.length) return { from: 0, to: jianpuPlayer.duration };
  const last = timed[timed.length - 1];
  return { from: timed[0].t, to: last.t + last.dur };
}

$('ed-play-rate').addEventListener('change', (e) => jianpuPlayer.setRate(Number(e.target.value)));
$('ed-play-metronome').addEventListener('change', (e) => jianpuPlayer.setMetronome(e.target.checked));
$('ed-play-loop').addEventListener('change', (e) => {
  edLooping = e.target.checked;
  jianpuPlayer.setLoop(edLooping ? edLoopRange() : null);
});
$('ed-playpop').addEventListener('beforetoggle', () => {
  const box = $('ed-gr-playopts').getBoundingClientRect();
  $('ed-playpop').style.left = `${box.left}px`;
  $('ed-playpop').style.top = `${box.bottom + 6}px`;
});

$('ed-gr-play').addEventListener('click', async () => {
  // play() 是 async（要等合成器脚本加载 + AudioContext.resume），所以这里显式
  // 分支 await，而不是调同步的 toggle()——否则加载/恢复失败会变成无人接管的
  // unhandled rejection，用户只看到按钮没反应。
  try {
    if (jianpuPlayer.isPlaying) jianpuPlayer.pause();
    else {
      edSeekToSelection();
      jianpuPlayer.setLoop(edLooping ? edLoopRange() : null);
      await jianpuPlayer.play();
    }
  } catch (e) {
    toast(t('w.ed.play_failed', { e: String(e) }));
  }
});
$('ed-gr-stop').addEventListener('click', () => jianpuPlayer.stop());
