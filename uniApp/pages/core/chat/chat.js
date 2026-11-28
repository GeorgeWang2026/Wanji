/* ============================================================
 * 首页 · 对话（对应 xiaoxuan.html 的聊天主流程）
 * ------------------------------------------------------------
 * 主流程：输入问题 → 关联排盘 → 积分确认/扣减 → /chat → Markdown 渲染 → 可选语音播报
 * 语音输入：录音 → /speech/asr → 回填输入框
 *
 * 与网页版的关键差异（详见 uniApp/README.md）：
 *   - 所有 DOM 操作改为 setData + WXML 绑定
 *   - Web Speech API → wx.getRecorderManager + 后端 ASR
 *   - speechSynthesis → wx.createInnerAudioContext + 后端 TTS
 *   - localStorage → wx.setStorageSync
 *   - 语音识别后不自动发送（涉及扣积分，交回用户确认）
 * ============================================================ */
var api = require('../../../utils/api.js');
var env = require('../../../utils/env.js');
var md = require('../../../utils/markdown.js');
var tts = require('../../../utils/tts.js');
var asr = require('../../../utils/asr.js');
var paipanUtil = require('../../../utils/paipan.js');
var avatarMouth = require('../../../utils/avatar-mouth.js');
var freeTalk = require('../../../utils/free-talk.js');   // DF-97：头像连续对话通道（WebSocket 流式播报）
var QUOTES = require('../../../data/quotes.js');   // DF-64：等待期/空闲期金句池（自动生成）
// DF-67：证券条件池（仅当当前线程关联了证券信息卡片时并入轮播）；缺失/为空/解析失败自动降级为主力池
var QUOTES_STOCK = [];
try { QUOTES_STOCK = require('../../../data/quotes-stock.js') || []; } catch (e) { QUOTES_STOCK = []; }
if (!Array.isArray(QUOTES_STOCK)) QUOTES_STOCK = [];
var quickQA = require('../../../utils/quick-qa.js');   // DF-81：首页快捷问题池（关联证券后自动带证券名）
var FEATURES = require('../../../utils/features.js');   // 送审期隐藏功能总开关（八字详情/卦典）

// 页面路径映射（目录分层后：core 证券+对话 / assist 奇门梅花 / occult 八字卦典隐藏）
var SKILL_PAGE = {
  qimen: '/uniApp/pages/assist/qimen/qimen',
  meihua: '/uniApp/pages/assist/meihua/meihua',
  bazi: '/uniApp/pages/occult/bazi/bazi',
  gua: '/uniApp/pages/occult/gua/gua',
  inspire: '/uniApp/pages/core/inspire/inspire'
};

// 与 assistant-widget.js 的 XIAOXUAN_DEFAULT_SYSTEM 保持一致
var SYSTEM_PROMPT = '你是万机决策助手，九天玄女化身的智能助手。你同时擅长：健康咨询、学业辅导、工作助理、情感顾问、战略决策。'
  + '回复温柔聪慧，中文，简洁友好。'
  + '若用户是在分析页面，你可以调用奇门遁甲/梅花易数等传统分析工具来辅助判断。'
  + '所有输出仅作传统文化交流与趣味参考，不构成任何决策或投资建议。';

// FB-48：积分确认框点「取消」后走免费引导对话（不扣积分、按免费流口径落库（DF-72））
var GUIDANCE_PROMPT = '本轮为免费引导，未扣除积分、未做深度分析。'
  + '请用温柔简洁的中文说明这一点，并针对用户的问题指出哪些信息还不够具体，'
  + '给出 2-3 条可执行建议；若用户缺少出生信息，提示其前往「个人中心 → 我的档案」补充生日；'
  + '若问题与证券相关，提示其先去证券页添加关注标的；不要承诺任何确定性结论，并说明内容仅供传统文化交流与趣味参考。';

var MSG_SEQ = 0;

// FB-47：判空/过短阈值（按 trim 后字符数）；集中定义，便于统一调整
var SHORT_TEXT_MIN = 1;
var SHORT_TEXT_MAX = 3;

// D-02：对讲模式（长按麦克风）口径——松手先给可改可确认的倒计时，极短内容不自动发
var PTT_SEND_SECONDS = 5;   // 与自由对话那套发送倒计时同一口径：5 秒
var PTT_MIN_CHARS = 2;      // 1 个字以下（含 1 个字）不自动发送，留在待发区让人改

// 误触保护：这台机器上「点一下」和「按住说话」必须是两条路。
// 按下先只记时间，按住超过 PTT_HOLD_MIN_MS 才建通道、起录音；
// 没到门槛就松手＝误触，不建 WS、不起录音、不弹任何错。
var PTT_HOLD_MIN_MS = 300;
// 第二道门：整段按住/录音时长不到这个数、又没识别出字＝这句没说成，静默收尾，绝不上传
var PTT_TALK_MIN_MS = 800;

// DF-63：等待期思考提示语三组词库（照抄 xiaoxuan.html _THINK_VERBS/_THINK_OBJS/_THINK_TAILS，各 6 条，组合 216）
var THINK_VERBS = ['正在分析', '正在思考', '正在整理', '正在琢磨', '正在核对', '正在洞察'];
var THINK_OBJS = ['你的问题', '其中的趋势', '这件事的走向', '潜在的变量', '背后的格局', '关键的节点'];
var THINK_TAILS = ['，请稍候', '，请稍待片刻', '，很快就好', '，稍等一下', '，正在为你准备', '，请耐心等待'];
var HINT_GAP_MS = 300;                       // 提示语句间间隔（对齐网站 2431-2448）
var HINT_SAFETY_MS = 5 * 60 * 1000;          // 等待期安全上限 5 分钟（对齐网站 _awaitingReplySafety）
var HINT_TEXT_ONLY_MS = 2000;                // ttsOn=false 时按字数兜底的基础时长
var IDLE_HINT_MS = 6000;                     // DF-64：空闲期纯文字轮播节奏（6 秒/句）

// 与 assistant-widget.js 的 XB_AVATAR_CONFIGS 保持一致（网页版 4 个智能体头像）
var AVATARS = [
  { file: '/avatar/xiaoxuan_1.png', name: '神机子' },
  { file: '/avatar/xiaoxuan_21.png', name: '天机子' },
  { file: '/avatar/xiaoxuan_3.png', name: '灵机子' },
  { file: '/avatar/xiaoxuan_2.gif', name: '天机子' },
  { file: '/avatar/xiaoxuan_31.gif', name: '灵机子' },
  { file: '/avatar/xiaoxuan_4.jpg', name: '时机子' }
];

// 档案关系字典（与 qimen-1/static/yishu.js RELATION_MAP 及后端 archives._RELATIONSHIPS 一致）
// key 上送后端，中文用于 picker 展示；数组顺序即 picker 顺序
var RELATION_KEYS = ['self', 'spouse', 'child', 'parent', 'sibling', 'grandparent', 'grandchild',
  'friend', 'colleague', 'classmate', 'teacher', 'student', 'other'];
var RELATION_LABELS = {
  self: '自己', spouse: '配偶', child: '子女', parent: '父母', sibling: '兄弟姐妹',
  grandparent: '祖辈', grandchild: '孙辈', friend: '朋友', colleague: '同事',
  classmate: '同学', teacher: '老师', student: '学生', other: '其他'
};
var RELATION_LABELS_ARR = RELATION_KEYS.map(function (k) { return RELATION_LABELS[k]; });
var ARCH_GENDER_OPTIONS = ['请选择性别', '男', '女'];
var ARCH_DEFAULT_RELATION_IDX = RELATION_KEYS.indexOf('other');

// DF-81：首页快捷问题改为动态池（utils/quick-qa.js），不再写死三条

// 技能 key → 展示名（/credits/questions 的 usages[].tool 即这几个 key）
var TOOL_LABELS = { qimen: '奇门遁甲', bazi: '干支历法', meihua: '梅花易数', stock: '投资', inspire: '灵感' };
// 技能卡片图标/配色（照抄参考页 _paipanCardHtml 的 toolMeta）
var TOOL_CHIPS = {
  qimen: { icon: '☯', cls: 'qm' },
  bazi: { icon: '历', cls: 'bazi' },
  meihua: { icon: '☰', cls: 'meihua' },
  stock: { icon: '📈', cls: 'stock' },
  inspire: { icon: '💡', cls: 'inspire' }
};

/** 参考页 _xbFeishuBtnHtml 的三种文案 */
function feishuLabel(url, state) {
  if (url) return '📄 报告 ↗';
  if (state === 'off') return '📄 报告（未配置）';
  return '📄 报告';
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

/** 参考页置顶区 header 时间带年份：toLocaleString('zh-CN',{year,month,day,hour,minute}) */
function fmtFullTime(v) {
  if (!v) return '';
  var d = new Date(String(v));
  if (isNaN(d.getTime())) return String(v);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

/** 参考页 bound-tag 只显示「图标 + 原始信息」（DF-43）：奇门/梅花/八字=公历时间，证券=名称代码 */
function chipDetail(type, entry) {
  var m = (entry && entry.meta) || {};
  var pl = (entry && entry.payload) || {};
  function fmt(yy, mm, dd, hh, mi) {
    if (!yy) return '';
    return yy + '-' + pad2(mm) + '-' + pad2(dd) + ' ' + pad2(hh || 0) + ':' + pad2(mi || 0);
  }
  if (type === 'qimen') {
    var st = pl.solar_time || {};
    return fmt(st.y || m.y, st.m || m.m, st.d || m.d,
      st.h != null ? st.h : m.h, st.mi != null ? st.mi : m.mi);
  }
  if (type === 'bazi') {
    return fmt(pl.py || m.y, pl.pm || m.m, pl.pd || m.d,
      pl.ph != null ? pl.ph : m.h, pl.pmi != null ? pl.pmi : m.mi);
  }
  if (type === 'meihua') {
    var t = m.time || {};
    return fmt(t.y, t.m, t.d, t.h, t.mi);
  }
  if (type === 'stock') {
    var s = (entry && entry.stock) || {};
    return s.name ? (s.name + (s.code ? ' ' + s.code : '')) : '';
  }
  return '';
}

/** 后端 iso_utc → 参考页 toLocaleString('zh-CN',{month,day,hour,minute}) 的 "MM/DD HH:mm" */
function fmtTime(v) {
  if (!v) return '';
  var d = new Date(String(v));
  if (isNaN(d.getTime())) return String(v);
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** DF-140：按天时间线的日期标签——今天/昨天/M月D日（date=all 显示「全部」） */
function fmtDayLabel(day) {
  if (!day) return '';
  if (day === 'all') return '全部';
  var parts = String(day).split('-');
  if (parts.length !== 3) return String(day);
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  if (isNaN(d.getTime())) return String(day);
  var now = new Date();
  function dayStart(x) { return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(); }
  var diff = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

/** DF-140：时间线只显示时刻 HH:mm（日期由上方日期标签交代；兼容秒/毫秒时间戳与 ISO 串） */
function fmtClock(v) {
  if (!v) return '';
  var d;
  if (typeof v === 'number') {
    d = new Date(v < 1e12 ? v * 1000 : v);
  } else {
    d = new Date(String(v));
  }
  if (isNaN(d.getTime())) return String(v);
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 参考页 _chatState.items 同时包含根与追问（追问 target_id = 根 id）；
 *  分页「还剩 N 条」按 items.length 计算，这里同样把已加载追问计入。 */
function countShown(list) {
  var n = 0;
  (list || []).forEach(function (r) { n += 1 + ((r.followups || []).length); });
  return n;
}

function app() { return getApp(); }
function nowStr() {
  var d = new Date();
  function p(n) { return n < 10 ? '0' + n : '' + n; }
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

Page({
  data: {
    messages: [],
    input: '',
    inputCursor: -1,       // DF-58：输入框光标位置
    canClear: false,       // DF-58：输入框是否有可清空内容
    sending: false,
    typing: false,
    typingText: '正在起盘…',
    scrollTo: '',
    balance: null,
    loggedIn: false,
    userName: '',
    chips: [],
    skillActive: { qimen: false, bazi: false, meihua: false, stock: false },
    subCards: [],          // 语音/文字提问后，后端回传的排盘技能卡片（查看深度解读入口）
    ttsOn: true,
    speaking: false,
    recording: false,
    recSeconds: 0,
    showLogin: false,
    loginUser: '',
    loginPwd: '',
    loginPwd2: '',
    loginName: '',
    authMode: 'login',   // login | register（对应参考页 auth-tabs）
    authError: '',
    apiOrigin: '',
    /* ---- 个人中心（对应参考页 #profileModal） ---- */
    showProfile: false,
    userId: '',
    profileName: '',          // DF-62：昵称（nickname > display_name > username）
    profileAvatar: '',        // DF-62：头像 URL（空则显示占位符）
    nicknameEditing: false,   // DF-62：昵称就地编辑态
    nicknameDraft: '',        // DF-62：昵称编辑草稿
    /* ---- 我的档案（DF-56：内嵌全屏层，列表 + 新增/编辑，不新增页面 / 不改 app.json） ---- */
    showArchives: false,
    showArchiveEditor: false,
    archives: [],
    archivesLoading: false,
    archSaving: false,
    archEditing: null,            // 正在编辑的档案对象；null = 新增
    archGenderIndex: 0,           // 0 = 未选择，1 = 男，2 = 女
    archRelationIndex: ARCH_DEFAULT_RELATION_IDX,
    genderOptions: ARCH_GENDER_OPTIONS,
    relationLabels: RELATION_LABELS_ARR,
    archForm: { nickname: '', gender: '', relationship: 'other', birth_year: '', birth_month: '', birth_day: '', birth_hour: '', birth_minute: '' },
    /* ---- 我的积分（DF-57：内嵌全屏层，混合流水，不新增页面 / 不改 app.json） ---- */
    showCredits: false,
    ledgerItems: [],
    ledgerLoading: false,
    ledgerLoadingMore: false,
    ledgerError: '',
    ledgerTotal: 0,
    ledgerPage: 0,
    ledgerPageSize: 20,
    creditsBalance: null,
    creditsTodayUsed: 0,
    /* ---- 积分消耗确认（对应参考页自绘对话框） ---- */
    costOpen: false,
    costCredits: paipanUtil.DEEP_READING_COST,
    costTypesText: '',
    /* ---- 删除确认（参考页浅色自绘确认框） ---- */
    delOpen: false,
    delIdx: -1,
    delKind: 'record',           // record | root | followup
    delId: '',
    delText: '',
    /* ---- 界面状态（对齐 xiaoxuan.html 布局） ---- */
    statusBarH: 0,
    topOpen: true,
    pinnedOpen: true,     // DF-72：问题列表（您的问题）展开/折叠状态
    ttsMin: false,        // DF-72：AI 语音播报卡片最小态（与问题列表互斥）
    inputOpen: false,
    showHistory: false,
    /* FB-51：咨询记录未读回复数（数字角标，来自 storage 「unread_replies:<uid>」） */
    historyUnread: 0,
    /* ---- 深度解读全屏层（FB-44 技能标签 / DF-54 主问题与追问，共用同一层） ---- */
    showSkillAnalysis: false,
    skillAnalysisState: '',      // loading | ready | error | none
    skillAnalysisMsg: '',
    skillAnalysisHtml: '',
    skillAnalysisTitle: '深度解读',
    activeAnalysisSource: '',    // analysis（analysis_result）| answer（问题记录里的 answer）
    // 咨询记录：服务端 question_records 列表（/credits/questions），页面以此为准
    historyRecords: [],
    // 本次会话按消息聚合出的临时卡片，仅用于接口未返回/失败时的即时展示
    sessionRecords: [],
    historyLoading: false,
    historyLoadingMore: false,
    historyError: '',
    historyAppendError: '',
    historyTotal: 0,
    historyShown: 0,
    historyPage: 0,
    historyPageSize: 5,
    lastQuestion: '',
    /* ---- 顶部咨询面板（参考页 #panelTop：pinnedContext / sentPreview / ttsLines） ---- */
    pinned: null,          // { id, timeText, question, feishuUrl, followups[] }
    sentVisible: false,    // #sentPreview
    sentContent: '',
    sentFeishuUrl: '',
    hintQuote: null,       // DF-64：等待期当前金句 { text, author, translation }；思考语时为 null
    idleQuote: null,       // DF-64：空闲期顶部轮播金句 { text, author, translation }
    inputFocus: false,     // DF-64：输入框是否聚焦（空闲轮播暂停条件之一）
    ttsText: '',           // #ttsLines 字幕内容
    ttsLabel: '万机决策助手',
    examples: [],          // DF-81：由 refreshQuickQAs 动态生成
    examplesStock: false,  // DF-81：是否处于证券态（📈 前缀 + 高亮）
    avatarIdx: 0,
    avatarSrc: '',
    avatarErr: false,
    /* ---- 头像口型（DF-55：播报时嘴部缩放动画，定位照抄 XB_AVATAR_CONFIGS） ---- */
    mouthRect: null,       // {left,top,width,height} 百分比；null 则不渲染口型层
    mouthSx: 1,            // 口型横向缩放
    mouthSy: 1,            // 口型纵向缩放
    /* ---- DF-97：头像连续对话通道（不建正式提问、不计费） ---- */
    freeTalk: false,       // 通道是否开启
    ftUserText: '',        // 用户最近一句话（网站 #pcEmptyHint / _ulSet 口径）
    ftTextLong: false,     // DF-110：识别文字超过约 6 行 → 固定高度、框内滚
    ftScrollTop: 0,        // DF-110：每次刷新往上加，让滚动条跟到最后一行
    ftCharCount: 0,        // DF-115：已攒＋正在说的总字数（显示在框外左下角）
    ftCountdown: '',       // 用户文字区尾部的发送倒计时（小字，空 = 不显示）
    ftStatus: '',          // 通道状态文案（正在连接/思考/回答…）
    ftPhase: '',           // connecting | listening | thinking | speaking（光圈/脉冲判定用）
    ftTurnHint: false,     // DF-103：「可以开始说话了」提示是否显示（麦克风闪烁动效开关）
    /* ---- D-02：对讲模式（长按麦克风；与头像自由对话两条路并行打磨）---- */
    pttMode: false,        // 对讲态：界面只留下方文字区 + 上方回复区，输入/咨询面板都不展开
    pttDraft: '',          // 松手后的待发文字（可改；倒计时到点自动发）
    pttCountdown: 0,       // 发送倒计时剩余秒（0 = 不计时）
    pttSentText: '',       // 已发出的那句（保留到下一次按下麦克风才清空）
    pttSentMark: false,    // 是否已在下方标「已发送」
    pttReplies: [],        // 对讲收到的回复，按到达顺序逐条追加（可回看）
    pttAnchor: '',         // 回复区滚动锚点
    pttHint: '',           // 待发区状态（太短没发 / 识别中…）
    /* ---- DF-72：免费引导流（取消扣费后）手动确认进入深度解读 ---- */
    freeMode: false,       // 是否处于免费引导流（未付费、无 rootQuestionId）
    freeQuestion: '',      // 免费流最近一句问题（CTA 复用，无需重输）
    deepReadingCost: 1,    // 单次深度解读积分（= paipanUtil.DEEP_READING_COST，CTA 展示用）
    /* ---- DF-104：智能体会话（/agent/sessions/ensure）+ 会话问题列表 + 置顶草稿 ---- */
    agentSessionId: '',    // 当前智能体会话 id（页面进入即建立）
    sessionLog: [],        // 当前会话消息流（/agent/session/messages，时间正序）
    sessionLogLoading: false,
    /* ---- DF-140：会话记录按天时间线 ---- */
    sessionDays: [],       // 有记录的日子（新的在前，[{date, label, count, active}]）
    sessionDate: '',       // 当前查看的日期（YYYY-MM-DD；空 = 服务端默认今天）
    sessionHasMore: false, // 当前这一天还有更早的消息
    sessionNextBeforeSeq: '', // 往前翻的游标（服务端 next_before_seq）
    showSessionLog: false, // 会话记录全屏页
    deepDraft: '',         // 置顶「当前问题」草稿文本（DEEP_DRAFT 通知写入）
    deepDraftVersion: 0,   // 草稿版本号（放弃/编辑用 CAS）
    showDeepDraft: false,  // 草稿确认区是否显示（自由对话区顶部）
    deepDraftEditing: false, // DF-125：草稿就地编辑态（点文字进入，失焦自动保存）
    deepDraftEdit: '',       // DF-125：编辑中的临时文本
    rootQuestion: '',        // DF-127：进页面恢复出来的根问题（确认区显示它，不再摆上一轮草稿）
  },

  /* ---------------- 生命周期 ---------------- */
  onLoad: function (options) {
    this._pendingNewArchive = !!(options && options.openNewArchive);
    var u = api.readUser();
    var statusBarH = 0;
    try {
      var info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarH = info.statusBarHeight || 0;
    } catch (e) { /* 忽略 */ }

    // 默认开启自动播报；用户长按关闭后写入 globalData，本次运行内保持
    var g0 = app().globalData;
    if (g0 && typeof g0.ttsOn !== 'boolean') g0.ttsOn = true;

    this.setData({
      loggedIn: !!u,
      userName: u ? u.name : '',
      userId: u ? String(u.uid || '') : '',
      profileName: u ? u.name : '',
      apiOrigin: env.getApiOrigin(),
      ttsOn: !(g0 && g0.ttsOn === false),
      statusBarH: statusBarH,
      avatarSrc: env.getApiOrigin() + AVATARS[0].file,
      deepReadingCost: paipanUtil.DEEP_READING_COST
    });
    this._applyMouthRect(AVATARS[0].file);
    // DF-72：清理旧版本残留的免费流本地键（只删不读、不迁移；当前版本不再写这些键）
    this._cleanLegacyFreeKeys();
    this.rootQuestionId = null; // question_records 根记录 id（追问免费）
    this.questionId = null;     // 本轮 question_records.id（consume 返回，/chat 回写答案用）
    this.chatMsgId = null;      // 上一条回复的 chat_messages.id（作为追问的 target_id）
    this.autoMetas = [];        // 本轮兜底自动起的盘
    this._ttsText = '';         // 最近一条被播报的文本（暂停后恢复用）
    this._formalTts = false;    // DF-72：当前播报是否为正式解读（播完/打断后收尾）
    this.freeQuestionId = null; // DF-72：免费引导记录 id（后端落库 free 后返回，付费时 reuse）
    this.freeVersion = null;    // DF-72：该免费记录 version（409 乐观锁重试用）
    this._freeCtaIntent = false;// DF-72：本次 startFlow 由免费流 CTA 触发（取消时不重进免费流）
    this._deepDraftIntent = false;// DF-72：本次 startFlow 由 DEEP_DRAFT 通知直连触发（取消时停在当前对话）
    this.agentSessionId = null;   // DF-104：当前智能体会话 id（instance，区别于 data 展示）
    this._draftMuted = true;      // DF-127：进门先静默旧草稿帧，用户开口/发问后解除
    // DF-63/DF-64：等待期提示语轮播状态（单一实例，全页唯一）
    this._hintActive = false;
    this._hintEpoch = 0;
    this._hintTimer = null;
    this._hintSafety = null;
    this._hintResolve = null;
    this._hintSeq = 0;
    this._quotePool = [];
    this._stockPool = (QUOTES_STOCK || []).slice(); // DF-67：证券池源（静态，缺失时为空数组）
    this._stockHintPool = [];    // DF-67：等待期可用的证券池副本（每轮重置）
    this._stockLinked = false;   // DF-67：当前是否启用证券条件池（绑定存在 OR usages 含 stock）
    this._usagesStock = false;   // DF-67：线程 usages 是否含 stock（历史信号）
    this._prevBoundStock = false; // DF-67：上一次同步时的绑定状态（用于识别显式解绑）
    this._hintOwner = null;      // 'waiting' | 'idle' | null（互斥）
    this._idleTimer = null;
    this._idleIdx = 0;

    var self = this;
    tts.setStateCallback(function (state) {
      var speaking = state === 'playing';
      self.setData({ speaking: speaking });
      if (speaking) {
        self._startMouth();
        // DF-72：正式解读播报时问题列表自动折叠（自由对话区与问题列表互斥）；
        //        收尾引导语播报时 _formalTts 已置 false，不再折叠，保持解读结束后的展开态
        if (self._formalTts) {
          self.setData({ pinnedOpen: false, ttsMin: false });
        }
      } else {
        self._stopMouth();
      }
      // DF-63：一句等待提示语播完 → 释放挂起的 promise，推进下一句
      if (state === 'end' && self._hintResolve) {
        var r = self._hintResolve; self._hintResolve = null; r();
      }
      // DF-72：正式解读播报结束 → 刷新问题列表 + 清空字幕 + 播报收尾引导语
      if (state === 'end' && self._formalTts) {
        self._afterFormalTts();
      }
    });

    if (!md.available) {
      this.pushMsg('assistant', '提示：Markdown 渲染库加载失败，回复将以纯文本展示。请确认工程根 markdown.js 未被小程序打包忽略。');
    }
    this.loadBalance();
    // DF-104：页面进入即建立/续用智能体会话，拿到 session_id 后加载当前会话问题列表
    this.ensureAgentSession();
  },

  onShow: function () {
    this._appHidden = false;
    // DF-97：回前台先重建录音实例并恢复连续识别（锁屏/切后台后旧实例必死）
    if (this._ft) { try { this._ft.handleShow('onShow'); } catch (e) { /* 忽略 */ } }
    var u = api.readUser();
    this.setData({ loggedIn: !!u, userName: u ? u.name : '', userId: u ? String(u.uid || '') : '' });
    // FB-51：冷启动 / 切账号后按 uid 恢复未读角标（杀进程保留）
    this._syncUnread();
    this.syncChips();
    // DF-62：异步用 /auth/profile 回填昵称/资料（登录/冷启动）
    this._loadProfile();
    // DF-61：奇门页「去创建」返回时，直接打开「新增档案」编辑器
    var g = app().globalData;
    var wantNewArchive = this._pendingNewArchive || (g && g._openNewArchive);
    this._pendingNewArchive = false;
    if (g) g._openNewArchive = false;
    if (wantNewArchive) this._openNewArchiveFlow();
    // DF-72：从证券/排盘详情「关联到提问」返回时，自动展开咨询面板 + 问题列表，展示刚关联的信息卡片
    if (g && g._openPanelOnChat) {
      g._openPanelOnChat = false;
      this.setData({ topOpen: true, pinnedOpen: true });
    }
    // DF-141(C)：技能页绑定成功（返回首页）→ 旁挂上行 skill.bind；失败只记日志，不影响旧流程
    if (g && g._df141PendingBind) {
      var pendingBind = g._df141PendingBind;
      g._df141PendingBind = '';
      this._df141ManualBind(pendingBind);
    }
    // DF-64：回到前台若无覆盖层、在等待/空闲切换时按条件恢复空闲期文字轮播
    this._maybeStartIdleHint();
    // DF-81：回到前台恢复快捷问题 30 秒轮换（页面生命周期驱动，避免常驻）
    this._startQuickQATimer();
  },

  /** DF-63/DF-64：小程序无 onHide 需求时离开前台需暂停空闲轮播 */
  onHide: function () {
    this._appHidden = true;
    this._stopIdleHint();
    // DF-81：离开前台清除快捷问题定时器
    this._stopQuickQATimer();
    // DF-97：切后台/锁屏必须停收音（后台录音一定失败），回前台再重建实例
    if (this._ft) { try { this._ft.handleHide('onHide'); } catch (e) { /* 忽略 */ } }
  },

  /** DF-61：打开档案层并直接进入新增编辑器（未登录先弹登录，沿用 pendingAction） */
  _openNewArchiveFlow: function () {
    if (!api.getToken()) { this.pendingAction = 'archives'; this.setData({ showLogin: true }); return; }
    this.onArchives();
    this.onNewArchive();
  },

  onUnload: function () {
    this._stopThinking();
    this._stopIdleHint();
    if (this._ft) { this._ft.stop(); this._ft = null; }
    tts.stop(true);
    if (this.recTimer) clearInterval(this.recTimer);
    if (this._mouthTimer) { clearInterval(this._mouthTimer); this._mouthTimer = null; }
    // DF-81：销毁时清除快捷问题定时器
    this._stopQuickQATimer();
  },

  noop: function () {},

  /* ================= DF-62：个人中心昵称 / 头像 ================= */

  /** GET /auth/profile 回填昵称（nickname>display_name>username）/头像并写本地缓存 */
  _loadProfile: function () {
    var self = this;
    if (!api.getToken()) return;
    api.request('/auth/profile').then(function (res) {
      var d = (res && (res.data || res.profile)) || res || {};
      if (d && d.profile) d = d.profile;
      var nickname = d.nickname || d.display_name || d.username || '';
      var av = d.avatar_url || '';
      var patch = {};
      if (nickname) patch.profileName = nickname;
      if (av) { patch.profileAvatar = av; api.setAvatarUrl(av); }
      if (Object.keys(patch).length) self.setData(patch);
    }).catch(function () { /* 静默：资料刷新失败不阻塞页面 */ });
  },

  /** 选择头像回调（button open-type=chooseAvatar） */
  onChooseAvatar: function (e) {
    var path = e && e.detail && e.detail.avatarUrl;
    if (!path) return;
    var self = this;
    this._checkAvatarSize(path).then(function (ok) { if (ok) self._uploadAvatar(path); });
  },

  /** 上传前先本地判大小（>2MB 直接提示，避免白传） */
  _checkAvatarSize: function (path) {
    return new Promise(function (resolve) {
      try {
        wx.getFileSystemManager().getFileInfo({
          filePath: path,
          success: function (r) {
            if (r && r.size > 2 * 1024 * 1024) {
              wx.showToast({ title: '图片需小于 2MB', icon: 'none' });
              resolve(false);
            } else { resolve(true); }
          },
          fail: function () { resolve(true); }
        });
      } catch (err) { resolve(true); }
    });
  },

  /** 上传头像 → PUT /auth/profile 保存绝对 URL → 刷新个人中心与主页头像 */
  _uploadAvatar: function (path) {
    var self = this;
    var token = api.getToken();
    if (!token) { this.pendingAction = 'profile'; this.setData({ showLogin: true }); return; }
    wx.showLoading({ title: '上传中…', mask: true });
    wx.uploadFile({
      url: env.getApiBase() + '/upload/avatar',
      filePath: path,
      name: 'file',
      header: { Authorization: 'Bearer ' + token },
      timeout: 60000,
      success: function (res) {
        var body = res.data;
        try { body = JSON.parse(body); } catch (err) { /* 保持原文 */ }
        if (res.statusCode === 401) {
          wx.hideLoading();
          api.clearUser();
          self.setData({ loggedIn: false, userName: '', showProfile: false, showLogin: true });
          wx.showToast({ title: '登录已过期，请重新登录', icon: 'none' });
          return;
        }
        var rel = body && (body.url || (body.data && body.data.url));
        if (res.statusCode === 200 && rel) {
          var abs = /^https?:\/\//i.test(rel) ? rel : env.getApiOrigin() + rel;
          self._saveAvatarUrl(abs);
          return;
        }
        wx.hideLoading();
        var st = res.statusCode;
        var detail = body && (body.detail || body.msg);
        var tip = detail
          || (st === 413 ? '图片超过 2MB，请换一张更小的'
            : st === 501 ? '服务端头像目录不可写，请稍后重试'
              : st === 400 ? '图片格式不支持，请选择 JPG/PNG'
                : ('上传失败（' + st + '），请重试'));
        wx.showToast({ title: tip, icon: 'none' });
      },
      fail: function () {
        wx.hideLoading();
        wx.showToast({ title: '上传失败，请检查网络后重试', icon: 'none' });
      }
    });
  },

  /** PUT /auth/profile 保存头像 URL，成功后立即回显 + 写缓存（失败保持旧头像） */
  _saveAvatarUrl: function (abs) {
    var self = this;
    api.request('/auth/profile', { method: 'PUT', data: { avatar_url: abs } }).then(function (res) {
      wx.hideLoading();
      if (res && res.code !== undefined && res.code !== 0) {
        wx.showToast({ title: (res.detail || res.msg) || '保存失败，请重试', icon: 'none' });
        return;
      }
      api.setAvatarUrl(abs);
      self.setData({ profileAvatar: abs });
      wx.showToast({ title: '头像已更新', icon: 'success' });
    }).catch(function (err) {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '保存失败，请重试', icon: 'none' });
    });
  },

  /** 昵称就地编辑 */
  onEditNickname: function () {
    this._nicknameDraft = this.data.profileName || '';
    this.setData({ nicknameEditing: true, nicknameDraft: this.data.profileName || '' });
  },
  onNicknameInput: function (e) { this._nicknameDraft = e.detail.value; },
  onCancelNickname: function () { this.setData({ nicknameEditing: false, nicknameDraft: '' }); },
  onSaveNickname: function () {
    var self = this;
    var val = String((this._nicknameDraft != null ? this._nicknameDraft : this.data.nicknameDraft) || '').trim();
    if (!val) { wx.showToast({ title: '昵称不能为空', icon: 'none' }); return; }
    if (val.length > 64) { wx.showToast({ title: '昵称不能超过 64 个字', icon: 'none' }); return; }
    api.request('/auth/profile', { method: 'PUT', data: { nickname: val } }).then(function (res) {
      if (res && res.code !== undefined && res.code !== 0) {
        wx.showToast({ title: (res.detail || res.msg) || '保存失败，请重试', icon: 'none' });
        return;
      }
      api.setCachedName(val);
      self.setData({ profileName: val, nicknameEditing: false, nicknameDraft: '', userName: val });
      wx.showToast({ title: '昵称已更新', icon: 'success' });
    }).catch(function (err) {
      wx.showToast({ title: (err && err.message) || '保存失败，请重试', icon: 'none' });
    });
  },

  /** DF-97：主页头像点击 = 开关连续对话通道（不再转发麦克风，二者严格分离） */
  onAvatarTap: function () {
    if (this.data.freeTalk) { this.exitFreeTalk(); return; }
    // D-02：对讲态下通道一直活着——点头像＝在同一条通道上恢复收听，不重连
    if (this.data.pttMode && this._ft) {
      this._pttExit();
      this.setData({
        freeTalk: true,
        ftUserText: '',
        ftCountdown: '',
        ttsText: '',
        ttsLabel: '玄机子',
        ftStatus: '轮到你说',
        ftPhase: 'listening',
        ftTurnHint: false,
        inputOpen: false,
        topOpen: true
      });
      try { this._ft.setNoListen(false); } catch (e) { /* 忽略 */ }
      return;
    }
    if (this.data.recording) {
      wx.showToast({ title: '正在录音，请先结束录音', icon: 'none' });
      return;
    }
    if (!api.getToken()) {
      this.pendingAction = 'freeTalk';
      this.setData({ showLogin: true });
      return;
    }
    this.enterFreeTalk();
  },

  /** DF-97：进入连续对话（换票 → WebSocket → 连续识别 + 流式播报；不计费、不建正式提问） */
  enterFreeTalk: function (silent, noListen) {
    if (this._ft) { if (noListen) { try { this._ft.setNoListen(true); } catch (e) { /* 忽略 */ } } return; }
    var self = this;
    // 与等待期/空闲期提示、正式播报互斥：先停干净再进（stopSpeaking 内部已清等待期提示）
    this.stopSpeaking('ft');
    this._stopIdleHint();
    if (!silent) this.setData({
      freeTalk: true,
      ftUserText: '',
      ftCountdown: '',
      ttsText: '',
      ttsLabel: '玄机子',
      ftStatus: '正在连接…',
      ftPhase: 'connecting',
      ftTurnHint: false,
      idleQuote: null,
      hintQuote: null,
      inputOpen: false,
      topOpen: true
      // D-02：问答记录不在这里清——对讲与自由对话共用同一份，
      // 切皮肤（点头像/按麦克风）必须还能看到刚才聊的；只有「重新开始」才清。
    });
    this._ftLogTurn = '';     // 本轮账本归零（只影响「自己那句是否重复入库」）

    this._ft = freeTalk.create({
      // D-02：对讲态不复用页面那条会话——那条会话历史/草稿一大坨，服务端 ready 之后
      // 紧接着推草稿就断，客户端只看到「ready 后 3～5ms 1006」。对讲不需要续聊，另起一条干净的。
      sessionId: noListen ? '' : this.agentSessionId,   // DF-104：续用页面进入建立的会话
      noListen: !!noListen,             // D-02：对讲态只收发、不开麦
      onState: function (state) {
        if (state === 'failed' || state === 'closed' || state === 'idle') {
          self.exitFreeTalk();
          return;
        }
        // 与网站 showStatus/setGlow 同口径：连接中显示标签；聆听与播报结束不显示标签；思考/回答显示标签
        var map = {
          ticketing: ['正在连接…', 'connecting'],
          connecting: ['正在连接…', 'connecting'],
          reconnecting: ['正在连接…', 'connecting'],
          your_turn: ['轮到你说', 'listening'],
          generating: ['正在生成回答…', 'thinking'],
          speaking: ['🔊 正在回答…', 'speaking']
        };
        var row = map[state];
        if (row) {
          self.setData({ ftStatus: row[0], ftPhase: row[1] });
          // 自由对话「轮到你说（接收语音）」阶段，咨询面板必须展开，否则看不到自由对话区
          // DF-107：对讲态不许自动展开——松手、收到回复都不算离开对讲；
          // 只有点头像或手动展开标题栏才切（否则回复一落地就弹回自由对话界面，同一段回复两边各显示一遍）。
          if (row[1] === 'listening' && !self.data.pttMode) self.setData({ topOpen: true });
          // DF-72 追加：生成中（已发送等回复空档）期间，AI 播报卡显示随机金句/提示语
          if (row[1] === 'thinking') self._startFtThinkingHint();
          else self._stopFtThinkingHint();
        }
      },
      // DF-115：累计字数只在识别框外显示，识别区里只放正在说的这句
      onDraftLen: function (n) {
        var v = Math.max(0, n | 0);
        if (self.data.ftCharCount === v) return;
        self.setData({ ftCharCount: v });
      },
      // DF-109：每一段定稿的话都落一行，连续说几段就留几段
      //（服务端回声一轮只回一句，靠它记会只剩第一段）
      onUserSay: function (text) {
        self._dropChunks();
        self._pttPushReply(text, 'seg:' + (++self._pttSegSeq), 'user');
      },
      onLog: function (items) {
        var list = items || [];
        // 网站口径：#pcEmptyHint 只显示用户最近一句话；AI 文字进 .tts-lines/#ttsBody
        var top = list[0] || null;
        var fp = self._ftTextPatch(top ? (top.user || '') : '', true);
        self.setData({
          ftUserText: fp.ftUserText,
          ftTextLong: fp.ftTextLong,
          ftScrollTop: fp.ftScrollTop,
          // DF-163：播报角标跟着答的人走；DF-138：优先 front（用户看到的接待身份）
          ttsLabel: self._whoOf(top && (top.who || top.front || top.served_by || top.from))
        });
        // D-02：对讲态把每条回复按到达顺序排进上方回复区；同一轮（同一个 exchange）只占一行，
        // 流式分段变长就把那一行的文字换掉，不往下再堆一条
        // DF-163：谁答的就署谁的名（服务端若带 served_by 就换标签，没带默认玄机子）
        if ((self.data.pttMode || self.data.freeTalk) && top && top.ai) {
          self._pttPushReply(top.ai, top.id, 'ai', top.who || top.front || top.served_by || top.from || '');
        }
        // DF-163：自由对话也留痕——本轮自己说的那句先落一行，回答再落一行，翻得回去
        // DF-116：只认定稿（userFinal）的轮次。识别中途每变长一次都当成一轮，
        // 记录里就会一串重复的「我」——这正是条数失控的来源。
        if ((self.data.freeTalk || self.data.pttMode) && top && top.user && top.userFinal
            && top.id && top.id !== self._ftLogTurn) {
          self._ftLogTurn = top.id;
          self._pttPushReply(top.user, 'u:' + top.id, 'user');
        }
      },
      // AI 字幕逐句上屏：free-talk 在每一句开始播报时回调，与播报队列同一分段、同一时刻；
      // 不再随流式 delta 整体刷新，避免整段回复一次性铺满。
      onAiText: function (text) {
        // DF-163：角标别被逐句上屏刷回默认名，谁答的还写谁
        self.setData({ ttsText: String(text || ''), ttsLabel: self.data.ttsLabel || '玄机子' });
      },
      // 发送倒计时：直接显示在用户文字区尾部（小字，复用现有位置，不新增控件）
      onCountdown: function (text) {
        var s = String(text || '');
        if (s === self.data.ftCountdown) return;
        // 真机排障：日志有、界面没有时，看这一条判断是「没下发」还是「渲染被遮」
        if (!self.data.ftCountdown && s) {
          console.log('[ft-diag] 倒计时上屏 | 显示 =', s, '| 用户行 =', self.data.ftUserText || '（空）');
        }
        self.setData({ ftCountdown: s });
      },
      // DF-103：「可以开始说话了」提示启停 → 麦克风闪烁动效开关
      onTurn: function (active) {
        self.setData({ ftTurnHint: !!active });
      },
      // 录音异常状态：写进用户文字区（如「麦克风异常，正在重连」），不弹窗、不静默空转
      onStatus: function (text) {
        var s = String(text || '');
        if (!s) return;
        var fp = self._ftTextPatch(s);
        self.setData({ ftUserText: fp.ftUserText, ftTextLong: fp.ftTextLong, ftScrollTop: fp.ftScrollTop, ftCountdown: '' });
      },
      onSpeaking: function (on) {
        self.setData({ speaking: !!on });
        if (on) self._startMouth(); else self._stopMouth();
        // D-02：回复区标出「正在播这一条」，点它就能停
        var arr = self.data.pttReplies || [];
        if ((self.data.pttMode || self.data.freeTalk) && arr.length) {
          var last = arr.length - 1;
          if (!!arr[last].speaking !== !!on) {
            var copy = arr.slice();
            copy[last] = { id: copy[last].id, key: copy[last].key, role: copy[last].role,
                           text: copy[last].text, who: copy[last].who, speaking: !!on };
            self.setData({ pttReplies: copy });
          }
        }
      },
      onNotice: function (n) {
        // DF-104：后端收口下发的深度解读草稿 → 写入置顶「草稿确认区」，由用户点确认/放弃
        if (n && n.code === 'DEEP_DRAFT') {
          if (!self.data.loggedIn || self.data.sending) return;  // 未登录/正在发送：丢弃这一帧
          // DF-127：刚进门、用户还没开口时，后端可能把上一轮的草稿重放一遍——直接丢，
          //         确认区这时显示的是根问题；用户真正开口后 _draftMuted 自动解除
          if (self._draftMuted) {
            console.log('[chat] 进门恢复期丢弃旧草稿帧 |', String(n.draft || '').slice(0, 40));
            return;
          }
          var draft = String(n.draft || '').trim();
          if (n.action === 'clear' || !draft) {
            self.setData({ showDeepDraft: false, deepDraft: '', deepDraftVersion: 0, deepDraftEditing: false, deepDraftEdit: '' });
            return;
          }
          self.setData({
            showDeepDraft: true, deepDraft: draft, deepDraftVersion: Number(n.version) || 0,
            deepDraftEditing: false, deepDraftEdit: ''
          });
          return;
        }
        // DF-141：服务端组装技能卡（system.notice, code=SKILL_CARD）→ 投影渲染，前端只负责展示
        if (n && n.code === 'SKILL_CARD') { self._onSkillCard(n); return; }
        // DF-141：对话里说「不看了/取消这个」由服务端识别 → 下发清卡通知，前端只做投影清除
        if (n && n.code === 'SKILL_CLEAR') { self._skillCardClear(n.skill); return; }
        if (!n || !n.message) return;
        wx.showToast({ title: n.message, icon: 'none' });
      },
      onError: function (e) {
        wx.showToast({ title: (e && e.message) || '语音对话连接失败', icon: 'none' });
        self.exitFreeTalk();
      },
      // DF-104：WS session.ready 下发权威 session_id，回写页面会话，供正式提问扣费关联。
      // 与网站 xiaoxuan.html onReady 一致：确保「进入主页后没等 ensure 返回就提问」也能带上 session。
      onReady: function (data) {
        var sid = data && data.session_id;
        if (!sid) return;
        // D-02：对讲通道是独立会话，绝不回写页面会话（否则下一次正式提问会挂到对讲那条会话上）
        if (noListen) {
          console.log('[ft] 对讲独立会话 | session_id =', sid);
          return;
        }
        self.agentSessionId = sid;
        self.setData({ agentSessionId: sid });
        // 同步 freeTalk 层字段（与 _restartSession 口径一致），供重连/扣费关联
        if (self._ft) self._ft.sessionId = sid;
      }
    });
    this._ft.start();
  },

  /** DF-97：退出通道 —— 停止播报与识别，恢复空态与原提示逻辑（不保留会话摘要、不续聊） */
  exitFreeTalk: function () {
    if (this._ft) { this._ft.stop(); this._ft = null; }
    this._stopMouth();
    this._stopFtThinkingHint();
    this.setData({ freeTalk: false, ftUserText: '', ftCountdown: '', ftCharCount: 0, ttsText: '', ftStatus: '', ftPhase: '', ftTurnHint: false });
    this._maybeStartIdleHint();
  },

  /* ================= DF-63：等待期提示语轮播 + 统一停止 ================= */

  _genThinkingMsg: function () {
    var v = THINK_VERBS[Math.floor(Math.random() * THINK_VERBS.length)];
    var o = THINK_OBJS[Math.floor(Math.random() * THINK_OBJS.length)];
    var t = THINK_TAILS[Math.floor(Math.random() * THINK_TAILS.length)];
    return v + o + t;
  },

  /** 启动等待期提示语轮播：先停旧链，epoch+1，5 分钟安全上限 */
  _startThinking: function () {
    var self = this;
    this._stopThinking();
    this._stopIdleHint();
    this._hintOwner = 'waiting';
    var epoch = ++this._hintEpoch;
    this._hintActive = true;
    this._hintSeq = 0;
    this._quotePool = (QUOTES || []).slice();
    this._stockHintPool = this._stockLinked ? (this._stockPool || []).slice() : []; // DF-67：关联证券才并入
    if (this._hintSafety) clearTimeout(this._hintSafety);
    this._hintSafety = setTimeout(function () { self._stopThinking(); }, HINT_SAFETY_MS);
    var loop = function () {
      if (!self._hintActive || epoch !== self._hintEpoch) return;
      var hint = self._nextHint();
      self.setData({
        typingText: hint.text,
        hintQuote: hint.isQuote ? { text: hint.text, author: hint.author, translation: hint.translation } : null
      });
      var speech = self.data.ttsOn ? (hint.speech || hint.text) : '';
      self._hintSpeak(speech).then(function () {
        if (!self._hintActive || epoch !== self._hintEpoch) return;
        self._hintTimer = setTimeout(loop, HINT_GAP_MS);
      });
    };
    loop();
  },

  /** 停止等待期轮播：清 timer / 释放挂起 promise / epoch+1，防止旧回调继续推进 */
  _stopThinking: function () {
    this._hintActive = false;
    this._hintEpoch = (this._hintEpoch || 0) + 1;
    if (this._hintTimer) { clearTimeout(this._hintTimer); this._hintTimer = null; }
    if (this._hintSafety) { clearTimeout(this._hintSafety); this._hintSafety = null; }
    if (this._hintResolve) { var r = this._hintResolve; this._hintResolve = null; r(); }
    if (this._hintOwner === 'waiting') this._hintOwner = null;
  },

  /** 播报一句提示：有文本走 TTS（等 'end' 后推进），无文本按 2000ms/句兜底 */
  _hintSpeak: function (text) {
    var self = this;
    return new Promise(function (resolve) {
      if (!text) { setTimeout(resolve, HINT_TEXT_ONLY_MS); return; }
      self._hintResolve = resolve;
      tts.speak(text);
    });
  },

  /** DF-72 追加：自由对话「生成中」空档的 AI 播报卡金句/提示语轮播（纯文字，不占用 TTS） */
  _startFtThinkingHint: function () {
    var self = this;
    this._stopFtThinkingHint();
    this._ftThinking = true;
    this._hintSeq = 0;
    this._quotePool = (QUOTES || []).slice();
    this._stockHintPool = this._stockLinked ? (this._stockPool || []).slice() : [];
    var loop = function () {
      if (!self._ftThinking || self.data.ftPhase !== 'thinking') return;
      var hint = self._nextHint();
      self.setData({
        typingText: hint.text,
        hintQuote: hint.isQuote ? { text: hint.text, author: hint.author, translation: hint.translation } : null
      });
      self._ftHintTimer = setTimeout(loop, 3000);
    };
    loop();
  },
  _stopFtThinkingHint: function () {
    if (!this._ftThinking && !this._ftHintTimer) return;
    this._ftThinking = false;
    if (this._ftHintTimer) { clearTimeout(this._ftHintTimer); this._ftHintTimer = null; }
    this.setData({ hintQuote: null });
  },

  /* ================= DF-64：金句轮播 / 空闲期文字轮播 ================= */

  /** 取下一句等待期提示语：首句 50% 金句，其后 2 思考语 : 1 金句；金句不重复、用尽只走思考语 */
  _nextHint: function () {
    var n = this._hintSeq++;
    var wantQuote = n === 0 ? (Math.random() < 0.5) : (n % 3 === 0);
    if (wantQuote) {
      var q = this._pickHintQuote();
      if (q) return { isQuote: true, text: q.text, author: q.author, translation: q.translation, speech: q.speech || q.text };
    }
    return { isQuote: false, text: this._genThinkingMsg() };
  },

  /**
   * DF-67：从提示金句池取一句。主力池与证券池按 2:1 随机加权（证券约 1/3）并入同一序列；
   * 证券池仅在当前线程关联证券（_stockLinked）且非空时参与；各自不重复，取尽后回退另一池。
   */
  _pickHintQuote: function () {
    var main = this._quotePool || [];
    var stock = this._stockLinked ? (this._stockHintPool || []) : [];
    if (!main.length && !stock.length) return null;
    var wantStock = stock.length && (!main.length || Math.random() < 1 / 3);
    var pool = wantStock ? stock : main;
    if (!pool.length) pool = wantStock ? main : stock;
    if (!pool.length) return null;
    return pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  },

  /** DF-64：空闲期顶部金句轮播（纯文字，6 秒/句，顺序遍历；DF-67：每 2 条主力插 1 条证券） */
  _startIdleHint: function () {
    if (this.data.freeTalk) return;   // DF-97：连续对话通道内不显示随机金句
    if (!(QUOTES || []).length) return;
    if (this._hintOwner === 'idle' && this._idleTimer) return;
    this._hintOwner = 'idle';
    this._idleIdx = 0;
    this._showIdleHint();
  },
  _showIdleHint: function () {
    var self = this;
    var main = QUOTES || [];
    var stock = this._stockLinked ? (this._stockPool || []) : [];
    var q;
    var idx = this._idleIdx++;
    if (main.length) {
      if (stock.length && idx % 3 === 2) {
        // DF-67：证券句并入同一序列，每 2 条主力插 1 条（约 1/3）
        q = stock[Math.floor(idx / 3) % stock.length];
      } else {
        q = main[(idx - Math.floor(idx / 3)) % main.length];
      }
    } else if (stock.length) {
      q = stock[idx % stock.length];
    } else {
      return;
    }
    this.setData({ idleQuote: { text: q.text, author: q.author, translation: q.translation } });
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(function () { self._showIdleHint(); }, IDLE_HINT_MS);
  },
  _stopIdleHint: function () {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (this._hintOwner === 'idle') this._hintOwner = null;
  },

  /**
   * DF-67：同步「当前线程是否关联证券信息卡片」——任一 question_record 的 usages[].tool === 'stock'。
   * 判定统一为记录级信号（不按关键词、不按是否打开过证券页）；本轮等待期无法预判，最早在回复落地后生效。
   * 后端若新增独立卡片字段（如 stock_card），改这里即可切换判定源。
   */
  _syncStockLinked: function (detail) {
    var linked = false;
    if (detail) {
      var outs = [detail].concat(detail.followups || []);
      outs.forEach(function (it) {
        if (linked || !it) return;
        (it.usages || []).forEach(function (u) {
          if (u && u.tool === 'stock') linked = true;
        });
      });
    }
    this._usagesStock = linked;
    this._refreshStockLinked();
  },

  /** DF-67：当前是否绑定了证券信息卡片（免费流无 usages 时靠它触发） */
  _hasBoundStock: function () {
    var g = app().globalData || {};
    return !!(g.paipan && g.paipan.stock);
  },

  /**
   * DF-67：重算证券条件池开关——「当前绑定存在 OR 线程 usages 含 stock」。
   * 开关变化时重建证券池并重启当前轮播（等待期/空闲期），确保绑定后 18 秒内可出证券句。
   */
  _refreshStockLinked: function () {
    // DF-81：与 DF-67 金句池共用同一刷新入口——绑定/解绑/onShow 时一并刷新快捷问题
    this.refreshQuickQAs();
    var bound = this._hasBoundStock();
    // 绑定由有变无 = 用户显式解绑：清掉历史 usages 信号，避免解绑后继续出证券句
    if (this._prevBoundStock && !bound) this._usagesStock = false;
    this._prevBoundStock = bound;
    var linked = !!(this._usagesStock || bound);
    if (linked === this._stockLinked) return;
    this._stockLinked = linked;
    this._stockHintPool = linked ? (this._stockPool || []).slice() : [];
    if (this._hintOwner === 'waiting') {
      this._startThinking();
    } else if (this._hintOwner === 'idle') {
      this._stopIdleHint();
      this._startIdleHint();
    }
  },

  /** 空闲轮播启动条件（对齐 DF-64）：未录音/未等待/无置顶/无已发送/无覆盖层/面板展开/输入为空且未聚焦/在前台 */
  _maybeStartIdleHint: function () {
    var d = this.data;
    if (this._appHidden) return;
    if (this._hintOwner === 'waiting' || d.typing || d.recording) return;
    if (d.pinned || d.sentVisible) return;
    if (d.showLogin || d.showProfile || d.showHistory || d.showArchives || d.showArchiveEditor || d.showCredits || d.showSkillAnalysis) return;
    if (!d.topOpen) return;
    if (d.inputFocus || (d.input || '').trim().length) return;
    this._startIdleHint();
  },

  onInputFocus: function () { this.setData({ inputFocus: true }); this._stopIdleHint(); },
  onInputBlur: function () { this.setData({ inputFocus: false }); this._maybeStartIdleHint(); },


  /* ---------------- 界面交互（面板 / 头像 / 记录） ---------------- */
  toggleTop: function () {
    var open = !this.data.topOpen;
    // 自由对话接收语音阶段不能折叠（否则用户看不到自由对话区），但允许展开
    if (!open && this.data.freeTalk && this.data.ftPhase === 'listening') return;
    this.setData({ topOpen: open });
    if (open) { this._maybeStartIdleHint(); }
    else { this._stopIdleHint(); }
  },

  /** DF-72：点击面板外任意区域折叠咨询面板（面板内部用 catchtap 拦截，不触发） */
  collapseTop: function () {
    // 自由对话接收语音阶段不折叠
    if (this.data.freeTalk && this.data.ftPhase === 'listening') return;
    if (this.data.topOpen) {
      this.setData({ topOpen: false });
      this._stopIdleHint();
    }
  },

  /** DF-72：用「您的问题」这行标题展开/折叠问题列表（与 AI 语音播报卡片互斥） */
  togglePinned: function () {
    var open = !this.data.pinnedOpen;
    if (open) {
      // 展开问题列表 → AI 语音播报卡片收到最小态（超出部分截断）
      this.setData({ pinnedOpen: true, ttsMin: true });
    } else {
      // 折叠问题列表时保持播报卡片现状，等待用户点击内容区再展开
      this.setData({ pinnedOpen: false });
    }
  },

  toggleInput: function () {
    // 录音中点上折叠栏：退出录音、转文字输入（识别到的文字留在输入框里，不自动发）
    if (this.data.recording) {
      this.stopRecord();
      return;
    }
    var open = !this.data.inputOpen;
    // D-02：展开输入面板＝转去打字那条路，离开对讲态（对讲的面板与残留文字一起收起）
    if (open) this._pttExit();
    this.setData({
      inputOpen: open,
      topOpen: open ? false : true,
      canClear: open ? (this.data.input || '').trim().length > 0 : this.data.canClear
    });
  },

  openHistory: function () {
    this.historyFromProfile = false;
    if (this.data.recording) {
      wx.showToast({ title: '录音中，结束后再查看', icon: 'none' });
      return;
    }
    // 参考页：未登录点「咨询记录」先弹登录，登录成功后自动打开
    if (!this.data.loggedIn) {
      this.pendingAction = 'history';
      this.setData({ showLogin: true });
      return;
    }
    // 先用本次会话的本地聚合占位，随后以服务端列表为准
    this.buildHistory();
    this.setData({ showHistory: true, inputOpen: false, scrollTo: '' });
    // FB-51：进入咨询记录页即整体清零未读角标
    this._clearUnread();
    this._stopIdleHint();
    this.loadHistory(false);
  },

  closeHistory: function () {
    // 从个人中心「我的咨询记录」进来的，返回上一层（个人中心），而不是直接回首页
    var backToProfile = !!this.historyFromProfile;
    this.historyFromProfile = false;
    this.setData({
      showHistory: false,
      scrollTo: '',
      showProfile: backToProfile && this.data.loggedIn
    });
    if (!(backToProfile && this.data.loggedIn)) this._maybeStartIdleHint();
  },

  /** 咨询记录条目折叠/展开（参考页 toggleChatItem：点 header / 问题行切换 .expanded） */
  /* ---------------- 咨询记录：按 root qid 聚合成卡片 ---------------- */
  /**
   * messages → sessionRecords（仅本次会话的即时展示）
   * 正式的咨询记录列表以服务端 /credits/questions 为准（loadHistory）；
   * 这里只在接口未返回或失败时兜底，保证刚问完立刻能看到。
   */
  buildHistory: function () {
    var list = this.data.messages || [];
    var prevExp = {};
    var prevFu = {};
    (this.data.sessionRecords || []).forEach(function (r) {
      prevExp[r.id] = r.expanded;
      (r.followups || []).forEach(function (f) { prevFu[f.id] = f.expanded; });
    });

    var recs = [];
    var byQid = {};
    var cur = null;
    var curFu = null;

    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.role === 'user') {
        var key = m.qid ? ('q' + m.qid) : ('l' + m.id);
        if (m.qid && byQid[key]) {
          var fu = {
            id: 'f' + m.id,
            text: m.text,
            timeText: m.timeText || '',
            expanded: prevFu['f' + m.id] === true,
            reply: '',
            replyHtml: '',
            replyId: 0
          };
          byQid[key].followups.push(fu);
          cur = byQid[key];
          curFu = fu;
        } else {
          var chips = (m.types || []).map(function (t) {
            var meta = TOOL_CHIPS[t] || { icon: '📐', cls: '' };
            return { type: t, icon: meta.icon, cls: meta.cls, label: '' };
          });
          var rec = {
            id: 'r' + m.id,
            qid: m.qid || '',
            question: m.text,
            timeText: m.timeText || '',
            userName: '',
            modeText: 'AI',
            sourceText: '万机决策助手',
            skillChips: chips,
            notice: '',
            reply: '',
            replyHtml: '',
            replyId: 0,
            lastMsgId: '',
            reportUrl: '',
            feishuState: 'none',
            feishuLabel: feishuLabel('', 'none'),
            expanded: prevExp['r' + m.id] === true,
            followups: []
          };
          recs.push(rec);
          byQid[key] = rec;
          cur = rec;
          curFu = null;
        }
      } else if (m.role === 'assistant' && cur) {
        if (m.plainOnly) {
          cur.notice = m.text;
          continue;
        }
        if (curFu && !curFu.reply) {
          curFu.reply = m.plain || m.text;
          curFu.replyHtml = m.html || '';
          curFu.replyId = m.id;
        } else {
          var wasEmpty = !cur.reply;
          cur.reply = m.plain || m.text;
          cur.replyHtml = m.html || '';
          cur.replyId = m.id;
          if (wasEmpty) cur.expanded = true;   // 新到的回复默认展开
        }
        if (m.msgId) cur.lastMsgId = m.msgId;
      }
    }

    // 飞书链接不再从正文抓取：服务端列表/详情直接返回 feishu_doc_url
    this.setData({ sessionRecords: recs });
  },

  /* ---------------- 咨询记录：服务端 question_records（真实接口） ---------------- */
  /**
   * /credits/questions 列表项 → 卡片数据（字段绑定，不改参考页结构）
   * 技能来自 usages[].tool；飞书链接来自 feishu_doc_url；
   * 后端不返回 mode（网页版同样写死 'llm'）→ badge 固定 AI；
   * 后端不返回 display_name → 参考页此时不渲染昵称，这里同样留空。
   * paipan_data 为 null（列表接口不返回），参考页此时技能卡片只渲染图标、无 bt-detail。
   */
  _toRecord: function (it, prev) {
    var tools = [];
    var aids = {};
    (it.usages || []).forEach(function (u) {
      var t = u && u.tool;
      if (!t) return;
      if (tools.indexOf(t) < 0) tools.push(t);
      // FB-44：保留 usages[].analysis_id，点标签时用它取深度解读正文
      if (u.analysis_id && !aids[t]) aids[t] = u.analysis_id;
    });
    var chips = tools.map(function (t) {
      var meta = TOOL_CHIPS[t] || { icon: '📐', cls: '' };
      return { type: t, icon: meta.icon, cls: meta.cls || 'qm', label: '', analysisId: aids[t] || '' };
    });
    var answer = it.answer || '';
    var url = it.feishu_doc_url || '';
    return {
      id: it.id,
      qid: it.id,                       // question_records 根 id（主问题）
      question: it.question || '',
      createdAt: it.created_at || '',
      reply: answer,
      replyHtml: answer ? md.historyHtml(answer) : '',
      timeText: fmtTime(it.created_at),
      userName: '',
      modeText: 'AI',
      sourceText: '万机决策助手',
      skillChips: chips,
      notice: '',
      reportUrl: url,
      feishuState: url ? 'ready' : 'none',
      feishuLabel: feishuLabel(url, url ? 'ready' : 'none'),
      followupCount: it.followup_count || 0,
      followups: [],
      expanded: !!(prev && prev.expanded)
    };
  },

  /** 详情里的 followups[] → .chat-item-followup（id + 问题文本 + 该条 answer） */
  _mapFollowups: function (list) {
    return (list || []).map(function (f) {
      return { id: f.id, text: f.question || '', answer: f.answer || '' };
    });
  },

  /**
   * GET /credits/questions?page&size —— 列表 + 追问懒加载
   * 列表项只带 followup_count，追问必须再拉 /credits/questions/{id}（与网页版 DF-43 一致）。
   */
  loadHistory: function (append) {
    var self = this;
    if (this._histLoading) return;
    if (!api.getToken()) {
      this.setData({ historyLoading: false, historyError: '请先登录后查看咨询记录' });
      return;
    }
    var page = append ? (this.data.historyPage + 1) : 1;
    this._histLoading = true;
    /* 参考页 loadChatHistory：非追加时 body.innerHTML 先换成「加载中…」，
       这里清空列表让空态区显示加载中，避免沿用上一次的旧列表。 */
    var loadingPatch = { historyLoading: !append, historyLoadingMore: !!append, historyError: '', historyAppendError: '' };
    if (!append) {
      loadingPatch.historyRecords = [];
      loadingPatch.historyShown = 0;
    }
    this.setData(loadingPatch);

    api.request('/credits/questions?page=' + page + '&size=' + this.data.historyPageSize)
      .then(function (res) {
        if (!res || res.code !== 0 || !res.data) {
          throw new Error((res && (res.detail || res.msg)) || '加载失败');
        }
        var prevMap = {};
        (self.data.historyRecords || []).forEach(function (r) { prevMap[r.id] = r; });
        var items = (res.data.items || []).map(function (it) {
          return self._toRecord(it, prevMap[it.id]);
        });
        var merged = append ? (self.data.historyRecords || []).concat(items) : items;
        // 按 id 去重，避免重试/抖动导致重复条目
        var seen = {};
        merged = merged.filter(function (r) {
          if (seen[r.id]) return false;
          seen[r.id] = true;
          return true;
        });
        self._histLoading = false;
        self.setData({
          historyRecords: merged,
          historyTotal: res.data.total || merged.length,
          historyShown: countShown(merged),
          historyPage: page,
          historyLoading: false,
          historyLoadingMore: false,
          historyError: '',
          historyAppendError: ''
        });
        self._loadFollowups(items);
      })
      .catch(function (err) {
        self._histLoading = false;
        var msg = (err && err.message) || '加载失败';
        if (/登录已过期/.test(msg)) {
          self.setData({ loggedIn: false, showHistory: false, showLogin: true });
          return;
        }
        if (append) {
          // 参考页追加失败：保留已加载内容，底部给「加载失败，点击重试」
          self.setData({ historyLoadingMore: false, historyAppendError: msg });
          return;
        }
        // 参考页首屏失败：空态区 ❌ 错误 + 「点击重试」
        self.setData({ historyRecords: [], historyShown: 0, historyLoading: false, historyError: msg });
      });
  },

  retryHistory: function () {
    this.loadHistory(this.data.historyRecords.length > 0);
  },

  /* ================= DF-104：智能体会话 / 会话问题列表 / 置顶草稿 ================= */

  /** 页面进入即建立/续用智能体会话，拿到 session_id 后拉当前会话问题列表 */
  ensureAgentSession: function () {
    var self = this;
    api.request('/agent/sessions/ensure', { method: 'POST', data: {} })
      .then(function (res) {
        if (!res || res.code !== 0 || !res.data) throw new Error((res && (res.detail || res.msg)) || '会话建立失败');
        var sid = res.data.session_id || '';
        self.agentSessionId = sid;
        if (sid) {
          self.setData({ agentSessionId: sid });
          self.loadSessionMessages(sid);
        }
      })
      .catch(function (err) {
        // 会话建立失败不阻断主流程（无 session 时问题列表为空、自由对话仍可用）
        console.warn('[chat] sessions/ensure 失败：', (err && err.message) || err);
      });
  },

  /**
   * DF-127：进页面恢复「根问题」。
   * 主公口径：上一轮深度解读做完退出，再进来不要把上一轮的问题草稿重新摆出来，
   * 而是把根问题显示回确认区；后面的对话围绕它展开，新草稿确认咨询时因
   * rootQuestionId 已存在，startFlow 会带 target_id，自然落成它的子问题。
   */
  _restoreEntryRoot: function () {
    var self = this;
    if (!api.getToken()) return;
    if (this.rootQuestionId) return;   // 已有上下文（例如从咨询记录进来）不覆盖
    api.request('/credits/questions?page=1&size=1')
      .then(function (res) {
        var items = (res && res.code === 0 && res.data && res.data.items) || [];
        if (!items.length) return;
        var it = items[0] || {};
        var rootId = it.root_question_id || it.id;
        if (!rootId) return;
        self.rootQuestionId = rootId;
        self.questionId = it.id || rootId;
        self.chatMsgId = null;
        self.threadTypes = [];
        self.autoMetas = [];
        // 上一轮的草稿帧不许再摆出来：等用户真正开口（识别到文字/发出提问）后放行
        self._draftMuted = true;
        self.setData({
          showDeepDraft: false, deepDraft: '', deepDraftVersion: 0,
          deepDraftEditing: false, deepDraftEdit: '',
          rootQuestion: it.root_question || it.question || '',
          lastQuestion: it.question || self.data.lastQuestion || ''
        });
        // 详情回来会补齐根问题正文、技能标签与盘面
        self._restoreThread(rootId);
      })
      .catch(function (err) {
        console.warn('[chat] 进页面恢复根问题失败：', (err && err.message) || err);
      });
  },

  /** DF-140：拉取会话记录——按天取（默认今天），翻页带 date + before_seq。
   *  opts: { date, beforeSeq, append }；append=true 表示「往更早翻一页」，结果接在列表前面。 */
  loadSessionMessages: function (sid, opts) {
    var self = this;
    var o = opts || {};
    var date = o.date !== undefined ? o.date : this.data.sessionDate;
    var sidStr = sid || this.agentSessionId || '';
    var url = '/agent/session/messages?session_id=' + encodeURIComponent(sidStr) + '&limit=50';
    if (date) url += '&date=' + encodeURIComponent(date);
    if (o.beforeSeq) url += '&before_seq=' + encodeURIComponent(o.beforeSeq);
    this.setData({ sessionLogLoading: true });
    return api.request(url)
      .then(function (res) {
        if (!res || res.code !== 0 || !res.data) throw new Error((res && (res.detail || res.msg)) || '加载失败');
        var d = res.data;
        var curDate = d.date || date || '';
        // DF-140：每条记录带「时间 · 会话号 · 发送人」；会话号取会话 id 末 6 位（同一天同一会话固定）
        var sidShort = String(d.session_id || sidStr || '').slice(-6) || '—';
        var msgs = (d.messages || []).map(function (m) {
          // DF-141：历史记录里只有 relay 回话带署名字段——hub 落库时把发送人写进 tags
          // （["relay","刘邦"]）；who/front 等字段没有时才回落它，别一律认成玄机子
          var tags = m.tags;
          var relayWho = '';
          if (Object.prototype.toString.call(tags) === '[object Array]') {
            var ri = tags.indexOf('relay');
            if (ri >= 0 && tags[ri + 1]) relayWho = tags[ri + 1];
          }
          // DF-142：与实时通道（free-talk.js DF-139）同口径——hub 把发送人放在 extra.who 时也要认
          var ex = m.extra || {};
          var extraWho = ex.who || ex.front || ex.served_by || '';
          return {
            role: m.role,                 // 'user' | 'assistant'
            content: m.content || '',
            // DF-138：历史消息也署真名（以前一律回落玄机子）
            who: m.role === 'user'
              ? '我'
              : self._whoOf(m.who || m.front || m.served_by || m.agent || m.from || extraWho || relayWho),
            sid: sidShort,
            timeText: fmtClock(m.created_at),
            seq: m.seq,
            key: String(m.message_id || (curDate + '-' + m.seq))
          };
        });
        var merged = o.append ? msgs.concat(self.data.sessionLog) : msgs;
        self.setData({
          sessionLog: merged,
          sessionDate: curDate,
          // 按 days 渲染日期标签（有记录的日子，新的在前）
          sessionDays: (d.days || []).map(function (x) {
            var day = (x && x.date) || '';
            return {
              date: day,
              label: fmtDayLabel(day),
              count: Number((x && x.count) || 0),
              active: day === curDate
            };
          }),
          sessionHasMore: !!d.has_more,
          sessionNextBeforeSeq: d.next_before_seq || '',
          sessionLogLoading: false
        });
        // DF-127：会话里还有上一轮对话 → 进门恢复根问题；没有对话（例如刚「重新开始」）
        //         就不摆根问题，免得重新开始后又被旧记录飘回来。翻旧页不重复触发。
        if (merged.length && !o.append) self._restoreEntryRoot();
      })
      .catch(function (err) {
        self.setData({ sessionLogLoading: false });
        console.warn('[chat] session/messages 失败：', (err && err.message) || err);
      });
  },

  /** DF-141：点日期标签就重新查——同一天也刷新，保证 hub 新记录可见 */
  onSessionDayTap: function (e) {
    var day = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.date) || '';
    if (!day || this.data.sessionLogLoading) return;
    this.loadSessionMessages(this.agentSessionId, { date: day });
  },

  /** DF-140：当前这一天往更早翻一页（沿用 date + before_seq） */
  loadMoreSessionLog: function () {
    if (this.data.sessionLogLoading || !this.data.sessionHasMore) return;
    var before = this.data.sessionNextBeforeSeq ||
      (this.data.sessionLog[0] && this.data.sessionLog[0].seq) || '';
    if (!before) return;
    this.loadSessionMessages(this.agentSessionId, {
      date: this.data.sessionDate, beforeSeq: before, append: true
    });
  },

  /** 打开会话记录全屏页 */
  openSessionLog: function () {
    if (!this.data.loggedIn) {
      this.pendingAction = 'sessionLog';
      this.setData({ showLogin: true });
      return;
    }
    this.setData({ showSessionLog: true, inputOpen: false });
    this._stopIdleHint();
    // DF-141：每次打开都重新拉一次，不拿上次的缓存顶着（hub 那边可能刚有新记录）
    if (this.agentSessionId) {
      this.loadSessionMessages(this.agentSessionId, { date: this.data.sessionDate });
    } else {
      this.ensureAgentSession();
    }
  },

  closeSessionLog: function () {
    this.setData({ showSessionLog: false });
    this._maybeStartIdleHint();
  },

  /** DF-125：点草稿文字进入编辑（就地变输入框，自动聚焦） */
  onDeepDraftEdit: function () {
    if (this.data.deepDraftEditing) return;
    this.setData({ deepDraftEditing: true, deepDraftEdit: String(this.data.deepDraft || '') });
  },

  onDeepDraftInput: function (e) {
    this.setData({ deepDraftEdit: (e && e.detail && e.detail.value) || '' });
  },

  /** DF-125：离开输入框即自动保存——写回草稿、版本号加一，尽力通知后端；空内容视为放弃本次改动 */
  onDeepDraftBlur: function () {
    if (!this.data.deepDraftEditing) return;
    var t = String(this.data.deepDraftEdit || '').trim();
    var old = String(this.data.deepDraft || '').trim();
    var ver = Number(this.data.deepDraftVersion) || 0;
    if (!t || t === old) {
      this.setData({ deepDraftEditing: false, deepDraftEdit: '' });
      return;
    }
    if (this._ft) {
      try { this._ft.sendEvent('deep.edit', { version: ver, draft: t }); } catch (e) { /* 忽略 */ }
    }
    this.setData({ deepDraft: t, deepDraftVersion: ver + 1, deepDraftEditing: false, deepDraftEdit: '' });
  },

  /** 草稿确认区——放弃：清空草稿并尽力通知后端（无通道时仅本地清空，不打断） */
  onDeepDraftAbandon: function () {
    var ver = this.data.deepDraftVersion;
    if (this._ft) {
      try { this._ft.sendEvent('deep.abandon', { version: ver }); } catch (e) { /* 忽略 */ }
    }
    this.setData({ showDeepDraft: false, deepDraft: '', deepDraftVersion: 0, deepDraftEditing: false, deepDraftEdit: '' });
  },

  /** 草稿确认区——确认咨询：走既有扣费链路（startFlow），复用已收敛的付费问答 */
  onDeepDraftSubmit: function () {
    var draft = String(this.data.deepDraft || '').trim();
    if (!draft) return;
    this.setData({ showDeepDraft: false, deepDraft: '', deepDraftVersion: 0, deepDraftEditing: false, deepDraftEdit: '' });
    this._deepDraftIntent = true;                  // 取消扣费时停在当前对话，不转免费引导流
    if (this.data.freeTalk) this.exitFreeTalk();   // 腾出页面，确认框与对话区可见
    this.startFlow(draft);
  },

  /** 录音文字区——点 ✕ 清空：撤掉倒计时并清空当前转写，不再到点发出。
   *  DF-135：对讲态也要能清（以前 cancelUser 在非 active 时直接返回，点了没反应）。 */
  onRecUserClear: function () {
    var ok = false;
    if (this._ft) {
      try { ok = this._ft.cancelUser(); } catch (e) { /* 忽略 */ }
    }
    var patch = { ftUserText: '', ftCountdown: '', ftCharCount: 0 };
    if (this.data.pttMode || this.data.recording) {
      // DF-135：对讲的识别在页面 onPartial 里，得单独记一段「已清掉」，否则下一包 partial 又写回来
      this._pttCut = String(this.data.ftUserText || '').replace(/[，,。.、！？!?；;：:…—\s]/g, '');
      this._pttCutUntil = Date.now() + 8000;
      patch.pttDraft = '';
      patch.pttCountdown = 0;
      patch.pttHint = '';
      patch.input = '';
    }
    this.setData(patch);
    console.log('[ft] 点红叉清空输入 | free-talk =', ok ? 'ok' : '未激活（界面照样清）',
      '| 模式 =', this.data.pttMode ? '对讲' : '自由对话',
      '| 对讲清掉 =', String(this._pttCut || '').length, '字');
  },

  /** DF-135：对讲 onPartial 的过滤器——把点叉清掉的那段剥掉；插件改写数值对不上时按片段剪，8 秒后作废 */
  _filterPttCut: function (text) {
    var raw = String(text || '');
    var p = String(this._pttCut || '');
    if (!p) return raw;
    if (Date.now() > (this._pttCutUntil || 0)) { this._pttCut = ''; return raw; }
    var n = raw.replace(/[，,。.、！？!?；;：:…—\s]/g, '');
    if (n.indexOf(p) === 0) return n.slice(p.length);
    if (p.indexOf(n) === 0) return '';
    var out = n;
    for (var r = 0; r < 4; r++) {
      var removed = false;
      var maxLen = Math.min(p.length, out.length, 40);
      for (var len = maxLen; len >= 5 && !removed; len--) {
        for (var i = 0; i + len <= out.length; i++) {
          if (p.indexOf(out.substr(i, len)) >= 0) {
            out = out.slice(0, i) + out.slice(i + len);
            removed = true;
            break;
          }
        }
      }
      if (!removed) break;
    }
    if (out !== n) return out;
    this._pttCut = '';
    return raw;
  },

  /** AI 回复播报区——点播报文字：正式解读打断 → 自由对话打断 → 最小态展开 */
  onTtsTextTap: function () {
    // DF-72：正式解读播报中点击文字 → 打断并收尾（刷新问题列表 + 播收尾引导语）
    if (this._formalTts && this.data.speaking) {
      this.stopSpeaking('点播报文字');
      this._afterFormalTts();
      return;
    }
    if (this.data.freeTalk && this._ft && this.data.speaking) {
      this._ft.interrupt('点播报文字');
      return;
    }
    // DF-72：ttsBody 最小态时点内容区 → 展开字幕，问题列表随之折叠（互斥）
    if (this.data.ttsMin) {
      this.setData({ ttsMin: false, pinnedOpen: false });
    }
  },

  /** DF-72：正式解读播报结束/打断后的收尾——刷新问题列表、收起自由对话区、展开问题列表、播报引导语 */
  _afterFormalTts: function () {
    this._formalTts = false;
    // 自动刷新问题列表（对齐 startFlow 原来播报后立即执行的 _refreshPanel）
    this._refreshPanel(this.rootQuestionId);
    // 解读结束 → 自由对话区自动收起（tts 卡片最小态）、问题列表自动展开（两者互斥）
    this.setData({ pinnedOpen: true, ttsMin: true });
    // 清空正式解读字幕，只留提示文字并播报，然后继续等待语音输入
    var hint = '请点我头像继续对话';
    this._ttsText = hint;
    this.setData({ ttsText: hint });
    tts.speak(hint);
  },

  /** 为带 followup_count 的根记录补拉 /credits/questions/{id}，注入追问列表 */
  _loadFollowups: function (roots) {
    var self = this;
    var targets = (roots || []).filter(function (r) {
      return r.followupCount > 0 && !(r.followups && r.followups.length);
    });
    if (!targets.length) return;
    Promise.all(targets.map(function (r) {
      return api.request('/credits/questions/' + r.id)
        .then(function (j) { return (j && j.code === 0 && j.data) ? j.data : null; })
        .catch(function () { return null; });
    })).then(function (details) {
      var byId = {};
      details.forEach(function (d) { if (d) byId[d.id] = d; });
      var patch = {};
      (self.data.historyRecords || []).forEach(function (rec, i) {
        var d = byId[rec.id];
        if (!d) return;
        patch['historyRecords[' + i + '].followups'] = self._mapFollowups(d.followups);
        if (!rec.reportUrl && d.feishu_doc_url) {
          patch['historyRecords[' + i + '].reportUrl'] = d.feishu_doc_url;
          patch['historyRecords[' + i + '].feishuState'] = 'ready';
          patch['historyRecords[' + i + '].feishuLabel'] = feishuLabel(d.feishu_doc_url, 'ready');
        }
      });
      if (Object.keys(patch).length) self.setData(patch);
      self.setData({ historyShown: countShown(self.data.historyRecords) });
    });
  },

  loadMoreHistory: function () {
    if (this.data.historyLoading || this.data.historyLoadingMore) return;
    if (this.data.historyShown >= this.data.historyTotal) return;
    this.loadHistory(true);
  },

  toggleRecord: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var rec = this.data.historyRecords[idx];
    if (!rec) return;
    var p = {};
    p['historyRecords[' + idx + '].expanded'] = !rec.expanded;
    this.setData(p);
  },

  /**
   * 咨询报告：记录卡片入口（DF-51）
   * 不再复制飞书链接，改为小程序内全屏预览 PDF。
   */
  onFeishu: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var rec = this.data.historyRecords[idx];
    if (!rec) return;
    var self = this;
    this._openReport({
      id: rec.qid || rec.id,
      url: rec.reportUrl,
      onDoc: function (docUrl) {
        // 旧接口生成成功：同步卡片「📄 报告 ↗」状态（沿用原有行为）
        var p = {};
        p['historyRecords[' + idx + '].reportUrl'] = docUrl;
        p['historyRecords[' + idx + '].feishuState'] = 'ready';
        p['historyRecords[' + idx + '].feishuLabel'] = feishuLabel(docUrl, 'ready');
        self.setData(p);
      },
      onError: function (body) {
        // 飞书未配置：卡片沿用「📄 报告（未配置）」
        if (Number(body && body.code) === 50300) {
          var off = {};
          off['historyRecords[' + idx + '].feishuState'] = 'off';
          off['historyRecords[' + idx + '].feishuLabel'] = feishuLabel('', 'off');
          self.setData(off);
        }
      }
    });
  },

  /**
   * 咨询报告预览（DF-51，三处入口共用）：
   * POST /credits/questions/{id}/feishu_doc/pdf → wx.downloadFile → wx.openDocument
   * - 40401（无文档）先用旧 POST .../feishu_doc 生成，再重试一次
   * - downloadFile 失败不静默降级：提示检查合法域名；仅预览失败才降级复制链接
   * - 接口失败按错误码给文案（含 code / 飞书 log_id），并打 console.error
   * @param {object} opts { id: 根记录 id, url: 原飞书链接(降级用), onDoc: fn(url), onError: fn(body) }
   */
  _openReport: function (opts) {
    var self = this;
    opts = opts || {};
    var rootId = opts.id || '';
    var fallbackUrl = opts.url || '';
    if (!rootId) {
      // 拿不到根记录 id，退回旧的复制链接能力
      if (fallbackUrl) this._copyLink(fallbackUrl);
      return;
    }
    function degrade(url) {
      wx.hideLoading();
      var u = url || fallbackUrl;
      if (u) self._copyLink(u, '预览失败，已复制链接');
      else wx.showToast({ title: '报告准备失败，请稍后再试', icon: 'none' });
    }
    wx.showLoading({ title: '正在准备报告…', mask: true });
    this._requestPdf(rootId, true, opts.onDoc).then(function (data) {
      wx.downloadFile({
        url: data.url,
        timeout: 60000,
        success: function (res) {
          if (res.statusCode !== 200 || !res.tempFilePath) {
            wx.hideLoading();
            wx.showToast({ title: '下载失败（HTTP ' + res.statusCode + '）', icon: 'none' });
            return;
          }
          wx.hideLoading();
          wx.openDocument({
            filePath: res.tempFilePath,
            fileType: 'pdf',
            showMenu: true,
            fail: function () { degrade(data.doc_url); }
          });
        },
        fail: function (err) {
          wx.hideLoading();
          console.error('[pdf] downloadFile fail', err);
          wx.showToast({ title: '下载失败：请检查 downloadFile 合法域名', icon: 'none' });
        }
      });
    }).catch(function (err) {
      wx.hideLoading();
      var body = (err && err.body) || null;
      console.error('[pdf]', body || err);
      if (opts.onError) opts.onError(body);
      wx.showToast({ title: self._reportErrorText(body), icon: 'none' });
    });
  },

  /** 取 PDF 地址；code=40401 时先生成飞书文档再重试一次（只重试一次） */
  _requestPdf: function (rootId, allowGenerate, onDoc) {
    var self = this;
    return api.request('/credits/questions/' + rootId + '/feishu_doc/pdf', {
      method: 'POST',
      timeout: 90000
    }).then(function (r) {
      if (r && r.code === 0 && r.data && r.data.url) return r.data;
      if (r && Number(r.code) === 40401 && allowGenerate) {
        return self._generateReportDoc(rootId).then(function (docUrl) {
          if (onDoc) onDoc(docUrl);
          return self._requestPdf(rootId, false, onDoc);
        });
      }
      var e = new Error('pdf_failed');
      e.body = r;
      throw e;
    });
  },

  /** 旧接口：POST .../feishu_doc 生成飞书文档，返回文档链接 */
  _generateReportDoc: function (rootId) {
    return api.request('/credits/questions/' + rootId + '/feishu_doc', {
      method: 'POST',
      timeout: 120000
    }).then(function (r) {
      if (r && r.code === 0 && r.data && r.data.url) return r.data.url;
      var e = new Error('gen_failed');
      e.body = r;
      throw e;
    });
  },

  /** 错误码 → 界面文案（不把后端正文透出；带出 code 与飞书 log_id 便于定位） */
  _reportErrorText: function (body) {
    var code = Number((body && body.code) || 0);
    var detail = String((body && body.detail) || '');
    var m = detail.match(/log_id=([A-Za-z0-9_-]+)/);
    var tail = '（' + (code ? ('错误码 ' + code) : '无错误码') + (m ? ('，log_id ' + m[1]) : '') + '）';
    if (code === 50300) return '咨询报告暂不可预览' + tail;
    if (code === 40301) return '飞书导出权限未开通，请联系管理员' + tail;
    if (code === 50202) return '报告导出失败，请稍后重试' + tail;
    if (code === 42901) return '请求过于频繁，请稍后再试' + tail;
    return '报告准备失败，可复制链接查看' + tail;
  },

  _copyLink: function (url, title) {
    wx.setClipboardData({
      data: url,
      success: function () { wx.showToast({ title: title || '链接已复制，到浏览器打开', icon: 'none' }); }
    });
  },

  /* ---------------- 咨询记录技能标签：全屏深度解读（FB-44） ----------------
   * 对齐 xiaoxuan.html DF-43：点标签只弹解读正文，不跳技能详情页、不调 consume、不扣费。
   * 取数：GET /chat/analysis_result/{analysis_id} → reply/analysis/result/content。
   * 卡片没有 analysis_id 时先拉一次详情兜底，仍无则提示「该技能未生成深度解读，无法查看。」
   */
  onSkillChipTap: function (e) {
    this._tapSkillChip(e.currentTarget.dataset.idx, e.currentTarget.dataset.type);
  },

  _tapSkillChip: function (idx, type) {
    var self = this;
    var rec = this.data.historyRecords[idx];
    if (!rec || !type) return;
    this._skillRetry = { idx: idx, type: type };
    var chip = (rec.skillChips || []).filter(function (c) { return c.type === type; })[0];
    if (!chip) return;
    if (chip.analysisId) {
      this._openSkillAnalysis(type, chip.analysisId);
      return;
    }
    if (!rec.id) {
      this._showSkillAnalysisEmpty();
      return;
    }
    // 列表接口不带 analysis_id：拉一次详情兜底，成功后缓存回卡片，二次点击直接命中
    var key = 'detail_' + rec.id;
    this._skillInflight = this._skillInflight || {};
    if (this._skillInflight[key]) return;
    this._skillInflight[key] = true;
    wx.showLoading({ title: '加载中…', mask: true });
    api.request('/credits/questions/' + rec.id).then(function (res) {
      var aid = self._pickAnalysisId(res && res.code === 0 ? res.data : null, type);
      if (aid) self._patchChipAnalysisId(idx, type, aid);
      return aid;
    }).then(function (aid) {
      wx.hideLoading();
      delete self._skillInflight[key];
      if (aid) self._openSkillAnalysis(type, aid);
      else self._showSkillAnalysisEmpty();
    }).catch(function (err) {
      wx.hideLoading();
      delete self._skillInflight[key];
      console.warn('[FB-44] 技能解读 id 兜底失败', err);
      self._openSkillAnalysisError();
    });
  },

  /** 详情 usages[].analysis_id → 指定 type 的 id（与 _restoreThread 同口径，含追问） */
  _pickAnalysisId: function (detail, type) {
    if (!detail) return '';
    var found = '';
    function collect(it) {
      (it.usages || []).forEach(function (u) {
        if (!found && u && u.tool === type && u.analysis_id) found = u.analysis_id;
      });
    }
    collect(detail);
    (detail.followups || []).forEach(collect);
    return found;
  },

  _patchChipAnalysisId: function (idx, type, analysisId) {
    var rec = this.data.historyRecords[idx];
    if (!rec) return;
    var chips = (rec.skillChips || []).map(function (c) {
      return c.type === type ? { type: c.type, icon: c.icon, cls: c.cls, label: c.label, analysisId: analysisId } : c;
    });
    var p = {};
    p['historyRecords[' + idx + '].skillChips'] = chips;
    this.setData(p);
  },

  /** 拉正文并渲染；同一 analysisId 请求中不重复发起（in-flight 防抖） */
  _openSkillAnalysis: function (type, analysisId) {
    var self = this;
    if (!analysisId) {
      this._showSkillAnalysisEmpty();
      return;
    }
    var key = 'skill_' + analysisId;
    this._skillInflight = this._skillInflight || {};
    if (this._skillInflight[key]) return;
    this._skillInflight[key] = true;
    this._skillRetry = { idx: (this._skillRetry || {}).idx, type: type, analysisId: analysisId };
    this.setData({
      showSkillAnalysis: true,
      activeAnalysisSource: 'analysis',
      skillAnalysisTitle: '深度解读',
      skillAnalysisState: 'loading',
      skillAnalysisMsg: '正在生成深度解读…',
      skillAnalysisHtml: ''
    });
    this._stopIdleHint();
    api.request('/chat/analysis_result/' + analysisId, { timeout: 60000 }).then(function (j) {
      delete self._skillInflight[key];
      var text = self._analysisText(j);
      if (!text) {
        self.setData({ skillAnalysisState: 'error', skillAnalysisMsg: '暂无深度解读' });
        return;
      }
      self.setData({
        skillAnalysisState: 'ready',
        skillAnalysisHtml: md.chatHtml(text)
      });
    }).catch(function (err) {
      delete self._skillInflight[key];
      console.warn('[FB-44] 深度解读加载失败', err);
      self.setData({ skillAnalysisState: 'error', skillAnalysisMsg: '暂无深度解读' });
    });
  },

  /** analysis_result 兼容字段：reply / analysis / result / content；兼容 code+data 包裹 */
  _analysisText: function (j) {
    if (!j) return '';
    var d = (j.code === 0 && j.data) ? j.data : j;
    var t = d.reply || d.analysis || d.result || d.content || '';
    return String(t || '').trim();
  },

  /** 无 analysis_id：只提示，不空态、不退回详情（对齐参考页 DF-43 口径） */
  _showSkillAnalysisEmpty: function () {
    this.setData({
      showSkillAnalysis: true,
      skillAnalysisState: 'none',
      skillAnalysisMsg: '该技能未生成深度解读，无法查看。',
      skillAnalysisHtml: ''
    });
  },

  _openSkillAnalysisError: function () {
    this.setData({
      showSkillAnalysis: true,
      skillAnalysisState: 'error',
      skillAnalysisMsg: '暂无深度解读',
      skillAnalysisHtml: ''
    });
  },

  onSkillAnalysisRetry: function () {
    if (this.data.activeAnalysisSource === 'answer') {
      this._restorePromise = null;   // 详情可能失败过，重试用一次全新请求
      this._openAnswerOrLoad(this.data.skillAnalysisTitle);
      return;
    }
    var r = this._skillRetry || {};
    if (r.analysisId) {
      this._openSkillAnalysis(r.type, r.analysisId);
      return;
    }
    if (r.type && r.idx !== undefined) this._tapSkillChip(r.idx, r.type);
  },

  closeSkillAnalysis: function () {
    this.setData({
      showSkillAnalysis: false,
      skillAnalysisState: '',
      skillAnalysisMsg: '',
      skillAnalysisHtml: ''
    });
    this._maybeStartIdleHint();
  },

  /* ---------------- DF-54：主问题 / 追问 → 全屏解读（复用 FB-44 的同一层） ---------------- */

  onPinnedQuestionTap: function () {
    if (!this.data.pinned) return;
    this._answerTarget = { kind: 'root' };
    this._openAnswerOrLoad('深度解读');
  },

  onFollowupTap: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var p = this.data.pinned;
    var fu = p && (p.followups || [])[idx];
    if (!fu) return;
    this._answerTarget = { kind: 'followup', idx: idx };
    this._openAnswerOrLoad('追问 · 深度解读');
  },

  /** 详情已回来直接渲染 answer；未回来则先拉详情（复用 _restoreThread），再按目标取正文 */
  _openAnswerOrLoad: function (title) {
    var self = this;
    var p = this.data.pinned;
    if (!p) return;
    if (p.answerLoaded) {
      this._openAnswerModal(this._targetAnswer(), title);
      return;
    }
    if (this._answerLoading) return;
    this._answerLoading = true;
    this.setData({
      showSkillAnalysis: true,
      activeAnalysisSource: 'answer',
      skillAnalysisTitle: title || '深度解读',
      skillAnalysisState: 'loading',
      skillAnalysisMsg: '解读加载中…',
      skillAnalysisHtml: ''
    });
    if (!this._restorePromise && p.id) this._restoreThread(p.id);
    var done = function () {
      self._answerLoading = false;
      if ((self.data.pinned || {}).answerLoaded) {
        self._openAnswerModal(self._targetAnswer(), title);
      } else {
        self.setData({ skillAnalysisState: 'error', skillAnalysisMsg: '暂无深度解读' });
      }
    };
    if (this._restorePromise) this._restorePromise.then(done).catch(done);
    else done();
  },

  _targetAnswer: function () {
    var p = this.data.pinned || {};
    var t = this._answerTarget || {};
    if (t.kind === 'followup') {
      var fu = (p.followups || [])[t.idx];
      return fu ? fu.answer : '';
    }
    return p.questionAnswer || '';
  },

  _openAnswerModal: function (text, title) {
    var t = String(text || '').trim();
    this.setData({
      showSkillAnalysis: true,
      activeAnalysisSource: 'answer',
      skillAnalysisTitle: title || '深度解读',
      skillAnalysisState: t ? 'ready' : 'none',
      skillAnalysisMsg: t ? '' : '这条暂无深度解读',
      skillAnalysisHtml: t ? md.chatHtml(t) : ''
    });
  },

  /* ---------------- DF-54：主问题 / 追问 长按删除（同一行 tap=看解读，longpress=删） ---------------- */

  onPinnedQuestionLongPress: function () {
    var p = this.data.pinned;
    if (!p || !p.id) return;
    var n = (p.followups || []).length;
    wx.vibrateShort({ type: 'medium' });
    this.setData({
      delOpen: true,
      delKind: 'root',
      delId: p.id,
      delIdx: -1,
      delText: n > 0
        ? '删除主问题将同时删除其下 ' + n + ' 条追问，且无法恢复。'
        : '确定删除这条主问题？删除后无法恢复。'
    });
  },

  onFollowupLongPress: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var p = this.data.pinned;
    var fu = p && (p.followups || [])[idx];
    if (!fu) return;
    wx.vibrateShort({ type: 'medium' });
    this.setData({
      delOpen: true,
      delKind: 'followup',
      delId: fu.id,
      delIdx: idx,
      delText: '确定删除这条追问？删除后无法恢复。'
    });
  },

  /** 删主问题：DELETE 根 id（后端级联追问），并清空置顶区与解读层 */
  _deleteRoot: function (id) {
    var self = this;
    if (!id || this._deleting) return;
    this._deleting = true;
    wx.showLoading({ title: '删除中…', mask: true });
    api.request('/credits/questions/' + id, { method: 'DELETE' }).then(function (res) {
      wx.hideLoading();
      self._deleting = false;
      if (!res || res.code !== 0) {
        wx.showToast({ title: (res && (res.detail || res.msg)) || '删除失败', icon: 'none' });
        return;
      }
      if (String(id) === String(self.rootQuestionId)) {
        self.rootQuestionId = null;
        self.questionId = null;
        self.chatMsgId = null;
      }
      self.threadTypes = [];
      self._restorePromise = null;
      var rest = (self.data.historyRecords || []).filter(function (r) {
        return String(r.id) !== String(id) && String(r.qid) !== String(id);
      });
      self.setData({
        pinned: null,
        chips: [],
        sentFeishuUrl: '',
        sentVisible: false,
        sentContent: '',
        showSkillAnalysis: false,
        skillAnalysisState: '',
        skillAnalysisMsg: '',
        skillAnalysisHtml: '',
        // 咨询记录里同一条卡片一并移除，避免本地残留已删记录
        historyRecords: rest,
        historyTotal: Math.max(0, self.data.historyTotal - 1),
        historyShown: countShown(rest),
        sessionRecords: (self.data.sessionRecords || []).filter(function (s) {
          return String(s.qid) !== String(id);
        })
      });
      wx.showToast({ title: '已删除', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self._deleting = false;
      console.warn('[DF-54] 删除主问题失败', err);
      wx.showToast({ title: '删除失败，请稍后重试', icon: 'none' });
    });
  },

  /** 删单条追问：DELETE 追问 id，同步置顶区与咨询记录卡片的追问列表 */
  _deleteFollowup: function (id) {
    var self = this;
    if (!id || this._deleting) return;
    this._deleting = true;
    wx.showLoading({ title: '删除中…', mask: true });
    api.request('/credits/questions/' + id, { method: 'DELETE' }).then(function (res) {
      wx.hideLoading();
      self._deleting = false;
      if (!res || res.code !== 0) {
        wx.showToast({ title: (res && (res.detail || res.msg)) || '删除失败', icon: 'none' });
        return;
      }
      var p = self.data.pinned;
      var patch = {
        // 解读层若正展示被删的这条，收起
        showSkillAnalysis: false,
        skillAnalysisState: '',
        skillAnalysisMsg: '',
        skillAnalysisHtml: ''
      };
      if (p) {
        patch.pinned = {
          id: p.id,
          timeText: p.timeText,
          question: p.question,
          questionAnswer: p.questionAnswer,
          answerLoaded: p.answerLoaded,
          feishuUrl: p.feishuUrl,
          followups: (p.followups || []).filter(function (f) { return String(f.id) !== String(id); })
        };
      }
      patch.historyRecords = (self.data.historyRecords || []).map(function (r) {
        if (!r.followups || !r.followups.length) return r;
        var next = r.followups.filter(function (f) { return String(f.id) !== String(id); });
        if (next.length === r.followups.length) return r;
        var out = {};
        for (var k in r) { if (Object.prototype.hasOwnProperty.call(r, k)) out[k] = r[k]; }
        out.followups = next;
        out.followupCount = Math.max(0, (r.followupCount || r.followups.length) - 1);
        return out;
      });
      self.setData(patch);
      wx.showToast({ title: '已删除', icon: 'none' });
    }).catch(function (err) {
      wx.hideLoading();
      self._deleting = false;
      console.warn('[DF-54] 删除追问失败', err);
      wx.showToast({ title: '删除失败，请稍后重试', icon: 'none' });
    });
  },

  /**
   * 继续追问（照参考页 continueFollowupFromRecord）：
   * 关闭咨询记录 → 面板恢复该记录（问题/时间/追问/技能标签）→
   * 用 analysis_result 重绑技能与盘面 → 再发送时 target_id = 根 id（cost=0）
   */
  onContinue: function (e) {
    var rec = this.data.historyRecords[e.currentTarget.dataset.idx];
    if (!rec || !rec.qid) return;
    var rootId = rec.qid;            // question_records 根 id
    this.rootQuestionId = rootId;
    this.questionId = null;          // 下一轮 consume 会返回本条追问的 id
    this.chatMsgId = null;
    this.threadTypes = [];
    this.autoMetas = [];
    this.setData({
      showHistory: false,
      inputOpen: false,
      topOpen: true,                 // 面板保持展开，先展示恢复后的置顶内容
      input: '',
      sentVisible: false,
      sentContent: '',
      sentFeishuUrl: '',
      lastQuestion: rec.question || this.data.lastQuestion,
      pinned: this._pinnedFromRecord(rec)
    });
    this._restoreThread(rootId);
    // DF-104 补充：切换根问题/追问后换绑新 session，避免「聊天记录」仍显示旧会话内容
    this._restartSession();
    wx.showToast({ title: '已衔接该记录，可直接提问', icon: 'none' });
  },

  /** 列表项兜底（详情接口没回来前先展示问题与时间；answer 需等详情） */
  _pinnedFromRecord: function (rec) {
    return {
      id: rec.qid || rec.id,
      timeText: fmtFullTime(rec.createdAt),
      question: rec.question || '',
      questionAnswer: '',
      answerLoaded: false,
      feishuUrl: rec.reportUrl || '',
      followups: (rec.followups || []).map(function (f) {
        return { id: f.id, text: f.text || f.question || '', answer: '' };
      })
    };
  },

  _pinnedFromDetail: function (d) {
    return {
      id: d.id,
      timeText: fmtFullTime(d.created_at),
      question: d.question || '',
      questionAnswer: d.answer || '',
      answerLoaded: true,
      feishuUrl: d.feishu_doc_url || '',
      followups: (d.followups || []).map(function (f) {
        return { id: f.id, text: f.question || '', answer: f.answer || '' };
      })
    };
  },

  /**
   * 拉详情 → 恢复置顶内容 + 技能标签；
   * 技能走 paipanUtil.restoreThread（analysis_result → pan_info → 本地重算盘面）。
   */
  _restoreThread: function (rootId) {
    var self = this;
    if (!api.getToken()) return;
    this._restorePromise = api.request('/credits/questions/' + rootId).then(function (res) {
      var d = res && res.code === 0 ? res.data : null;
      if (!d) return;
      var types = [];
      var aids = {};
      function collect(it) {
        (it.usages || []).forEach(function (u) {
          var t = u && u.tool;
          if (!t) return;
          if (types.indexOf(t) < 0) types.push(t);
          if (u.analysis_id && !aids[t]) aids[t] = u.analysis_id;
        });
      }
      collect(d);
      (d.followups || []).forEach(collect);

      self.threadTypes = types;
      self._syncStockLinked(d);      // DF-67：恢复该记录时按其实际 usages 判定证券条件池
      self.setData({
        pinned: self._pinnedFromDetail(d),
        sentFeishuUrl: d.feishu_doc_url || '',
        // DF-127：根问题正文以详情为准（列表项不一定带根问题文本）
        rootQuestion: d.question || self.data.rootQuestion || ''
      });
      // 先按类型挂标签（详情字段已够），盘面数据回来后再补 detail
      self.syncChips();

      var restoreTask = paipanUtil.restoreThread(types, aids, d.created_at).then(function (restored) {
        var g = app().globalData;
        if (g) g.paipan = restored || {};
        self.syncChips();
        self._restorePromise = null;
      });
      return restoreTask;
    }).catch(function (err) {
      console.warn('[chat] 追问上下文加载失败', err);
      self._restorePromise = null;
    });
  },

  /** 置顶区「查看咨询报告」：小程序内预览 PDF（DF-51） */
  onPinnedFeishu: function () {
    var p = this.data.pinned;
    if (!p || !p.feishuUrl) return;
    this._openReport({ id: p.id, url: p.feishuUrl });
  },

  /** 发送后徽标「📄 查看咨询报告 ↗」：小程序内预览 PDF（DF-51） */
  onSentFeishu: function () {
    var url = this.data.sentFeishuUrl;
    if (!url) return;
    var rootId = this.rootQuestionId || (this.data.pinned && this.data.pinned.id) || '';
    this._openReport({ id: rootId, url: url });
  },

  /** 回复落地后刷新置顶上下文（参考页 _xbRefreshConsultPanelAfterReply） */
  _refreshPanel: function (rootId) {
    var self = this;
    if (!rootId || !api.getToken()) {
      this.setData({ sentVisible: false });
      return;
    }
    api.request('/credits/questions/' + rootId).then(function (res) {
      var d = res && res.code === 0 ? res.data : null;
      if (!d) {
        self.setData({ sentVisible: false });
        return;
      }
      self.threadTypes = null;       // 回到「以已绑定技能为准」
      self._syncStockLinked(d);      // DF-67：回复落地后同步证券条件池触发标记
      self.setData({
        pinned: self._pinnedFromDetail(d),
        sentVisible: false,
        sentContent: '',
        sentFeishuUrl: ''
      });
      self.syncChips();
    }).catch(function () {
      self.setData({ sentVisible: false });
    });
  },

  /** 删除记录：DELETE /credits/questions/{id}（后端连同追问、评论一起删） */
  onDeleteRecord: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var rec = this.data.historyRecords[idx];
    if (!rec) return;
    // 参考页为浅色自绘确认框，这里先开弹框，真正删除在 confirmDelete
    this.setData({
      delOpen: true,
      delIdx: idx,
      delKind: 'record',
      delId: rec.id,
      delText: '确定要删除这条咨询记录（含其下所有追问）吗？删除后无法恢复。'
    });
  },

  cancelDelete: function () {
    this.setData({ delOpen: false, delIdx: -1, delKind: 'record', delId: '', delText: '' });
  },

  confirmDelete: function () {
    var kind = this.data.delKind || 'record';
    var idx = this.data.delIdx;
    var delId = this.data.delId;
    this.setData({ delOpen: false, delKind: 'record', delId: '' });
    if (kind === 'root') {
      this._deleteRoot(delId);
      return;
    }
    if (kind === 'followup') {
      this._deleteFollowup(delId);
      return;
    }
    var rec = this.data.historyRecords[idx];
    if (!rec) return;
    var self = this;
    api.request('/credits/questions/' + rec.id, { method: 'DELETE' })
      .then(function (res) {
        if (!res || res.code !== 0) {
          wx.showToast({ title: (res && (res.detail || res.msg)) || '删除失败', icon: 'none' });
          return;
        }
        var list = self.data.historyRecords.slice();
        list.splice(idx, 1);
        // 删的正好是当前追问锚点 → 解除绑定，避免后续追问写到已删除的记录上
        if (String(rec.id) === String(self.rootQuestionId)) {
          self.rootQuestionId = null;
          self.questionId = null;
          self.chatMsgId = null;
        }
        self.setData({
          historyRecords: list,
          historyTotal: Math.max(0, self.data.historyTotal - 1),
          historyShown: countShown(list),
          // 本地兜底列表同步剔除，避免接口失败回退时又冒出来
          sessionRecords: (self.data.sessionRecords || []).filter(function (s) {
            return String(s.qid) !== String(rec.id);
          })
        });
      })
      .catch(function (err) {
        wx.showToast({ title: (err && err.message) || '删除失败', icon: 'none' });
      });
  },

  patchMsgField: function (id, field, value) {
    var list = this.data.messages;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id !== id) continue;
      var p = {};
      p['messages[' + i + '].' + field] = value;
      this.setData(p);
      this.buildHistory();
      return;
    }
  },

  /* ---------------- 个人中心菜单（参考页 #profileModal） ---------------- */
  openProfile: function () {
    if (this.data.recording) {
      wx.showToast({ title: '录音中，结束后再打开', icon: 'none' });
      return;
    }
    var cu = api.readUser();
    this.setData({
      showProfile: true,
      inputOpen: false,
      nicknameEditing: false,
      profileName: this.data.profileName || this.data.userName || '',
      profileAvatar: (cu && cu.avatar_url) || this.data.profileAvatar || ''
    });
    this._stopIdleHint();
    this.loadBalance();
    this._loadProfile();
  },

  closeProfile: function () {
    this.setData({ showProfile: false, nicknameEditing: false });
    this._maybeStartIdleHint();
  },

  onProfileHistory: function () {
    this.setData({ showProfile: false });
    this.openHistory();
    // 只有真的打开了咨询记录才记住「来自个人中心」
    this.historyFromProfile = this.data.showHistory;
  },

  /** 我的积分：打开混合流水全屏层（DF-57，内嵌层，不新增页面 / 不改 app.json） */
  onProfileCredits: function () {
    if (!api.getToken()) { this.pendingAction = 'credits'; this.setData({ showLogin: true }); return; }
    this.setData({ showCredits: true });
    this._stopIdleHint();
    this.loadCreditsBalance();
    this.loadLedger(false);
  },
  closeCredits: function () { this.setData({ showCredits: false }); this._maybeStartIdleHint(); },

  /** 拉取余额与今日已消耗（沿用 /credits/balance，口径与网页一致） */
  loadCreditsBalance: function () {
    var self = this;
    api.getBalance().then(function (d) {
      if (d && typeof d.credits === 'number') {
        self.setData({ creditsBalance: d.credits, creditsTodayUsed: d.today_used || 0 });
      }
    }).catch(function () { /* 忽略：余额刷新失败不阻塞流水列表 */ });
  },

  /** 拉取积分混合流水；append=false 首屏/下拉刷新，true 触底追加 */
  loadLedger: function (append) {
    var self = this;
    if (this._ledgerLoading) return;
    if (!api.getToken()) {
      this.setData({ ledgerLoading: false, ledgerError: '请先登录后查看积分记录' });
      return;
    }
    var page = append ? (this.data.ledgerPage + 1) : 1;
    this._ledgerLoading = true;
    var patch = { ledgerLoading: !append, ledgerLoadingMore: !!append, ledgerError: '' };
    if (!append) { patch.ledgerItems = []; }
    this.setData(patch);

    api.request('/credits/ledger?page=' + page + '&size=' + this.data.ledgerPageSize)
      .then(function (res) {
        if (!res || res.code !== 0 || !res.data) {
          throw new Error((res && (res.detail || res.msg)) || '加载失败');
        }
        var items = (res.data.items || []).map(function (it) { return self._toLedgerItem(it); });
        var merged = append ? (self.data.ledgerItems || []).concat(items) : items;
        // usage 与 transaction 两套 id 各自从 1 起，跨表可能同号且 kind 同为 consume → 按 src+kind+id 去重，
        // 避免跨表同号被误删（原仅 kind+id 会误删一条）
        var seen = {};
        merged = merged.filter(function (r) {
          var k = (r.src || '') + '-' + r.kind + '-' + r.id;
          if (seen[k]) return false;
          seen[k] = true;
          return true;
        });
        self._ledgerLoading = false;
        self.setData({
          ledgerItems: merged,
          ledgerTotal: res.data.total || merged.length,
          ledgerPage: page,
          ledgerLoading: false,
          ledgerLoadingMore: false,
          ledgerError: ''
        });
      })
      .catch(function (err) {
        self._ledgerLoading = false;
        var msg = (err && err.message) || '加载失败';
        if (/登录已过期/.test(msg)) {
          self.setData({ loggedIn: false, showCredits: false, showLogin: true });
          return;
        }
        if (append) {
          // 追加失败：保留已加载内容，底部给「加载失败，点击重试」
          self.setData({ ledgerLoadingMore: false, ledgerError: msg });
          return;
        }
        // 首屏失败：空态区 ❌ 错误 + 「点击重试」
        self.setData({ ledgerItems: [], ledgerLoading: false, ledgerError: msg });
      });
  },

  /** 后端流水项 → 展示项：补展示文案/颜色/可跳标记 */
  _toLedgerItem: function (it) {
    var isConsume = it.kind === 'consume';
    var q = it.root_question || it.ask || '';
    return {
      key: (it.src || '') + '-' + it.kind + '-' + it.id,
      src: it.src || '',
      kind: it.kind,
      amount: it.amount || 0,
      sign: isConsume ? '-' : '+',
      amountCls: isConsume ? 'amt-consume' : 'amt-increase',
      reasonText: it.reason_text || (isConsume ? '积分消耗' : '积分增加'),
      question: isConsume ? (q || '综合分析') : '',
      tool: it.tool || '',
      timeText: fmtFullTime(it.created_at),
      clickable: isConsume && !!it.root_question_id,
      rootQuestionId: it.root_question_id || null
    };
  },

  onLedgerScrollToLower: function () {
    var d = this.data;
    if (d.ledgerLoading || d.ledgerLoadingMore || d.ledgerError) return;
    if (d.ledgerItems.length >= (d.ledgerTotal || 0)) return;
    this.loadLedger(true);
  },
  onLedgerRefresh: function () {
    this.loadCreditsBalance();
    this.loadLedger(false);
  },
  retryLedger: function () { this.loadLedger(this.data.ledgerItems.length > 0); },

  /** 消耗项点击 → 关闭积分层与个人中心 → 恢复主问题上下文 → 回到主页可直接追问（追问同样计 1 分） */
  onLedgerItemTap: function (e) {
    var idx = e.currentTarget.dataset.idx;
    var item = this.data.ledgerItems[idx];
    if (!item || !item.clickable) {
      wx.showToast({ title: '该记录暂不支持跳转追问', icon: 'none' });
      return;
    }
    var rootId = item.rootQuestionId;
    this.rootQuestionId = rootId;
    this.questionId = null;
    this.chatMsgId = null;
    this.threadTypes = [];
    this.autoMetas = [];
    this.setData({
      showCredits: false,
      showProfile: false,
      inputOpen: false,
      topOpen: true,
      input: '',
      sentVisible: false,
      sentContent: '',
      sentFeishuUrl: '',
      lastQuestion: item.question || this.data.lastQuestion,
      pinned: {
        id: rootId, timeText: item.timeText, question: item.question || '',
        questionAnswer: '', answerLoaded: false, feishuUrl: '', followups: []
      }
    });
    this._restoreThread(rootId);
    wx.showToast({ title: '已衔接该问题，可直接追问', icon: 'none' });
  },

  onCreditsRecharge: function () {
    wx.showModal({
      title: '充值',
      content: '小程序暂未开通支付，请前往网页版「万机」完成充值。',
      showCancel: false
    });
  },

  /** 我的档案：打开列表并拉取（内嵌全屏层，不新增页面 / 不改 app.json） */
  onArchives: function () {
    if (!api.getToken()) { this.pendingAction = 'archives'; this.setData({ showLogin: true }); return; }
    this.setData({ showArchives: true });
    this._stopIdleHint();
    this.loadArchives();
  },
  closeArchives: function () { this.setData({ showArchives: false }); this._maybeStartIdleHint(); },
  closeArchiveEditor: function () { this.setData({ showArchiveEditor: false }); },

  /** 拉取档案列表，附加展示用的关系中文与出生文案 */
  loadArchives: function () {
    var self = this;
    this.setData({ archivesLoading: true });
    api.request('/archives').then(function (res) {
      var list = (res && res.code === 0 && res.data) ? res.data : [];
      var mapped = list.map(function (a) {
        return {
          id: a.id, name: a.name, nickname: a.nickname, gender: a.gender,
          relationship: a.relationship, is_self: !!a.is_self,
          relationLabel: RELATION_LABELS[a.relationship] || '其他',
          birthText: self._archBirthText(a),
          birth_year: a.birth_year,
          birth_month: a.birth_month,
          birth_day: a.birth_day,
          birth_hour: a.birth_hour,
          birth_minute: a.birth_minute
        };
      });
      self.setData({ archives: mapped });
    }).catch(function (e) {
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' });
    }).then(function () {
      self.setData({ archivesLoading: false });
    });
  },

  _archBirthText: function (a) {
    var parts = [];
    if (a.birth_year) parts.push(String(a.birth_year));
    if (a.birth_month) parts.push((a.birth_month < 10 ? '0' : '') + a.birth_month);
    if (a.birth_day) parts.push((a.birth_day < 10 ? '0' : '') + a.birth_day);
    var d = parts.length ? parts.join('-') : '';
    var t = '';
    if (a.birth_hour != null && a.birth_minute != null) {
      t = (a.birth_hour < 10 ? '0' : '') + a.birth_hour + ':' + (a.birth_minute < 10 ? '0' : '') + a.birth_minute;
    } else if (a.birth_hour != null) {
      t = (a.birth_hour < 10 ? '0' : '') + a.birth_hour + ':00';
    }
    return (d || '出生未填') + (t ? ' ' + t : '');
  },

  /** 新增档案：清空表单 */
  onNewArchive: function () {
    this.setData({
      archEditing: null,
      archGenderIndex: 0,
      archRelationIndex: ARCH_DEFAULT_RELATION_IDX,
      archForm: { nickname: '', gender: '', relationship: 'other', birth_year: '', birth_month: '', birth_day: '', birth_hour: '', birth_minute: '' },
      showArchiveEditor: true
    });
  },

  /** 编辑档案：用列表数据回填表单 */
  onEditArchive: function (e) {
    var id = e.currentTarget.dataset.id;
    var a = this.data.archives.filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var gIdx = 0;
    if (a.gender === '男') gIdx = 1; else if (a.gender === '女') gIdx = 2;
    var rIdx = RELATION_KEYS.indexOf(a.relationship);
    if (rIdx < 0) rIdx = ARCH_DEFAULT_RELATION_IDX;
    this.setData({
      archEditing: a,
      archGenderIndex: gIdx,
      archRelationIndex: rIdx,
      archForm: {
        nickname: a.nickname || '',
        gender: a.gender || '',
        relationship: a.relationship || 'other',
        birth_year: a.birth_year != null ? String(a.birth_year) : '',
        birth_month: a.birth_month != null ? String(a.birth_month) : '',
        birth_day: a.birth_day != null ? String(a.birth_day) : '',
        birth_hour: a.birth_hour != null ? String(a.birth_hour) : '',
        birth_minute: a.birth_minute != null ? String(a.birth_minute) : ''
      },
      showArchiveEditor: true
    });
  },

  /** 表单输入：统一回写 archForm[field] */
  onArchInput: function (e) {
    var field = e.currentTarget.dataset.field;
    var patch = {};
    patch['archForm.' + field] = e.detail.value;
    this.setData(patch);
  },
  onArchGenderChange: function (e) { this.setData({ archGenderIndex: Number(e.detail.value) }); },
  onArchRelationChange: function (e) { this.setData({ archRelationIndex: Number(e.detail.value) }); },

  /** 保存：本地校验 → POST（含 name）或 PUT（不含 name，避免覆盖 name —— 网页端缺陷 #1） */
  onSaveArchive: function () {
    if (this.data.archSaving) return;
    var form = this.data.archForm;
    var nickname = (form.nickname || '').trim();
    if (!nickname) { wx.showToast({ title: '请输入昵称', icon: 'none' }); return; }
    if (nickname.length > 64) { wx.showToast({ title: '昵称不能超过 64 字', icon: 'none' }); return; }
    var gIdx = this.data.archGenderIndex;
    if (gIdx <= 0) { wx.showToast({ title: '请选择性别', icon: 'none' }); return; }
    var gender = ARCH_GENDER_OPTIONS[gIdx];
    var rIdx = this.data.archRelationIndex;
    var relKey = RELATION_KEYS[rIdx];
    if (!relKey || RELATION_KEYS.indexOf(relKey) < 0) { wx.showToast({ title: '请选择关系', icon: 'none' }); return; }
    var parsed = this._parseArchBirth(form);
    if (parsed.error) { wx.showToast({ title: parsed.error, icon: 'none' }); return; }

    var body = {
      nickname: nickname,
      gender: gender,
      relationship: relKey,
      birth_year: parsed.birth_year,
      birth_month: parsed.birth_month,
      birth_day: parsed.birth_day,
      birth_hour: parsed.birth_hour,
      birth_minute: parsed.birth_minute
    };
    if (!this.data.archEditing) { body.name = nickname; } // 新增带 name；编辑(PUT)不带 name

    var self = this;
    this.setData({ archSaving: true });
    var req = this.data.archEditing
      ? api.request('/archives/' + this.data.archEditing.id, { method: 'PUT', data: body })
      : api.request('/archives', { method: 'POST', data: body });
    req.then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已保存', icon: 'success' });
        self.setData({ showArchiveEditor: false });
        // DF-61：新增档案后写标记，待奇门页 onShow 消费并自动选中排盘
        if (!self.data.archEditing) {
          var g = app().globalData;
          var d = (res && res.data) || {};
          var nid = (d.id != null) ? d.id : ((d.archive && d.archive.id != null) ? d.archive.id : null);
          if (nid != null) {
            g._newArchiveId = String(nid);
            g._newArchiveKey = null;
          } else {
            g._newArchiveId = null;
            g._newArchiveKey = {
              nickname: nickname,
              birth_year: parsed.birth_year,
              birth_month: parsed.birth_month,
              birth_day: parsed.birth_day,
              birth_hour: parsed.birth_hour,
              birth_minute: parsed.birth_minute
            };
          }
        }
        self.loadArchives();
      } else {
        var msg = (res && (res.detail || res.msg)) || '保存失败';
        wx.showToast({ title: msg, icon: 'none' });
      }
    }).catch(function (e) {
      wx.showToast({ title: (e && e.message) || '网络请求失败', icon: 'none' });
    }).then(function () {
      self.setData({ archSaving: false });
    });
  },

  /** 解析出生字段：空→null，否则校验范围（年月齐全时校验该月真实天数） */
  _parseArchBirth: function (form) {
    var checks = [
      ['birth_year', 1900, 2100, '出生年需在 1900–2100 之间'],
      ['birth_month', 1, 12, '出生月需在 1–12 之间'],
      ['birth_hour', 0, 23, '出生时需在 0–23 之间'],
      ['birth_minute', 0, 59, '出生分需在 0–59 之间']
    ];
    var out = {};
    for (var i = 0; i < checks.length; i++) {
      var c = checks[i], raw = (form[c[0]] || '').trim();
      if (raw === '') { out[c[0]] = null; continue; }
      if (!/^\d+$/.test(raw)) { return { error: c[3] }; }
      var n = parseInt(raw, 10);
      if (n < c[1] || n > c[2]) { return { error: c[3] }; }
      out[c[0]] = n;
    }
    var dayRaw = (form.birth_day || '').trim();
    if (dayRaw === '') { out.birth_day = null; }
    else {
      if (!/^\d+$/.test(dayRaw)) { return { error: '出生日需在 1–31 之间' }; }
      var d = parseInt(dayRaw, 10);
      if (d < 1 || d > 31) { return { error: '出生日需在 1–31 之间' }; }
      if (out.birth_year != null && out.birth_month != null) {
        var dim = new Date(out.birth_year, out.birth_month, 0).getDate();
        if (d > dim) { return { error: '该月没有 ' + d + ' 号' }; }
      }
      out.birth_day = d;
    }
    return out;
  },

  /** 删除：自己的档案不显示删除入口；二次确认后调 DELETE */
  onDeleteArchive: function (e) {
    var id = e.currentTarget.dataset.id;
    var a = this.data.archives.filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var self = this;
    wx.showModal({
      title: '删除档案',
      content: '确定删除「' + (a.nickname || '未命名') + '」的档案吗？',
      success: function (r) {
        if (!r.confirm) return;
        api.request('/archives/' + id, { method: 'DELETE' }).then(function (res) {
          if (res && res.code === 0) {
            wx.showToast({ title: '已删除', icon: 'success' });
            self.loadArchives();
          } else {
            var msg = (res && (res.detail || res.msg)) || '删除失败';
            wx.showToast({ title: msg, icon: 'none' });
          }
        }).catch(function (err) {
          wx.showToast({ title: (err && err.message) || '网络请求失败', icon: 'none' });
        });
      }
    });
  },

  /* ---- 头像口型动画（DF-55） ---- */
  // 按头像文件查定位配置，写入 mouthRect（无配置则 null → 不渲染口型层）
  _applyMouthRect: function (avatarFile) {
    var rect = avatarMouth.getMouthRect(avatarFile);
    this.setData({ mouthRect: rect, mouthSx: 1, mouthSy: 1 });
  },
  // 播报开始：120ms 节拍用双正弦模拟开合（无 analyser，与网页模拟分支同参数）
  _startMouth: function () {
    if (this._mouthTimer) return;            // 幂等：已在跑不重复开
    if (!this.data.mouthRect) return;        // 无定位配置不显示口型
    var self = this;
    var phase = 0;
    this._mouthTimer = setInterval(function () {
      phase += 0.12;
      var v1 = Math.sin(phase) * 0.5 + 0.5;
      var v2 = Math.sin(phase * 2.3 + 1.2) * 0.5 + 0.5;
      var level = (v1 * 0.45 + v2 * 0.55) * 1.3;
      if (level < 0) level = 0;
      if (level > 1) level = 1;
      self.setData({
        mouthSy: 1.0 + level * 1.2,          // 1.0（闭）– 2.2（张）
        mouthSx: 0.97 + level * 0.15         // 0.97 – 1.12
      });
    }, 120);
  },
  // 播报结束/切头像：清定时器、复位缩放（隐藏由 speaking 状态控制）
  _stopMouth: function () {
    if (this._mouthTimer) { clearInterval(this._mouthTimer); this._mouthTimer = null; }
    this.setData({ mouthSx: 1, mouthSy: 1 });
  },

  setAvatar: function (idx) {
    var n = AVATARS.length;
    var i = ((idx % n) + n) % n;
    this.setData({
      avatarIdx: i,
      avatarSrc: env.getApiOrigin() + AVATARS[i].file,
      avatarErr: false
    });
    // 切换头像：先停旧口型，刷新定位，若仍在播报则在新头像上重启动画
    this._stopMouth();
    this._applyMouthRect(AVATARS[i].file);
    if (this.data.speaking) { this._startMouth(); }
  },

  prevAvatar: function () { this.setAvatar(this.data.avatarIdx - 1); },

  nextAvatar: function () { this.setAvatar(this.data.avatarIdx + 1); },

  onAvatarErr: function () {
    // 头像加载失败：回退占位符并隐藏口型，避免白块/错位嘴型
    this.setData({ avatarErr: true, mouthRect: null });
  },

  /**
   * DF-104 补充：换绑新会话（拿到新 session_id 并同步 freeTalk 通道 + 重新拉取聊天记录）。
   * 重新开始提问、从咨询列表切换根问题/追问时都会用到，保证「聊天记录」跟随当前问题上下文。
   * @param {object} opts { failText: string } 非空则失败时弹 toast；否则静默
   */
  _restartSession: function (opts) {
    var self = this;
    opts = opts || {};
    self.setData({ sessionLog: [], sessionDays: [], sessionDate: '', sessionHasMore: false, sessionNextBeforeSeq: '' });
    api.request('/agent/session/restart', { method: 'POST', data: {} })
      .then(function (res) {
        if (!res || res.code !== 0 || !res.data || !res.data.session_id) {
          throw new Error((res && (res.detail || res.msg)) || '会话重启失败');
        }
        var sid = res.data.session_id;
        self.agentSessionId = sid;
        // DF-104：与网站 _xbApplyRestartSession 一致——服务端把活跃连接上的 Session
        // 原地换绑，前端同步 freeTalk 通道与 AgentChannel 的 session_id，供重连/扣费关联。
        if (self._ft) {
          self._ft.sessionId = sid;
          if (self._ft._channel) self._ft._channel.sessionId = sid;
        }
        self.setData({ agentSessionId: sid });
        // DF-126：换会话即换代次——上一轮还没回来的 /chat 响应不许再往新会话里落卡
        self._turnEpoch = (self._turnEpoch || 0) + 1;
        self._skillCards = null;
        self.setData({ subCards: [] });
        self.loadSessionMessages(sid);
      })
      .catch(function (err) {
        console.warn('[chat] session/restart 失败：', (err && err.message) || err);
        if (opts.failText) wx.showToast({ title: opts.failText, icon: 'none' });
      });
  },

  onRestart: function () {
    var self = this;
    wx.showModal({
      title: '重新开始提问',
      content: '会清空当前对话与已绑定的排盘，确认继续？',
      confirmText: '重新开始',
      confirmColor: '#9370db',
      success: function (r) {
        if (!r.confirm) return;
        self.rootQuestionId = null;
        self.questionId = null;
        self.chatMsgId = null;
        self.autoMetas = [];
        self.threadTypes = [];
        self._stockLinked = false;     // DF-67：重新开始/新会话清除证券条件池标记
        self._usagesStock = false;
        self._prevBoundStock = false;
        self._stockHintPool = [];
        self._restorePromise = null;
        self.freeQuestionId = null;
        self.freeVersion = null;
        self.freeQuestion = '';
        self._freeCtaIntent = false;
        var g = app().globalData;
        if (g) g.paipan = {};
        self.setData({
          messages: [],
          historyRecords: [],
          sessionRecords: [],
          historyTotal: 0,
          historyPage: 0,
          historyError: '',
          historyLoading: false,
          historyLoadingMore: false,
          lastQuestion: '',
          pinned: null,
          sentVisible: false,
          sentContent: '',
          sentFeishuUrl: '',
          ttsText: '',
          typing: false,
          scrollTo: '',
          showHistory: false,
          topOpen: true,
          pinnedOpen: true,
          ttsMin: false,
          chips: [],
          skillActive: { qimen: false, bazi: false, meihua: false, stock: false },
          freeMode: false,
          freeQuestion: '',
          sessionLog: [],        // DF-104：清空旧会话记录，等新 session 重新拉取
          // DF-140：按天时间线跟着新会话重来（回默认今天）
          sessionDays: [], sessionDate: '', sessionHasMore: false, sessionNextBeforeSeq: '',
          // D-02：两套皮肤共用的问答记录，只在这里（重新开始）清
          pttReplies: [], pttDraft: '', pttSentText: '', pttCountdown: 0, pttHint: '',
          // DF-121：三张「深度解读已生成」卡跟着上一轮，重新开始必须清掉，否则一直挂在顶部
          subCards: [],
          showDeepDraft: false, deepDraft: '', deepDraftVersion: 0, deepDraftEditing: false, deepDraftEdit: '',
          // DF-127：重新开始即没有根问题，确认区不再显示上一轮的根问题文字
          rootQuestion: ''
        });
        // DF-121：卡集是页面实例上的内存，不在 data 里；一起清，避免下次渲染又被回填
        self._skillCards = null;
        self._draftMuted = true;   // DF-127：新会话先静默，用户开口后再接收草稿
        self.autoMetas = [];
        self.threadTypes = [];
        self._ftLogTurn = '';
        self._pttSeq = 0;
        tts.stop(true);
        self._ttsText = '';
        self._formalTts = false;   // DF-72：重新开始后清空正式解读收尾状态
        // DF-63/DF-64：重新开始后清空提示语轮播，并在空闲态按条件恢复顶部轮播
        self._stopThinking();
        // DF-104：真正调用会话重启接口换新 session，成功后换绑界面并重新拉取聊天记录
        self._restartSession({ failText: '重新开始失败，请重试' });
        self._maybeStartIdleHint();
      }
    });
  },

  /* ---------------- 消息与滚动 ---------------- */
  /** 谁答的：默认玄机子；后端回执带 served_by 时换成那个人。
   *  英文角色 id 与中文名都认，认不出就原样显示，不猜。 */
  _WHO_NAMES: {
    xuanjizi: '玄机子', xiaohe: '萧何', zhangliang: '张良', hanxin: '韩信',
    chenping: '陈平', liubang: '刘邦', xiangyu: '项羽'
  },
  _whoOf: function (servedBy) {
    var v = String(servedBy || '').trim();
    if (!v) return '玄机子';
    // 已经是中文：直接认；带后缀的（张良-需求设计）取里面的人名
    for (var zhId in this._WHO_NAMES) {
      var zhName = this._WHO_NAMES[zhId];
      if (v.indexOf(zhName) >= 0) return zhName;
    }
    if (this._WHO_NAMES[v]) return this._WHO_NAMES[v];
    // 拼音/英文 id 一律翻成中文：zhangliang / zhang_liang / agent-zhangliang 都认
    var key = v.toLowerCase().replace(/[^a-z]/g, '');
    for (var id in this._WHO_NAMES) {
      if (this._WHO_NAMES[id] === v) return v;
      if (id && key.indexOf(id) >= 0) return this._WHO_NAMES[id];
    }
    // 认不出来也不把拼音摆到界面上：退回主链署名
    return '玄机子';
  },

  pushMsg: function (role, text, extra) {
    var id = ++MSG_SEQ;
    var ex = extra || {};
    var item = {
      id: id,
      role: role,
      who: ex.who || (role === 'assistant' ? '玄机子' : ''),
      text: text || '',
      html: '',
      plain: text || '',
      timeText: nowStr(),
      done: role === 'assistant',
      // 参考页咨询记录条目默认折叠；新到的回复直接展开，避免刚推演完看不到答案
      expanded: role === 'assistant',
      // 咨询记录聚合用元信息（buildHistory 依赖）
      qid: ex.qid || '',
      types: ex.types || [],
      auto: !!ex.auto,
      msgId: ex.msgId || '',
      plainOnly: !!ex.plainOnly
    };
    if (role === 'assistant' && text && !ex.plainOnly) {
      item.html = md.chatHtml(text);
      item.plain = md.plain(text);
    }
    var list = this.data.messages.concat([item]);
    var patch = { messages: list, scrollTo: 'anchor-bottom' };
    if (role === 'user') {
      patch.lastQuestion = text;
    } else if (role === 'assistant' && !ex.plainOnly) {
      // FB-51：回复到达不再无条件弹咨询记录页，改为按「归属」分流。
      // 归属键 = 本轮请求携带的 question_id（由调用方写入 item.qid）；
      // 与当前面板根 id（付费 rootQuestionId / 免费 freeQuestionId）相等 → 属于当前根：
      //   展开顶部咨询面板直接看回复（录音中不打断输入面板，避免藏起正在回填的文字）。
      // 不等 → 属于其他问题：不展开、不播报，仅在咨询记录按钮累加未读数字角标。
      // 缺失 question_id → 按其他处理且不计数（不猜测归属，仅 console 记录）。
      var curRoot = this.rootQuestionId || this.freeQuestionId || '';
      var rqid = ex.qid || '';
      if (rqid && curRoot && String(rqid) === String(curRoot)) {
        if (!this.data.recording) {
          patch.topOpen = true;
          patch.inputOpen = false;
        }
      } else if (rqid) {
        this._addUnread(rqid);
      } else {
        console.warn('[chat] FB-51：回复未携带 question_id，按其他处理且不计未读');
      }
    }
    this.setData(patch);
    this.buildHistory();
    return id;
  },

  /* ---------------- FB-51：咨询记录未读角标（storage 按 uid 隔离） ---------------- */
  _unreadKey: function () { return 'unread_replies:' + (this.data.userId || ''); },
  _readUnread: function () {
    try {
      var v = wx.getStorageSync(this._unreadKey());
      if (v && typeof v === 'object' && typeof v.total === 'number') {
        return { total: v.total, byQid: (v.byQid && typeof v.byQid === 'object') ? v.byQid : {} };
      }
    } catch (e) { /* 忽略读取异常，按未读 0 处理 */ }
    return { total: 0, byQid: {} };
  },
  _writeUnread: function (u) {
    try { wx.setStorageSync(this._unreadKey(), u); } catch (e) { /* 忽略写入异常 */ }
    this.setData({ historyUnread: u.total || 0 });
  },
  /** 把 storage 未读同步到界面（登录 / 切账号 / 进页面时调用） */
  _syncUnread: function () { this.setData({ historyUnread: this._readUnread().total || 0 }); },
  /** 其他问题的回复到达：按 qid 累加未读（每条 +1，同 qid 累加） */
  _addUnread: function (qid) {
    var u = this._readUnread();
    var k = String(qid || '');
    u.byQid[k] = (u.byQid[k] || 0) + 1;
    u.total = (u.total || 0) + 1;
    this._writeUnread(u);
  },
  /** 进入咨询记录页：未读整体清零 */
  _clearUnread: function () { this._writeUnread({ total: 0, byQid: {} }); },

  updateScroll: function () {
    this.setData({ scrollTo: 'anchor-bottom' });
  },

  /* ---------------- 输入 ---------------- */
  onInput: function (e) {
    this._inputCursor = (e.detail && typeof e.detail.cursor === 'number') ? e.detail.cursor : -1;
    var v = e.detail.value;
    this.setData({ input: v, inputCursor: -1, canClear: (v || '').trim().length > 0 });
    // DF-64：输入框有文字时暂停空闲期金句轮播
    if ((v || '').trim().length) this._stopIdleHint();
  },

  onExample: function (e) {
    var text = e.currentTarget.dataset.text || '';
    // DF-81：与网站一致——只填入不发送；有旧内容换行追加、光标置末尾；点击后立即换新一批
    var existing = this.data.input || '';
    var next = existing ? (existing + '\n' + text) : text;
    this.setData({ input: next, inputOpen: true, inputCursor: next.length, canClear: next.trim().length > 0 });
    this._stopIdleHint();
    this.refreshQuickQAs();
  },

  /* ================= DF-81：首页快捷问题（关联证券自动带证券名，对齐 xiaoxuan） ================= */

  /** 依据当前绑定证券（globalData.paipan.stock）重建快捷问题；无绑定走通用池 */
  refreshQuickQAs: function () {
    var g = app().globalData || {};
    // 绑定结构（与 chipDetail/DF-68 一致）：paipan.stock = { stock: {name,code,...}, meta:{type:'stock'} }
    var entry = g.paipan && g.paipan.stock;
    var s = (entry && entry.stock) || {};
    var name = s.name || s.code || (entry ? '这只股票' : '');
    var out = quickQA.render({ stockName: name || null, count: 4 });
    this.setData({ examples: out.examples || [], examplesStock: !!out.examplesStock });
  },

  /** DF-81：快捷问题 30 秒轮换（onShow 启动，onHide/onUnload 清除） */
  _startQuickQATimer: function () {
    this._stopQuickQATimer();
    var self = this;
    this._quickQATimer = setInterval(function () { self.refreshQuickQAs(); }, 30000);
  },

  _stopQuickQATimer: function () {
    if (this._quickQATimer) { clearInterval(this._quickQATimer); this._quickQATimer = null; }
  },

  /** DF-58：一键清空输入区（需求方定稿：不保留原文、不显示撤销、无 5 秒计时） */
  clearInput: function () {
    if (!(this.data.input || '').trim()) return;
    this.setData({ input: '', inputCursor: 0, canClear: false });
    wx.showToast({ title: '已清空', icon: 'none' });
    this._maybeStartIdleHint();
  },

  onSendTap: function () {
    if (this.data.sending) return;
    if (this.data.recording) {
      wx.showToast({ title: '请先结束录音再发送', icon: 'none' });
      return;
    }
    var text = String(this.data.input || '').trim();
    if (!text) {
      wx.showToast({ title: '先说点什么吧', icon: 'none' });
      return;
    }
    if (!this.data.loggedIn) {
      this.pendingText = text;
      this.pendingAction = 'send';
      this.setData({ showLogin: true });
      return;
    }
    // DF-141：自由对话态下按「卡集里有没有卡」分流——有卡原样走旧链路，无卡交服务端识别
    // D-02：对讲态只走 ws 通道，这条分流（会打到 /chat）直接跳过
    if (!this.data.pttMode && this._df141RouteSend(text)) return;
    this._maybeSendShort(text);
  },

  /** FB-47：短内容（1-3 字）先弹一次「是否发送」确认，避免误发/静默丢弃 */
  _maybeSendShort: function (text) {
    var self = this;
    // 语音松手走这条：不再问「内容较短」，直接发
    if (this._voiceSend) { this._voiceSend = false; this._doSend(text); return; }
    if (text.length >= SHORT_TEXT_MIN && text.length <= SHORT_TEXT_MAX) {
      wx.showModal({
        title: '内容较短，确定发送吗？',
        showCancel: true,
        confirmText: '发送',
        cancelText: '取消',
        success: function (res) {
          if (res.confirm) self._doSend(text);
        }
      });
      return;
    }
    this._doSend(text);
  },

  /** 只喊了称呼、没有正文（「呼叫张良」「@萧何」）：这种发出去服务端收到的是空，不转发 */
  _isBareCall: function (text) {
    var t = String(text || '').replace(/[\s\u3000]+/g, '');
    if (!t) return true;
    var names = '萧何|张良|韩信|陈平|刘邦|项羽|玄机子';
    var re = new RegExp('^[@＠]*(呼叫|喊|找|叫|请)?[@＠]*(' + names + ')(吗|呢|啊|呀|吧)?[，,。.！!？?~～、…]*$');
    return re.test(t);
  },

  _doSend: function (text) {
    // 先挡空转发：只呼叫不跟内容，服务端拿到的就是空消息，界面也别清空人的输入
    if (this._isBareCall(text)) {
      wx.showToast({ title: '说清楚要做什么，再发', icon: 'none' });
      return;
    }
    // FB-51：发送后保持顶部咨询面板展开（会话区 / 已发送内容可见）
    // D-02：对讲态例外——面板一律不展开，界面上只留「下方已发送的那句 + 上方回复区」
    this.setData({ input: '', inputOpen: false, topOpen: !this.data.pttMode, canClear: false });
    // 普通输入（打字/语音）一律走自由对话（后端 chat/flash），不再弹积分、不再进深度解读。
    // 只有草稿确认后点「开始解读 / 确认咨询」才走 pro：onFreeConfirm / onDeepDraftSubmit → startFlow。
    var self = this;
    var inPtt = !!this.data.pttMode;
    if (!this._ft) this.enterFreeTalk(true, inPtt);
    else if (inPtt) { try { this._ft.setNoListen(true); } catch (e) { /* 忽略 */ } }
    var tries = 0;
    var push = function () {
      // 通道被丢掉（断线收口时 exitFreeTalk 会置空）就再建一条，别拿着空引用干等
      if (!self._ft) self.enterFreeTalk(true, inPtt);
      var ft = self._ft;
      // D-02：等通道真正就绪（已握手、非空闲态）再发；只判对象存在会把这句话丢给还没握手的连接
      if (ft && ft.isReady && ft.isReady()) {
        try { ft._sendUser(text); } catch (e) { self._onCardErr('发送失败', (e && e.message) || '请稍后重试'); }
        return;
      }
      if (tries++ < 60) { setTimeout(push, 250); return; }
      // D-02：对讲态只走 ws 通道，绝不回落 /chat 正式接口（那会弹「加速处理中」并扣积分）。
      // 等不到通道就把这句话放回待发区，人再按一次或点「立即发送」即可。
      if (inPtt) {
        self.setData({ pttDraft: text, pttSentText: '', pttSentMark: false, input: text, pttHint: '连接还没恢复，这句没发出去，稍后再按一次' });
        return;
      }
      // 通道连不上才回落旧链路，避免这句话彻底丢掉
      self.startFlow(text);
    };
    setTimeout(push, 200);
  },

  /* ---------------- 排盘 bundle ---------------- */
  buildBundle: function () {
    var bound = (app().globalData && app().globalData.paipan) || {};
    var paipanData = {};
    var metas = [];
    var types = [];
    ['qimen', 'bazi', 'meihua'].forEach(function (t) {
      if (bound[t] && bound[t].payload) {
        paipanData[t] = bound[t].payload;
        metas.push(bound[t].meta);
        types.push(t);
      }
    });

    // DF-68：证券绑定结构为 { stock: {name,code,...}, meta:{type:'stock'} }（与 restoreThread 还原一致）
    if (bound.stock && bound.stock.stock) {
      paipanData.stock = bound.stock.stock;
      metas.push(bound.stock.meta || { type: 'stock' });
      types.push('stock');
    }

    // 未绑定任何技能（奇门 / 八字 / 梅花 / 证券 均未绑定）：与网页版 FB-40 一致，按当前时空自动起「奇门 + 梅花」双盘
    if (!types.length) {
      var now = new Date();
      var q = paipanUtil.autoQimen(now);
      var m = paipanUtil.autoMeihua(now);
      paipanData.qimen = q.payload;
      paipanData.meihua = m.payload;
      q.meta.auto = true;
      q.meta.label = '奇门遁甲·自动';
      m.meta.auto = true;
      m.meta.label = '梅花易数·自动';
      metas = [q.meta, m.meta];
      types = ['qimen', 'meihua'];
      this.autoMetas = metas;
    } else {
      this.autoMetas = [];
    }
    return { paipanData: paipanData, metas: metas, types: types };
  },

  /**
   * 顶部面板技能标签：参考页 .bound-tag 只渲染「图标 + 原始信息」。
   * 线程恢复时按 threadTypes 展示（即使该技能因 analysis_result 失败没能重算盘面）。
   */
  _chipOf: function (type, entry) {
    var meta = TOOL_CHIPS[type] || { icon: '📐', cls: '' };
    return {
      type: type,
      icon: meta.icon,
      cls: meta.cls || 'qm',
      detail: chipDetail(type, entry || {})
    };
  },

  syncChips: function () {
    var bound = (app().globalData && app().globalData.paipan) || {};
    var chips = [];
    var active = { qimen: false, bazi: false, meihua: false, stock: false };
    var order = (this.threadTypes && this.threadTypes.length)
      ? this.threadTypes
      : ['qimen', 'bazi', 'meihua', 'stock'];
    for (var i = 0; i < order.length; i++) {
      var t = order[i];
      if (t === 'stock') {
        if (bound.stock) {
          chips.push(this._chipOf('stock', bound.stock));
          active.stock = true;
        }
        continue;
      }
      if (bound[t] && bound[t].meta) {
        chips.push(this._chipOf(t, bound[t]));
        active[t] = true;
      }
    }
    if (!chips.length && this.autoMetas && this.autoMetas.length) {
      chips = this.autoMetas.map(this._chipOfAuto, this);
    }
    this.setData({ chips: chips, skillActive: active });
    this._refreshStockLinked(); // DF-67：绑定/解绑后即时同步证券条件池并重启轮播
  },

  _chipOfAuto: function (meta) {
    return this._chipOf(meta.type, { meta: meta });
  },

  /**
   * 语音/文字提问后，把后端 /chat 回传的 analysis_ids 渲染成技能信息卡片（查看深度解读入口）。
   * 照抄网站 analysis.html renderSubCards：每类一个卡片，点击进 _openSkillAnalysis(type, analysis_id)。
   * analysis_ids 形如 {"qimen":"hash16","meihua":"hash16"}；feishuDocUrl 为空则不点亮报告徽标。
   */
  _syncSubCards: function (analysisIds, feishuDocUrl) {
    var cards = [];
    var order = (this.threadTypes && this.threadTypes.length)
      ? this.threadTypes
      : ['qimen', 'bazi', 'meihua', 'stock'];
    Object.keys(analysisIds || {}).forEach(function (t) {
      var aid = analysisIds[t];
      if (!t || !aid) return;
      var meta = TOOL_CHIPS[t] || { icon: '📐', cls: '' };
      cards.push({
        type: t,
        analysisId: String(aid),
        label: TOOL_LABELS[t] || t,
        icon: meta.icon,
        cls: meta.cls || 'qm'
      });
    });
    cards.sort(function (a, b) {
      var ai = order.indexOf(a.type); if (ai < 0) ai = 99;
      var bi = order.indexOf(b.type); if (bi < 0) bi = 99;
      return ai - bi;
    });
    var patch = { subCards: cards };
    if (feishuDocUrl) patch.sentFeishuUrl = feishuDocUrl;
    this.setData(patch);
  },

  /** 送审期隐藏功能闸门：八字详情、卦典都未注册进 app.json，点入口只给气泡，
   *  不留死按钮。返回 true 表示已拦截；过审后把 utils/features.js 的开关打开即放行。 */
  _occultGate: function (type) {
    if (type !== 'bazi' && type !== 'gua') return false;
    if (FEATURES.OCCULT_PAGES_ENABLED) return false;
    wx.showToast({ title: '功能开发中，敬请期待', icon: 'none' });
    return true;
  },

  /** 点卡片本体 → 进入该技能的详情页（卡片上的「查看深度解读」按钮仍走 onSubCardTap） */
  onCardOpenDetail: function (e) {
    var self = this;
    var type = e.currentTarget.dataset.type;
    if (!type) { this._onCardErr('卡片缺少技能类型', '这条卡没有 data-type，无法跳转'); return; }
    if (this._occultGate(type)) return;
    var bound = (app().globalData && app().globalData.paipan) || {};
    if (type === 'stock') {
      var s = (bound.stock && bound.stock.stock) || {};
      var qs = [];
      if (s.code) qs.push('code=' + encodeURIComponent(s.code));
      if (s.name) qs.push('name=' + encodeURIComponent(s.name));
      wx.navigateTo({
        url: '/uniApp/pages/core/stock/stock' + (qs.length ? ('?' + qs.join('&')) : ''),
        fail: function (err) { self._onCardErr('证券页打不开', (err && err.errMsg) || '请稍后重试'); }
      });
      return;
    }
    if (!SKILL_PAGE[type]) { this._onCardErr('该技能暂无详情页', '技能类型：' + type); return; }
    /* 跳转失败不再静默：把 errMsg 抛到界面上，避免「点了没反应」查不出原因 */
    wx.navigateTo({
      url: SKILL_PAGE[type],
      fail: function (err) { self._onCardErr('详情页打不开', (err && err.errMsg) || ('技能类型：' + type)); }
    });
  },

  onSubCardTap: function (e) {
    var type = e.currentTarget.dataset.type;
    var aid = e.currentTarget.dataset.analysisId;
    if (!type) return;
    // DF-141：派生字段未就绪时不静默——可见提示并可重试
    if (!aid) { this._onCardErr('该技能尚未生成深度解读', '可先提问，稍后再点开查看'); return; }
    this._openSkillAnalysis(type, aid);
  },

  onChipTap: function (e) {
    var self = this;
    var type = e.currentTarget.dataset.type;
    if (this._occultGate(type)) return;
    // DF-68：证券标签点击进入详情页，并携带当前绑定 code/name（stock.js 按 ?code= 加载）
    if (type === 'stock') {
      var bound = (app().globalData && app().globalData.paipan) || {};
      var s = (bound.stock && bound.stock.stock) || {};
      var qs = [];
      if (s.code) qs.push('code=' + encodeURIComponent(s.code));
      if (s.name) qs.push('name=' + encodeURIComponent(s.name));
      wx.navigateTo({
        url: '/uniApp/pages/core/stock/stock' + (qs.length ? ('?' + qs.join('&')) : ''),
        fail: function (err) { self._onCardErr('证券页打不开', (err && err.errMsg) || '请稍后重试'); }
      });
      return;
    }
    if (!SKILL_PAGE[type]) { this._onCardErr('该技能暂无详情页', '技能类型：' + type); return; }
    wx.navigateTo({
      url: SKILL_PAGE[type],
      fail: function (err) { self._onCardErr('详情页打不开', (err && err.errMsg) || ('技能类型：' + type)); }
    });
  },

  onChipClose: function (e) {
    var type = e.currentTarget.dataset.type;
    // DF-141(B)：点卡删除（手动/自动同源）→ 即时清本地并渲染 + 上行清卡；失败不阻塞、不回滚，可见提示可重试
    if (this._hasCardOfType(type)) { this._skillCardDelete(type); return; }
    var bound = (app().globalData && app().globalData.paipan) || {};
    if (bound[type]) {
      delete bound[type];
      app().globalData.paipan = bound;
    }
    if (this.threadTypes) {
      this.threadTypes = this.threadTypes.filter(function (t) { return t !== type; });
    }
    if (this.autoMetas && this.autoMetas.length) this.autoMetas = [];
    this.syncChips();
  },

  /* ================= DF-141：服务端组装技能卡（并行链路；旧链路函数体零改动） =================
   * 契约复用网页端 DF-120-B：system.notice / code=SKILL_CARD。
   * 卡集按 skill 作键，一类一条，覆盖不新增；不记来源。单一真相在智能体端，此处仅为投影。
   */
  _skillCards: null,

  /** 卡集是否已有卡（手动 + 自动天然合并：手动写 globalData.paipan，自动另记 _skillCards）。
   *  分流只看到底有没有卡，不做关键词猜测、不记「手动/自动」来源标记。 */
  _hasSkillCard: function () {
    var s = this._skillCards;
    if (s) {
      for (var k in s) { if (Object.prototype.hasOwnProperty.call(s, k)) return true; }
    }
    var bound = (app().globalData && app().globalData.paipan) || {};
    var TYPES = ['qimen', 'bazi', 'meihua', 'stock'];
    for (var i = 0; i < TYPES.length; i++) { if (bound[TYPES[i]]) return true; }
    return false;
  },

  /** 卡集里指定类型是否已有卡（手动写在 globalData.paipan，自动另记 _skillCards） */
  _hasCardOfType: function (type) {
    if (this._skillCards && this._skillCards[type]) return true;
    var bound = (app().globalData && app().globalData.paipan) || {};
    return !!bound[type];
  },

  _df141CardStore: function () {
    if (!this._skillCards) this._skillCards = {};
    return this._skillCards;
  },

  /** A) 打字入口分流：仅自由对话态生效；有卡→旧链路(false)，无卡→推入自由通道(true) */
  _df141RouteSend: function (text) {
    if (!this.data || !this.data.freeTalk) return false;
    if (!this._ft) return false;
    if (this._hasSkillCard()) return false;            // 卡集里有卡：原样走旧链路
    try {
      if (typeof this._ft._sendUser === 'function' && this._ft._active && this._ft._channel) {
        this._ft._sendUser(text);
        this.setData({ input: '', inputOpen: false, canClear: false });
        return true;
      }
    } catch (e) {
      this._onCardErr('发送失败', (e && e.message) || '请稍后重试');
    }
    return false;
  },

  /** 必填校验：与网页端一致。必填齐 → 出卡；派生字段可缺（先出卡头，异步补齐） */
  _cardRequiredOk: function (skill, card) {
    card = card || {};
    if (skill === 'qimen') return !!(card.qy && card.qm && card.qd);
    if (skill === 'bazi') return !!(card.py && card.pm && card.pd);
    if (skill === 'meihua') return !!(card.guas && typeof card.guas === 'object');
    if (skill === 'stock') return !!(card.code || card.name);
    return false;
  },

  /** 服务端卡 → 绑定区条目（shape 与手动绑定一致，保证 chipDetail 取值完全相同） */
  _cardToBoundEntry: function (skill, card) {
    var c = card || {};
    if (skill === 'qimen') {
      var q = { y: c.qy, m: c.qm, d: c.qd, h: c.qh, mi: c.qmi };
      return { meta: { type: 'qimen', y: q.y, m: q.m, d: q.d, h: q.h, mi: q.mi }, payload: { solar_time: q } };
    }
    if (skill === 'bazi') {
      return { meta: { type: 'bazi', y: c.py, m: c.pm, d: c.pd, h: c.ph, mi: c.pmi, gender: c.pgender, name: c.pname },
        payload: { py: c.py, pm: c.pm, pd: c.pd, ph: c.ph, pmi: c.pmi, gender: c.pgender, name: c.pname } };
    }
    if (skill === 'meihua') {
      var mhT = { y: c.mhy, m: c.mhm, d: c.mhd, h: c.mhh, mi: c.mhmi };
      var mhPan = paipanUtil.meihuaFromCard(c);
      if (!mhPan) {
        // 旧卡（只有三个卦名字符串）：形状照旧，详情页仍走本地重算
        return { meta: { type: 'meihua', time: mhT }, payload: { guas: c.guas, mode: c.mhMode } };
      }
      // B-78：卡里有完整盘面 → 还原成引擎形状。详情页与 paipan_data 共用这一份，
      // 不再从「三个卦名字符串」里猜，也不再各自本地重算（重算会与后端分叉）。
      mhPan.mode = c.mhMode || mhPan.mode || 'time';
      return {
        meta: { type: 'meihua', time: mhT, mode: mhPan.mode },
        payload: {
          guas: c.guas,
          up: mhPan.up, down: mhPan.down,
          huUpperGua: mhPan.huUpperGua, huLowerGua: mhPan.huLowerGua,
          bianUpperGua: mhPan.bianUpperGua, bianLowerGua: mhPan.bianLowerGua,
          moveYao: mhPan.moveYao, tiGua: mhPan.tiGua, yongGua: mhPan.yongGua,
          tiWx: mhPan.tiWx, yongWx: mhPan.yongWx,
          mode: mhPan.mode,
          input: {
            mode: mhPan.mode, time: mhT,
            number: { n1: c.mhN1, n2: c.mhN2, n3: c.mhN3 },
            word: { text: '', upN: null, downN: null, csIdx: null, cs: null }
          }
        }
      };
    }
    if (skill === 'stock') {
      return { stock: { name: c.name, code: c.code }, meta: { type: 'stock' } };
    }
    return null;
  },

  /** 接收 system.notice(code=SKILL_CARD)：投影渲染。一类一条（按 skill 覆盖）；
   *  必填齐才出卡；派生字段缺失不整卡丢弃（先出卡头，随后异步补齐）；渲染失败可见、不静默。 */
  _onSkillCard: function (n) {
    if (!n) return;
    var skill = String(n.skill || '');
    if (['qimen', 'bazi', 'meihua', 'stock'].indexOf(skill) < 0) {
      this._onCardErr('技能卡异常', skill ? ('未知技能：' + skill) : '服务端未提供技能类型');
      return;
    }
    var card = n.card && typeof n.card === 'object' ? n.card : {};
    var cardId = String(n.card_id || n.notice_id || '');
    // 主公口径（2026-11-20）：分类对就先出卡。服务端缺参时下发 incomplete 卡，
    // 这里挂「待补充参数」卡头，参数靠对话补或点卡进详情页补，不丢卡、不静默。
    if (n.incomplete) { this._onSkillCardPending(skill, n); return; }
    // 必填不齐：可见提示，不落半张空卡（对齐网页 _xbOnSkillCard 的失败分支）
    if (!this._cardRequiredOk(skill, card)) {
      this._onCardErr('已排好，但卡片信息不完整', '请补充更明确的条件后重试');
      return;
    }
    var store = this._df141CardStore();
    var prev = store[skill];
    // 幂等：同一任务重投只绑一次；replace=true 时放行（改卡重排需覆盖同一条卡）
    if (prev && cardId && prev.card_id === cardId && n.replace !== true) return;
    store[skill] = {
      skill: skill,
      card_id: cardId,
      card: card,
      fingerprint: n.fingerprint || (card && card.fingerprint) || null,
      server_pan: (card && card.server_pan) || n.server_pan || null,
      params: n.params || null,
      prompt_text: String(n.prompt_text || n.message || ''),
      degraded: !!n.degraded,
      analysisId: String((card && card.analysis_id) || n.analysis_id || ''),
      at: Date.now()
    };
    // 覆盖式写绑定区（一类一条，不新增），再投影渲染（复用现有 chips / sub-cards 槽与字段）
    var entry = this._cardToBoundEntry(skill, card);
    if (!entry) { this._onCardErr('技能卡渲染失败', '技能类型：' + skill); return; }
    var bound = (app().globalData && app().globalData.paipan) || {};
    bound[skill] = entry;
    app().globalData.paipan = bound;
    if (!this.threadTypes) this.threadTypes = [];
    if (this.threadTypes.indexOf(skill) < 0) this.threadTypes.push(skill);
    try {
      this.syncChips();
      this._renderSkillCards();
    } catch (e) {
      this._onCardErr('技能卡渲染失败', (e && e.message) || '请稍后重试');
      return;
    }
    // 派生字段（排盘结果）暂缺：先出卡头，异步补齐即可，不整卡丢弃
    if (n.degraded) this._onCardErr('已排好，部分派生信息稍后补齐', '');
  },

  /** 缺参卡：分类已定、参数待补 —— 先挂卡头，点卡进详情页补，或在对话里补后重排 */
  _onSkillCardPending: function (skill, n) {
    var store = this._df141CardStore();
    var missing = (n && n.missing) || [];
    store[skill] = {
      skill: skill,
      card_id: String((n && n.card_id) || ('pending:' + skill)),
      card: {},
      pending: true,
      missing: missing,
      analysisId: '',
      at: Date.now()
    };
    var meta = TOOL_CHIPS[skill] || { icon: '📐', cls: 'qm' };
    var item = {
      type: skill,
      analysisId: '',
      pending: true,
      missingText: missing.join('、'),
      label: TOOL_LABELS[skill] || skill,
      icon: meta.icon,
      cls: meta.cls || 'qm'
    };
    var cur = (this.data.subCards || []).slice();
    var idx = -1;
    for (var i = 0; i < cur.length; i++) { if (cur[i].type === skill) { idx = i; break; } }
    if (idx >= 0) cur[idx] = item; else cur.push(item);
    this.setData({ subCards: cur });
  },

  /** 渲染：卡集投影 → 复用现有 sub-cards 槽与字段（界面零改动）。
   *  仅当服务端已给出深度解读分析号时才落 sub-card；卡片本体由 chips（bound-tag）承载，
   *  避免在 sub-cards 槽里出现与实际不符的「深度解读已生成」文案。 */
  _renderSkillCards: function () {
    var store = this._skillCards || {};
    var cur = (this.data.subCards || []).slice();
    Object.keys(store).forEach(function (t) {
      var e = store[t] || {};
      // 缺参卡：保留「待补充参数」卡头，不被渲染清掉
      if (e.pending) {
        var pmeta = TOOL_CHIPS[t] || { icon: '📐', cls: 'qm' };
        var pitem = { type: t, analysisId: '', pending: true, missingText: (e.missing || []).join('、'),
          label: TOOL_LABELS[t] || t, icon: pmeta.icon, cls: pmeta.cls || 'qm' };
        var pidx = -1;
        for (var k = 0; k < cur.length; k++) { if (cur[k].type === t) { pidx = k; break; } }
        if (pidx >= 0) cur[pidx] = pitem; else cur.push(pitem);
        return;
      }
      var aid = String(e.analysisId || '');
      if (!aid) return;   // 解读未就绪：不占 sub-cards 槽
      var meta = TOOL_CHIPS[t] || { icon: '📐', cls: 'qm' };
      var item = { type: t, analysisId: aid, label: TOOL_LABELS[t] || t, icon: meta.icon, cls: meta.cls || 'qm' };
      var idx = -1;
      for (var i = 0; i < cur.length; i++) { if (cur[i].type === t) { idx = i; break; } }
      if (idx >= 0) cur[idx] = item; else cur.push(item);
    });
    this.setData({ subCards: cur });
  },

  /** B) 点卡删：即时清本地卡集并渲染；再上行清卡。上行失败不阻塞、不回滚，但可见提示可重试 */
  _skillCardDelete: function (type) {
    if (this._skillCards) delete this._skillCards[type];
    var bound = (app().globalData && app().globalData.paipan) || {};
    if (bound[type]) { delete bound[type]; app().globalData.paipan = bound; }
    if (this.threadTypes) this.threadTypes = this.threadTypes.filter(function (t) { return t !== type; });
    if (this.autoMetas && this.autoMetas.length) this.autoMetas = [];   // 与旧删除口径一致：清兜底元数据，避免卡片被回填
    this.setData({ subCards: (this.data.subCards || []).filter(function (c) { return c.type !== type; }) });
    this.syncChips();
    var ok = false;
    try { ok = !!(this._ft && this._ft.sendEvent('skill.clear', { skill: type })); } catch (e) { ok = false; }
    if (!ok) wx.showToast({ title: '已在本机移除，云端同步失败，可重试', icon: 'none' });
  },

  /** 服务端识别「不看了/取消这个」→ 下发清卡：只清本地投影（真相在服务端，无需再回上行） */
  _skillCardClear: function (type) {
    var t = String(type || '');
    if (!t) return;
    if (this._skillCards) delete this._skillCards[t];
    var bound = (app().globalData && app().globalData.paipan) || {};
    if (bound[t]) { delete bound[t]; app().globalData.paipan = bound; }
    if (this.threadTypes) this.threadTypes = this.threadTypes.filter(function (x) { return x !== t; });
    if (this.autoMetas && this.autoMetas.length) this.autoMetas = [];
    this.setData({ subCards: (this.data.subCards || []).filter(function (c) { return c.type !== t; }) });
    this.syncChips();
  },

  /** 绑定区条目（与 chipDetail 同形）→ 服务端 SKILL_CARD 同名 card 字段（时间/性别/证券码） */
  _entryToCard: function (skill, entry) {
    var m = (entry && entry.meta) || {};
    var pl = (entry && entry.payload) || {};
    if (skill === 'qimen') {
      var q = pl.solar_time || m;
      return { qy: q.y, qm: q.m, qd: q.d, qh: q.h, qmi: q.mi };
    }
    if (skill === 'bazi') {
      return { py: pl.py || m.y, pm: pl.pm || m.m, pd: pl.pd || m.d,
        ph: pl.ph != null ? pl.ph : m.h, pmi: pl.pmi != null ? pl.pmi : m.mi,
        pgender: pl.gender || m.gender || '', pname: pl.name || m.name || '' };
    }
    if (skill === 'meihua') {
      var t = m.time || {};
      var card = { mhy: t.y, mhm: t.m, mhd: t.d, mhh: t.h, mhmi: t.mi, mhMode: m.mode || pl.mode || 'time' };
      // B-78：回写时带上完整盘面，服务端不必再从时间重算一遍，来回都是同一盘
      var mhBack = paipanUtil.meihuaCardOf(pl);
      if (mhBack && mhBack.pan) card.pan = mhBack.pan;
      return card;
    }
    if (skill === 'stock') {
      var st = (entry && entry.stock) || {};
      return { name: st.name || '', code: st.code || '' };
    }
    return null;
  },

  /** C) 手工绑卡回写：技能页绑定成功后旁挂上行 skill.bind（携带 skill、时间/性别/证券码、card_id）。
   *  拔掉它旧链路照样跑：失败只记日志，不阻塞、不弹错、不回滚、不改旧流程返回值与跳转。 */
  _df141ManualBind: function (skill) {
    try {
      var bound = (app().globalData && app().globalData.paipan) || {};
      var card = this._entryToCard(skill, bound[skill]);
      if (!card) return;
      var payload = { skill: skill, card: card };
      var prev = this._skillCards && this._skillCards[skill];
      if (prev && prev.card_id) payload.card_id = prev.card_id;   // 已有则带
      var sent = !!(this._ft && typeof this._ft.sendEvent === 'function'
        && this._ft._active && this._ft.sendEvent('skill.bind', payload));
      if (!sent) console.warn('[DF-141] skill.bind 未上行（自由对话通道未就绪），仅本地保留');
    } catch (e) {
      console.warn('[DF-141] skill.bind 旁挂上行失败（已忽略，不影响旧流程）:', e && e.message);
    }
  },

  /** 渲染/链路失败一律可见提示，禁止静默 return */
  _onCardErr: function (title, detail) {
    try { wx.showToast({ title: title + (detail ? ('（' + detail + '）') : ''), icon: 'none', duration: 2500 }); } catch (e) { /* 忽略 */ }
    console.warn('[DF-141] skill card:', title, detail || '');
  },

  /** 四工具入口 1/4：咨询 —— 复用自由对话通道（不排盘、不计费、不建正式提问） */
  openConsult: function () {
    if (this.data.freeTalk) return;
    if (this.data.recording) {
      wx.showToast({ title: '正在录音，请先结束录音', icon: 'none' });
      return;
    }
    if (!api.getToken()) {
      this.pendingAction = 'freeTalk';
      this.setData({ showLogin: true });
      return;
    }
    this._pttExit();   // D-02：点头像/咨询＝走自由对话那条路，离开对讲态
    this.enterFreeTalk();
  },

  /** 未实现入口统一占位：投资 / 灵感 / 健康 */
  openComingSoon: function () {
    wx.showToast({ title: '功能开发中，敬请期待', icon: 'none' });
  },

  /** 个人中心 · 我的证券 —— 未登录先弹登录，回来后由 pendingAction 接续 */
  onMyStocks: function () {
    if (!api.getToken()) { this.pendingAction = 'stock'; this.setData({ showLogin: true }); return; }
    wx.navigateTo({ url: '/uniApp/pages/core/my-stocks/my-stocks' });
  },

  openPaipan: function (e) {
    var type = e.currentTarget.dataset.type;
    if (this._occultGate(type)) return;
    // DF-69：证券按钮改为进入「我的证券」全屏列表页（未登录先弹登录，登录后进入）
    if (type === 'stock') {
      if (!api.getToken()) { this.pendingAction = 'stock'; this.setData({ showLogin: true }); return; }
      wx.navigateTo({ url: '/uniApp/pages/core/my-stocks/my-stocks' });
      return;
    }
    wx.navigateTo({ url: SKILL_PAGE[type] });
  },

  /**
   * DF-63：统一停止播报（开始录音 / 重新发送 / 离开页面 均走这里）
   * 语义（对齐网站）：停止等待期提示语轮播（置 hintActive=false、epoch+1、清 timer）、
   * 立即停 TTS、复位口型，避免残留回调继续推进提示语。
   */
  stopSpeaking: function (reason) {
    this._stopThinking();
    this._formalTts = false;   // DF-72：主动停止（录音/重发/离页）不再触发收尾引导
    tts.stop();
    this.setData({ speaking: false, typing: false });
    this._stopMouth();
    return reason;
  },

  /* ---------------- 主流程 ---------------- */
  startFlow: async function (text) {
    this.setData({ sending: true });
    // DF-127：用户正式开始一轮提问 → 进门恢复期的草稿静默解除
    this._draftMuted = false;

    // 追问衔接的盘面还原还没完成时先等它，保证本轮用该记录当时的盘
    if (this._restorePromise) {
      try { await this._restorePromise; } catch (e) { /* 忽略，按当前绑定继续 */ }
      this._restorePromise = null;
    }

    // 先确定本轮用哪几套盘（已关联优先，否则按此刻自动起盘）
    var bundle = this.buildBundle();
    this.syncChips();
    // DF-126：记下本轮代次。重新开始会 +1，旧代次的回复回来后不再落卡（否则上一轮的
    //        「查看深度解读」三张卡会在新会话里被迟到的响应画回来）。
    var turnEpoch = this._turnEpoch || 0;

    // DF-77：首次提问与追问均需确认扣费（每次 1 积分）
    var ok = await this.confirmCost(text, bundle);
    var fromDeepDraft = this._deepDraftIntent;  // DF-72：草稿直连标记，用完即复位
    this._deepDraftIntent = false;
    if (!ok) {
      // FB-48：首个根问题取消扣费后转入免费引导对话（与计费路径隔离）；
      //        DF-77：追问取消则留在当前状态，不进入免费流；
      //        DF-72：由免费流「开始推算」CTA 触发的取消 → 留在当前免费轮，不重复弹引导气泡
      var fromFreeCta = this._freeCtaIntent;
      this._freeCtaIntent = false;
      // DF-72：DEEP_DRAFT 直连进来的取消 → 停在当前对话，不转免费引导流
      if (!this.rootQuestionId && !fromFreeCta && !fromDeepDraft) {
        await this.freeGuidanceFlow(text);
      }
      this.setData({ sending: false });
      return;
    }

    // 参考页 #sentPreview：确认扣费后先把本轮问题置顶展示，回复落地后换成置顶上下文
    this.setData({ sentVisible: true, sentContent: text, sentFeishuUrl: '', subCards: [] });

    // 用户消息带上本轮技能 types，咨询记录卡片用它渲染技能信息
    var userMsgId = this.pushMsg('user', text, {
      types: bundle.types,
      auto: !!(this.autoMetas && this.autoMetas.length)
    });
    this.setData({ typing: true });
    // DF-63：启动等待期随机提示语轮播（含 TTS）
    this._startThinking();
    this.updateScroll();

    try {
      // 1) 让后端把盘面组装成提示词文本（网页版同款接口）
      var promptRes = { texts: {}, hint: '' };
      try {
        promptRes = await paipanUtil.fetchPromptText(bundle.paipanData);
      } catch (e) {
        console.warn('[chat] preview_prompt_hint 失败，继续走 /chat：', e);
      }

      // 2) 扣积分（幂等 client_id）
      var clientId = 'wx' + Date.now() + Math.floor(Math.random() * 1000);
      var consumeData = {
        scene: 'ask',
        usage: { ask: text, client_id: clientId, tool: bundle.types[0] || 'qimen' },
        paipan_count: Math.min(4, bundle.types.length),
        paipan_types: bundle.types,
        target_id: this.rootQuestionId || null
      };
      // DF-104：带上智能体会话 id，后端 question_records.session_id 据此关联到会话
      // （与网站 assistant-widget.js 一致）。为空时不传，行为与现状一致。
      if (this.agentSessionId) {
        consumeData.session_id = String(this.agentSessionId);
      }
      // DF-72：免费引导流确认付费 → 携带 reuse_question_id 复用同一条 free 记录回填，
      //        不新建行、不重复扣分（后端 DF-70 原子 free→paid）。freeQuestionId 未落地时为 null，
      //        走既有新建根记录路径，行为零变化。
      var reusingFree = !!(this.freeQuestionId && !this.rootQuestionId);
      if (reusingFree) {
        consumeData.reuse_question_id = this.freeQuestionId;
        if (this.freeVersion) consumeData.reuse_version = this.freeVersion;
      }
      var consume = await api.request('/credits/consume', { method: 'POST', data: consumeData });
      // DF-72：并发乐观锁 409 → 取最新 version 自动重试 1 次；仍失败提示用户手动重试，不产生重复行
      if (reusingFree && consume && consume.code === 409) {
        var latestVer = consume && consume.data && consume.data.version;
        if (!latestVer) {
          try {
            var det = await api.request('/credits/questions/' + this.freeQuestionId);
            latestVer = det && det.data && det.data.version;
          } catch (e) { /* 取不到 version 则按无版本重试 */ }
        }
        if (latestVer) {
          consumeData.reuse_version = latestVer;
          consume = await api.request('/credits/consume', { method: 'POST', data: consumeData });
        }
      }

      if (consume && consume.code === 402) {
        this.setData({ typing: false, sending: false });
        this.pushMsg('assistant', '积分不足（当前剩余 ' + (consume.balance || 0) + '），请先在网页版充值后再来分析。');
        this.updateScroll();
        return;
      }
      if (!consume || consume.code !== 0 || !consume.data) {
        // DF-72：复用 free 记录时 409 重试仍失败 → 提示用户手动重试，不抛通用报错
        if (reusingFree && consume && consume.code === 409) {
          wx.showToast({ title: '内容已更新，请重试', icon: 'none' });
        }
        throw new Error((consume && (consume.msg || consume.detail)) || '积分结算失败');
      }
      var cdata = consume.data;
      // 网页版语义：root_id 是本条根问题（追问链的锚点），question_id 是本轮记录（/chat 回写答案用）
      this.rootQuestionId = cdata.root_id || cdata.question_id || this.rootQuestionId;
      this.questionId = cdata.question_id || this.rootQuestionId;
      // 回填到用户消息，供本次会话的本地聚合兜底使用
      if (this.rootQuestionId) this.patchMsgField(userMsgId, 'qid', this.rootQuestionId);
      if (typeof cdata.balance === 'number') this.setData({ balance: cdata.balance });
      // DF-72：付费成功 → 退出免费引导流（复用 free 记录或新建根记录均结清免费态）
      this._exitFreeMode();

      if (cdata.cost > 0) {
        this.pushMsg('assistant', '已消耗 ' + cdata.cost + ' 积分（剩余 ' + cdata.balance + '），正在为你用「'
          + bundle.types.map(function (t) { return ({ qimen: '奇门遁甲', bazi: '干支历法', meihua: '梅花易数', stock: '投资' })[t] || t; }).join('、')
          + '」分析「' + text + '」…', { plainOnly: true });
      }
      this.updateScroll();

      // 3) 请求模型回复
      var reqBody = {
        message: text,
        system_prompt: SYSTEM_PROMPT,
        source: 'xiaoxuan',
        paipan_data: bundle.paipanData,
        paipan_prompt_text: promptRes.texts,
        target_id: this.chatMsgId || null,
        question_id: this.questionId || this.rootQuestionId || null
      };
      var res = await api.request('/chat', { method: 'POST', data: reqBody, timeout: 180000 });
      if (!res || typeof res.reply !== 'string') {
        throw new Error((res && (res.detail || res.msg)) || '模型未返回内容');
      }
      if (res.msg_id) this.chatMsgId = res.msg_id;

      // 后端已自动完成排盘并回传 analysis_ids + 飞书报告 → 立即渲染技能信息卡片（查看深度解读入口）
      // DF-126：代次已变（中途点过「重新开始」）→ 旧一轮的卡不落，避免污染新会话
      if ((this._turnEpoch || 0) !== turnEpoch) {
        console.log('[chat] 旧代次 /chat 回复，技能卡丢弃 | 起于', turnEpoch, '| 现在', this._turnEpoch || 0);
      } else {
        this._syncSubCards(res.analysis_ids, res.feishu_doc_url);
      }

      this._stopThinking();
      this.setData({ typing: false });
      // DF-138：署名优先用 front（服务端约定：front=用户看到的接待身份，served_by=实际执行者，供审计）
      var who = this._whoOf(res.who || res.front || res.served_by || res.agent || res.from);
      if (who === '玄机子' && (res.who || res.front || res.served_by || res.agent || res.from)) {
        console.log('[chat] 署名没认出来 | front =', res.front, '| served_by =', res.served_by,
          '| agent =', res.agent, '| from =', res.from);
      } else if (who === '玄机子') {
        console.log('[chat] 回复未带身份字段 | keys =', Object.keys(res || {}).join(','));
      }
      var id = this.pushMsg('assistant', res.reply, {
        msgId: res.msg_id || '',
        qid: this.questionId || this.rootQuestionId || '',  // FB-51：归属键 = 本轮 question_id
        who: who
      });
      this.setData({ ttsLabel: who });   // DF-163：字幕角标同步
      this.updateScroll();

      // 4) 自动播报（默认开启；长按音量图标关闭后不再自动播）
      if (this.data.ttsOn) {
        var item = this.findMsg(id);
        var plain = (item && item.plain) || md.plain(res.reply);
        this._ttsText = plain;
        this.setData({ ttsText: plain });
        // DF-72：正式解读播报——非空文本才标记 formal，播报结束/打断后刷新问题列表并播收尾引导
        this._formalTts = !!(plain && String(plain).trim());
        tts.speak(plain);
      } else {
        this._formalTts = false;
      }
      // 5) 回复落地：把 #sentPreview 换成置顶上下文（参考页 _xbRefreshConsultPanelAfterReply）
      // DF-72：正式解读走播报时，问题列表刷新延迟到播报结束/打断后（_afterFormalTts）
      if (!this._formalTts) {
        this._refreshPanel(this.rootQuestionId);
      }
    } catch (e) {
      console.error('[chat] 流程失败', e);
      this._stopThinking();
      this.setData({ typing: false, sentVisible: false });
      var msg = (e && e.message) || '请求失败';
      if (/登录已过期/.test(msg)) {
        this.setData({ loggedIn: false, userName: '', showLogin: true });
      }
      this.pushMsg('assistant', '出错了：' + msg + '。可以稍后再试一次。');
      this.updateScroll();
    } finally {
      this.setData({ sending: false, typing: false });
      this._maybeStartIdleHint();
    }
  },

  /**
   * FB-48：积分确认框点「取消」后走免费引导对话
   * 与计费路径隔离：不调用 /credits/consume、不设置 rootQuestionId/questionId、
   * 不显示「已消耗 N 积分」气泡与 sentPreview 置顶，question_id 传 null 保证不落问事记录。
   */
  freeGuidanceFlow: async function (text) {
    // DF-72：进入免费引导流 —— 记住问题供「开始推算」CTA 复用；落库指针等后端返回后再填
    this.freeQuestion = text;
    this.setData({ freeMode: true, freeQuestion: text });
    // DF-63：免费路径同样展示「已发送」卡片（定稿口径）
    this.setData({ sentVisible: true, sentContent: text, sentFeishuUrl: '', subCards: [] });
    // 用户这句作为普通消息展示，不带技能标记，不进咨询记录卡片
    this.pushMsg('user', text, { types: [], auto: false });
    this.setData({ typing: true });
    this._startThinking();
    this.updateScroll();
    try {
      var res = await api.request('/chat', {
        method: 'POST',
        timeout: 180000,
        data: {
          message: text,
          system_prompt: GUIDANCE_PROMPT,
          source: 'xiaoxuan',
          paipan_data: {},
          paipan_prompt_text: {},
          target_id: null,
          question_id: null
        }
      });
      if (!res || typeof res.reply !== 'string') {
        throw new Error((res && (res.detail || res.msg)) || '模型未返回内容');
      }
      // DF-72：后端若已落库免费记录并返回 question_id/version，则记住指针（付费时 reuse 回填同条）
      if (res && res.question_id) {
        this.freeQuestionId = res.question_id;
        if (typeof res.version === 'number') this.freeVersion = res.version;
      }
      this._stopThinking();
      this.setData({ typing: false });
      // DF-138：同主链路——优先 front，其次 served_by / agent / from
      var whoFree = this._whoOf(res.who || res.front || res.served_by || res.agent || res.from);
      var id = this.pushMsg('assistant', res.reply, {
        msgId: res.msg_id || '',
        qid: this.freeQuestionId || '',   // FB-51：免费路径归属键（DF-72 提供 freeQuestionId）
        who: whoFree
      });
      this.setData({ ttsLabel: whoFree });   // DF-163：字幕角标同步
      this.updateScroll();
      if (this.data.ttsOn) {
        var item = this.findMsg(id);
        var plain = (item && item.plain) || md.plain(res.reply);
        this._ttsText = plain;
        this.setData({ ttsText: plain });
        this._formalTts = false;   // DF-72：免费引导不做「正式解读」收尾
        tts.speak(plain);
      }
    } catch (e) {
      console.error('[chat] 免费引导失败', e);
      this._stopThinking();
      this.setData({ typing: false, sentVisible: false });
      var msg = (e && e.message) || '请求失败';
      if (/登录已过期/.test(msg)) {
        this.setData({ loggedIn: false, userName: '', showLogin: true });
      }
      this.pushMsg('assistant', '出错了：' + msg + '。可以稍后再试一次。');
      this.updateScroll();
    }
    this._maybeStartIdleHint();
  },

  /**
   * 积分消耗确认（参考页自绘卡片，替代原来的 wx.showModal）
   * 文案沿用参考页：已关联技能 + 每次 1 积分 + 两条说明
   */
  confirmCost: function (text, bundle) {
    var self = this;
    var typeNames = bundle.types.map(function (t) {
      return ({ qimen: '奇门遁甲', bazi: '干支历法', meihua: '梅花易数', stock: '投资' })[t] || t;
    }).join('、');
    return new Promise(function (resolve) {
      self._costResolve = resolve;
      self.setData({
        costOpen: true,
        costCredits: paipanUtil.DEEP_READING_COST,
        costTypesText: typeNames
      });
    });
  },

  cancelCost: function () {
    var fn = this._costResolve;
    this._costResolve = null;
    this.setData({ costOpen: false });
    if (fn) fn(false);
  },

  confirmCostYes: function () {
    var fn = this._costResolve;
    this._costResolve = null;
    this.setData({ costOpen: false });
    if (fn) fn(true);
  },

  /**
   * DF-72：免费引导流「开始推算」手动 CTA —— 口述/语音不算授权，必须点击此按钮。
   * 复用既有 confirmCost → startFlow 付费链路，不重写扣费、不新建计费路径。
   */
  onFreeConfirm: function () {
    if (this.data.sending || this.data.typing) return;
    var text = (this.freeQuestion || '').trim() || (this.data.lastQuestion || '').trim();
    if (!text) {
      wx.showToast({ title: '先说说你想咨询的事', icon: 'none' });
      return;
    }
    if (!this.data.loggedIn) {
      this.pendingText = text;
      this.pendingAction = 'send';
      this.setData({ showLogin: true });
      return;
    }
    this._freeCtaIntent = true;
    this.startFlow(text);
  },

  /** DF-72：退出免费引导流（付费成功 / 重新开始时调用） */
  _exitFreeMode: function () {
    this.freeQuestionId = null;
    this.freeVersion = null;
    this.freeQuestion = '';
    this._freeCtaIntent = false;
    if (this.data.freeMode) this.setData({ freeMode: false, freeQuestion: '' });
  },

  /** DF-72：清理旧版本残留的免费流本地键（只删不读、不迁移；当前版本不再写这些键） */
  _cleanLegacyFreeKeys: function () {
    var uid = this.data.userId || '';
    var keys = ['xb_free_chat_sid'];
    if (uid) { keys.push('free_sid:' + uid, 'free_turns:' + uid, 'free_session:' + uid); }
    for (var i = 0; i < keys.length; i++) {
      try { wx.removeStorageSync(keys[i]); } catch (e) { /* 忽略 */ }
    }
  },

  findMsg: function (id) {
    var list = this.data.messages;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  },

  /* ---------------- 消息操作 ---------------- */
  /** 播报/复制取文：记录卡用 idx/fidx（服务端记录），消息用 id（本地消息） */
  _cardText: function (ds) {
    if (ds && ds.idx !== undefined && ds.idx !== null) {
      var rec = this.data.historyRecords[ds.idx];
      if (!rec) return '';
      if (ds.fidx !== undefined && ds.fidx !== null) {
        var fu = (rec.followups || [])[ds.fidx];
        return fu ? (fu.reply || '') : '';
      }
      return rec.reply || '';
    }
    var item = this.findMsg(ds && ds.id);
    return item ? (item.plain || item.text || '') : '';
  },

  onSpeak: function (e) {
    var text = this._cardText(e.currentTarget.dataset);
    if (!text) return;
    if (this.data.speaking) {
      tts.stop();
      this.setData({ speaking: false });
      return;
    }
    this._ttsText = text;
    tts.speak(text);
  },

  onCopy: function (e) {
    var text = this._cardText(e.currentTarget.dataset);
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success: function () { wx.showToast({ title: '已复制', icon: 'none' }); }
    });
  },

  /* ---------------- 语音输入 ---------------- */
  /** 长按说话：按下只记时间；按住过门槛才建通道、起录音，松开即停 */
  onMicHoldStart: function () {
    // 一次长按只开一次：真机按住期间 touchstart 会连发好几次。
    // 「手指还按着」「正在起录」「已经在录」任一成立就忽略，绝不开第二条录音流。
    if (this._micHolding || this._micStarting || this.data.recording) return;
    // 误触第二道门：刚一下短按之后 400ms 内的连点不再受理，避免连点把插件搅成 -30011
    if (Date.now() < (this._micCooldownUntil || 0)) return;
    this._micHolding = true;
    this._micStopPending = false;
    this._micArmed = false;
    this._micHoldAt = Date.now();
    // 误触第一道门：这一下到底是「点」还是「按住」，先不下判断。
    // 没到门槛就松手＝什么都不做（不建 WS、不起录音、不弹错），
    // 连点几下也不会付任何建通道/起录音的代价。
    var self = this;
    this._micHoldTimer = setTimeout(function () {
      self._micHoldTimer = null;
      if (!self._micHolding) return;   // 已经松手：误触，走 onMicHoldEnd 的静默路径
      self._micArmed = true;
      self._pttArmStart();
    }, PTT_HOLD_MIN_MS);
  },

  /** 门槛到了、手指还按着：这才算真要说话——进对讲态、备好通道、起录音 */
  _pttArmStart: function () {
    this._micArmedAt = Date.now();   // 真正开始说话的起点：收尾按这个算时长，别拿「按下」那一刻算
    // D-02：按下麦克风＝新一轮对讲——清掉上一句「已发送」与待发草稿，下方换成这一轮实时识别的字
    this._pttEnter();
    // D-02：通道复用——已经有一条就切到「只收发不收听」，没有才静默建。
    // 之前在这里 exitFreeTalk() + 250ms 重按＝每按一次都拆掉重连，
    // 那一句发在尚未握手的连接上，relay 收不到，界面只弹「连接已断开」。
    this._pttEnsureChannel();
    this.stopSpeaking('record');
    this.startRecord();
  },

  /** D-02：对讲通道——有就复用（切到只收发不收听），没有才建；绝不拆了重建 */
  _pttEnsureChannel: function () {
    // 从「点头像的自由对话」切进对讲：通道留着，只把界面收成对讲态
    if (this.data.freeTalk) this.setData({ freeTalk: false });
    if (this._ft) {
      try { this._ft.setNoListen(true); } catch (e) { /* 忽略 */ }
      return;
    }
    this.enterFreeTalk(true, true);
  },

  onMicHoldEnd: function () {
    var held = this._micHoldAt ? Date.now() - this._micHoldAt : 0;
    // 真正说话的时长：从「过门槛、开始录」算起；一次短促的按-松，这个数会很小
    var talkMs = this._micArmedAt ? Date.now() - this._micArmedAt : 0;
    this._micHolding = false;
    if (held && held < PTT_TALK_MIN_MS) this._micCooldownUntil = Date.now() + 400;
    if (this._micHoldTimer) {
      // 没到门槛就松手：误触。什么都不留下——不建通道、不起录音、不弹错、不动界面。
      clearTimeout(this._micHoldTimer);
      this._micHoldTimer = null;
      this._micArmed = false;
      this._micHoldAt = 0;
      this._micArmedAt = 0;
      return;
    }
    if (!this._micArmed) { this._micHoldAt = 0; this._micArmedAt = 0; return; }
    this._micArmed = false;
    this._micHoldAt = 0;
    this._micArmedAt = 0;
    if (this._micStarting) {
      // 手指比识别启动还快（刚过门槛就松）：只记一笔，等 start 落地立刻收，
      // 否则这条流会在没人按着的情况下一直录到 60 秒。
      this._micStopPending = true;
      this._micPendingHeld = talkMs;   // 收尾时靠它判断「这句有没有说成」
      return;
    }
    if (!this.data.recording) return;
    // D-02：松手先停识别，拿到最终文字后不立刻发——进 5 秒可改可确认的待发区
    var self = this;
    Promise.resolve(this.stopRecord({ release: true, held: talkMs })).then(function () {
      setTimeout(function () { self._pttAfterStop(); }, 120);
    });
  },

  onMicTap: function () {
    // DF-97：麦克风链路与头像通道严格分离——先退出通道（停止播报与连续识别），再走原录音流程
    if (this.data.freeTalk) {
      var self = this;
      this.exitFreeTalk();
      setTimeout(function () { self.onMicTap(); }, 250);
      return;
    }
    this.stopSpeaking('record');
    if (this.data.recording) this.stopRecord();
    else this.startRecord();
  },

  startRecord: async function () {
    if (this._stopping || this._micStarting || this.data.recording) return;
    this._micStarting = true;
    var self = this;
    // 插件不可用时明确提示一次，避免误以为实时识别失效
    if (!this._asrNoted) {
      this._asrNoted = true;
      // 排查用：Console 直接显示走插件还是兜底、插件版本、降级原因
      console.log('[asr] mode =', asr.mode(), '| version =', asr.version(),
        '| reason =', asr.reason() || 'none');
      if (asr.mode() !== 'plugin') {
        wx.showToast({ title: '未启用实时识别，已回退整段识别', icon: 'none' });
      }
    }
    try {
      // onPartial：同声传译插件的实时累计文本，边录边写进输入框
      await asr.start(function (text) {
        var said = String(text || '').trim();
        if (said) {
          // 有字了：记一次「听到声音」，把「没听到」的提示撤掉
          self._pttVoiceAt = Date.now();
          if (self.data.pttMode && self.data.pttHint) self.setData({ pttHint: '' });
        }
        // DF-135：对讲的识别是页面自己的 onPartial（不走 free-talk），点叉清掉的那段要在这里剥掉
        var shown = self._filterPttCut(text || '');
        var fp2 = self._ftTextPatch(shown);
        self.setData({
          input: shown,
          ftUserText: fp2.ftUserText,
          ftTextLong: fp2.ftTextLong,
          ftScrollTop: fp2.ftScrollTop,
          canClear: String(shown || '').trim().length > 0,
        });
      });
      // 录音开始：面板保持收起，识别文字顶到底部免责行上，麦克风只做录音开关
      this.setData({ recording: true, recSeconds: 0, inputOpen: false, topOpen: false });
      this._micStarting = false;
      if (this._micStopPending) {
        // 松手发生在起录之前：立刻收，别让这条流自己往下录
        this._micStopPending = false;
        var pHeld = this._micPendingHeld || 0;
        this._micPendingHeld = 0;
        await this.stopRecord({ release: true, held: pHeld });
        this._pttAfterStop();
        return;
      }
      this._stopIdleHint();
      if (this.recTimer) clearInterval(this.recTimer);
      this._pttVoiceAt = 0;
      this._pttNoVoice = false;
      this.recTimer = setInterval(function () {
        var s = self.data.recSeconds + 1;
        self.setData({ recSeconds: s });
        // 对讲态：按住却一直没听到人说话，必须在界面上说出来，不能只躺在日志里
        if (self.data.pttMode && !self._pttVoiceAt) {
          if (s >= 6 && !self.data.pttHint) {
            self.setData({ pttHint: '没听到声音，靠近点再说' });
          }
          if (s >= 30) {
            self._pttNoVoice = true;
            self.stopRecord();
            return;
          }
        } else if (s >= 60) self.stopRecord();
      }, 1000);
    } catch (e) {
      console.error('[rec] 启动失败', e);
      // 起录失败必须把三个门闸全部放开：否则 _micStarting 永远为 true，
      // onMicHoldStart 的守卫从此把每一次按下都挡掉——表现成「录音失败一次，麦克风就死了」。
      var stillHolding = !!this._micHolding;
      this._micStarting = false;
      this._micHolding = false;
      this._micStopPending = false;
      this.setData({ recording: false });
      // 手指已经松开才回来的失败：这一次按下的意图已经撤了（多半就是连点撞上插件没收尾），
      // 只留日志，不弹提示——不能让一下误触在界面上变成「录音启动失败」。
      if (!stillHolding) {
        console.warn('[rec] 起录失败，但手指已松开 → 静默丢弃，不提示');
        return;
      }
      var msg = String((e && e.message) || e || '');
      if (/auth|authorize|permission|授权|权限|deny|denied/i.test(msg)) {
        wx.showModal({
          title: '需要麦克风权限',
          content: '请在右上角「···」→ 设置里打开麦克风权限后重试',
          showCancel: false
        });
      } else {
        var isTool = false;
        try { isTool = ((wx.getSystemInfoSync() || {}).platform === 'devtools'); } catch (e2) { isTool = false; }
        if (isTool) {
          // 开发者工具里没有可用的语音通道：把话说清，别让人把环境限制当成本身的 bug
          wx.showToast({ title: '工具环境不支持语音，请用手机正式打开测试', icon: 'none', duration: 3000 });
        } else {
          wx.showToast({ title: '录音启动失败', icon: 'none' });
        }
      }
    }
  },

  stopRecord: async function (opts) {
    if (this._stopping) return;
    var release = !!(opts && opts.release);
    var held = (opts && opts.held) || 0;
    this._stopping = true;
    if (this.recTimer) { clearInterval(this.recTimer); this.recTimer = null; }
    // 松手即发这条路径不再把输入区翻出来；其余情况保持面板展开，避免把回填的文字藏起来
    this.setData({ recording: false, inputOpen: !release });

    try {
      var r = null;
      try {
        // 插件模式：text 是最终结果；兜底模式：只有 filePath
        r = await asr.stop();
      } catch (e) {
        r = null;
      }
      var text = (r && r.text) || '';
      var filePath = (r && r.filePath) || '';
      var dur = (r && r.duration) || 0;

      // FB-47：不再因时长 <1s / 文件过小直接判失败，先尽量拿到识别文本（短按也可能识别出内容）
      // 但「说的时间不够（按住 < PTT_TALK_MIN_MS，或录音时长 < PTT_TALK_MIN_MS）、又一句都没识别出来」
      // ＝这一下没说成：直接静默收尾，不上传、不弹框——连按时旧音频上传失败就是从这里来的。
      var saidTooLittle = (held && held < PTT_TALK_MIN_MS) || (dur && dur < PTT_TALK_MIN_MS);
      if (!text && (saidTooLittle || !filePath)) {
        console.log('[ptt] 没说成（按住', held, 'ms / 录音', dur, 'ms）→ 静默收尾');
        return;
      }
      if (!text && filePath && !this._fileUsable(filePath)) {
        // 连按时上一段交回来的 tempFilePath 可能已经被回收：拿它去上传必然 uploadFile:fail file path invalid。
        // 这种情况＝这一段没录到东西，静默收场，不弹「语音识别失败」。
        console.warn('[asr] 录音文件不可用，按空结果处理 | path =', filePath);
        return;
      }
      if (!text && filePath) {
        // 有音频但没有文本（插件异常 / 兜底链路）：走原来的整段识别补救
        wx.showLoading({ title: '识别中…', mask: true });
        try {
          var res = await asr.recognize(filePath);
          wx.hideLoading();
          text = (res && res.text) || '';
        } catch (e) {
          wx.hideLoading();
          var em = (e && e.message) || '';
          // FB-47：后端对过短音频 / 静音返回的「too short」属于空结果，不是错误，静默结束；
          // 只有真正的服务端异常（网络失败 / 接口 5xx / 未配置 ASR）才提示
          if (this._isAsrShortErr(em)) {
            // FB-48：长按不说话＝没听到声音，不是失败。对讲给一句人话，别弹失败框；
            // 自由对话/文字链路给一句短提示，也不弹框。
            if (release) {
              this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '没听到声音，按一下麦克风再说一次' });
            } else {
              wx.showToast({ title: '没听到声音，请再说一次', icon: 'none' });
            }
            return;
          }
          wx.showModal({ title: '语音识别失败', content: em || '请稍后重试', showCancel: false });
          return;
        }
      }

      var trimmed = String(text || '').trim();
      if (!trimmed) {
        // FB-47：一句都没识别出来 = 空结果，不是错误。
        // 静默复位录音态：不弹框、不发送、不写记录、不产生失败日志。
        // FB-48：对讲里空结果要给一句人话，否则界面像卡住了。
        if (release) this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '没听到声音，按一下麦克风再说一次' });
        return;
      }

      // 最终结果整体覆盖中间结果，避免重复拼接
      this.setData({ input: trimmed, inputOpen: !release, canClear: true });

      // 松手即发：不弹「内容较短」确认、不提示「已填入」，由 onMicHoldEnd 直接送出
      if (release) return;
      // FB-47：识别出的短内容（1-3 字）同样先弹确认，取消则停在输入态
      if (trimmed.length <= SHORT_TEXT_MAX) {
        var self = this;
        wx.showModal({
          title: '内容较短，确定发送吗？',
          showCancel: true,
          confirmText: '发送',
          cancelText: '取消',
          success: function (res) {
            if (res.confirm) self._doSend(trimmed);
          }
        });
      } else {
        wx.showToast({ title: '已填入，确认后发送', icon: 'none' });
      }
    } finally {
      this._stopping = false;
    }
  },

  /** FB-47：识别「太短 / 没录到声音」类结果，归为空结果静默处理，绝不弹「语音识别失败」 */
  _isAsrShortErr: function (msg) {
    // FB-48：把「HTTP 200 无文本（静音）」也算空结果——长按不说话不该报失败码
    return /too short|太短|没听清|没听到声音|没有录到声音|没录到声音|静音|录音时间过短|HTTP 200|uploadFile:fail|file path invalid|path invalid|文件不存在|no such file|无效的文件/i
      .test(String(msg || ''));
  },

  /** 录音临时文件是否真的还在：连按时旧路径常已被回收，拿去上传只会 uploadFile:fail */
  _fileUsable: function (path) {
    var p = String(path || '');
    if (!p) return false;
    try {
      var fs = wx.getFileSystemManager();
      if (fs && typeof fs.accessSync === 'function') { fs.accessSync(p); return true; }
    } catch (e) {
      return false;
    }
    return true;
  },

  /* ================= D-02：对讲模式（长按麦克风） ================= */

  /** 按下麦克风：进对讲态。清上一句「已发送」和待发草稿，回复历史保留可回看 */
  _pttEnter: function () {
    this._pttClearTimer();
    // 上一句自己说的话先落进浮层，别一按麦克风就从眼前消失（主公要的是「最近两条都看得见」）
    var prev = String(this.data.pttSentText || '').trim();
    if (prev) this._pttPushReply(prev, 'mine:' + prev.slice(0, 12), 'user');
    this._pttNoVoice = false;
    // DF-135：进对讲＝新的一轮输入——上一轮残留（含环境噪音识别出的那段）不许带进来
    this._pttCut = '';
    this._pttCutUntil = 0;
    if (this._ft) { try { this._ft.cancelUser(); } catch (e) { /* 忽略 */ } }
    this.setData({
      pttMode: true,
      pttDraft: '',
      pttCountdown: 0,
      pttSentText: '',
      pttSentMark: false,
      pttHint: '',
      ftUserText: '',
      ftCountdown: '',
      ftCharCount: 0,
      inputOpen: false,
      topOpen: false
    });
  },

  /** 离开对讲态（转去打字的输入面板 / 点头像那条自由对话）：对讲的面板与残留文字一并收起 */
  _pttExit: function () {
    if (!this.data.pttMode) return;
    this._pttClearTimer();
    this.setData({
      pttMode: false,
      pttDraft: '',
      pttCountdown: 0,
      pttSentText: '',
      pttSentMark: false,
      pttHint: ''
    });
  },

  _pttClearTimer: function () {
    if (this._pttTimer) { clearInterval(this._pttTimer); this._pttTimer = null; }
  },

  /** 松手后：空结果不发（防误触）；极短不发、留给人改；其余进 5 秒可改可确认的倒计时 */
  _pttAfterStop: function () {
    this._pttClearTimer();
    var text = String(this.data.input || '').trim();
    if (!text) {
      // 按一下就松、一句都没识别出来：不发、不写记录。
      // 但「按住 30 秒一句没听到」要留一句人话，否则界面像死了一样。
      if (this._pttNoVoice) {
        this._pttNoVoice = false;
        this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '30 秒没听到声音，按一下麦克风再说一次' });
        return;
      }
      this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '' });
      return;
    }
    if (text.length < PTT_MIN_CHARS) {
      this.setData({ pttDraft: text, pttCountdown: 0, pttHint: '太短了，没发；改完点「立即发送」' });
      return;
    }
    this.setData({ pttDraft: text, pttHint: '' });
    this._pttStartCountdown();
  },

  /** 5 秒倒计时：到点自动发；期间改字、点「立即发送」、点「取消」都能接管 */
  _pttStartCountdown: function () {
    var self = this;
    this._pttClearTimer();
    var left = PTT_SEND_SECONDS;
    this.setData({ pttCountdown: left });
    this._pttTimer = setInterval(function () {
      left -= 1;
      if (left > 0) { self.setData({ pttCountdown: left }); return; }
      self._pttClearTimer();
      self.setData({ pttCountdown: 0 });
      self.onPttSendNow();
    }, 1000);
  },

  /** 待发区改字：内容一变就重新计时，别把改到一半的句子发出去 */
  onPttDraftInput: function (e) {
    var v = (e && e.detail && e.detail.value != null) ? String(e.detail.value) : '';
    this.setData({ pttDraft: v, pttHint: '' });
    if (String(v || '').trim()) this._pttStartCountdown();
    else this._pttClearTimer();
  },

  /** 取消这一条：不发、清空待发区，等下一次按麦克风重来 */
  onPttCancel: function () {
    this._pttClearTimer();
    this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '', input: '', canClear: false });
  },

  /** 立即发送：倒计时提前收 */
  onPttSendNow: function () {
    this._pttClearTimer();
    var text = String(this.data.pttDraft || this.data.input || '').trim();
    if (!text) {
      this.setData({ pttDraft: '', pttCountdown: 0, pttHint: '' });
      return;
    }
    if (text.length < PTT_MIN_CHARS) {
      // 防误触：一个字的短音不往外发
      this.setData({ pttDraft: text, pttCountdown: 0, pttHint: '太短了，没发' });
      return;
    }
    // DF-108：底部不再铺「已发送」那一块——发出去的话由服务端回声（top.user）
    // 直接落到上方聊天记录里，底部高度不随发送变化，也就不会把顶部问题确认区顶走。
    // 状态只用头部那一行提示（行高固定，不撑布局）。
    this.setData({
      pttDraft: '', pttCountdown: 0, pttHint: '已发出，正在处理…',
      pttSentText: '', pttSentMark: false, input: text
    });
    this._voiceSend = true;
    this.onSendTap();
    // 20 秒还没有一个字回来：把话说清「不是你没发出去，是服务器没回」，
    // 免得人一直盯着「正在处理」以为界面卡死。
    var self = this;
    if (this._pttWaitTimer) clearTimeout(this._pttWaitTimer);
    this._pttWaitTimer = setTimeout(function () {
      self._pttWaitTimer = null;
      if (self.data.pttHint === '已发出，正在处理…') {
        self.setData({ pttHint: '还没收到回复：消息已经发出去，服务器那边没有回话' });
      }
    }, 20000);
  },

  /** DF-118：识别文字直接整段上屏，不再切 200 字块、也不再往聊天记录里暂存。
   *  「满 1000 字整段发出」由 free-talk 侧判定，页面只管显示。 */
  _ftTextPatch: function (text) {
    var s = String(text || '');
    // DF-127：用户开口了 → 进门恢复期的草稿静默解除，之后形成的草稿就是这一轮的
    if (s && this._draftMuted) this._draftMuted = false;
    this._ftScrollTop = (this._ftScrollTop || 0) + 9999;
    return { ftUserText: s, ftTextLong: s.length > 90, ftScrollTop: this._ftScrollTop };
  },

  /** 正式送出前撤掉所有「未完待续」暂存块（DF-118：已不再产生新的暂存块，只留清理） */
  _dropChunks: function () {
    var arr = (this.data.pttReplies || []).filter(function (x) {
      return String(x.key || '').indexOf('chunk:') !== 0;
    });
    this.setData({ pttReplies: arr });
  },

  /** 对讲回复逐条排：同一轮（exchange）只占一行，分段到了就换这一行的字。
   *  以 top.ai 是「本轮累计全文」，每变长一次都会来一遍；按轮次键合并，
   *  才不会出现「一句话拆成五六条、越往下越像重复」。 */
  _pttPushReply: function (text, key, role, servedBy) {
    var t = String(text || '').replace(/（来自万机小程序）\s*$/, '').trim();
    if (!t) return;
    var who = role === 'user' ? '' : this._whoOf(servedBy);
    // 第一条回复到了：把「已发出，正在处理…」撤掉，别让状态和在跑的事对不上
    if (role !== 'user' && this.data.pttHint === '已发出，正在处理…') {
      if (this._pttWaitTimer) { clearTimeout(this._pttWaitTimer); this._pttWaitTimer = null; }
      this.setData({ pttHint: '' });
    }
    var arr = (this.data.pttReplies || []).slice();
    var k = String(key || '');
    var r = role === 'user' ? 'user' : 'ai';
    var hit = -1;
    if (k) {
      for (var i = arr.length - 1; i >= 0; i--) {
        if (arr[i].key === k) { hit = i; break; }
      }
    }
    if (hit >= 0) {
      // 本轮已在页面上：只换文字，不动位置、不重设锚点，滚动条不跳
      if (arr[hit].text === t) return;
      arr[hit] = { id: arr[hit].id, key: k, role: arr[hit].role || r, text: t, speaking: arr[hit].speaking,
                   who: who || arr[hit].who || '' };
      this.setData({ pttReplies: arr });
      return;
    }
    // DF-109/116：自己说的话已经上过屏，服务端把同一句再回一遍时不再追加
    //（原来只回看 6 条，回声晚到就漏判；放宽到最近 20 条，仍只比文本）
    if (r === 'user') {
      var from = Math.max(0, arr.length - 20);
      for (var j = arr.length - 1; j >= from; j--) {
        if (arr[j].role === 'user' && arr[j].text === t) return;
      }
    }
    var seq = (this._pttSeq || 0) + 1;
    this._pttSeq = seq;
    arr.push({ id: 'r' + seq, key: k, role: r, text: t, speaking: false, who: who || '' });
    if (arr.length > 50) arr = arr.slice(arr.length - 50);
    this.setData({ pttReplies: arr, pttAnchor: 'ptt-r' + seq });
  },

  /** 点回复区任意一条：正在播就停——人已经看到了，不用再念 */
  onPttReplyTap: function () {
    if (!this.data.speaking) return;
    if (this._ft) {
      try { this._ft.interrupt('点回复停止'); } catch (e) { /* 忽略 */ }
      return;
    }
    try { tts.stop(); } catch (e) { /* 忽略 */ }
    this.setData({ speaking: false });
  },

  /* ---------------- 登录 ---------------- */
  onAccountTap: function () {
    var u = api.readUser();
    if (u) {
      // 已登录：账号按钮进「个人中心」，未登录才进登录弹层（与参考页一致）
      this.setData({ loggedIn: true, userName: u.name, userId: String(u.uid || '') });
      this.openProfile();
      return;
    }
    this.setData({
      showLogin: true,
      inputOpen: false,
      authMode: 'login',
      authError: '',
      loggedIn: false,
      userName: '',
      apiOrigin: env.getApiOrigin()
    });
  },

  closeLogin: function () {
    // FB-49：关闭/取消登录层即放弃之前的待办意图，避免跨会话继承
    this.pendingAction = null;
    this.pendingText = '';
    this.setData({ showLogin: false, authError: '', loginPwd: '', loginPwd2: '' });
  },

  /** 登录 / 注册 tab 切换（参考页 switchAuthTab） */
  switchAuthTab: function (e) {
    var tab = e.currentTarget.dataset.tab;
    if (tab !== 'login' && tab !== 'register') return;
    this.setData({ authMode: tab, authError: '' });
  },

  onLoginUser: function (e) { this.setData({ loginUser: e.detail.value, authError: '' }); },
  onLoginPwd: function (e) { this.setData({ loginPwd: e.detail.value, authError: '' }); },
  onLoginPwd2: function (e) { this.setData({ loginPwd2: e.detail.value, authError: '' }); },
  onLoginName: function (e) { this.setData({ loginName: e.detail.value }); },
  onApiOrigin: function (e) { this.setData({ apiOrigin: e.detail.value }); },

  saveApiOrigin: function () {
    env.setApiOrigin(String(this.data.apiOrigin || '').trim());
    this.setData({ apiOrigin: env.getApiOrigin() });
    wx.showToast({ title: '已保存', icon: 'none' });
  },

  afterLogin: function (data) {
    this.setData({
      loggedIn: true,
      userName: data.display_name || data.username || '',
      userId: data.user_id != null ? String(data.user_id) : '',
      showLogin: false,
      showProfile: false,
      loginPwd: '',
      loginPwd2: '',
      loginName: '',
      authError: '',
      balance: typeof data.credits === 'number' ? data.credits : this.data.balance
    });
    if (app().globalData) app().globalData.user = data;
    this.loadBalance();
    // DF-104：登录 / 切账号后重建该账号的智能体会话
    this.ensureAgentSession();
    // FB-51：登录 / 切账号后按 uid 恢复未读角标
    this._syncUnread();
    // FB-49：按登录前唯一意图分发；无意图默认停在主页，不再被残留标记劫持
    var action = this.pendingAction || null;
    var pending = this.pendingText || '';
    this.pendingAction = null;
    this.pendingText = '';
    if (action === 'send' && pending) {
      this.setData({ input: '', inputOpen: false });
      this.startFlow(pending);
      return;
    }
    if (action === 'history') {
      this.openHistory();
      return;
    }
    if (action === 'sessionLog') {
      this.openSessionLog();
      return;
    }
    if (action === 'credits') {
      this.onProfileCredits();
      return;
    }
    if (action === 'archives') {
      this.onArchives();
      return;
    }
    if (action === 'stock') {
      wx.navigateTo({ url: '/uniApp/pages/core/my-stocks/my-stocks' });
      return;
    }
    // DF-97：登录前点头像的意图 = 登录后直接进连续对话
    if (action === 'freeTalk') {
      this.enterFreeTalk();
      return;
    }
    // 默认：停在主页，不打开任何全屏层
  },

  doLogin: async function () {
    var u = String(this.data.loginUser || '').trim();
    var p = String(this.data.loginPwd || '');
    if (!u || !p) { this.setData({ authError: '请填写用户名和密码' }); return; }
    this.setData({ authError: '' });
    wx.showLoading({ title: '登录中…', mask: true });
    try {
      var data = await api.login(u, p);
      wx.hideLoading();
      this.afterLogin(data);
    } catch (e) {
      wx.hideLoading();
      this.setData({ authError: (e && e.message) || '登录失败' });
    }
  },

  doRegister: async function () {
    var u = String(this.data.loginUser || '').trim();
    var p = String(this.data.loginPwd || '');
    var p2 = String(this.data.loginPwd2 || '');
    var nick = String(this.data.loginName || '').trim();
    if (!u || !p) { this.setData({ authError: '请填写用户名和密码' }); return; }
    if (p.length < 6) { this.setData({ authError: '密码至少 6 位' }); return; }
    if (p2 !== p) { this.setData({ authError: '两次输入的密码不一致' }); return; }
    this.setData({ authError: '' });
    wx.showLoading({ title: '注册中…', mask: true });
    try {
      var data = await api.register(u, p, nick || u);
      wx.hideLoading();
      this.afterLogin(data);
    } catch (e) {
      wx.hideLoading();
      this.setData({ authError: (e && e.message) || '注册失败' });
    }
  },

  logout: function () {
    api.clearUser();
    // FB-49：退出登录清空待办意图
    this.pendingAction = null;
    this.pendingText = '';
    // FB-51：退出登录清除本账号未读角标
    this._clearUnread();
    tts.stop(true);
    this.rootQuestionId = null;
    this.questionId = null;
    this.chatMsgId = null;
    // DF-104：退出登录清空智能体会话与问题列表
    this.agentSessionId = null;
    this.setData({
      loggedIn: false,
      userName: '',
      userId: '',
      balance: null,
      showLogin: false,
      showProfile: false,
      // 记录属于账号，退出后清空，避免下个账号看到上一个账号的缓存
      historyRecords: [],
      sessionRecords: [],
      historyTotal: 0,
      historyPage: 0,
      historyError: '',
      // DF-104：清空智能体会话/问题列表/置顶草稿
      agentSessionId: '',
      sessionLog: [],
      sessionDays: [],
      sessionDate: '',
      sessionHasMore: false,
      sessionNextBeforeSeq: '',
      showSessionLog: false,
      showDeepDraft: false,
      deepDraft: '',
      deepDraftVersion: 0,
      deepDraftEditing: false,
      deepDraftEdit: ''
    });
    wx.showToast({ title: '已退出', icon: 'none' });
  },

  loadBalance: function () {
    var self = this;
    if (!api.getToken()) { this.setData({ balance: null }); return; }
    api.getBalance().then(function (d) {
      // /credits/balance 返回 { credits, used_today, ... }
      if (d && typeof d.credits === 'number') self.setData({ balance: d.credits });
    }).catch(function () { /* 忽略 */ });
  },

  onBalanceTap: function () {
    var self = this;
    if (!this.data.loggedIn) { this.setData({ showLogin: true }); return; }
    this.loadBalance();
    wx.showModal({
      title: '积分余额',
      content: '当前剩余 ' + (this.data.balance === null ? '—' : this.data.balance)
        + ' 积分\n每次深度解读消耗 1 积分（根问题与追问相同）。\n充值请前往网页版「万机」完成。',
      confirmText: '刷新',
      success: function (r) { if (r.confirm) self.loadBalance(); }
    });
  },

  onShareAppMessage: function () {
    return { title: '万机决策助手', path: '/uniApp/pages/core/chat/chat' };
  }
});
