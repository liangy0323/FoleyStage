import { readArkSample } from './ark-samples';
import { findArkPreset } from './ark-presets';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import {
  detectVoicePromptConflict,
  type SpeechCandidateCleanupResult,
  type SpeechInput,
  type SpeechJob,
  type SpeechPlan,
} from '@foleystage/shared';
import type { SecretCodec, SpeechConnection, SpeechManifest, SpeechReceipt, SpeechRow, SpeechTransport } from '@/types';
import type { SettingsService } from '@/modules/settings';
import { readPreview, resolveProxy } from '@/modules/settings';
import { taskStatus } from '@/infrastructure/jobs';
import { inspectClone, normalizeQwenWav, SpeechError, waveInfo } from '@/infrastructure/audio';
import { readAudio, storeAudio } from '@/infrastructure/storage';
import { cleanupUnadoptedDesignCandidates } from './cloud-delete';
import { generate, isPreConnectNetworkError, PLUS, qwenTransport } from './qwen';
import {
  SpeechLedger,
  confirmSchema,
  describe,
  identity,
  inputSchema,
  manifestOf,
  publicJob,
  receiptOf,
  requestHash,
  sampleSchema,
} from './jobs';
import { saveCandidate } from './save';

/** 单独的千问服务，不向聊天工具暴露报价确认、上传或重放能力。 */
export class SpeechService {
  private ledger: SpeechLedger;
  private active = new Map<string, AbortController>();
  private closing = false;

  constructor(
    private db: DatabaseSync,
    private settings: Pick<SettingsService, 'read' | 'speechConnection'>,
    private codec: SecretCodec,
    private client: SpeechTransport = qwenTransport
  ) {
    this.ledger = new SpeechLedger(db);
  }

  history(): SpeechJob[] {
    return this.ledger.history();
  }

  cancel(raw: unknown): boolean {
    const id = z.uuid().parse(raw);
    const active = this.active.get(id);
    if (active) {
      active.abort();
      return true;
    }
    return this.ledger.cancel(id);
  }

  dispose(): void {
    this.closing = true;
    for (const controller of this.active.values()) controller.abort();
  }

  private voice(id: string): string {
    const row = this.db
      .prepare(
        'SELECT remote_id,workspace_id,model FROM voices WHERE id=? AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions) AND archived_at IS NULL'
      )
      .get(id);
    if (!row || row.model !== PLUS || (row.workspace_id && row.workspace_id !== this.ledger.settings().workspace))
      throw new SpeechError('音色不可用，请检查业务空间或重新选声。');
    return String(row.remote_id);
  }

  private audition(
    parent: SpeechRow,
    text: string,
    original: SpeechInput,
    settings: string,
    regenerate = false
  ): SpeechRow {
    const input = { kind: 'audition' as const, voiceId: parent.id, previewText: text };
    const previous = this.ledger.previous('audition', identity(input, parent.remote_id!));
    if (previous && (!regenerate || previous.state !== 'ready')) return previous;
    return this.ledger.create(
      input,
      {
        schemaVersion: 1,
        settings,
        requestHash: requestHash(original),
        voice: parent.remote_id!,
        previousId: previous?.id,
      },
      parent
    );
  }

  /** 预检文件只在内存进行。计划里只有摘要和费用，不保存未授权的干声。 */
  async plan(raw: unknown, repeat: unknown = false): Promise<SpeechPlan> {
    const input = inputSchema.parse(raw);
    if (input.kind === 'design') {
      const conflict = detectVoicePromptConflict(input.gender, input.age, input.prompt);
      if (conflict.hasConflict && conflict.message) {
        throw new SpeechError(conflict.message);
      }
    }
    const request = z.union([z.boolean(), z.strictObject({ retryJobId: z.uuid() })]).parse(repeat);
    const retryJobId = typeof request === 'object' ? request.retryJobId : undefined;
    const regenerate = request === true;
    const source = input.kind === 'clone' ? await inspectClone(input) : undefined;
    const { workspace, signature } = this.ledger.settings();
    if (!workspace || !this.settings.read().speech.hasKey) throw new SpeechError('请先保存百炼千问配置。');
    const voice = input.kind === 'audition' ? this.voice(input.voiceId) : undefined;
    const previous = this.ledger.previous(input.kind, identity(input, voice));
    if (retryJobId) {
      if (
        (input.kind !== 'sfx' && input.kind !== 'design') ||
        previous?.id !== retryJobId ||
        (previous.state !== 'unknown' && previous.state !== 'received') ||
        this.active.has(retryJobId)
      )
        throw new SpeechError('上次生成状态已改变，请重新查看结果。');
    } else if (previous) {
      if (previous.state !== 'ready') return describe(previous);
      if (input.kind === 'clone' || (input.kind === 'design' && !previous.result_asset_id && !regenerate))
        return describe(this.audition(previous, input.previewText, input, signature, regenerate));
      if (!regenerate) return describe(previous);
    }
    const manifest: SpeechManifest = {
      schemaVersion: 1,
      settings: signature,
      requestHash: requestHash(input),
      source,
      voice,
      retryJobId,
      previousId: previous?.id,
    };
    return describe(this.ledger.create(input, manifest));
  }

  async confirm(raw: unknown): Promise<SpeechJob> {
    const { jobId, input, consentToUpload, retryJobId } = confirmSchema.parse(raw);
    const row = this.ledger.row(jobId);
    const manifest = manifestOf(row);
    if (manifest.requestHash !== requestHash(input)) throw new SpeechError('内容已改变，请重新确认。');
    if (row.state !== 'planned') return publicJob(row);
    if (retryJobId !== manifest.retryJobId || (retryJobId && this.active.has(retryJobId)))
      throw new SpeechError('请先核对上一次生成任务并确认风险后再重试。');
    if (row.kind === 'clone' && !consentToUpload) throw new SpeechError('上传前请确认本人原声或已获得授权。');
    if (this.closing || this.active.has(jobId)) throw new SpeechError('任务正在处理或已停止。');
    const controller = new AbortController();
    this.active.set(jobId, controller);
    try {
      const config = await this.settings.speechConnection();
      const state = this.ledger.settings();
      if (
        state.signature !== manifest.settings ||
        config.workspaceId !== row.workspace_id ||
        (row.kind !== 'sfx' && Date.now() >= row.expires_at)
      )
        throw new SpeechError('配置已变更或报价过期，请重新确认。');
      const receipt: SpeechReceipt = {};
      if (row.kind === 'clone' && input.kind === 'clone') {
        receipt.sourceId = await storeAudio(
          this.db,
          state.root,
          'voices/' + row.id,
          Buffer.from(input.audio),
          input.fileName.split('.').pop()!.toLowerCase()
        );
      }
      if (input.kind === 'audition' && this.voice(input.voiceId) !== manifest.voice)
        throw new SpeechError('音色已变更。');
      const effective: SpeechInput =
        row.parent_id && 'previewText' in input
          ? { kind: 'audition', voiceId: row.parent_id, previewText: input.previewText }
          : input;
      const result = await this.send(row, config, effective, receipt, controller.signal);
      if (
        row.kind !== 'clone' ||
        input.kind !== 'clone' ||
        result.state !== 'ready' ||
        controller.signal.aborted ||
        this.closing ||
        Date.now() >= row.expires_at ||
        state.signature !== this.ledger.settings().signature
      )
        return publicJob(result);
      const next = this.audition(result, input.previewText, input, state.signature);
      if (next.state !== 'planned') return publicJob(next);
      this.active.set(next.id, controller);
      try {
        return publicJob(
          await this.send(
            next,
            config,
            { kind: 'audition', voiceId: result.id, previewText: input.previewText },
            {},
            controller.signal
          )
        );
      } finally {
        this.active.delete(next.id);
      }
    } finally {
      this.active.delete(jobId);
    }
  }

  private async send(
    row: SpeechRow,
    config: SpeechConnection,
    input: SpeechInput,
    receipt: SpeechReceipt,
    signal: AbortSignal
  ): Promise<SpeechRow> {
    const manifest = manifestOf(row);
    if (signal.aborted) {
      this.ledger.cancel(row.id);
      return this.ledger.row(row.id);
    }
    const startedAt = Date.now();
    taskStatus(
      { clone: '正在提交音色复刻', audition: '正在提交试镜合成', design: '正在提交音色设计', sfx: '正在提交音效生成' }[
        input.kind
      ]
    );
    this.ledger.claim(row, receipt);
    let requestId: string | null = null;
    try {
      taskStatus(
        {
          clone: '正在等待千问复刻',
          audition: '正在等待千问生成',
          design: '正在等待千问生成',
          sfx: '正在等待千问生成',
        }[input.kind]
      );
      const reply = await generate(
        this.client,
        config,
        row.id,
        input,
        manifest.voice,
        manifest.source?.mime,
        AbortSignal.any([
          signal,
          AbortSignal.timeout(input.kind === 'sfx' ? Math.max(120000, input.seconds * 3000) : 100000),
        ])
      );
      const waitReceiptMs = Math.max(0, Date.now() - startedAt);
      requestId = reply.requestId;
      receipt.usage = reply.usage;
      receipt.httpStatus = reply.httpStatus ?? null;
      receipt.timings = { waitReceiptMs, totalMs: waitReceiptMs };
      if (reply.error)
        return this.ledger.record(
          row,
          reply.error === 'UNKNOWN' ? 'unknown' : 'failed',
          { ...receipt, reason: reply.reason ?? reply.error },
          requestId
        );
      if (reply.url) {
        receipt.sealed = (await this.codec.encrypt(reply.url)).toString('base64');
        receipt.expires = reply.expires;
      }
      const received = this.ledger.record(row, 'received', receipt, requestId, reply.remoteId);
      if (received.state !== 'received') return received;
      if (reply.remoteId) {
        if (row.kind === 'design' && reply.wav) {
          try {
            taskStatus('正在获取试听音频');
            const saveStart = Date.now();
            const wav = normalizeQwenWav(reply.wav);
            receipt.durationMs = Math.round(waveInfo(wav).seconds * 1000);
            taskStatus('正在保存试听结果');
            const asset = await storeAudio(this.db, this.ledger.settings().root, 'voices/' + row.id, wav);
            const saveMs = Math.max(0, Date.now() - saveStart);
            receipt.timings = { waitReceiptMs, saveMs, totalMs: Math.max(0, Date.now() - startedAt) };
            return this.ledger.ready(received, asset, receipt);
          } catch {
            receipt.reason = 'PREVIEW_MISSING';
          }
        }
        if (row.kind === 'design') receipt.reason = 'PREVIEW_MISSING';
        return this.ledger.ready(received, null, receipt);
      }
      if (signal.aborted) return received;
      return await this.download(received, signal);
    } catch (error) {
      if (this.closing) return { ...row, state: 'unknown' as const };
      const latest = this.ledger.row(row.id);
      if (latest.state !== 'sending') return latest;
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      receipt.timings = { waitReceiptMs: elapsedMs, totalMs: elapsedMs };
      if (!signal.aborted && isPreConnectNetworkError(error)) {
        return this.ledger.record(row, 'failed', { ...receipt, reason: 'CONNECT_FAILED' }, requestId);
      }
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return this.ledger.record(
        row,
        'unknown',
        { ...receipt, reason: requestId ? 'RECEIPT_STORAGE' : isTimeout && !signal.aborted ? 'TIMEOUT' : 'UNKNOWN' },
        requestId
      );
    }
  }

  /** 重启或断网只允许重新下载，不接收待合成文本，不能重新生成。 */
  async recover(raw: unknown): Promise<SpeechJob> {
    const row = this.ledger.row(z.uuid().parse(raw));
    if (row.state !== 'received') return publicJob(row);
    if (row.workspace_id !== this.ledger.settings().workspace) throw new SpeechError('请先切回原百炼业务空间。');
    if (this.active.has(row.id)) throw new SpeechError('正在处理本次回执。');
    if (row.remote_id)
      return publicJob(
        this.ledger.ready(row, null, {
          ...receiptOf(row),
          reason: row.kind === 'design' ? 'PREVIEW_MISSING' : undefined,
        })
      );
    const controller = new AbortController();
    this.active.set(row.id, controller);
    try {
      return publicJob(await this.download(row, controller.signal));
    } finally {
      this.active.delete(row.id);
    }
  }

  private proxy(): string | null {
    const settings = this.settings.read();
    return resolveProxy(settings.speech, settings.globalProxyUrl);
  }

  private async download(row: SpeechRow, signal: AbortSignal): Promise<SpeechRow> {
    const receipt = receiptOf(row);
    if (!receipt.sealed || (receipt.expires && receipt.expires * 1000 <= Date.now())) {
      throw new SpeechError('下载地址已过期，请核对百炼回执，不会自动重新生成。');
    }
    const root = this.ledger.settings().root;
    let reason = 'DOWNLOAD_CREDENTIAL';
    const downloadStart = Date.now();
    try {
      const url = await this.codec.decrypt(Buffer.from(receipt.sealed, 'base64'));
      reason = 'DOWNLOAD';
      taskStatus('正在获取试听音频');
      const bytes = await this.client.download(
        url,
        this.proxy(),
        AbortSignal.any([signal, AbortSignal.timeout(60000)])
      );
      signal.throwIfAborted();
      const downloadMs = Math.max(0, Date.now() - downloadStart);
      reason = 'INVALID_WAV';
      const saveStart = Date.now();
      const data = normalizeQwenWav(bytes, row.kind === 'sfx' ? receipt.usage?.duration : undefined);
      const { seconds, wave } = waveInfo(data, row.kind === 'sfx');
      taskStatus('正在保存试听结果');
      reason = 'AUDIO_STORAGE';
      const durationMs = Math.round(seconds * 1000);
      const asset = await storeAudio(
        this.db,
        root,
        row.kind === 'sfx' ? 'projects/_library' : 'voices/' + (row.parent_id ?? row.id),
        data
      );
      const saveMs = Math.max(0, Date.now() - saveStart);
      return this.ledger.ready(row, asset, {
        usage: receipt.usage,
        httpStatus: receipt.httpStatus ?? null,
        timings: {
          ...receipt.timings,
          downloadMs,
          saveMs,
          totalMs: (receipt.timings?.waitReceiptMs ?? 0) + downloadMs + saveMs,
        },
        durationMs,
        wave,
      });
    } catch {
      if (this.closing) return row;
      this.db
        .prepare("UPDATE generation_jobs SET receipt_json=? WHERE id=? AND state='received'")
        .run(JSON.stringify({ ...receipt, reason }), row.id);
      return this.ledger.row(row.id);
    }
  }

  async sample(raw: unknown): Promise<Buffer> {
    const target = sampleSchema.parse(raw);
    const { root } = this.ledger.settings();
    if ('jobId' in target) {
      const row = this.ledger.row(target.jobId);
      if (row.state !== 'ready' || !row.result_asset_id) throw new SpeechError('候选样音尚不可用。');
      return readAudio(this.db, root, row.result_asset_id);
    }
    const row = this.db
      .prepare(
        'SELECT kind,sample_asset_id FROM voices WHERE id=? AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions) AND archived_at IS NULL'
      )
      .get(target.voiceId);
    if (findArkPreset(target.voiceId)) return readArkSample(this.db, root, target.voiceId);
    if (row?.kind === 'builtin' && !row.sample_asset_id) {
      return readPreview(root, target.voiceId).catch(() => {
        throw new SpeechError('旧版音色样音已移除。');
      });
    }
    if (!row) throw new SpeechError('音色已移除。');
    if (!row.sample_asset_id) throw new SpeechError('未找到本地样音。');
    return readAudio(this.db, root, String(row.sample_asset_id));
  }

  /** 只读取已完成的本地音效，下载不触发恢复、重新生成或入库。 */
  async sfxDownload(raw: unknown): Promise<{ bytes: Buffer; fileName: string }> {
    const { jobId, name } = z.strictObject({ jobId: z.uuid(), name: z.string().max(128).optional() }).parse(raw);
    const job = this.ledger.row(jobId);
    if (job.kind !== 'sfx' || job.state !== 'ready' || !job.result_asset_id)
      throw new SpeechError('这条音效还不能下载，请先完成试听。');
    const bytes = await readAudio(this.db, this.ledger.settings().root, job.result_asset_id);
    waveInfo(bytes);
    const saved = this.db.prepare('SELECT name FROM library_items WHERE job_id=? AND removed_at IS NULL').get(jobId);
    const label = name?.trim() || String(saved?.name ?? '');
    const base = [...label]
      .slice(0, 60)
      .map((char) => (char.charCodeAt(0) < 32 ? ' ' : char))
      .join('')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .trim()
      .replace(/\.wav$/i, '')
      .replace(/^[. ]+|[. ]+$/g, '');
    const fallback = '千问音效-' + jobId.slice(0, 8);
    const fileName = (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(base) ? fallback : base) + '.wav';
    return { bytes, fileName };
  }

  save(raw: unknown): Promise<string> {
    return saveCandidate(this.ledger, raw);
  }

  cleanupCandidates(raw: unknown): Promise<SpeechCandidateCleanupResult> {
    return cleanupUnadoptedDesignCandidates(this.db, raw, this.settings, this.client);
  }
}
