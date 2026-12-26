import type { WorkVoiceReference } from '@foleystage/shared';

/** 仅返回角色面板所需的公开分类。账号范围、远端标识及实际授权留在主进程。 */
export const describeVoiceReference = (engine: unknown, kind: unknown): WorkVoiceReference | undefined => {
  if (engine === 'ark' && kind === 'builtin') {
    return { engine, service: 'volcengine-ark', source: 'preset', reference: 'speaker' };
  }
  if (engine !== 'qwen') return;
  const source = kind === 'designed' ? 'design' : kind === 'cloned' ? 'clone' : kind === 'builtin' ? 'preset' : null;
  if (source) return { engine, service: 'bailian', source, reference: 'audio' };
};
