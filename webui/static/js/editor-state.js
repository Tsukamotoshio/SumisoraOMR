// webui/static/js/editor-state.js — 编辑页各模块共用、也都会改写的状态。
// 只有一个模块改写的变量留在那个模块里，别处按导入读取。
'use strict';

export const ed = {
  graphical: false,       // 这份谱用不用图形编辑器；打开时按设置定下，中途不变

  doc: null,              // 常驻模型（由桥送来，事实源）
  history: null,          // 该模型上的撤销/重做栈
  selection: null,        // { section, anchor, focus }（下标闭区间，anchor 可大可小）

  inputMode: false,
  cursor: null,           // 录入光标的模型地址 { section, measure, index }；index 可等于小节长度（末尾追加位）

  // 画在屏幕上的谱面，每个分段一项
  renderers: [],          // JianpuSVGRender 实例
  sectionNotes: [],       // render 音符数组
  sectionIdIndex: [],     // data-id → 该分段音符下标
  sectionSlots: [],       // 槽位数组（Python 送来，含休止符/横线）
  highlighted: [],        // 上一帧高亮的音符（用来判断"变了没"，避免每帧重画）
  drawnText: null,        // 画面对应的那份文本

  loadGen: 0,             // 每打开一个文件加一：等待期间换了文件的保存要作废
  graphicalSeq: 0,        // 作废迟到的响应（后发先至时不覆盖新结果）
  graphicalStale: false,  // 编辑页不可见时发生过编辑 → 切回来要重拉
  graphicalRendered: false,   // 是否已有一份成功渲染的内容挂在容器里

  playElsewhere: false,   // 选区或光标在上次开始播放之后动过：再播从那里开始

  // 模型成为事实源之后，首次图形编辑会把整份文本按模型重新生成，解析器没收进模型的东西
  // （整行 % 注释、原有的换行版面）就没了。Python 侧拿真实序列化器实测会丢什么并回填 lossy；
  // 只在**第一次真正动手改之前**问一次：打开看一眼并不会触发写回，那时问纯属打扰。
  lossy: null,            // { comments?: number, layout?: true } | null
  lossyAcked: false,      // 本文件已经问过并被确认，不再重复打断
};
