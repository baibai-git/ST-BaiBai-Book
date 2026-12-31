/**
 * 把记忆注入回主对话上下文。
 *
 * 机制:走 ST 标准的 setExtensionPrompt(key, value, position, depth, scan, role, filter),
 * 而不是手动 splice eventData.chat。setExtensionPrompt 是持久化的——一次设置后,
 * 每次主对话生成都会带上,直到下次用同 key 覆盖。所以只需「记忆变了就刷新」即可。
 *
 * 与隐藏机制配套:旧楼层被 is_system=true 踢出主上下文(见 engine.ts),
 * 这里把它们压缩后的摘要 + 当前结构化状态作为 system 提示重新注入,
 * 主模型因此仍能感知被隐藏的剧情。历史摘要放在聊天顶部附近,当前状态贴近最近对话。
 */

import { apiSettings, engineActiveHere } from '@/api/settings';
import type { STMessage } from '@/st/context';
import { getContext } from '@/st/context';
import { buildSceneLocationIndex, classifyNpcPresence, findCurrentSceneId, fmtVarOpsInline, getLeaf, itemReachableAtScene, leafValid } from './apply';
import { fmtItemLog, fmtItems, fmtPlans, fmtResolvedPlans, renderVarsState, selectRecentResolvedPlans, MEMORY_BRIEFING_NOTE, MEMORY_BRIEFING_END } from './prompts';
import { fmtLifeDetail } from './lifeDetails';
import { fmtKnowledgeInjection } from './knowledge';
import { fmtNpcAffinity, fmtNpcTiesContext, NPC_AFFINITY_BRIEFING } from './npcRelations';
import { memory } from './store';
import { compactTimeLabel, formatRange, latestStoryTime, splitTimeLabel, TIME_TAG_SHORT_REMINDER, timeTagPrompt } from './timeTag';
import { buildDateAnchorLine, relativeTimeLabel, weekdayLabel, ageDisplay, calculateRelativeDays } from './timeRel';
import { selectViewNodes, selectLifeDetailsForInjection, type ViewNode } from './select';
import type { LeafExtra, MemItem, MemLifeDetail, MemNpc, MemProtagonist, MemScene, MemSummary, SceneFocus } from './types';

// 摘要页列表复用同一套选择逻辑,经此 re-export(纯算法在 select.ts,零依赖、可单测)
export { selectViewNodes, type ViewNode };

/**
 * 顶部静态规则与历史摘要的注入顺序:
 *
 * 实测发现许多自定义预设会把 ST 内置的 `main` 提示词从 prompt_order 里移除或禁用;
 * 而 ST 对扩展的 `IN_PROMPT` / `BEFORE_PROMPT` 是通过 `injectToMain()` 挂在 `main` 槽上的,
 * 一旦预设不含 `main`,挂在 `IN_PROMPT` 的静态规则会被静默丢弃!
 *
 * 因此顶部静态规则必须走 `IN_CHAT` 大深度(且不与历史摘要冲突):
 *  - 在 ST 的 `populationInjectionPrompts()` 中,对倒序的 chat 数组按 depth=0..10000 依次 splice,
 *    最后整组 reverse() 恢复正序。
 *  - 把静态规则放在 `D10000` (`MAX_INJECTION_DEPTH`),把历史摘要放在 `D9999`:
 *    · 历史摘要(9999)先 splice 到倒序末尾 → reverse 后紧贴聊天的第一条正文之前;
 *    · 静态规则(10000)后 splice 到倒序末尾 → reverse 后落在历史摘要之前(整个 chatHistory 最顶部)!
 *  - 两槽各自独立 key、固定深度、不依赖预设是否有 `main` 槽,在任意预设下都必能注入,
 *    且静态规则永远稳坐 chatHistory 最顶第一条,100% 吃满前缀缓存。
 *
 * 注:SillyTavern public/script.js:486-500
 *   extension_prompt_types.IN_CHAT = 1
 *   extension_prompt_roles.SYSTEM = 0
 *   MAX_INJECTION_DEPTH = 10000
 */
const IN_CHAT = 1;
const ROLE_SYSTEM = 0;

/** 旧版单槽位 key;刷新时清空,避免升级后 D2 残留重复注入 */
const LEGACY_INJECT_KEY = 'baibai_book_memory';
/** 拆分后的 setExtensionPrompt keys;同 key 重复 set 即覆盖,天然幂等 */
const HISTORY_INJECT_KEY = 'baibai_book_memory_history';
const STATE_INJECT_KEY = 'baibai_book_memory_state';
/** 时间标签固定提示词槽:传统模式放 D0;缓存友好模式下长规则上移到静态规则槽,D0 仅留极短提醒 */
const TIMETAG_INJECT_KEY = 'baibai_book_time_tag';
/** 顶部静态规则槽(缓存友好模式):承载完整时间标签规则,位于历史摘要(D9999)之前,任意预设通用 */
const STATIC_RULES_INJECT_KEY = 'baibai_book_static_rules';
/** 顶部静态规则深度:ST MAX_INJECTION_DEPTH = 10000,reverse 后必位于历史摘要(9999)之前 */
const STATIC_RULES_INJECT_DEPTH = 10000;
/** 历史摘要尽量放到聊天上下文顶部;当前状态贴近最近对话 */
const HISTORY_INJECT_DEPTH = 9999;
const STATE_INJECT_DEPTH_CACHE_FRIENDLY = 0;
const STATE_INJECT_DEPTH_AFTER_LATEST_AI = 1;
const STATE_INJECT_DEPTH_BEFORE_LATEST_AI = 2;
/** 时间标签提示词独立注入到 D0(最底、最贴近下一条回复) */
const TIMETAG_INJECT_DEPTH = 0;
/** 缓存友好模式下,状态块里最多汇总最近几楼的自定义变量变动(替代回写历史正文 <bbs_vars>) */
const RECENT_VAR_LOG_FLOORS = 3;

/**
 * 一条叶子是否「已启用」(应注入)。
 * 生成与使用解耦:叶子对所有楼层提前生成,但只有当它所在消息已被隐藏(is_system,
 * 原文移出主上下文)时才注入顶替原文;仍在保留窗口发全文的叶子暂不注入,避免与全文重复。
 */
function leafActiveAt(chat: STMessage[] | null, i: number): boolean {
  if (!chat) return false;
  return chat[i]?.is_system === true;
}

/** 用于决定状态快照相对最新 AI 楼的位置;与 engine.ts 的可追踪 AI 楼规则保持一致。 */
function isTrackableAiMessage(m: STMessage | undefined): boolean {
  if (!m || m.is_user) return false;
  if (m.extra?.bbs_omit) return false;
  if (typeof m.mes !== 'string' || !m.mes.trim()) return false;
  if (m.extra?.bbs_hidden) return true;
  return !m.is_system;
}

/** 触发匹配的近期上下文:最近几楼正文(新旧都可,含用户楼)拼一起,截断防暴。 */
function recentContextText(): string {
  const chat = getContext()?.chat;
  if (!chat?.length) return '';
  const texts: string[] = [];
  for (let i = chat.length - 1; i >= 0 && texts.length < 6; i--) {
    const m = chat[i];
    const mes = typeof m?.mes === 'string' ? m.mes.trim() : '';
    if (mes) texts.push(mes);
  }
  return texts.join('\n').slice(0, 4000);
}

/**
 * 当前状态的注入位置:
 *  - 缓存友好模式:固定沉底 D0(排在所有对话正文之后,不挡最新 AI 楼的缓存前缀);
 *    若最新 AI 尚无有效摘要,在状态块头部用一句基准说明声明结算时点。
 *  - 传统模式:
 *    · 最新 AI 已有有效摘要 → 状态已包含它,放在它之后(D1)。
 *    · 最新 AI 尚无有效摘要 → 状态不包含它,保持放在它之前(D2)。
 */
function resolveStateInjectionDepth(chat: STMessage[] | null): number {
  if (apiSettings.cacheFriendlyMode) return STATE_INJECT_DEPTH_CACHE_FRIENDLY;
  if (!chat) return STATE_INJECT_DEPTH_BEFORE_LATEST_AI;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (!isTrackableAiMessage(chat[i])) continue;
    return leafValid(chat[i]) ? STATE_INJECT_DEPTH_AFTER_LATEST_AI : STATE_INJECT_DEPTH_BEFORE_LATEST_AI;
  }
  return STATE_INJECT_DEPTH_BEFORE_LATEST_AI;
}

/** 最新可追踪 AI 楼是否还没有有效摘要(用于缓存友好模式在 D0 状态块标注「结算至上一轮」)。 */
function isLatestAiUnsummarized(chat: STMessage[] | null): boolean {
  if (!chat) return false;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (!isTrackableAiMessage(chat[i])) continue;
    return !leafValid(chat[i]);
  }
  return false;
}

/**
 * 汇总最近几条有变量变动的有效叶子(供缓存友好模式放进底部状态块,替代向历史正文回写 <bbs_vars>)。
 * 按时间升序排列,空则返回空串。
 */
function fmtRecentVarLogs(chat: STMessage[] | null, limit = RECENT_VAR_LOG_FLOORS): string {
  if (!chat?.length || limit <= 0) return '';
  const entries: string[] = [];
  for (let i = chat.length - 1; i >= 0 && entries.length < limit; i--) {
    const m = chat[i];
    if (m?.extra?.bbs_omit || !leafValid(m)) continue;
    const leaf = getLeaf(m);
    const ops = leaf?.delta?.varOps;
    if (!leaf || !ops?.length) continue;
    const inline = fmtVarOpsInline(ops);
    if (!inline) continue;
    const time = (leaf.timeEnd || leaf.timeStart || leaf.timeLabel || '').trim();
    const lines = inline.split('\n').map(l => `  - ${time ? `${time}: ` : ''}${l}`);
    entries.unshift(lines.join('\n'));
  }
  return entries.join('\n');
}

/** 构建统一森林视图:叶子(leafValid)+ 压缩节点,根 = 未被任何 childIds 引用者 */
function buildView(
  summaries: MemSummary[],
  chat: STMessage[] | null,
): { byId: Map<string, ViewNode>; roots: ViewNode[] } {
  const byId = new Map<string, ViewNode>();

  if (chat) {
    for (let i = 0; i < chat.length; i++) {
      if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不进注入视图
      if (!leafValid(chat[i])) continue; // 陈旧叶子不进视图 → 不注入
      const leaf = getLeaf(chat[i]) as LeafExtra;
      byId.set(leaf.id, {
        id: leaf.id,
        kind: 'leaf',
        level: 0,
        text: leaf.text,
        timeStart: leaf.timeStart,
        timeEnd: leaf.timeEnd,
        timeLabel: leaf.timeLabel,
        createdAt: leaf.createdAt,
        childIds: [],
        msgIndex: i,
        active: leafActiveAt(chat, i),
      });
    }
  }
  for (const s of summaries) {
    byId.set(s.id, {
      id: s.id,
      kind: 'comp',
      level: s.level,
      text: s.text,
      timeStart: s.timeStart,
      timeEnd: s.timeEnd,
      timeLabel: s.timeLabel,
      createdAt: s.createdAt,
      childIds: s.childIds ?? [],
      // 导入历史以覆盖截止楼作为“历史发生位置”,便于 beforeIndex 判定;普通 comp 仍由后代叶子决定。
      msgIndex: s.imported ? (s.importedFloorEnd ?? -1) : -1,
      active: s.imported === true,
      atomic: s.imported === true,
      floorStart: s.importedFloorStart,
      floorEnd: s.importedFloorEnd,
    });
  }

  const referenced = new Set<string>();
  for (const s of summaries) for (const c of s.childIds ?? []) referenced.add(c);
  const roots = [...byId.values()].filter(n => !referenced.has(n.id));
  return { byId, roots };
}

/**
 * 通用节点选择:每个「合格」叶子由其祖先链上**最高的、全部后代叶子都合格**的节点代表一次
 * (省 token);否则压缩节点降级、逐子递归。叶子「合格」由 leafEligible 判定。
 *  - 注入场景:合格 = 已隐藏(active),用 selectInjectionNodes。
 *  - 分析历史场景:合格 = 楼层在被分析楼之前,用 selectHistoryNodesBefore。
 *
 * ⚠️ 完好性(intact):一个压缩节点的某个 childId 指向的叶子若已失效(翻页到别的 swipe →
 * leafValid=false → 不在 byId 里),则该节点**不完整**,不能作为整体代表注入(它的压缩文本
 * 嵌着失效那页的旧叙事,会与当前正文冲突)。此时降级递归,改用它**仍完好的子节点**各自代表:
 * 受影响的那条链一路拆到叶子层、跳过失效叶子,而旁支完好的子节点(如同层另一条 L1)整条保留。
 * 节点失活只是「当前不展示/不注入」,森林数据不删除——翻回原页 leafValid 恢复,即自动复活。
 */
function selectNodes(
  summaries: MemSummary[],
  chat: STMessage[] | null,
  leafEligible: (n: ViewNode) => boolean,
): ViewNode[] {
  return selectViewNodes(buildView(summaries, chat), leafEligible);
}

/**
 * 选出注入用的节点:每个「已启用(已隐藏)」叶子由其祖先链最高的全-启用节点代表一次;
 * 窗口内仍发全文的叶子不注入。
 */
export function selectInjectionNodes(summaries: MemSummary[], chat: STMessage[] | null): ViewNode[] {
  return selectNodes(summaries, chat, n => n.active);
}

/**
 * 选出「被分析楼之前」的历史节点,供生成摘要时注入上下文:
 * 楼层 < beforeIndex 的叶子,由其祖先链最高的「全部后代都在 beforeIndex 之前」的节点代表一次
 * (有总结就用总结的压缩文本)。不要求隐藏。
 */
export function selectHistoryNodesBefore(
  summaries: MemSummary[],
  chat: STMessage[] | null,
  beforeIndex: number,
): ViewNode[] {
  return selectNodes(summaries, chat, n => n.msgIndex >= 0 && n.msgIndex < beforeIndex);
}

/** 节点展示时间:新数据用起止合成,旧数据回退 timeLabel */
function nodeTime(n: ViewNode): string {
  if (n.timeStart || n.timeEnd) return formatRange(n.timeStart, n.timeEnd);
  return n.timeLabel ? compactTimeLabel(n.timeLabel) : '';
}

/**
 * 把选出的节点拼成只带绝对时间的历史摘要文本块;空则返回空串。
 * 这套渲染器供摘要/批量摘要/查询重写等副任务复用:它们各自有历史截止点,
 * 不能沿用主对话「相对当前最新剧情」的口径,因此这里刻意不计算相对时间。
 */
export function renderHistoryNodes(nodes: ViewNode[]): string {
  return nodes
    .map(n => {
      const t = nodeTime(n);
      return t ? `【${t}】${n.text}` : n.text;
    })
    .join('\n\n');
}

/** 节点的「事件时间」:用结束时间(剧情已到达的时刻);缺则回退起始,再回退旧 timeLabel 的结束端 */
function nodeEventTime(n: ViewNode): string {
  if (n.timeEnd) return n.timeEnd;
  if (n.timeStart) return n.timeStart;
  return n.timeLabel ? splitTimeLabel(n.timeLabel).end ?? '' : '';
}

/** 取节点未压缩的起止时间;新字段优先,缺失端再从旧 timeLabel 回退。 */
function nodeTimeRange(n: ViewNode): { start: string; end: string } {
  const legacy = n.timeLabel ? splitTimeLabel(n.timeLabel) : {};
  return {
    start: n.timeStart?.trim() || legacy.start?.trim() || '',
    end: n.timeEnd?.trim() || legacy.end?.trim() || '',
  };
}

/** 给一个完整时间点追加相对时间与周几;无法推断的部分自然省略。 */
function timePointWithRelative(time: string, now: string): string {
  const value = time.trim();
  if (!value) return '';
  const parts = [relativeTimeLabel(value, now), weekdayLabel(value)].filter(Boolean);
  return parts.length ? `${value}(${parts.join('·')})` : value;
}

/**
 * 总结节点跨越一段时间,不能用单个「昨天」代表整段。
 * 因此起点、终点分别相对同一个 now 计算,并保留两端完整绝对时间:
 * 【1988/9/28 22:00(前天·周三) - 1988/9/29 08:00(昨天·周四)】
 */
function nodeRangeWithRelative(n: ViewNode, now: string): string {
  const { start, end } = nodeTimeRange(n);
  if (!start && !end) return '';
  if (start && end && start !== end) {
    return `${timePointWithRelative(start, now)} - ${timePointWithRelative(end, now)}`;
  }
  return timePointWithRelative(start || end, now);
}

/**
 * 主对话注入/公开历史宏使用:为历史节点补相对时间,帮模型感知剧情距离。
 * 参照点 now = 故事内最新时间;无法解析相对差的(架空纪年等)降级为只显示绝对时间。
 * 不并入 renderHistoryNodes —— 后者被摘要模型等副任务复用,截止点和参照点不同。
 *
 * 叶子摘要指向单楼,维持【(昨天·周三) 绝对时间】格式。
 * 总结跨多楼,按起止端分别标注为【起始(相对) - 结束(相对)】,避免用单个相对时间误代表整段。
 * 周几与相对时间并入同一个括号;仅标准公历带年份才有周几(weekdayLabel 自带门槛)。
 */
export function renderHistoryNodesWithRelative(nodes: ViewNode[], now: string): string {
  return nodes
    .map(n => {
      if (n.kind === 'comp') {
        const range = nodeRangeWithRelative(n, now);
        return range ? `【${range}】${n.text}` : n.text;
      }
      const t = nodeTime(n);
      if (!t) return n.text;
      const event = nodeEventTime(n);
      const parts = [relativeTimeLabel(event, now), weekdayLabel(event)].filter(Boolean);
      return parts.length ? `【(${parts.join('·')}) ${t}】${n.text}` : `【${t}】${n.text}`;
    })
    .join('\n\n');
}

/** 给一个完整时间点追加静态周几(不含会随故事推进变化的相对时间,缓存友好)。 */
function timePointWithWeekday(time: string): string {
  const value = time.trim();
  if (!value) return '';
  const wd = weekdayLabel(value);
  return wd ? `${value}(${wd})` : value;
}

/** 总结节点起止时间(仅绝对时间 + 静态周几,跨天不改写)。 */
function nodeRangeStable(n: ViewNode): string {
  const { start, end } = nodeTimeRange(n);
  if (!start && !end) return '';
  if (start && end && start !== end) {
    return `${timePointWithWeekday(start)} - ${timePointWithWeekday(end)}`;
  }
  return timePointWithWeekday(start || end);
}

/**
 * 缓存友好版历史摘要渲染:不拼动态相对时间(「今天/昨天/3天前」),仅保留绝对时间与静态周几。
 * 同一条历史节点的内容一旦写入就永久不变,跨天不会击穿顶部历史摘要的 LLM Prompt Cache;
 * 相对时间距离由底部易变状态块的「日期参照」行兜底。
 */
export function renderHistoryNodesStable(nodes: ViewNode[]): string {
  return nodes
    .map(n => {
      if (n.kind === 'comp') {
        const range = nodeRangeStable(n);
        return range ? `【${range}】${n.text}` : n.text;
      }
      const t = nodeTime(n);
      if (!t) return n.text;
      const wd = weekdayLabel(nodeEventTime(n));
      return wd ? `【(${wd}) ${t}】${n.text}` : `【${t}】${n.text}`;
    })
    .join('\n\n');
}

/** 抽取时间字符串中的日期展示键(去掉具体时刻,保留同一天的自然日期部分供去重与对照)。 */
function dateKeyOfTime(timeStr: string): string {
  const s = timeStr.trim();
  if (!s) return '';
  // 公历数字日期:如 "2026/03/05 14:20" / "2026-3-5 傍晚" → "2026/03/05"
  const numFull = s.match(/^(\d{4,}[/.\-．。﹒]\d{1,2}[/.\-．。﹒]\d{1,2})/);
  if (numFull) return numFull[1];
  const numShort = s.match(/^(\d{1,2}[/.\-．。﹒]\d{1,2})(?=$|\s)/);
  if (numShort) return numShort[1];
  // 中文年月日 / 古风历法:如 "庆历三年八月初七 亥时" / "2026年9月10日 下午" → "庆历三年八月初七" / "2026年9月10日"
  const cn = s.match(/^(.*?\d*\s*(?:年\s*)?[^\s]{1,4}月(?:初?[一二三四五六七八九十廿卅\d]{1,3})[日号]?)/);
  if (cn) return cn[1].trim();
  // 兜底:去掉末尾常见钟点(HH:MM)或常见时段词
  return s.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?.*$/, '').trim();
}

/**
 * 为缓存兼容模式生成底部 D0 用的「历史日期距今对照」短表:
 *  - 顶部历史摘要(D9999)为了不破缓存只保留绝对日期,不写动态「昨天/3天前/2周前」;
 *  - 这里直接复用原版 relativeTimeLabel,把所有已注入历史摘要涉及的日期一次性算好放到易变 D0 底部,
 *    既 0 损耗顶部缓存,又让主模型无需心算日期减法、不会把多日前的往事错口说成「昨天」。
 *  - 覆盖范围:公历、古风、农历、架空同月等所有 relativeTimeLabel 支持的时间格式。
 */
export function buildHistoryRelativeTimeTable(nodes: ViewNode[], now: string): string {
  const refNow = now.trim();
  if (!nodes.length || !refNow) return '';

  // 按节点展示的日期去重(保持时间正序),每条只保留最简洁的「日期 → 距今」映射
  const seen = new Set<string>();
  const rows: string[] = [];

  const pushPoint = (rawTime: string) => {
    const t = rawTime.trim();
    if (!t) return;
    const rel = relativeTimeLabel(t, refNow);
    if (!rel) return;
    const key = dateKeyOfTime(t) || t;
    if (seen.has(key)) return;
    seen.add(key);
    const wd = weekdayLabel(t);
    const label = wd ? `${key}(${wd})` : key;
    rows.push(`- ${label} → ${rel}`);
  };

  for (const n of nodes) {
    if (n.kind === 'comp') {
      const { start, end } = nodeTimeRange(n);
      const relStart = start ? relativeTimeLabel(start, refNow) : '';
      const relEnd = end ? relativeTimeLabel(end, refNow) : '';
      if (start && end && start !== end && (relStart || relEnd)) {
        const kStart = dateKeyOfTime(start) || start;
        const kEnd = dateKeyOfTime(end) || end;
        if (kStart === kEnd) {
          pushPoint(end);
        } else {
          const rangeKey = `${kStart} - ${kEnd}`;
          if (!seen.has(rangeKey)) {
            seen.add(rangeKey);
            const relText = relStart && relEnd
              ? (relStart === relEnd ? relStart : `${relStart} 至 ${relEnd}`)
              : (relStart || relEnd);
            rows.push(`- ${rangeKey} → ${relText}`);
          }
        }
      } else {
        pushPoint(end || start);
      }
    } else {
      pushPoint(nodeEventTime(n));
    }
  }

  if (!rows.length) return '';
  return `历史摘要日期距今对照(提及往事时按此表述,切勿把多日前错称昨天):\n${rows.join('\n')}`;
}

/** 组合历史摘要注入文本;无启用摘要时返回空串(注入空串等于清除)。 */
export function buildHistoryInjectionText(): string {
  const chat = getContext()?.chat ?? null;

  // 从森林选「最高存活压缩层」节点(被收纳的不重复、窗口内全文叶子不注入)
  const sums = selectInjectionNodes(memory.summaries, chat);
  if (!sums.length) return '';
  // 缓存友好模式:去掉会随跨天整体改写前缀的动态相对时间,只保留绝对时间+静态周几;
  // 传统模式:维持带相对时间前缀的渲染(参照点 = 故事内最新时间)。
  const rendered = apiSettings.cacheFriendlyMode
    ? renderHistoryNodesStable(sums)
    : renderHistoryNodesWithRelative(sums, latestStoryTime(chat));
  // 首尾私密简报框定,避免主模型把摘要当成要复述/输出的模板
  return `${MEMORY_BRIEFING_NOTE}\n[历史剧情摘要]\n${rendered}\n${MEMORY_BRIEFING_END}`;
}

/**
 * 在场景树里定位「当前节点」:优先 AI 给的权威 locationPath,否则按 here 收紧模糊匹配。
 * 与场景页共用 apply.findCurrentSceneId(单一来源,杜绝页面/注入分叉),这里再把 id 解析回节点。
 * 找不到返回 null(退回纯字符串行为)。
 */
function findCurrentScene(scenes: MemScene[], here: string, locationPath?: string[]): MemScene | null {
  const id = findCurrentSceneId(scenes, here, locationPath);
  if (!id) return null;
  return scenes.find(s => s.id === id) ?? null;
}

/** 回溯祖先链(由粗到细,含当前节点本身)。 */
function sceneChain(scenes: MemScene[], node: MemScene | null): MemScene[] {
  if (!node) return [];
  const byId = new Map(scenes.map(s => [s.id, s]));
  const chain: MemScene[] = [];
  let cur: MemScene | undefined = node;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain;
}

/**
 * 渲染场景注入块(分三档省 token):
 *  - 当前地点 + 祖先链:逐级「名称(描述)」详细。
 *  - 其他去过的地点:仅列名称(完整路径名),帮 AI 复用既有命名、避免重复记录。
 * 无场景数据返回空串。
 */
function fmtSceneContext(scenes: MemScene[], here: string, locationPath?: string[]): string {
  if (!scenes.length) return '';
  const current = findCurrentScene(scenes, here, locationPath);
  const chain = sceneChain(scenes, current);
  const chainIds = new Set(chain.map(s => s.id));

  const lines: string[] = [];
  if (chain.length) {
    const detailed = chain
      .map(n => (oneLine(n.desc) ? `${n.name}(${oneLine(n.desc)})` : n.name))
      .join(' › ');
    lines.push(`当前所在(由大到小):${detailed}`);
  }
  // 其他地点:仅名称(用完整路径表达层级),排除已在祖先链里详述的
  const others = scenes
    .filter(s => !chainIds.has(s.id))
    .map(s => s.path.join(' › '));
  if (others.length) {
    lines.push(`其他已知地点(仅名称,勿重复记录):\n${others.map(o => `  - ${o}`).join('\n')}`);
  }
  return lines.join('\n');
}

/**
 * 单行化:把值里的换行/回车折叠成空格。
 * NPC 名册是「一个角色一行、字段用 ;/—— 拼接」的格式,值内含换行会把一条信息拆成多行、
 * 后续行丢掉「  - 」前缀,破坏注入结构、误导 AI。故所有内联字段渲染前都过此函数。
 * (UI 里字段可软换行显示,但注入必须压平——trim 只去首尾,拦不住中间换行。)
 */
function oneLine(s: string | undefined): string {
  return (s ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** 主角不参与 NPC 在场分档;已有字段始终完整注入。年龄按锚点+当前故事时间推算(now)。 */
function fmtProtagonistContext(protagonist: MemProtagonist, name: string, now: string): string {
  const fields: Array<[string, string | undefined]> = [
    ['性别', protagonist.gender],
    ['年龄', ageDisplay(protagonist.age, protagonist.ageTime, now)],
    ['身份', protagonist.identity],
    ['外貌', protagonist.appearance],
    ['着装', protagonist.outfit],
    ['状态', protagonist.condition],
  ];
  const lines = fields
    .filter(([, value]) => oneLine(value))
    .map(([label, value]) => `  - ${label}:${oneLine(value)}`);
  if (!lines.length) return '';
  return `${oneLine(name) || '主角'}:\n${lines.join('\n')}`;
}

/** 把 NPC 的「即时状态」(着装/状态/所在)拼成一段尾注;无则空串。供在场与主要角色组复用。 */
function npcStateTail(n: MemNpc, withPlace: boolean): string {
  const tail: string[] = [];
  if (oneLine(n.outfit)) tail.push(`着装:${oneLine(n.outfit)}`);
  if (oneLine(n.condition)) tail.push(`状态:${oneLine(n.condition)}`);
  if (withPlace) {
    if (n.follow) tail.push('随行');
    else if (oneLine(n.location)) tail.push(`在:${oneLine(n.location)}`);
  }
  return tail.length ? ` 〔${tail.join(';')}〕` : '';
}

/**
 * 关系的「称谓头」:取 relation 第一个逗号/分号/破折号前的部分(引导 AI 把称谓写在开头)。
 * 供不在场档用——「主角之兄」这种短称谓和性别同级重要(把亲哥写成陌生人与搞错性别同样致命),
 * 但整句态度描述在不在场档太贵,只留称谓。
 */
function relationHead(relation: string | undefined): string {
  const r = oneLine(relation);
  if (!r) return '';
  const head = r.split(/[,,;;、——]/)[0].trim();
  // 称谓应当很短;拿到一长句说明 AI 没按「称谓在前」写,整句注入反而贵 → 放弃
  return head.length <= 12 ? head : '';
}

/**
 * 渲染 NPC 名册注入块(分四档省 token):
 *  - **主要角色**(important):永远全量置顶,**突出即时状态面板**(着装/状态/所在),身份/性格/外貌从简。
 *  - 与其他角色的长期关系(ties)独立全局输出一次，不受以下在场分档影响。
 *  - 在场(随行 / 所在地=主角当前节点)→ 全量:名 + 性别 + 年龄 + 身份 + 关系 + 性格 + 外貌 + 即时状态。
 *  - **同区域**(抬头最多一级就与主角共处)→ 轻量:名 + 性别 + 年龄 + 身份 + 关系 + 性格 + 所在地。留个性格,免得 AI
 *    临时拉其出场时凭空 OOC;但砍掉外貌/即时状态这俩大头,人多时省得多。
 *  - 不在场(更上级祖先/更远旁支)→ 只发 名 + 性别 + 关系称谓 + 身份(title) + 已有好感档位(省略说明)。
 * **性别在所有档都发**(包括不在场),防 AI 搞错性别;关系的**称谓头**同理(把亲哥写成陌生人同级严重)。
 * 年龄按锚点+当前故事时间(now)推算后注入,时间跳跃自动长岁。无 NPC 返回空串。
 */
function fmtNpcContext(npcs: MemNpc[], scenes: MemScene[], here: string, locationPath: string[] | undefined, now: string): string {
  if (!npcs.length) return '';
  const main: MemNpc[] = [];
  const present: MemNpc[] = [];
  const nearby: MemNpc[] = [];
  const absent: MemNpc[] = [];
  for (const n of npcs) {
    if (n.important) { main.push(n); continue; } // 主要角色单列,不再进在场判定
    const p = classifyNpcPresence(n, scenes, here, locationPath); // 与 NPC 页共用同一权威判定
    if (p === 'present') present.push(n);
    else if (p === 'nearby') nearby.push(n);
    else absent.push(n);
  }
  const age = (n: MemNpc): string => oneLine(ageDisplay(n.age, n.ageTime, now));
  // 好感注入开关(设置页「注入设置」):关闭后名册照发,只不附带好感估计。
  // 摘要副 API 走 fmtNpcSummaryList,不受此开关影响——记录始终照常。
  const affinityOn = apiSettings.injection.npcAffinity;
  const aff = (n: MemNpc, partial = false, includeNote = true): string =>
    affinityOn ? fmtNpcAffinity(n, partial, includeNote) : '';

  const lines: string[] = [];
  if (npcs.some(n => aff(n))) lines.push(NPC_AFFINITY_BRIEFING);
  const ties = fmtNpcTiesContext(npcs);
  if (ties) lines.push(ties);
  if (main.length) {
    // 主要角色:状态面板优先。身份/关系留一句帮定位,外貌/性格从简(卡里通常已有),重点是即时状态。
    const detailed = main
      .map(n => {
        const inBracket = [oneLine(n.gender), age(n), oneLine(n.title)].filter(Boolean);
        const head = inBracket.length ? `${n.name}(${inBracket.join('·')})` : n.name;
        const rel = oneLine(n.relation) ? ` —— 与主角:${oneLine(n.relation)}` : '';
        const affinity = aff(n);
        return `  - ${head}${rel}${affinity ? ` 〔好感估计:${affinity}〕` : ''}${npcStateTail(n, true)}`;
      })
      .join('\n');
    lines.push(`主要角色(核心主演,需始终保持其当前状态连贯):\n${detailed}`);
  }
  if (present.length) {
    const detailed = present
      .map(n => {
        const parts = [n.name];
        const inBracket = [oneLine(n.gender), age(n), oneLine(n.title)].filter(Boolean);
        if (inBracket.length) parts.push(`(${inBracket.join('·')})`);
        const profile: string[] = [];
        if (oneLine(n.relation)) profile.push(`与主角:${oneLine(n.relation)}`);
        const affinity = aff(n);
        if (affinity) profile.push(`好感估计:${affinity}`);
        if (oneLine(n.personality)) profile.push(`性格:${oneLine(n.personality)}`);
        if (oneLine(n.desc)) profile.push(oneLine(n.desc));
        const profileStr = profile.length ? ` —— ${profile.join(';')}` : '';
        const place = n.follow ? ' [随行]' : '';
        return `  - ${parts.join('')}${place}${profileStr}${npcStateTail(n, false)}`;
      })
      .join('\n');
    lines.push(`在场角色:\n${detailed}`);
  }
  if (nearby.length) {
    // 同区域:名 + 性别 + 年龄 + 身份 + 关系 + 性格 + 所在地;砍掉外貌/人际/即时状态。留性格以稳住临时出场时的人设。
    const brief = nearby
      .map(n => {
        const inBracket = [oneLine(n.gender), age(n), oneLine(n.title)].filter(Boolean);
        const bracket = inBracket.length ? `(${inBracket.join('·')})` : '';
        const profile: string[] = [];
        if (oneLine(n.relation)) profile.push(`与主角:${oneLine(n.relation)}`);
        const affinity = aff(n);
        if (affinity) profile.push(`好感估计:${affinity}`);
        if (oneLine(n.personality)) profile.push(`性格:${oneLine(n.personality)}`);
        const pers = profile.length ? ` —— ${profile.join(';')}` : '';
        const place = oneLine(n.location) ? ` [在:${oneLine(n.location)}]` : '';
        return `  - ${n.name}${bracket}${pers}${place}`;
      })
      .join('\n');
    lines.push(`同区域角色(在附近但未必照面;需要时可让其自然登场,勿凭空改设定):\n${brief}`);
  }
  if (absent.length) {
    // 不在场:仅名 + 性别 + 关系称谓 + 身份 + 好感档位,按所在地括注;无外貌/性格/状态
    const brief = absent
      .map(n => {
        const inBracket = [oneLine(n.gender), relationHead(n.relation), oneLine(n.title)].filter(Boolean);
        const bracket = inBracket.length ? `(${inBracket.join('·')})` : '';
        const loc = oneLine(n.location);
        const affinity = aff(n, false, false);
        return `  - ${n.name}${bracket}${loc ? ` [在:${loc}]` : ''}${affinity ? ` 〔好感估计:${affinity}〕` : ''}`;
      })
      .join('\n');
    lines.push(`其他已知角色(不在当前场景,简要名册):\n${brief}`);
  }
  return lines.join('\n');
}

/**
 * 渲染指定地点视角下的物品上下文。
 * 正常状态注入与「前往地点」草稿共用这一入口，确保寄存物品的可达判定不会分叉。
 */
function fmtItemContext(items: MemItem[], scenes: MemScene[], here: string, locationPath?: string[]): string[] {
  const current = findCurrentScene(scenes, here, locationPath);
  const sceneIndex = buildSceneLocationIndex(scenes);
  const reachable: MemItem[] = [];
  const elsewhere: MemItem[] = [];

  for (const item of items) {
    if (item.carried !== false || itemReachableAtScene(scenes, item.location, current, here, sceneIndex)) {
      reachable.push(item);
    } else {
      elsewhere.push(item);
    }
  }

  const blocks = [
    `物品清单:\n${fmtItems(reachable.map(i => ({ name: i.name, qty: i.qty, desc: i.desc, carried: i.carried, location: i.location })))}`,
  ];
  if (elsewhere.length) {
    const brief = elsewhere
      .map(i => `  - ${i.name}${typeof i.qty === 'number' ? ` ×${i.qty}` : ''}(存:${oneLine(i.location) || '某处'})`)
      .join('\n');
    blocks.push(`他处寄存物品(回到对应地点才有完整信息):\n${brief}`);
  }
  return blocks;
}

/**
 * 为场景页的「前往」操作生成可编辑的用户草稿。
 * 只临时把目标节点当作当前地点来计算场景、物品和 NPC 上下文，不修改 memory.state。
 */
export function buildTravelDraft(target: MemScene): string {
  const here = target.name;
  const locationPath = target.path;
  const destination = target.path.join(' › ');
  const blocks: string[] = [];

  const sceneBlock = fmtSceneContext(memory.scenes, here, locationPath);
  if (sceneBlock) blocks.push(`地点记忆:\n${sceneBlock}`);
  blocks.push(...fmtItemContext(memory.items, memory.scenes, here, locationPath));

  const npcBlock = fmtNpcContext(memory.npcs, memory.scenes, here, locationPath, memory.state.time);
  if (npcBlock) blocks.push(`NPC名册:\n${npcBlock}`);

  return [
    `前往「${destination}」，请从抵达后继续剧情。`,
    `以下是抵达该地点后的相关记忆，请保持设定一致:\n${blocks.join('\n')}`,
  ].join('\n\n');
}

/** 组合当前结构化状态注入文本;无有意义状态时返回空串。 */
export function buildStateInjectionText(): string {
  // 仅摘要模式保留内部状态供副 API、页面和公开查询使用,主模型只接收剧情摘要。
  if (apiSettings.summaryOnlyMode) return '';

  // 注入设置(设置页「注入设置」区):只影响这里发给主模型的内容;
  // 副 API 摘要走 prompts.ts 自己的状态渲染,始终见全量、照常记录,不受这些开关影响。
  // 依赖:NPC 在场分档 / 物品可达判定都走场景树 → 场景不注入时 NPC/物品随之不注入。
  const inj = apiSettings.injection;
  const scenesOn = inj.scenes;
  const npcsOn = inj.npcs && scenesOn;
  const itemsOn = inj.items && scenesOn;

  const chat = getContext()?.chat ?? null;
  const cacheFriendly = apiSettings.cacheFriendlyMode;

  const st: string[] = [];
  // 缓存友好模式下状态块固定沉底 D0(位于最新 AI 正文之后):若最新 AI 尚未完成摘要,
  // 明确声明本快照结算至上一轮结束,防主模型把旧快照覆盖掉紧邻最新正文的新进展。
  if (cacheFriendly && isLatestAiUnsummarized(chat)) {
    const asOf = memory.state.time ? `（截至 ${memory.state.time}）` : '';
    st.push(`快照时点说明:以下状态结算至上一轮已摘要剧情${asOf};紧邻上方的最新正文若已有新时间、地点、物品或状态变化,以最新正文为准。`);
  }
  if (memory.state.time) {
    // 周几只在标准公历带年份时有(weekdayLabel 自带门槛),古风/架空时间不标
    const wd = weekdayLabel(memory.state.time);
    st.push(`当前时间:${memory.state.time}${wd ? ` (${wd})` : ''}`);
  }
  // 缓存友好模式下顶部历史摘要不再带动态相对时间:
  //  1. 先附一行今/昨/前天公历锚点(覆盖窗口内最近几楼的正文日期);
  //  2. 再附顶部已注入历史摘要的精确「日期 → 距今」对照表(覆盖数天/数周/数月前及古风历法),
  //     0 损耗顶部缓存,同时彻底杜绝模型懒得心算日期减法而把旧事统称「昨天」。
  if (cacheFriendly) {
    const anchorNow = latestStoryTime(chat) || memory.state.time;
    const anchor = buildDateAnchorLine(anchorNow);
    if (anchor) st.push(anchor);
    const historyNodes = selectInjectionNodes(memory.summaries, chat);
    const relTable = buildHistoryRelativeTimeTable(historyNodes, anchorNow);
    if (relTable) st.push(relTable);
  }
  if (memory.state.location) st.push(`当前地点:${oneLine(memory.state.location)}`);

  // 互动局势卡:衔接当下场面。tension/将发生仅作隐性氛围约束,明确告知勿点破——防过度提及。
  const focus = memory.state.sceneFocus;
  if (inj.sceneFocus && focus) {
    const bits: string[] = [`局面:${oneLine(focus.situation)}`];
    const who = focus.participants.map(oneLine).filter(Boolean).join('、');
    if (who) bits.push(`在场:${who}`);
    if (focus.currentFocus) bits.push(`当前焦点:${oneLine(focus.currentFocus)}`);
    if (focus.tension) bits.push(`互动张力:${oneLine(focus.tension)}(隐性氛围约束:自然体现即可,不要点破或反复提及)`);
    if (focus.pendingBeat) bits.push(`即将发生:${oneLine(focus.pendingBeat)}(自然过渡即可,勿生硬推进)`);
    st.push(`[当前互动局势]\n${bits.join('\n')}`);
  }

  // 生活小档案:置顶常驻 + 关键词触发的时效/沉降层。「记住 ≠ 每回合必提」——没命中就不出现。
  // 记录始终开启(无开关);这里 injection.lifeDetails 只管「注入」。
  if (inj.lifeDetails && memory.lifeDetails.length) {
    const picked = selectLifeDetailsForInjection(memory.lifeDetails, recentContextText(), memory.state.time, calculateRelativeDays);
    if (picked.length) {
      const lines = picked.map(d => `- ${oneLine(fmtLifeDetail(d, getContext()?.name1?.trim() || '主角'))}`);
      st.push(`[生活小档案·按人物]\n${lines.join('\n')}\n(每条仅属于姓名标明的人,不可混用给主角或其他角色;仅在与当前对话自然相关时参考,不要逐条复述或刻意提及,用不上就忽略。档案存在不代表其他角色已知这些细节,仍遵守剧情视角)`);
    }
  }

  // 主角状态自包含,不依赖场景树,独立开关。
  if (inj.protagonist) {
    const protagonistBlock = fmtProtagonistContext(memory.protagonist, getContext()?.name1 ?? '', memory.state.time);
    if (protagonistBlock) st.push(`[主角当前状态]\n${protagonistBlock}`);
  }

  const here = memory.state.location || '';
  const locPath = memory.state.locationPath;
  // 场景树:当前地点 + 祖先链(详细) + 其他地点(仅名称)。祖先链同时用于物品/NPC 可达判定。
  if (scenesOn) {
    const sceneBlock = fmtSceneContext(memory.scenes, here, locPath);
    if (sceneBlock) st.push(`地点记忆:\n${sceneBlock}`);
  }

  // 物品分两组省 token:可达(随身 / 存放地落在当前地点或其祖先链)发全量(名+量+描述);
  // 他处寄存的只发名+数量(砍掉描述这个大头),既省 token 又不至于让主模型以为东西没了。
  if (itemsOn) {
    st.push(...fmtItemContext(memory.items, memory.scenes, here, locPath));
    // 缓存友好模式不再向历史正文回写 <bbs_items> 旁注(避免篡改历史前缀击穿缓存),
    // 改为在底部易变状态块汇总近期已结算物品变动,避免主模型重复结算。
    if (cacheFriendly && memory.itemLog.length) {
      st.push(`近期已结算物品变动(已计入上方清单,勿重复增减):\n${fmtItemLog(memory.itemLog)}`);
    }
  }

  // NPC 名册四档:在场发全量;同区域发名+身份+性格+所在地;不在场只发名+身份。NPC 越多省得越多。
  if (npcsOn) {
    const npcBlock = fmtNpcContext(memory.npcs, memory.scenes, here, locPath, memory.state.time);
    if (npcBlock) st.push(`NPC名册:\n${npcBlock}`);
  }

  // 了解清单:主要角色 + 在场角色,不依赖场景开关;没记录的也列出,「没记=不知道」才对其生效。
  // 例外:此开关同时管副 API 记录(关了就不记),不同于上面那些只管注入的开关。
  let knowledgeBlock = '';
  if (inj.knowledge) {
    const names = [
      ...memory.npcs.filter(n => n.important),
      ...memory.npcs.filter(n => !n.important && classifyNpcPresence(n, memory.scenes, here, locPath) === 'present'),
    ].map(n => n.name);
    knowledgeBlock = fmtKnowledgeInjection(memory.knowledge, names, getContext()?.name1?.trim() || '主角');
    if (knowledgeBlock) st.push(knowledgeBlock);
  }

  const openPlans = memory.plans
    .filter(p => p.status === 'open')
    .map(p => ({ kind: p.kind, content: p.content, createdTime: p.createdTime, targetTime: p.targetTime }));
  st.push(`未了结的计划/悬念:\n${fmtPlans(openPlans)}`);

  // 近期已完成的计划/悬念:防 AI 把刚了结的当未完成又去推进。与副API摘要同口径,只差截止点
  // (这里用全量 memory.plans;副API用 deriveMemory(chat, beforeIndex).plans)。
  const recentResolved = selectRecentResolvedPlans(memory.plans, apiSettings.recentResolvedPlansCount);
  if (recentResolved.length) st.push(`近期已了结(已结案,含了结方式/原因;勿当未完成再推进/重复记录):\n${fmtResolvedPlans(recentResolved)}`);

  // 自定义变量:发当前状态 + 各字段「含义」给主模型(帮它理解并保持数值/设定连贯),明确框定为只读。
  // ⚠️ 绝不注入「变化规则」(rule)——那是给副API摘要用的「如何增删改」指令(含 set/assign 命令语法);
  //    主模型看到「何时怎么变」会误以为该在正文里输出/复述变量或命令。含义只描述「是什么」,给主模型安全。
  const varMeaning = (['global', 'char', 'chat'] as const)
    .map(t => memory.varTemplates[t].meaning.trim())
    .filter(Boolean)
    .join('\n\n');
  const hasVarState = Object.keys(memory.vars).length > 0;
  if (hasVarState) {
    let block = `自定义变量(当前状态,只读参考——严禁在正文里复述、罗列或输出这些变量/命令):\n${renderVarsState(memory.vars)}`;
    if (varMeaning) block += `\n变量含义(仅帮你理解上面的值,不要输出):\n${varMeaning}`;
    if (cacheFriendly) {
      const recentVarLogs = fmtRecentVarLogs(chat);
      if (recentVarLogs) block += `\n近期已结算变量变动(已计入上方状态,勿重复修改):\n${recentVarLogs}`;
    }
    st.push(block);
  }

  // 状态块在有任何有意义内容时才注入(物品/计划即使空也会有「(无)」占位,
  // 但只要存在摘要或时间/地点就值得带上整块)
  const hasProtagonist = inj.protagonist && Object.values(memory.protagonist).some(value => !!oneLine(value));
  const hasState = memory.state.time || memory.state.location || (inj.sceneFocus && memory.state.sceneFocus) || hasProtagonist || (itemsOn && memory.items.length) || (scenesOn && memory.scenes.length) || (npcsOn && memory.npcs.length) || openPlans.length || hasVarState || (inj.lifeDetails && memory.lifeDetails.length) || !!knowledgeBlock;
  if (!hasState) return '';
  // 首尾私密简报框定,避免主模型把状态快照当成要复述/输出的模板(正文后跟吐一份状态)
  return `${MEMORY_BRIEFING_NOTE}\n[当前状态]\n${st.join('\n')}\n${MEMORY_BRIEFING_END}`;
}

/**
 * 组合注入文本:已启用的历史摘要 + 当前结构化状态(时间/地点/物品/未了结计划)。
 * 保留给调试/兼容调用;实际注入由 refreshInjection 拆成两个 ST 槽位。
 */
export function buildInjectionText(): string {
  return [buildHistoryInjectionText(), buildStateInjectionText()].filter(Boolean).join('\n\n').trim();
}

/** 按 ST 自身 tokenizer 不可用时的兜底口径估算文本 token 数。 */
function estimateTextTokens(blocks: string[]): number {
  const bytes = blocks.filter(Boolean).reduce((sum, text) => sum + new TextEncoder().encode(text).length, 0);
  return Math.ceil(bytes / 3.35);
}

/**
 * 解析当前模式下的时间标签两段注入文本:
 *  - 缓存友好模式:大段静态规则上移到顶部(D10000,位于历史摘要前,100% 吃前缀缓存),D0 只留一行极短提醒。
 *  - 传统模式:顶部静态槽置空,完整规则仍在 D0。
 */
function resolveTimeTagSlots(): { topStatic: string; bottomReminder: string } {
  if (!apiSettings.autoSummaryEnabled) return { topStatic: '', bottomReminder: '' };
  if (apiSettings.cacheFriendlyMode) {
    return {
      topStatic: timeTagPrompt(),
      bottomReminder: TIME_TAG_SHORT_REMINDER,
    };
  }
  return {
    topStatic: '',
    bottomReminder: timeTagPrompt(),
  };
}

/**
 * 估算当前实际会注入主对话的 token 数,拆成摘要与其他两类。
 * “其他”包含当前结构化状态与时间标签提示词。
 * 这里只用于给用户一个直观量级,不请求后端,也不计聊天模板包装带来的少量额外 token。
 */
export function estimateInjectionTokenBreakdown(): { summary: number; other: number } {
  if (!engineActiveHere()) return { summary: 0, other: 0 };
  const tt = resolveTimeTagSlots();

  return {
    summary: estimateTextTokens([buildHistoryInjectionText()]),
    other: estimateTextTokens([
      buildStateInjectionText(),
      tt.topStatic,
      tt.bottomReminder,
    ]),
  };
}

/** 把当前记忆刷新到 ST 的扩展提示槽。ST 未就绪/旧版无此 API 时静默跳过。 */
export function refreshInjection(): void {
  // 引擎在此聊天不生效(总开关关 / 当前角色被排除):清掉已注入的槽。
  // 用 clearInjection 而非直接 return —— 切到被排除角色时必须抹掉上个聊天残留的注入。
  if (!engineActiveHere()) {
    clearInjection();
    return;
  }
  const ctx = getContext();
  const fn = ctx?.setExtensionPrompt;
  if (typeof fn !== 'function') return;
  const stateDepth = resolveStateInjectionDepth(ctx?.chat ?? null);
  const tt = resolveTimeTagSlots();
  fn(LEGACY_INJECT_KEY, '', IN_CHAT, STATE_INJECT_DEPTH_BEFORE_LATEST_AI, false, ROLE_SYSTEM, null);
  fn(STATIC_RULES_INJECT_KEY, tt.topStatic, IN_CHAT, STATIC_RULES_INJECT_DEPTH, false, ROLE_SYSTEM, null);
  fn(HISTORY_INJECT_KEY, buildHistoryInjectionText(), IN_CHAT, HISTORY_INJECT_DEPTH, false, ROLE_SYSTEM, null);
  fn(STATE_INJECT_KEY, buildStateInjectionText(), IN_CHAT, stateDepth, false, ROLE_SYSTEM, null);
  // 时间标签槽(D0):传统模式发完整规则,缓存友好模式只发极短提醒,关闭自动摘要时注入空串
  fn(TIMETAG_INJECT_KEY, tt.bottomReminder, IN_CHAT, TIMETAG_INJECT_DEPTH, false, ROLE_SYSTEM, null);
}

/** 清除注入(注入空串)。切到无记忆的聊天时由 refreshInjection 自动完成,此处供显式调用。 */
export function clearInjection(): void {
  const ctx = getContext();
  const stateDepth = resolveStateInjectionDepth(ctx?.chat ?? null);
  ctx?.setExtensionPrompt?.(LEGACY_INJECT_KEY, '', IN_CHAT, STATE_INJECT_DEPTH_BEFORE_LATEST_AI, false, ROLE_SYSTEM, null);
  ctx?.setExtensionPrompt?.(STATIC_RULES_INJECT_KEY, '', IN_CHAT, STATIC_RULES_INJECT_DEPTH, false, ROLE_SYSTEM, null);
  ctx?.setExtensionPrompt?.(HISTORY_INJECT_KEY, '', IN_CHAT, HISTORY_INJECT_DEPTH, false, ROLE_SYSTEM, null);
  ctx?.setExtensionPrompt?.(STATE_INJECT_KEY, '', IN_CHAT, stateDepth, false, ROLE_SYSTEM, null);
  ctx?.setExtensionPrompt?.(TIMETAG_INJECT_KEY, '', IN_CHAT, TIMETAG_INJECT_DEPTH, false, ROLE_SYSTEM, null);
}
