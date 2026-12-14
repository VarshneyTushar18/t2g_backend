import blogDb from "../../config/blogDb.js";
import {
  encryptSecret,
  decryptSecret,
} from "../agents/ai-integrations/aiIntegrations.model.js";

const DEFAULTS = {
  project_name: "Ecommerce Guru",
  site_url: "https://www.ecomm-guru.in",
  client_blog_url: "https://www.ecomm-guru.in",
  wp_username: "admin",
  default_category_ids: [1],
  wordpress_allow_direct_publish: true,
  wordpress_auto_push_after_approve: true,
  approval_emails: [],
  timezone: "Asia/Kolkata",
  automation_enabled: false,
  notes:
    "AI blog agent for www.ecomm-guru.in — approval email then WordPress REST publish.",
};

function parseJsonArray(value, fallback = []) {
  if (!value) return fallback;
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseCategoryIds(value) {
  const arr = parseJsonArray(value, DEFAULTS.default_category_ids);
  return arr.map(Number).filter((n) => n > 0);
}

function mapRow(row) {
  if (!row) {
    return {
      ...DEFAULTS,
      has_wp_app_password: false,
      wp_app_password_hint: null,
    };
  }
  return {
    project_name: row.project_name || DEFAULTS.project_name,
    site_url: row.site_url || DEFAULTS.site_url,
    client_blog_url: row.client_blog_url || DEFAULTS.client_blog_url,
    wp_username: row.wp_username || DEFAULTS.wp_username,
    default_category_ids: parseCategoryIds(row.default_category_ids),
    wordpress_allow_direct_publish: row.wordpress_allow_direct_publish !== 0,
    wordpress_auto_push_after_approve: row.wordpress_auto_push_after_approve !== 0,
    has_wp_app_password: Boolean(row.wp_app_password_enc),
    wp_app_password_hint: row.wp_app_password_hint || null,
    approval_emails: parseJsonArray(row.approval_emails, []),
    timezone: row.timezone || DEFAULTS.timezone,
    automation_enabled: Boolean(row.automation_enabled),
    notes: row.notes || "",
    updated_at: row.updated_at || null,
    updated_by: row.updated_by || null,
  };
}

export async function ensureEcommGuruTables() {
  await blogDb.query(`
    CREATE TABLE IF NOT EXISTS ecomm_guru_settings (
      id TINYINT PRIMARY KEY DEFAULT 1,
      project_name VARCHAR(120) NOT NULL DEFAULT 'Ecommerce Guru',
      site_url VARCHAR(500) NOT NULL DEFAULT 'https://www.ecomm-guru.in',
      client_blog_url VARCHAR(500) NULL,
      wp_username VARCHAR(120) NULL,
      wp_app_password_enc TEXT NULL,
      wp_app_password_hint VARCHAR(32) NULL,
      default_category_ids JSON NULL,
      wordpress_allow_direct_publish TINYINT(1) NOT NULL DEFAULT 1,
      wordpress_auto_push_after_approve TINYINT(1) NOT NULL DEFAULT 1,
      approval_emails JSON NULL,
      timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
      automation_enabled TINYINT(1) NOT NULL DEFAULT 0,
      notes TEXT NULL,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      updated_by VARCHAR(255) NULL
    )
  `);

  await blogDb.query(
    `INSERT INTO ecomm_guru_settings (id, project_name, site_url, client_blog_url, notes)
     VALUES (1, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE project_name = project_name`,
    [
      DEFAULTS.project_name,
      DEFAULTS.site_url,
      DEFAULTS.client_blog_url,
      DEFAULTS.notes,
    ],
  );
}

export async function getSettings() {
  await ensureEcommGuruTables();
  const [rows] = await blogDb.query(
    "SELECT * FROM ecomm_guru_settings WHERE id = 1 LIMIT 1",
  );
  return mapRow(rows[0]);
}

export async function getSettingsWithSecret() {
  const [rows] = await blogDb.query(
    "SELECT * FROM ecomm_guru_settings WHERE id = 1 LIMIT 1",
  );
  const row = rows[0];
  const settings = mapRow(row);
  if (row?.wp_app_password_enc) {
    try {
      settings.wp_app_password = decryptSecret(row.wp_app_password_enc);
    } catch {
      settings.wp_app_password = null;
    }
  } else {
    settings.wp_app_password = null;
  }
  return settings;
}

function makeHint(secret) {
  const key = String(secret || "");
  if (key.length < 8) return key ? "••••" : null;
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export async function upsertSettings(payload = {}, updatedBy = null) {
  await ensureEcommGuruTables();
  const current = await getSettingsWithSecret();
  const [rows] = await blogDb.query(
    "SELECT wp_app_password_enc, wp_app_password_hint FROM ecomm_guru_settings WHERE id = 1 LIMIT 1",
  );
  const existingEnc = rows[0]?.wp_app_password_enc || null;
  const existingHint = rows[0]?.wp_app_password_hint || null;

  const newPassword = String(payload.wp_app_password || "").trim();
  const enc = newPassword
    ? encryptSecret(newPassword)
    : existingEnc;
  const hint = newPassword
    ? makeHint(newPassword.replace(/\s+/g, ""))
    : existingHint;

  const approvalEmails =
    payload.approval_emails !== undefined
      ? JSON.stringify(
          parseJsonArray(
            Array.isArray(payload.approval_emails)
              ? payload.approval_emails
              : String(payload.approval_emails || "")
                  .split(/[,;\n]/)
                  .map((s) => s.trim())
                  .filter(Boolean),
          ),
        )
      : JSON.stringify(current.approval_emails || []);

  const categoryIds =
    payload.default_category_ids !== undefined
      ? JSON.stringify(parseCategoryIds(payload.default_category_ids))
      : JSON.stringify(current.default_category_ids || [1]);

  await blogDb.query(
    `INSERT INTO ecomm_guru_settings
      (id, project_name, site_url, client_blog_url, wp_username, wp_app_password_enc, wp_app_password_hint,
       default_category_ids, wordpress_allow_direct_publish, wordpress_auto_push_after_approve,
       approval_emails, timezone, automation_enabled, notes, updated_by)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       project_name = VALUES(project_name),
       site_url = VALUES(site_url),
       client_blog_url = VALUES(client_blog_url),
       wp_username = VALUES(wp_username),
       wp_app_password_enc = COALESCE(VALUES(wp_app_password_enc), wp_app_password_enc),
       wp_app_password_hint = COALESCE(VALUES(wp_app_password_hint), wp_app_password_hint),
       default_category_ids = VALUES(default_category_ids),
       wordpress_allow_direct_publish = VALUES(wordpress_allow_direct_publish),
       wordpress_auto_push_after_approve = VALUES(wordpress_auto_push_after_approve),
       approval_emails = VALUES(approval_emails),
       timezone = VALUES(timezone),
       automation_enabled = VALUES(automation_enabled),
       notes = VALUES(notes),
       updated_by = VALUES(updated_by)`,
    [
      payload.project_name ?? current.project_name,
      payload.site_url ?? current.site_url,
      payload.client_blog_url ?? current.client_blog_url,
      payload.wp_username ?? current.wp_username,
      enc,
      hint,
      categoryIds,
      payload.wordpress_allow_direct_publish !== undefined
        ? payload.wordpress_allow_direct_publish
          ? 1
          : 0
        : current.wordpress_allow_direct_publish
          ? 1
          : 0,
      payload.wordpress_auto_push_after_approve !== undefined
        ? payload.wordpress_auto_push_after_approve
          ? 1
          : 0
        : current.wordpress_auto_push_after_approve
          ? 1
          : 0,
      approvalEmails,
      payload.timezone ?? current.timezone,
      payload.automation_enabled !== undefined
        ? payload.automation_enabled
          ? 1
          : 0
        : current.automation_enabled
          ? 1
          : 0,
      payload.notes ?? current.notes,
      updatedBy,
    ],
  );

  return getSettings();
}

export function wordpressConfigured(settings) {
  return Boolean(
    settings?.wp_username &&
      (settings?.has_wp_app_password || settings?.wp_app_password),
  );
}

export function buildSetupChecklist(settings) {
  const items = [
    {
      id: "site_url",
      label: "WordPress site URL (https://www.ecomm-guru.in)",
      done: Boolean(settings.site_url?.includes("ecomm-guru")),
    },
    {
      id: "wp_credentials",
      label: "WordPress Application Password",
      done: settings.has_wp_app_password,
    },
    {
      id: "approval_emails",
      label: "Team approval emails",
      done: (settings.approval_emails || []).length > 0,
    },
    {
      id: "categories",
      label: "Default category IDs for new posts",
      done: (settings.default_category_ids || []).length > 0,
    },
  ];
  const done = items.filter((i) => i.done).length;
  return { items, done, total: items.length, ready_percent: Math.round((done / items.length) * 100) };
}