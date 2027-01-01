export const SQLITE_DATABASE_FILE = './data/miniflux-ai.db';
export const INSTANCE_LOCK_FILE = './data/miniflux-ai.lock';
export const MINIFLUX_VERSION_PROBE_TTL = 60_000;
export const MINIFLUX_WEB_ENTRY_PATH_TEMPLATE =
  '/feed/{feed_id}/entry/{entry_id}';
export const DIGEST_JOB_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const PARTITION_KEY_PATTERN = /^(all|category:[1-9]\d*)$/;
export const DIGEST_ALL_ATOM_PATH_TEMPLATE = '/digest/feeds/{job_id}.xml';
export const DIGEST_CATEGORY_ATOM_PATH_TEMPLATE =
  '/digest/feeds/{job_id}/categories/{category_id}.xml';
export const DIGEST_ALL_ENTRY_PATH_TEMPLATE = '/digest/{job_id}/{date}';
export const DIGEST_CATEGORY_ENTRY_PATH_TEMPLATE =
  '/digest/{job_id}/categories/{category_id}/{date}';
export const ELD_DATABASE = 'medium';
export const LANGUAGE_REVIEW_BATCH_TIMEOUT_MS = 10_000;
export const LANGUAGE_REVIEW_MAX_SAMPLES = 16;
export const LANGUAGE_REVIEW_SAMPLE_BYTES = 1024;
export const LANGUAGE_PART_MIN_UNITS = 20;
export const LANGUAGE_PART_FULL_WEIGHT_UNITS = 40;
export const LANGUAGE_PART_SHORT_WEIGHT_FACTOR = 0.25;
export const LANGUAGE_PART_MAX_WEIGHT = 500;
export const LANGUAGE_TITLE_WEIGHT_CAP = 50;
export const UNRELIABLE_WEIGHT_FACTOR = 0.25;
export const ARTICLE_PRIMARY_SHARE = 0.7;
export const ARTICLE_PRIMARY_MIN_RELIABLE_PARTS = 1;
export const SCRIPT_GUARD_MINIMUM_HAN_UNITS = 20;
export const SCRIPT_GUARD_MINIMUM_HAN_SHARE = 0.35;
export const KANA_HANGUL_SIGNAL_MINIMUM_UNITS = 8;
export const KANA_HANGUL_SIGNAL_MINIMUM_CJK_SHARE = 0.2;
export const AI_ENVELOPE_PROTOCOL_VERSION = 1;
export const ARTIFACT_MARKER_PROTOCOL_VERSION = 1;
export const ARTIFACT_MARKER_TOKEN_BYTES = 16;
export const TRANSLATABLE_BLOCK_MIN_UNITS = 1;
export const MAX_SPLIT_DEPTH = 6;
export const WEBHOOK_FEED_RESOLUTION_BUDGET = 20;
export const FOREGROUND_RESERVED_SLOTS = 1;
export const QUEUE_POLL_FALLBACK_MS = 5_000;
export const TASK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAINTENANCE_TASK_BATCH_LIMIT = 5_000;
export const ENTRY_RECOVERY_BATCH_SIZE = 100;
export const ENTRY_RECOVERY_TICK_MS = 5_000;
export const ENTRY_RECOVERY_RECHECK_MS = 300_000;
export const ENTRY_RECOVERY_HOT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const ENTRY_RECOVERY_WARM_RECHECK_MS = 6 * 60 * 60 * 1000;
export const ENTRY_RECOVERY_COLD_RECHECK_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_PROVIDER_COOLDOWN_MS = 60 * 60 * 1000;
export const AI_OUTAGE_ERROR_CODES = [
  'ai_network',
  'ai_timeout',
  'ai_rate_limited',
  'ai_unavailable',
  'ai_providers_unavailable',
] as const;
export const AI_CONFIG_RECOVERY_ERROR_CODES = [
  ...AI_OUTAGE_ERROR_CODES,
  'ai_auth',
] as const;
export const AI_AUTO_REQUEUE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const AI_AUTO_REQUEUE_BATCH_LIMIT = 100;

export const FEATURE_STATES = [
  'scheduled',
  'pending',
  'processing',
  'ready',
  'skipped',
  'failed',
] as const;
export const TASK_STATES = ['pending', 'leased', 'done', 'dead'] as const;
export const TASK_TYPES = [
  'generate_artifacts',
  'render',
  'digest',
  'ingest_backfill',
] as const;
export const RECOVERY_OUTCOMES = [
  'unchanged',
  'restored',
  'regenerated',
  'busy',
  'missing',
  'failed',
] as const;
