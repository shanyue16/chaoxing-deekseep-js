// ==UserScript==
// @name         学习通 AI 助手（DeepSeek 自动答题）
// @namespace    deepseek-ai
// @version      3.0.1
// @description  学习通（超星）自动答题：作业/考试/章节测验按题截图或发文字给 DeepSeek 网页版，自动回填答案、暂存、交卷；附后台保活（Worker 计时器防节流 + 静音音频保活 + 可见性伪装），学习通与 DeepSeek 两个网页切到后台也持续运行。
// @author       -
// @match        *://*.chaoxing.com/*
// @match        https://chat.deepseek.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      cdn.ocsjs.com
// @grant        unsafeWindow
// @require      https://cdn.bootcdn.net/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @noframes     true
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

/*
 * ============================ 使用前必读 ============================
 *
 * 【怎么跑】
 *   1. 两个标签页，装同一个脚本：
 *        A 标签：学习通作业页（…/mooc2/work/dowork…）或考试整卷预览页
 *        B 标签：https://chat.deepseek.com/  （先登录）
 *      同一脚本的两个标签页才能通过 GM 存储互传数据；拆成两个脚本默认不行。
 *   2. 右侧 DeepSeek 页保持打开即可，不用操作；左侧点「开始识别」。
 *   3. 脚本会：逐题判断题型 → 纯文本题直接把题干+选项发过去，含图片/公式/加密字体的
 *      才截图 → 5 题一组发给 DeepSeek → 解析 JSON → 回填 → 显示逐题结果。
 *      默认答完自动点「提交」：章节测验（课程任务点）必须提交才会被判定
 *      完成；作业/考试页不想自动交卷的话，在面板设置里关掉「答完自动提交」。
 *
 * 【文字优先，截图兜底】
 *   纯文本题发文字比发图更准（不用 OCR、不会被压缩糊掉）也更快更省。
 *   默认 CONFIG.cx.transport.mode = 'auto'：
 *     1. 先看有没有 .font-cxsecret（学习通私有字体混淆）。有就自动解密：
 *        把私有字体字形渲染成点阵，与官方特征表 font_ref_cx.bin 逐字比对
 *        （粗 16×16 取候选 → 细 24×24 定案），还原成真字后摘掉私有字体。
 *        算法移植自 OCS 的 font-decrypt 模块（MIT）。
 *     2. 解密成功后，题目按纯文本发送。
 *     3. 解密失败（特征表下不到 / 字体读不出），或题目里有 img / svg /
 *        mjx-container / MathJax / katex / formula，或文字超过 maxTextLength，
 *        或选项读不出文字 → 该题改走截图。
 *   想强制统一：mode 改成 'text' 或 'image'。
 *   注意：强制 'text' 且解密失败时，发给模型的会是乱码。
 *
 * 【各题型怎么填】
 *   单选/多选/判断：点 .answerBg（学习通自己的 addChoice 逻辑），
 *                   多选会先读当前选中态，再补齐/取消，重复点也不会翻车。
 *   填空：兼容原生 textarea 与 UEditor 富文本填空（新版学习通每个空是 UEditor，
 *         走编辑器所在 iframe 的 UE 实例 setContent + sync 回隐藏 textarea），
 *         有 saveQuestion 就点，没有则由组尾的暂存按钮统一提交。
 *   简答：优先 UEditor API → iframe body → textarea，然后点 saveQuestion。
 *   连线/选词/阅读（type 11/14/15 中的特殊结构）：不猜，标记为「不支持」。
 *
 * 【后台运行（保活）】
 *   学习通页 + DeepSeek 页可以同时切到后台（不在前台、最小化都行），
 *   脚本照常运行。原理（KeepAlive 模块，两个页面都会自动启用）：
 *     1. 计时防节流：浏览器会把后台标签页的 setTimeout/setInterval 拖慢
 *        到最低 1 秒、5 分钟后甚至 1 分钟一次（Chrome intensive throttling），
 *        直接把轮询/心跳/等待全部拖死。脚本把计时器搬进 Web Worker——
 *        Worker 里的计时不受标签页前后台影响，到点再回调回主线程。
 *     2. 静音音频保活：循环播放一段振幅约 -84dB（人耳不可闻）的正弦波，
 *        让标签页保持「正在播放声音」状态。正在出声的标签页不会被浏览器
 *        冻结、不会被内存节省程序丢弃，也不会被 Edge 睡眠。
 *        首次点击页面后自动生效（浏览器要求声音需要一次用户交互）。
 *     3. 可见性伪装：把 document.hidden 固定为 false、visibilityState
 *        固定为 visible，并拦截 visibilitychange 事件（含同源 iframe，
 *        学习通的题目渲染在 iframe 里），防止页面/脚本发现被切到
 *        后台后自动暂停。
 *   以上三项在面板设置区各有独立开关（keepAlive.*），出问题可逐项关闭
 *   排查。「页面计时器防节流」默认关闭——它会把学习通页面自己的定时器
 *   也换成 Worker 版，激进但更彻底，遇到页面异常再开。
 *
 * 【开新对话】
 *   何时开由 CONFIG.deepseek.newChatMode 决定（默认 'run'：每轮开一个）：
 *   跨轮的题号会从 1 重新编号，是答案污染的主要来源；轮内各组题号全局
 *   唯一（1..N 连续），共用同一对话不会混淆，侧边栏也只多一个对话。
 *   清空方式三级降级：① Ctrl+J 快捷键 → ② 侧边栏按钮 → ③ 该组答完
 *   （结果已写入 GM 存储）后整页跳转到新对话，新页面自动接下一组。
 *   可选 'group'（每组都开）或 'off'（从不）。
 *
 * 【自动暂存】
 *   每组答案回填完成后自动点一次「暂存」（#tempsave），中途断掉、误关页面
 *   答案也不丢；章节测验页没有暂存按钮会静默跳过（逐题已自动保存）。
 *   不想暂存就在面板设置里关掉「每组填完暂存」。
 *
 * 【断点续传】
 *   开始识别时会检测每道题的已答状态：选择题任一选项已选中、填空所有空
 *   有值、简答编辑器有内容 → 视为已答，不再发给 DeepSeek，结果列表里
 *   标「已有答案，跳过」。上次跑到一半停止、或自己答过几题，再点开始
 *   就只补没答的。填空只填一半时照常发问，但回填只写空的空，不覆盖
 *   已填内容。不支持的题型（连线/选词等）也不发问，直接标手动。
 *   想重做整页（重新答全部题）时，点面板「重置未答」：会清空所有选项、隐藏答案域、
 *   填空/简答内容与答题卡已答标记（并暂存空答案），之后「开始识别」不再跳过任何题。
 *
 * 【回填自愈（重定位）】
 *   学习通在每组「暂存」/翻页后经常重渲染题目区：旧 iframe 被隐藏（还
 *   挂在 DOM 上）、新 DOM 重新加载，识别时缓存的节点随之失联——旧版
 *   脚本会大面积报「未找到选项」。实测还有个更隐蔽的坑：暂存按钮在
 *   长列表底部，点击后页面重载并跳回顶部，且**新 DOM 的字体加密会
 *   恢复（题干变回乱码）**，识别时记录的题干指纹因此永远匹配不上。
 *   现在识别时给每题记录三个稳定标识：学习通原生题号、页面明文题号
 *   （<i> 数字，不受加密影响）、解密后的题干指纹。回填遇到「未找到」
 *   类错误会自动五段式找回（最多 60 秒）：
 *     0. 对新 DOM 重新做字体解密（幂等，同字体走缓存）；
 *     1. 在所有文档里按标识找**可见**的同题节点；
 *     2. 题在 DOM 里但被折叠/收起 → 滚动定位 + 点击尝试展开；      
 *     3. 逐题/分页模式 → 点「下一题」逐页翻过去；
 *     4. 长列表模式 → 逐步滚动所有容器（700px/步，到底回顶），
 *        触发懒渲染并让目标题进入视口。
 *   暂存完成后脚本会自动把页面滑回暂存前的位置。旧隐藏节点不会被
 *   误填；连续 2 次找回失败会熔断本组剩余题的翻页等待。若日志出现
 *   「重定位失败」，把该题答案人工填上即可。
 *
 * 【改哪里】
 *   CONFIG.cx.font       字体解密（enabled、refTableUrl、maxChars）
 *   CONFIG.cx.transport  文字/截图策略（mode、maxTextLength、riskySelector）
 *   CONFIG.cx.*          学习通侧：题目容器、分组大小、截图参数、是否自动提交
 *   CONFIG.deepseek.*    DeepSeek 侧：输入框/发送键/附件选择器、等待时长
 *   如果学校用的是 *.edu.cn / *.org.cn 的自建超星，自己加一条 @match。
 * =====================================================================
 */

(function () {
  'use strict';

  const IS_DEEPSEEK = location.hostname === 'chat.deepseek.com';
  // Tampermonkey 沙箱里访问页面全局对象（UEditor 等）必须走 unsafeWindow
  const PAGE_WINDOW = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // ======================= 全局配置 =======================

  const CONFIG = {
    bridge: {
      pollMs: 1200, // GM 监听失效时的轮询兜底
      staleTaskMs: 3 * 60 * 1000, // 右侧崩溃后多久允许重新领取
      taskTimeoutMs: 12 * 60 * 1000, // 左侧等答案的总超时
    },

    cx: {
      /* ---------- 题目容器 ---------- */
      // 新版作业/考试：.questionLi
      // 旧版作业：.TiMu（章节测验、老版 dowork）
      questionSelector: '.questionLi, .TiMu, .question-item, .subject-item',

      // 题号导航、答题卡、侧边栏里的节点不能当题目
      excludeSelector: [
        'aside',
        'nav',
        '[role="navigation"]',
        '[class*="question-nav"]',
        '[class*="questionNav"]',
        '[class*="answer-sheet"]',
        '[class*="answerSheet"]',
        '[class*="answer-card"]',
        '[class*="answerCard"]',
        '[class*="catalog"]',
        '[class*="sidebar"]',
        '[class*="sideBar"]',
      ].join(','),

      // 太窄/太短的多半是题号导航项
      minQuestionWidth: 320,
      minQuestionHeight: 40,
      minQuestionTextLength: 8,

      /* ---------- 题型与选项 ---------- */
      selectors: {
        // 题干：新版 .mark_name，旧版 .Zy_TItle
        stem: '.mark_name, .Zy_TItle .clearfix, .Zy_TItle, h3.mark_name, .question-title, .stem',
        // 选项容器：新版 .answerBg；兜底 .answer_p / 旧版 ul li
        // 选项容器。`ul li .after` / `ul li label:not(.before)` 是 OCS 处理
        // 学习通章节测验（studentstudy 内嵌作业）用的选择器：字母在
        // label.before，内容在 label.after——缺了它就只能读到字母芯片。
        option:
          '.answerBg, .answer_p, .choice-item, .option-item, ul.mark_letter li, .stem_answer label, ul li .after, ul li label:not(.before)',
        // 选项字母
        optionLetter: '.num_option, .num_option_dx, .ans-option, i.num_option',
        // 选项文本：优先取真正的文字节点，避免把 "A" 一起带出来
        optionText: '.answer_p .fl, .fl, .after, .answer_p',
        // 题型隐藏域：0单选 1多选 2填空 3判断 4-10简答类 11连线 14选词 15阅读
        typeInput:
          'input[id^="answertype"], input[name^="type"], input[name^="answertype"]',
        // 填空输入框
        blank: '.filling_answer .textDIV textarea, .filling_answer textarea, .textDIV textarea',
        // 简答编辑器容器
        editor: '.eidtDiv, .edui-editor, .filling_answer iframe',
        // 每空/每题保存按钮
        save: '[onclick*="saveQuestion"], [onclick*="saveQuestion()"]',
        // 交卷按钮（默认不用）
        submit: '.btnSubmit, #submitBtn, a[onclick*="submit"], .completeBtn',
        // 暂存按钮：作业/考试页是 #tempsave，其余版本按文本「暂存」兜底
        tempSave: '#tempsave, a[onclick*="tempsave"], a[onclick*="tempSave"], [class*="tempsave"], [class*="tempSave"]',
      },

      /* ---------- 截图 ---------- */
      groupSize: 5, // 5 题一批（文字题+图片题一起算）
      captureScale: 2,
      maxImageWidth: 2000,
      imageType: 'image/jpeg',
      imageQuality: 0.9,
      scrollBeforeCapture: true,
      imageLoadTimeoutMs: 12000,
      html2canvasOptions: {
        useCORS: true,
        allowTaint: false,
        backgroundColor: '#ffffff',
        logging: false,
        imageTimeout: 15000,
      },

      /* ---------- 题目传输方式 ---------- */
      transport: {
        // auto：能读文字就发文字，含图片/公式/加密字体才截图（推荐）
        // text：全部发文字（快、省，但遇到字体混淆会出乱码）
        // image：全部截图（最保险，最慢）
        mode: 'auto',
        // 纯文字题最多发多少字，超过就改截图
        maxTextLength: 1500,
        // 命中这些（按类名/结构）就判定为“不能只发文字”，不受尺寸限制
        riskySelector: [
          'mjx-container',
          '.MathJax',
          '[class*="katex"]',
          '[class*="formula"]',
          '.font-cxsecret', // 字体加密：解密失败时才走到这里（成功解密后 class 已被摘掉）
        ].join(','),
        // 图片类标签单独判：小于 minMediaSize 的视为图标装饰（学习通题块里
        // 到处都是 SVG 小图标），不触发截图
        mediaSelector: 'img, svg, canvas, video',
        minMediaSize: 32,
      },

      /* ---------- 暂存 ---------- */
      // 每组答案填完后自动点一次「暂存」，防止中途断掉丢答案
      tempSave: true,

      /* ---------- 暂存 ---------- */
      // 每组答案填完后自动点一次「暂存」，防止中途断掉丢答案
      tempSave: true,

      /* ---------- 断点续传 ---------- */
      // 开始识别时检测每道题的已答状态（选项已选中 / 填空已有值 /
      // 简答编辑器有内容），已作答的题不再发给 DeepSeek，直接跳过。
      // 上次跑到一半停止、或自己答过几题，再点开始就只补没答的。
      // 填空题只填了一半时会照常发问，但回填只写空的空，不覆盖已填内容。
      resume: {
        enabled: true,
      },

      /* ---------- 字体解密 ---------- */
      // 学习通会给题干套 font-cxsecret 私有字体做字符混淆。
      // 开着它就能把乱码还原成真字，从而走「发文本」而不是截图。
      // 解密失败（比如特征表下不到）会自动退回截图，不影响答题。
      font: {
        enabled: true,
        marker: 'font-cxsecret',
        // OCS 官方特征表，含常用字的粗/细点阵指纹
        refTableUrl: 'https://cdn.ocsjs.com/resources/font/font_ref_cx.bin',
        timeoutMs: 30000,
        maxChars: 1200, // 单页最多解密多少个不重复字符，防止卡顿
      },

      /* ---------- 回填 ---------- */
      fillDelayMs: 150,
      clickOptionWaitMs: 320, // 每次点击选项后的等待（学习通要跑内部逻辑）
      // 答完全部题目后自动点击「提交」。章节测验（课程里的任务点）必须
      // 提交才会被学习通判定完成——只填答案+暂存的话任务点永远不完。
      // 作业/考试页若不想自动交卷，可在面板设置里关掉。
      autoSubmit: true,
      autoSubmitSelector: '', // 留空则用 selectors.submit，找不到时按文本「提交」兜底

      typeLabels: {
        single: '单选题',
        multiple: '多选题',
        judge: '判断题',
        fill: '填空题',
        subjective: '简答题',
        line: '连线题',
        reading: '阅读题',
      },
    },

    /* ---------- 后台保活（KeepAlive，两个页面共用） ---------- */
    keepAlive: {
      // 计时器搬进 Web Worker：后台标签页里 setTimeout/setInterval 不再被
      // 浏览器节流（Chrome 隐藏页最低 1s、5 分钟后 1 次/分钟会把轮询拖死）
      timer: true,
      // 循环播放人耳不可闻的极低音量音频，让标签页保持 audible 状态：
      // 不会被冻结、不会被内存节省程序丢弃、不会被 Edge 睡眠
      audio: true,
      // 把 document.hidden 固定为 false、visibilityState 固定为 visible，
      // 并拦截 visibilitychange 事件（含同源 iframe），防止后台自动暂停
      visibility: true,
      // 更激进：把学习通页面自己的 setTimeout/setInterval 也换成 Worker
      // 版（页面进度上报心跳也防节流）。可能影响页面自身逻辑，默认关闭
      pageTimers: false,
    },

    deepseek: {
      editorSelector: [
        'textarea[placeholder*="DeepSeek"]',
        'textarea[placeholder*="发送"]',
        'textarea[placeholder*="消息"]',
        'div[contenteditable="true"]',
        'textarea',
      ].join(','),
      fileInputSelector: 'input[type="file"]',
      uploadButtonSelector: [
        'button[aria-label*="上传"]',
        'button[aria-label*="附件"]',
        'button[aria-label*="图片"]',
        '[role="button"][aria-label*="上传"]',
        '[role="button"][aria-label*="附件"]',
        'button[class*="upload"]',
      ].join(','),
      sendButtonSelector: [
        'button[aria-label*="发送"]',
        'button[aria-label*="Send"]',
        'button[type="submit"]',
        '[role="button"][aria-label*="发送"]',
        'button[class*="send"]',
        '[class*="send"] button',
        '[role="button"][class*="send"]',
      ].join(','),
      stopButtonSelector: [
        'button[aria-label*="停止"]',
        'button[aria-label*="Stop"]',
        '[role="button"][aria-label*="停止"]',
        'button[class*="stop"]',
        '[role="button"][class*="stop"]',
      ].join(','),
      assistantMessageSelector:
        '.ds-markdown, [class*="ds-markdown"], [class*="markdown"]',
      attachmentSelector:
        '[class*="attachment"], [class*="file-preview"], ' +
        '[class*="image-preview"], [class*="upload-item"], img[src^="blob:"]',

      // 何时开新对话（DeepSeek Ctrl+J）：
      //   'run'   = 每轮（一次「开始识别」）开一个新对话，轮内各组合用 —— 推荐
      //             跨轮的 id 会从 1 重新编号，才是答案污染的主要来源；
      //             轮内各组 id 全局唯一（1..N 连续），共用不会混淆
      //   'group' = 每组都开新对话（上下文最干净，但侧边栏会多很多对话）
      //   'off'   = 从不新建，一直追加
      newChatMode: 'run',
      uploadWaitMs: 2500,
      sendEnableTimeoutMs: 60000,
      replyTimeoutMs: 240000,
      replyStableMs: 2500,
      replyGraceMs: 15000,
      minReplyWaitMs: 90000, // 思考阶段可能长时间没正文，别太早判结束
      betweenGroupsMs: 800,
    },
  };

  // ======================= 后台保活（KeepAlive） =======================
  //
  // 浏览器对后台标签页的三板斧，逐一化解（学习通页 / DeepSeek 页共用）：
  //   1. 计时节流：后台页 setTimeout/setInterval 被拖到最低 1 秒，Chrome
  //      对静置 5 分钟的页面更会降到约 1 次/分钟（intensive throttling），
  //      轮询/心跳/等待全部被拖死。
  //      → 把计时搬进 Web Worker：Worker 里的计时不受标签页前后台影响，
  //        到点 postMessage 回主线程执行回调。脚本内所有裸调用的
  //        setTimeout/setInterval/clearTimeout/clearInterval 都会被劫持
  //        到这条路径（Worker 创建失败自动回退原生计时器）。
  //   2. 冻结/丢弃：Chrome 内存节省程序、Edge 睡眠标签页会把不活跃页面
  //      整页冻结甚至丢弃。
  //      → 循环播放一段振幅约 -84dB 的正弦波（人耳不可闻），标签页保持
  //        「正在播放声音」状态即可获得豁免；被暂停时自动恢复。
  //   3. 可见性暂停：页面 JS 监听到 visibilitychange 就可能暂停视频。
  //      → 伪装 document.hidden/visibilityState，并拦截 visibilitychange
  //        事件（含同源 iframe——学习通的题目渲染在 iframe 里）。

  const RAW_TIMERS = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
  };

  /** Web Worker 计时器主机；Worker 不可用（CSP 限制等）时自动回退原生计时器 */
  class WorkerTimerHost {
    constructor() {
      this.worker = null;
      this.map = new Map(); // id -> { fn, args, interval }
      this.seq = 1e7; // 从大数起步，避免与原生 timer id 冲突
      this.failed = false;
      this.init();
    }

    init() {
      try {
        const src = `
          const timers = new Map();
          self.onmessage = (e) => {
            const d = e.data || {};
            if (d.op === 'timeout') {
              const t = setTimeout(() => { timers.delete(d.id); self.postMessage({ id: d.id }); }, d.ms);
              timers.set(d.id, { t, interval: false });
            } else if (d.op === 'interval') {
              const t = setInterval(() => self.postMessage({ id: d.id }), d.ms);
              timers.set(d.id, { t, interval: true });
            } else if (d.op === 'clear') {
              const rec = timers.get(d.id);
              if (rec) { (rec.interval ? clearInterval : clearTimeout)(rec.t); timers.delete(d.id); }
            }
          };
        `;
        const url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
        this.worker = new Worker(url);
        URL.revokeObjectURL(url); // Worker 已加载完脚本，URL 立即回收
        this.worker.onmessage = (e) => {
          const rec = this.map.get(e.data && e.data.id);
          if (!rec) return;
          if (!rec.interval) this.map.delete(e.data.id);
          try {
            rec.fn(...rec.args);
          } catch (err) {
            console.error('[CXAI][保活] 计时回调异常:', err);
          }
        };
        this.worker.onerror = (e) => {
          console.warn('[CXAI][保活] Worker 计时器错误:', (e && e.message) || e);
        };
      } catch (err) {
        this.failed = true;
        this.worker = null;
        console.warn('[CXAI][保活] Worker 计时器创建失败，回退原生计时器:', err);
      }
    }

    get available() {
      return !!this.worker && !this.failed;
    }

    setTimeout(fn, ms, ...args) {
      if (!this.available || (Number(ms) || 0) < 8) {
        return RAW_TIMERS.setTimeout(fn, ms, ...args);
      }
      const id = this.seq++;
      this.map.set(id, { fn, args, interval: false });
      this.worker.postMessage({ op: 'timeout', id, ms: Math.max(0, Number(ms) || 0) });
      return id;
    }

    setInterval(fn, ms, ...args) {
      if (!this.available || (Number(ms) || 0) < 8) {
        return RAW_TIMERS.setInterval(fn, ms, ...args);
      }
      const id = this.seq++;
      this.map.set(id, { fn, args, interval: true });
      this.worker.postMessage({ op: 'interval', id, ms: Math.max(8, Number(ms) || 0) });
      return id;
    }

    clearTimeout(id) {
      if (this.map.delete(id)) {
        try {
          this.worker.postMessage({ op: 'clear', id });
        } catch {
          // ignore
        }
        return;
      }
      RAW_TIMERS.clearTimeout(id);
    }

    clearInterval(id) {
      if (this.map.delete(id)) {
        try {
          this.worker.postMessage({ op: 'clear', id });
        } catch {
          // ignore
        }
        return;
      }
      RAW_TIMERS.clearInterval(id);
    }

    /** 关闭开关时清空 Worker 里挂着的任务并释放线程 */
    uninstall() {
      for (const id of [...this.map.keys()]) this.clearTimeout(id);
      if (this.worker) {
        try {
          this.worker.terminate();
        } catch {
          // ignore
        }
        this.worker = null;
      }
    }
  }

  /** 生成 2 秒、440Hz、振幅约 -84dB 的 WAV data URI：人耳不可闻，但浏览器判定「有声」 */
  function buildSilentWavDataUri() {
    const sampleRate = 8000;
    const seconds = 2;
    const total = sampleRate * seconds;
    const buffer = new ArrayBuffer(44 + total * 2);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + total * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // 单声道
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, total * 2, true);
    for (let i = 0; i < total; i += 1) {
      view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2), true);
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return 'data:audio/wav;base64,' + btoa(binary);
  }

  /** 音频保活：循环播放不可闻音频，防止标签页被冻结/睡眠/丢弃 */
  class AudioKeepAlive {
    constructor() {
      this.audio = null;
      this.retryTimer = null;
      this.kick = null;
    }

    start() {
      if (this.audio) return;
      try {
        const audio = document.createElement('audio');
        audio.src = buildSilentWavDataUri();
        audio.loop = true;
        audio.volume = 1; // WAV 本身振幅趋近 0，音量保持 1 以确保被判为 audible
        audio.setAttribute('aria-hidden', 'true');
        audio.title = 'CXAI keep-alive';
        audio.style.cssText =
          'position:fixed;left:-9999px;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;';
        audio.addEventListener('pause', () => {
          // 被浏览器/页面暂停时自动恢复
          RAW_TIMERS.setTimeout(() => this.tryPlay(), 800);
        });
        document.documentElement.appendChild(audio);
        this.audio = audio;
        this.kick = () => this.tryPlay();
        // 浏览器要求声音需要一次用户交互；交互与定时重试双兜底
        window.addEventListener('pointerdown', this.kick, true);
        window.addEventListener('keydown', this.kick, true);
        this.retryTimer = RAW_TIMERS.setInterval(() => this.tryPlay(), 15000);
        this.tryPlay();
      } catch (err) {
        console.warn('[CXAI][保活] 音频保活启动失败:', err);
      }
    }

    tryPlay() {
      const audio = this.audio;
      if (!audio || !audio.paused) return;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }

    stop() {
      if (this.retryTimer) {
        RAW_TIMERS.clearInterval(this.retryTimer);
        this.retryTimer = null;
      }
      if (this.kick) {
        window.removeEventListener('pointerdown', this.kick, true);
        window.removeEventListener('keydown', this.kick, true);
        this.kick = null;
      }
      if (this.audio) {
        try {
          this.audio.pause();
          this.audio.remove();
        } catch {
          // ignore
        }
        this.audio = null;
      }
    }

    get active() {
      return !!this.audio && !this.audio.paused;
    }
  }

  /** 可见性伪装：hidden/visibilityState 固定为可见，visibilitychange 事件被吞掉 */
  class VisibilitySpoof {
    constructor() {
      this.installed = false;
      this.scanTimer = null;
    }

    start() {
      if (this.installed) return;
      this.installed = true;
      this.spoofDocument(document, window);
      this.scanFrames();
      // 学习通换章节会重建 iframe：定期把新出现的同源 iframe 也伪装掉
      this.scanTimer = RAW_TIMERS.setInterval(() => this.scanFrames(), 5000);
    }

    spoofDocument(doc, win) {
      if (!doc || doc.__cxai_spoofed) return;
      try {
        const define = (prop, value) => {
          Object.defineProperty(doc, prop, { get: () => value, configurable: true });
        };
        define('hidden', false);
        define('visibilityState', 'visible');
        define('webkitHidden', false);
        define('webkitVisibilityState', 'visible');
        doc.__cxai_spoofed = true;
      } catch {
        // 个别环境 document 属性只读，跳过
      }
      try {
        const swallow = (e) => e.stopImmediatePropagation();
        win.addEventListener('visibilitychange', swallow, true);
        doc.addEventListener('visibilitychange', swallow, true);
      } catch {
        // ignore
      }
    }

    scanFrames() {
      try {
        for (const frame of collectIFrames(PAGE_WINDOW.document)) {
          try {
            this.spoofDocument(frame.contentDocument, frame.contentWindow);
          } catch {
            // 跨域 iframe
          }
        }
      } catch {
        // ignore
      }
    }

    stop() {
      // 伪装的 getter 无法还原（原引用已覆盖），关闭开关仅停止 iframe 扫描；刷新页面即恢复
      if (this.scanTimer) {
        RAW_TIMERS.clearInterval(this.scanTimer);
        this.scanTimer = null;
      }
      this.installed = false;
    }
  }

  /** 收集顶层文档下所有同源 iframe（含嵌套） */
  function collectIFrames(rootDoc) {
    let list = Array.from(rootDoc.querySelectorAll('iframe'));
    const result = [];
    while (list.length) {
      const frame = list.shift();
      try {
        const doc = frame && frame.contentWindow && frame.contentWindow.document;
        if (doc) {
          result.push(frame);
          list = list.concat([...doc.querySelectorAll('iframe')]);
        }
      } catch {
        // 跨域 iframe 跳过
      }
    }
    return result;
  }

  class KeepAliveHost {
    constructor() {
      this.workerTimer = new WorkerTimerHost();
      this.audio = new AudioKeepAlive();
      this.visibility = new VisibilitySpoof();
      this.timerHooksInstalled = false;
      this.pageTimersInstalled = false;
    }

    init() {
      this.refresh();
    }

    /** 按设置开关启停各保活组件（设置变更 / 双端启动时都会调用） */
    refresh() {
      const timerOn = CONFIG.keepAlive.timer !== false;
      if (timerOn && !this.timerHooksInstalled) this.installTimerHooks();
      if (!timerOn && this.timerHooksInstalled) this.uninstallTimerHooks();

      const pageTimersOn = CONFIG.keepAlive.pageTimers === true;
      if (pageTimersOn && !this.pageTimersInstalled) this.installPageTimerHooks();

      if (CONFIG.keepAlive.audio !== false) this.audio.start();
      else this.audio.stop();

      if (CONFIG.keepAlive.visibility !== false) this.visibility.start();
      else this.visibility.stop();
    }

    /** 劫持沙箱计时器：脚本内所有裸 setTimeout/setInterval/clear* 全部走 Worker */
    installTimerHooks() {
      const host = this.workerTimer;
      window.setTimeout = function (fn, ms, ...args) {
        return host.setTimeout(fn, ms, ...args);
      };
      window.setInterval = function (fn, ms, ...args) {
        return host.setInterval(fn, ms, ...args);
      };
      window.clearTimeout = (id) => host.clearTimeout(id);
      window.clearInterval = (id) => host.clearInterval(id);
      this.timerHooksInstalled = true;
    }

    uninstallTimerHooks() {
      window.setTimeout = RAW_TIMERS.setTimeout;
      window.setInterval = RAW_TIMERS.setInterval;
      window.clearTimeout = RAW_TIMERS.clearTimeout;
      window.clearInterval = RAW_TIMERS.clearInterval;
      this.workerTimer.uninstall();
      this.timerHooksInstalled = false;
    }

    /** 更激进：把学习通页面自己的计时器也换成 Worker 版（默认关闭） */
    installPageTimerHooks() {
      try {
        const uw = PAGE_WINDOW;
        const host = this.workerTimer;
        const wrapTimeout = function (fn, ms, ...args) {
          return host.setTimeout(fn, ms, ...args);
        };
        const wrapInterval = function (fn, ms, ...args) {
          return host.setInterval(fn, ms, ...args);
        };
        if (typeof exportFunction === 'function') {
          // Firefox 沙箱需要显式导出函数到页面域
          exportFunction(wrapTimeout, uw, { defineAs: 'setTimeout' });
          exportFunction(wrapInterval, uw, { defineAs: 'setInterval' });
          exportFunction((id) => host.clearTimeout(id), uw, { defineAs: 'clearTimeout' });
          exportFunction((id) => host.clearInterval(id), uw, { defineAs: 'clearInterval' });
        } else {
          uw.setTimeout = wrapTimeout;
          uw.setInterval = wrapInterval;
          uw.clearTimeout = (id) => host.clearTimeout(id);
          uw.clearInterval = (id) => host.clearInterval(id);
        }
        this.pageTimersInstalled = true;
      } catch (err) {
        console.warn('[CXAI][保活] 页面计时器劫持失败（不影响脚本自身）:', err);
      }
    }

    /** 面板状态摘要，如「计时✅ 音频✅ 伪装✅」 */
    statusText() {
      const parts = [];
      const timerOn = CONFIG.keepAlive.timer !== false;
      parts.push(`计时${timerOn && this.workerTimer.available ? '✅' : timerOn ? '➖' : '关'}`);
      const audioOn = CONFIG.keepAlive.audio !== false;
      parts.push(`音频${audioOn ? (this.audio.active ? '✅' : '⏳') : '关'}`);
      const visOn = CONFIG.keepAlive.visibility !== false;
      parts.push(`伪装${visOn ? '✅' : '关'}`);
      return parts.join(' ');
    }
  }

  const KeepAlive = new KeepAliveHost();

  // ======================= GM 存储与跨页通信 =======================

  const KEYS = {
    task: 'CXAI_TASK_V1',
    result: 'CXAI_RESULT_V1',
    heartbeat: 'CXAI_HEARTBEAT_V1',
    image: (groupId, index) => `CXAI_IMG_V1_${groupId}_${index}`,
    panel: (side) => `CXAI_PANEL_V1_${side}`,
  };

  const Bridge = (() => {
    /** 个别管理器会把对象序列化成字符串返回；这里兼容解析一次 */
    function normalizeStoredValue(value) {
      if (typeof value !== 'string') return value;
      const text = value.trim();
      if (
        (text.startsWith('{') && text.endsWith('}')) ||
        (text.startsWith('[') && text.endsWith(']'))
      ) {
        try {
          return JSON.parse(text);
        } catch {
          return value;
        }
      }
      return value;
    }

    async function get(key, fallback = null) {
      try {
        return normalizeStoredValue(await GM_getValue(key, fallback));
      } catch (err) {
        console.warn('[CXAI] GM_getValue failed:', key, err);
        return fallback;
      }
    }

    async function set(key, value) {
      try {
        await GM_setValue(key, value);
        return true;
      } catch (err) {
        console.error('[CXAI] GM_setValue failed:', key, err);
        return false;
      }
    }

    async function del(key) {
      try {
        if (typeof GM_deleteValue === 'function') await GM_deleteValue(key);
      } catch (err) {
        console.warn('[CXAI] GM_deleteValue failed:', key, err);
      }
    }

    /** 监听 + 轮询双保险，同值去重 */
    function watch(key, callback, options = {}) {
      const intervalMs = options.intervalMs || CONFIG.bridge.pollMs;
      let stopped = false;
      let lastSignature = '__CXAI_INIT__';
      let listenerId = null;

      function deliver(value) {
        if (stopped) return;
        let signature;
        try {
          signature = JSON.stringify(value);
        } catch {
          signature = String(value);
        }
        if (signature === lastSignature) return;
        lastSignature = signature;
        Promise.resolve()
          .then(() => callback(value))
          .catch((err) => console.error('[CXAI] watch callback failed:', err));
      }

      if (typeof GM_addValueChangeListener === 'function') {
        try {
          listenerId = GM_addValueChangeListener(key, (_n, _o, newValue, remote) => {
            if (remote) deliver(normalizeStoredValue(newValue));
          });
        } catch (err) {
          console.warn('[CXAI] GM_addValueChangeListener unavailable:', err);
        }
      }

      const timer = setInterval(async () => {
        deliver(await get(key, null));
      }, intervalMs);

      return () => {
        stopped = true;
        clearInterval(timer);
        if (listenerId != null && typeof GM_removeValueChangeListener === 'function') {
          try {
            GM_removeValueChangeListener(listenerId);
          } catch {
            // ignore
          }
        }
      };
    }

    return { get, set, del, watch };
  })();

  // ======================= 面板设置（持久化，双端共享） =======================

  const SETTINGS_KEY = 'CXAI_SETTINGS_V1';

  /** 面板里可改的配置项；存 GM 存储，两侧启动时合并进 CONFIG */
  const SETTINGS_SCHEMA = [
    {
      key: 'deepseek.newChatMode',
      label: '开新对话时机',
      type: 'select',
      options: [
        ['run', '每轮一个（推荐）'],
        ['group', '每组一个'],
        ['off', '从不'],
      ],
      default: 'run',
    },
    { key: 'cx.groupSize', label: '每组题数', type: 'number', min: 1, max: 10, default: 5 },
    {
      key: 'cx.transport.mode',
      label: '传输方式',
      type: 'select',
      options: [
        ['auto', '自动（文字优先）'],
        ['text', '只发文字'],
        ['image', '只发截图'],
      ],
      default: 'auto',
    },
    { key: 'keepAlive.timer', label: '后台计时防节流', type: 'checkbox', default: true },
    { key: 'keepAlive.audio', label: '静音音频保活', type: 'checkbox', default: true },
    { key: 'keepAlive.visibility', label: '可见性伪装', type: 'checkbox', default: true },
    { key: 'keepAlive.pageTimers', label: '页面计时防节流', type: 'checkbox', default: false },
    { key: 'cx.tempSave', label: '每组填完暂存', type: 'checkbox', default: true },
    { key: 'cx.resume.enabled', label: '断点续传', type: 'checkbox', default: true },
    { key: 'cx.font.enabled', label: '字体解密', type: 'checkbox', default: true },
    { key: 'cx.autoSubmit', label: '答完自动提交', type: 'checkbox', default: true },
  ];

  function setConfigByPath(path, value) {
    const parts = path.split('.');
    let obj = CONFIG;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (typeof obj[parts[i]] !== 'object' || obj[parts[i]] === null) {
        obj[parts[i]] = {};
      }
      obj = obj[parts[i]];
    }
    obj[parts[parts.length - 1]] = value;
  }

  function getConfigByPath(path, fallback) {
    try {
      let obj = CONFIG;
      for (const part of path.split('.')) {
        if (obj == null) return fallback;
        obj = obj[part];
      }
      return obj === undefined ? fallback : obj;
    } catch {
      return fallback;
    }
  }

  async function loadSettings() {
    try {
      const stored = (await Bridge.get(SETTINGS_KEY, {})) || {};
      for (const item of SETTINGS_SCHEMA) {
        const value = stored[item.key] !== undefined ? stored[item.key] : item.default;
        setConfigByPath(item.key, value);
      }
    } catch (err) {
      console.warn('[CXAI] 读取设置失败，使用默认值:', err);
    }
  }

  async function saveSetting(key, value) {
    setConfigByPath(key, value); // 立即生效
    try {
      const stored = (await Bridge.get(SETTINGS_KEY, {})) || {};
      stored[key] = value;
      await Bridge.set(SETTINGS_KEY, stored);
    } catch (err) {
      console.warn('[CXAI] 设置写入失败:', err);
    }
  }

  // ======================= 通用工具 =======================

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function uid(prefix = 'id') {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  async function waitFor(fn, timeoutMs, intervalMs = 200) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        const value = await fn();
        if (value) return value;
      } catch {
        // 元素可能正在重渲染
      }
      await sleep(intervalMs);
    }
    return null;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return false;
    } catch {
      return false;
    }
    // 子帧元素必须用元素所属 window 的 getComputedStyle，
    // 否则在脚本沙箱里跨 realm 调用可能抛 Illegal invocation
    let style = null;
    try {
      const view = el.ownerDocument?.defaultView;
      if (view && typeof view.getComputedStyle === 'function') style = view.getComputedStyle(el);
    } catch {
      style = null;
    }
    if (!style) {
      try {
        style = getComputedStyle(el);
      } catch {
        // 取不到样式就当可见
        return true;
      }
    }
    if (!style) return true;
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function removeNestedElements(elements) {
    return elements.filter(
      (el) => !elements.some((other) => other !== el && other.contains(el))
    );
  }

  function normalizeText(text) {
    return String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function textToHtml(text) {
    return escapeHtml(text).replace(/\r?\n/g, '<br>');
  }

  function paragraphs(text) {
    return String(text)
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `<p>${escapeHtml(line)}</p>` : '<p><br></p>'))
      .join('');
  }

  const makeDataTransfer = () => new DataTransfer();

  function createTransferEvent(type, dataTransfer, eventCtorName) {
    const Ctor = window[eventCtorName] || Event;
    let event;
    try {
      event = new Ctor(type, {
        bubbles: true,
        cancelable: true,
        clipboardData: dataTransfer,
        dataTransfer,
      });
    } catch {
      event = new Ctor(type, { bubbles: true, cancelable: true });
    }
    const key = eventCtorName === 'ClipboardEvent' ? 'clipboardData' : 'dataTransfer';
    if (!event[key]) {
      try {
        Object.defineProperty(event, key, { value: dataTransfer });
      } catch {
        // ignore
      }
    }
    return event;
  }

  /** 用 tagName 判断控件类型，避免跨 iframe / 脚本沙箱 realm 时 instanceof 失效 */
  function tagOf(el) {
    try {
      return String(el?.tagName || '').toUpperCase();
    } catch {
      return '';
    }
  }

  function isTextControl(el) {
    const tag = tagOf(el);
    return tag === 'TEXTAREA' || tag === 'INPUT';
  }

  function getOwnerView(el) {
    try {
      const view = el?.ownerDocument?.defaultView;
      if (view) return view;
    } catch {
      // ignore
    }
    return null;
  }

  /** React/Vue 受控输入框必须走原型 setter，否则状态不更新 */
  function setNativeValue(el, value) {
    if (!el) return;
    const isTextarea = tagOf(el) === 'TEXTAREA';

    // 原型必须取元素所属 realm 的构造器：工作 iframe 里的 textarea 在顶层
    // realm 做 instanceof 是 false，用错 setter 调用会抛 Illegal invocation
    const protoCandidates = [];
    const view = getOwnerView(el);
    try {
      const Ctor = isTextarea ? view?.HTMLTextAreaElement : view?.HTMLInputElement;
      if (Ctor?.prototype) protoCandidates.push(Ctor.prototype);
    } catch {
      // ignore
    }
    try {
      protoCandidates.push(
        isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      );
    } catch {
      // ignore
    }

    for (const proto of protoCandidates) {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(el, value);
          return;
        }
      } catch {
        // 尝试下一个原型
      }
    }
    try {
      el.value = value;
    } catch {
      // ignore
    }
  }

  function dispatchInputChange(el, value) {
    try {
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: String(value ?? ''),
        })
      );
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function getEditorText(el) {
    if (!el) return '';
    if ('value' in el && typeof el.value === 'string') return el.value;
    return el.innerText || el.textContent || '';
  }

  /** contenteditable 填写：paste 模拟 → insertText → insertHTML */
  async function fillContentEditable(target, text) {
    if (!target) return false;

    let root = target;
    let doc = document;
    let win = window;

    if (tagOf(target) === 'IFRAME') {
      try {
        doc = target.contentDocument;
        win = target.contentWindow;
        if (!doc) return false;
        root = doc.querySelector('[contenteditable="true"]') || doc.body;
      } catch {
        return false;
      }
    } else {
      doc = target.ownerDocument || document;
      win = doc.defaultView || window;
    }
    if (!root) return false;

    try {
      root.focus();
      const selection = win.getSelection();
      if (selection) {
        selection.removeAllRanges();
        const range = doc.createRange();
        range.selectNodeContents(root);
        selection.addRange(range);
      }
    } catch {
      // 某些编辑器不让操作 selection
    }

    const expectedPrefix = normalizeText(text).slice(0, 16);
    const html = textToHtml(text);
    const dataTransfer = makeDataTransfer();
    dataTransfer.setData('text/plain', String(text));
    dataTransfer.setData('text/html', html);

    try {
      root.dispatchEvent(createTransferEvent('paste', dataTransfer, 'ClipboardEvent'));
    } catch (err) {
      console.warn('[CXAI] synthetic paste failed:', err);
    }

    await sleep(120);
    if (expectedPrefix && normalizeText(getEditorText(root)).includes(expectedPrefix)) {
      dispatchInputChange(root, text);
      return true;
    }

    try {
      doc.execCommand('insertText', false, String(text));
    } catch {
      // ignore
    }
    if (expectedPrefix && normalizeText(getEditorText(root)).includes(expectedPrefix)) {
      dispatchInputChange(root, text);
      return true;
    }

    try {
      doc.execCommand('insertHTML', false, html);
    } catch {
      // ignore
    }
    if (expectedPrefix && normalizeText(getEditorText(root)).includes(expectedPrefix)) {
      dispatchInputChange(root, text);
      return true;
    }

    return false;
  }

  function injectStyle(css) {
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(css);
      return;
    }
    const style = document.createElement('style');
    style.textContent = css;
    document.documentElement.appendChild(style);
  }

  // ======================= 面板 UI =======================

  const PANEL_CSS = `
    .cxai-panel {
      position: fixed;
      top: 84px;
      right: 16px;
      z-index: 2147483647;
      width: 292px;
      min-width: 240px;
      max-width: 95vw;
      min-height: 120px;
      max-height: 90vh;
      box-sizing: border-box;
      padding: 12px;
      border: 1px solid rgba(255, 255, 255, .08);
      border-radius: 14px;
      background:
        radial-gradient(120% 55% at 100% 0%, rgba(99, 102, 241, .18), transparent 62%),
        linear-gradient(160deg, #161922 0%, #0b0d12 72%);
      box-shadow:
        0 24px 60px rgba(0, 0, 0, .55),
        0 2px 8px rgba(0, 0, 0, .35),
        inset 0 1px 0 rgba(255, 255, 255, .06);
      color: #e6e8ee;
      font: 12px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Microsoft YaHei", sans-serif;
      color-scheme: dark;
      display: flex;
      flex-direction: column;
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, .18) transparent;
      resize: both;
      overflow: auto;
    }
    .cxai-panel[data-side="homework"] { height: 430px; }
    .cxai-panel[data-side="deepseek"] { top: 12px; width: 250px; }
    .cxai-panel::-webkit-scrollbar { width: 6px; height: 6px; }
    .cxai-panel::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, .16);
      border-radius: 999px;
    }
    .cxai-panel::-webkit-scrollbar-track { background: transparent; }
    .cxai-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin: -12px -12px 10px;
      padding: 12px 12px 9px;
      position: sticky;
      top: -12px;
      z-index: 1;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: .5px;
      color: #f5f6fa;
      background: rgba(13, 15, 21, .94);
      backdrop-filter: blur(10px);
      box-shadow: 0 1px 0 rgba(255, 255, 255, .06);
      cursor: move;
      user-select: none;
      touch-action: none;
    }
    .cxai-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #64748b;
      box-shadow: 0 0 0 3px rgba(148, 163, 184, .12);
      flex: 0 0 auto;
    }
    .cxai-status {
      min-height: 38px;
      padding: 8px 10px;
      border-radius: 9px;
      border: 1px solid rgba(255, 255, 255, .06);
      background: rgba(255, 255, 255, .035);
      color: #9aa3b5;
      word-break: break-word;
      transition: background .2s ease, color .2s ease, border-color .2s ease;
    }
    .cxai-status[data-kind="ok"] {
      border-color: rgba(52, 211, 153, .25);
      background: rgba(52, 211, 153, .09);
      color: #6ee7b7;
    }
    .cxai-status[data-kind="busy"] {
      border-color: rgba(129, 140, 248, .3);
      background: rgba(99, 102, 241, .12);
      color: #a5b4fc;
    }
    .cxai-status[data-kind="error"] {
      border-color: rgba(248, 113, 113, .3);
      background: rgba(248, 113, 113, .1);
      color: #fca5a5;
    }
    .cxai-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: auto;
      padding-top: 10px;
      flex: 0 0 auto;
    }
    .cxai-btn {
      flex: 1 1 calc(50% - 4px);
      border: 1px solid rgba(255, 255, 255, .12);
      border-radius: 9px;
      padding: 7px 9px;
      background: rgba(255, 255, 255, .05);
      color: #d7dbe6;
      font: inherit;
      letter-spacing: .3px;
      white-space: nowrap;
      cursor: pointer;
      transition: background .18s ease, border-color .18s ease,
        transform .12s ease, box-shadow .18s ease;
    }
    .cxai-btn:hover {
      background: rgba(255, 255, 255, .09);
      border-color: rgba(255, 255, 255, .22);
    }
    .cxai-btn:active { transform: translateY(1px); }
    .cxai-btn[data-primary="1"] {
      border-color: rgba(129, 140, 248, .55);
      background: linear-gradient(135deg, #6366f1, #8b5cf6);
      color: #fff;
      box-shadow: 0 6px 18px rgba(99, 102, 241, .35);
    }
    .cxai-btn[data-primary="1"]:hover {
      filter: brightness(1.08);
      box-shadow: 0 8px 22px rgba(99, 102, 241, .45);
    }
    .cxai-btn[data-action="stop"] {
      border-color: rgba(248, 113, 113, .35);
      background: rgba(248, 113, 113, .1);
      color: #fca5a5;
    }
    .cxai-btn[data-action="stop"]:hover { background: rgba(248, 113, 113, .18); }
    .cxai-btn:disabled { cursor: not-allowed; opacity: .45; box-shadow: none; }
    .cxai-conn {
      display: flex;
      align-items: center;
      gap: 5px;
      margin: -2px 0 10px;
      font-size: 11px;
      color: #6f7788;
    }
    .cxai-conn::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #4b5262;
      flex: 0 0 auto;
    }
    .cxai-conn[data-online="1"] { color: #6ee7b7; }
    .cxai-conn[data-online="1"]::before {
      background: #34d399;
      box-shadow: 0 0 8px rgba(52, 211, 153, .7);
    }
    .cxai-progress { margin-bottom: 10px; }
    .cxai-progress-bar {
      height: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, .08);
      overflow: hidden;
    }
    .cxai-progress-fill {
      width: 0;
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #6366f1, #a78bfa);
      box-shadow: 0 0 12px rgba(139, 92, 246, .6);
      transition: width .3s ease;
    }
    .cxai-progress-text {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      margin-top: 5px;
      font-size: 11px;
      color: #7b8496;
    }
    .cxai-thumbs { display: flex; gap: 4px; margin-bottom: 10px; }
    .cxai-thumbs img {
      flex: 1 1 0;
      min-width: 0;
      width: auto;
      height: 38px;
      object-fit: cover;
      object-position: top;
      border: 1px solid rgba(255, 255, 255, .12);
      border-radius: 6px;
      background: #0b0d12;
      cursor: zoom-in;
      transition: transform .15s ease, border-color .15s ease;
    }
    .cxai-thumbs img:hover {
      transform: translateY(-2px);
      border-color: rgba(129, 140, 248, .6);
    }
    .cxai-results {
      max-height: 132px;
      overflow: auto;
      margin-bottom: 8px;
      border: 1px solid rgba(255, 255, 255, .07);
      border-radius: 9px;
      background: rgba(255, 255, 255, .02);
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, .15) transparent;
    }
    .cxai-result {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 8px;
      font-size: 11px;
      color: #b6bdcb;
      cursor: pointer;
      border-bottom: 1px solid rgba(255, 255, 255, .05);
      transition: background .15s ease;
    }
    .cxai-result:last-child { border-bottom: none; }
    .cxai-result:hover { background: rgba(255, 255, 255, .055); }
    .cxai-result-state { color: #8b94a6; }
    .cxai-result[data-ok="1"] .cxai-result-state { color: #34d399; }
    .cxai-result[data-ok="0"] .cxai-result-state { color: #f87171; }
    .cxai-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(4, 5, 9, .82);
      backdrop-filter: blur(6px);
      cursor: zoom-out;
    }
    .cxai-overlay img {
      max-width: 92vw;
      max-height: 92vh;
      border-radius: 10px;
      background: #fff;
      box-shadow: 0 24px 80px rgba(0, 0, 0, .65);
    }
    .cxai-conn[hidden],
    .cxai-progress[hidden],
    .cxai-thumbs[hidden],
    .cxai-results[hidden],
    .cxai-overlay[hidden] { display: none !important; }
    .cxai-mini-btn {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, .14);
      background: rgba(255, 255, 255, .06);
      color: #cfd4e0;
      cursor: pointer;
      font-size: 12px;
      line-height: 1;
      padding: 0;
      flex: 0 0 auto;
    }
    .cxai-mini-btn:hover { background: rgba(255, 255, 255, .14); }
    .cxai-badge {
      position: fixed;
      right: 18px;
      top: 84px;
      z-index: 2147483647;
      width: 44px;
      height: 44px;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, .16);
      background:
        radial-gradient(120% 55% at 100% 0%, rgba(99, 102, 241, .25), transparent 62%),
        linear-gradient(160deg, #1a1d26, #0b0d12);
      color: #e6e8ee;
      font-size: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      user-select: none;
      box-shadow: 0 10px 30px rgba(0, 0, 0, .5);
    }
    .cxai-badge:hover { border-color: rgba(129, 140, 248, .6); }
    .cxai-badge-dot {
      position: absolute;
      top: 2px;
      right: 2px;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #64748b;
      box-shadow: 0 0 0 2px rgba(0, 0, 0, .4);
    }
    .cxai-badge[hidden] { display: none !important; }
    .cxai-settings {
      border-top: 1px solid rgba(255, 255, 255, .08);
      margin-top: 10px;
      padding-top: 10px;
      display: grid;
      gap: 8px;
    }
    .cxai-settings[hidden] { display: none !important; }
    .cxai-setting-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .cxai-setting-row label { color: #9aa3b5; font-size: 12px; }
    .cxai-setting-row select,
    .cxai-setting-row input[type="number"] {
      background: rgba(255, 255, 255, .06);
      color: #e6e8ee;
      border: 1px solid rgba(255, 255, 255, .16);
      border-radius: 7px;
      padding: 4px 6px;
      font: inherit;
      color-scheme: dark;
    }
    .cxai-setting-row input[type="checkbox"] { accent-color: #6366f1; }
    .cxai-settings[data-busy="1"] { opacity: .55; pointer-events: none; }
  `;

  /** 标题栏拖动 + 右下角缩放，位置尺寸写入 GM 存储 */
  function enablePanelDrag(panel, handle, stateKey, onChange) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;
    let saveTimer = null;

    const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
    const notify = () => typeof onChange === 'function' && onChange();

    const saveState = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const rect = panel.getBoundingClientRect();
        const state = { left: Math.round(rect.left), top: Math.round(rect.top) };
        if (panel.style.width) state.width = panel.style.width;
        if (panel.style.height) state.height = panel.style.height;
        Bridge.set(stateKey, state);
      }, 300);
    };

    const moveTo = (left, top) => {
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.right = 'auto';
    };

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      moveTo(rect.left, rect.top);
      startX = event.clientX;
      startY = event.clientY;
      startLeft = rect.left;
      startTop = rect.top;
      dragging = true;
      handle.setPointerCapture?.(event.pointerId);
    });

    handle.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      moveTo(
        clamp(startLeft + event.clientX - startX, 0, Math.max(0, window.innerWidth - 80)),
        clamp(startTop + event.clientY - startY, 0, Math.max(0, window.innerHeight - 40))
      );
      notify();
    });

    const endDrag = (event) => {
      if (!dragging) return;
      dragging = false;
      handle.releasePointerCapture?.(event.pointerId);
      saveState();
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => {
        notify();
        if (panel.style.width || panel.style.height) saveState();
      });
      observer.observe(panel);
    }

    (async () => {
      const saved = await Bridge.get(stateKey, null);
      if (!saved || typeof saved !== 'object') return;

      const width = Number.parseFloat(saved.width);
      const height = Number.parseFloat(saved.height);
      const left = Number(saved.left);
      const top = Number(saved.top);

      if (Number.isFinite(width) && width >= 200) panel.style.width = `${width}px`;
      if (Number.isFinite(height) && height >= 100) panel.style.height = `${height}px`;
      if (Number.isFinite(left) && Number.isFinite(top)) {
        moveTo(
          clamp(left, 0, Math.max(0, window.innerWidth - 80)),
          clamp(top, 0, Math.max(0, window.innerHeight - 40))
        );
      }
      notify();
    })();
  }

  function createPanel(options) {
    injectStyle(PANEL_CSS);

    const root = document.createElement('div');
    root.className = 'cxai-panel';
    root.dataset.side = options.side || 'homework';

    const head = document.createElement('div');
    head.className = 'cxai-title';
    const title = document.createElement('span');
    title.textContent = options.title;
    const dot = document.createElement('span');
    dot.className = 'cxai-dot';
    const miniBtn = document.createElement('button');
    miniBtn.type = 'button';
    miniBtn.className = 'cxai-mini-btn';
    miniBtn.textContent = '–';
    miniBtn.title = '最小化为悬浮球';
    miniBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    miniBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setMinimized(true);
    });
    head.append(title, dot, miniBtn);

    const conn = document.createElement('div');
    conn.className = 'cxai-conn';
    conn.textContent = '正在检测连接...';
    if (options.side === 'deepseek') conn.hidden = true;

    const progress = document.createElement('div');
    progress.className = 'cxai-progress';
    progress.hidden = true;
    const progressBar = document.createElement('div');
    progressBar.className = 'cxai-progress-bar';
    const progressFill = document.createElement('div');
    progressFill.className = 'cxai-progress-fill';
    progressBar.appendChild(progressFill);
    const progressText = document.createElement('div');
    progressText.className = 'cxai-progress-text';
    const progressLabel = document.createElement('span');
    const progressPercent = document.createElement('span');
    progressText.append(progressLabel, progressPercent);
    progress.append(progressBar, progressText);

    const thumbs = document.createElement('div');
    thumbs.className = 'cxai-thumbs';
    thumbs.hidden = true;

    const results = document.createElement('div');
    results.className = 'cxai-results';
    results.hidden = true;

    const overlay = document.createElement('div');
    overlay.className = 'cxai-overlay';
    overlay.hidden = true;
    const overlayImg = document.createElement('img');
    overlay.appendChild(overlayImg);
    overlay.addEventListener('click', () => {
      overlay.hidden = true;
      overlayImg.removeAttribute('src');
    });

    const statusEl = document.createElement('div');
    statusEl.className = 'cxai-status';
    statusEl.dataset.kind = 'info';

    const actions = document.createElement('div');
    actions.className = 'cxai-actions';

    const buttons = {};
    for (const item of options.buttons || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cxai-btn';
      button.textContent = item.label;
      button.dataset.action = item.action || '';
      if (item.primary) button.dataset.primary = '1';
      if (item.action === 'stop' || item.action === 'stopStudy') button.hidden = true;
      button.addEventListener('click', item.onClick);
      actions.appendChild(button);
      buttons[item.action] = button;
    }

    root.append(head, conn, progress, statusEl, thumbs, results);
    if ((options.buttons || []).length) root.append(actions);

    // 设置区（可选）：藏在结果列表和按钮之间
    let settingsEl = null;
    if (Array.isArray(options.settings) && options.settings.length) {
      settingsEl = document.createElement('div');
      settingsEl.className = 'cxai-settings';
      settingsEl.hidden = true;
      for (const item of options.settings) {
        const row = document.createElement('div');
        row.className = 'cxai-setting-row';
        const label = document.createElement('label');
        label.textContent = item.label;

        let control;
        if (item.type === 'select') {
          control = document.createElement('select');
          for (const [value, text] of item.options) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = text;
            control.appendChild(opt);
          }
          control.value = String(getConfigByPath(item.key, item.default));
          control.addEventListener('change', () => {
            options.onSettingChange?.(item.key, control.value);
          });
        } else if (item.type === 'number') {
          control = document.createElement('input');
          control.type = 'number';
          control.min = String(item.min ?? 1);
          control.max = String(item.max ?? 10);
          control.value = String(getConfigByPath(item.key, item.default));
          control.addEventListener('change', () => {
            let v = Math.round(Number(control.value) || Number(item.default));
            v = Math.min(Number(item.max ?? 10), Math.max(Number(item.min ?? 1), v));
            control.value = String(v);
            options.onSettingChange?.(item.key, v);
          });
        } else {
          control = document.createElement('input');
          control.type = 'checkbox';
          control.checked = !!getConfigByPath(item.key, item.default);
          control.addEventListener('change', () => {
            options.onSettingChange?.(item.key, control.checked);
          });
        }

        row.append(label, control);
        settingsEl.appendChild(row);
      }
    }

    root.append(head, conn, progress, statusEl, thumbs, results);
    if (settingsEl) root.append(settingsEl);
    if ((options.buttons || []).length) root.append(actions);

    // 最小化悬浮球
    const badge = document.createElement('div');
    badge.className = 'cxai-badge';
    badge.hidden = true;
    badge.title = '点击展开面板';
    const badgeDot = document.createElement('span');
    badgeDot.className = 'cxai-badge-dot';
    badge.append('🤖', badgeDot);
    badge.addEventListener('click', () => setMinimized(false));

    document.documentElement.append(root, overlay, badge);
    head.title = '按住标题拖动窗口，拖动右下角调整大小';
    enablePanelDrag(root, head, KEYS.panel(root.dataset.side));

    // 恢复上次的最小化状态
    (async () => {
      try {
        if (await Bridge.get(`CXAI_MINIMIZED_${root.dataset.side}`, false)) {
          setMinimized(true);
        }
      } catch {
        // ignore
      }
    })();

    function statusColor(kind) {
      return kind === 'ok'
        ? '#10b981'
        : kind === 'busy'
          ? '#3b82f6'
          : kind === 'error'
            ? '#ef4444'
            : '#94a3b8';
    }

    function setMinimized(min) {
      root.style.display = min ? 'none' : '';
      badge.hidden = !min;
      Bridge.set(`CXAI_MINIMIZED_${root.dataset.side}`, !!min);
      if (min) {
        badgeDot.style.background = statusColor(statusEl.dataset.kind || 'info');
      }
    }

    return {
      root,
      buttons,
      settingsEl,
      toggleSettings() {
        if (settingsEl) settingsEl.hidden = !settingsEl.hidden;
      },
      setStatus(text, kind = 'info') {
        statusEl.textContent = text;
        statusEl.dataset.kind = kind;
        dot.style.background = statusColor(kind);
        if (!badge.hidden) badgeDot.style.background = statusColor(kind);
      },
      setConnection(online, text) {
        conn.hidden = false;
        conn.dataset.online = online ? '1' : '0';
        conn.textContent = text;
      },
      setProgress(current, total, phase = '') {
        if (!total || current <= 0) {
          progress.hidden = true;
          return;
        }
        progress.hidden = false;
        const percent = Math.round(Math.min(1, current / total) * 100);
        progressFill.style.width = `${percent}%`;
        progressLabel.textContent = phase
          ? `${phase} · 第 ${current}/${total} 组`
          : `第 ${current}/${total} 组`;
        progressPercent.textContent = `${percent}%`;
      },
      setThumbnails(items) {
        thumbs.textContent = '';
        if (!items || !items.length) {
          thumbs.hidden = true;
          return;
        }
        thumbs.hidden = false;
        items.forEach((item) => {
          const img = document.createElement('img');
          img.src = item.src;
          img.title = item.label || '点击放大';
          img.alt = item.label || '题目截图';
          img.addEventListener('click', () => {
            overlayImg.src = item.src;
            overlay.hidden = false;
          });
          thumbs.appendChild(img);
        });
      },
      setResults(items, onClick) {
        results.textContent = '';
        if (!items || !items.length) {
          results.hidden = true;
          return;
        }
        results.hidden = false;
        items.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'cxai-result';
          row.dataset.ok = item.ok ? '1' : '0';
          const name = document.createElement('span');
          // 失败的题把答案直接标出来，方便人工照着填
          const answerLabel = item.answer
            ? ` · ${String(item.answer).slice(0, 14)}${String(item.answer).length > 14 ? '…' : ''}`
            : '';
          name.textContent = `第 ${item.id} 题${answerLabel}`;
          if (item.answer) row.title = `答案：${item.answer}`;
          const state = document.createElement('span');
          state.className = 'cxai-result-state';
          state.textContent = item.skipped
            ? item.reason || '已跳过'
            : item.ok
              ? '已填写'
              : item.reason || '失败';
          row.append(name, state);
          if (typeof onClick === 'function') {
            row.addEventListener('click', () => onClick(item.id));
          }
          results.appendChild(row);
        });
      },
      setBusy(busy) {
        Object.values(buttons).forEach((button) => {
          const action = button.dataset.action;
          if (action === 'openDeepSeek' || action === 'settings') return;
          if (action === 'stop' || action === 'stopStudy') {
            button.hidden = !busy && action === 'stopStudy' ? true : button.hidden;
            if (action === 'stop') {
              button.hidden = !busy;
              button.disabled = !busy;
            } else {
              button.disabled = !busy;
            }
            return;
          }
          button.disabled = !!busy;
        });
        if (settingsEl) settingsEl.dataset.busy = busy ? '1' : '0';
      },
    };
  }

  // ======================= 答案归一化 =======================

  function parseChoiceLetters(answer) {
    const raw = Array.isArray(answer) ? answer.join(' ') : String(answer ?? '');
    const letters = raw.toUpperCase().match(/[A-H]/g) || [];
    return [...new Set(letters)];
  }

  function parseJudgeValue(answer) {
    if (typeof answer === 'boolean') return answer;
    const raw = normalizeText(answer);
    if (!raw) return null;
    // 否定表达先判断，"不正确" 内含 "正确"
    if (/不正确|错误|错|不对|否|×|✗|FALSE|^F$/i.test(raw)) return false;
    if (/正确|对|是|√|✓|TRUE|^T$/i.test(raw)) return true;
    if (/^A$/i.test(raw) || /^1$/.test(raw)) return true;
    if (/^B$/i.test(raw) || /^2$/.test(raw)) return false;
    return null;
  }

  function normalizeFillAnswers(answer, blankCount) {
    if (Array.isArray(answer)) return answer.map((item) => String(item ?? '').trim());

    const raw = String(answer ?? '').trim();
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map((item) => String(item ?? '').trim());
      } catch {
        // ignore
      }
    }
    if (blankCount <= 1) return [raw];

    const parts = raw
      .split(/\s*(?:\|\||｜｜|；|;|\r?\n)\s*/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length === blankCount) return parts;
    return [raw];
  }

  function stringifySubjectiveAnswer(answer) {
    if (Array.isArray(answer)) return answer.map(String).join('\n');
    if (answer == null) return '';
    return String(answer);
  }

  // ======================= 学习通字体解密（font-cxsecret）=======================
  //
  // 学习通把题干里的部分汉字换成「另一个字 + 私有字体」：页面上看着是原字，
  // 但 DOM 里拿到的是乱码。做法是把私有字体里的字形渲染成点阵，与官方特征表
  // 逐字比对（先粗 16x16 取候选，再细 32x32 定案），从而还原真实字符。
  // 算法来自 OCS（online-course-script, MIT）的 font-decrypt 模块，此处精简移植：
  // 只保留主线程路径，去掉了 Worker 与 ETag 协商缓存。

  const FontDecrypt = (() => {
    const RENDER = 360; // 渲染字号，必须与特征表生成时一致
    const SQ = 480; // 画布边长
    const BASELINE = 384;
    const SHORTLIST = 40; // 粗筛候选数
    const INK_THRESHOLD = 40;
    const CACHE_NAME = 'cxai-font-ref-v1';
    const TABLE_LIMIT = 30 * 60 * 1000; // 内存缓存半小时

    let renderCtx = null;
    const coverageCache = new Map();
    const tableCache = new Map();

    function getCtx() {
      if (!renderCtx) {
        const canvas = document.createElement('canvas');
        canvas.width = SQ;
        canvas.height = SQ;
        renderCtx = canvas.getContext('2d', { willReadFrequently: true });
      }
      return renderCtx;
    }

    /** 判断该字符是否被私有字体覆盖（没覆盖就说明是正常字，不用解密） */
    function isCoveredByFont(family, ch) {
      const key = family + '\u0000' + ch;
      if (coverageCache.has(key)) return coverageCache.get(key);

      const render = (fallback) => {
        const canvas = document.createElement('canvas');
        canvas.width = 200;
        canvas.height = 200;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.clearRect(0, 0, 200, 200);
        ctx.fillStyle = '#fff';
        ctx.font = `120px "${family}", ${fallback}`;
        ctx.textBaseline = 'middle';
        ctx.fillText(ch, 10, 100);
        return ctx.getImageData(0, 0, 200, 200).data;
      };

      const a = render('serif');
      const b = render('sans-serif');
      let diff = 0;
      for (let i = 3; i < a.length; i += 4) diff += Math.abs(a[i] - b[i]);

      const covered = diff < 1000;
      coverageCache.set(key, covered);
      return covered;
    }

    /** 把字符渲染成粗/细两级二值点阵 */
    function renderGlyph(family, ch, table) {
      const ctx = getCtx();
      ctx.clearRect(0, 0, SQ, SQ);
      ctx.fillStyle = '#fff';
      ctx.font = `${RENDER}px "${family}"`;
      ctx.textBaseline = 'alphabetic';
      const advance = ctx.measureText(ch).width;
      ctx.fillText(ch, (SQ - advance) / 2, BASELINE);

      const px = ctx.getImageData(0, 0, SQ, SQ).data;

      let hasInk = false;
      for (let i = 3; i < px.length; i += 4) {
        if (px[i] > INK_THRESHOLD) {
          hasInk = true;
          break;
        }
      }
      if (!hasInk) return null;

      // 积分图，便于任意网格快速求和
      const W = SQ + 1;
      const ii = new Uint32Array(W * W);
      for (let y = 0; y < SQ; y += 1) {
        let rowSum = 0;
        const srcRow = y * SQ * 4;
        const dstRow = (y + 1) * W;
        const upRow = y * W;
        for (let x = 0; x < SQ; x += 1) {
          rowSum += px[srcRow + x * 4 + 3];
          ii[dstRow + x + 1] = ii[upRow + x + 1] + rowSum;
        }
      }

      const box = (n) => {
        const b = SQ / n;
        const area = b * b;
        const out = new Uint8Array(n * n);
        for (let gy = 0; gy < n; gy += 1) {
          for (let gx = 0; gx < n; gx += 1) {
            const y0 = gy * b;
            const x0 = gx * b;
            const sum =
              ii[(y0 + b) * W + x0 + b] -
              ii[y0 * W + x0 + b] -
              ii[(y0 + b) * W + x0] +
              ii[y0 * W + x0];
            out[gy * n + gx] = sum / area > table.threshold ? 1 : 0;
          }
        }
        return out;
      };

      return { coarse: box(table.gc), fine: box(table.gf) };
    }

    function bitDistance(arr, idx, dims, query) {
      let s = 0;
      const base = idx * dims;
      for (let i = 0; i < dims; i += 1) {
        if (arr[base + i] !== query[i]) s += 1;
      }
      return s;
    }

    function crackChar(table, feat) {
      const { count, cps, coarse, fine, gc, gf } = table;
      const dists = new Float64Array(count);
      for (let i = 0; i < count; i += 1) {
        dists[i] = bitDistance(coarse, i, gc * gc, feat.coarse);
      }

      const sorted = Float64Array.from(dists);
      sorted.sort();
      const cutoff = sorted[Math.min(SHORTLIST, count) - 1];

      const candidates = [];
      for (let i = 0; i < count; i += 1) {
        if (dists[i] <= cutoff) candidates.push(i);
      }

      let bestIndex = -1;
      let best = Infinity;
      let second = Infinity;
      for (const i of candidates) {
        const d = bitDistance(fine, i, gf * gf, feat.fine);
        if (d < best) {
          second = best;
          best = d;
          bestIndex = i;
        } else if (d < second) {
          second = d;
        }
      }

      return {
        ch: String.fromCodePoint(cps[bestIndex]),
        margin: second > 0 ? 1 - best / second : 1,
      };
    }

    function unpackBits(packed, offset, count, dims) {
      const bytesPerGlyph = dims / 8;
      const out = new Uint8Array(count * dims);
      for (let i = 0; i < count; i += 1) {
        const pBase = offset + i * bytesPerGlyph;
        const oBase = i * dims;
        for (let b = 0; b < bytesPerGlyph; b += 1) {
          const byte = packed[pBase + b];
          for (let k = 0; k < 8; k += 1) {
            out[oBase + b * 8 + k] = (byte >> (7 - k)) & 1;
          }
        }
      }
      return out;
    }

    /** 特征表格式 FRB2：magic + count/threshold/gc/gf + 码点表 + 粗细点阵 */
    function parseRefTable(buffer) {
      const dv = new DataView(buffer);
      const magic = String.fromCharCode(
        dv.getUint8(0),
        dv.getUint8(1),
        dv.getUint8(2),
        dv.getUint8(3)
      );
      if (magic !== 'FRB2') throw new Error(`特征表格式无效：${magic}`);

      const count = dv.getUint32(4, true);
      const threshold = dv.getUint32(8, true);
      const gc = dv.getUint32(12, true);
      const gf = dv.getUint32(16, true);

      const cps = new Uint32Array(count);
      let off = 20;
      for (let i = 0; i < count; i += 1, off += 4) cps[i] = dv.getUint32(off, true);

      const packed = new Uint8Array(buffer);
      const coarse = unpackBits(packed, off, count, gc * gc);
      off += (count * gc * gc) / 8;
      const fine = unpackBits(packed, off, count, gf * gf);

      return { count, cps, coarse, fine, gc, gf, threshold };
    }

    async function readCachedBytes(url) {
      try {
        if (typeof caches === 'undefined') return null;
        const cache = await caches.open(CACHE_NAME);
        const res = await cache.match(url);
        if (!res) return null;
        return new Uint8Array(await res.arrayBuffer());
      } catch {
        return null;
      }
    }

    async function writeCachedBytes(url, bytes) {
      try {
        if (typeof caches === 'undefined') return;
        const cache = await caches.open(CACHE_NAME);
        await cache.put(url, new Response(bytes));
      } catch {
        // 缓存失败无所谓
      }
    }

    function download(url, timeoutMs) {
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        const fail = (err) => {
          clearTimeout(timer);
          reject(err);
        };

        fetch(url, { signal: controller.signal })
          .then(async (res) => {
            clearTimeout(timer);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            resolve(new Uint8Array(await res.arrayBuffer()));
          })
          .catch((err) => {
            // fetch 被 CORS/网络拦掉时，用 GM 请求兜底（如果有权限）
            if (typeof GM_xmlhttpRequest !== 'function') return fail(err);
            GM_xmlhttpRequest({
              method: 'GET',
              url,
              responseType: 'arraybuffer',
              timeout: timeoutMs,
              onload: (res) => {
                if (res.status >= 200 && res.status < 300) {
                  clearTimeout(timer);
                  resolve(new Uint8Array(res.response));
                } else {
                  fail(new Error(`HTTP ${res.status}`));
                }
              },
              onerror: () => fail(err),
              ontimeout: () => fail(new Error('特征表请求超时')),
            });
          });
      });
    }

    async function loadTable(url, timeoutMs) {
      const cached = tableCache.get(url);
      if (cached && Date.now() - cached.at < TABLE_LIMIT) return cached.table;

      const promise = (async () => {
        let bytes = await readCachedBytes(url);
        if (!bytes) {
          bytes = await download(url, timeoutMs);
          await writeCachedBytes(url, bytes);
        }
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return parseRefTable(buffer);
      })();

      tableCache.set(url, { at: Date.now(), table: promise });
      try {
        return await promise;
      } catch (err) {
        tableCache.delete(url);
        throw err;
      }
    }

    /** 从内联 <style> 里抠出私有字体的 base64；没有就退回 @font-face 的 url */
    function extractFontSource(doc, marker) {
      let styleText = '';
      try {
        const style = [...doc.querySelectorAll('style')].find(
          (el) => el.textContent && el.textContent.includes(marker)
        );
        styleText = style?.textContent || '';
      } catch {
        styleText = '';
      }

      const base64 = styleText.match(/base64,([\w\W]+?)['")]/)?.[1];
      if (base64) {
        try {
          const raw = doc.defaultView.atob(base64.replace(/\s+/g, ''));
          const buffer = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i += 1) buffer[i] = raw.charCodeAt(i);
          return buffer.buffer;
        } catch (err) {
          console.warn('[CXAI] 字体 base64 解码失败:', err);
        }
      }

      // 部分学校把字体放在独立文件里
      try {
        for (const sheet of doc.styleSheets) {
          for (const rule of sheet.cssRules || []) {
            if (typeof CSSFontFaceRule !== 'undefined' && rule instanceof CSSFontFaceRule) {
              const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim();
              const matched = /url\(["']?([^"')]+)["']?\)/.exec(rule.style.getPropertyValue('src'));
              if (matched && family.includes(marker)) {
                return new URL(matched[1], doc.location?.href || location.href).href;
              }
            }
          }
        }
      } catch {
        // 跨域样式表读不到 cssRules，忽略
      }

      return null;
    }

    /** 字体文件指纹：同一个字体文件的字形映射是固定的 */
    function hashBuffer(buffer) {
      const bytes = new Uint8Array(buffer);
      let h = 0x811c9dc5;
      for (let i = 0; i < bytes.length; i += 1) {
        h ^= bytes[i];
        h = Math.imul(h, 0x01000193);
      }
      return `fnv_${h >>> 0}_${bytes.length}`;
    }

    const fontMapCache = new Map(); // fontKey -> { map, details }

    async function crack(fontSource, chars, table, onProgress) {
      // SPA 切章节会反复遇到同一字体：按字体文件缓存映射，
      // 只解新出现的字，翻页不重复渲染
      const fontKey =
        typeof fontSource === 'string' ? `url:${fontSource}` : hashBuffer(fontSource);
      const cachedEntry = fontMapCache.get(fontKey) || { map: {}, details: [] };

      const map = { ...cachedEntry.map };
      const details = []; // 只返回本次新解的，避免重复上报低置信度
      const pending = chars.filter((ch) => map[ch] === undefined);

      if (!pending.length) {
        return { map, details, cached: true };
      }

      coverageCache.clear(); // 新字体实例，旧的覆盖判断全部失效

      const family = `cxai-fd-${Math.random().toString(36).slice(2)}`;
      const source =
        typeof fontSource === 'string' ? `url("${fontSource}")` : fontSource;
      const face = new FontFace(family, source);
      await face.load();
      document.fonts.add(face);

      let done = 0;
      for (const ch of pending) {
        if (!ch.trim() || map[ch] !== undefined) continue;
        if (!isCoveredByFont(family, ch)) {
          map[ch] = ch;
        } else {
          const feat = renderGlyph(family, ch, table);
          if (!feat) {
            map[ch] = ch;
          } else {
            const result = crackChar(table, feat);
            map[ch] = result.ch;
            details.push({ from: ch, to: result.ch, margin: result.margin });
          }
        }

        done += 1;
        if (typeof onProgress === 'function' && done % 5 === 0) {
          onProgress(done, pending.length);
        }
        // 每 10 个字让出主线程，避免整页卡死
        if (done % 10 === 0) await sleep(0);
      }

      // 缓存上限保护
      if (fontMapCache.size > 6) {
        const oldest = fontMapCache.keys().next().value;
        fontMapCache.delete(oldest);
      }
      fontMapCache.set(fontKey, {
        map: { ...cachedEntry.map, ...map },
        details: [...cachedEntry.details, ...details],
      });

      return { map, details, cached: false };
    }

    function decryptText(text, map) {
      return [...String(text)].map((c) => (map[c] != null ? map[c] : c)).join('');
    }

    function decryptNodes(root, map) {
      try {
        const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const node of nodes) node.nodeValue = decryptText(node.nodeValue || '', map);
      } catch (err) {
        console.warn('[CXAI] 解密文本节点失败:', err);
      }
    }

    return { loadTable, extractFontSource, crack, decryptNodes, decryptText };
  })();

  // ======================= 学习通页面适配 =======================

  /** 学习通题型：0单选 1多选 2填空 3判断 4-10简答类 11连线 14选词 15阅读 */
  const CX_TYPE_MAP = {
    0: 'single',
    1: 'multiple',
    2: 'fill',
    3: 'judge',
    4: 'subjective',
    5: 'subjective',
    6: 'subjective',
    7: 'subjective',
    8: 'fill',
    9: 'subjective',
    10: 'subjective',
    11: 'line',
    14: 'fill',
    15: 'reading',
  };

  /** 收集当前文档及同源 iframe 文档（章节测验、部分考试页在 iframe 里） */
  function collectDocuments() {
    const docs = [];
    const seen = new Set();

    const walk = (doc, depth) => {
      if (!doc || seen.has(doc) || depth > 4) return;
      seen.add(doc);
      docs.push(doc);

      let frames = [];
      try {
        frames = [...doc.querySelectorAll('iframe, frame')];
      } catch {
        return;
      }
      for (const frame of frames) {
        let child = null;
        try {
          child = frame.contentDocument;
        } catch {
          child = null;
        }
        if (child) walk(child, depth + 1);
      }
    };

    walk(document, 0);
    return docs;
  }

  /**
   * 穿透 Shadow DOM 的查询：普通页面行为与 querySelectorAll 一致，
   * 遇到自定义元素（学习通新版 UI 用 Web Components）时也能读到位。
   */
  function deepQueryAll(rootEl, selector) {
    const out = [];
    const seen = new Set();

    const visit = (scope) => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      let found = [];
      try {
        found = [...scope.querySelectorAll(selector)];
      } catch {
        return;
      }
      for (const el of found) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      let descendants = [];
      try {
        descendants = [...scope.querySelectorAll('*')];
      } catch {
        return;
      }
      for (const el of descendants) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };

    visit(rootEl);
    return out;
  }

  /**
   * 穿透 Shadow DOM 的 innerText 近似：按块级元素补换行，
   * 跳过 display:none 子树（隐藏的 .before 原字不能混进来）。
   */
  function deepInnerText(el) {
    const BLOCK =
      /^(DIV|P|LI|UL|OL|TR|TABLE|H[1-6]|SECTION|ARTICLE|BLOCKQUOTE|TD|TH|LABEL)$/;

    const walk = (node, out) => {
      if (node.nodeType === 3) {
        out.push(node.textContent || '');
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.tagName === 'BR') {
        out.push('\n');
        return;
      }

      // 隐藏子树整体跳过（含字体加密的 .before 原字、display:none 的模板）
      if (node.classList?.contains('before')) return;
      try {
        const view = node.ownerDocument?.defaultView;
        if (view && node.isConnected && view.getComputedStyle(node).display === 'none') {
          return;
        }
      } catch {
        // 取不到样式就当可见
      }

      const inner = [];
      for (const child of node.childNodes || []) walk(child, inner);
      if (node.shadowRoot) walk(node.shadowRoot, inner);

      const text = inner.join('');
      out.push(BLOCK.test(node.tagName) ? `\n${text}\n` : text);
    };

    const parts = [];
    walk(el, parts);
    return parts
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }

  /** 当前页面（含同源 iframe）里是否存在答题容器，用于决定面板是否出现 */
  function hasAnswerableContent() {
    for (const doc of collectDocuments()) {
      try {
        if (doc.querySelector(CONFIG.cx.questionSelector)) return true;
      } catch {
        // ignore
      }
    }
    return false;
  }

  /**
   * 学习通部分页面（如章节测验）会初始化一堆隐藏的 UEditor（笔记/草稿等），
   * 它们被滚出视口后，UEditor 会把工具栏丢进 #edui_fixedlayer 做悬浮，
   * 于是页面左侧会叠出一排“正文 默认字体 字号 …”的工具栏。
   * 这里只隐藏“所属编辑器已经不可见（0x0）”的孤立悬浮工具栏，不影响正常编辑器。
   */
  function sanitizeFloatingEditorToolbars() {
    let bars = [];
    try {
      bars = [...document.querySelectorAll('#edui_fixedlayer .edui-editor-toolbarbox')];
    } catch {
      return;
    }
    for (const bar of bars) {
      try {
        const match = /^(edui\d+)_toolbarbox/.exec(bar.id || '');
        if (!match) continue;
        const owner = document.getElementById(match[1]);
        if (!owner) continue;
        const rect = owner.getBoundingClientRect();
        const orphan = !owner.isConnected || rect.width <= 1 || rect.height <= 1;
        if (orphan) {
          if (bar.style.getPropertyValue('display') !== 'none') {
            bar.style.setProperty('display', 'none', 'important');
          }
          bar.dataset.cxaiHidden = '1';
        } else if (bar.dataset.cxaiHidden === '1') {
          bar.style.removeProperty('display');
          delete bar.dataset.cxaiHidden;
        }
      } catch {
        // ignore
      }
    }
  }

  class CXAgent {
    constructor() {
      this.panel = null;
      this.entries = new Map(); // qid -> 题目元数据
      this.currentTaskId = null;
      this.currentGroups = []; // 本轮全部组（含图片 key，便于停止时清理）
      this.busy = false;
      this.resetting = false;
      this.aborted = false;
      this.connTimer = null;
      this.unwatchResult = null;
      this.unwatchTask = null;
      this.unwatchSettings = null;
      this.booted = false;
      this.questionObserver = null;
      this.questionInterval = null;

      // 逐组流水线状态：发一组 → 答一组 → 填一组 → 预取下一组截图
      this.sessionTaskId = null;
      this.pendingTaskId = null; // 正在等答案的组任务
      this.pendingGroup = null;
      this.pendingResolve = null;
      this.pendingReject = null;
      this.pendingTimer = null;
      this.capturePromises = new Map(); // groupIndex -> Promise<Map<qid,dataUrl>>
      this.allResults = []; // 累计逐题结果
      this.totals = { filled: 0, failed: 0, failedIds: [] };
    }

    async start() {
      await loadSettings();
      KeepAlive.refresh(); // 应用已保存的保活设置

      // 面板出现条件：存在待答题目（章节测验/作业/考试页）。
      // 章节测验的题目是打开后注入 iframe 的，所以没检测到题目时
      // 挂一个低频探测器，题目一出现面板自动弹出。
      if (hasAnswerableContent()) {
        this.bootPanel();
        return;
      }

      console.info('[CXAI] 当前页面没有待答题目，面板将在检测到题目后自动出现');
      this.observeForQuestions();
    }

    observeForQuestions() {
      const tryShow = () => {
        if (this.booted) return;
        if (!hasAnswerableContent()) return;
        this.stopObserving();
        this.bootPanel();
      };

      try {
        this.questionObserver = new MutationObserver(tryShow);
        this.questionObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
        });
      } catch {
        // ignore
      }
      // iframe 内部的 DOM 变化不会触发顶层 observer，用低频轮询兜底
      this.questionInterval = setInterval(tryShow, 2500);
      tryShow();
    }

    stopObserving() {
      if (this.questionObserver) {
        this.questionObserver.disconnect();
        this.questionObserver = null;
      }
      if (this.questionInterval) {
        clearInterval(this.questionInterval);
        this.questionInterval = null;
      }
    }

    /** 挂面板 + 启动所有监听（幂等，只在检测到题目时调用） */
    bootPanel() {
      if (this.booted) return;
      this.booted = true;
      this.stopObserving();

      this.buildPanel();
      this.unwatchResult = Bridge.watch(KEYS.result, (r) => this.onResult(r), {
        intervalMs: CONFIG.bridge.pollMs,
      });
      this.unwatchTask = Bridge.watch(KEYS.task, (t) => this.onTaskState(t), {
        intervalMs: CONFIG.bridge.pollMs * 2,
      });
      // 设置在任意一侧修改都实时同步到 CONFIG
      this.unwatchSettings = Bridge.watch(
        SETTINGS_KEY,
        (stored) => {
          if (!stored || typeof stored !== 'object') return;
          for (const item of SETTINGS_SCHEMA) {
            if (stored[item.key] !== undefined) setConfigByPath(item.key, stored[item.key]);
          }
          KeepAlive.refresh(); // 保活开关实时生效
        },
        { intervalMs: CONFIG.bridge.pollMs * 2 }
      );
      this.panel.setStatus(
        `就绪。确认已打开 DeepSeek 标签页，然后点「开始识别」。后台保活：${KeepAlive.statusText()}`
      );

      this.refreshConnection();
      clearInterval(this.connTimer);
      this.connTimer = setInterval(() => this.refreshConnection(), 4000);

      // 清理学习通隐藏 UEditor 残留的悬浮工具栏（#edui_fixedlayer 里 0x0 编辑器的 toolbarbox）
      sanitizeFloatingEditorToolbars();
      this.toolbarTimer = setInterval(sanitizeFloatingEditorToolbars, 1200);
      try {
        window.addEventListener('scroll', sanitizeFloatingEditorToolbars, true);
      } catch {
        // ignore
      }
    }

    async refreshConnection() {
      let online = false;
      try {
        const beat = await Bridge.get(KEYS.heartbeat, null);
        online = !!beat && Date.now() - Number(beat.at || 0) < 15000;
      } catch {
        online = false;
      }
      this.panel.setConnection(
        online,
        online ? 'DeepSeek 已连接' : 'DeepSeek 未连接，请打开右侧标签页'
      );
    }

    buildPanel() {
      this.panel = createPanel({
        side: 'homework',
        title: '学习通 AI 助手',
        settings: SETTINGS_SCHEMA,
        onSettingChange: (key, value) => {
          saveSetting(key, value);
          KeepAlive.refresh(); // 保活相关开关立即生效
          this.panel.setStatus(
            `设置已保存：${SETTINGS_SCHEMA.find((i) => i.key === key)?.label || key}`,
            'ok'
          );
        },
        buttons: [
          { label: '开始识别', action: 'start', primary: true, onClick: () => this.onStartClick() },
          { label: '重置未答', action: 'reset', onClick: () => this.onResetClick() },
          { label: '设置', action: 'settings', onClick: () => this.panel.toggleSettings() },
          { label: '停止', action: 'stop', onClick: () => this.onStopClick() },
          {
            label: 'DeepSeek',
            action: 'openDeepSeek',
            // 必须在点击的同步栈里 open，否则可能被拦截
            onClick: () => window.open('https://chat.deepseek.com/', 'cxai_deepseek'),
          },
        ],
      });
    }

    async onStartClick() {
      if (this.busy) return;
      this.busy = true;
      this.aborted = false;
      this.panel.setBusy(true);
      this.panel.setResults(null);
      this.panel.setThumbnails(null);
      this.panel.setProgress(0, 0);

      try {
        await this.runTask();
      } catch (err) {
        if (err && err.aborted) {
          this.finishTask();
          return;
        }
        console.error('[CXAI] start failed:', err);
        this.panel.setStatus(`启动失败：${err.message || err}`, 'error');
        this.finishTask();
      }
    }

    async onStopClick() {
      if (!this.busy) return;
      this.aborted = true;
      this.panel.setStatus('已手动停止，正在清理...', 'error');
      this.panel.setProgress(0, 0);

      try {
        const latest = await Bridge.get(KEYS.task, null);
        if (
          latest &&
          (latest.taskId === this.pendingTaskId || latest.taskId === this.currentTaskId)
        ) {
          await Bridge.set(KEYS.task, {
            ...latest,
            status: 'failed',
            aborted: true,
            error: '用户手动停止',
          });
        }
      } catch {
        // 存储异常不影响停止
      }

      await this.cleanupTaskImages();
      this.panel.setStatus('已手动停止。', 'error');
      this.finishTask();
    }

    // ---------------- 重置为未作答 ----------------

    /**
     * 控制面板「重置未答」：把当前页面所有题目的作答状态清空为「未作答」。
     * 学习通的作答状态分散在几处，必须一起清掉：
     *   1. 选项 DOM 的选中态（.answerBg / li.check_answer / input:checked）；
     *   2. 隐藏答案域 input#answer<qid>（暂存/交卷真正提交的就是它）；
     *   3. 填空输入框与简答编辑器（UEditor / iframe / textarea）；
     *   4. 答题卡 / 题号导航上的「已答」标记；
     *   5. 脚本自己的题目缓存与结果列表（否则下一轮断点续传还会跳过）。
     */
    async onResetClick() {
      if (this.busy || this.resetting) return;
      const ok = window.confirm(
        '确定将当前页面所有题目状态改为「未作答」吗？\n' +
          '已选选项、填空与简答内容都会被清空；清空后点「开始识别」将重新作答全部题目。'
      );
      if (!ok) return;

      this.resetting = true;
      this.panel.setBusy(true);
      this.panel.setStatus('正在将所有题目重置为未作答...', 'busy');
      this.panel.setResults(null);
      this.panel.setThumbnails(null);
      this.panel.setProgress(0, 0);

      try {
        const questions = await this.collectQuestions();
        let cleared = 0;
        let failed = 0;

        for (const q of questions) {
          const el = this.resolveElement(q.id);
          if (!el) continue;
          try {
            if (await this.clearQuestionAnswer(q, el)) cleared += 1;
          } catch (err) {
            failed += 1;
            console.warn(`[CXAI] 第 ${q.id} 题重置失败:`, err);
          }
          await sleep(60);
        }

        const sheetMarks = this.resetAnswerSheetMarkers();

        // 同步暂存空答案，避免服务器仍保留旧答案；章节测验页没有暂存按钮会静默跳过
        if (CONFIG.cx.tempSave) {
          await this.clickTempSave(0, 0);
        }

        this.entries.clear();
        this.allResults = [];
        this.panel.setStatus(
          `已将 ${cleared} 道已作答题清空为「未作答」` +
            (sheetMarks ? `，同步重置 ${sheetMarks} 处答题卡标记` : '') +
            (failed ? `（${failed} 题清空异常，请手动检查）` : '') +
            '。现在点「开始识别」会重新作答全部题目。',
          failed ? 'error' : 'ok'
        );
      } catch (err) {
        console.error('[CXAI] reset failed:', err);
        this.panel.setStatus(`重置失败：${err.message || err}`, 'error');
      } finally {
        this.resetting = false;
        this.panel.setBusy(false);
      }
    }

    /** 清空单题作答状态，返回是否原本有答案 */
    async clearQuestionAnswer(entry, el) {
      const hidden = this.findHiddenAnswerInput(el);
      const hiddenValue = hidden ? String(hidden.value || '').trim() : '';

      if (entry.kind === 'choice') {
        const options = this.readOptions(el);
        const hadAnswer =
          hiddenValue !== '' || options.some((o) => this.isOptionSelected(o.el));
        await this.clearChoiceAnswer(el, options, hidden);
        return hadAnswer;
      }

      const blanks = this.getBlankFields(el);
      const hadAnswer =
        hiddenValue !== '' ||
        blanks.some((b) => this.readBlankField(b).length > 0) ||
        normalizeText(this.readSubjectiveText(el)).length > 0;
      await this.clearTextAnswer(el, blanks, hidden);
      return hadAnswer;
    }

    /** 找题目对应的隐藏答案域 input#answer<qid>（作业页 / 章节测验页通用） */
    findHiddenAnswerInput(el) {
      const doc = el.ownerDocument || document;
      const qid =
        this.extractNativeId(el) ||
        String(el.id || '').match(/^question(\d+)$/)?.[1] ||
        String(el.getAttribute('data') || '').match(/^\d+$/)?.[0];
      if (qid) {
        const main = doc.getElementById(`answer${qid}`);
        if (main && main.tagName === 'INPUT' && main.type === 'hidden') return main;
      }
      return (
        deepQueryAll(el, 'input[type="hidden"]').find(
          (inp) =>
            /^answer\d+$/.test(inp.id || '') ||
            /^answer\d+$/.test((inp.name || '').trim())
        ) || null
      );
    }

    /** 找带 onclick="addChoice(this)" 的节点，优先走学习通自己的反选逻辑 */
    findChoiceHandler(optionEl) {
      return (
        optionEl.closest?.('[onclick*="addChoice"]') ||
        optionEl.querySelector?.('[onclick*="addChoice"]') ||
        optionEl.closest?.('.answerBg, li[qid], li') ||
        optionEl
      );
    }

    /** 页面 addChoice 兜底失败后，强制清掉选项的选中态 */
    forceClearOptionState(optionEl) {
      const bg = optionEl.closest('.answerBg, li[qid], li') || optionEl;
      for (const node of [bg, optionEl]) {
        if (!node) continue;
        node.classList?.remove(
          'check_answer',
          'check_answer_dx',
          'active',
          'selected',
          'checked',
          'cur'
        );
        node.setAttribute?.('aria-checked', 'false');
        const inputs = node.querySelectorAll?.('input[type="radio"], input[type="checkbox"]') || [];
        for (const input of inputs) {
          if (input.checked) {
            input.checked = false;
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      }
    }

    async clearChoiceAnswer(el, options, hidden) {
      const doc = el.ownerDocument || document;
      const win = doc.defaultView || PAGE_WINDOW;
      const addChoice = typeof win.addChoice === 'function' ? win.addChoice : null;

      for (let round = 0; round < 3; round += 1) {
        let acted = false;

        for (const option of options) {
          if (!this.isOptionSelected(option.el)) continue;
          const handler = this.findChoiceHandler(option.el);
          try {
            if (addChoice) addChoice(handler);
            else handler.click();
            acted = true;
          } catch (err) {
            console.warn('[CXAI] addChoice 反选失败:', err);
          }
          await sleep(60);
        }

        // 选项态已清但隐藏域还留着答案：按答案值定位对应选项再反选一次
        const remaining = hidden ? String(hidden.value || '').trim() : '';
        if (remaining) {
          const up = remaining.toUpperCase();
          const target =
            options.find((o) => {
              const dataEl = o.el.querySelector('[data]');
              const data = String(dataEl?.getAttribute('data') || '').toUpperCase();
              return data && (up === data || up.includes(data));
            }) || options.find((o) => up.includes(o.letter.toUpperCase()));
          if (target) {
            const handler = this.findChoiceHandler(target.el);
            try {
              if (addChoice) addChoice(handler);
              else handler.click();
              acted = true;
            } catch {
              // ignore
            }
            await sleep(60);
          }
        }

        const anySelected = options.some((o) => this.isOptionSelected(o.el));
        const valLeft = hidden ? String(hidden.value || '').trim() : '';
        if (!anySelected && !valLeft) break;
        if (!acted) break;
      }

      // 兜底强制清空
      if (hidden && String(hidden.value || '').trim()) {
        setNativeValue(hidden, '');
        dispatchInputChange(hidden, '');
      }
      for (const option of options) {
        if (this.isOptionSelected(option.el)) this.forceClearOptionState(option.el);
      }
    }

    /** 清空填空输入框 + 简答编辑器，并点保存让空答案生效 */
    async clearTextAnswer(el, blanks, hidden) {
      let changed = false;

      for (const blank of blanks) {
        if (!this.readBlankField(blank) && !normalizeText(blank.value ?? '')) continue;

        const ue = this.getUEditor(blank);
        if (ue && typeof ue.setContent === 'function') {
          try {
            ue.setContent('');
            if (typeof ue.sync === 'function') ue.sync();
            changed = true;
          } catch {
            // ignore
          }
        }

        // 兜底：清掉 textarea 值 / 让受控组件感知
        if (normalizeText(blank.value ?? '')) {
          blank.focus();
          setNativeValue(blank, '');
          dispatchInputChange(blank, '');
          blank.blur();
          changed = true;
        }
        await sleep(60);
      }

      if (hidden && String(hidden.value || '').trim()) {
        setNativeValue(hidden, '');
        dispatchInputChange(hidden, '');
        changed = true;
      }

      if (this.clearSubjectiveEditor(el)) changed = true;

      if (changed) {
        const save = this.findSaveButton(el, blanks[0]);
        if (save) {
          save.click();
          await sleep(200);
        }
      }
    }

    /** 清空 UEditor / iframe / textarea / contenteditable 中的简答题内容 */
    clearSubjectiveEditor(el) {
      let changed = false;

      const textarea = el.querySelector('.eidtDiv textarea, .filling_answer textarea');
      const ue = this.getUEditor(textarea);
      if (ue && typeof ue.getContent === 'function' && normalizeText(ue.getContent())) {
        try {
          ue.setContent('');
          if (typeof ue.sync === 'function') ue.sync();
          changed = true;
        } catch {
          // ignore
        }
      }

      const frame = el.querySelector(
        '.eidtDiv iframe, .edui-editor iframe, .filling_answer iframe'
      );
      if (frame?.contentDocument?.body) {
        const body = frame.contentDocument.body;
        if (normalizeText(body.innerText || body.textContent || '')) {
          body.innerHTML = '';
          changed = true;
        }
      }

      if (textarea && normalizeText(textarea.value || '')) {
        textarea.focus();
        setNativeValue(textarea, '');
        dispatchInputChange(textarea, '');
        changed = true;
      }

      const editable = el.querySelector(
        '.eidtDiv [contenteditable="true"], .filling_answer [contenteditable="true"]'
      );
      if (editable && normalizeText(editable.innerText || editable.textContent || '')) {
        editable.innerHTML = '';
        dispatchInputChange(editable, '');
        changed = true;
      }

      return changed;
    }

    /** 找填空/简答对应的 saveQuestion 保存按钮（与 fillBlanks 同一套定位逻辑） */
    findSaveButton(el, blank) {
      const C = CONFIG.cx;
      return (
        (blank && blank.closest('.textDIV')?.querySelector(C.selectors.save)) ||
        (blank && blank.closest('.textDIV')?.parentElement?.querySelector(C.selectors.save)) ||
        (blank &&
          blank.closest('.textDIV')?.parentElement?.parentElement?.querySelector(C.selectors.save)) ||
        (blank && blank.parentElement?.querySelector(C.selectors.save)) ||
        el.querySelector(C.selectors.save)
      );
    }

    /** 重置答题卡 / 题号导航里的「已答」标记 */
    resetAnswerSheetMarkers() {
      const SHEET_SELECTOR = [
        '[class*="answerSheet"]',
        '[class*="answer-sheet"]',
        '[class*="answerCard"]',
        '[class*="answer-card"]',
        '[class*="questionNav"]',
        '[class*="question-nav"]',
        '[class*="questionList"]',
        '[class*="question-list"]',
        '#answerSheet',
        '#answerCard',
        '.tikubg',
      ].join(',');
      const STATE_CLASS =
        /(?:^|[\s_-])(?:check_answer|check_answer_dx|answered|done|finish|finished|hasAnswer|yida|answerDone)(?:$|[\s_-])/i;
      let count = 0;

      for (const doc of collectDocuments()) {
        let boxes = [];
        try {
          boxes = [...doc.querySelectorAll(SHEET_SELECTOR)];
        } catch {
          continue;
        }
        for (const box of boxes) {
          const nodes = [box, ...box.querySelectorAll('*')];
          for (const node of nodes) {
            const cls = String(
              (node.className && node.className.baseVal) || node.className || ''
            );
            if (cls && STATE_CLASS.test(cls)) {
              const tokens = cls.split(/\s+/).filter((t) => STATE_CLASS.test(t));
              if (tokens.length) {
                node.classList.remove(...tokens);
                count += 1;
              }
            }
            if (node.hasAttribute?.('data-answered')) {
              node.setAttribute('data-answered', '0');
              count += 1;
            }
            const status = node.getAttribute?.('data-status') || '';
            if (/answered|done|filled|finish/i.test(status)) {
              node.setAttribute('data-status', '');
              count += 1;
            }
            if (!node.children?.length && normalizeText(node.textContent) === '已答') {
              node.textContent = '未答';
              count += 1;
            }
          }
        }
      }
      return count;
    }

    // ---------------- 采集与截图 ----------------

    /**
     * 流水线主流程：
     *   发第 N 组 → DeepSeek 思考期间顺手截第 N+1 组 → 收到第 N 组答案
     *   → 立刻回填 → 发第 N+1 组……不再攒齐所有组后一起等。
     */
    async runTask() {
      if (typeof html2canvas !== 'function') {
        throw new Error('html2canvas 未加载，请检查 @require 的 CDN 是否可访问');
      }

      // SPA 切章节不刷新页面：每轮开始都重新解密新章节的字体
      this.fontDone = false;
      this.decryptFailed = false;
      this.dumpedDegenerateDom = false;

      this.panel.setStatus('正在查找题目...', 'busy');
      const questions = await this.collectQuestions();
      if (!questions.length) {
        throw new Error(
          '未找到题目。请确认当前是作业/考试答题页（不是作业列表），' +
            '并检查 CONFIG.cx.questionSelector'
        );
      }

      // 断点续传：已作答的题不再发问；不支持的题型直接标记（省 DeepSeek 额度）
      const answeredQuestions = [];
      const unsupportedQuestions = [];
      const todo = [];
      for (const q of questions) {
        if (q.kind === 'unsupported') {
          unsupportedQuestions.push(q);
          continue;
        }
        if (CONFIG.cx.resume.enabled && this.isQuestionFilled(q)) {
          answeredQuestions.push(q);
          continue;
        }
        todo.push(q);
      }
      if (answeredQuestions.length) {
        console.info('[CXAI] 断点续传：跳过已作答', answeredQuestions.length, '题');
      }
      if (unsupportedQuestions.length) {
        console.info('[CXAI] 跳过不支持题型', unsupportedQuestions.length, '道');
      }

      this.sessionTaskId = uid('cx');
      this.currentGroups = [];
      this.allResults = [];
      this.totals = { filled: 0, failed: 0, failedIds: [] };
      this.capturePromises.clear();
      this.panel.setResults(null);

      // 跳过的题直接写进结果列表，一眼看到哪些没发问
      for (const q of answeredQuestions) {
        this.allResults.push({
          id: q.id,
          ok: true,
          skipped: true,
          reason: '已有答案，跳过',
        });
      }
      for (const q of unsupportedQuestions) {
        this.allResults.push({
          id: q.id,
          ok: false,
          skipped: true,
          reason: q.note || '题型不支持，请手动作答',
        });
      }
      if (this.allResults.length) {
        this.panel.setResults(this.allResults, (id) => this.focusQuestion(id));
      }

      if (!todo.length) {
        this.panel.setProgress(1, 1, '无需作答');
        this.panel.setStatus(
          `全部题目都已作答或不受支持（跳过 ${answeredQuestions.length + unsupportedQuestions.length} 题），无需发送。`,
          'ok'
        );
        this.finishTask();
        return;
      }

      const groupSize = Math.max(1, Number(CONFIG.cx.groupSize) || 5);
      const groupPlans = [];
      for (let offset = 0; offset < todo.length; offset += groupSize) {
        groupPlans.push(todo.slice(offset, offset + groupSize));
      }
      const totalGroups = groupPlans.length;

      try {
        for (let i = 0; i < totalGroups; i += 1) {
          if (this.aborted) throw this.abortError();

          const groupQuestions = groupPlans[i];
          const imageTotal = groupQuestions.filter((q) => q.useImage).length;
          const textTotal = groupQuestions.length - imageTotal;

          this.panel.setProgress(i + 1, totalGroups, '整理题目');
          this.panel.setStatus(
            `正在处理第 ${i + 1}/${totalGroups} 组（题号 ${groupQuestions[0].id}-${
              groupQuestions[groupQuestions.length - 1].id
            }：文字 ${textTotal} 题、图片 ${imageTotal} 题）...`,
            'busy'
          );

          // 若上一组等待期间已预取好本组截图，这里直接用
          const captures = await this.captureGroup(groupQuestions, i);
          const texts = [];
          const images = [];
          const imageKeys = [];
          const groupId = `${this.sessionTaskId}_g${i + 1}`;

          for (const question of groupQuestions) {
            // 纯文本题直接发文字：更快更准，也省掉一次截图和一次视觉推理
            if (!question.useImage) {
              texts.push({
                id: question.id,
                type: question.qtype,
                text: question.fullText,
                options: question.optionLines,
                blankCount: question.blankCount,
              });
              continue;
            }
            const dataUrl = captures.get(question.id);
            if (!dataUrl) throw new Error(`第 ${question.id} 题截图失败`);
            const imageKey = KEYS.image(groupId, images.length + 1);
            const saved = await Bridge.set(imageKey, dataUrl);
            if (!saved) throw new Error(`第 ${question.id} 题截图写入失败（可能图片过大）`);
            imageKeys.push(imageKey);
            images.push({ key: imageKey, questionId: question.id });
          }

          const group = {
            groupId,
            images,
            texts,
            questionIds: groupQuestions.map((q) => q.id),
            questions: groupQuestions.map((q) => ({
              id: q.id,
              type: q.qtype,
              text: q.text,
              kind: q.kind,
              useImage: q.useImage,
            })),
          };
          this.currentGroups.push(group);

          // 单组任务：右侧答完这一组立即回传，不等其他组
          const taskId = uid('cx');
          this.currentTaskId = taskId;
          this.pendingTaskId = taskId;
          this.pendingGroup = group;
          const task = {
            schema: 2,
            taskId,
            status: 'pending',
            createdAt: Date.now(),
            groupIndex: i + 1,
            groupCount: totalGroups,
            pageTitle: document.title,
            pageUrl: location.href,
            groups: [group],
          };
          if (!(await Bridge.set(KEYS.task, task))) {
            throw new Error('任务写入 GM 存储失败');
          }

          this.panel.setProgress(i + 1, totalGroups, '等待回答');
          this.panel.setStatus(
            `第 ${i + 1}/${totalGroups} 组已发送（${images.length} 图 + ${texts.length} 文字题），` +
              '回答回来立即填写；DeepSeek 思考期间左侧同步截取下一组...',
            'busy'
          );

          // 预取下一组截图，与 DeepSeek 思考并行
          if (i + 1 < totalGroups) {
            this.prefetchCapture(groupPlans[i + 1], i + 1);
          }

          // 等本组答案（onResult 收到后回填并 resolve）
          await this.waitForGroupResult(taskId, i + 1, totalGroups);

          // 本组已回填，清理它的图片，腾出 GM 存储空间
          for (const key of imageKeys) await Bridge.del(key);
          this.pendingTaskId = null;
          this.pendingGroup = null;
        }

        const { filled, failed, failedIds } = this.totals;
        const skippedNote = answeredQuestions.length
          ? `，断点续传跳过 ${answeredQuestions.length} 题`
          : '';
        this.panel.setProgress(totalGroups, totalGroups, '全部完成');
        this.panel.setStatus(
          `全部完成：成功 ${filled} 题，未填 ${failed} 题` +
            (failedIds.length ? `（题号：${failedIds.join('、')}）` : '') +
            skippedNote +
            '。' +
            (failed ? '未填的题答案已列在下方，可照着人工填。' : '请人工核对后提交。'),
          failed ? 'error' : 'ok'
        );
        this.finishTask();
      } catch (err) {
        await this.cleanupTaskImages();
        if (err && err.aborted) {
          try {
            const latest = await Bridge.get(KEYS.task, null);
            if (
              latest &&
              (latest.taskId === this.pendingTaskId || latest.taskId === this.currentTaskId) &&
              latest.status !== 'answered'
            ) {
              await Bridge.set(KEYS.task, {
                ...latest,
                status: 'failed',
                aborted: true,
                error: '用户手动停止',
              });
            }
          } catch {
            // ignore
          }
        }
        throw err;
      }
    }

    /** 当前组的截图：有预取结果就用，没有就现截 */
    async captureGroup(groupQuestions, groupIndex) {
      const pending = this.capturePromises.get(groupIndex);
      if (pending) {
        this.capturePromises.delete(groupIndex);
        const prefetched = await pending;
        if (prefetched) return prefetched;
      }
      return this.captureGroupNow(groupQuestions);
    }

    /** 预取下一组截图：与 DeepSeek 思考当前组并行执行 */
    prefetchCapture(groupQuestions, groupIndex) {
      if (this.capturePromises.has(groupIndex)) return;
      const promise = this.captureGroupNow(groupQuestions).catch((err) => {
        console.warn('[CXAI] 预取截图失败（会在发送时重试）:', err);
        return null;
      });
      this.capturePromises.set(groupIndex, promise);
    }

    async captureGroupNow(groupQuestions) {
      const captures = new Map();
      for (const question of groupQuestions) {
        if (this.aborted) throw this.abortError();
        if (!question.useImage) continue;
        const dataUrl = await this.captureQuestion(question);
        captures.set(question.id, dataUrl);
      }

      const thumbs = [...captures.entries()].map(([id, src]) => ({
        label: `第 ${id} 题`,
        src,
      }));
      if (thumbs.length) this.panel.setThumbnails(thumbs);
      return captures;
    }

    /** 等待某一组的答案；onResult 回填完成后 resolve */
    waitForGroupResult(taskId, groupIndex, groupCount) {
      return new Promise((resolve, reject) => {
        this.pendingStartedAt = Date.now();
        this.pendingResolve = resolve;
        this.pendingReject = reject;

        // 结果在注册等待前就已到达：直接交给 onResult 处理
        if (this.earlyResult && this.earlyResult.taskId === taskId) {
          const early = this.earlyResult;
          this.earlyResult = null;
          Promise.resolve().then(() => this.onResult(early));
          return;
        }

        const cleanup = () => {
          if (this.pendingTimer) {
            clearInterval(this.pendingTimer);
            this.pendingTimer = null;
          }
          this.pendingResolve = null;
          this.pendingReject = null;
        };

        const fail = (err) => {
          cleanup();
          reject(err);
        };
        this.pendingFail = fail;

        this.pendingTimer = setInterval(() => {
          if (this.aborted) {
            fail(this.abortError());
            return;
          }
          if (Date.now() - this.pendingStartedAt > CONFIG.bridge.taskTimeoutMs) {
            fail(
              new Error(
                `第 ${groupIndex}/${groupCount} 组等待答案超时，请确认 DeepSeek 标签页已打开并保持登录`
              )
            );
          }
        }, 1000);
      });
    }

    abortError() {
      const err = new Error('已手动停止');
      err.aborted = true;
      return err;
    }

    finishTask() {
      if (this.pendingTimer) {
        clearInterval(this.pendingTimer);
        this.pendingTimer = null;
      }
      this.pendingResolve = null;
      this.pendingReject = null;
      this.pendingFail = null;
      this.earlyResult = null;
      this.busy = false;
      this.panel.setBusy(false);
    }

    /**
     * 解密 font-cxsecret 私有字体。
     * 成功后页面显示的就是真字，riskySelector 也不再命中，题目自动走「发文本」。
     * 任何一步失败都保持原状，让题目退回截图，不影响后续答题。
     */
    async ensureFontDecrypted() {
      const F = CONFIG.cx.font;
      if (!F.enabled) return;
      // 注意：这里不能有“只跑一次”的开关——SPA 切章节不刷新页面，
      // 新章节的题目带着新的 .font-cxsecret 进来，必须每次重新解密。
      // 同字体的字形映射已按字体文件缓存，重复调用只解新字，开销很小。

      const byDoc = new Map();
      for (const doc of collectDocuments()) {
        let els = [];
        try {
          els = [...doc.querySelectorAll(`.${F.marker}`)];
        } catch {
          els = [];
        }
        if (els.length) byDoc.set(doc, els);
      }

      if (!byDoc.size) {
        return;
      }

      this.panel.setStatus('检测到字体加密，正在解密题目文字...', 'busy');

      let table;
      try {
        table = await FontDecrypt.loadTable(F.refTableUrl, F.timeoutMs);
      } catch (err) {
        console.warn('[CXAI] 字体特征表加载失败，加密题目改用截图:', err);
        this.decryptFailed = true;
        this.panel.setStatus('字体特征表加载失败，加密题目将改用截图识别。', 'error');
        return;
      }

      let decrypted = 0;

      for (const [doc, els] of byDoc) {
        // 乱码在 .after 里；没有 .after 就说明整个元素都是乱码
        const targets = els.map((el) => el.querySelector('.after') || el);

        const chars = [
          ...new Set(targets.map((t) => t.textContent || '').join('').split('')),
        ].slice(0, F.maxChars);

        if (!chars.length) continue;

        const source = FontDecrypt.extractFontSource(doc, F.marker);
        if (!source) {
          console.warn('[CXAI] 没找到 font-cxsecret 的字体定义，跳过解密');
          continue;
        }

        try {
          const { map, details } = await FontDecrypt.crack(source, chars, table, (done, all) => {
            this.panel.setStatus(`字体解密中 ${done}/${all}...`, 'busy');
          });

          // 只解密 .after，保留 .before 的原始字符（通常被 display:none 隐藏）
          for (const target of targets) FontDecrypt.decryptNodes(target, map);

          // 关键：必须摘掉私有字体，否则解出来的真字会被这个字体再渲染成别的字
          for (const el of els) {
            el.classList.remove(F.marker);
            try {
              el.querySelectorAll('*').forEach((node) => {
                node.classList.remove(F.marker);
                if (node.style) node.style.fontFamily = 'inherit';
              });
              if (el.style) el.style.fontFamily = 'inherit';
            } catch {
              // ignore
            }
          }

          const lowMargin = details.filter((d) => d.margin < 0.3);
          if (lowMargin.length) {
            console.warn(
              `[CXAI] 有 ${lowMargin.length} 个字解密置信度偏低，可能是错字:`,
              lowMargin.slice(0, 10)
            );
          }
          decrypted += details.length;
        } catch (err) {
          console.warn('[CXAI] 字体解密失败，该部分题目改用截图:', err);
        }
      }

      if (decrypted) {
        this.panel.setStatus(`字体解密完成，共还原 ${decrypted} 个字符。`, 'ok');
        // 清页面上残留的加密字体规则，避免真字被二次渲染
        injectStyle(`.${F.marker}, .${F.marker} * { font-family: inherit !important; }`);
      }
    }

    async collectQuestions() {
      const C = CONFIG.cx;

      // 清掉上次的标记，避免页面局部刷新后反查到旧节点
      for (const doc of collectDocuments()) {
        try {
          doc.querySelectorAll('[data-cxai-qid]').forEach((el) =>
            el.removeAttribute('data-cxai-qid')
          );
        } catch {
          // ignore
        }
      }

      const blocks = [];
      for (const doc of collectDocuments()) {
        let nodes = [];
        try {
          nodes = [...doc.querySelectorAll(C.questionSelector)];
        } catch (err) {
          throw new Error(`题目选择器无效：${err.message}`);
        }
        for (const node of nodes) {
          if (!this.isLikelyQuestion(node)) continue;
          blocks.push({ doc, el: node });
        }
      }

      // 同一道题可能被多个选择器命中，去重（含跨文档嵌套）
      const deduped = blocks.filter(
        (item) => !blocks.some((other) => other !== item && other.el.contains(item.el))
      );

      // 先解字体再读文字，否则拿到的是乱码
      await this.ensureFontDecrypted();

      const seenDocs = new Map();
      const entries = [];
      this.entries.clear();

      deduped.forEach((item, index) => {
        const id = index + 1;
        item.el.setAttribute('data-cxai-qid', String(id));

        const entry = this.describeQuestion(item.el, item.doc);
        entry.id = id;

        // 记录文档，方便回填时重新定位
        if (!seenDocs.has(item.doc)) seenDocs.set(item.doc, true);
        entry.doc = item.doc;

        this.entries.set(id, entry);
        entries.push(entry);
      });

      console.info(
        '[CXAI] 识别到题目',
        entries.length,
        entries
          .map(
            (e) =>
              `#${e.id} ${e.qtype}/${e.kind} 选项${e.optionCount}${
                e.useImage ? `[图:${e.imageReason}]` : '[文]'
              }`
          )
          .join(' ')
      );
      return entries;
    }

    /** 过滤题号导航、答题卡里的假题目 */
    isLikelyQuestion(block) {
      const C = CONFIG.cx;
      if (!isVisible(block)) return false;

      const rect = block.getBoundingClientRect();
      if (rect.width < C.minQuestionWidth) return false;
      if (rect.height < C.minQuestionHeight) return false;

      try {
        if (block.closest(C.excludeSelector)) return false;
      } catch {
        // ignore
      }

      // 内部还包含多个候选 → 是列表外层容器，交给内层
      try {
        if (block.querySelectorAll(C.questionSelector).length >= 2) return false;
      } catch {
        // ignore
      }

      const text = normalizeText(block.innerText);
      if (!text) return false;
      if (/^(?:题目|第)?\s*\d{1,3}\s*题?$/.test(text)) return false;
      if (text.length < C.minQuestionTextLength) return false;

      return true;
    }

    /**
     * 判断题目里是否有“必须看图”的内容，返回原因（空串 = 纯文本可直发）。
     * img/svg/canvas/video 按渲染尺寸过滤：小于 minMediaSize 的视为
     * 图标装饰（学习通题块里到处是 SVG 小图标），不触发截图。
     */
    detectRiskyContent(el, T) {
      try {
        if (T.riskySelector && el.querySelector(T.riskySelector)) return '字体加密/公式';
      } catch {
        // 选择器无效忽略
      }

      try {
        const media = [...el.querySelectorAll(T.mediaSelector || 'img, svg, canvas')];
        const hit = media.find((node) => {
          let rect;
          try {
            rect = node.getBoundingClientRect();
          } catch {
            return false;
          }
          const size = Math.max(rect.width || 0, rect.height || 0);
          if (size < (Number(T.minMediaSize) || 32)) return false;
          const cls = String(
            (node.className && node.className.baseVal) || node.className || ''
          );
          if (/icon|ico[-_]|logo|avatar|emoji|badge|arrow|close/i.test(cls)) return false;
          return true;
        });
        if (hit) return '含较大图片';
      } catch {
        // ignore
      }

      return '';
    }

    /** 读取题型、题干、选项、填空/编辑器的完整描述 */
    describeQuestion(el, doc) {
      const C = CONFIG.cx;
      const T = C.transport;
      const declared = this.readDeclaredType(el);

      const options = this.readOptions(el);
      const blanks = this.getBlankFields(el);
      const editorFrame = el.querySelector('.eidtDiv iframe, .edui-editor iframe, .eidtDiv');
      const editorTextarea = el.querySelector('.eidtDiv textarea');

      let qtype = declared;
      let kind = 'unsupported';

      if (!qtype) {
        // 没有隐藏域时按 DOM 兜底判断
        if (blanks.length) qtype = 'fill';
        else if (options.length >= 2) qtype = 'single';
        else if (editorFrame || editorTextarea) qtype = 'subjective';
        else qtype = 'single';
      }

      if (qtype === 'single' || qtype === 'multiple' || qtype === 'judge') {
        kind = options.length ? 'choice' : 'unsupported';
      } else if (qtype === 'fill') {
        if (blanks.length) kind = 'fill';
        else if (editorFrame || editorTextarea) kind = 'subjective';
        else kind = 'unsupported';
      } else if (qtype === 'subjective') {
        kind = editorFrame || editorTextarea ? 'subjective' : blanks.length ? 'fill' : 'unsupported';
      } else {
        // 连线 / 选词 / 阅读等特殊结构，脚本不猜
        kind = 'unsupported';
      }

      // 判断题选项只有 对/错，字母可能缺失；qtype=judge 时按选项文本判定
      // 已经在 fillChoice 里处理，这里不再改 kind。

      const stemEl = this.findFirst(el, C.selectors.stem);
      const stemSource = stemEl && normalizeText(stemEl.innerText) ? stemEl : el;
      const fullText = normalizeText(stemSource.innerText)
        .replace(/^\s*\d+\s*[\.、．]\s*/, '')
        .replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '')
        .trim()
        .slice(0, T.maxTextLength);

      const isChoiceType =
        qtype === 'single' || qtype === 'multiple' || qtype === 'judge';

      // 退化：选项只读出字母（"A"/"B"），没有实际内容。
      // 常见于内容在伪元素或独立节点里的改版。
      const degenerate =
        options.length > 0 &&
        options.every((o) => {
          const t = normalizeText(o.text);
          return !t || t.toUpperCase() === o.letter;
        });

      // 退化或没找到元素时，从题目纯文本按 "A." 切行补内容，
      // 至少让模型看到真实选项（元素还在的话仍按字母点击）
      const scannedOptions = !options.length || degenerate ? this.scanOptionLines(el) : '';
      const optionLines =
        options.length && !degenerate
          ? options.map((o) => `${o.letter}. ${o.text}`).join('\n')
          : scannedOptions;
      const hasOptions = options.length > 0 || !!scannedOptions;

      // 选项元素存在但文字读不出来（图片选项等）也算不可读；
      // 但文本扫描兜底拿到了内容就不算不可读
      const optionsReadable =
        (!options.length || options.every((o) => normalizeText(o.text))) || !!scannedOptions;

      // 选择题没有选项、或选项内容彻底读不到：必须截图
      const optionMissing = isChoiceType && !hasOptions;
      const optionContentMissing =
        isChoiceType && options.length > 0 && degenerate && !scannedOptions;

      // 什么时候必须截图：有图片/公式/字体加密，或文字太长，
      // 或选择题读不到选项，或选项文字是空的。
      // riskyReason 非空即命中，同时把原因记下来方便排查
      const riskyReason = this.detectRiskyContent(el, T);

      let useImage;
      let imageReason = '';
      if (T.mode === 'image') {
        useImage = true;
        imageReason = '强制截图模式';
      } else if (T.mode === 'text') {
        useImage = false;
      } else if (riskyReason) {
        useImage = true;
        imageReason = riskyReason;
      } else if (fullText.length >= T.maxTextLength) {
        useImage = true;
        imageReason = '文字过长';
      } else if (optionMissing) {
        useImage = true;
        imageReason = '未读到选项';
      } else if (optionContentMissing) {
        useImage = true;
        imageReason = '选项内容读不到';
      } else if (!optionsReadable) {
        useImage = true;
        imageReason = '选项无文字';
      } else {
        useImage = false;
      }

      // 有选项文本但没有可点击的选项元素 → 只能截图 + 人工填
      if (isChoiceType && !options.length) kind = 'unsupported';

      let note = '';
      if (kind === 'unsupported' && !isChoiceType) note = '题型不受支持';
      else if (isChoiceType && !options.length && hasOptions) {
        note = '只读到选项文字，未定位到选项元素';
      } else if (isChoiceType && !hasOptions) note = '未读到选项';
      else if (optionContentMissing) note = '选项内容读不到，已改用截图';

      // 稳定标识：暂存/翻页后学习通会重渲染题目区，DOM 节点会换，但
      // 原生题号、页面明文题号和题干文本不变——回填失败时靠它们重新定位
      // 新节点。注意：重载后的新 DOM 字体加密会恢复（题干又变乱码），
      // 所以明文题号（<i> 里的数字）是比题干更可靠的锚点。
      const stemKey = fullText.slice(0, 60);
      const nativeId = this.extractNativeId(el);
      const number = this.extractQuestionNumber(el);

      return {
        el,
        doc,
        qtype,
        kind,
        text: fullText.slice(0, 400),
        fullText,
        stemKey,
        nativeId,
        number,
        optionLines,
        optionCount: options.length,
        blankCount: blanks.length,
        risky: riskyReason,
        imageReason,
        useImage,
        note,
      };
    }

    /**
     * 提取页面明文题号（题干前的 <i> 数字元素）。
     * 数字通常不在学习通的加密字体映射里，重载后仍是明文，
     * 是重定位最可靠的锚点之一。
     */
    extractQuestionNumber(el) {
      try {
        for (const i of el.querySelectorAll('i')) {
          const m = normalizeText(i.textContent || '').match(/^(\d{1,3})$/);
          if (m) return parseInt(m[1], 10);
        }
      } catch {
        // ignore
      }
      return 0;
    }

    /** 提取学习通原生题号（重渲染后不变，重定位的最强依据） */
    extractNativeId(el) {
      try {
        const candidates = [
          el.querySelector('input.singleQuesId'),
          el.querySelector('[name="singleQuesId"]'),
          el.querySelector('input[name="questionId"]'),
          el.querySelector('[name="questionId"]'),
        ];
        for (const input of candidates) {
          const value = String(input?.value || '').trim();
          if (value) return value;
        }
        const idAttr = String(el.getAttribute('id') || '').trim();
        if (/^\d{5,}$/.test(idAttr)) return idAttr; // questionLi 常直接用数字 id
      } catch {
        // ignore
      }
      return '';
    }

    findFirst(root, selector) {
      try {
        const nodes = [...root.querySelectorAll(selector)].filter(isVisible);
        return nodes[0] || null;
      } catch {
        return null;
      }
    }

    readDeclaredType(el) {
      const C = CONFIG.cx;
      let inputs = [];
      try {
        inputs = [...el.querySelectorAll(C.selectors.typeInput)];
      } catch {
        inputs = [];
      }

      for (const input of inputs) {
        const raw = String(input.value ?? '').trim();
        if (!raw) continue;

        const num = Number.parseInt(raw.replace(/[^\d-]/g, ''), 10);
        if (Number.isFinite(num) && CX_TYPE_MAP[num]) return CX_TYPE_MAP[num];

        const key = raw.toLowerCase();
        if (/单选|single/.test(key)) return 'single';
        if (/多选|multiple/.test(key)) return 'multiple';
        if (/判断|judge/.test(key)) return 'judge';
        if (/填空|fill/.test(key)) return 'fill';
        if (/简答|论述|名词|问答|subjective|essay/.test(key)) return 'subjective';
      }
      return null;
    }

    /**
     * 取 element 所在文档 window 上的 UEditor 实例。
     * 新版学习通的题目在嵌套 iframe 里，UEditor 挂在该 iframe 自己的 window.UE，
     * 顶层 PAGE_WINDOW.UE 取不到（旧版页面 UE 在顶层，仍可兜底）。
     * 通过 UE.instants 的 ue.key === textarea id 匹配，避免对普通 textarea 调用
     * UE.getEditor 误建编辑器。
     */
    getUEditor(el) {
      if (!el || !el.id) return null;

      const candidateUEs = [];
      const seenDocs = new Set();
      const seenUEs = new Set();
      const addUE = (UE) => {
        if (UE && typeof UE === 'object' && !seenUEs.has(UE)) {
          seenUEs.add(UE);
          candidateUEs.push(UE);
        }
      };
      // 从页面主世界（unsafeWindow）和元素所在文档出发，递归所有 iframe 的
      // window 收集 UE。脚本沙箱里 el.ownerDocument.defaultView 是沙箱自己的
      // window、拿不到页面脚本挂的 UE；工作 iframe 的 UE 只有从主世界窗口树
      // 才能取到。
      const collectFromDoc = (doc, depth) => {
        if (!doc || seenDocs.has(doc) || depth > 4) return;
        seenDocs.add(doc);
        let frames = [];
        try {
          frames = [...doc.querySelectorAll('iframe, frame')];
        } catch {
          return;
        }
        for (const frame of frames) {
          let win = null;
          try {
            win = frame.contentWindow;
          } catch {
            win = null;
          }
          if (!win) continue;
          try {
            addUE(win.UE);
          } catch {
            // ignore
          }
          let childDoc = null;
          try {
            childDoc = win.document;
          } catch {
            childDoc = null;
          }
          if (childDoc) collectFromDoc(childDoc, depth + 1);
        }
      };
      try {
        addUE(PAGE_WINDOW?.UE);
        if (PAGE_WINDOW?.document) collectFromDoc(PAGE_WINDOW.document, 0);
      } catch {
        // ignore
      }
      try {
        addUE(el.ownerDocument?.defaultView?.UE);
        if (el.ownerDocument) collectFromDoc(el.ownerDocument, 0);
      } catch {
        // ignore
      }

      for (const UE of candidateUEs) {
        try {
          const instants = UE.instants || {};
          for (const key of Object.keys(instants)) {
            const ue = instants[key];
            if (ue && ue.key === el.id && typeof ue.setContent === 'function') return ue;
          }
          // 某些版本直接以 textarea id 作为 instants 的键
          const direct = instants[el.id];
          if (direct && typeof direct.setContent === 'function') return direct;
        } catch {
          // ignore
        }
      }

      // 兜底：确实位于 UEditor 容器旁时才按 id 取已知实例
      let holder = null;
      try {
        holder = el.closest('.textDIV, .edui-editor, .eidtDiv, .filling_answer');
      } catch {
        holder = null;
      }
      if (!holder || !holder.querySelector?.('.edui-editor')) return null;
      for (const UE of candidateUEs) {
        try {
          if (typeof UE.getEditor === 'function') {
            const ue = UE.getEditor(el.id);
            if (ue && typeof ue.setContent === 'function') return ue;
          }
        } catch {
          // ignore
        }
      }
      return null;
    }

    /**
     * 收集一道题的填空输入框。
     * 新版填空题每个空都是 UEditor 富文本空：真正的 textarea(answerEditor*)
     * 被 display:none 隐藏，提交值靠编辑器 sync 回 textarea。因此不能再用
     * isVisible 直接过滤隐藏 textarea，否则 blanks 为 0、填空题会被误判成简答题。
     */
    getBlankFields(el) {
      const C = CONFIG.cx;
      const raw = deepQueryAll(el, C.selectors.blank);
      return raw.filter((b) => {
        if (isVisible(b)) return true;
        const holder = b.closest('.blankItemDiv, .blankItemInp, .textDIV');
        if (!holder) return false;
        return (
          isVisible(holder) ||
          isVisible(b.closest('.blankItemDiv, .blankItemInp')) ||
          !!this.getUEditor(b)
        );
      });
    }

    /** 读取单个填空当前内容：UEditor 内容优先，textarea 值兜底 */
    readBlankField(blank) {
      const ue = this.getUEditor(blank);
      if (ue) {
        try {
          const html = typeof ue.getContent === 'function' ? ue.getContent() : '';
          if (html) {
            const div = (blank.ownerDocument || document).createElement('div');
            div.innerHTML = html;
            const text = normalizeText(div.textContent || div.innerText || '');
            if (text) return text;
          }
        } catch {
          // ignore
        }
      }
      return normalizeText(blank?.value ?? '');
    }

    /** 读取选项：字母优先取 .num_option，缺失时按顺序生成 A/B/C… */
    readOptions(el) {
      const C = CONFIG.cx;
      const collect = (selector) => {
        try {
          return deepQueryAll(el, selector).filter(isVisible);
        } catch {
          return [];
        }
      };

      // 第一层：学习通常规结构 + OCS 章节测验结构（label.before 是字母、
      // label.after 才是内容，只用 .answerBg 一族会只读到字母芯片）
      let nodes = collect(C.selectors.option);

      // 第二层：按单选/多选框定位（不少改版只剩 input + label，没有 .answerBg）
      if (!nodes.length) {
        const inputs = collect('input[type="radio"], input[type="checkbox"]');
        if (inputs.length >= 2) {
          nodes = inputs.map((input) => {
            const label = input.closest('label');
            if (label) return label;
            // 往上找最近的、能装下选项文字的容器
            let node = input.parentElement;
            for (let i = 0; i < 4 && node; i += 1) {
              if (normalizeText(node.textContent).length >= 2) break;
              node = node.parentElement;
            }
            return node || input;
          });
        }
      }

      // 第三层：任何 ul 下的 li 列表（老版/章节测验）
      if (!nodes.length) {
        for (const ul of collect('ul')) {
          const items = [...ul.children].filter(
            (li) => isVisible(li) && normalizeText(li.textContent)
          );
          if (items.length >= 2 && items.length <= 10) {
            nodes = items;
            break;
          }
        }
      }

      // 只保留最外层选项节点，避免 .answerBg 和内部 .answer_p 重复
      nodes = removeNestedElements(nodes);

      const build = (node, index) => {
        const letterEl = node.querySelector(C.selectors.optionLetter);
        const elLetter = normalizeText(letterEl?.textContent || '')
          .replace(/[^A-Za-z]/g, '')
          .toUpperCase();

        const strip = (raw) => {
          let t = normalizeText(raw);
          let l = elLetter;
          if (!/^[A-Z]$/.test(l)) {
            const matched = t.match(/^([A-Za-z])\s*[\.．、:：)）]/);
            l = matched ? matched[1].toUpperCase() : String.fromCharCode(65 + index);
          }
          // 去掉与选项字母重复的前缀（"A.文本" / "A 文本" / "A80" / "A对"）。
          // 要求字母后面紧跟分隔符、空白、数字或中文，避免把 "Apple" 削成
          // "pple"，也避免把 "A/B 测试" 削成 "/B 测试"。
          t = t
            .replace(
              new RegExp(
                `^${l}(?=[\\.．、:：,)）\\s0-9\\u4e00-\\u9fa5])[\\s\\.．、:：,)）]*`,
                'i'
              ),
              ''
            )
            .trim();
          return { letter: l, text: t };
        };

        // 文本候选按优先级取第一个“非退化”的：
        // 1) 专用文字节点（.fl / .after / .answer_p，OCS 也是只读这些）
        // 2) 都退化时，读整节点全量文本——先克隆剔除字母芯片，
        //    避免 num_option + ans-icon 拼出 "AA内容"
        const textCandidates = [];
        for (const selector of C.selectors.optionText.split(',')) {
          const found = node.querySelector(selector.trim());
          if (found) textCandidates.push(found.textContent || '');
        }

        for (const raw of textCandidates) {
          const r = strip(raw);
          if (r.text && r.text.toUpperCase() !== r.letter) {
            return { el: node, letter: r.letter, text: r.text };
          }
        }

        let fullText = node.textContent || '';
        try {
          const clone = node.cloneNode(true);
          const chipRe = /num_option|ans-option|ans_icon|num_letter/i;
          clone.querySelectorAll('*').forEach((child) => {
            if (child.querySelector('*')) return; // 只处理叶子
            const t = normalizeText(child.textContent);
            const cls = String(
              (child.className && child.className.baseVal) || child.className || ''
            );
            const isChip =
              chipRe.test(cls) || (elLetter && t.toUpperCase() === elLetter);
            if (isChip && t.length <= 2) child.remove();
          });
          fullText = clone.textContent || '';
        } catch {
          fullText = node.textContent || '';
        }

        const fallback = strip(fullText);
        return { el: node, letter: fallback.letter, text: fallback.text };
      };

      let options = nodes.map(build);
      const isDegenerate = (o) => !o.text || o.text.toUpperCase() === o.letter;

      // 升级 1：退化时按字母芯片向上找“最近的、只含这一个芯片且还有
      // 额外文字”的祖先行，把整行当选项（行结构：芯片 + 内容并列）
      if (options.length && options.every(isDegenerate)) {
        const rows = options.map((o) => {
          let node = o.el;
          while (node && node !== el) {
            node = node.parentElement;
            if (!node) break;
            let chips = [];
            try {
              chips = deepQueryAll(node, '.num_option, .ans-option, [class*="num_option"]');
            } catch {
              chips = [];
            }
            if (normalizeText(node.textContent).length > 2 && chips.length === 1) {
              return node;
            }
          }
          return null;
        });

        // 护栏：行必须互不相同（四个芯片的公共父级会全部指向同一个容器）
        const distinct =
          rows.every(Boolean) && new Set(rows).size === rows.length;
        if (distinct) {
          const upgraded = options.map((o, index) => {
            const next = build(rows[index], index);
            return next.text.length > o.text.length ? { ...next, el: rows[index] } : o;
          });
          if (upgraded.some((o) => !isDegenerate(o))) options = upgraded;
        }
      }

      // 升级 2：还不行就找可点击容器（onclick / label / li）重读
      if (options.length && options.every(isDegenerate)) {
        const wrappers = options.map((o) => {
          const byOnclick = o.el.closest('[onclick]');
          if (byOnclick && byOnclick !== o.el) return byOnclick;
          const byWrap = o.el.closest('label, li');
          if (byWrap && byWrap !== o.el) return byWrap;
          return null;
        });

        // 关键护栏：容器必须互不相同。四个字母芯片的公共父级是同一个
        // .stem_answer，全指向它会让四个选项拿到同一坨文本（"A. B C D"）
        const distinct =
          wrappers.every(Boolean) && new Set(wrappers).size === wrappers.length;

        if (distinct) {
          const upgraded = options.map((o, index) => {
            const wrapper = wrappers[index];
            if (normalizeText(wrapper.textContent).length <= 2) return o;
            const next = build(wrapper, index);
            return next.text.length > o.text.length ? { ...next, el: wrapper } : o;
          });
          if (upgraded.some((o) => !isDegenerate(o))) options = upgraded;
        }
      }

      // 仍然退化：打印一份 DOM 示例，方便对照真实结构补选择器
      if (options.length && options.every(isDegenerate) && !this.dumpedDegenerateDom) {
        this.dumpedDegenerateDom = true;
        try {
          console.info(
            '[CXAI] 选项内容读不到，第一个退化选项的 DOM 示例（发这个出来可以精准适配）：',
            (options[0]?.el || el).outerHTML?.slice(0, 800)
          );
        } catch {
          // ignore
        }
      }

      return options;
    }

    /**
     * 选项元素定位失败时的兜底：从题目全文按 “A.” / “A 内容” 切行。
     * 字母必须从 A 开始连续（A,B,C…），避免把正文里偶然的 “A xxx” 当选项。
     */
    scanOptionLines(el) {
      const raw = deepInnerText(el);
      const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const pattern = /^([A-H])(?:\s*[\.、．)）:：]\s*|\s+)(\S.*)$/;

      const runs = [];
      let run = [];
      for (const line of lines) {
        const matched = line.match(pattern);
        if (!matched) continue;
        const item = { letter: matched[1].toUpperCase(), text: matched[2].trim() };
        const expected = String.fromCharCode(65 + run.length);
        if (item.letter === expected) {
          run.push(item);
        } else if (item.letter === 'A') {
          if (run.length >= 2) runs.push(run);
          run = [item];
        } else {
          if (run.length >= 2) runs.push(run);
          run = [];
        }
      }
      if (run.length >= 2) runs.push(run);

      const best = runs.sort((a, b) => b.length - a.length)[0];
      return best ? best.map((i) => `${i.letter}. ${i.text}`).join('\n') : '';
    }

    /**
     * 单题截图。iframe 内的元素需要把 window/scroll 参数换成该 iframe 的，
     * 否则 html2canvas 会按外层窗口尺寸裁切。
     */
    async captureQuestion(question) {
      const C = CONFIG.cx;
      const el = this.resolveElement(question.id);
      if (!el) throw new Error(`第 ${question.id} 题的 DOM 已丢失`);

      const doc = el.ownerDocument || document;
      const win = doc.defaultView || window;

      if (C.scrollBeforeCapture) {
        try {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch {
          // ignore
        }
        await sleep(220);
      }

      await this.waitForImages(el);
      await this.waitForFonts(doc);

      const frameOptions =
        doc !== document
          ? {
              windowWidth: doc.documentElement.clientWidth,
              windowHeight: doc.documentElement.clientHeight,
              scrollX: win.scrollX || 0,
              scrollY: win.scrollY || 0,
            }
          : {};

      let canvas;
      try {
        canvas = await html2canvas(el, {
          scale: Number(C.captureScale) || 2,
          ...C.html2canvasOptions,
          ...frameOptions,
        });
      } catch (err) {
        console.warn('[CXAI] html2canvas 首次失败，改用 foreignObject 重试:', err);
        canvas = await html2canvas(el, {
          scale: 1,
          ...C.html2canvasOptions,
          ...frameOptions,
          foreignObjectRendering: true,
        });
      }

      const dataUrl = this.canvasToDataUrl(canvas);
      canvas.width = 0;
      canvas.height = 0;
      return dataUrl;
    }

    canvasToDataUrl(canvas) {
      const C = CONFIG.cx;
      const maxWidth = Number(C.maxImageWidth) || 2000;
      let source = canvas;
      let resized = null;

      if (canvas.width > maxWidth) {
        const ratio = maxWidth / canvas.width;
        resized = document.createElement('canvas');
        resized.width = maxWidth;
        resized.height = Math.round(canvas.height * ratio);
        const ctx = resized.getContext('2d');
        if (!ctx) throw new Error('无法创建缩放 Canvas');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(canvas, 0, 0, resized.width, resized.height);
        source = resized;
      }

      const dataUrl = source.toDataURL(C.imageType, C.imageQuality);
      if (resized) {
        resized.width = 0;
        resized.height = 0;
      }
      return dataUrl;
    }

    async waitForImages(root) {
      const images = [...root.querySelectorAll('img')];
      if (!images.length) return;

      const pending = images
        .filter((img) => !img.complete)
        .map(
          (img) =>
            new Promise((resolve) => {
              const done = () => resolve();
              img.addEventListener('load', done, { once: true });
              img.addEventListener('error', done, { once: true });
            })
        );
      if (!pending.length) return;

      await Promise.race([
        Promise.all(pending),
        sleep(CONFIG.cx.imageLoadTimeoutMs),
      ]);
    }

    async waitForFonts(doc) {
      try {
        if (doc.fonts && doc.fonts.ready) await doc.fonts.ready;
      } catch {
        // ignore
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await sleep(80);
    }

    resolveElement(qid) {
      const entry = this.entries.get(qid);
      if (entry && entry.el && entry.el.isConnected) return entry.el;

      for (const doc of collectDocuments()) {
        try {
          const found = doc.querySelector(`[data-cxai-qid="${CSS.escape(String(qid))}"]`);
          if (found) {
            if (entry) entry.el = found;
            return found;
          }
        } catch {
          // ignore
        }
      }
      return null;
    }

    /**
     * 候选题目与识别时记录的稳定标识比对：
     * 3 = 原生题号精确匹配（最强）；2 = 页面明文题号一致；
     * 1 = 题干指纹一致（注意：重载后题干可能是未解密的乱码，此路会失效，
     * 所以必须有题号/nativeId 兜底）。
     */
    matchQuestionCandidate(el, entry) {
      if (entry.nativeId) {
        const nid = this.extractNativeId(el);
        if (nid && nid === String(entry.nativeId)) return 3;
      }
      if (entry.number > 0) {
        const num = this.extractQuestionNumber(el);
        if (num && num === entry.number) return 2;
      }
      const key = String(entry.stemKey || '');
      if (key.length >= 12) {
        const stemEl = this.findFirst(el, CONFIG.cx.selectors.stem);
        const source = stemEl && normalizeText(stemEl.innerText) ? stemEl : el;
        const text = normalizeText(source.innerText)
          .replace(/^\s*\d+\s*[\.、．]\s*/, '')
          .replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '')
          .trim();
        if (text.slice(0, key.length) === key) return 1;
      }
      return 0;
    }

    /**
     * 在当前所有文档里找重渲染后的同题新节点。
     * 只接受可见候选——旧 iframe 被隐藏后，里面的旧节点即使内容还在也
     * 不会被选中（isVisible 会把它滤掉），自然落到新 DOM 上。
     */
    findRelocatedQuestion(entry) {
      let best = null;
      for (const doc of collectDocuments()) {
        let nodes = [];
        try {
          nodes = [...doc.querySelectorAll(CONFIG.cx.questionSelector)];
        } catch {
          continue;
        }
        for (const node of nodes) {
          try {
            if (!this.isLikelyQuestion(node)) continue;
            const score = this.matchQuestionCandidate(node, entry);
            if (!score) continue;
            // 选择题优先选选项可读的候选（页面骨架刚挂出来时选项可能还没渲染）
            let bonus = 0;
            if (entry.kind === 'choice') bonus = this.readOptions(node).length ? 1 : 0;
            if (!best || score + bonus > best.score) {
              best = { el: node, doc, score: score + bonus };
            }
          } catch {
            // ignore
          }
        }
      }
      return best;
    }

    /**
     * 查找可见的「下一题」翻页按钮（逐题/分页作答模式用）。
     * 严格匹配文本，避免误触「上一题/提交」等。
     */
    findNextQuestionButton() {
      const RE = /^(?:下一题|下一頁|下一页|下一位)$/;
      const hits = [];
      for (const doc of collectDocuments()) {
        try {
          const nodes = [...doc.querySelectorAll('a, button, span, div, li, input')];
          for (const n of nodes) {
            const text = normalizeText(n.innerText || n.value || '');
            if (!RE.test(text)) continue;
            if (!isVisible(n)) continue; // rect 宽高 + display/visibility/opacity
            if (n.querySelector && n.querySelector('a, button')) continue;
            if (n.getAttribute && n.getAttribute('disabled') != null) continue;
            if (/disabled/i.test(String(n.className || ''))) continue;
            hits.push(n);
          }
        } catch {
          // ignore
        }
      }
      // 命中可能是嵌套容器（外层 div 包内层 span），只点最内层
      return removeNestedElements(hits)[0] || null;
    }

    /**
     * 找与目标题匹配但当前不可见的节点（题被折叠/收起的状态），
     * 用于触发展开。可见节点由 findRelocatedQuestion 处理。
     * 整个文档都不可见的（如已隐藏的旧 iframe）直接跳过——那里的
     * 副本展开无意义，避免浪费展开次数。
     */
    findHiddenMatch(entry) {
      for (const doc of collectDocuments()) {
        try {
          const frameEl = doc.defaultView && doc.defaultView.frameElement;
          if (frameEl && !isVisible(frameEl)) continue;
          for (const node of doc.querySelectorAll(CONFIG.cx.questionSelector)) {
            if (isVisible(node)) continue; // 可见的交给严格扫描
            if (this.matchQuestionCandidate(node, entry)) return node;
          }
        } catch {
          // ignore
        }
      }
      return null;
    }

    /**
     * 逐步滚动顶层与所有同源 iframe 的滚动容器（触发懒渲染、让目标题
     * 进入视口）。某个容器滚到底后回顶循环。返回是否有容器发生了回卷。
     */
    scrollSweepStep() {
      const step = 700;
      let anyWrapped = false;
      const scrollOne = (win) => {
        try {
          const doc =
            win.document &&
            (win.document.scrollingElement || win.document.documentElement);
          if (!doc) return;
          const max = doc.scrollHeight - (win.innerHeight || 0);
          if (max <= 0) return;
          const y = win.scrollY || win.pageYOffset || 0;
          if (y >= max - 4) {
            win.scrollTo(0, 0);
            anyWrapped = true;
          } else {
            win.scrollTo(0, Math.min(y + step, max));
          }
        } catch {
          // ignore
        }
      };
      scrollOne(window);
      for (const doc of collectDocuments()) {
        try {
          if (doc.defaultView && doc.defaultView !== window) {
            scrollOne(doc.defaultView);
          }
        } catch {
          // ignore
        }
      }
      return anyWrapped;
    }

    /**
     * 回填自愈：学习通在暂存/翻页后会重渲染题目区（旧 iframe 隐藏、新
     * DOM 重挂载），识别时缓存的节点会失联；实测暂存后页面还会跳回
     * 前面的题，目标题根本不在当前视口。四段式找回：
     *   0. **重新解密**：重载后的新 DOM 字体加密会恢复（题干变回乱码），
     *      不解密的话题干指纹永远匹配不上——这是此前重定位全部落空的根因；
     *   1. 在所有文档里按原生题号/明文题号/题干指纹找**可见**的同题节点；
     *   2. 题在 DOM 里但被折叠/收起 → scrollIntoView + 点击尝试展开（最多 3 次）；
     *   3. 逐题/分页模式 → 点「下一题」逐页翻过去找；
     *   4. 长列表模式 → 逐步滚动所有容器（700px/步），滚到底回顶循环，
     *      触发懒渲染并让目标题进入视口。
     * 默认 60s，足够滚动扫完几十题的长列表。
     */
    async relocateQuestion(entry, timeoutMs = 60000) {
      const deadline = Date.now() + timeoutMs;
      let attempts = 0;
      let flipped = 0;
      let revealed = 0;
      let decryptedRounds = 0;
      let waitUntil = 0;

      while (Date.now() < deadline && !this.stopFlag) {
        attempts += 1;
        // 重载后的新 DOM 是加密的：首轮 + 每 10 轮补一次解密（幂等，
        // 同字体映射有缓存，二次解密很快）
        if (attempts === 1 || attempts % 10 === 0) {
          decryptedRounds += 1;
          try {
            await this.ensureFontDecrypted();
          } catch {
            // 解密失败不阻塞重定位（还有题号/nativeId 路径）
          }
        }

        const found = this.findRelocatedQuestion(entry);
        if (found) {
          try {
            found.el.setAttribute('data-cxai-qid', String(entry.id));
          } catch {
            // ignore
          }
          entry.el = found.el;
          entry.doc = found.doc;
          console.info(
            `[CXAI] 第 ${entry.id} 题已重新定位（${
              entry.nativeId && this.extractNativeId(found.el) === String(entry.nativeId)
                ? '原生题号'
                : entry.number > 0 && this.extractQuestionNumber(found.el) === entry.number
                  ? '明文题号'
                  : '题干指纹'
            }匹配${flipped ? `，翻页 ${flipped} 次` : ''}${
              revealed ? `，展开 ${revealed} 次` : ''
            }，解密 ${decryptedRounds} 轮）`
          );
          return found.el;
        }

        if (Date.now() < waitUntil) {
          await sleep(300);
          continue;
        }

        // 兜底一：题在 DOM 里但不可见（被折叠/收起），点击尝试展开
        if (revealed < 3) {
          const hidden = this.findHiddenMatch(entry);
          if (hidden) {
            revealed += 1;
            console.info(`[CXAI] 第 ${entry.id} 题在页面中但不可见，尝试展开...`);
            try {
              hidden.scrollIntoView({ block: 'center' });
            } catch {
              // ignore
            }
            try {
              hidden.click();
            } catch {
              // ignore
            }
            waitUntil = Date.now() + 1200;
            await sleep(400);
            continue;
          }
        }

        // 兜底二：逐题/分页模式，点「下一题」翻页找
        const btn = this.findNextQuestionButton();
        if (btn) {
          flipped += 1;
          console.info(
            `[CXAI] 第 ${entry.id} 题不在当前页，点「下一题」翻页寻找（第 ${flipped} 次）...`
          );
          try {
            btn.scrollIntoView({ block: 'center' });
          } catch {
            // ignore
          }
          btn.click();
          waitUntil = Date.now() + 1200;
          await sleep(400);
          continue;
        }

        // 兜底三：长列表模式，逐步滚动所有容器找目标题
        this.scrollSweepStep();
        waitUntil = Date.now() + 700;
        await sleep(300);
      }

      console.warn(
        `[CXAI] 第 ${entry.id} 题重定位失败（等待 ${Math.round(timeoutMs / 1000)}s，` +
          `尝试 ${attempts} 轮，解密 ${decryptedRounds} 轮）。` +
          `页面结构可能变化过大，请手动检查该题。`
      );
      return null;
    }

    // ---------------- 结果与回填 ----------------

    onTaskState(task) {
      if (!task || !this.currentTaskId || task.taskId !== this.currentTaskId) return;
      if (this.pendingTaskId !== this.currentTaskId) return;

      if (task.status === 'processing') {
        // 单组任务时进度条由左侧统一管理（整体 N/M 组），右侧只刷新文字
        if (task.progressMeta && !task.groupCount) {
          this.panel.setProgress(
            Number(task.progressMeta.index) || 0,
            Number(task.progressMeta.total) || 0,
            task.progressMeta.phase || ''
          );
        }
        this.panel.setStatus(task.progress || 'DeepSeek 正在处理...', 'busy');
      } else if (task.status === 'failed' && task.error) {
        this.panel.setStatus(`DeepSeek 处理失败：${task.error}`, 'error');
      }
    }

    /**
     * 收到某一组的答案：立刻回填这一组，然后解除主循环的等待。
     * 此时不等后面的组——它们还在 DeepSeek 那边排队思考。
     */
    async onResult(result) {
      if (!result || !this.pendingTaskId || result.taskId !== this.pendingTaskId) return;
      // 等待还没注册完就先到了：先存起来，waitForGroupResult 注册后立即处理
      if (!this.pendingResolve) {
        this.earlyResult = result;
        return;
      }

      const group = this.pendingGroup;
      const groupIndex = Number(result.groupIndex) || 0;
      const groupCount = Number(result.groupCount) || 0;
      const taskId = this.pendingTaskId;

      // 摘掉等待状态，避免重复触发
      const resolve = this.pendingResolve;
      const fail = this.pendingFail;
      if (this.pendingTimer) {
        clearInterval(this.pendingTimer);
        this.pendingTimer = null;
      }
      this.pendingResolve = null;
      this.pendingReject = null;
      this.pendingFail = null;

      try {
        const answers = Array.isArray(result.answers) ? result.answers : [];
        if (!answers.length) {
          this.panel.setStatus(
            `第 ${groupIndex || '?'} 组未拿到答案：${result.errors?.join('；') || '没有可解析的答案'}，继续下一组`,
            'error'
          );
          // 这一组的题标记为未填
          for (const qid of group?.questionIds || []) {
            this.totals.failed += 1;
            this.totals.failedIds.push(qid);
            this.allResults.push({ id: qid, ok: false, reason: '未拿到答案' });
          }
          this.panel.setResults(this.allResults, (id) => this.focusQuestion(id));
          resolve();
          return;
        }

        this.panel.setStatus(`收到第 ${groupIndex || '?'} 组答案，立即回填...`, 'busy');
        const summary = await this.applyAnswers(answers, group?.questionIds);

        this.totals.filled += summary.filled;
        this.totals.failed += summary.failed;
        this.totals.failedIds.push(...summary.failedIds);
        this.allResults.push(...summary.results);
        this.panel.setResults(this.allResults, (id) => this.focusQuestion(id));
        this.panel.setProgress(groupIndex, groupCount, '本组回填完成');

        const doneGroups = this.currentGroups.length;
        this.panel.setStatus(
          `第 ${groupIndex}/${groupCount || doneGroups} 组回填完成：` +
            `本组 +${summary.filled} 题，累计成功 ${this.totals.filled} 题、未填 ${this.totals.failed} 题。` +
            (this.totals.failed ? '未填的题答案见下方列表。' : ''),
          summary.failed ? 'error' : 'ok'
        );

        // 每组填完先暂存一次，中途断了答案也不丢
        if (CONFIG.cx.tempSave) {
          await this.clickTempSave(groupIndex, groupCount);
        }

        await this.markTaskDone(taskId);

        // 自动提交只在最后一组填完后触发
        const submitSelector =
          CONFIG.cx.autoSubmitSelector || CONFIG.cx.selectors.submit;
        if (
          CONFIG.cx.autoSubmit &&
          submitSelector &&
          groupCount > 0 &&
          groupIndex >= groupCount
        ) {
          await this.clickSubmit(submitSelector);
        }
      } catch (err) {
        console.error('[CXAI] fill failed:', err);
        this.panel.setStatus(`自动填报异常：${err.message || err}`, 'error');
      } finally {
        // 无论成功失败都放行主循环继续下一组
        if (resolve) resolve();
      }
    }

    async applyAnswers(answers, questionIds = null) {
      const answerMap = new Map();
      for (const item of answers) {
        const qid =
          typeof item?.id === 'number'
            ? item.id
            : Number(String(item?.id ?? '').match(/\d+/)?.[0]);
        if (Number.isFinite(qid)) answerMap.set(qid, item);
      }

      let filled = 0;
      let failed = 0;
      const failedIds = [];
      const results = [];
      let relocateFailures = 0; // 连续重定位失败达 2 次：页面结构大概率整体变了，本组后续题不再花时间翻页

      const toAnswerText = (answer) => {
        if (answer == null) return '';
        if (Array.isArray(answer)) return answer.map(String).join(' / ');
        return String(answer);
      };

      const idSet = Array.isArray(questionIds) ? new Set(questionIds) : null;

      for (const [qid, entry] of this.entries) {
        if (idSet && !idSet.has(qid)) continue; // 只填本组的题
        const item = answerMap.get(qid);
        if (!item) {
          failed += 1;
          failedIds.push(qid);
          results.push({ id: qid, ok: false, reason: '未匹配答案' });
          continue;
        }

        const el = this.resolveElement(qid);
        if (!el) {
          failed += 1;
          failedIds.push(qid);
          results.push({ id: qid, ok: false, reason: '未找到题目', answer: toAnswerText(item.answer) });
          continue;
        }

        try {
          await this.fillQuestion(entry, el, item.answer);
          filled += 1;
          results.push({ id: qid, ok: true, answer: toAnswerText(item.answer) });
        } catch (err) {
          // 学习通在暂存/翻页后会重渲染题目区（旧 iframe 隐藏、新 DOM 重挂载），
          // 识别时缓存的节点会失联。对「未找到」类错误触发自愈重定位再填一次；
          // 答案解析类错误（无法解析…）重定位没用，不浪费时间。
          let recovered = false;
          if (/未找到/.test(String((err && err.message) || '')) && relocateFailures < 2) {
            const relocated = await this.relocateQuestion(entry);
            if (relocated) {
              relocateFailures = 0;
              try {
                await this.fillQuestion(entry, relocated, item.answer);
                recovered = true;
                filled += 1;
                results.push({
                  id: qid,
                  ok: true,
                  answer: toAnswerText(item.answer),
                  note: '重定位后填写',
                });
              } catch (retryErr) {
                err = retryErr;
              }
            } else {
              relocateFailures += 1;
            }
          }
          if (!recovered) {
            console.warn(`[CXAI] 第 ${qid} 题填写失败:`, err);
            failed += 1;
            failedIds.push(qid);
            // 填不进去的题把答案也带上，方便人工照着填
            results.push({
              id: qid,
              ok: false,
              reason: err.message || '填写失败',
              answer: toAnswerText(item.answer),
            });
          }
        }

        await sleep(CONFIG.cx.fillDelayMs);
      }

      return { filled, failed, failedIds, results };
    }

    focusQuestion(qid) {
      const el = this.resolveElement(qid);
      if (!el) return;

      try {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {
        // ignore
      }
      const prevOutline = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      el.style.outline = '3px solid #3b82f6';
      el.style.outlineOffset = '2px';
      setTimeout(() => {
        el.style.outline = prevOutline;
        el.style.outlineOffset = prevOffset;
      }, 1600);
    }

    async fillQuestion(entry, el, answer) {
      if (entry.kind === 'unsupported') {
        throw new Error(entry.note || '题型不受支持');
      }
      if (entry.kind === 'choice') {
        await this.fillChoice(entry, el, answer);
        return;
      }
      if (entry.kind === 'fill') {
        await this.fillBlanks(el, answer);
        return;
      }
      await this.fillSubjective(el, answer);
    }

    isOptionSelected(optionEl) {
      // 章节测验的选中态挂在 li 上（li.check_answer），作业页挂在 .answerBg 上
      const bg = optionEl.closest('.answerBg, li') || optionEl;

      // 优先用表单控件/aria，最可靠
      const input = bg.querySelector('input[type="radio"], input[type="checkbox"]');
      if (input) return input.checked;
      if (bg.getAttribute('aria-checked') === 'true') return true;

      // 学习通选中后会给容器加 check_answer / check_answer_dx
      if (/check_answer/.test(String(bg.className || ''))) return true;
      if (/check_answer/.test(String(optionEl.className || ''))) return true;

      const tokens = `${bg.className || ''} ${optionEl.className || ''}`
        .toLowerCase()
        .split(/\s+/);
      return tokens.some((t) => ['active', 'selected', 'checked', 'cur'].includes(t));
    }

    /**
     * 断点续传：判断一道题是否已经有答案（不用再问 DeepSeek）。
     * 选择题=任一选项已选中；填空=所有空都有值；简答=编辑器有内容。
     */
    isQuestionFilled(entry) {
      const el = this.resolveElement(entry.id);
      if (!el) return false;

      try {
        if (entry.kind === 'choice') {
          const options = this.readOptions(el);
          return options.some((o) => this.isOptionSelected(o.el));
        }

        if (entry.kind === 'fill') {
          const blanks = this.getBlankFields(el);
          if (!blanks.length) return false;
          return blanks.every((b) => this.readBlankField(b).length > 0);
        }

        if (entry.kind === 'subjective') {
          return normalizeText(this.readSubjectiveText(el)).length > 0;
        }
      } catch (err) {
        console.warn('[CXAI] 已答检测失败（按未答处理）:', err);
      }
      return false;
    }

    /** 读简答题当前内容：iframe 正文 → textarea → UEditor → contenteditable */
    readSubjectiveText(el) {
      const sources = [];

      const frame = el.querySelector(
        '.eidtDiv iframe, .edui-editor iframe, .filling_answer iframe'
      );
      try {
        const body = frame?.contentDocument?.body;
        if (body) {
          try {
            body.ownerDocument.defaultView.getSelection()?.removeAllRanges?.();
          } catch {
            // ignore
          }
          sources.push(body.innerText || body.textContent || '');
        }
      } catch {
        // ignore
      }

      const textarea = el.querySelector(
        '.eidtDiv textarea, .filling_answer textarea, textarea[id^="answer"]:not([id^="answerEditor"])'
      );
      if (textarea) sources.push(textarea.value || '');

      try {
        const ue = this.getUEditor(textarea);
        if (ue && typeof ue.getContent === 'function') sources.push(ue.getContent());
      } catch {
        // ignore
      }

      const editable = el.querySelector(
        '.eidtDiv [contenteditable="true"], .edui-editor [contenteditable="true"], .filling_answer [contenteditable="true"]'
      );
      if (editable) sources.push(editable.innerText || editable.textContent || '');

      return sources.map((t) => normalizeText(t)).sort((a, b) => b.length - a.length)[0] || '';
    }

    async clickOption(optionEl) {
      const bg = optionEl.closest('.answerBg') || optionEl;
      const hasOnclick = (node) => node && node.getAttribute && node.getAttribute('onclick') != null;

      // 优先级：带 onclick 的容器 > 内部 radio/checkbox > label > 节点本身
      const input = bg.querySelector?.('input[type="radio"], input[type="checkbox"]');
      const label = optionEl.closest?.('label');
      const target = hasOnclick(bg)
        ? bg
        : hasOnclick(optionEl)
          ? optionEl
          : input || (label && !bg.contains(label) ? label : null) || optionEl;

      try {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {
        // ignore
      }
      await sleep(40);
      target.click();
      // 点了平台自己的回调就不再补点 input，避免多选被切换两次
      const clickedHandler = hasOnclick(bg) || hasOnclick(optionEl);
      if (!clickedHandler && input && !input.checked) {
        try {
          input.click();
        } catch {
          // ignore
        }
      }
      await sleep(CONFIG.cx.clickOptionWaitMs);
    }

    findJudgeOption(options, positive) {
      const positiveRe = /^(?:对|正确|是|√|✓|T|TRUE|YES)$/i;
      const negativeRe = /^(?:错|错误|否|×|✗|F|FALSE|NO)$/i;

      for (const option of options) {
        const text = normalizeText(option.text).replace(/^[A-Za-z][\.．、:：)）\s]*/, '');
        if (positive ? positiveRe.test(text) : negativeRe.test(text)) return option;
      }
      // 没文字只有 A/B 时按惯例：A=对，B=错
      if (options.length >= 2) return options[positive ? 0 : 1];
      return null;
    }

    async fillChoice(entry, el, answer) {
      const options = this.readOptions(el);
      if (!options.length) throw new Error('未找到选项');

      if (entry.qtype === 'judge') {
        const value = parseJudgeValue(answer);
        if (value == null) throw new Error(`无法解析判断题答案：${answer}`);
        const target = this.findJudgeOption(options, value);
        if (!target) throw new Error('未找到对应判断选项');
        if (!this.isOptionSelected(target.el)) await this.clickOption(target.el);
        return;
      }

      const letters = parseChoiceLetters(answer);

      if (entry.qtype === 'single') {
        let target = letters.length
          ? options.find((o) => o.letter === letters[0])
          : null;

        // 模型偶尔直接给选项文本，按包含匹配兜底
        if (!target && !letters.length) {
          const raw = normalizeText(Array.isArray(answer) ? answer.join(' ') : answer);
          if (raw) {
            target = options.find(
              (o) => o.text && (o.text.includes(raw) || raw.includes(o.text))
            );
          }
        }
        if (!target) throw new Error(`未找到选项 ${letters[0] || answer}`);
        if (!this.isOptionSelected(target.el)) await this.clickOption(target.el);
        return;
      }

      // 多选：按目标集合补齐/取消，避免重复执行时状态错乱
      if (!letters.length) throw new Error(`无法解析多选答案：${answer}`);
      const desired = new Set(letters);
      for (const option of options) {
        const shouldCheck = desired.has(option.letter);
        const selected = this.isOptionSelected(option.el);
        if (shouldCheck && !selected) await this.clickOption(option.el);
        if (!shouldCheck && selected) await this.clickOption(option.el);
      }
    }

    /** 填空题：写 textarea 后逐个点 saveQuestion 保存 */
    async fillBlanks(el, answer) {
      const C = CONFIG.cx;
      const blanks = this.getBlankFields(el);
      if (!blanks.length) throw new Error('未找到填空输入框');

      const values = normalizeFillAnswers(answer, blanks.length);

      for (let i = 0; i < blanks.length; i += 1) {
        const blank = blanks[i];
        const value = values[i];
        if (value == null || value === '') continue;

        // 断点续传：已有内容的空不覆盖（半填的题只补空）
        if (this.readBlankField(blank)) continue;

        const ue = this.getUEditor(blank);
        if (ue && typeof ue.setContent === 'function') {
          try {
            // 编辑器内容 + sync 回隐藏 textarea：暂存/提交 serialize 读的是 textarea
            ue.setContent(paragraphs(String(value)));
            if (typeof ue.sync === 'function') ue.sync();
            try {
              if (typeof ue.fireEvent === 'function') ue.fireEvent('contentChange');
            } catch {
              // ignore
            }
            await sleep(80);
          } catch (err) {
            console.warn('[CXAI] UEditor 填空写入失败，回退 textarea:', err);
          }
        }

        // 校验并兜底：UEditor 没写进去，或内容没同步回 textarea，都退回原生 textarea
        if (!this.readBlankField(blank) || !normalizeText(blank.value ?? '')) {
          blank.focus();
          setNativeValue(blank, value);
          dispatchInputChange(blank, value);
          blank.blur();
          await sleep(80);
        }

        if (!this.readBlankField(blank) && !normalizeText(blank.value ?? '')) {
          throw new Error(`第 ${i + 1} 个空写入失败`);
        }

        // 保存按钮：优先该空自己的，其次逐级向外找
        const save =
          blank.closest('.textDIV')?.querySelector(C.selectors.save) ||
          blank.closest('.textDIV')?.parentElement?.querySelector(C.selectors.save) ||
          blank.closest('.textDIV')?.parentElement?.parentElement?.querySelector(C.selectors.save) ||
          blank.parentElement?.querySelector(C.selectors.save) ||
          el.querySelector(C.selectors.save);
        if (save) {
          save.click();
          await sleep(200);
        }
      }
    }

    /** 简答题：UEditor API → iframe body → textarea，最后点保存 */
    async fillSubjective(el, answer) {
      const C = CONFIG.cx;
      const text = stringifySubjectiveAnswer(answer);
      if (!text.trim()) throw new Error('简答题答案为空');
      const html = paragraphs(text);

      const textarea = el.querySelector(
        '.eidtDiv textarea, .filling_answer textarea, textarea[id^="answer"]:not([id^="answerEditor"])'
      );
      const frame = el.querySelector(
        '.eidtDiv iframe, .edui-editor iframe, .filling_answer iframe'
      );

      let done = false;
      const errors = [];
      const expected = normalizeText(text);

      const hasContent = () => {
        try {
          const current = normalizeText(this.readSubjectiveText(el));
          if (!current) return false;
          if (expected && (expected.includes(current) || current.includes(expected.slice(0, 12)))) {
            return true;
          }
          return current.length >= 12 && current.length >= Math.min(12, expected.length) * 0.5;
        } catch {
          return false;
        }
      };

      // 1) UEditor 实例（学习通简答题基本都用它）
      let ue = null;
      try {
        ue = this.getUEditor(textarea);
      } catch (err) {
        errors.push(`ue-lookup:${err?.message || err}`);
      }
      if (ue && typeof ue.setContent === 'function') {
        try {
          ue.setContent(html);
          if (typeof ue.sync === 'function') ue.sync();
          try {
            if (typeof ue.fireEvent === 'function') ue.fireEvent('contentChange');
          } catch {
            // ignore
          }
          if (hasContent() || normalizeText(textarea?.value || '')) done = true;
          else errors.push('ue:written-but-read-empty');
        } catch (err) {
          errors.push(`ue:${err?.message || err}`);
          console.warn('[CXAI] UEditor setContent 失败:', err);
        }
      }

      // 2) iframe 内 body 直接写（OCS 同款做法）
      if (!done) {
        try {
          const body = frame?.contentDocument?.body;
          if (body) {
            body.innerHTML = html;
            // 直接写 body 后同步回 textarea，保证表单提交拿到值
            const fbUe = ue || this.getUEditor(textarea);
            if (fbUe && typeof fbUe.sync === 'function') fbUe.sync();
            done = true;
          } else {
            errors.push('iframe:no-body');
          }
        } catch (err) {
          errors.push(`iframe:${err?.message || err}`);
          console.warn('[CXAI] iframe 写入失败:', err);
        }
      }

      // 3) textarea 兜底（保证表单提交/暂存能拿到值）
      if (!done && textarea) {
        try {
          try {
            textarea.focus();
          } catch {
            // ignore
          }
          setNativeValue(textarea, html);
          dispatchInputChange(textarea, text);
          done = true;
        } catch (err) {
          errors.push(`textarea:${err?.message || err}`);
          console.warn('[CXAI] textarea 写入失败:', err);
        }
      }

      // 4) 少数版本把 .eidtDiv 直接做成 contenteditable
      if (!done) {
        try {
          const editable =
            el.querySelector('.eidtDiv[contenteditable="true"]') ||
            el.querySelector('.eidtDiv [contenteditable]:not([contenteditable="false"])') ||
            el.querySelector('.edui-editor [contenteditable="true"]');
          if (editable) done = await fillContentEditable(editable, text);
          else errors.push('editable:not-found');
        } catch (err) {
          errors.push(`editable:${err?.message || err}`);
        }
      }

      if (!done) {
        throw new Error(
          '未找到简答题编辑器' + (errors.length ? `（${errors.join('; ')}）` : '')
        );
      }

      await sleep(250);
      // 写入后尽量再 sync 一次，把编辑器内容回灌到隐藏 textarea
      try {
        const syncUe = ue || this.getUEditor(textarea);
        if (syncUe && typeof syncUe.sync === 'function') syncUe.sync();
      } catch {
        // ignore
      }
      const save = el.querySelector(C.selectors.save);
      if (save) {
        save.click();
        await sleep(250);
      }
    }

    async markTaskDone(taskId) {
      const task = await Bridge.get(KEYS.task, null);
      if (!task || task.taskId !== taskId) return;
      await Bridge.set(KEYS.task, { ...task, status: 'done', filledAt: Date.now() });
    }

    async cleanupTaskImages() {
      for (const group of this.currentGroups) {
        for (const image of group.images || []) {
          if (image?.key) await Bridge.del(image.key);
        }
      }
    }

    /**
     * 点击「暂存」保存当前已填答案。
     * 优先用选择器（#tempsave），找不到就在所有文档里按文本「暂存」兜底。
     */
    async clickTempSave(groupIndex, groupCount) {
      const C = CONFIG.cx;
      let button = await waitFor(() => {
        for (const doc of collectDocuments()) {
          try {
            const el = [...doc.querySelectorAll(C.selectors.tempSave)].find(isVisible);
            if (el) return el;
          } catch {
            // ignore
          }
        }
        return null;
      }, 4000, 300);

      if (!button) {
        // 文本兜底：精确匹配「暂存」（避免误点「保存并提交」）
        button = await waitFor(() => {
          for (const doc of collectDocuments()) {
            try {
              const el = [...doc.querySelectorAll('a, button, span, div')]
                .filter(
                  (n) =>
                    isVisible(n) &&
                    n.offsetWidth > 0 &&
                    /^(暂存|临时保存)$/.test(normalizeText(n.innerText || ''))
                )
                .find((n) => !n.querySelector('a, button'));
              if (el) return el;
            } catch {
              // ignore
            }
          }
          return null;
        }, 2000, 300);
      }

      if (!button) {
        console.info('[CXAI] 本页没有暂存按钮（章节测验自动逐题保存，无需暂存）');
        return;
      }

      // 暂存按钮在长列表底部：点击前记录各滚动容器位置，暂存（及其触发的
      // 重载）完成后恢复，让页面"滑回去"，后续题尽量留在视口附近
      const restorePositions = [];
      try {
        restorePositions.push({ win: window, y: window.scrollY || 0 });
      } catch {
        // ignore
      }
      for (const doc of collectDocuments()) {
        try {
          if (doc.defaultView && doc.defaultView !== window) {
            restorePositions.push({ win: doc.defaultView, y: doc.defaultView.scrollY || 0 });
          }
        } catch {
          // ignore
        }
      }

      button.scrollIntoView({ block: 'center' });
      button.click();
      await sleep(1000);
      this.panel.setStatus(
        `第 ${groupIndex}/${groupCount || '?'} 组已填并暂存。`,
        'busy'
      );

      // 重载是异步的：延迟多次恢复，等新 DOM 稳定后页面回到原位置
      (async () => {
        for (let i = 0; i < 6; i += 1) {
          await sleep(800);
          for (const p of restorePositions) {
            try {
              p.win.scrollTo(0, p.y);
            } catch {
              // ignore
            }
          }
        }
      })();
    }

    /**
     * 交卷：选择器优先，找不到时全文档按文本「提交/交卷」兜底（精确匹配
     * 防误触）。章节测验的任务点必须提交才会判定完成，只逐题保存/暂存
     * 是不够的。学习通提交时普遍弹 confirm 确认框——提交期间自动确认。
     */
    async clickSubmit(selector) {
      let button = await waitFor(() => {
        for (const doc of collectDocuments()) {
          try {
            const el = [...doc.querySelectorAll(selector)].find(isVisible);
            if (el) return el;
          } catch {
            // ignore
          }
        }
        return null;
      }, 4000, 300);

      if (!button) {
        button = await waitFor(() => {
          for (const doc of collectDocuments()) {
            try {
              const el = [...doc.querySelectorAll('a, button, span, div, input')]
                .filter(
                  (n) =>
                    isVisible(n) &&
                    /^(提交|交卷|提交作业)$/.test(normalizeText(n.innerText || n.value || ''))
                )
                .find((n) => !(n.querySelector && n.querySelector('a, button')));
              if (el) return el;
            } catch {
              // ignore
            }
          }
          return null;
        }, 3000, 300);
      }

      if (!button) {
        this.panel.setStatus('答案已填写，但未找到提交按钮，请手动提交。', 'error');
        return;
      }

      // 提交确认弹窗挂在按钮所在文档的 window 上：临时劫持 confirm 自动确认
      const btnWin = button.ownerDocument && button.ownerDocument.defaultView;
      const restoreConfirm = [];
      if (btnWin && typeof btnWin.confirm === 'function') {
        try {
          restoreConfirm.push([btnWin, btnWin.confirm]);
          btnWin.confirm = () => true;
        } catch {
          // ignore
        }
      }
      if (typeof window.confirm === 'function' && (!btnWin || btnWin !== window)) {
        try {
          restoreConfirm.push([window, window.confirm]);
          window.confirm = () => true;
        } catch {
          // ignore
        }
      }

      try {
        button.scrollIntoView({ block: 'center' });
        await sleep(400);
        button.click();
        await sleep(1500);
        this.panel.setStatus('已自动提交试卷，任务点完成状态以学习通页面为准。', 'ok');
        console.info('[CXAI] 已点击提交按钮（confirm 弹窗自动确认）');
      } finally {
        for (const [win, orig] of restoreConfirm) {
          try {
            win.confirm = orig;
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // ======================= 右侧：DeepSeek 页面 =======================

  class DeepSeekAgent {
    constructor() {
      this.panel = null;
      this.busy = false;
      this.abortRequested = false;
      this.newChatOk = null; // 上一组的新对话处理结果：true=干净/false=需要兜底跳转
      this.heartbeatTimer = null;
      this.processedTasks = new Set();
      this.agentId = uid('ds');
      this.unwatchTask = null;
    }

    async start() {
      await loadSettings();
      KeepAlive.refresh(); // 应用已保存的保活设置
      this.panel = createPanel({
        side: 'deepseek',
        title: 'DeepSeek 答题助手',
        buttons: [],
      });
      this.unwatchTask = Bridge.watch(KEYS.task, (t) => this.considerTask(t), {
        intervalMs: CONFIG.bridge.pollMs,
      });
      this.unwatchSettings = Bridge.watch(
        SETTINGS_KEY,
        (stored) => {
          if (!stored || typeof stored !== 'object') return;
          for (const item of SETTINGS_SCHEMA) {
            if (stored[item.key] !== undefined) setConfigByPath(item.key, stored[item.key]);
          }
          KeepAlive.refresh(); // 保活开关实时生效
        },
        { intervalMs: CONFIG.bridge.pollMs * 2 }
      );

      setTimeout(async () => {
        this.considerTask(await Bridge.get(KEYS.task, null));
      }, 1000);

      this.beat();
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.beat(), 4000);

      this.panel.setStatus(`已连接。等待学习通页面发送任务。后台保活：${KeepAlive.statusText()}`);
    }

    async beat() {
      try {
        await Bridge.set(KEYS.heartbeat, {
          agentId: this.agentId,
          at: Date.now(),
          busy: this.busy,
        });
      } catch {
        // 心跳失败不影响主流程
      }
    }

    async considerTask(task) {
      if (task && task.aborted) this.abortRequested = true;

      if (this.busy) return;
      if (!task || task.schema !== 2 || !task.taskId || !Array.isArray(task.groups)) return;
      if (this.processedTasks.has(task.taskId)) return;
      if (['answered', 'failed', 'done'].includes(task.status)) return;

      const stale = Date.now() - Number(task.claimedAt || 0) > CONFIG.bridge.staleTaskMs;
      if (task.status !== 'pending' && !stale) return;

      this.busy = true;
      this.panel.setStatus('发现新任务，正在领取...', 'busy');

      try {
        const claimed = await this.claimTask(task);
        if (!claimed) {
          this.busy = false;
          this.panel.setStatus('任务已被其他 DeepSeek 标签页领取。');
          return;
        }
        this.abortRequested = Boolean(claimed.aborted);
        this.processedTasks.add(task.taskId);
        await this.processTask(claimed);
      } catch (err) {
        console.error('[CXAI] DeepSeek task failed:', err);
        await this.failTask(task, err);
      } finally {
        this.busy = false;
      }
    }

    async claimTask(task) {
      const latest = await Bridge.get(KEYS.task, null);
      if (!latest || latest.taskId !== task.taskId) return null;

      const stale = Date.now() - Number(latest.claimedAt || 0) > CONFIG.bridge.staleTaskMs;
      if (latest.status !== 'pending' && !stale) return null;

      await Bridge.set(KEYS.task, {
        ...latest,
        status: 'processing',
        claimedBy: this.agentId,
        claimedAt: Date.now(),
        progress: '已领取任务，准备上传图片...',
      });

      // 抢占确认：后写者生效，落败方主动退出
      await sleep(250);
      const confirmed = await Bridge.get(KEYS.task, null);
      if (
        !confirmed ||
        confirmed.taskId !== task.taskId ||
        confirmed.claimedBy !== this.agentId
      ) {
        return null;
      }
      return confirmed;
    }

    async processTask(task) {
      // 每组发送前 startNewChat 会重找输入框，这里必须是 let
      let editor = await waitFor(() => this.findEditor(), 30000, 300);
      if (!editor) throw new Error('找不到 DeepSeek 输入框，请检查 editorSelector');

      const answers = [];
      const errors = [];
      const rawTexts = [];
      let fatalError = false;

      for (let index = 0; index < task.groups.length; index += 1) {
        if (this.abortRequested) {
          errors.push('任务已被手动停止');
          break;
        }

        const group = task.groups[index];
        const total = task.groups.length;
        const overall = task.groupCount
          ? `总第 ${task.groupIndex}/${task.groupCount} 组`
          : `第 ${index + 1}/${total} 组`;
        const progress = `正在处理${overall}`;

        // 开新对话的时机由 newChatMode 决定：
        //   'run'   → 只在本轮第一组（groupIndex===1）开，轮内共用
        //   'group' → 每组都开
        if (
          CONFIG.deepseek.newChatMode === 'group' ||
          (CONFIG.deepseek.newChatMode === 'run' && task.groupIndex === 1)
        ) {
          editor = await this.startNewChat(editor);
        }

        await this.updateTask(task.taskId, {
          progress,
          progressMeta: { index: index + 1, total, phase: '上传图片' },
        });
        this.panel.setStatus(`${progress}，正在上传图片...`, 'busy');

        const images = Array.isArray(group.images) ? group.images : [];
        const texts = Array.isArray(group.texts) ? group.texts : [];

        try {
          if (!images.length && !texts.length) {
            throw new Error('本组没有可发送的题目内容');
          }

          const files = [];
          for (let i = 0; i < images.length; i += 1) {
            const image = images[i];
            const dataUrl = await Bridge.get(image.key, null);
            if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
              throw new Error(`图片 ${image.key} 不存在或格式错误`);
            }
            files.push(
              await this.dataUrlToFile(
                dataUrl,
                `xt-g${index + 1}-${i + 1}-q${image.questionId}.jpg`
              )
            );
          }

          // 纯文字题不截图，直接放进提示词；只有需要看图时才上传
          if (files.length) {
            this.panel.setStatus(
              `${progress}，正在一次性上传 ${files.length} 张图片...`,
              'busy'
            );

            // 关键：多张图放进同一个 DataTransfer，只触发一次 change，
            // DeepSeek 才会把它们当成同一条消息的多个附件
            await this.uploadImages(files, editor);
            await sleep(400);
          } else {
            this.panel.setStatus(`${progress}，全部为文字题，直接发送...`, 'busy');
          }

          const prompt = this.buildPrompt(group, index, total);
          await this.setEditorText(editor, prompt);

          const before = this.snapshotAssistant();
          await this.sendEditor(editor);
          this.panel.setStatus(`${progress}，等待 DeepSeek 生成答案...`, 'busy');
          await this.updateTask(task.taskId, {
            progress: `${progress}，等待 DeepSeek 生成答案...`,
            progressMeta: { index: index + 1, total, phase: '生成答案' },
          });

          // 只有能解析出本组全部题号才算结束，避免半截 JSON 被当成答案
          const reply = await this.waitForReply(before, (text) => {
            const trimmed = text.trim();
            if (!trimmed.endsWith(']') && !trimmed.endsWith('}')) return null;
            try {
              const parsed = this.parseGroupAnswers(text, group);
              return parsed.missing.length === 0 ? true : null;
            } catch {
              return null;
            }
          });
          rawTexts.push(reply.slice(0, 10000));

          const parsed = this.parseGroupAnswers(reply, group);
          answers.push(...parsed.answers);
          if (parsed.missing.length) {
            errors.push(`第 ${index + 1} 组缺少题号：${parsed.missing.join(', ')}`);
          }
        } catch (err) {
          const message = `第 ${index + 1} 组：${err.message || err}`;
          console.error('[CXAI] group failed:', message, err);
          errors.push(message);
          if (err && err.fatal) fatalError = true;
        }

        if (fatalError) {
          errors.push('已终止后续分组：上一条消息未确认发送，避免污染后续图片');
          break;
        }
        if (index < task.groups.length - 1) {
          await sleep(CONFIG.deepseek.betweenGroupsMs);
        }
      }

      if (this.abortRequested) {
        this.panel.setStatus('任务已被左侧手动停止。', 'error');
        return;
      }

      const result = {
        schema: 1,
        taskId: task.taskId,
        groupIndex: task.groupIndex,
        groupCount: task.groupCount,
        answers,
        errors,
        rawTexts,
        createdAt: Date.now(),
      };

      await this.updateTask(task.taskId, {
        status: answers.length ? 'answered' : 'failed',
        progress: answers.length ? '答案已回传' : '未能生成答案',
        resultAt: Date.now(),
        error: errors.join('；') || undefined,
      });

      // 先写任务状态再写结果，左侧以结果作为填答信号
      await Bridge.set(KEYS.result, result);

      this.panel.setStatus(
        answers.length
          ? `完成：回传 ${answers.length} 个答案${errors.length ? `，${errors.length} 个异常` : ''}`
          : `失败：${errors.join('；') || '未解析到答案'}`,
        answers.length ? 'ok' : 'error'
      );

      // 兜底：本轮该开新对话但没开成（快捷键/按钮都失败）时，整页跳转。
      // 此刻本组结果已写入 GM 存储，左侧回填不依赖本页面存活；
      // 新页面加载后会自动接下一组任务。
      const shouldHaveNewChat =
        CONFIG.deepseek.newChatMode === 'group' ||
        (CONFIG.deepseek.newChatMode === 'run' && task.groupIndex === 1);
      if (
        shouldHaveNewChat &&
        this.newChatOk === false &&
        task.groupIndex < task.groupCount
      ) {
        console.info('[CXAI] 800ms 后整页跳转到新对话（清理上下文）');
        setTimeout(() => {
          location.href = 'https://chat.deepseek.com/';
        }, 800);
      }
    }

    async updateTask(taskId, patch) {
      const latest = await Bridge.get(KEYS.task, null);
      if (!latest || latest.taskId !== taskId) return;
      await Bridge.set(KEYS.task, { ...latest, ...patch });
    }

    async failTask(task, err) {
      const message = String(err?.message || err);
      await this.updateTask(task.taskId, {
        status: 'failed',
        error: message,
        resultAt: Date.now(),
      });
      await Bridge.set(KEYS.result, {
        schema: 1,
        taskId: task.taskId,
        groupIndex: task.groupIndex,
        groupCount: task.groupCount,
        answers: [],
        errors: [message],
        rawTexts: [],
        createdAt: Date.now(),
      });
      this.panel.setStatus(`处理失败：${message}`, 'error');
    }

    // ---------------- DeepSeek DOM 定位 ----------------

    /**
     * 开启新对话（点侧边栏的「开启新对话」）。
     * 返回刷新后的输入框引用（点了新对话后 DOM 会重建）。
     */
    async startNewChat(editor) {
      if (CONFIG.deepseek.newChatMode === 'off') return editor;
      try {
        const messages = this.findAssistantMessages();
        if (!messages.length) {
          this.newChatOk = true; // 本来就是干净的
          return editor;
        }

        // 方式一：Ctrl+J（DeepSeek 官方「开启新对话」快捷键，最可靠）
        const hotkeyOk = await this.tryNewChatHotkey();
        if (hotkeyOk) {
          this.newChatOk = true;
          await sleep(600);
          console.info('[CXAI] 已通过 Ctrl+J 开启新对话，本组使用干净上下文');
          return this.findEditor() || editor;
        }

        // 方式二：侧边栏「开启新对话」按钮
        const button = this.findNewChatButton();
        if (button) {
          button.scrollIntoView({ block: 'nearest' });
          button.click();
          const cleared = await waitFor(
            () => (this.findAssistantMessages().length === 0 ? true : null),
            6000,
            200
          );
          if (cleared) {
            this.newChatOk = true;
            await sleep(600);
            console.info('[CXAI] 已点击「开启新对话」，本组使用干净上下文');
            return this.findEditor() || editor;
          }
        }

        // 两种方式都失败 → 本组答完后整页跳转兜底（结果已落库，不受影响）
        this.newChatOk = false;
        const labels = [...document.querySelectorAll('aside button, aside a, nav button, nav a')]
          .filter(isVisible)
          .map((n) => this.getButtonLabel(n))
          .filter(Boolean)
          .slice(0, 10);
        console.warn(
          '[CXAI] Ctrl+J 与「开启新对话」按钮均未生效，本组答完后将整页跳转到新对话。侧边栏可见按钮：',
          labels
        );
        return editor;
      } catch (err) {
        this.newChatOk = false;
        console.warn('[CXAI] 开启新对话失败，本组答完后将整页跳转兜底:', err);
        return editor;
      }
    }

    /**
     * 模拟 Ctrl+J 触发 DeepSeek 的「开启新对话」快捷键。
     * 合成事件不会触发浏览器自身的 Ctrl+J（下载页），只会命中应用监听器。
     */
    async tryNewChatHotkey() {
      try {
        const target = this.findEditor() || document.body;
        try {
          target.focus?.();
        } catch {
          // ignore
        }

        const init = {
          key: 'j',
          code: 'KeyJ',
          keyCode: 74,
          which: 74,
          ctrlKey: true,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          bubbles: true,
          cancelable: true,
          composed: true,
        };

        target.dispatchEvent(new KeyboardEvent('keydown', init));
        target.dispatchEvent(new KeyboardEvent('keyup', init));
        // 有的应用把监听挂在 window/document 上，再补一份
        document.dispatchEvent(new KeyboardEvent('keydown', init));
        document.dispatchEvent(new KeyboardEvent('keyup', init));

        const cleared = await waitFor(
          () => (this.findAssistantMessages().length === 0 ? true : null),
          4000,
          200
        );
        return !!cleared;
      } catch (err) {
        console.warn('[CXAI] Ctrl+J 模拟失败:', err);
        return false;
      }
    }

    findNewChatButton() {
      const nodes = [
        ...document.querySelectorAll(
          'button, a, [role="button"], [data-testid], ' +
            '[class*="new-chat"], [class*="newChat"], [class*="new_chat"]'
        ),
      ].filter((node) => {
        if (!isVisible(node)) return false;
        if (node.closest('.cxai-panel')) return false; // 排除自己的面板
        return true;
      });

      const labelRe = /开启新对话|新建对话|新对话|new\s*chat/i;
      const attrRe = /new[-_]?chat|create[-_]?new|open[-_]?new/i;
      const matches = (node) => {
        const attrs = [
          'aria-label',
          'title',
          'data-testid',
          'href',
          'data-tooltip',
        ]
          .map((a) => String(node.getAttribute?.(a) || ''))
          .join(' ');
        return (
          labelRe.test(this.getButtonLabel(node)) ||
          labelRe.test(attrs) ||
          attrRe.test(`${String(node.className || '')} ${attrs}`)
        );
      };

      // 优先侧边栏里的
      const inSidebar = nodes.filter((node) =>
        node.closest('aside, nav, [class*="sidebar"], [class*="menu"]')
      );
      return inSidebar.find(matches) || nodes.find(matches) || null;
    }

    queryVisible(selector) {
      try {
        return [...document.querySelectorAll(selector)].filter(isVisible);
      } catch {
        return [];
      }
    }

    findEditor() {
      const candidates = this.queryVisible(CONFIG.deepseek.editorSelector);
      if (!candidates.length) return null;

      let best = null;
      let bestScore = -Infinity;

      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        const placeholder =
          el.getAttribute('placeholder') ||
          el.getAttribute('aria-placeholder') ||
          el.getAttribute('data-placeholder') ||
          '';

        let score = rect.width * rect.height;
        if (/deepseek|发送|消息|message|ask/i.test(placeholder)) score += 1e6;
        if (el.isContentEditable) score += 3e5;
        if (el.tagName === 'TEXTAREA') score += 1e5;
        if (el.closest('header, nav, aside')) score -= 5e5;

        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      return best;
    }

    findFileInput() {
      const all = [...document.querySelectorAll(CONFIG.deepseek.fileInputSelector)];
      const imageInputs = all.filter((input) => {
        const accept = String(input.accept || '');
        return !accept || /image/i.test(accept);
      });

      const editor = this.findEditor();
      const scope =
        editor?.closest('form, [class*="composer"], [class*="input"]') || document;
      const nearScope = imageInputs.filter((input) => scope.contains(input));

      return nearScope[0] || imageInputs[0] || all[0] || null;
    }

    async ensureFileInput() {
      let input = this.findFileInput();
      if (input) return input;

      const trigger = this.findUploadButton();
      if (trigger) {
        trigger.click();
        input = await waitFor(() => this.findFileInput(), 2000, 150);
      }
      return input || null;
    }

    findUploadButton() {
      const nodes = this.queryVisible(CONFIG.deepseek.uploadButtonSelector);
      if (nodes.length) return nodes[0];
      return this.findButtonByPattern(/上传|附件|图片|upload|attach|image/i);
    }

    isButtonDisabled(node) {
      if (!node) return true;
      return !!(
        node.disabled ||
        node.getAttribute?.('aria-disabled') === 'true' ||
        /(^|\s)(disabled|is-disabled)(\s|$)/i.test(String(node.className || ''))
      );
    }

    getButtonLabel(node) {
      return [
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('title'),
        node.textContent,
      ]
        .filter(Boolean)
        .join(' ')
        .trim();
    }

    findComposerContainer() {
      const editor = this.findEditor();
      if (!editor) return null;

      let node = editor;
      for (let depth = 0; depth < 8 && node; depth += 1, node = node.parentElement) {
        if (node.querySelectorAll('button, [role="button"]').length >= 2) return node;
      }
      return editor.closest('form');
    }

    findSendButton() {
      const composer = this.findComposerContainer();
      if (composer) {
        const buttons = [...composer.querySelectorAll('button, [role="button"]')].filter(
          isVisible
        );
        const usable = buttons.filter((node) => {
          const label = this.getButtonLabel(node);
          const cls = String(node.className || '');
          return !/上传|附件|图片|upload|attach|image|语音|voice|mic|深度|联网/i.test(
            `${label} ${cls}`
          );
        });

        const labelled = usable.find((node) =>
          /发送|send|submit/i.test(this.getButtonLabel(node))
        );
        if (labelled) return labelled;
        if (usable.length) return usable[usable.length - 1];
      }

      const nodes = this.queryVisible(CONFIG.deepseek.sendButtonSelector);
      if (nodes.length) return nodes[nodes.length - 1];
      return this.findButtonByPattern(/发送|send/i);
    }

    findStopButton() {
      const composer = this.findComposerContainer();
      if (composer) {
        const buttons = [...composer.querySelectorAll('button, [role="button"]')].filter(
          isVisible
        );
        const matched = buttons.find((node) =>
          /停止|stop/i.test(`${this.getButtonLabel(node)} ${String(node.className || '')}`)
        );
        if (matched) return matched;
      }
      const nodes = this.queryVisible(CONFIG.deepseek.stopButtonSelector);
      if (nodes.length) return nodes[0];
      return this.findButtonByPattern(/停止|stop/i);
    }

    findButtonByPattern(pattern) {
      const nodes = [...document.querySelectorAll('button, [role="button"]')].filter(
        isVisible
      );
      return (
        nodes.find((node) => pattern.test(this.getButtonLabel(node))) || null
      );
    }

    attachmentCount() {
      if (!CONFIG.deepseek.attachmentSelector) return 0;
      try {
        return document.querySelectorAll(CONFIG.deepseek.attachmentSelector).length;
      } catch {
        return 0;
      }
    }

    async dataUrlToFile(dataUrl, filename) {
      const matched = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
      if (!matched) throw new Error('图片 Base64 格式错误');

      const mime = matched[1] || 'image/jpeg';
      const isBase64 = !!matched[2];
      const payload = matched[3];

      let blob;
      if (isBase64) {
        const binary = atob(payload);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        blob = new Blob([bytes], { type: mime });
      } else {
        blob = await (await fetch(dataUrl)).blob();
      }

      return new File([blob], filename, { type: mime, lastModified: Date.now() });
    }

    async uploadImages(files, editor) {
      if (!Array.isArray(files) || !files.length) {
        throw new Error('uploadImages 需要至少一张图片');
      }

      const input = await this.ensureFileInput();
      const beforeCount = this.attachmentCount();

      if (input) {
        try {
          const dataTransfer = makeDataTransfer();
          files.forEach((file) => dataTransfer.items.add(file));

          try {
            input.multiple = true;
          } catch {
            // ignore
          }

          input.files = dataTransfer.files;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));

          const found = await this.waitForAttachmentCount(
            beforeCount,
            CONFIG.deepseek.uploadWaitMs + 2000
          );
          console.info(
            '[CXAI] 附件数量：',
            beforeCount,
            '->',
            this.attachmentCount()
          );

          if (!CONFIG.deepseek.attachmentSelector || found) return true;
          console.warn('[CXAI] file input 未产生附件预览，尝试 paste/drop 兜底');
        } catch (err) {
          console.warn('[CXAI] 批量上传失败:', err);
        }
      }

      return this.uploadByPasteOrDrop(files, editor);
    }

    async waitForAttachmentCount(beforeCount, timeoutMs) {
      if (!CONFIG.deepseek.attachmentSelector) {
        await sleep(CONFIG.deepseek.uploadWaitMs);
        return true;
      }
      const found = await waitFor(
        () => (this.attachmentCount() > beforeCount ? true : null),
        timeoutMs,
        200
      );
      if (found) await sleep(600);
      return !!found;
    }

    async uploadByPasteOrDrop(files, editor) {
      const list = Array.isArray(files) ? files : [files];
      if (!list.length) throw new Error('没有可上传的图片');

      const beforeCount = this.attachmentCount();
      const dataTransfer = makeDataTransfer();
      list.forEach((file) => dataTransfer.items.add(file));

      try {
        editor.dispatchEvent(createTransferEvent('paste', dataTransfer, 'ClipboardEvent'));
      } catch (err) {
        console.warn('[CXAI] 图片粘贴失败:', err);
      }

      try {
        const dropTarget =
          editor.closest('[class*="input"], [class*="composer"], form') || editor;
        for (const type of ['dragenter', 'dragover', 'drop']) {
          dropTarget.dispatchEvent(createTransferEvent(type, dataTransfer, 'DragEvent'));
        }
      } catch (err) {
        console.warn('[CXAI] 图片拖放失败:', err);
      }

      await sleep(CONFIG.deepseek.uploadWaitMs);

      if (CONFIG.deepseek.attachmentSelector && this.attachmentCount() <= beforeCount) {
        throw new Error('图片上传失败：未检测到附件预览');
      }
      return true;
    }

    async setEditorText(editor, text) {
      const target = this.findEditor() || editor;

      if (isTextControl(target)) {
        target.focus();
        setNativeValue(target, text);
        dispatchInputChange(target, text);
      } else {
        const ok = await fillContentEditable(target, text);
        if (!ok) throw new Error('无法写入 DeepSeek 输入框');
      }

      await sleep(120);
      const actual = normalizeText(getEditorText(this.findEditor() || target));
      if (!actual.includes(normalizeText(text).slice(0, 20))) {
        throw new Error('提示词写入后校验失败，可能被页面清空');
      }
    }

    async sendEditor(editor) {
      const target = this.findEditor() || editor;
      const currentText = () =>
        normalizeText(getEditorText(this.findEditor() || target));
      const isGenerating = () => !!this.findStopButton();

      const waitForSendResult = (timeoutMs) =>
        waitFor(() => {
          if (!currentText()) return true;
          if (isGenerating()) return true;
          return null;
        }, timeoutMs, 250);

      let button = this.findSendButton();
      if (button && this.isButtonDisabled(button)) {
        button = await waitFor(() => {
          const current = this.findSendButton();
          return current && !this.isButtonDisabled(current) ? current : null;
        }, Number(CONFIG.deepseek.sendEnableTimeoutMs) || 60000, 200);
      }

      if (button) {
        button.scrollIntoView({ block: 'nearest' });
        button.click();
      } else {
        console.warn('[CXAI] 未找到发送按钮，改用 Enter');
      }

      await sleep(400);
      if (await waitForSendResult(20000)) return;

      try {
        target.focus();
      } catch {
        // ignore
      }
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(
          new KeyboardEvent(type, {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          })
        );
      }

      await sleep(300);
      if (await waitForSendResult(10000)) return;

      const err = new Error('消息未能发送，请检查 sendButtonSelector');
      err.fatal = true;
      throw err;
    }

    findAssistantMessages() {
      try {
        let nodes = [
          ...document.querySelectorAll('.ds-markdown, [class*="ds-markdown"]'),
        ].filter(isVisible);

        if (!nodes.length) {
          nodes = [...document.querySelectorAll(CONFIG.deepseek.assistantMessageSelector)]
            .filter(isVisible);
        }

        // 排除自己的提示词（里面带示例 JSON，容易误判）
        nodes = nodes.filter(
          (el) => !/你是严谨的做题助手|输出要求（必须严格遵守）|本组题目清单/.test(el.innerText)
        );

        nodes = removeNestedElements(nodes);
        return nodes.sort((a, b) =>
          a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
        );
      } catch {
        return [];
      }
    }

    snapshotAssistant() {
      const messages = this.findAssistantMessages();
      const last = messages[messages.length - 1];
      return {
        count: messages.length,
        lastText: last ? normalizeText(getEditorText(last)) : '',
      };
    }

    async waitForReply(before, validator = null) {
      const start = Date.now();
      let lastText = before.lastText;
      let stableSince = 0;
      let lastValidatedText = '';

      while (Date.now() - start < CONFIG.deepseek.replyTimeoutMs) {
          if (this.abortRequested) {
            const err = new Error('任务已被手动停止');
            err.fatal = true;
            throw err;
          }

          await sleep(200);

          const messages = this.findAssistantMessages();
          const latest = messages[messages.length - 1];
          if (!latest) continue;

          const text = normalizeText(getEditorText(latest));
          const hasNewMessage = messages.length > before.count || text !== before.lastText;
          if (!hasNewMessage || !text) continue;

          if (text !== lastText) {
            lastText = text;
            stableSince = Date.now();
            continue;
          }

          // 还在生成时不结束
          if (this.findStopButton()) {
            stableSince = Date.now();
            continue;
          }

          // 思考阶段只有“正在思考…”，文本不增长
          if (/正在思考|思考中|Thinking/i.test(text) && !/\[|\{/.test(text)) {
            stableSince = Date.now();
            continue;
          }

          if (!stableSince) stableSince = Date.now();
          const stableMs = Date.now() - stableSince;
          if (stableMs < CONFIG.deepseek.replyStableMs) continue;

          if (validator && text !== lastValidatedText) {
            lastValidatedText = text;
            if (validator(text)) return text;
          } else if (!validator) {
            return text;
          }

          const elapsed = Date.now() - start;
          const graceMs = Number(CONFIG.deepseek.replyGraceMs) || 15000;
          const minWaitMs = Number(CONFIG.deepseek.minReplyWaitMs) || 60000;

          // 文本已稳定但 JSON 还缺题号：再宽限一段时间，但至少等够 minReplyWaitMs
          if (elapsed >= minWaitMs && stableMs >= CONFIG.deepseek.replyStableMs + graceMs) {
            return text;
          }
      }

      throw new Error(
        `等待 DeepSeek 回复超时（${Math.round(CONFIG.deepseek.replyTimeoutMs / 1000)} 秒）`
      );
    }

    buildPrompt(group, groupIndex, groupCount) {
      const images = Array.isArray(group.images) ? group.images : [];
      const texts = Array.isArray(group.texts) ? group.texts : [];
      const labels = CONFIG.cx.typeLabels;

      const orderList = images
        .map((image, i) => `第 ${i + 1} 张图 → id=${image.questionId}`)
        .join('\n');

      // 文字题：题干、选项、空数全部给全，模型不需要猜
      const textBlocks = texts
        .map((t) => {
          const label = labels[t.type] || t.type;
          const lines = [`- id=${t.id}，题型=${t.type}（${label}）`];
          lines.push(`  题干：${t.text || '（见选项）'}`);
          if (t.options) lines.push(`  选项：\n${t.options}`);
          if (t.blankCount > 1) lines.push(`  本题共 ${t.blankCount} 个空`);
          return lines.join('\n');
        })
        .join('\n');

      // 图片题：模型自己看，这里只交代 id 和题型
      const imageList = (group.questions || [])
        .filter((q) => q.useImage)
        .map((q) => {
          const label = labels[q.type] || q.type;
          const kindNote = q.kind === 'unsupported' ? '（此题型会跳过，可简单作答）' : '';
          return `- id=${q.id}，题型=${q.type}（${label}）${kindNote}`;
        })
        .join('\n');

      const parts = [];

      if (images.length && texts.length) {
        parts.push(
          '你是严谨的做题助手。本组题目分两部分：一部分以文字给出，一部分以图片给出，请全部作答。'
        );
      } else if (images.length) {
        parts.push('你是严谨的做题助手。请阅读随消息一次性上传的所有图片，逐张完成其中的题目。');
      } else {
        parts.push('你是严谨的做题助手。本组题目全部以文字给出，请逐题完成。');
      }

      parts.push(
        `这是第 ${groupIndex + 1}/${groupCount} 组，共 ${
          (group.questions || []).length
        } 道题（文字 ${texts.length} 题、图片 ${images.length} 题）。`
      );

      if (images.length) {
        parts.push(
          '',
          '图片与题目 id 的对应关系（按上传顺序，每张图只有一道题）：',
          orderList,
          '',
          '图片题清单：',
          imageList
        );
      }

      if (texts.length) {
        parts.push('', '文字题（完整题目如下）：', textBlocks);
      }

      parts.push(
        '',
        '注意：文字题按给出的题干和选项作答；图片题逐图作答；不要合并题目，不要跳过任何 id。',
        '',
        '输出要求（必须严格遵守）：',
        '1. 只输出一个 JSON 数组，不要 Markdown 代码块，不要任何解释，不要使用中文引号。',
        '2. 数组元素格式：{"id":1,"type":"single","answer":"A"}',
        '3. type 只能是：single、multiple、judge、fill、subjective。',
        '4. single：answer 只填选项字母，如 "A"（用上面给出的选项字母）。',
        '5. multiple：answer 用字母数组，如 ["A","C"]。',
        '6. judge：answer 只填 "T" 或 "F"（T=对/正确，F=错/错误）。',
        '7. fill：answer 用字符串数组，按空顺序，如 ["第一空","第二空"]；只有一个空也用数组。',
        '8. subjective：answer 填完整作答文本，不要只写要点。',
        '9. 必须覆盖本组每一个 id；确实无法作答时 answer 设为 null，但 id 仍要保留。',
        '',
        '示例（仅示意格式）：',
        '[{"id":1,"type":"single","answer":"A"},' +
          '{"id":2,"type":"multiple","answer":["A","C"]},' +
          '{"id":3,"type":"judge","answer":"T"},' +
          '{"id":4,"type":"fill","answer":["答案1","答案2"]},' +
          '{"id":5,"type":"subjective","answer":"完整答案文本"}]'
      );

      return parts.join('\n');
    }

    // ---------------- 回复 JSON 解析 ----------------

    parseGroupAnswers(reply, group) {
      const expectedIds = group.questions.map((q) => q.id);
      const candidates = this.extractJsonCandidates(reply);

      let best = null;
      let bestScore = -1;

      for (const candidate of candidates) {
        const payloads = [candidate];
        try {
          payloads.push(candidate.replace(/,\s*([}\]])/g, '$1'));
        } catch {
          // ignore
        }
        try {
          payloads.push(this.repairJsonText(candidate));
        } catch {
          // ignore
        }

        for (const raw of payloads) {
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            continue;
          }

          const normalized = this.normalizeAnswerPayload(parsed, expectedIds);
          if (!normalized) continue;

          const score =
            normalized.filter((item) => expectedIds.includes(item.id)).length * 10 +
            normalized.length;

          // 分数相同取后面的候选，通常是模型最后给出的正式答案
          if (score >= bestScore) {
            best = normalized;
            bestScore = score;
          }
        }
      }

      if (!best) throw new Error('无法从回复中解析出 JSON 答案数组');

      // 模型可能把每组都写成 1/2/3：整组没命中期望 id 且数量一致时按顺序重映射
      const hasAnyExpectedId = best.some((item) => expectedIds.includes(item.id));
      if (!hasAnyExpectedId && best.length === expectedIds.length) {
        best = best.map((item, index) => ({ ...item, id: expectedIds[index] }));
      }

      const answerMap = new Map(best.map((item) => [item.id, item]));
      const missing = expectedIds.filter((id) => !answerMap.has(id));

      return {
        answers: best.filter((item) => expectedIds.includes(item.id)),
        missing,
      };
    }

    /** 修模型常见的非法 JSON：字符串内裸换行、末尾多余逗号 */
    repairJsonText(raw) {
      let output = '';
      let inString = false;
      let escaped = false;

      for (let i = 0; i < raw.length; i += 1) {
        const char = raw[i];

        if (inString) {
          if (escaped) {
            output += char;
            escaped = false;
            continue;
          }
          if (char === '\\') {
            output += char;
            escaped = true;
            continue;
          }
          if (char === '"') {
            output += char;
            inString = false;
            continue;
          }
          if (char === '\n') {
            output += '\\n';
            continue;
          }
          if (char === '\r') continue;
          if (char === '\t') {
            output += '\\t';
            continue;
          }
          output += char;
          continue;
        }

        if (char === '"') inString = true;
        output += char;
      }

      return output.replace(/,\s*([}\]])/g, '$1');
    }

    extractJsonCandidates(text) {
      const source = String(text || '').replace(/```(?:json)?/gi, '').replace(/```/g, '');
      const candidates = [];

      for (let i = 0; i < source.length; i += 1) {
        const first = source[i];
        if (first !== '[' && first !== '{') continue;

        let depth = 0;
        let inString = false;
        let quote = '';
        let escaped = false;

        for (let j = i; j < source.length; j += 1) {
          const char = source[j];

          if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === quote) inString = false;
          } else if (char === '"' || char === "'") {
            inString = true;
            quote = char;
          } else if (char === '[' || char === '{') {
            depth += 1;
          } else if (char === ']' || char === '}') {
            depth -= 1;
            if (depth === 0) {
              candidates.push(source.slice(i, j + 1));
              i = j;
              break;
            }
          }
        }
      }

      return candidates;
    }

    normalizeAnswerPayload(payload, expectedIds) {
      let items = null;

      if (Array.isArray(payload)) {
        items = payload;
      } else if (payload && typeof payload === 'object') {
        if (Array.isArray(payload.answers)) items = payload.answers;
        else if (Array.isArray(payload.data)) items = payload.data;
        else if (
          payload.id != null ||
          payload.qid != null ||
          payload.number != null ||
          payload.题号 != null
        ) {
          items = [payload];
        } else {
          const keys = Object.keys(payload).filter((key) =>
            Number.isFinite(Number(String(key).match(/\d+/)?.[0]))
          );
          if (keys.length) items = keys.map((key) => ({ id: key, answer: payload[key] }));
        }
      }

      if (!items) return null;

      const result = [];
      let sequential = 0;

      for (const item of items) {
        if (item == null) continue;

        if (typeof item === 'string' || typeof item === 'number') {
          const id = expectedIds[sequential];
          if (id == null) continue;
          sequential += 1;
          result.push({ id, answer: item });
          continue;
        }

        if (typeof item !== 'object') continue;

        const rawId = item.id ?? item.qid ?? item.number ?? item.题号 ?? item.question;
        const parsedId =
          rawId == null
            ? expectedIds[sequential]
            : typeof rawId === 'number'
              ? rawId
              : Number(String(rawId).match(/\d+/)?.[0]);

        if (rawId == null) sequential += 1;
        if (!Number.isFinite(parsedId)) continue;

        const answer =
          item.answer ?? item.answers ?? item.value ?? item.content ?? item.result ?? item.答案;
        if (answer === undefined) continue;

        result.push({ id: parsedId, type: item.type ?? item.题型, answer });
      }

      return result.length ? result : null;
    }
  }

  // ======================= 启动 =======================

  // 后台保活最先安装（计时器劫持要赶在所有轮询/心跳启动之前）
  KeepAlive.init();

  if (IS_DEEPSEEK) {
    new DeepSeekAgent().start();
  } else {
    new CXAgent().start();
  }
})();
