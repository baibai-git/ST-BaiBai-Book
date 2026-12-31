import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '@/api/client';
import * as settings from '@/api/settings';
import { apiSettings } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as notices from '@/st/toast';
import { scanCacheInterferencesFromData } from './cacheAudit';
import { comparePromptPrefix } from './cacheDiag';
import { checkResummary, resolveActiveWindowStart, resolveKeepStart, summarizeFloor } from './engine';
import {
  buildHistoryInjectionText,
  buildHistoryRelativeTimeTable,
  buildStateInjectionText,
  refreshInjection,
  renderHistoryNodesStable,
} from './inject';
import { memory } from './store';
import { buildDateAnchorLine } from './timeRel';
import { TIME_TAG_PROMPT, TIME_TAG_SHORT_REMINDER } from './timeTag';
import { createEmptyMemory, type LeafExtra } from './types';

function makeAi(idx: number, opts: { hidden?: boolean; leaf?: LeafExtra; mes?: string } = {}): STMessage {
  return {
    name: 'Char',
    is_user: false,
    is_system: !!opts.hidden,
    mes: opts.mes ?? `<bbs_start>2026/9/10 10:0${idx % 10}</bbs_start>\nAI 第${idx}楼\n<bbs_end>2026/9/10 10:1${idx % 10}</bbs_end>`,
    extra: {
      ...(opts.hidden ? { bbs_hidden: true } : {}),
      ...(opts.leaf ? { bbs_leaf: opts.leaf } : {}),
    },
  };
}

function makeUser(idx: number, hidden = false): STMessage {
  return {
    name: 'User',
    is_user: true,
    is_system: hidden,
    mes: `User 第${idx}楼`,
    extra: hidden ? { bbs_hidden: true } : {},
  };
}

function makeLeaf(id: string, text: string, timeStart: string, timeEnd: string, delta: LeafExtra['delta'] = {}): LeafExtra {
  return { id, text, timeStart, timeEnd, delta, createdAt: 1, swipe: 0, v: 1 };
}

describe('prompt caching optimization', () => {
  const savedSettings = {
    keepRecent: apiSettings.keepRecent,
    cacheFriendlyMode: apiSettings.cacheFriendlyMode,
    cacheWindowStep: apiSettings.cacheWindowStep,
    autoSummaryEnabled: apiSettings.autoSummaryEnabled,
    summaryOnlyMode: apiSettings.summaryOnlyMode,
    leafBatchThreshold: apiSettings.leafBatchThreshold,
    leafKeepRecent: apiSettings.leafKeepRecent,
  };

  beforeEach(() => {
    Object.assign(memory, createEmptyMemory());
    apiSettings.keepRecent = 3;
    apiSettings.cacheFriendlyMode = true;
    apiSettings.cacheWindowStep = 4;
    apiSettings.autoSummaryEnabled = true;
    apiSettings.summaryOnlyMode = false;
    vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
    vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
    vi.spyOn(notices, 'toast').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.assign(apiSettings, savedSettings);
    vi.restoreAllMocks();
  });

  describe('default settings', () => {
    it('keeps cacheFriendlyMode disabled by default and cacheWindowStep at 5', () => {
      expect(savedSettings.cacheFriendlyMode).toBe(false);
      expect(savedSettings.cacheWindowStep).toBe(5);
    });
  });

  describe('resolveActiveWindowStart (batch hysteresis window)', () => {
    function buildPairs(aiCount: number, hiddenAiCount = 0): STMessage[] {
      const chat: STMessage[] = [];
      for (let i = 0; i < aiCount; i++) {
        const hidden = i < hiddenAiCount;
        chat.push(makeUser(i, hidden));
        chat.push(makeAi(i, { hidden }));
      }
      return chat;
    }

    it('holds window start stable during accumulation until visible AI reaches keepRecent + step', () => {
      // keepRecent=3, step=4 → 阈值 = 7
      // 6 条 AI 全部可见:resolveKeepStart 已经前进,但 resolveActiveWindowStart 维持 0 不切窗
      const chat6 = buildPairs(6, 0);
      expect(resolveKeepStart(chat6)).toBe(7); // 倒数第 3 条 AI 在 idx=7
      expect(resolveActiveWindowStart(chat6)).toBe(0);

      // 涨到 7 条 AI(= 3 + 4):一次性回落到 strictStart(idx=9,隐藏最旧 4 条 AI)
      const chat7 = buildPairs(7, 0);
      expect(resolveKeepStart(chat7)).toBe(9);
      expect(resolveActiveWindowStart(chat7)).toBe(9);
    });

    it('keeps boundary pinned after a batch hide until another full step accumulates', () => {
      // 前 4 条 AI 已隐藏,当前可见 AI 从 idx=9 开始
      // 总 AI = 9(隐藏 4 + 可见 5 < 7) → 维持 idx=9 不动
      const chat9 = buildPairs(9, 4);
      expect(resolveKeepStart(chat9)).toBe(13);
      expect(resolveActiveWindowStart(chat9)).toBe(9);

      // 总 AI = 11(隐藏 4 + 可见 7 >= 7) → 一次性切到 idx=17(再批量隐藏 4 条)
      const chat11 = buildPairs(11, 4);
      expect(resolveKeepStart(chat11)).toBe(17);
      expect(resolveActiveWindowStart(chat11)).toBe(17);
    });

    it('unhides immediately when keepRecent is increased past existing boundary', () => {
      // 前 4 条已隐藏,现有边界 idx=9;用户把 keepRecent 调大到 8 → 立刻回退到 strictStart
      apiSettings.keepRecent = 8;
      const chat9 = buildPairs(9, 4);
      expect(resolveActiveWindowStart(chat9)).toBe(resolveKeepStart(chat9));
    });

    it('falls back to per-turn sliding when cacheFriendlyMode is off or step is 0', () => {
      const chat6 = buildPairs(6, 0);
      apiSettings.cacheFriendlyMode = false;
      expect(resolveActiveWindowStart(chat6)).toBe(resolveKeepStart(chat6));

      apiSettings.cacheFriendlyMode = true;
      apiSettings.cacheWindowStep = 0;
      expect(resolveActiveWindowStart(chat6)).toBe(resolveKeepStart(chat6));
    });
  });

  describe('stable history timestamps & D0 date anchor', () => {
    it('renders absolute timestamps with static weekday and no dynamic relative words in cache-friendly mode', () => {
      const lf = makeLeaf('l1', '两人约定次日见面。', '2026/9/10 09:00', '2026/9/10 10:00');
      const chat: STMessage[] = [
        makeAi(0, { hidden: true, leaf: lf }),
        makeAi(1, { mes: '<bbs_start>2026/9/11 08:00</bbs_start>\n次日早晨。\n<bbs_end>2026/9/11 08:30</bbs_end>' }),
      ];
      vi.spyOn(context, 'getContext').mockReturnValue({ chat, name1: 'User', name2: 'Char' } as STContext);

      const historyDay2 = buildHistoryInjectionText();
      expect(historyDay2).toContain('2026/9/10');
      expect(historyDay2).toContain('周四');
      expect(historyDay2).not.toContain('昨天');
      expect(historyDay2).not.toContain('前天');

      // 跨到下一天:缓存友好模式下顶部历史摘要一字不变
      chat.push(makeAi(2, { mes: '<bbs_start>2026/9/12 08:00</bbs_start>\n又过了一天。\n<bbs_end>2026/9/12 08:30</bbs_end>' }));
      const historyDay3 = buildHistoryInjectionText();
      expect(historyDay3).toBe(historyDay2);

      // 切回传统模式:恢复动态相对时间
      apiSettings.cacheFriendlyMode = false;
      expect(buildHistoryInjectionText()).toContain('前天');
    });

    it('formats comp nodes stably and emits concise date anchor line for gregorian dates', () => {
      const rendered = renderHistoryNodesStable([
        { id: 'c1', kind: 'comp', level: 1, text: '阶段总结', timeStart: '2026/9/10 09:00', timeEnd: '2026/9/11 20:00', childIds: [], msgIndex: -1, active: true, floorStart: 0, floorEnd: 3, createdAt: 1 },
      ]);
      expect(rendered).toBe('【2026/9/10 09:00(周四) - 2026/9/11 20:00(周五)】阶段总结');

      expect(buildDateAnchorLine('2026/9/12 08:30')).toBe('日期参照: 今天=2026/9/12(周六) | 昨天=2026/9/11(周五) | 前天=2026/9/10(周四)');
      expect(buildDateAnchorLine('元持三年春')).toBe('');

      // 底部 D0 历史摘要日期距今对照表:覆盖多周/多天前、区间总结及古风纪年,并自动按天去重
      const table = buildHistoryRelativeTimeTable(
        [
          { id: 'c1', kind: 'comp', level: 1, text: '早年往事', timeStart: '2026/8/20 09:00', timeEnd: '2026/8/25 18:00', childIds: [], msgIndex: -1, active: true, floorStart: 0, floorEnd: 5, createdAt: 1 },
          { id: 'l1', kind: 'leaf', level: 0, text: '上周事件A', timeStart: '2026/9/5 10:00', timeEnd: '2026/9/5 11:00', childIds: [], msgIndex: 6, active: true, createdAt: 2 },
          { id: 'l2', kind: 'leaf', level: 0, text: '上周事件B(同天去重)', timeStart: '2026/9/5 15:00', timeEnd: '2026/9/5 16:00', childIds: [], msgIndex: 7, active: true, createdAt: 3 },
          { id: 'l3', kind: 'leaf', level: 0, text: '前天事件', timeStart: '2026/9/10 12:00', timeEnd: '2026/9/10 13:00', childIds: [], msgIndex: 8, active: true, createdAt: 4 },
        ],
        '2026/9/12 08:30',
      );
      expect(table).toContain('历史摘要日期距今对照');
      expect(table).toContain('2026/8/20 - 2026/8/25 →');
      expect(table).toContain('- 2026/9/5(周六) → 上周六');
      expect(table).toContain('- 2026/9/10(周四) → 前天');
      // 同一天两条叶子只输出一行
      expect(table.match(/2026\/9\/5/g)?.length).toBe(1);

      // 古风历法同样支持相对天数对照
      const ancient = buildHistoryRelativeTimeTable(
        [
          { id: 'a1', kind: 'leaf', level: 0, text: '旧事', timeStart: '庆历三年八月初一 辰时', timeEnd: '庆历三年八月初一 午时', childIds: [], msgIndex: 0, active: true, createdAt: 1 },
        ],
        '庆历三年八月初十 申时',
      );
      expect(ancient).toContain('- 庆历三年八月初一 → 9天前');
    });
  });

  describe('injection slot layout & state D0 pinning', () => {
    it('pins state to D0, moves full time-tag rule to D10000, and adds unsummarized note + recent logs', () => {
      const leaf0 = makeLeaf('l0', '拿到钥匙并提升好感', '2026/9/10 10:00', '2026/9/10 10:30', {
        varOps: [{ op: 'add', path: '金币', value: 50 }],
      });
      const chat: STMessage[] = [
        makeAi(0, { leaf: leaf0 }),
        makeAi(1, { mes: '<bbs_start>2026/9/11 09:00</bbs_start>\n最新未摘正文\n<bbs_end>2026/9/11 09:20</bbs_end>' }),
      ];
      memory.state.time = '2026/9/10 10:30';
      memory.state.location = '酒馆';
      memory.items = [{ id: 'i1', name: '铜钥匙', qty: 1, desc: '生锈', carried: true, createdAt: 1, updatedAt: 1 }];
      memory.itemLog = [{ time: '2026/9/10 10:30', kind: 'add', name: '铜钥匙', to: 1 }];
      memory.vars = { 金币: 150 };

      const calls: Array<{ key: string; value: string; pos: number; depth: number }> = [];
      vi.spyOn(context, 'getContext').mockReturnValue({
        chat,
        name1: 'User',
        name2: 'Char',
        setExtensionPrompt: (key: string, value: string, pos: number, depth: number) => {
          calls.push({ key, value, pos, depth });
        },
      } as unknown as STContext);

      refreshInjection();

      const staticSlot = calls.find(c => c.key === 'baibai_book_static_rules');
      const stateSlot = calls.find(c => c.key === 'baibai_book_memory_state');
      const timeTagSlot = calls.find(c => c.key === 'baibai_book_time_tag');

      // 静态规则挂 IN_CHAT D10000(不依赖预设是否保留 main 槽,reverse 后必位于历史摘要 D9999 之前)
      expect(staticSlot?.pos).toBe(1);
      expect(staticSlot?.depth).toBe(10000);
      expect(staticSlot?.value).toBe(TIME_TAG_PROMPT);

      expect(stateSlot?.depth).toBe(0);
      expect(stateSlot?.value).toContain('快照时点说明');
      expect(stateSlot?.value).toContain('日期参照: 今天=2026/9/11(周五)');
      expect(stateSlot?.value).toContain('近期已结算物品变动');
      expect(stateSlot?.value).toContain('铜钥匙');
      expect(stateSlot?.value).toContain('近期已结算变量变动');
      expect(stateSlot?.value).toContain('金币');

      expect(timeTagSlot?.depth).toBe(0);
      expect(timeTagSlot?.value).toBe(TIME_TAG_SHORT_REMINDER);
    });

    it('restores legacy D2 state and D0 full time-tag rule when cacheFriendlyMode is false', () => {
      apiSettings.cacheFriendlyMode = false;
      const chat: STMessage[] = [
        makeAi(0),
      ];
      memory.state.time = '2026/9/10 10:30';

      const calls: Array<{ key: string; value: string; depth: number }> = [];
      vi.spyOn(context, 'getContext').mockReturnValue({
        chat,
        name1: 'User',
        name2: 'Char',
        setExtensionPrompt: (key: string, value: string, _pos: number, depth: number) => {
          calls.push({ key, value, depth });
        },
      } as unknown as STContext);

      refreshInjection();

      const staticSlot = calls.find(c => c.key === 'baibai_book_static_rules');
      const stateSlot = calls.find(c => c.key === 'baibai_book_memory_state');
      const timeTagSlot = calls.find(c => c.key === 'baibai_book_time_tag');

      expect(staticSlot?.value).toBe('');
      expect(stateSlot?.depth).toBe(2);
      expect(stateSlot?.value).not.toContain('快照时点说明');
      expect(timeTagSlot?.value).toBe(TIME_TAG_PROMPT);
    });

    it('does not mutate historical message mes with <bbs_items>/<bbs_vars> in cache-friendly mode, and places prompt.system before worldInfo', async () => {
      const origMes = '<bbs_start>2026/9/10 10:00</bbs_start>\n拿到一把铜钥匙。\n<bbs_end>2026/9/10 10:05</bbs_end>';
      const chat: STMessage[] = [makeUser(0), makeAi(0, { mes: origMes })];
      vi.spyOn(context, 'getContext').mockReturnValue({
        chat,
        name1: 'User',
        name2: 'Char',
        saveChat: vi.fn(),
        setExtensionPrompt: vi.fn(),
        getCurrentChatId: () => 'cache-opt-test',
      } as unknown as STContext);
      vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(async () => ({
        allActivatedEntries: new Set([{ content: '动态世界书设定', comment: 'WI' }]),
      }));
      const captured: Array<{ role: string; content: string }> = [];
      vi.spyOn(client, 'requestViaMainApi').mockImplementation(async (msgs) => {
        captured.push(...msgs);
        return JSON.stringify({
          summary: '拿到了一把铜钥匙。',
          items: { add: [{ name: '铜钥匙', qty: 1, desc: '钥匙', carried: true }] },
          vars: [{ op: 'set', path: '状态', value: '持钥' }],
        });
      });

      await summarizeFloor(1);

      // 历史消息正文未被篡改
      expect(chat[1].mes).toBe(origMes);
      expect(chat[1].mes).not.toContain('<bbs_items>');
      expect(chat[1].mes).not.toContain('<bbs_vars>');

      // 副 API 请求里大段静态规则(prompt.system)在动态世界书之前
      const sysIdx = captured.findIndex(m => m.role === 'system' && m.content.includes('JSON'));
      const wiIdx = captured.findIndex(m => m.role === 'system' && m.content.includes('动态世界书设定'));
      expect(sysIdx).toBeGreaterThan(-1);
      expect(wiIdx).toBeGreaterThan(sysIdx);

      // 改为底部状态块提供变动记录
      const stateText = buildStateInjectionText();
      expect(stateText).toContain('近期已结算物品变动');
      expect(stateText).toContain('铜钥匙');
    });
  });

  describe('comparePromptPrefix diagnostic', () => {
    it('computes high hit rate for append-only prefix and locates first diff index', () => {
      const turn1 = [
        { role: 'system', text: '[system]\nSTATIC_RULES_AND_HISTORY\n' },
        { role: 'user', text: '[user]\n第一轮提问\n' },
        { role: 'assistant', text: '[assistant]\n第一轮回答\n' },
        { role: 'system', text: '[system]\nSTATE_V1\n' },
      ];
      const turn2 = [
        { role: 'system', text: '[system]\nSTATIC_RULES_AND_HISTORY\n' },
        { role: 'user', text: '[user]\n第一轮提问\n' },
        { role: 'assistant', text: '[assistant]\n第一轮回答\n' },
        { role: 'user', text: '[user]\n第二轮提问\n' },
        { role: 'system', text: '[system]\nSTATE_V2\n' },
      ];

      const s1 = comparePromptPrefix(null, turn1, 1000, 0);
      expect(s1.hitRatePercent).toBeNull();
      expect(s1.firstDiffMsgIndex).toBe(-1);

      const s2 = comparePromptPrefix(turn1, turn2, 2000, 1000);
      expect(s2.firstDiffMsgIndex).toBe(3);
      expect(s2.firstDiffRole).toBe('user');
      expect(s2.gapMs).toBe(1000);
      expect(s2.hitRatePercent).toBeGreaterThan(50);
      expect(s2.sharedPrefixChars).toBe(
        turn1[0].text.length + turn1[1].text.length + turn1[2].text.length,
      );
    });
  });

  describe('scanCacheInterferencesFromData', () => {
    it('detects depth-gated promptOnly regex, dynamic-macro regex, prompt-mutating TH scripts, and preset macros', () => {
      const items = scanCacheInterferencesFromData(
        {
          presetRegex: [
            {
              id: 'r1',
              scriptName: '[2]五楼外只发送摘要',
              disabled: false,
              promptOnly: true,
              markdownOnly: false,
              placement: [2],
              minDepth: 5,
              maxDepth: null,
              replaceString: '$1',
            },
            {
              id: 'r2',
              scriptName: '只改显示不改提示词的安全正则',
              disabled: false,
              promptOnly: false,
              markdownOnly: true,
              placement: [2],
              minDepth: 3,
              replaceString: '{{random::A::B}}',
            },
            {
              id: 'r3',
              scriptName: '随机同义词替换正则',
              disabled: false,
              promptOnly: true,
              placement: [2],
              minDepth: null,
              replaceString: '{{random::缓缓地::慢慢地}}',
            },
            {
              id: 'r4',
              scriptName: '已关闭正则',
              disabled: true,
              promptOnly: true,
              placement: [2],
              minDepth: 3,
              replaceString: '',
            },
          ],
          presetThScripts: [
            {
              type: 'folder',
              name: '预设脚本文件夹',
              enabled: true,
              scripts: [
                {
                  type: 'script',
                  id: 'th-flavor',
                  name: '文本词池去重脚本',
                  enabled: true,
                  content: 'eventOn("chat_completion_prompt_ready", fn); pairs={"轻轻地":["缓缓地","慢慢地","悄悄地"]}; s.content = rewrite(s.content, { channel: "prompt", floorId });',
                },
                {
                  type: 'script',
                  id: 'th-ui-only',
                  name: '纯UI按钮脚本',
                  enabled: true,
                  content: 'console.log("hello ui");',
                },
              ],
            },
          ],
          oaiSettings: {
            prompts: [
              { identifier: 'before_rand', name: '顶部时间条目', content: '当前现实时间：{{time}}' },
              { identifier: 'after_rand', name: '底部随机分支', content: '<随机分支提示> 本轮路线：{{random::A线::D线}}' },
            ],
            prompt_order: [
              {
                character_id: 100001,
                order: [
                  { identifier: 'before_rand', enabled: true },
                  { identifier: 'chatHistory', enabled: true },
                  { identifier: 'after_rand', enabled: true },
                ],
              },
            ],
          },
        },
        {
          prevSnippet: '雨滴在屋檐下缓缓地滑落下来',
          currSnippet: '雨滴在屋檐下悄悄地滑落下来',
          diffRole: 'assistant',
          diffMsgHead: '<随机分支提示> 本轮路线：A线',
        },
      );

      // 不误报仅显示正则、已关闭正则、纯 UI 脚本
      expect(items.some(i => i.name === '只改显示不改提示词的安全正则')).toBe(false);
      expect(items.some(i => i.name === '已关闭正则')).toBe(false);
      expect(items.some(i => i.name === '纯UI按钮脚本')).toBe(false);

      // 命中实证的去重脚本排在最前且标高危+实证
      const flavor = items.find(i => i.name === '文本词池去重脚本');
      expect(flavor?.severity).toBe('high');
      expect(flavor?.evidence).toContain('缓缓');
      expect(items[0].name).toBe('文本词池去重脚本');

      // 深度门槛 promptOnly 正则标高危
      const depthRx = items.find(i => i.name === '[2]五楼外只发送摘要');
      expect(depthRx?.severity).toBe('high');
      expect(depthRx?.reason).toContain('最小深度 5');

      // 随机宏 promptOnly 正则标高危
      const randRx = items.find(i => i.name === '随机同义词替换正则');
      expect(randRx?.severity).toBe('high');

      // chatHistory 之前的动态宏条目为高危，之后的为低危
      const beforePrompt = items.find(i => i.name === '顶部时间条目');
      const afterPrompt = items.find(i => i.name === '底部随机分支');
      expect(beforePrompt?.severity).toBe('high');
      expect(afterPrompt?.severity).toBe('low');
      expect(afterPrompt?.evidence).toContain('首次分叉');
    });
  });

  describe('checkResummary hidden-only leaf pool (prevents compression cliff during batching)', () => {
    it('ignores still-visible window leaves so leafKeepRecent always protects hidden L0 buffer', async () => {
      apiSettings.leafBatchThreshold = 4;
      apiSettings.leafKeepRecent = 2; // 需要已隐藏区 >= 6 才压最旧 4 条

      // 前 4 条已隐藏(is_system=true),后 4 条仍在原文窗口里未隐藏(但后台已生成 L0 叶子)
      const chat: STMessage[] = [];
      for (let i = 0; i < 8; i++) {
        const hidden = i < 4;
        chat.push(makeUser(i, hidden));
        chat.push(makeAi(i, {
          hidden,
          leaf: makeLeaf(`lf_${i}`, `第${i}楼详细摘要`, `2026/9/10 10:0${i}`, `2026/9/10 10:1${i}`),
        }));
      }

      const mockReq = vi.spyOn(client, 'requestViaMainApi').mockResolvedValue(
        JSON.stringify({ summary: '第0-3楼合并总结' }),
      );
      vi.spyOn(context, 'getContext').mockReturnValue({
        chat,
        name1: 'User',
        name2: 'Char',
        chatMetadata: {},
        getCurrentChatId: () => 'chat_cliff',
        setExtensionPrompt: vi.fn(),
        saveMetadataDebounced: vi.fn(),
      } as unknown as STContext);

      // 蓄水期:全部叶子共 8 条 >= 6,但已隐藏区只有 4 条 < 6 → 不触发压缩,不中途破缓存
      expect(await checkResummary()).toBe(0);
      expect(mockReq).not.toHaveBeenCalled();

      // 批量隐藏切窗:把 i=4,5,6 三条也隐藏(已隐藏区达到 7 >= 6)
      for (const i of [4, 5, 6]) {
        chat[i * 2].is_system = true;
        chat[i * 2 + 1].is_system = true;
      }
      expect(await checkResummary()).toBe(1);
      expect(mockReq).toHaveBeenCalledOnce();
      // 只压缩最旧 4 条已隐藏叶子;lf_4, lf_5, lf_6 三条已隐藏详细叶子完整保留在原文窗口前当缓冲
      expect(memory.summaries).toHaveLength(1);
      expect(memory.summaries[0].childIds).toEqual(['lf_0', 'lf_1', 'lf_2', 'lf_3']);
    });
  });
});
