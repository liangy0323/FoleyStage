import type { ProductionJobEffectItem, ProductionJobMode, ProductionJobScope } from '@foleystage/shared';
import { VOICE_RATES } from '@foleystage/shared';
import type { PlannedVocalSegmentJob } from '@/types';
import { hashJson } from './schemas';

/**
 * 计算人声制作范围指纹：覆盖模型、业务空间、模式、每段待录编译指纹（含台词正文/指导/角色音色/参考干声 SHA-256）
 * 以及每段复用录音与边界。
 *
 * 关键不变量：授权音效挂接引起的 episodes.script_rev 递增不会改变该指纹；
 * 而任何角色换绑、台词修改、拆段、场景声变更或参考干声变化都会立刻改变该指纹。
 */
export const computeVocalScopeHash = (params: {
  scope: ProductionJobScope;
  segmentId: string | null;
  forceRerecord: boolean;
  mode: ProductionJobMode;
  model: string;
  workspaceId: string;
  reuseSegments: Array<{
    segmentId: string;
    firstPosition: number;
    lastPosition: number;
    sceneSound: string | null;
    reusedRequestId: string | null;
    lineSignature: Array<{
      lineId: string;
      characterId: string | null;
      voiceId: string | null;
      body: string;
      direction: string | null;
    }>;
  }>;
  recordJobs: PlannedVocalSegmentJob[];
}): string =>
  hashJson({
    v: 1,
    scope: params.scope,
    segmentId: params.segmentId,
    forceRerecord: params.forceRerecord,
    mode: params.mode,
    model: params.model,
    workspaceId: params.workspaceId,
    reuseSegments: params.reuseSegments,
    recordJobs: params.recordJobs.map((job) => ({
      segmentId: job.segmentId,
      inputHash: job.inputHash,
      sceneSound: job.sceneSound,
    })),
  });

/**
 * 计算单次确认覆盖的完整制作范围指纹（人声范围 + 授权音效清单）。
 */
export const computeApprovedScopeHash = (
  vocalScopeHash: string,
  effects: Array<Pick<ProductionJobEffectItem, 'promptKey' | 'cueIds' | 'prompt' | 'seconds'>>
): string =>
  hashJson({
    v: 1,
    vocalScopeHash,
    priceVersion: VOICE_RATES.version,
    effects: effects.map((item) => ({
      promptKey: item.promptKey,
      cueIds: item.cueIds,
      prompt: item.prompt,
      seconds: item.seconds,
    })),
  });
