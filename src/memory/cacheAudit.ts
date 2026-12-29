/**
 * Prompt 缓存干扰项自动巡检器。
 *
 * 从 ST 宿主上下文(只读,绝不修改用户预设/正则/脚本)扫描当前已启用的:
 *  1. 正则脚本(全局 / 当前预设 / 当前角色局部):
 *     - 含深度阈值(minDepth / maxDepth)的「仅格式提示词(promptOnly)」AI 输出正则:
 *       每多聊一轮就有旧消息滑入/滑出深度边界被改写,逐轮必破缓存;
 *     - 替换文本含动态随机/时间宏({{random::/roll:/pick:/time/date/idle_duration}})的 promptOnly 正则:
 *       每轮重新求值改写旧历史正文,直接击穿整段缓存。
 *  2. 酒馆助手脚本(全局 / 当前预设 / 当前角色局部):
 *     - 已启用且监听了 CHAT_COMPLETION_PROMPT_READY / GENERATE_AFTER_DATA / CHAT_COMPLETION_SETTINGS_READY,
 *       并且会改写消息内容(或对历史消息做词池替换/改写)的脚本。
 *  3. 当前预设条目(oai_settings.prompts):
 *     - 已启用且位于 chatHistory 之前(影响全部历史前缀)但包含随机/时间宏的条目(高危);
 *     - 已启用且位于 chatHistory 之后、含随机/时间宏的条目(低危提示,仅影响其后的尾部条目)。
 *
 * 另外支持把实测诊断(PromptCacheSample)中的「首次分叉片段」与上述可疑项做交叉归因,
 * 帮助用户一眼确认具体是哪个脚本/正则/预设条目把主 API 缓存打穿的。
 */

import { getContext } from '@/st/context';

export type CacheRiskSeverity = 'high' | 'medium' | 'low';
export type CacheRiskKind = 'regex' | 'th_script' | 'preset_prompt';

export interface CacheInterferenceItem {
  /** 唯一标识(用于去重与渲染 key) */
  id: string;
  /** 严重程度:high=必然/大面积击穿前缀缓存;medium=可能改写历史消息;low=仅影响局部尾部 */
  severity: CacheRiskSeverity;
  /** 来源分类 */
  kind: CacheRiskKind;
  /** 具体位置说明(如「预设正则」「全局正则」「预设酒馆助手脚本」「预设条目」) */
  scope: string;
  /** 名称 */
  name: string;
  /** 为什么会破坏缓存(通俗简短) */
  reason: string;
  /** 建议用户怎么做 */
  suggestion: string;
  /** 若本次实测分叉命中此项,写入简短实证说明 */
  evidence?: string;
}

interface RawRegexScript {
  id?: unknown;
  scriptName?: unknown;
  disabled?: unknown;
  promptOnly?: unknown;
  markdownOnly?: unknown;
  placement?: unknown;
  minDepth?: unknown;
  maxDepth?: unknown;
  findRegex?: unknown;
  replaceString?: unknown;
}

interface RawThScriptNode {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  content?: unknown;
  scripts?: unknown;
}

interface RawPresetPrompt {
  identifier?: unknown;
  name?: unknown;
  content?: unknown;
  injection_position?: unknown;
  injection_depth?: unknown;
}

const DYNAMIC_MACRO_RE =
  /\{\{\s*(random|roll|pick|time|date|weekday|idle_duration|time_UTC|isotime|isodate)\b[^}]*\}\}/gi;

const TH_PROMPT_HOOK_RE =
  /(?:CHAT_COMPLETION_PROMPT_READY|chat_completion_prompt_ready|GENERATE_AFTER_DATA|generate_after_data|CHAT_COMPLETION_SETTINGS_READY|chat_completion_settings_ready)/;

/** 正则 placement 里 2 = AI_OUTPUT, 1 = USER_INPUT(历史聊天正文) */
const HISTORY_PLACEMENTS = new Set([1, 2]);

function uniqueMacroNames(text: string): string[] {
  const names = new Set<string>();
  let m: RegExpExecArray | null;
  DYNAMIC_MACRO_RE.lastIndex = 0;
  while ((m = DYNAMIC_MACRO_RE.exec(text)) !== null) {
    names.add(m[1].toLowerCase());
  }
  return [...names];
}

function hasPositiveDepth(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function hasNonNullDepth(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

/** 扫描一组正则脚本,找出逐轮破坏历史前缀缓存的启用项。 */
function inspectRegexList(
  scripts: unknown,
  scope: string,
  out: CacheInterferenceItem[],
): void {
  if (!Array.isArray(scripts)) return;
  for (let i = 0; i < scripts.length; i++) {
    const r = scripts[i] as RawRegexScript | null | undefined;
    if (!r || typeof r !== 'object' || r.disabled) continue;
    // 只影响前端显示(markdownOnly && !promptOnly)不会改发给 API 的消息,完全不影响缓存
    if (!r.promptOnly) continue;

    const name = typeof r.scriptName === 'string' && r.scriptName.trim() ? r.scriptName.trim() : `未命名正则 #${i + 1}`;
    const placement = Array.isArray(r.placement) ? r.placement.map(Number) : [];
    const touchesHistory = placement.length === 0 || placement.some(p => HISTORY_PLACEMENTS.has(p));
    if (!touchesHistory) continue;

    const minD = r.minDepth;
    const maxD = r.maxDepth;
    const replaceStr = typeof r.replaceString === 'string' ? r.replaceString : '';
    const dynamicMacros = uniqueMacroNames(replaceStr);

    // 1. 仅提示词正则带动态随机/时间宏 → 每轮改写历史正文
    if (dynamicMacros.length > 0) {
      out.push({
        id: `regex-macro:${scope}:${String(r.id ?? name)}`,
        severity: 'high',
        kind: 'regex',
        scope,
        name,
        reason: `已启用「仅格式提示词」且替换内容含动态宏（${dynamicMacros.join(' / ')}），每轮发请求都会改写历史对话正文。`,
        suggestion: `在「扩展 → 正则表达式 → ${scope}」中关闭「${name}」，或取消「仅格式提示词」改为「仅格式显示」。`,
      });
      continue;
    }

    // 2. 仅提示词正则带深度限制(如 minDepth=3 / minDepth=5 / maxDepth=N) → 每轮旧消息跨过深度边界就被改写
    if (hasPositiveDepth(minD) || hasNonNullDepth(maxD)) {
      const depthDesc = [
        hasPositiveDepth(minD) ? `最小深度 ${minD}` : '',
        hasNonNullDepth(maxD) ? `最大深度 ${maxD}` : '',
      ].filter(Boolean).join('、');
      out.push({
        id: `regex-depth:${scope}:${String(r.id ?? name)}`,
        severity: 'high',
        kind: 'regex',
        scope,
        name,
        reason: `设置了深度门槛（${depthDesc}）并作用于发给 AI 的提示词：每多聊 1 轮，就有旧楼层滑过该深度被删改，导致每轮前缀缓存失效。`,
        suggestion: `在「扩展 → 正则表达式 → ${scope}」中关闭「${name}」（或清空其最小/最大深度，让所有楼层从一开始保持一致；若仅为节省 token，柏宝书的批量隐藏已接管）。`,
      });
    }
  }
}

/** 递归展开酒馆助手的脚本/文件夹树,只保留已启用的脚本。 */
function collectEnabledThScripts(
  nodes: unknown,
  scope: string,
  out: Array<{ scope: string; id: string; name: string; content: string }>,
): void {
  if (!Array.isArray(nodes)) return;
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') continue;
    const node = raw as RawThScriptNode;
    if (node.enabled === false) continue;
    if (node.type === 'folder' || Array.isArray(node.scripts)) {
      const folderName = typeof node.name === 'string' && node.name.trim() ? node.name.trim() : '';
      const nextScope = folderName ? `${scope} / ${folderName}` : scope;
      collectEnabledThScripts(node.scripts, nextScope, out);
      continue;
    }
    const content = typeof node.content === 'string' ? node.content : '';
    const name = typeof node.name === 'string' && node.name.trim() ? node.name.trim() : '未命名脚本';
    if (content) {
      out.push({ scope, id: String(node.id ?? name), name, content });
    }
  }
}

/** 扫描已启用的酒馆助手脚本(全局 / 预设 / 角色),揪出在发包前拦截改写提示词的脚本。 */
function inspectThScripts(
  scripts: Array<{ scope: string; id: string; name: string; content: string }>,
  diffContext: { prevSnippet?: string; currSnippet?: string; diffRole?: string } | undefined,
  out: CacheInterferenceItem[],
): void {
  for (const s of scripts) {
    if (!TH_PROMPT_HOOK_RE.test(s.content)) continue;
    // 排除明显只读监听、未直接修改 chat/prompt/content 的脚本
    const mutatesChat =
      /\.(?:content|text)\s*=|\.(?:splice|push|unshift|pop|shift)\s*\(|handlePromptReady|promptOverrides/i.test(s.content);
    if (!mutatesChat) continue;

    // 尝试用实测分叉处的变化词做直接实证(如脚本的同义词替换池包含分叉词语)
    let evidence: string | undefined;
    if (diffContext?.prevSnippet && diffContext?.currSnippet && diffContext.diffRole === 'assistant') {
      const changed = extractChangedWords(diffContext.prevSnippet, diffContext.currSnippet);
      const hitWord = changed.find(w => w.length >= 2 && s.content.includes(w));
      if (hitWord) {
        evidence = `实测历史回复分叉处的词语「${hitWord}」正出现在该脚本内容中，几乎可确定就是它改写了历史消息！`;
      }
    }

    const rewritesHistory =
      /assistant[\s\S]{0,200}content\s*=|channel\s*:\s*["']prompt["']|floorId/i.test(s.content);
    const severity: CacheRiskSeverity = evidence || rewritesHistory ? 'high' : 'medium';
    const reason = evidence
      ? `该脚本在发包前拦截并改写历史 AI 回复，且与当前实测分叉直接匹配。`
      : rewritesHistory
        ? '该脚本在发包前（CHAT_COMPLETION_PROMPT_READY）拦截并动态改写历史对话正文，容易因楼层序号或词池漂移导致前缀缓存每轮失效。'
        : '该脚本监听了提示词组装事件并修改待发消息，如在聊天前部注入或改写内容会破坏前缀缓存。';

    out.push({
      id: `th-script:${s.scope}:${s.id}`,
      severity,
      kind: 'th_script',
      scope: s.scope,
      name: s.name,
      reason,
      suggestion: `在「酒馆助手 → 脚本 → ${s.scope}」中关闭「${s.name}」（若脚本自带双通道设置，改为「仅显示 / 关闭发包改写」即可）。`,
      ...(evidence ? { evidence } : {}),
    });
  }
}

/** 扫描当前预设条目中含动态宏({{random::...}} / {{roll:...}} / {{time}} 等)的启用项。 */
function inspectPresetPrompts(
  oai: Record<string, unknown> | undefined,
  diffContext: { diffMsgHead?: string } | undefined,
  out: CacheInterferenceItem[],
): void {
  if (!oai) return;
  const prompts = Array.isArray(oai.prompts) ? (oai.prompts as RawPresetPrompt[]) : [];
  const promptOrders = Array.isArray(oai.prompt_order)
    ? (oai.prompt_order as Array<{ character_id?: unknown; order?: Array<{ identifier?: unknown; enabled?: unknown }> }>)
    : [];
  // ST 默认聊天补全预设使用 character_id=100001(全局),找不到退回第一项
  const orderObj = promptOrders.find(x => Number(x?.character_id) === 100001) ?? promptOrders[0];
  const orderList = Array.isArray(orderObj?.order) ? orderObj.order : [];
  if (!orderList.length) return;

  const enabledIds = new Set<string>();
  const orderIndex = new Map<string, number>();
  orderList.forEach((entry, idx) => {
    const id = typeof entry?.identifier === 'string' ? entry.identifier : '';
    if (!id) return;
    orderIndex.set(id, idx);
    if (entry.enabled) enabledIds.add(id);
  });

  const chatHistoryIdx = orderIndex.get('chatHistory') ?? -1;

  for (const p of prompts) {
    const id = typeof p?.identifier === 'string' ? p.identifier : '';
    if (!id || !enabledIds.has(id)) continue;
    const content = typeof p.content === 'string' ? p.content : '';
    if (!content) continue;
    const macros = uniqueMacroNames(content);
    if (!macros.length) continue;

    const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id;
    const pos = orderIndex.get(id) ?? -1;
    // injection_position === 1 表示按深度插进聊天里;否则按 prompt_order 相对位置排在 chatHistory 前或后
    const isInChat = Number(p.injection_position) === 1;
    const inChatDepth = typeof p.injection_depth === 'number' ? p.injection_depth : 0;
    const isBeforeHistory = (!isInChat && chatHistoryIdx >= 0 && pos >= 0 && pos < chatHistoryIdx) || (isInChat && inChatDepth >= 4);

    // 位于最末尾(接近最后几条,如 seed 占位)对缓存几乎无影响,不噪报
    const isVeryTail = !isInChat && pos >= orderList.length - 12 && !isBeforeHistory;
    // 若实测分叉消息开头正好吻合这个预设条目的正文开头(取宏之前的纯文本前缀比较),即便在尾部也标出
    const beforeMacro = content.split('{{')[0] ?? content;
    const headClean = beforeMacro.replace(/\s+/g, ' ').trim().slice(0, 14);
    const matchedDiff = !!(diffContext?.diffMsgHead && headClean.length >= 6 && diffContext.diffMsgHead.includes(headClean));

    if (!isBeforeHistory && isVeryTail && !matchedDiff) continue;

    const severity: CacheRiskSeverity = isBeforeHistory ? 'high' : 'low';
    out.push({
      id: `preset-prompt:${id}`,
      severity,
      kind: 'preset_prompt',
      scope: '当前预设条目',
      name,
      reason: isBeforeHistory
        ? `该条目排在聊天记录之前（或较深层），但包含每轮变化的动态宏（${macros.join(' / ')}），会从最开头击穿整段缓存。`
        : `该条目位于聊天记录之后，含动态宏（${macros.join(' / ')}），仅影响它自身及之后的尾部条目（不影响前面聊天历史的缓存）。`,
      suggestion: isBeforeHistory
        ? `在 ST 预设列表中关闭「${name}」，或将其拖到「聊天记录（Chat History）」下方，或移除其中的动态宏。`
        : `如需进一步榨干最后 10%~15% 尾部缓存，可在预设中关闭「${name}」或将其拖到更靠底的位置；通常可保持不动。`,
      ...(matchedDiff ? { evidence: '当前实测的首次分叉正落在此条目上。' } : {}),
    });
  }
}

/** 提取前后两段分叉预览中的核心差异词(2~6 字中文/英文词片段),用于跟脚本源码做实证匹配。 */
function extractChangedWords(prev: string, curr: string): string[] {
  let i = 0;
  const lim = Math.min(prev.length, curr.length);
  while (i < lim && prev.charCodeAt(i) === curr.charCodeAt(i)) i++;
  let jPrev = prev.length - 1;
  let jCurr = curr.length - 1;
  while (jPrev >= i && jCurr >= i && prev.charCodeAt(jPrev) === curr.charCodeAt(jCurr)) {
    jPrev--;
    jCurr--;
  }
  const out: string[] = [];
  const pDiff = prev.slice(i, jPrev + 1).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const cDiff = curr.slice(i, jCurr + 1).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  if (pDiff.length >= 2 && pDiff.length <= 12) out.push(pDiff);
  if (cDiff.length >= 2 && cDiff.length <= 12) out.push(cDiff);
  return out;
}

/** 扫描当前环境配置(纯函数版,方便单元测试直接传 mock 数据)。 */
export function scanCacheInterferencesFromData(
  data: {
    globalRegex?: unknown;
    presetRegex?: unknown;
    charRegex?: unknown;
    globalThScripts?: unknown;
    presetThScripts?: unknown;
    charThScripts?: unknown;
    oaiSettings?: Record<string, unknown>;
  },
  diffContext?: {
    prevSnippet?: string;
    currSnippet?: string;
    diffRole?: string;
    diffMsgHead?: string;
  },
): CacheInterferenceItem[] {
  const out: CacheInterferenceItem[] = [];

  inspectRegexList(data.presetRegex, '预设正则', out);
  inspectRegexList(data.globalRegex, '全局正则', out);
  inspectRegexList(data.charRegex, '局部(角色)正则', out);

  const thScripts: Array<{ scope: string; id: string; name: string; content: string }> = [];
  collectEnabledThScripts(data.presetThScripts, '预设脚本', thScripts);
  collectEnabledThScripts(data.globalThScripts, '全局脚本', thScripts);
  collectEnabledThScripts(data.charThScripts, '角色脚本', thScripts);
  inspectThScripts(thScripts, diffContext, out);

  inspectPresetPrompts(data.oaiSettings, diffContext, out);

  // 高危排最前,带实测证据的置顶
  const rank: Record<CacheRiskSeverity, number> = { high: 0, medium: 1, low: 2 };
  out.sort((a, b) => {
    const ea = a.evidence ? 0 : 1;
    const eb = b.evidence ? 0 : 1;
    if (ea !== eb) return ea - eb;
    return rank[a.severity] - rank[b.severity];
  });

  // 按 id 去重
  const seen = new Set<string>();
  return out.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/** 从当前 SillyTavern 运行时上下文读取正则、酒馆助手脚本与预设并巡检干扰项。 */
export function scanCurrentCacheInterferences(diffContext?: {
  prevSnippet?: string;
  currSnippet?: string;
  diffRole?: string;
  diffMsgHead?: string;
}): CacheInterferenceItem[] {
  try {
    const ctx = getContext();
    if (!ctx) return [];
    const ext = (ctx.extensionSettings ?? {}) as Record<string, unknown>;
    const oai = (ctx.chatCompletionSettings ?? {}) as Record<string, unknown>;
    const oaiExt = (oai.extensions ?? {}) as Record<string, unknown>;

    // 当前角色卡扩展(局部正则 & 局部酒馆助手脚本)
    let charExt: Record<string, unknown> = {};
    if (!ctx.groupId && ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
      const ch = ctx.characters?.[Number(ctx.characterId)] as Record<string, unknown> | undefined;
      const chData = (ch?.data ?? {}) as Record<string, unknown>;
      charExt = (chData.extensions ?? {}) as Record<string, unknown>;
    }

    const globalTh = (ext.tavern_helper ?? {}) as Record<string, unknown>;
    const globalThScriptWrap = (globalTh.script ?? {}) as Record<string, unknown>;
    const presetTh = (oaiExt.tavern_helper ?? {}) as Record<string, unknown>;
    const charTh = (charExt.tavern_helper ?? {}) as Record<string, unknown>;

    return scanCacheInterferencesFromData(
      {
        globalRegex: ext.regex,
        presetRegex: oaiExt.regex_scripts,
        charRegex: charExt.regex_scripts,
        globalThScripts: globalThScriptWrap.scripts ?? globalTh.scripts,
        presetThScripts: presetTh.scripts,
        charThScripts: charTh.scripts,
        oaiSettings: oai,
      },
      diffContext,
    );
  } catch {
    return [];
  }
}
