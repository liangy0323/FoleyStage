import type { SavedVoice, SpeechAPI, SpeechJob } from '@foleystage/shared';
import { confirmDialog } from '@/composables';
import type { VoiceActorOption, VoiceDesignTrialOptions, VoiceLibraryService, VoiceTrialResult } from '@/types';
import { desktopBridge } from './desktop';

export class CancelledSpeech extends Error {}

export class SpeechTrialError extends Error {
  constructor(
    readonly job: SpeechJob,
    message?: string
  ) {
    super(message || explainJob(job));
  }
}

export const speechError = (err: unknown, fallback: string): string => {
  if (!(err instanceof Error)) return fallback;
  const message = err.message
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^(?:SpeechError|SettingsError|Error):\s*/, '')
    .trim();
  return message || fallback;
};

export const audioUrl = (bytes: Uint8Array): string =>
  URL.createObjectURL(
    new Blob([Uint8Array.from(bytes)], { type: bytes[0] === 0xff || bytes[0] === 0x49 ? 'audio/mpeg' : 'audio/wav' })
  );

export const savedVoice = (item: SavedVoice): VoiceActorOption => {
  const meta = {
    coverUrl: item.avatarUrl,
    remoteVoiceId: item.remoteId,
    previewText: item.previewText,
    previewDurationSec: item.durationMs / 1000,
    updatedAt: new Date(item.createdAt).toLocaleString(),
  };
  return {
    id: item.id,
    label: item.name,
    provider: '百炼千问',
    gender: item.gender,
    ageGroup: item.age,
    style: item.style,
    workspaceId: item.workspaceId,
    previewOnly: item.previewOnly,
    source: item.clone ? 'clone' : 'design',
    remoteVoiceId: item.remoteId,
    ...(item.clone
      ? {
          cloneMeta: {
            ...meta,
            sourceAudioName: item.clone.fileName,
            sourceAudioPath: item.clone.relativePath,
            sourceDurationSec: item.clone.durationMs / 1000,
            sourceSizeBytes: item.clone.size,
            needVolumeNormalization: item.clone.normalized,
          },
        }
      : { designMeta: { ...meta, prompt: item.prompt } }),
  };
};

export const explainJob = (job: SpeechJob): string => {
  switch (job.state) {
    case 'unknown':
      if (job.kind === 'sfx') {
        const reason =
          job.reason === 'UNTRUSTED_AUDIO_URL'
            ? '无法验证音频下载地址。'
            : job.reason === 'RECEIPT_STORAGE'
              ? '无法保存下载凭据，请检查系统安全存储。'
              : job.requestId
                ? '百炼已返回回执，但没有取得可用音频。'
                : '没有收到完整的生成结果。';
        return reason + '上次可能已计费，请核对账单后再决定是否重新生成。';
      }
      if (job.reason === 'TIMEOUT') {
        return '等待千问返回超时，结果未知（可能已计费或占用云端名额）。请查看请求详情并核对百炼账单与音色目录，系统不会自动重发。';
      }
      return '结果未知，可能已计费或占用云端名额。请查看请求详情并核对百炼账单与音色目录，系统不会自动重发。';
    case 'received':
      if (job.reason === 'DOWNLOAD_EXPIRED') {
        return '音频下载地址已过期，请核对百炼账单后决定是否重新生成。';
      }
      if (job.kind === 'sfx') {
        if (job.reason === 'INVALID_WAV') return '音频文件校验未通过。可重试下载，无需重新生成。';
        if (job.reason === 'AUDIO_STORAGE') return '音频未能写入本地。请检查工作目录权限和磁盘空间，再重试下载。';
        if (job.reason === 'DOWNLOAD_CREDENTIAL') return '无法读取下载凭据。请检查系统安全存储后重试。';
        return '音效已生成，下载未完成。重试下载不会再次生成。';
      }
      if (job.reason === 'INVALID_WAV') return '试镜音频校验失败，请重试下载，无需重新合成。';
      if (job.reason === 'AUDIO_STORAGE') return '样音保存失败，请检查工作目录权限和剩余空间，再重试下载。';
      if (job.reason === 'DOWNLOAD_CREDENTIAL') return '无法读取下载凭据。请检查系统安全存储后重试。';
      return '样音下载未完成，点击「重试下载」仅续传音频，不会重新创建音色。';
    case 'sending':
      return '相同内容正在生成，请稍候。';
    case 'failed':
      if (job.reason === 'CONNECT_FAILED') {
        return '无法连接到百炼服务（网络或代理连接失败），未扣费且未占用云端名额。请检查网络或代理后重新生成。';
      }
      if (job.reason === 'AUTH') return '百炼鉴权失败，请检查密钥和业务空间。';
      if (job.reason === 'LIMIT') return '请求受限，请检查百炼额度或稍后重试。';
      if (job.kind === 'sfx') return '音效生成失败，请核对声音描述和千问 Next 服务权限。';
      return '百炼未完成创建，未占用有效样音，请检查描述、配置或音色额度后重新生成。';
    case 'cancelled':
      return '已取消。';
    case 'ready':
      return job.hasAudio
        ? '样音已就绪'
        : '云端音色已创建，但样音未就绪。点击「重新合成试听」仅沿用该音色合成试镜，不会重复创建云端音色。';
    case 'planned':
      return '等待确认';
  }
};

export async function generateTrial(
  api: SpeechAPI,
  options: VoiceDesignTrialOptions,
  approve: typeof confirmDialog = confirmDialog
): Promise<VoiceTrialResult> {
  const input = {
    kind: 'design' as const,
    gender: options.gender,
    age: options.ageGroup,
    prompt: options.prompt,
    previewText: options.previewText,
  };

  let job: SpeechJob;
  if (options.recoverJobId) {
    options.onJob?.(options.recoverJobId);
    job = await api.recover(options.recoverJobId);
  } else {
    const repeat = options.retryJobId ? { retryJobId: options.retryJobId } : Boolean(options.regenerate);
    const plan = await api.plan(input, repeat);
    job = plan.job;
    options.onJob?.(job.id);

    if (job.state === 'planned') {
      const audition = job.kind === 'audition';
      const title = options.retryJobId
        ? '核对后重新生成音色'
        : options.regenerate
          ? '确认换一个新音色'
          : audition
            ? '确认合成试镜台词'
            : '确认创建千问音色';
      const message = options.retryJobId
        ? `百炼北京 · ${job.workspaceId}\n上一次请求结果未知，可能已计费或占用云端音色名额。请确认已核对百炼账单及音色目录；继续将发起一次新的创建请求。`
        : options.regenerate
          ? `百炼北京 · ${job.workspaceId}\n将保留当前声音描述、性别、年龄与试镜台词，新建一个千问云端音色候选。这会占用新的云端音色名额，费用以百炼实时账单为准。`
          : `百炼北京 · ${job.workspaceId}\n${plan.notice}`;
      const confirmText = options.retryJobId
        ? '确认重新生成'
        : options.regenerate
          ? '确认生成新候选'
          : audition
            ? '确认合成'
            : '确认创建';

      const ok = await approve({
        title,
        message,
        confirmText,
      });
      if (!ok) {
        await api.cancel(job.id);
        throw new CancelledSpeech();
      }
      job = await api.confirm({
        jobId: job.id,
        input,
        approveCost: true,
        ...(options.retryJobId ? { retryJobId: options.retryJobId } : {}),
      });
    }

    if (job.state === 'received' && job.reason !== 'DOWNLOAD_EXPIRED') {
      job = await api.recover(job.id);
    }
  }

  if (job.state !== 'ready' || !job.hasAudio) {
    throw new SpeechTrialError(job);
  }

  const data = await api.sample({ jobId: job.id });
  return {
    jobId: job.id,
    parentJobId: job.parentId ?? job.id,
    remoteVoiceId: job.remoteId ?? '',
    fingerprint: job.id,
    previewDurationSec: (job.durationMs ?? 0) / 1000,
    previewAudioUrl: audioUrl(data),
    createdAt: job.createdAt,
  };
}

// 只持久化卡片所需的方形缩略图，不保存用户照片原图或临时 URL。
const thumbnail = async (url: string): Promise<Uint8Array> => {
  if (!url.startsWith('blob:')) throw new Error('请选择本地图片。');
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法生成头像');
  const size = Math.min(image.naturalWidth, image.naturalHeight);
  ctx.drawImage(image, (image.naturalWidth - size) / 2, (image.naturalHeight - size) / 2, size, size, 0, 0, 160, 160);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('无法生成头像');
  return new Uint8Array(await blob.arrayBuffer());
};

export const createDesktopVoiceService = (): VoiceLibraryService => {
  let count = 0;
  const readSaved = async (id: string): Promise<VoiceActorOption> => {
    const { items } = await desktopBridge().library.voices();
    count = items.length;
    const item = items.find((row) => row.id === id);
    if (!item) throw new Error('暂时无法读取已保存的音色，请重试保存。');
    return savedVoice(item);
  };
  return {
    readOnlyProfiles: false,
    async fetchCatalog() {
      const { items, bindings: refs, presets = [] } = await desktopBridge().library.voices();
      count = items.length;
      const voices = items.map(savedVoice);
      for (const item of presets)
        voices.push({
          id: item.id,
          label: item.name,
          provider: '火山方舟',
          gender: item.gender,
          style: item.scene + ' · ' + item.language,
          source: 'preset',
          avatarUrl: item.avatarUrl,
          remoteVoiceId: item.speaker,
        });
      const bindings: Awaited<ReturnType<VoiceLibraryService['fetchCatalog']>>['bindings'] = {};
      for (const { voiceId, ...ref } of refs) (bindings[voiceId] ??= []).push(ref);
      return { voices, bindings };
    },
    async loadNextPage() {
      /* 筛选和分页使用当前目录快照。 */
    },
    getPersonalVoiceCount: () => count,
    generateDesignTrial: (options) => generateTrial(desktopBridge().speech, options, confirmDialog),
    cleanupDesignCandidates: (jobIds) => desktopBridge().speech.cleanupCandidates([...jobIds]),
    async ensurePlayableAudioUrl(voice) {
      return audioUrl(await desktopBridge().speech.sample({ voiceId: voice.id }));
    },
    async createDesignedVoice(input) {
      if (!input.jobId) throw new Error('请先生成本次试镜。');
      const id = await desktopBridge().speech.save({
        jobId: input.jobId,
        name: input.label,
        input: {
          kind: 'design',
          gender: input.gender,
          age: input.ageGroup,
          prompt: input.prompt,
          previewText: input.previewText,
        },
        profile: { gender: input.gender, age: input.ageGroup, style: '' },
      });
      return readSaved(id);
    },
    async createClonedVoice({ jobId, input, label, gender, ageGroup, style }) {
      const id = await desktopBridge().speech.save({
        jobId,
        input,
        name: label,
        profile: { gender, age: ageGroup, style },
      });
      return readSaved(id);
    },
    async updateVoiceProfile(id, patch) {
      const avatar = 'coverUrl' in patch ? (patch.coverUrl ? await thumbnail(patch.coverUrl) : null) : undefined;
      await desktopBridge().library.updateVoice({
        id,
        name: patch.label,
        gender: patch.gender,
        age: patch.ageGroup,
        style: patch.style,
        avatar,
      });
      return readSaved(id);
    },
    async deletePersonalVoices(ids) {
      const result = await desktopBridge().library.deletePersonalVoices(ids);
      count = Math.max(0, count - result.deletedIds.length);
      return result;
    },
  };
};
