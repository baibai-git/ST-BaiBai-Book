/**
 * 主对话 Prompt 前缀缓存命中率诊断器。
 *
 * 监听 ST 的 CHAT_COMPLETION_PROMPT_READY 事件(仅在真实生成 dryRun=false 时采样),
 * 把每次发往主 LLM 的最终 messages 序列化后与上一轮做「最长公共前缀(LCP)」对比,
 * 输出:
 *  - 共享前缀字符数 / 总字符数 / 估算前缀缓存命中率(%)
 *  - 首次分叉发生在哪条消息(role + index)以及新旧前 80 字预览
 *  - 方便在浏览器控制台与设置页直接观察「蓄水期连续高命中 vs 切窗瞬间重置」的实际效果。
 *
 * 纯只读旁观,不修改 eventData.chat,异常静默忽略,零副作用。
 */

import { reactive } from 'vue';
import { apiSettings } from '@/api/settings';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { scanCurrentCacheInterferences, type CacheInterferenceItem } from './cacheAudit';

export interface PromptCacheSample {
  /** 本轮采样时间戳 */
  at: number;
  /** 本轮最终 messages 条数 */
  messageCount: number;
  /** 本轮总字符数 */
  totalChars: number;
  /** 与上一轮共享的前缀字符数(首轮为 0) */
  sharedPrefixChars: number;
  /** 估算前缀缓存命中率(0~100,首轮为 null) */
  hitRatePercent: number | null;
  /** 首次分叉的消息索引(-1 = 与上轮完全一致或首轮) */
  firstDiffMsgIndex: number;
  /** 首次分叉的消息角色 */
  firstDiffRole: string;
  /** 首次分叉处在本条消息内的字符偏移 */
  firstDiffOffset: number;
  /** 首次分叉消息的头部预览(方便识别属于世界书/角色卡/预设/历史摘要/哪条聊天楼) */
  firstDiffMsgHead: string;
  /** 分叉处本轮片段预览 */
  firstDiffSnippet: string;
  /** 分叉处上轮片段预览 */
  prevDiffSnippet: string;
  /** 本轮各消息结构摘要(索引、role、字符数、前 36 字预览),供手机端排查全貌 */
  messageSummary: Array<{ index: number; role: string; chars: number; head: string; matched: boolean }>;
  /** 距上一轮采样耗时(毫秒;超过 5 分钟可能已触发服务端缓存 TTL 过期) */
  gapMs: number | null;
}

export const promptCacheDiag = reactive<{
  bound: boolean;
  sampleCount: number;
  lastSample: PromptCacheSample | null;
  history: PromptCacheSample[];
  /** 当前扫描到的缓存干扰项(高/中/低危) */
  interferences: CacheInterferenceItem[];
  /** 上次扫描时间戳 */
  lastAuditAt: number;
}>({
  bound: false,
  sampleCount: 0,
  lastSample: null,
  history: [],
  interferences: [],
  lastAuditAt: 0,
});

interface RawChatMessage {
  role?: unknown;
  name?: unknown;
  content?: unknown;
}

const MAX_HISTORY = 12;
let prevMessages: Array<{ role: string; text: string }> | null = null;
let prevChatId: string | undefined;
let prevSampleAt = 0;
/** 记录本次会话里已经 toast 提醒过的干扰指纹(高危项集合),避免每轮重复弹窗轰炸 */
let lastToastedFingerprint = '';

/** 立刻重新巡检当前环境(正则 / 酒馆助手脚本 / 预设条目)中的缓存干扰项。 */
export function refreshCacheAudit(sample?: PromptCacheSample | null): CacheInterferenceItem[] {
  const s = sample ?? promptCacheDiag.lastSample;
  const diffCtx = s && s.hitRatePercent !== null
    ? {
        prevSnippet: s.prevDiffSnippet,
        currSnippet: s.firstDiffSnippet,
        diffRole: s.firstDiffRole,
        diffMsgHead: s.firstDiffMsgHead,
      }
    : undefined;
  const list = scanCurrentCacheInterferences(diffCtx);
  promptCacheDiag.interferences = list;
  promptCacheDiag.lastAuditAt = Date.now();
  return list;
}

/** 仅在高危项集合变化、且本轮实测命中率偏低(< 65%)或直接抓到实证时弹一次温和提示。 */
function maybeToastCacheInterference(sample: PromptCacheSample, list: CacheInterferenceItem[]): void {
  if (!apiSettings.cacheFriendlyMode) return;
  const highItems = list.filter(x => x.severity === 'high');
  if (!highItems.length) {
    lastToastedFingerprint = '';
    return;
  }
  const hasDirectEvidence = highItems.some(x => Boolean(x.evidence));
  const lowHit = sample.hitRatePercent !== null && sample.hitRatePercent < 65;
  if (!hasDirectEvidence && !lowHit) return;

  const fp = highItems.map(x => x.id).sort().join('|');
  if (fp === lastToastedFingerprint) return;
  lastToastedFingerprint = fp;

  const previewNames = highItems.slice(0, 2).map(x => `「${x.name}」`).join('、');
  const more = highItems.length > 2 ? ` 等 ${highItems.length} 项` : '';
  const hitText = sample.hitRatePercent !== null ? `（当前前缀命中 ${sample.hitRatePercent}%）` : '';
  toast(
    `检测到 ${previewNames}${more} 正在破坏主对话缓存${hitText}，可在「柏宝书 → 设置 → 缓存设置」查看关闭建议`,
    'warning',
  );
}

/** 将单条消息的 content(纯文本或多模态数组)规范化为用于前缀对比的稳定字符串。 */
function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === 'string') return obj.text;
          try { return JSON.stringify(obj); } catch { return ''; }
        }
        return '';
      })
      .join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/** 将一条消息转为可对比条目(含 role/name 头,确保 role 变更也会被视作分叉)。 */
function normalizePromptMessages(raw: unknown[]): Array<{ role: string; text: string }> {
  const out: Array<{ role: string; text: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const m = item as RawChatMessage;
    const role = typeof m.role === 'string' ? m.role : 'unknown';
    const name = typeof m.name === 'string' && m.name ? `:${m.name}` : '';
    const body = stringifyContent(m.content);
    out.push({ role: `${role}${name}`, text: `[${role}${name}]\n${body}\n` });
  }
  return out;
}

function snippetAt(text: string, offset: number): string {
  const start = Math.max(0, offset - 12);
  const raw = text.slice(start, start + 80).replace(/\s+/g, ' ').trim();
  return raw.length > 72 ? `${raw.slice(0, 72)}…` : raw;
}

function headOfMessage(text: string): string {
  // 去掉规范化包装的 "[role]\n" 前缀再取开头
  const nl = text.indexOf('\n');
  const body = nl >= 0 ? text.slice(nl + 1) : text;
  const clean = body.replace(/\s+/g, ' ').trim();
  return clean.length > 44 ? `${clean.slice(0, 44)}…` : clean;
}

/** 对比前后两轮消息序列的最长公共前缀(纯函数,导出供单测验证)。 */
export function comparePromptPrefix(
  prev: Array<{ role: string; text: string }> | null,
  curr: Array<{ role: string; text: string }>,
  now = Date.now(),
  prevAt = 0,
): PromptCacheSample {
  const totalChars = curr.reduce((s, m) => s + m.text.length, 0);
  if (!prev || prev.length === 0) {
    return {
      at: now,
      messageCount: curr.length,
      totalChars,
      sharedPrefixChars: 0,
      hitRatePercent: null,
      firstDiffMsgIndex: -1,
      firstDiffRole: '',
      firstDiffOffset: 0,
      firstDiffMsgHead: '',
      firstDiffSnippet: '',
      prevDiffSnippet: '',
      messageSummary: curr.map((m, index) => ({
        index,
        role: m.role,
        chars: m.text.length,
        head: headOfMessage(m.text),
        matched: false,
      })),
      gapMs: null,
    };
  }

  let shared = 0;
  let diffMsgIndex = -1;
  let diffRole = '';
  let diffOffset = 0;
  let diffMsgHead = '';
  let currSnippet = '';
  let prevSnippet = '';

  const minLen = Math.min(prev.length, curr.length);
  for (let i = 0; i < minLen; i++) {
    const a = prev[i].text;
    const b = curr[i].text;
    if (a === b) {
      shared += b.length;
      continue;
    }
    // 角色不同(system vs user)即算整条不共享,不再算 '[' 这种角色头公共字符
    if (prev[i].role !== curr[i].role) {
      diffMsgIndex = i;
      diffRole = curr[i].role;
      diffOffset = 0;
      diffMsgHead = headOfMessage(b);
      currSnippet = snippetAt(b, 0);
      prevSnippet = snippetAt(a, 0);
      break;
    }
    // 同角色消息:找到第一处字符分叉点
    let k = 0;
    const lim = Math.min(a.length, b.length);
    while (k < lim && a.charCodeAt(k) === b.charCodeAt(k)) k++;
    shared += k;
    diffMsgIndex = i;
    diffRole = curr[i].role;
    diffOffset = k;
    diffMsgHead = headOfMessage(b);
    currSnippet = snippetAt(b, k);
    prevSnippet = snippetAt(a, k);
    break;
  }

  // 所有重合条完全一致但长度变了(正常 append-only:新追加在末尾)
  if (diffMsgIndex === -1 && prev.length !== curr.length) {
    diffMsgIndex = minLen;
    if (curr.length > prev.length) {
      diffRole = curr[minLen].role;
      diffMsgHead = headOfMessage(curr[minLen].text);
      currSnippet = snippetAt(curr[minLen].text, 0);
      prevSnippet = '(上轮此处已结束 · 纯追加)';
    } else {
      diffRole = prev[minLen].role;
      diffMsgHead = headOfMessage(prev[minLen].text);
      currSnippet = '(本轮更短 · 已截断)';
      prevSnippet = snippetAt(prev[minLen].text, 0);
    }
  }

  const matchedBefore = diffMsgIndex === -1 ? curr.length : diffMsgIndex;
  const hitRatePercent = totalChars > 0 ? Math.round((shared / totalChars) * 1000) / 10 : 0;
  return {
    at: now,
    messageCount: curr.length,
    totalChars,
    sharedPrefixChars: shared,
    hitRatePercent,
    firstDiffMsgIndex: diffMsgIndex,
    firstDiffRole: diffRole,
    firstDiffOffset: diffOffset,
    firstDiffMsgHead: diffMsgHead,
    firstDiffSnippet: currSnippet,
    prevDiffSnippet: prevSnippet,
    messageSummary: curr.map((m, index) => ({
      index,
      role: m.role,
      chars: m.text.length,
      head: headOfMessage(m.text),
      matched: index < matchedBefore,
    })),
    gapMs: prevAt > 0 ? Math.max(0, now - prevAt) : null,
  };
}

/** 格式化最近一次诊断详情为可复制的纯文本报告(方便手机端一键复制排查)。 */
export function formatPromptCacheDiagReport(): string {
  const s = promptCacheDiag.lastSample;
  if (!s) return '暂无采样记录';
  const lines: string[] = [
    `【柏宝书·主对话前缀缓存诊断】第 ${promptCacheDiag.sampleCount} 轮`,
    `消息数: ${s.messageCount} | 总字符: ${s.totalChars} | 距上轮: ${s.gapMs === null ? '-' : `${Math.round(s.gapMs / 1000)}s`}`,
  ];
  if (s.hitRatePercent !== null) {
    lines.push(`估算前缀命中: ${s.hitRatePercent}% (${s.sharedPrefixChars}/${s.totalChars} 字符)`);
    lines.push(`首次分叉: msg#${s.firstDiffMsgIndex} (${s.firstDiffRole}) @偏移${s.firstDiffOffset}`);
    if (s.firstDiffMsgHead) lines.push(`分叉消息开头: ${s.firstDiffMsgHead}`);
    lines.push(`上轮此处: ${s.prevDiffSnippet}`);
    lines.push(`本轮此处: ${s.firstDiffSnippet}`);
  } else {
    lines.push('状态: 首轮基线(再发一轮即可比对)');
  }
  if (promptCacheDiag.interferences.length) {
    lines.push('--- 检测到的缓存干扰项 ---');
    for (const item of promptCacheDiag.interferences) {
      const lv = item.severity === 'high' ? '高危' : item.severity === 'medium' ? '中危' : '低危';
      lines.push(`[${lv}] (${item.scope}) ${item.name}: ${item.evidence || item.reason}`);
    }
  }
  lines.push('--- 消息序列 ---');
  for (const m of s.messageSummary) {
    const mark = m.matched ? '✓' : (m.index === s.firstDiffMsgIndex ? '✗' : '·');
    lines.push(`${mark} #${m.index} [${m.role}] (${m.chars}字) ${m.head}`);
  }
  return lines.join('\n');
}

/** 重置诊断采样基线(切换聊天或手动清空)。 */
export function resetPromptCacheDiag(): void {
  prevMessages = null;
  prevSampleAt = 0;
  promptCacheDiag.sampleCount = 0;
  promptCacheDiag.lastSample = null;
  promptCacheDiag.history = [];
}

/**
 * 绑定 ST 的 GENERATE_AFTER_DATA 事件,仅采集主对话真实生成(dryRun=false)的前缀稳定性。
 *
 * 为什么不用 CHAT_COMPLETION_PROMPT_READY:
 *  - generateRaw(副 API 跟随主 API)与酒馆助手 preset 请求也会触发 CHAT_COMPLETION_PROMPT_READY,
 *    若监听它会导致「主对话」和「副 API 摘要」交替覆盖 prevMessages,对比结果全乱;
 *  - GENERATE_AFTER_DATA 只在主对话真实发送前触发(见 ST script.js:5522,以及 client.ts:512 同款判定),
 *    且 data.prompt 就是最终发给 Chat Completion 的 messages 数组。
 *
 * 若同时存在第三方脚本在 CHAT_COMPLETION_SETTINGS_READY 改动 messages,额外做一次跳过带 BBS_REQ/WI
 * 标记的预设请求检查,确保永远只比对「上一轮主对话 vs 本轮主对话」。幂等。
 */
export function bindPromptCacheDiag(): void {
  if (promptCacheDiag.bound) return;
  const ctx = getContext();
  const es = ctx?.eventSource;
  const et = ctx?.eventTypes as Record<string, string> | undefined;
  if (!es || !et) return;

  const afterDataEvent = et.GENERATE_AFTER_DATA;
  if (!afterDataEvent) return;

  promptCacheDiag.bound = true;

  if (et.CHAT_CHANGED) {
    es.on(et.CHAT_CHANGED, () => {
      prevChatId = getContext()?.chatId;
      resetPromptCacheDiag();
      refreshCacheAudit(null);
    });
  }

  // 启动时静默预扫一次,让用户一进设置页就能直接看到当前预设/正则/脚本的缓存隐患
  refreshCacheAudit(null);

  es.on(afterDataEvent, (generateData?: { prompt?: unknown }, dryRun?: boolean) => {
    try {
      if (dryRun || !generateData || !Array.isArray(generateData.prompt)) return;
      const rawList = generateData.prompt;
      // 跳过插件自身的预设模式摘要请求(带 BBS_REQ / BBS_WI 标记)
      const isInternalPreset = rawList.some(item => {
        const text = stringifyContent((item as RawChatMessage | null)?.content);
        return text.includes('[BBS_REQ:') || text.includes('[BBS_WI:');
      });
      if (isInternalPreset) return;

      const chatId = getContext()?.chatId;
      if (chatId !== prevChatId) {
        prevChatId = chatId;
        resetPromptCacheDiag();
      }
      const curr = normalizePromptMessages(rawList);
      const now = Date.now();
      const sample = comparePromptPrefix(prevMessages, curr, now, prevSampleAt);
      prevMessages = curr;
      prevSampleAt = now;

      promptCacheDiag.sampleCount += 1;
      promptCacheDiag.lastSample = sample;
      promptCacheDiag.history = [...promptCacheDiag.history.slice(-(MAX_HISTORY - 1)), sample];

      // 每次采样后做一次轻量巡检并把本轮分叉与脚本/正则/预设做归因;若命中高危干扰则温和提醒一次
      const auditList = refreshCacheAudit(sample);
      if (sample.hitRatePercent !== null) {
        maybeToastCacheInterference(sample, auditList);
        console.log(
          `[柏宝书·缓存诊断] 第 ${promptCacheDiag.sampleCount} 轮 | 估算前缀命中 ${sample.hitRatePercent}% (${sample.sharedPrefixChars}/${sample.totalChars} 字符) | 首次分叉: msg#${sample.firstDiffMsgIndex}(${sample.firstDiffRole}) @${sample.firstDiffOffset} | 本轮: ${sample.firstDiffSnippet}`,
        );
      } else {
        console.log(
          `[柏宝书·缓存诊断] 第 1 轮已建基线 (${sample.messageCount} 条消息, ${sample.totalChars} 字符),下轮开始统计前缀命中率`,
        );
      }
    } catch {
      /* 诊断绝不干扰主生成 */
    }
  });
}
