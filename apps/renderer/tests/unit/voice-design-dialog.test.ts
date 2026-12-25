import { describe, expect, it } from '@rstest/core';
import type { SpeechAPI, SpeechJob } from '@foleystage/shared';
import {
  CancelledSpeech,
  explainJob,
  generateTrial,
  SpeechTrialError,
} from '@/services/modules/desktop-voice';

const makeJob = (patch: Partial<SpeechJob> = {}): SpeechJob => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'design',
  state: 'ready',
  workspaceId: 'ws-test',
  model: 'qwen-audio-3.1-tts-plus',
  createdAt: 1700000000000,
  expiresAt: Date.now() + 60_000,
  parentId: null,
  requestId: 'req-123',
  remoteId: 'remote-1',
  hasAudio: true,
  durationMs: 3200,
  estimatedMicros: 0,
  actualMicros: null,
  usage: {},
  reason: null,
  ...patch,
});

describe('S7-032 desktop-voice 试听与五态恢复适配', () => {
  it('generateTrial 完整透传 gender 与 age，并支持换一个(regenerate)、核对后重发(retryJobId)与免费续传(recoverJobId)', async () => {
    const planCalls: Array<{ input: unknown; repeat: unknown }> = [];
    const confirmCalls: unknown[] = [];
    const recoverCalls: string[] = [];
    const prompts: string[] = [];

    const api = {
      async plan(input: unknown, repeat?: unknown) {
        planCalls.push({ input, repeat });
        return {
          job: makeJob({ state: 'planned', hasAudio: false }),
          estimatedMicros: 0,
          notice: '创建音色',
          needsConsent: false,
        };
      },
      async confirm(payload: unknown) {
        confirmCalls.push(payload);
        return makeJob({ state: 'ready', hasAudio: true });
      },
      async recover(id: string) {
        recoverCalls.push(id);
        return makeJob({ id, state: 'ready', hasAudio: true });
      },
      async sample() {
        return new Uint8Array(64);
      },
      async cancel() {
        return true;
      },
    } as unknown as SpeechAPI;

    const approve = async (opts: { title: string }) => {
      prompts.push(opts.title);
      return true;
    };

    // 1. 普通生成透传 gender + age
    await generateTrial(
      api,
      {
        prompt: '低沉克制',
        previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。',
        gender: 'male',
        ageGroup: 'middle',
      },
      approve as never
    );
    expect(planCalls[0].input).toMatchObject({ kind: 'design', gender: 'male', age: 'middle', prompt: '低沉克制' });
    expect(prompts[0]).toBe('确认创建千问音色');

    // 2. 换一个 -> 透传 regenerate = true 与独立确认标题
    await generateTrial(
      api,
      {
        prompt: '低沉克制',
        previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。',
        gender: 'male',
        ageGroup: 'middle',
        regenerate: true,
      },
      approve as never
    );
    expect(planCalls[1].repeat).toBe(true);
    expect(prompts[1]).toBe('确认换一个新音色');

    // 3. 核对后重新生成 -> 透传 retryJobId 至 plan 与 confirm
    const unknownId = '00000000-0000-4000-8000-000000000099';
    await generateTrial(
      api,
      {
        prompt: '低沉克制',
        previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。',
        gender: 'male',
        ageGroup: 'middle',
        retryJobId: unknownId,
      },
      approve as never
    );
    expect(planCalls[2].repeat).toEqual({ retryJobId: unknownId });
    expect(confirmCalls[2]).toMatchObject({ retryJobId: unknownId });
    expect(prompts[2]).toBe('核对后重新生成音色');

    // 4. 重试下载 -> 仅调用 recover，不触发 plan/confirm
    const planCountBefore = planCalls.length;
    const confirmCountBefore = confirmCalls.length;
    await generateTrial(
      api,
      {
        prompt: '低沉克制',
        previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。',
        gender: 'male',
        ageGroup: 'middle',
        recoverJobId: '00000000-0000-4000-8000-000000000077',
      },
      approve as never
    );
    expect(planCalls.length).toBe(planCountBefore);
    expect(confirmCalls.length).toBe(confirmCountBefore);
    expect(recoverCalls).toEqual(['00000000-0000-4000-8000-000000000077']);
  });

  it('unknown 或取消时准确抛出 SpeechTrialError / CancelledSpeech，五态说明文案清晰', async () => {
    const unknownJob = makeJob({ state: 'unknown', hasAudio: false, reason: 'TIMEOUT' });
    const api = {
      async plan() {
        return { job: unknownJob, estimatedMicros: 0, notice: '', needsConsent: false };
      },
      async cancel() {
        return true;
      },
    } as unknown as SpeechAPI;

    let caught: unknown;
    try {
      await generateTrial(
        api,
        { prompt: '低沉克制', previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。', gender: 'male', ageGroup: 'young' },
        (async () => true) as never
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpeechTrialError);
    expect((caught as SpeechTrialError).job.state).toBe('unknown');

    expect(explainJob(makeJob({ state: 'failed', reason: 'CONNECT_FAILED' }))).toContain('未扣费');
    expect(explainJob(unknownJob)).toContain('超时');
    expect(explainJob(makeJob({ state: 'ready', hasAudio: false }))).toContain('重新合成试听');
    expect(explainJob(makeJob({ state: 'received', hasAudio: false }))).toContain('重试下载');

    // 取消确认抛出 CancelledSpeech 并调用 cancel
    let cancelledId = '';
    const cancelApi = {
      async plan() {
        return { job: makeJob({ state: 'planned', hasAudio: false }), estimatedMicros: 0, notice: '', needsConsent: false };
      },
      async cancel(id: string) {
        cancelledId = id;
        return true;
      },
    } as unknown as SpeechAPI;
    await expect(
      generateTrial(
        cancelApi,
        { prompt: '低沉克制', previewText: '旧钟停下的时候，窗外的雨声也跟着停了下来。', gender: 'male', ageGroup: 'young' },
        (async () => false) as never
      )
    ).rejects.toBeInstanceOf(CancelledSpeech);
    expect(cancelledId).toBe('00000000-0000-4000-8000-000000000001');
  });
});
