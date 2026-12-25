import type { SpeechAPI } from '@foleystage/shared';
import type { EpisodeSoundCue, StudioEffectEntry as Entry } from '@/types';

// 相同声音只报价一次，已生成或等待下载的回执不允许退回付费路径。
export const planEffects = async (
  api: SpeechAPI,
  cues: EpisodeSoundCue[]
): Promise<{ entries: Entry[]; requests: number; retries: number }> => {
  const entries: Entry[] = [];
  const jobs = new Map<string, Pick<Entry, 'job' | 'retryJobId'>>();
  for (const cue of cues) {
    if (!cue.autoGenerate || cue.kind === 'bgm' || cue.decision !== 'pending') continue;
    const input: Entry['input'] = {
      kind: 'sfx',
      prompt: [...cue.label.trim()].slice(0, 500).join(''),
      seconds: cue.playMode === 'loop' || cue.kind === 'ambience' ? 8 : 4,
    };
    const key = JSON.stringify(input);
    let record = jobs.get(key);
    if (!record) {
      let { job } = await api.plan(input);
      if (job.state === 'sending') throw new Error('音效仍在生成，请稍后刷新。');
      const retryJobId =
        job.state === 'unknown' || (job.state === 'received' && job.reason === 'DOWNLOAD_EXPIRED') ? job.id : undefined;
      if (retryJobId) job = (await api.plan(input, { retryJobId })).job;
      record = { job, retryJobId };
      jobs.set(key, record);
    }
    entries.push({ cue, input, ...record });
  }
  const planned = [...jobs.values()].filter((r) => r.job.state === 'planned');
  return { entries, requests: planned.length, retries: planned.filter((r) => r.retryJobId).length };
};

export async function runEffects(
  api: SpeechAPI,
  entries: Entry[],
  stopped: () => boolean,
  status: (text: string, cue: EpisodeSoundCue, task: string) => void,
  attach: (cue: EpisodeSoundCue, id: string) => Promise<void>
): Promise<void> {
  const saved = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    const { cue, input, retryJobId } = entry;
    let { job } = entry;
    const report = (action: string, task = '') =>
      status(`音效 ${index + 1}/${entries.length} · ${action} · ${cue.label.slice(0, 22)}`, cue, task);
    if (stopped()) throw new Error('已停止，已完成的音效会保留。');
    report('核对回执');
    let id = saved.get(job.id);
    if (!id) {
      if (job.state === 'planned') {
        if (Date.now() >= job.expiresAt) {
          const next = (await api.plan(input, retryJobId ? { retryJobId } : false)).job;
          if (next.workspaceId !== job.workspaceId || next.model !== job.model)
            throw new Error('语音服务已变更，请重新确认。');
          job = next;
        }
        if (stopped()) throw new Error('已停止后续生成。');
        if (job.state === 'planned') {
          report('正在生成', job.id);
          job = await api.confirm({ jobId: job.id, input, approveCost: true, retryJobId });
        }
      }
      if (job.state === 'received' && !stopped()) {
        report('正在下载', job.id);
        job = await api.recover(job.id);
      }
      if (job.state !== 'ready' || !job.hasAudio) {
        if (job.state === 'unknown')
          throw new Error('生成结果未知，可能已计费，请先核对百炼回执 ' + (job.requestId ?? job.id));
        if (job.state === 'received') throw new Error('音效下载未完成，重试将优先续传。');
        throw new Error('音效生成未完成，请重试或移除此处。');
      }
      report('正在保存');
      const category = cue.kind === 'ambience' ? '环境' : '其他';
      id = await api.save({
        jobId: job.id,
        input,
        name: [...input.prompt].slice(0, 100).join(''),
        effect: { category, keywords: [category], loop: cue.playMode === 'loop' },
      });
      saved.set(entry.job.id, id);
    }
    report('正在关联');
    await attach(cue, id);
  }
}
