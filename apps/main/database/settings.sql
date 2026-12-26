-- S2 设置模块独立初始化。引用仍保存在 chat_models 与 preferences，密文绝不回传。
CREATE TABLE IF NOT EXISTS settings_secrets (
  id TEXT PRIMARY KEY,
  ciphertext BLOB NOT NULL CHECK(length(ciphertext)>0)
) STRICT;

-- 与方舟合成凭据分开保存。只记录与 Seed-TTS 2.0 音色目录匹配的公开样例。
CREATE TABLE IF NOT EXISTS ark_speaker_samples (
  voice_id TEXT PRIMARY KEY,
  sample_url TEXT,
  avatar_url TEXT
) STRICT;

-- 仅保存方舟音频生成凭据。不可与聊天服务、豆包复刻或试验台互相借用。
CREATE TABLE IF NOT EXISTS ark_speech_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  secret_ref TEXT NOT NULL UNIQUE REFERENCES settings_secrets(id) DEFERRABLE INITIALLY DEFERRED,
  proxy_mode TEXT NOT NULL CHECK(proxy_mode IN ('direct','global','independent')),
  proxy_address TEXT,
  CHECK((proxy_mode='independent')=(proxy_address IS NOT NULL))
) STRICT;

-- 缺行表示跟随模型默认。更换型号或删除配置时清理，绝不向新型号继承。
CREATE TABLE IF NOT EXISTS model_efforts (
  model_id TEXT PRIMARY KEY REFERENCES chat_models(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  effort TEXT NOT NULL CHECK(effort IN ('off','on','low','medium','high','xhigh','max'))
) STRICT;

-- 仅在工作根目录变更时固定既有资产的来源，不移动文件。
CREATE TABLE IF NOT EXISTS asset_roots (
  asset_id TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  work_root TEXT NOT NULL
) STRICT;
