import { isStPresetAvailable } from '@/api/client';
import { apiSettings, getChannelForTask, type ApiChannel, type PresetMode, type TaskType } from '@/api/settings';

export interface PresetSelection {
  mode: PresetMode;
  /** 实际走的渠道;null = 跟随主 API */
  channel: ApiChannel | null;
  presetName?: string;
  /** 本次发现并已移除的失效预设名;没有回退为空串。 */
  removedPreset: string;
}

/**
 * 解析某任务的请求组装方式。偏好跟着「实际使用的 API」走:指派渠道 → 该渠道的偏好,否则主 API 的偏好。
 * 指定预设被明确删除时自动回到独立模式,让摘要仍可继续;
 * TH 未加载/列表读取失败返回 null,不能把它当成「预设不存在」而改掉用户选择。
 */
export function resolvePresetSelection(task: TaskType): PresetSelection {
  const channel = getChannelForTask(task);
  const prefs = channel ? apiSettings.apiPresets.channels[channel.id] : apiSettings.apiPresets.mainApi;
  const mode = prefs?.mode ?? 'independent';
  if (mode !== 'named-preset') return { mode, channel, removedPreset: '' };

  const presetName = prefs?.presetName ?? '';
  // 尚未选择是配置未完成,不是「旧预设被删」;保留模式让请求层提示用户选择。
  if (!presetName || isStPresetAvailable(presetName) !== false) {
    return { mode, channel, presetName, removedPreset: '' };
  }

  if (channel) delete apiSettings.apiPresets.channels[channel.id];
  else apiSettings.apiPresets.mainApi = { mode: 'independent', presetName: '' };
  return { mode: 'independent', channel, removedPreset: presetName };
}
