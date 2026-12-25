import { describe, expect, it } from '@rstest/core';
import type { SpeechAPI } from '@foleystage/shared';
import type { EpisodeSoundCue } from '@/types';
import { planEffects, runEffects } from '@/views/episode-studio/composables/effect-batch';

const cue = (id: string, label: string): EpisodeSoundCue =>
  ({ id, label, kind: 'sfx', autoGenerate: true, decision: 'pending' }) as EpisodeSoundCue;
const noop = () => {};
describe('随制作生成音效', () => {
  it('同一音效多处只申请一次，已收到回执优先续传，配乐和未选择项不进入请求', async () => {
    const requests: string[] = [];
    const api = {
      plan: async ({ prompt }: { prompt: string }) => ({
        job: { id: prompt, state: prompt === '续传' ? 'received' : 'planned', expiresAt: Date.now() + 30000 },
      }),
      confirm: async ({ jobId }: { jobId: string }) => {
        requests.push(jobId);
        return { id: jobId, state: 'ready', hasAudio: true };
      },
      recover: async (id: string) => ({ id, state: 'ready', hasAudio: true }),
      save: async ({ jobId }: { jobId: string }) => jobId,
    } as unknown as SpeechAPI;
    const plan = await planEffects(api, [
      cue('1', '风声'),
      cue('2', '风声'),
      cue('3', '续传'),
      { ...cue('4', '略过'), autoGenerate: false },
      { ...cue('5', '背景音乐'), kind: 'bgm' },
    ]);
    expect(plan.requests).toBe(1);
    expect(requests).toEqual([]);
    const matched: string[] = [];
    await runEffects(
      api,
      plan.entries,
      () => false,
      noop,
      async (c, id) => {
        matched.push(c.id + id);
      }
    );
    expect(requests).toEqual(['风声']);
    expect(matched).toEqual(['1风声', '2风声', '3续传']);
  });
  it('保留已成功项，回执未知时停止后续费用，下轮重发必须披露', async () => {
    const submitted: string[] = [],
      done: string[] = [];
    const api = {
      plan: async ({ prompt }: { prompt: string }, retry: unknown) => ({
        job: {
          id: prompt,
          state: !retry && submitted.includes(prompt) ? 'unknown' : 'planned',
          expiresAt: Date.now() + 30000,
        },
      }),
      confirm: async ({ jobId }: { jobId: string }) => {
        submitted.push(jobId);
        return jobId === '乙' ? { id: jobId, state: 'unknown' } : { id: jobId, state: 'ready', hasAudio: true };
      },
      save: async ({ jobId }: { jobId: string }) => jobId,
    } as unknown as SpeechAPI;
    const cues = [cue('1', '甲'), cue('2', '乙'), cue('3', '丙')];
    const plan = await planEffects(api, cues);
    await expect(
      runEffects(
        api,
        plan.entries,
        () => false,
        noop,
        async (c) => {
          done.push(c.id);
        }
      )
    ).rejects.toThrow('结果未知');
    expect(done).toEqual(['1']);
    expect(submitted).toEqual(['甲', '乙']);
    const retry = await planEffects(api, cues.slice(1));
    expect(retry.retries).toBe(1);
    await expect(
      runEffects(
        api,
        retry.entries,
        () => true,
        noop,
        async () => {}
      )
    ).rejects.toThrow('已停止');
    expect(submitted).toEqual(['甲', '乙']);
  });
});
