import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { selectViewNodes, type ViewNode } from './select';
import { derivedMeta, memory, recomputeDerived, syncDerivedIfNeeded } from './store';
import { latestStoryTime } from './timeTag';
import type { LeafExtra } from './types';

function makeLeaf(id: string, text: string, timeEnd = '2026/05/01 10:00'): LeafExtra {
  return {
    id,
    text,
    delta: { time: timeEnd, items: { add: [{ name: `道具_${id}`, qty: 1 }] } },
    timeStart: timeEnd,
    timeEnd,
    createdAt: 1000,
    swipe: 0,
    v: 1,
  };
}

function makeChat(aiCount: number, withLeaves = true): STMessage[] {
  const chat: STMessage[] = [];
  for (let i = 0; i < aiCount; i++) {
    chat.push({ name: 'User', is_user: true, is_system: false, mes: `第 ${i} 轮用户输入` });
    const leaf = withLeaves ? makeLeaf(`lf_${i}`, `第 ${i} 轮摘要内容`, `2026/05/${(i % 28) + 1} 12:00`) : undefined;
    chat.push({
      name: 'Char',
      is_user: false,
      is_system: i < aiCount - 5,
      mes: `第 ${i} 轮 AI 回复正文内容`,
      extra: leaf ? { bbs_leaf: leaf } : undefined,
    });
  }
  return chat;
}

describe('high-floor performance & correctness', () => {
  beforeEach(() => {
    memory.summaries = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('syncDerivedIfNeeded skips redundant full replay when chat is unchanged, and invalidates on any mutation', () => {
    let chatId = 'chat_a';
    const chat = makeChat(20, true);
    vi.spyOn(context, 'getContext').mockImplementation(() => ({
      chat,
      getCurrentChatId: () => chatId,
    } as unknown as STContext));

    recomputeDerived();
    const rev0 = derivedMeta.rev;

    // 聊天未变化 → 跳过全量重放
    expect(syncDerivedIfNeeded()).toBe(false);
    expect(derivedMeta.rev).toBe(rev0);

    // 1. 新增一楼 → 触发重算
    chat.push({ name: 'Char', is_user: false, is_system: false, mes: '<bbs_start>2026/06/01 08:00</bbs_start>新楼<bbs_end>2026/06/01 09:00</bbs_end>' });
    expect(syncDerivedIfNeeded()).toBe(true);
    expect(derivedMeta.rev).toBe(rev0 + 1);
    expect(derivedMeta.latestStoryTime).toBe('2026/06/01 09:00');
    expect(syncDerivedIfNeeded()).toBe(false);

    // 2. 编辑末尾楼正文时间标签 → 触发重算
    const last = chat[chat.length - 1];
    last.mes = '<bbs_start>2026/06/01 08:00</bbs_start>新楼<bbs_end>2026/06/02 10:30</bbs_end>';
    expect(syncDerivedIfNeeded()).toBe(true);
    expect(derivedMeta.latestStoryTime).toBe('2026/06/02 10:30');

    // 3. 切换某楼隐藏态 → 触发重算
    chat[1].is_system = false;
    expect(syncDerivedIfNeeded()).toBe(true);

    // 4. 某楼翻页 swipe_id 变化 → 触发重算
    chat[3].swipe_id = 1;
    expect(syncDerivedIfNeeded()).toBe(true);

    // 5. 某楼标番外 → 触发重算
    chat[5].extra = { ...(chat[5].extra ?? {}), bbs_omit: true };
    expect(syncDerivedIfNeeded()).toBe(true);

    // 6. 切换聊天 → 触发重算
    chatId = 'chat_b';
    expect(syncDerivedIfNeeded()).toBe(true);
  });

  it('selectViewNodes handles 2000-leaf multi-level forest linearly and degrades broken subtrees accurately', () => {
    const byId = new Map<string, ViewNode>();
    const leafIds: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const id = `l_${i}`;
      leafIds.push(id);
      byId.set(id, {
        id,
        kind: 'leaf',
        level: 0,
        text: `leaf ${i}`,
        createdAt: i,
        childIds: [],
        msgIndex: i * 2 + 1,
        active: i < 1995,
      });
    }
    const l1s: string[] = [];
    for (let i = 0; i + 10 <= leafIds.length; i += 10) {
      const id = `c1_${i}`;
      byId.set(id, { id, kind: 'comp', level: 1, text: id, createdAt: i, childIds: leafIds.slice(i, i + 10), msgIndex: -1, active: false });
      l1s.push(id);
    }
    const l2s: string[] = [];
    for (let i = 0; i + 10 <= l1s.length; i += 10) {
      const id = `c2_${i}`;
      byId.set(id, { id, kind: 'comp', level: 2, text: id, createdAt: i, childIds: l1s.slice(i, i + 10), msgIndex: -1, active: false });
      l2s.push(id);
    }

    // 故意移除一片中间叶子(模拟翻页失效),验证仅对应 L2→L1 链降级,其他 19 条 L2 保持完整
    byId.delete('l_55');
    const roots = l2s.map(id => byId.get(id)!);

    const t0 = performance.now();
    const chosen = selectViewNodes({ byId, roots }, n => n.active);
    const dt = performance.now() - t0;

    // 前 19 条 L2 里除了含 l_55 的 c2_0 拆解外,其余 18 条完整保留;
    // 最后一条 c2_190 因含 5 个未隐藏(active=false)叶子也会局部降级
    expect(chosen.some(n => n.id === 'c2_100')).toBe(true);
    expect(chosen.some(n => n.id === 'c2_0')).toBe(false);
    expect(chosen.some(n => n.id === 'c1_0')).toBe(true);
    expect(chosen.some(n => n.id === 'c1_50')).toBe(false);
    expect(chosen.some(n => n.id === 'l_54')).toBe(true);
    expect(chosen.some(n => n.id === 'l_55')).toBe(false);
    expect(chosen.some(n => n.id === 'l_56')).toBe(true);
    // 严格升序(按每个节点覆盖的最早楼层核对:leaf=msgIndex, c1_k=k*2+1, c2_k=k*10*2+1)
    const floors = chosen.map(n => {
      if (n.kind === 'leaf') return n.msgIndex;
      const num = Number(n.id.split('_')[1]);
      return n.level === 2 ? num * 10 * 2 + 1 : num * 2 + 1;
    });
    for (let i = 1; i < floors.length; i++) {
      expect(floors[i]).toBeGreaterThanOrEqual(floors[i - 1]);
    }
    expect(dt).toBeLessThan(100);
  });

  it('latestStoryTime fast-skips untagged messages and falls back to leaf time on 2000 floors', () => {
    const chat = makeChat(1000, false);
    // 仅在第 10 楼挂一片叶子时间,其余 1990 楼均无时间标签
    chat[10].extra = { bbs_leaf: makeLeaf('old_leaf', '旧楼', '1999/12/31 23:59') };

    const t0 = performance.now();
    const res = latestStoryTime(chat);
    const dt = performance.now() - t0;

    expect(res).toBe('1999/12/31 23:59');
    expect(dt).toBeLessThan(50);

    // 若最新楼带正文时间标签则优先读正文标签
    chat[chat.length - 1].mes = '<think>ignore <bbs_start>1900/1/1</bbs_start></think><bbs_start>2026/07/01 09:00</bbs_start>正文<bbs_end>2026/07/01 11:30</bbs_end>';
    expect(latestStoryTime(chat)).toBe('2026/07/01 11:30');
  });
});
