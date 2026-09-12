import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DATA_DIR, formatBytes } from './util';
import type { FileMeta } from './types';
import type { DanjingAccessScope } from './authz';

fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.resolve(DATA_DIR, 'metadata.db');
export const db = new DatabaseSync(DB_PATH);

// 性能调优（面向 300-400 人并发）：
//  WAL：读写不互锁；synchronous=NORMAL：WAL 下安全且快；cache_size：64MB 页缓存；temp 进内存。
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA cache_size = -64000;
  PRAGMA temp_store = MEMORY;
`);

// 预编译语句缓存：node:sqlite 的 prepare 每次调用都会重新编译 SQL。
// 每请求热路径（会话校验、RBAC scope、数据集列表）复用同一语句对象，
// 避免高并发下重复编译的 CPU 开销。语句绑定到本进程唯一的 db 连接，随进程存活。
const stmtCache = new Map<string, StatementSync>();
export const cachedPrepare = (sql: string): StatementSync => {
  let stmt = stmtCache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    stmtCache.set(sql, stmt);
  }
  return stmt;
};

// 标注状态：0原始 1未完成 2工作中 3已完成
export const STATUS_LABEL: Record<number, string> = {
  0: '原始',
  1: '未完成',
  2: '工作中',
  3: '已完成',
};

export type DanjingDataUsage = 'training' | 'inference' | 'prediction_result';

// 单井工作簿统一存储；data_usage 把训练/标注数据、推理输入、推理结果严格隔离。
db.exec(`
  CREATE TABLE IF NOT EXISTS danjing_dataset (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    format         TEXT,
    size_bytes     INTEGER,
    created_at     TEXT NOT NULL,
    stored_file    TEXT NOT NULL,
    status         INTEGER NOT NULL DEFAULT 0,
    locked_by      TEXT,
    lock_expire_at TEXT,
    project        TEXT,
    created_by     INTEGER,
    data_usage     TEXT NOT NULL DEFAULT 'training',
    source_job_id  TEXT,
    source_dataset_id INTEGER
  );
`);

// 地震/切片等文件型数据集元数据（plan §7.2）：具备 owner + project 归属，供 RBAC 授权。
db.exec(`
  CREATE TABLE IF NOT EXISTS file_dataset (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    category    TEXT NOT NULL,
    filename    TEXT NOT NULL,
    project     TEXT,
    created_by  INTEGER,
    size_bytes  INTEGER,
    created_at  TEXT NOT NULL,
    UNIQUE (category, filename)
  );
  CREATE INDEX IF NOT EXISTS idx_file_dataset_project_creator
    ON file_dataset(category, project, created_by);
`);

// 地震体解析记录（地震相功能 §6）：SEG-Y 上传后的一次性解析任务，
// sha1 为体缓存目录键（data01/seismic-cache/<sha1>/），文件删除时级联清理。
db.exec(`
  CREATE TABLE IF NOT EXISTS seismic_cubes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    filename    TEXT NOT NULL,
    sha1        TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'parsing',  -- parsing | ready | error
    progress    REAL NOT NULL DEFAULT 0,
    meta        TEXT,                              -- CubeMeta JSON（ready 后）
    error       TEXT,
    project     TEXT,
    created_by  INTEGER,
    created_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_seismic_cubes_filename ON seismic_cubes(filename);
`);

// 地震相剖面标注（地震相功能 §6）：点/线/多边形/完备区矢量形状。
// section = {kind:'il'|'xl',pos} | {kind:'path',points:[[il,xl],…]}；
// geometry = [[traceX, twtMs], …]（traceX：il 剖面存 xline 号 / xl 剖面存 inline 号 / path 存道序号）。
db.exec(`
  CREATE TABLE IF NOT EXISTS seismic_annotations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    filename    TEXT NOT NULL,
    kind        TEXT NOT NULL,                     -- point | line | polygon | roi
    section     TEXT NOT NULL,
    geometry    TEXT NOT NULL,
    sf          TEXT,                              -- 观察属性 JSON（roi 为空）
    confidence  REAL,
    certainty   TEXT,                              -- 确定 | 较确定 | 存疑（确认前必填）
    status      TEXT NOT NULL DEFAULT 'draft',     -- draft | confirmed
    description TEXT,
    project     TEXT,
    created_by  INTEGER,
    created_at  TEXT NOT NULL,
    updated_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_seismic_annotations_filename ON seismic_annotations(filename);
`);

// 用户表（最小登录系统）
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name  TEXT,
    created_at    TEXT NOT NULL
  );
`);

// 会话表
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token       TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL
  );
`);

// 全局亚相→微相规则组（列序 = group sort_order；组内微相序 = micro sort_order；成功导入时整体替换）
db.exec(`
  CREATE TABLE IF NOT EXISTS annotation_subphase_rule_groups (
    sort_order INTEGER NOT NULL PRIMARY KEY,
    sub_phase  TEXT NOT NULL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS annotation_subphase_rule_microphases (
    group_order INTEGER NOT NULL,
    sort_order  INTEGER NOT NULL,
    name        TEXT NOT NULL,
    PRIMARY KEY (group_order, sort_order)
  );
`);

/**
 * 相名称 → 唯一 HEX 全局注册表（微相/亚相/相共用）。
 * name 规范化后唯一；hex 唯一；seq 为分配顺序，保证重启后同序号生成同色。
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS facies_color_registry (
    name TEXT PRIMARY KEY NOT NULL,
    hex  TEXT NOT NULL UNIQUE,
    seq  INTEGER NOT NULL UNIQUE
  );
`);

// 单井机器学习任务、指标、模型与批量推理。
// Express/SQLite 是任务状态唯一数据源；Python Worker 仅通过租约接口读写状态。
db.exec(`
  CREATE TABLE IF NOT EXISTS training_jobs (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    project           TEXT NOT NULL,
    config_json       TEXT NOT NULL,
    label_map_json    TEXT NOT NULL DEFAULT '{}',
    preflight_mode    TEXT NOT NULL DEFAULT 'strict',
    status            TEXT NOT NULL,
    stage             TEXT NOT NULL,
    progress          REAL NOT NULL DEFAULT 0,
    latest_message    TEXT,
    created_by        INTEGER NOT NULL,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    started_at        TEXT,
    finished_at       TEXT,
    worker_id         TEXT,
    lease_expires_at  TEXT,
    cancel_requested  INTEGER NOT NULL DEFAULT 0,
    attempt           INTEGER NOT NULL DEFAULT 1,
    retry_of          TEXT,
    error             TEXT,
    traceback         TEXT,
    workspace         TEXT NOT NULL,
    model_version_id  TEXT
  );

  CREATE TABLE IF NOT EXISTS training_job_datasets (
    job_id         TEXT NOT NULL,
    dataset_id     INTEGER NOT NULL,
    well_name      TEXT,
    project        TEXT NOT NULL,
    file_hash      TEXT NOT NULL,
    snapshot_file  TEXT NOT NULL,
    PRIMARY KEY (job_id, dataset_id)
  );

  CREATE TABLE IF NOT EXISTS training_metrics (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id        TEXT NOT NULL,
    scope         TEXT NOT NULL,
    fold_index    INTEGER,
    well_name     TEXT,
    epoch         INTEGER,
    metrics_json  TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS model_versions (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    version          TEXT NOT NULL,
    training_job_id  TEXT NOT NULL UNIQUE,
    model_name       TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT '开发中',
    deployed         INTEGER NOT NULL DEFAULT 0,
    metrics_json     TEXT NOT NULL,
    manifest_json    TEXT NOT NULL,
    artifact_dir     TEXT NOT NULL,
    created_by       INTEGER NOT NULL,
    created_at       TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS prediction_jobs (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    model_version_id  TEXT NOT NULL,
    status            TEXT NOT NULL,
    stage             TEXT NOT NULL,
    progress          REAL NOT NULL DEFAULT 0,
    latest_message    TEXT,
    created_by        INTEGER NOT NULL,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    started_at        TEXT,
    finished_at       TEXT,
    worker_id         TEXT,
    lease_expires_at  TEXT,
    cancel_requested  INTEGER NOT NULL DEFAULT 0,
    error             TEXT,
    traceback         TEXT,
    workspace         TEXT NOT NULL,
    result_json       TEXT
  );

  CREATE TABLE IF NOT EXISTS prediction_job_datasets (
    job_id         TEXT NOT NULL,
    dataset_id     INTEGER NOT NULL,
    well_name      TEXT,
    project        TEXT,
    file_hash      TEXT NOT NULL,
    snapshot_file  TEXT NOT NULL,
    PRIMARY KEY (job_id, dataset_id)
  );

  CREATE TABLE IF NOT EXISTS ml_job_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id      TEXT NOT NULL,
    kind        TEXT NOT NULL,
    event_json  TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_training_jobs_status_created
    ON training_jobs(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_training_metrics_job
    ON training_metrics(job_id, id);
  CREATE INDEX IF NOT EXISTS idx_prediction_jobs_status_created
    ON prediction_jobs(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_ml_job_events_job
    ON ml_job_events(job_id, id);
`);

// 对外推理 API（/api/v1）：密钥与调用用量。哈希用于鉴权，密钥值用于授权用户重复复制；
// usage_log 记录每个 /api/v1 请求（含 401/403 失败），供监控页聚合。
db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    key_prefix   TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    key_value    TEXT NOT NULL,
    created_by   INTEGER NOT NULL,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );

  CREATE TABLE IF NOT EXISTS api_usage_log (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    api_key_id       INTEGER,
    auth_type        TEXT NOT NULL,
    method           TEXT NOT NULL,
    path             TEXT NOT NULL,
    status_code      INTEGER NOT NULL,
    duration_ms      INTEGER NOT NULL DEFAULT 0,
    model_version_id TEXT,
    job_id           TEXT,
    error            TEXT,
    created_at       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_api_usage_created ON api_usage_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_api_usage_key ON api_usage_log(api_key_id);
`);

// 密钥改为可重复复制后，旧库中只存哈希的密钥无法还原原文。
// 本项目仍处于开发阶段，按产品要求重建密钥表并清除历史密钥；调用审计日志保留。
const migrateApiKeyValueStorage = (): void => {
  const cols = db.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === 'key_value')) return;
  db.exec(`
    DROP TABLE api_keys;
    CREATE TABLE api_keys (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      key_prefix   TEXT NOT NULL,
      key_hash     TEXT NOT NULL UNIQUE,
      key_value    TEXT NOT NULL,
      created_by   INTEGER NOT NULL,
      created_at   TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at   TEXT
    );
  `);
};
migrateApiKeyValueStorage();

const migrateMlTrainingColumns = (): void => {
  const cols = db.prepare('PRAGMA table_info(training_jobs)').all() as Array<{ name: string }>;
  if (!cols.some((column) => column.name === 'label_map_json')) {
    db.exec(`ALTER TABLE training_jobs ADD COLUMN label_map_json TEXT NOT NULL DEFAULT '{}'`);
  }
  // 分级预检（strict/fast）：任务创建时记录预检模式，重试沿用。旧行默认 strict。
  if (!cols.some((column) => column.name === 'preflight_mode')) {
    db.exec(`ALTER TABLE training_jobs ADD COLUMN preflight_mode TEXT NOT NULL DEFAULT 'strict'`);
  }
};

migrateMlTrainingColumns();

// 每个账号保存一份最近一次成功创建训练任务时使用的参数配置；保存时覆盖旧记录。
db.exec(`
  CREATE TABLE IF NOT EXISTS training_settings (
    user_id    INTEGER PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// 模型 CRUD 列（plan §5.2）：tags（JSON 数组字符串）、notes（备注）。新列有 DEFAULT，
// 训练完成自动注册的 INSERT（ml.ts）无需改动。幂等：PRAGMA 检查后 ALTER。
const migrateModelCrudColumns = (): void => {
  const cols = db.prepare('PRAGMA table_info(model_versions)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'tags')) {
    db.exec(`ALTER TABLE model_versions ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!cols.some((c) => c.name === 'notes')) {
    db.exec(`ALTER TABLE model_versions ADD COLUMN notes TEXT NOT NULL DEFAULT ''`);
  }
};
migrateModelCrudColumns();

/**
 * 一次性迁移：丢弃旧版「扁平微相名列表」规则表。
 * 旧规则无亚相归属，不得进入推荐路径；新库仅使用 [{ subPhase, microPhases[] }] 结构。
 */
const migrateFlatMicroPhaseRulesAway = (): void => {
  const legacy = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'annotation_micro_phase_rules'`,
    )
    .get() as { name?: string } | undefined;
  if (!legacy?.name) return;

  const cols = db.prepare(`PRAGMA table_info(annotation_micro_phase_rules)`).all() as Array<{
    name: string;
  }>;
  const colNames = new Set(cols.map((c) => c.name));
  // 旧扁平表：sort_order + name，无 sub_phase
  const isFlat = colNames.has('name') && !colNames.has('sub_phase');
  if (!isFlat) {
    // 未知/中间形态：仍丢弃，避免无关联名进入推荐
    db.exec(`DROP TABLE IF EXISTS annotation_micro_phase_rules`);
    console.log('[db] 已移除非分组形态的 annotation_micro_phase_rules 表');
    return;
  }
  const row = db.prepare(`SELECT COUNT(*) AS c FROM annotation_micro_phase_rules`).get() as {
    c: number;
  };
  const n = row?.c ?? 0;
  db.exec(`DROP TABLE IF EXISTS annotation_micro_phase_rules`);
  if (n > 0) {
    console.log(
      `[db] 已丢弃 ${n} 条无亚相关联的旧沉积微相规则（不用于推荐；请重新导入列式规则 XLSX）`,
    );
  } else {
    console.log('[db] 已移除空的旧扁平 annotation_micro_phase_rules 表');
  }
};
migrateFlatMicroPhaseRulesAway();

// 一次性迁移：把旧表（status TEXT '原始'）重建为新结构（status INTEGER + 锁字段）
const migrateDatasetSchema = (): void => {
  const cols = db.prepare('PRAGMA table_info(danjing_dataset)').all() as Array<{
    name: string;
    type: string;
  }>;
  const statusCol = cols.find((c) => c.name === 'status');
  if (!statusCol) return;
  if (statusCol.type.toUpperCase() === 'INTEGER') return; // 已是新结构
  console.log('[db] 迁移 danjing_dataset：status TEXT→INTEGER + 锁字段');
  db.exec(`
    ALTER TABLE danjing_dataset RENAME TO danjing_dataset_old;
    CREATE TABLE danjing_dataset (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      format         TEXT,
      size_bytes     INTEGER,
      created_at     TEXT NOT NULL,
      stored_file    TEXT NOT NULL,
      status         INTEGER NOT NULL DEFAULT 0,
      locked_by      TEXT,
      lock_expire_at TEXT,
      project        TEXT
    );
    INSERT INTO danjing_dataset (id, name, format, size_bytes, created_at, stored_file, status)
      SELECT id, name, format, size_bytes, created_at, stored_file, 0 FROM danjing_dataset_old;
    DROP TABLE danjing_dataset_old;
  `);
};
migrateDatasetSchema();

// 可重入迁移：为存量库补 project 列；缺失/空项目的历史记录统一写入「默认项目」
// （plan §7.2：历史迁移禁止随机分配项目，必须采用显式归属）。
const DEFAULT_PROJECT = '默认项目';
const migrateProjectColumn = (): void => {
  const cols = db.prepare('PRAGMA table_info(danjing_dataset)').all() as Array<{ name: string }>;
  const hasProject = cols.some((c) => c.name === 'project');
  if (!hasProject) {
    console.log('[db] 迁移 danjing_dataset：添加 project 字段');
    db.exec(`ALTER TABLE danjing_dataset ADD COLUMN project TEXT`);
  }
  const emptyRows = db
    .prepare(
      `SELECT id FROM danjing_dataset WHERE project IS NULL OR TRIM(project) = ''`,
    )
    .all() as Array<{ id: number }>;
  if (emptyRows.length === 0) return;
  const update = db.prepare(`UPDATE danjing_dataset SET project = ? WHERE id = ?`);
  tx(() => {
    for (const row of emptyRows) {
      update.run(DEFAULT_PROJECT, row.id);
    }
  });
  console.log(`[db] 已为 ${emptyRows.length} 条历史单井记录写入默认项目归属「${DEFAULT_PROJECT}」`);
};

// 事务辅助
const tx = <T>(fn: () => T): T => {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};

// project 迁移依赖 tx，故在 tx 定义之后执行
migrateProjectColumn();

// RBAC 迁移（plan §7.2）：users.role、projects、project_members、danjing_dataset.created_by。
// 存量用户视为 admin（单租户存量部署保持可用）；存量数据归给首位 admin 与「默认项目」。
const migrateRbac = (): void => {
  const userCols = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === 'role')) {
    db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'`);
    db.exec(`UPDATE users SET role = 'admin'`); // 存量用户 → admin
    console.log('[db] RBAC：users.role 已添加，存量用户设为 admin');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT UNIQUE NOT NULL,
      created_by INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_members (
      project_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      role       TEXT NOT NULL DEFAULT 'member',
      PRIMARY KEY (project_id, user_id)
    );
  `);
  const djCols = db.prepare('PRAGMA table_info(danjing_dataset)').all() as Array<{ name: string }>;
  if (!djCols.some((c) => c.name === 'created_by')) {
    db.exec(`ALTER TABLE danjing_dataset ADD COLUMN created_by INTEGER`);
  }
  const admin = db
    .prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`)
    .get() as { id: number } | undefined;
  const now = new Date().toISOString();
  tx(() => {
    db.prepare(
      `INSERT OR IGNORE INTO projects (name, created_by, created_at) VALUES (?, ?, ?)`,
    ).run(DEFAULT_PROJECT, admin?.id ?? null, now);
    if (admin) {
      db.prepare(`UPDATE danjing_dataset SET created_by = ? WHERE created_by IS NULL`).run(
        admin.id,
      );
    }
  });
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_danjing_created_by_project ON danjing_dataset(created_by, project)`,
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id)`);
};
migrateRbac();

// 单井用途迁移：存量单井全部是训练/标注数据；推理输入与结果从新功能启用后显式写入。
const migrateDanjingDataUsage = (): void => {
  const cols = db.prepare('PRAGMA table_info(danjing_dataset)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'data_usage')) {
    db.exec(`ALTER TABLE danjing_dataset ADD COLUMN data_usage TEXT NOT NULL DEFAULT 'training'`);
  }
  if (!cols.some((c) => c.name === 'source_job_id')) {
    db.exec(`ALTER TABLE danjing_dataset ADD COLUMN source_job_id TEXT`);
  }
  if (!cols.some((c) => c.name === 'source_dataset_id')) {
    db.exec(`ALTER TABLE danjing_dataset ADD COLUMN source_dataset_id INTEGER`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_danjing_usage_scope
      ON danjing_dataset(data_usage, created_by, project);
    CREATE INDEX IF NOT EXISTS idx_danjing_source_job
      ON danjing_dataset(source_job_id, data_usage);
  `);
};
migrateDanjingDataUsage();

// 账号系统迁移（注册 + 邀请码 + 账户禁用）：
// - invite_codes：管理员签发的注册邀请码（次数/有效期/授予角色）；
// - users.disabled：禁用账户（软删除），被禁用户的登录与存量会话立即失效。
const migrateAccountSystem = (): void => {
  const userCols = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === 'disabled')) {
    db.exec(`ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`);
    console.log('[db] 账号系统：users.disabled 已添加');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS invite_codes (
      code        TEXT PRIMARY KEY,                -- 大写随机码（展示时可分组）
      note        TEXT,                            -- 备注（签发给谁/用途）
      role        TEXT NOT NULL DEFAULT 'member',  -- 注册后授予的角色 admin|member
      max_uses    INTEGER NOT NULL DEFAULT 1,      -- 最大使用次数
      used_count  INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      expires_at  TEXT,                            -- ISO 时间；NULL = 永不过期
      created_by  INTEGER NOT NULL,
      created_at  TEXT NOT NULL
    );
  `);
};
migrateAccountSystem();

// 地震数据标注状态迁移（地震相并入数据标注页）：file_dataset 加 anno_status 列。
// 仅 dizhen 行使用（0原始/1未完成/2工作中/3已完成，语义对齐 danjing_dataset.status）；qiepian 恒 NULL。
const migrateFileDatasetAnnoStatus = (): void => {
  const cols = db.prepare('PRAGMA table_info(file_dataset)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'anno_status')) {
    console.log('[db] 迁移 file_dataset：添加 anno_status 字段');
    db.exec('ALTER TABLE file_dataset ADD COLUMN anno_status INTEGER');
  }
};
migrateFileDatasetAnnoStatus();

// 历史地震/切片文件元数据迁移（plan §7.2）：把磁盘上既有文件登记进 file_dataset（owner=首位 admin，
// project=默认项目），幂等（UNIQUE(category,filename) + INSERT OR IGNORE）。
const migrateFileDatasets = (): void => {
  const admin = db
    .prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`)
    .get() as { id?: number } | undefined;
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO file_dataset (category, filename, project, created_by, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const category of ['dizhen', 'qiepian']) {
    const dir = path.join(DATA_DIR, category);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      insert.run(category, f, DEFAULT_PROJECT, admin?.id ?? null, st.size, now);
    }
  }
};
migrateFileDatasets();

// 项目成员管理（plan §7.1/§7.2）。projects.name 为权威项目名；danjing_dataset/jobs.project 以文本引用。
export interface ProjectSummary {
  id: number;
  name: string;
  createdBy: number | null;
}
export const listProjects = (): ProjectSummary[] =>
  db
    .prepare(`SELECT id, name, created_by AS createdBy FROM projects ORDER BY id`)
    .all() as Array<{ id: number; name: string; createdBy: number | null }>;
export const findProjectByName = (name: string): ProjectSummary | null =>
  (db
    .prepare(`SELECT id, name, created_by AS createdBy FROM projects WHERE name = ?`)
    .get(name) as { id: number; name: string; createdBy: number | null } | undefined) ?? null;
export const addProject = (name: string, createdBy: number | null): ProjectSummary => {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO projects (name, created_by, created_at) VALUES (?, ?, ?)`,
  ).run(name, createdBy, now);
  const row = findProjectByName(name);
  // findProjectByName 一定非空（刚 INSERT OR IGNORE，且 name 唯一）
  return row ?? { id: 0, name, createdBy };
};
export const addProjectMember = (projectId: number, userId: number, role = 'member'): void => {
  db.prepare(
    `INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)`,
  ).run(projectId, userId, role);
};
export const listProjectsForUser = (userId: number): string[] =>
  (cachedPrepare(
      `SELECT p.name AS name
       FROM projects p JOIN project_members m ON m.project_id = p.id
       WHERE m.user_id = ? ORDER BY p.id`,
    )
    .all(userId) as Array<{ name: string }>).map((r) => r.name);

// 列表：直接查库（不扫文件夹、不解析大文件 → 毫秒级）
export const listDanjing = (usage: DanjingDataUsage = 'training'): FileMeta[] => {
  const rows = db
    .prepare(
      `SELECT id, name, format, size_bytes AS sizeBytes, created_at AS createdAt,
              status, stored_file AS storedFile, project, data_usage AS dataUsage,
              source_job_id AS sourceJobId, source_dataset_id AS sourceDatasetId
       FROM danjing_dataset WHERE data_usage = ? ORDER BY id DESC`,
    )
    .all(usage) as Array<{
    id: number;
    name: string;
    sizeBytes: number;
    createdAt: string;
    status: number;
    storedFile: string;
    project: string | null;
    dataUsage: DanjingDataUsage;
    sourceJobId: string | null;
    sourceDatasetId: number | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    filename: r.storedFile,
    name: r.name,
    ext: 'xlsx',
    sizeText: formatBytes(r.sizeBytes || 0),
    sizeBytes: r.sizeBytes || 0,
    date: r.createdAt,
    status: r.status,
    statusLabel: STATUS_LABEL[r.status] ?? '原始',
    project: r.project ?? undefined,
    dataUsage: r.dataUsage,
    sourceJobId: r.sourceJobId ?? undefined,
    sourceDatasetId: r.sourceDatasetId ?? undefined,
  }));
};

// 按 id 查 stored_file（<id>.xlsx）
export const getDanjingFile = (id: number): string | null => {
  const row = cachedPrepare('SELECT stored_file AS f FROM danjing_dataset WHERE id = ?').get(
    id,
  ) as { f?: string } | undefined;
  return row?.f ?? null;
};

// 导入：插库拿 id → 写 <id>.xlsx → 回写 stored_file（一个事务）；project 由调用方校验非空
export const importDanjing = (
  buf: Buffer,
  friendlyName: string,
  project: string,
  createdBy: number | null = null,
  options: {
    dataUsage?: DanjingDataUsage;
    status?: number;
    sourceJobId?: string | null;
    sourceDatasetId?: number | null;
  } = {},
): { id: number; storedFile: string } => {
  const createdAt = new Date().toISOString().slice(0, 10);
  const dataUsage = options.dataUsage ?? 'training';
  const status = options.status ?? 0;
  const insert = db.prepare(
    `INSERT INTO danjing_dataset
       (name, format, size_bytes, created_at, stored_file, project, created_by,
        data_usage, status, source_job_id, source_dataset_id)
     VALUES (?, 'xlsx', ?, ?, '', ?, ?, ?, ?, ?, ?)`,
  );
  const updateFile = db.prepare(`UPDATE danjing_dataset SET stored_file = ? WHERE id = ?`);
  return tx(() => {
    const res = insert.run(
      friendlyName,
      buf.length,
      createdAt,
      project,
      createdBy,
      dataUsage,
      status,
      options.sourceJobId ?? null,
      options.sourceDatasetId ?? null,
    ) as {
      lastInsertRowid: number | bigint;
    };
    const id = Number(res.lastInsertRowid);
    const storedFile = `${id}.xlsx`;
    fs.writeFileSync(path.join(DATA_DIR, 'danjing', storedFile), buf);
    updateFile.run(storedFile, id);
    return { id, storedFile };
  });
};

// 删除：按 id 删库记录 + 对应文件（先删记录，避免孤儿记录）
export const deleteDanjing = (id: number): string | null => {
  const file = getDanjingFile(id);
  if (!file) return null;
  cachedPrepare('DELETE FROM danjing_dataset WHERE id = ?').run(id);
  try {
    fs.unlinkSync(path.join(DATA_DIR, 'danjing', path.basename(file)));
  } catch {
    /* 文件已不在则忽略 */
  }
  return path.basename(file);
};

// ---------- RBAC scoped 访问（plan §7.3）：member 仅见所属项目或本人创建的 单井数据 ----------
const danjingScopeSql = (
  s: DanjingAccessScope,
): { sql: string; params: Array<number | string> } => {
  if (s.admin) return { sql: '', params: [] };
  const ph = s.projects.length
    ? ` OR project IN (${s.projects.map(() => '?').join(',')})`
    : '';
  return { sql: ` AND (created_by = ?${ph})`, params: [s.userId, ...s.projects] };
};

export const listDanjingScoped = (
  s: DanjingAccessScope,
  usage: DanjingDataUsage = 'training',
): FileMeta[] => {
  const { sql, params } = danjingScopeSql(s);
  const rows = cachedPrepare(
      `SELECT id, name, size_bytes AS sizeBytes, created_at AS createdAt,
              status, stored_file AS storedFile, project, data_usage AS dataUsage,
              source_job_id AS sourceJobId, source_dataset_id AS sourceDatasetId
       FROM danjing_dataset WHERE data_usage = ?${sql} ORDER BY id DESC`,
    )
    .all(usage, ...params) as Array<{
    id: number;
    name: string;
    sizeBytes: number;
    createdAt: string;
    status: number;
    storedFile: string;
    project: string | null;
    dataUsage: DanjingDataUsage;
    sourceJobId: string | null;
    sourceDatasetId: number | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    filename: r.storedFile,
    name: r.name,
    ext: 'xlsx',
    sizeText: formatBytes(r.sizeBytes || 0),
    sizeBytes: r.sizeBytes || 0,
    date: r.createdAt,
    status: r.status,
    statusLabel: STATUS_LABEL[r.status] ?? '原始',
    project: r.project ?? undefined,
    dataUsage: r.dataUsage,
    sourceJobId: r.sourceJobId ?? undefined,
    sourceDatasetId: r.sourceDatasetId ?? undefined,
  }));
};

/** 删除某推理任务登记的可编辑结果副本；任务删除时调用。 */
export const deletePredictionResultDatasets = (jobId: string): number => {
  const rows = db
    .prepare(
      `SELECT id, stored_file AS storedFile FROM danjing_dataset
       WHERE data_usage = 'prediction_result' AND source_job_id = ?`,
    )
    .all(jobId) as Array<{ id: number; storedFile: string }>;
  db.prepare(
    `DELETE FROM danjing_dataset
     WHERE data_usage = 'prediction_result' AND source_job_id = ?`,
  ).run(jobId);
  for (const row of rows) {
    try {
      fs.unlinkSync(path.join(DATA_DIR, 'danjing', path.basename(row.storedFile)));
    } catch {
      /* 文件不存在时忽略 */
    }
  }
  return rows.length;
};

export const getDanjingFileScoped = (id: number, s: DanjingAccessScope): string | null => {
  const { sql, params } = danjingScopeSql(s);
  const row = cachedPrepare(`SELECT stored_file AS f FROM danjing_dataset WHERE id = ?${sql}`).get(
    id,
    ...params,
  ) as { f?: string } | undefined;
  return row?.f ?? null;
};

export const deleteDanjingScoped = (id: number, s: DanjingAccessScope): string | null => {
  const file = getDanjingFileScoped(id, s);
  if (!file) return null; // 不存在或无权 → 调用方返回 404
  cachedPrepare('DELETE FROM danjing_dataset WHERE id = ?').run(id);
  try {
    fs.unlinkSync(path.join(DATA_DIR, 'danjing', path.basename(file)));
  } catch {
    /* 文件已不在则忽略 */
  }
  return path.basename(file);
};

// ---------- 地震/切片文件型数据集的 scoped 访问（plan §7.2）----------
const fileScopeSql = (s: DanjingAccessScope): { sql: string; params: Array<number | string> } => {
  if (s.admin) return { sql: '', params: [] };
  const ph = s.projects.length ? ` OR project IN (${s.projects.map(() => '?').join(',')})` : '';
  return { sql: ` AND (created_by = ?${ph})`, params: [s.userId, ...s.projects] };
};

export interface FileDatasetMeta {
  id: number;
  filename: string;
  name: string;
  ext: string;
  sizeText: string;
  /** 字节数（作业总览聚合数据总量用；与单井 FileMeta 对齐）。 */
  sizeBytes: number;
  date: string;
  /** 标注状态（0原始/1未完成/2工作中/3已完成）：地震走 anno_status 状态机；切片暂无标注流程，恒为 0。 */
  status: number;
  statusLabel?: string;
  project?: string;
}

export const listFileDatasets = (category: string, s: DanjingAccessScope): FileDatasetMeta[] => {
  const { sql, params } = fileScopeSql(s);
  const rows = cachedPrepare(
    `SELECT id, filename, project, size_bytes AS sizeBytes, created_at AS createdAt,
            anno_status AS annoStatus
     FROM file_dataset WHERE category = ?${sql} ORDER BY id DESC`,
  )
    .all(category, ...params) as Array<{
    id: number;
    filename: string;
    project: string | null;
    sizeBytes: number;
    createdAt: string;
    annoStatus: number | null;
  }>;
  return rows.map((r) => {
    const status = r.annoStatus ?? 0;
    return {
      id: r.id,
      filename: r.filename,
      name: r.filename.replace(/\.[^.]+$/, ''),
      ext: r.filename.includes('.') ? (r.filename.split('.').pop() as string).toLowerCase() : '',
      sizeText: formatBytes(r.sizeBytes || 0),
      sizeBytes: r.sizeBytes || 0,
      date: r.createdAt,
      status,
      statusLabel: STATUS_LABEL[status] ?? '原始',
      project: r.project ?? undefined,
    };
  });
};

/** 返回文件名（若存在且范围内），否则 null（→404，不泄露存在性）。 */
export const findFileDatasetScoped = (
  category: string,
  filename: string,
  s: DanjingAccessScope,
): string | null => {
  const { sql, params } = fileScopeSql(s);
  const row = cachedPrepare(
    `SELECT filename FROM file_dataset WHERE category = ? AND filename = ?${sql}`,
  ).get(category, filename, ...params) as { filename?: string } | undefined;
  return row?.filename ?? null;
};

export const addFileDataset = (
  category: string,
  filename: string,
  project: string,
  createdBy: number,
  sizeBytes: number,
): void => {
  db.prepare(
    `INSERT OR REPLACE INTO file_dataset (category, filename, project, created_by, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(category, filename, project, createdBy, sizeBytes, new Date().toISOString());
};

/**
 * 地震体缓存 reader 的 fd 释放回调（由 seismic.ts 模块加载时注册，避免 db↔seismic
 * 运行时循环依赖）。Windows 不允许删除被占用文件：删除缓存目录前必须先关 fd。
 */
let cubeCacheCloser: ((sha1: string) => void) | null = null;
export const registerCubeCacheCloser = (fn: (sha1: string) => void): void => {
  cubeCacheCloser = fn;
};

/** 删除文件型数据集（范围内）；返回文件名或 null（不存在/无权 →404）。
 *  地震数据删除时级联清理解析记录、剖面标注与体缓存目录（地震相功能 §6）。 */
export const deleteFileDatasetScoped = (
  category: string,
  filename: string,
  s: DanjingAccessScope,
): string | null => {
  const file = findFileDatasetScoped(category, filename, s);
  if (!file) return null;
  cachedPrepare(`DELETE FROM file_dataset WHERE category = ? AND filename = ?`).run(category, file);
  if (category === 'dizhen') {
    const cubes = cachedPrepare(
      `SELECT id, sha1 FROM seismic_cubes WHERE filename = ?`,
    ).all(file) as Array<{ id: number; sha1: string }>;
    cachedPrepare(`DELETE FROM seismic_cubes WHERE filename = ?`).run(file);
    cachedPrepare(`DELETE FROM seismic_annotations WHERE filename = ?`).run(file);
    for (const c of cubes) {
      if (c.sha1) {
        try {
          // 先释放 CubeReader 持有的 fd，否则 Windows 上 rmSync 删不掉被占用文件。
          cubeCacheCloser?.(path.basename(c.sha1));
          fs.rmSync(path.join(DATA_DIR, 'seismic-cache', path.basename(c.sha1)), {
            recursive: true,
            force: true,
          });
        } catch { /* 缓存目录缺失则忽略 */ }
      }
    }
  }
  try {
    fs.unlinkSync(path.join(DATA_DIR, category, path.basename(file)));
  } catch {
    /* 文件已不在则忽略 */
  }
  return path.basename(file);
};

// ---------- 地震体解析记录（地震相功能 §6）----------

/** 地震数据标注状态流转（进入标注→2，退出→1，完成→3；scope 校验由路由负责）。 */
export const updateDizhenAnnoStatus = (filename: string, status: number): void => {
  cachedPrepare(
    `UPDATE file_dataset SET anno_status = ? WHERE category = 'dizhen' AND filename = ?`,
  ).run(status, filename);
};

/** 地震数据标注页列表（含 anno_status；cube 状态与标注统计由路由层聚合）。 */
export interface DizhenOverviewRow {
  filename: string;
  project: string | null;
  annoStatus: number | null;
  sizeBytes: number;
  createdAt: string;
}

export const listDizhenOverview = (s: DanjingAccessScope): DizhenOverviewRow[] => {
  const { sql, params } = fileScopeSql(s);
  return cachedPrepare(
    `SELECT filename, project, anno_status AS annoStatus, size_bytes AS sizeBytes, created_at AS createdAt
     FROM file_dataset WHERE category = 'dizhen'${sql} ORDER BY id DESC`,
  ).all(...params) as unknown as DizhenOverviewRow[];
};

export interface SeismicCubeRow {
  id: number;
  filename: string;
  sha1: string;
  status: string;
  progress: number;
  meta: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export const getSeismicCube = (filename: string): SeismicCubeRow | null =>
  (cachedPrepare(
    `SELECT id, filename, sha1, status, progress, meta, error, created_at, finished_at
     FROM seismic_cubes WHERE filename = ? ORDER BY id DESC LIMIT 1`,
  ).get(filename) as SeismicCubeRow | undefined) ?? null;

export const insertSeismicCube = (
  filename: string,
  project: string,
  createdBy: number,
): number =>
  Number(
    cachedPrepare(
      `INSERT INTO seismic_cubes (filename, status, project, created_by, created_at)
       VALUES (?, 'parsing', ?, ?, ?)`,
    ).run(filename, project, createdBy, new Date().toISOString()).lastInsertRowid,
  );

export const updateSeismicCubeProgress = (filename: string, progress: number): void => {
  cachedPrepare(`UPDATE seismic_cubes SET progress = ? WHERE filename = ? AND status = 'parsing'`)
    .run(Math.min(1, Math.max(0, progress)), filename);
};

export const finishSeismicCube = (
  filename: string,
  sha1: string,
  meta: unknown,
): void => {
  cachedPrepare(
    `UPDATE seismic_cubes SET status = 'ready', progress = 1, sha1 = ?, meta = ?, error = NULL,
     finished_at = ? WHERE filename = ? AND status = 'parsing'`,
  ).run(sha1, JSON.stringify(meta), new Date().toISOString(), filename);
};

export const failSeismicCube = (filename: string, error: string): void => {
  cachedPrepare(
    `UPDATE seismic_cubes SET status = 'error', error = ?, finished_at = ?
     WHERE filename = ? AND status = 'parsing'`,
  ).run(error, new Date().toISOString(), filename);
};

// ---------- 地震相剖面标注（地震相功能 §6）----------

export interface SeismicAnnotationRow {
  id: number;
  filename: string;
  kind: string;
  section: string;
  geometry: string;
  sf: string | null;
  confidence: number | null;
  certainty: string | null;
  status: string;
  description: string | null;
  created_by: number;
  created_at: string;
  updated_at: string | null;
}

export const listSeismicAnnotations = (filename: string): SeismicAnnotationRow[] =>
  cachedPrepare(
    `SELECT id, filename, kind, section, geometry, sf, confidence, certainty, status,
            description, created_by, created_at, updated_at
     FROM seismic_annotations WHERE filename = ? ORDER BY id`,
  ).all(filename) as unknown as SeismicAnnotationRow[];

export const getSeismicAnnotation = (id: number): SeismicAnnotationRow | null =>
  (cachedPrepare(
    `SELECT id, filename, kind, section, geometry, sf, confidence, certainty, status,
            description, created_by, created_at, updated_at
     FROM seismic_annotations WHERE id = ?`,
  ).get(id) as unknown as SeismicAnnotationRow | undefined) ?? null;

// 一次性迁移：库为空时把 danjing 现有 xlsx 登记并改名为 <id>.xlsx
const migrateDanjingIfNeeded = (): number => {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM danjing_dataset`).get() as { c: number };
  if (row.c > 0) return 0; // 已有数据，不重复迁移
  const dir = path.join(DATA_DIR, 'danjing');
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.') && /\.xlsx$/i.test(f));
  if (!files.length) return 0;
  const insert = db.prepare(
    `INSERT INTO danjing_dataset (name, format, size_bytes, created_at, stored_file, project)
     VALUES (?, 'xlsx', ?, ?, '', ?)`,
  );
  const updateFile = db.prepare(`UPDATE danjing_dataset SET stored_file = ? WHERE id = ?`);
  let n = 0;
  tx(() => {
    for (const f of files) {
      const fp = path.join(dir, f);
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      const project = DEFAULT_PROJECT;
      const res = insert.run(
        f.replace(/\.[^.]+$/, ''),
        st.size,
        st.mtime.toISOString().slice(0, 10),
        project,
      ) as {
        lastInsertRowid: number | bigint;
      };
      const id = Number(res.lastInsertRowid);
      const storedFile = `${id}.xlsx`;
      fs.renameSync(fp, path.join(dir, storedFile));
      updateFile.run(storedFile, id);
      n++;
    }
  });
  return n;
};

const migratedCount = migrateDanjingIfNeeded();
if (migratedCount > 0) {
  console.log(`[db] 已把 danjing 现有 ${migratedCount} 个 xlsx 登记进 SQLite 并改名为 <id>.xlsx`);
}

/** 亚相规则组：一列亚相 → 其下有序微相列表。 */
export interface MicroPhaseRuleGroup {
  subPhase: string;
  microPhases: string[];
}

/** 统计规则组的亚相数与微相总数（跨组计数，不去重）。 */
export function countMicroPhaseRuleStats(groups: MicroPhaseRuleGroup[]): {
  subPhaseCount: number;
  microPhaseCount: number;
} {
  let microPhaseCount = 0;
  for (const g of groups) {
    microPhaseCount += g.microPhases?.length ?? 0;
  }
  return { subPhaseCount: groups.length, microPhaseCount };
}

/**
 * 按导入列序返回全局亚相→微相规则组。
 * 空库返回 []（旧扁平规则已迁移丢弃，不会出现无关联推荐名）。
 */
export const listMicroPhaseRuleGroups = (): MicroPhaseRuleGroup[] => {
  const groupRows = db
    .prepare(
      `SELECT sort_order AS sortOrder, sub_phase AS subPhase
       FROM annotation_subphase_rule_groups
       ORDER BY sort_order ASC`,
    )
    .all() as Array<{ sortOrder: number; subPhase: string }>;
  if (groupRows.length === 0) return [];

  const microStmt = db.prepare(
    `SELECT name FROM annotation_subphase_rule_microphases
     WHERE group_order = ?
     ORDER BY sort_order ASC`,
  );
  return groupRows.map((g) => {
    const micros = microStmt.all(g.sortOrder) as Array<{ name: string }>;
    return {
      subPhase: g.subPhase,
      microPhases: micros.map((m) => m.name),
    };
  });
};

// ---------------------------------------------------------------------------
// 沉积相颜色注册表（自有算法，不引用 GeoViz FACIES_COLORS）
// ---------------------------------------------------------------------------

/** 未能解析到注册色时前端使用的稳定安全灰（非区间下标依赖）。 */
export const SAFE_FACIES_COLOR = '#c8c8c8';

/** 规范化相名称：trim + Unicode NFC；空串视为无效。 */
export function normalizeFaciesName(raw: string): string {
  return String(raw ?? '')
    .normalize('NFC')
    .trim();
}

/** 将 0–1 分量转为两位 HEX。 */
function toHex2(n: number): string {
  const v = Math.max(0, Math.min(255, Math.round(n)));
  return v.toString(16).padStart(2, '0');
}

/**
 * HSL → #rrggbb（小写）。
 * h: 0–360, s/l: 0–1。
 */
export function hslToHex(h: number, s: number, l: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(1, s));
  const ll = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hh < 60) {
    rp = c;
    gp = x;
  } else if (hh < 120) {
    rp = x;
    gp = c;
  } else if (hh < 180) {
    gp = c;
    bp = x;
  } else if (hh < 240) {
    gp = x;
    bp = c;
  } else if (hh < 300) {
    rp = x;
    bp = c;
  } else {
    rp = c;
    bp = x;
  }
  return `#${toHex2((rp + m) * 255)}${toHex2((gp + m) * 255)}${toHex2((bp + m) * 255)}`;
}

/**
 * 按持久化序号生成高区分度柔和色（自有算法）。
 * 黄金角散布色相 + 中饱和 + 偏亮；attempt 用于冲突时微调。
 */
export function generateFaciesHexFromSeq(seq: number, attempt = 0): string {
  const s = Math.max(0, Math.floor(seq));
  const a = Math.max(0, Math.floor(attempt));
  // 黄金角 ~137.508°，保证相邻序号色相拉开
  const hue = (s * 137.508 + a * 47.13) % 360;
  // 柔和：饱和 42%–62%，明度 68%–82%，随序号与 attempt 微变
  const sat = 0.42 + ((s + a * 3) % 6) * 0.04;
  const lit = 0.68 + ((s * 2 + a) % 5) * 0.03;
  return hslToHex(hue, sat, lit);
}

const selectFaciesByName = () =>
  cachedPrepare(`SELECT name, hex, seq FROM facies_color_registry WHERE name = ?`);
const selectFaciesHexExists = () =>
  db.prepare(`SELECT 1 AS ok FROM facies_color_registry WHERE hex = ? LIMIT 1`);
const selectMaxFaciesSeq = () =>
  db.prepare(`SELECT COALESCE(MAX(seq), -1) AS m FROM facies_color_registry`);
const insertFaciesColor = () =>
  db.prepare(`INSERT INTO facies_color_registry (name, hex, seq) VALUES (?, ?, ?)`);

/**
 * 在已开启事务内：确保规范化名称已登记并返回 HEX。
 * 已存在则复用；否则按下一序号生成并检查颜色冲突。
 */
function ensureFaciesColorInTx(normalizedName: string): string {
  const existing = selectFaciesByName().get(normalizedName) as
    | { name: string; hex: string; seq: number }
    | undefined;
  if (existing?.hex) return existing.hex;

  const maxRow = selectMaxFaciesSeq().get() as { m: number };
  let nextSeq = (maxRow?.m ?? -1) + 1;
  const hexCheck = selectFaciesHexExists();
  const ins = insertFaciesColor();

  // 最多尝试多组 (seq, attempt)，保证 hex 唯一
  for (let wave = 0; wave < 64; wave++) {
    for (let attempt = 0; attempt < 24; attempt++) {
      const hex = generateFaciesHexFromSeq(nextSeq, attempt);
      // 避开安全灰与过暗/过亮极端（生成器已控制，这里再挡冲突）
      if (hex === SAFE_FACIES_COLOR.toLowerCase()) continue;
      const clash = hexCheck.get(hex) as { ok?: number } | undefined;
      if (clash) continue;
      try {
        ins.run(normalizedName, hex, nextSeq);
        return hex;
      } catch (e) {
        // 并发/竞态下 name 或 hex 唯一冲突：重新读 name
        const again = selectFaciesByName().get(normalizedName) as
          | { hex?: string }
          | undefined;
        if (again?.hex) return again.hex;
        // hex 冲突则换 attempt / seq
      }
    }
    nextSeq += 1;
  }
  throw new Error(`无法为相名称分配唯一颜色: ${normalizedName}`);
}

/**
 * 批量确保名称已登记，返回「规范化名称 → HEX」映射。
 * 在同一事务内处理全部名称；空名跳过。
 */
export const ensureFaciesColors = (names: string[]): Record<string, string> => {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const n = normalizeFaciesName(raw);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    unique.push(n);
  }
  if (unique.length === 0) return {};

  return tx(() => {
    const out: Record<string, string> = {};
    for (const n of unique) {
      out[n] = ensureFaciesColorInTx(n);
    }
    return out;
  });
};

/** 查询已登记映射（不创建）；仅返回库中已有项。 */
export const lookupFaciesColors = (names: string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  const stmt = selectFaciesByName();
  for (const raw of names) {
    const n = normalizeFaciesName(raw);
    if (!n || n in out) continue;
    const row = stmt.get(n) as { hex?: string } | undefined;
    if (row?.hex) out[n] = row.hex;
  }
  return out;
};

/**
 * 原子替换全局亚相→微相规则组。
 * groups 须非空；每组 subPhase 非空、microPhases 至少一项（调用方/解析器负责规范化）。
 * 同一事务内先为每条微相名称注册颜色，再整体替换两组表。
 */
export const replaceMicroPhaseRuleGroups = (groups: MicroPhaseRuleGroup[]): void => {
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error('亚相规则至少需要一组');
  }
  const normalized: MicroPhaseRuleGroup[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const subPhase = normalizeFaciesName(g?.subPhase ?? '');
    if (!subPhase) {
      throw new Error(`groups[${i}].subPhase 不能为空`);
    }
    const microPhases: string[] = [];
    const seen = new Set<string>();
    const rawMicros = Array.isArray(g?.microPhases) ? g.microPhases : [];
    for (const raw of rawMicros) {
      const m = normalizeFaciesName(String(raw ?? ''));
      if (!m || seen.has(m)) continue;
      seen.add(m);
      microPhases.push(m);
    }
    if (microPhases.length === 0) {
      throw new Error(`亚相「${subPhase}」至少需要一项微相`);
    }
    normalized.push({ subPhase, microPhases });
  }

  const delMicro = db.prepare(`DELETE FROM annotation_subphase_rule_microphases`);
  const delGroup = db.prepare(`DELETE FROM annotation_subphase_rule_groups`);
  const insGroup = db.prepare(
    `INSERT INTO annotation_subphase_rule_groups (sort_order, sub_phase) VALUES (?, ?)`,
  );
  const insMicro = db.prepare(
    `INSERT INTO annotation_subphase_rule_microphases (group_order, sort_order, name) VALUES (?, ?, ?)`,
  );

  tx(() => {
    for (const g of normalized) {
      for (const m of g.microPhases) {
        ensureFaciesColorInTx(m);
      }
    }
    delMicro.run();
    delGroup.run();
    for (let i = 0; i < normalized.length; i++) {
      const g = normalized[i];
      insGroup.run(i, g.subPhase);
      for (let j = 0; j < g.microPhases.length; j++) {
        insMicro.run(i, j, g.microPhases[j]);
      }
    }
  });
};

export const closeDb = (): void => {
  db.close();
};
