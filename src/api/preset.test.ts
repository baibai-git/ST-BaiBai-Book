import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 预设模式的锁/让行/宏包装都是模块级状态;每个用例重新载入模块,互不串味
let ctx: Record<string, unknown> = {};
vi.mock('@/st/context', () => ({ getContext: () => ctx }));

type Listener = (...args: unknown[]) => void;

function fakeEventSource() {
  const map = new Map<string, Set<Listener>>();
  return {
    on(event: string, fn: Listener) {
      if (!map.has(event)) map.set(event, new Set());
      map.get(event)!.add(fn);
    },
    off(event: string, fn: Listener) {
      map.get(event)?.delete(fn);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(map.get(event) ?? [])]) fn(...args);
    },
  };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

interface GenerateConfig {
  user_input: string;
  overrides: { chat_history: { prompts: Array<{ role: string; content: string }> } };
}

function setup() {
  const es = fakeEventSource();
  const macroEntry = { handler: (() => '继续') as (...args: unknown[]) => unknown };
  const extensionPrompts: Record<string, Record<string, unknown>> = {
    '1_memory': { value: 'MAIN MEMORY', scan: true },
    DEPTH_PROMPT: { value: 'char depth', scan: true },
    '2_floating_prompt': { value: 'AUTHOR NOTE', scan: true },
  };
  ctx = {
    eventSource: es,
    eventTypes: {},
    extensionPrompts,
    macros: { registry: { getMacro: (name: string) => (name === 'lastUserMessage' ? macroEntry : null) } },
    chatCompletionSettings: { stream_openai: false },
  };
  return { es, macroEntry, extensionPrompts };
}

/** 模拟酒馆助手:按预设骨架组装(前段 + chatHistory 槽 + 后置文风 + 末尾 CoT 锁),依次发事件。 */
function fakeHelper(env: ReturnType<typeof setup>) {
  const seen: Record<string, unknown> = {};
  let finalChat: Array<Record<string, unknown>> = [];
  const generate = vi.fn(async (config: GenerateConfig) => {
    env.es.emit('generation_after_commands');
    seen.memory = env.extensionPrompts['1_memory'].value;
    seen.depth = env.extensionPrompts.DEPTH_PROMPT.value;
    seen.floating = env.extensionPrompts['2_floating_prompt'].value;
    seen.macro = env.macroEntry.handler();
    const chat: Array<Record<string, unknown>> = [
      { role: 'system', content: 'PRESET HEAD' },
      ...config.overrides.chat_history.prompts,
      { role: 'user', content: config.user_input },
      { role: 'system', content: 'PRESET STYLE '.repeat(80) },
      { role: 'assistant', content: '<thinking>' },
    ];
    env.es.emit('chat_completion_prompt_ready', { chat, dryRun: false });
    finalChat = chat.map(item => ({ ...item }));
    env.es.emit('generate_after_data', { prompt: chat }, false);
    return { content: '<thinking>x</thinking>{"ok":1}' };
  });
  (globalThis as Record<string, unknown>).TavernHelper = {
    generate,
    getPresetNames: () => ['Alpha', 'in_use'],
  };
  return { generate, seen, chat: () => finalChat };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).TavernHelper;
  vi.useRealTimers();
});

describe('requestViaPreset', () => {
  it('replaces the chatHistory slot, shields main-chat injections and restores everything', async () => {
    const env = setup();
    const helper = fakeHelper(env);
    const { requestViaPreset } = await import('./client');
    const onAssembled = vi.fn();

    const content = await requestViaPreset(
      [
        { role: 'system', content: 'TASK SYSTEM' },
        { role: 'user', content: 'TASK MATERIAL' },
      ],
      { worldInfoScanPrompts: [{ role: 'user', content: 'scan text' }], onAssembled },
    );

    expect(content).toBe('<thinking>x</thinking>{"ok":1}');
    expect(onAssembled).toHaveBeenCalledOnce();
    // 组装期间:主聊记忆/作者注被屏蔽,角色深度提示保留,宏指向本任务
    expect(helper.seen).toMatchObject({ memory: '', depth: 'char depth', floating: '' });
    expect(String(helper.seen.macro)).toContain('记忆整理任务');
    // 组装结束:全部原样还原
    expect(env.extensionPrompts['1_memory']).toEqual({ value: 'MAIN MEMORY', scan: true });
    expect(env.extensionPrompts['2_floating_prompt']).toEqual({ value: 'AUTHOR NOTE', scan: true });
    expect(env.macroEntry.handler()).toBe('继续');

    const chat = helper.chat();
    const text = chat.map(m => String(m.content)).join('\n');
    expect(text).not.toContain('scan text');
    expect(text).not.toContain('[BBS_WI');
    expect(chat.map(m => m.role)).toEqual(['system', 'system', 'user', 'system', 'system', 'assistant']);
    expect(chat[0].content).toBe('PRESET HEAD');
    expect(chat[1].content).toBe('TASK SYSTEM');
    expect(chat[2].content).toBe('TASK MATERIAL');
    expect(String(chat[4].content)).toContain('[Format Reminder]');
    // CoT 锁留在最末,请求标记挂在它上面供后续认领
    expect(String(chat[5].content)).toMatch(/^\[BBS_REQ:[^\]]+\]\n<thinking>$/);
  });

  it('rejects a named preset that was never chosen', async () => {
    const env = setup();
    fakeHelper(env);
    const { requestViaPreset } = await import('./client');
    await expect(requestViaPreset([{ role: 'user', content: 'x' }], { presetName: '' })).rejects.toThrow(
      '请先在设置里选择',
    );
  });
});

describe('main prompt hold', () => {
  it('blocks preset assembly until the main chat prompt is finalized', async () => {
    const env = setup();
    const helper = fakeHelper(env);
    const client = await import('./client');
    client.bindPresetAssemblyGuards();

    await client.holdPresetAssemblyForMainPrompt();
    const pending = client.requestViaPreset([{ role: 'user', content: 'x' }]);
    await flush();
    expect(helper.generate).not.toHaveBeenCalled();

    // 兄弟插件的副请求与 dryRun 计数都不算主聊天定型
    env.es.emit('generate_after_data', { prompt: [{ content: '[BBI_REQ:img-1]\nhi' }] }, false);
    env.es.emit('generate_after_data', { prompt: [{ content: 'main chat' }] }, true);
    await flush();
    expect(helper.generate).not.toHaveBeenCalled();

    env.es.emit('generate_after_data', { prompt: [{ content: 'main chat' }] }, false);
    await expect(pending).resolves.toContain('{"ok":1}');
    expect(helper.generate).toHaveBeenCalledOnce();
  });

  it('lets the main chat wait for an in-flight assembly, then holds the next one', async () => {
    const env = setup();
    let finishAssembly!: () => void;
    const generate = vi.fn(
      (config: GenerateConfig) =>
        new Promise(resolve => {
          finishAssembly = () => {
            const chat = [{ role: 'user', content: config.user_input }];
            env.es.emit('chat_completion_prompt_ready', { chat, dryRun: false });
            resolve({ content: 'done' });
          };
        }),
    );
    (globalThis as Record<string, unknown>).TavernHelper = { generate };
    const client = await import('./client');
    client.bindPresetAssemblyGuards();

    const first = client.requestViaPreset([{ role: 'user', content: 'x' }]);
    await flush();
    expect(generate).toHaveBeenCalledOnce();

    let held = false;
    const hold = client.holdPresetAssemblyForMainPrompt().then(() => {
      held = true;
    });
    await flush();
    expect(held).toBe(false);

    finishAssembly();
    await hold;
    await expect(first).resolves.toBe('done');

    const second = client.requestViaPreset([{ role: 'user', content: 'y' }]);
    await flush();
    expect(generate).toHaveBeenCalledOnce();
    env.es.emit('generation_stopped');
    await flush();
    expect(generate).toHaveBeenCalledTimes(2);
    finishAssembly();
    await expect(second).resolves.toBe('done');
  });
});

describe('resolvePresetSelection', () => {
  it('falls back to independent mode when the named preset was deleted', async () => {
    setup();
    (globalThis as Record<string, unknown>).TavernHelper = { generate: vi.fn(), getPresetNames: () => ['Alpha'] };
    const { apiSettings } = await import('./settings');
    const { resolvePresetSelection } = await import('@/memory/presetMode');

    apiSettings.apiPresets.mainApi = { mode: 'named-preset', presetName: 'Alpha' };
    expect(resolvePresetSelection('summary')).toMatchObject({ mode: 'named-preset', presetName: 'Alpha' });

    apiSettings.apiPresets.mainApi = { mode: 'named-preset', presetName: 'Gone' };
    expect(resolvePresetSelection('summary')).toMatchObject({ mode: 'independent', removedPreset: 'Gone' });
    expect(apiSettings.apiPresets.mainApi).toEqual({ mode: 'independent', presetName: '' });
  });

  it('keeps the choice when the preset list cannot be read', async () => {
    setup();
    const { apiSettings } = await import('./settings');
    const { resolvePresetSelection } = await import('@/memory/presetMode');

    apiSettings.apiPresets.mainApi = { mode: 'named-preset', presetName: 'Alpha' };
    expect(resolvePresetSelection('summary')).toMatchObject({ mode: 'named-preset', removedPreset: '' });
    expect(apiSettings.apiPresets.mainApi.presetName).toBe('Alpha');
  });
});
