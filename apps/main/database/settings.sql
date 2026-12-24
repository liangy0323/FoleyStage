-- S2 设置模块独立初始化。引用仍保存在 chat_models 与 preferences，密文绝不回传。
CREATE TABLE IF NOT EXISTS settings_secrets (
  id TEXT PRIMARY KEY,
  ciphertext BLOB NOT NULL CHECK(length(ciphertext)>0)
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
