import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MODEL_PRESETS, getThinkingCapability } from '@foleystage/shared';
import type {
  ChatModelSettings,
  ModelProvider,
  ServiceProxy,
  SettingsSnapshot,
  SettingsChange,
  SpeechDraft,
  ThinkingEffort,
} from '@foleystage/shared';
import type { ChatConnection, SecretCodec, SpeechConnection } from '@/types';
import { transaction } from '@/infrastructure/database';
import { verifyWorkspace } from './maintenance';
import { SettingsError, parseChange, workspaceId, httpAddress, resolveProxy, normalizeWorkRoot } from './validation';

const presetIds = Object.keys(MODEL_PRESETS) as ModelProvider[];
const proxyMode = (mode: unknown): ServiceProxy['proxyMode'] =>
  mode === 'independent' ? 'custom' : mode === 'global' ? 'global' : 'direct';
const dbMode = (service: ServiceProxy): string => (service.proxyMode === 'custom' ? 'independent' : service.proxyMode);
const independentAddress = (service: ServiceProxy): string | null =>
  service.proxyMode === 'custom' ? httpAddress(service.customProxyUrl, true) : null;
const template = (provider: ModelProvider): ChatModelSettings => {
  const [label, model, baseUrl] = MODEL_PRESETS[provider];
  return {
    id: provider,
    label,
    provider,
    model,
    baseUrl,
    preset: true,
    configured: false,
    hasKey: false,
    proxyMode: ['gemini', 'openai', 'anthropic'].includes(provider) ? 'global' : 'direct',
    customProxyUrl: '',
    effort: null,
    capability: getThinkingCapability(provider, model),
  };
};

/**
 * 主进程独占设置写入。异步加密在事务外排队，保证连续编辑按提交顺序落库。
 * 所有读取页面只接收显式挑选的公开字段，不将数据库行直接透传给页面。
 */
export class SettingsService {
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: DatabaseSync,
    private readonly codec: SecretCodec
  ) {
    const schema = readFileSync(path.resolve(__dirname, '../../../database/settings.sql'), 'utf8');
    transaction(db, () => {
      // 只扩展 S2 档位表的约束。保留已选档位、模型及所有系统密钥引用。
      const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='model_efforts'").get()?.sql;
      const widen = typeof ddl === 'string' && !ddl.includes("'xhigh'");
      if (widen) db.exec('ALTER TABLE model_efforts RENAME TO model_efforts_s2');
      db.exec(schema);
      if (widen)
        db.exec(`INSERT INTO model_efforts(model_id,model,effort)
        SELECT model_id,model,effort FROM model_efforts_s2;
        DROP TABLE model_efforts_s2;`);
    });
  }

  private preferences(): Record<string, unknown> {
    return this.db.prepare('SELECT * FROM preferences WHERE id=1').get()! as Record<string, unknown>;
  }

  /**
   * 未保存的模板仅在内存展示，读取设置不会触发首次启用。
   */
  read(): SettingsSnapshot {
    const row = this.preferences();
    const saved = this.db
      .prepare(
        `SELECT c.id,c.label,c.provider,c.preset_key,c.model,c.endpoint,c.proxy_mode,c.proxy_address,
      c.secret_ref IS NOT NULL AS has_key,e.effort FROM chat_models c
      LEFT JOIN model_efforts e ON c.id=e.model_id AND c.model=e.model ORDER BY c.sort_order,c.id`
      )
      .all();
    const models = saved.map((item): ChatModelSettings => {
      const provider = item.provider as ModelProvider;
      const model = String(item.model);
      const capability = getThinkingCapability(provider, model);
      const effort = item.effort as ThinkingEffort;
      return {
        id: String(item.id),
        label: String(item.label),
        provider,
        model,
        baseUrl: String(item.endpoint),
        preset: item.preset_key !== null,
        configured: true,
        hasKey: !!item.has_key,
        proxyMode: proxyMode(item.proxy_mode),
        customProxyUrl: String(item.proxy_address ?? ''),
        effort: capability.levels.includes(effort) ? effort : null,
        capability,
      };
    });
    return {
      models: [
        ...models.filter((m) => !m.preset),
        ...presetIds.map((id) => models.find((m) => m.id === id) ?? template(id)),
      ],
      activeModelId: row.default_chat as string | null,
      globalProxyUrl: String(row.global_proxy ?? 'http://127.0.0.1:7897'),
      speech: {
        workspaceId: String(row.workspace_id ?? ''),
        hasKey: row.speech_secret_ref !== null,
        proxyMode: proxyMode(row.speech_proxy_mode),
        customProxyUrl: String(row.speech_proxy_address ?? ''),
      },
      workRoot: String(row.work_root),
      exportFormat: row.export_format as SettingsSnapshot['exportFormat'],
      loudnessTarget: row.loudness_target as SettingsSnapshot['loudnessTarget'],
      withLrc: Boolean(row.with_lrc),
      skipStartupCheck: Boolean(row.skip_startup_check),
    };
  }

  /**
   * 失败只影响当前修改。下一项仍从最近一次提交成功的结果开始。
   */
  apply(raw: unknown): Promise<SettingsSnapshot> {
    const task = this.pending.then(async () => {
      const change = parseChange(raw);
      if (change.type === 'preferences' && change.patch.workRoot !== undefined) {
        const nextRoot = normalizeWorkRoot(change.patch.workRoot);
        if (nextRoot !== this.preferences().work_root) await verifyWorkspace(nextRoot);
      }
      const key =
        change.type === 'saveSpeech'
          ? change.draft.apiKey
          : change.type === 'addModel' || change.type === 'updateModel'
            ? change.fields.apiKey
            : undefined;
      let encrypted: Buffer | null | undefined;
      if (key !== undefined) {
        try {
          encrypted = key ? await this.codec.encrypt(key) : null;
        } catch {
          throw new SettingsError('系统安全存储不可用，未保存密钥。');
        }
      }
      return transaction(this.db, () => {
        this.write(change, encrypted);
        return this.read();
      });
    });
    this.pending = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private replaceKey(previous: string | null, encrypted: Buffer | null | undefined): string | null {
    if (encrypted === undefined) return previous;
    if (previous) this.db.prepare('DELETE FROM settings_secrets WHERE id=?').run(previous);
    if (!encrypted) return null;
    const ref = randomUUID();
    this.db.prepare('INSERT INTO settings_secrets(id,ciphertext) VALUES(?,?)').run(ref, encrypted);
    return ref;
  }

  private modelRef(id: string): string | null {
    return (this.db.prepare('SELECT secret_ref FROM chat_models WHERE id=?').get(id)?.secret_ref ?? null) as
      | string
      | null;
  }

  private find(snapshot: SettingsSnapshot, id: string): ChatModelSettings {
    const model = snapshot.models.find((item) => item.id === id);
    if (!model) throw new SettingsError('模型配置已不存在，请刷新设置。');
    return model;
  }

  private saveModel(item: ChatModelSettings, key?: Buffer | null): void {
    const baseUrl = httpAddress(item.baseUrl);
    if (!item.model) throw new SettingsError('请先填写模型 ID。');
    if (item.provider === 'ollama' && key) throw new SettingsError('本机 Ollama 无需 API Key。');
    const ref = this.replaceKey(this.modelRef(item.id), key);
    this.db
      .prepare(
        `INSERT INTO chat_models(id,label,provider,preset_key,sort_order,model,endpoint,secret_ref,proxy_mode,proxy_address)
      VALUES (?,?,?,?,(SELECT coalesce(max(sort_order),0)+1 FROM chat_models),?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET model=excluded.model,endpoint=excluded.endpoint,secret_ref=excluded.secret_ref,
      proxy_mode=excluded.proxy_mode,proxy_address=excluded.proxy_address`
      )
      .run(
        item.id,
        item.label,
        item.provider,
        item.preset ? item.provider : null,
        item.model,
        baseUrl,
        ref,
        dbMode(item),
        independentAddress(item)
      );
  }

  private write(change: SettingsChange, key: Buffer | null | undefined): void {
    const state = this.read();
    const db = this.db;
    switch (change.type) {
      case 'globalProxy':
        db.prepare('UPDATE preferences SET global_proxy=? WHERE id=1').run(
          change.url ? httpAddress(change.url, true) : ''
        );
        return;
      case 'preferences': {
        const p = { ...state, ...change.patch };
        if (normalizeWorkRoot(p.workRoot) !== state.workRoot) {
          db.prepare(
            "INSERT OR IGNORE INTO asset_roots SELECT id,? FROM assets WHERE relative_path NOT LIKE 'builtin/%'"
          ).run(state.workRoot);
          db.exec('UPDATE preferences SET cache_cleared_at=NULL WHERE id=1');
        }
        db.prepare(
          `UPDATE preferences SET work_root=?,export_format=?,loudness_target=?,with_lrc=?,skip_startup_check=? WHERE id=1`
        ).run(
          normalizeWorkRoot(p.workRoot),
          p.exportFormat,
          p.loudnessTarget,
          Number(p.withLrc),
          Number(p.skipStartupCheck)
        );
        return;
      }
      case 'saveSpeech': {
        const draft = change.draft;
        const workspace = workspaceId(draft.workspaceId);
        resolveProxy(draft, state.globalProxyUrl);
        const ref = this.replaceKey(this.preferences().speech_secret_ref as string | null, key);
        if (!ref) throw new SettingsError('请填写百炼 API Key。');
        db.prepare(
          `UPDATE preferences SET workspace_id=?,speech_secret_ref=?,speech_proxy_mode=?,speech_proxy_address=? WHERE id=1`
        ).run(workspace, ref, dbMode(draft), independentAddress(draft));
        return;
      }
      case 'addModel': {
        const label = change.label || change.fields.model;
        if (state.models.some((m) => m.label.toLowerCase() === label.toLowerCase()))
          throw new SettingsError('模型名称已存在，请更换显示名称。');
        const id = 'model-' + randomUUID();
        this.saveModel({ ...template(change.provider), ...change.fields, id, label, preset: false }, key);
        if (!state.models.some((m) => !m.preset))
          db.prepare('UPDATE preferences SET default_chat=? WHERE id=1').run(id);
        return;
      }
    }
    const current = this.find(state, change.id);
    switch (change.type) {
      case 'activateModel':
        if (!current.configured) this.saveModel(current);
        db.prepare('UPDATE preferences SET default_chat=? WHERE id=1').run(current.id);
        return;
      case 'updateModel': {
        const next = { ...current, ...change.fields };
        const endpointChanged = httpAddress(next.baseUrl) !== current.baseUrl;
        if (endpointChanged && current.hasKey && key === undefined)
          throw new SettingsError('接口地址已更改，请重新填写或清除密钥。');
        this.saveModel(next, key);
        if (current.model !== next.model || endpointChanged)
          db.prepare('DELETE FROM model_efforts WHERE model_id=?').run(current.id);
        return;
      }
      case 'setEffort':
        if (change.model !== current.model) throw new SettingsError('模型已更改，请刷新后再调整思考强度。');
        if (change.effort && !current.capability.levels.includes(change.effort))
          throw new SettingsError('当前模型不支持此思考档位。');
        if (!current.configured && change.effort) this.saveModel(current);
        if (change.effort === null) db.prepare('DELETE FROM model_efforts WHERE model_id=?').run(current.id);
        else
          db.prepare(
            `INSERT INTO model_efforts(model_id,model,effort) VALUES (?,?,?)
          ON CONFLICT(model_id) DO UPDATE SET model=excluded.model,effort=excluded.effort`
          ).run(current.id, current.model, change.effort);
        return;
      case 'removeModel':
        if (current.preset) throw new SettingsError('预设模型不可移除。');
        if (
          state.activeModelId === current.id &&
          !state.models.some((m) => !m.preset && m.id !== current.id) &&
          state.models.some((m) => m.preset && m.configured) &&
          !this.find(state, 'deepseek').configured
        )
          this.saveModel(template('deepseek'));
        this.replaceKey(this.modelRef(current.id), null);
        db.prepare('DELETE FROM chat_models WHERE id=?').run(current.id);
    }
  }

  private async decrypt(ref: string | null): Promise<string> {
    if (!ref) throw new SettingsError('请先填写 API Key。');
    const row = this.db.prepare('SELECT ciphertext FROM settings_secrets WHERE id=?').get(ref);
    if (row?.ciphertext instanceof Uint8Array) {
      try {
        return await this.codec.decrypt(Buffer.from(row.ciphertext));
      } catch {
        /* 仅返回可公开的恢复建议 */
      }
    }
    throw new SettingsError('本机无法解密当前密钥，请重新填写。');
  }

  /**
   * 只供主进程内部按次读取，解析过程中始终使用同一份模型、代理和密钥快照。
   */
  async chatConnection(id?: string): Promise<ChatConnection> {
    await this.pending;
    const state = this.read();
    const current = this.find(state, id ?? state.activeModelId ?? '');
    if (!current.model) throw new SettingsError('请先填写模型 ID。');
    const proxyUrl = resolveProxy(current, state.globalProxyUrl);
    const apiKey = current.provider === 'ollama' ? '' : await this.decrypt(this.modelRef(current.id));
    return { ...current, proxyUrl, apiKey };
  }

  /**
   * 传入草稿时只验证草稿，不写回配置或触发合成。
   */
  async speechConnection(draft?: SpeechDraft): Promise<SpeechConnection> {
    await this.pending;
    const state = this.read();
    const input = draft ?? state.speech;
    const workspace = workspaceId(input.workspaceId);
    const proxyUrl = resolveProxy(input, state.globalProxyUrl);
    const apiKey = draft?.apiKey ?? (await this.decrypt(this.preferences().speech_secret_ref as string | null));
    if (!apiKey) throw new SettingsError('请填写百炼 API Key。');
    return {
      workspaceId: workspace,
      proxyMode: input.proxyMode,
      customProxyUrl: input.customProxyUrl,
      apiKey,
      proxyUrl,
    };
  }
}
