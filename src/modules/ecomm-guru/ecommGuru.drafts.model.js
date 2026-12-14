import blogDb from "../../config/blogDb.js";

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200);
}

export async function ensureEcommGuruDraftsTable() {
  await blogDb.query(`
    CREATE TABLE IF NOT EXISTS ecomm_guru_drafts (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(500) NOT NULL,
      slug VARCHAR(255) NOT NULL,
      excerpt TEXT NULL,
      content LONGTEXT NOT NULL,
      featured_image VARCHAR(500) NULL,
      focus_keyword VARCHAR(255) NULL,
      status ENUM('draft', 'pending', 'ready_for_wordpress') NOT NULL DEFAULT 'draft',
      author_name VARCHAR(255) NULL DEFAULT 'Ecommerce Guru Team',
      created_by VARCHAR(255) NULL,
      thread_id VARCHAR(36) NULL,
      wordpress_push_status ENUM('idle','processing','pushed','failed') NOT NULL DEFAULT 'idle',
      wordpress_pushed_at TIMESTAMP NULL,
      wordpress_push_error TEXT NULL,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_ecommGuru_drafts_status (status),
      KEY idx_ecommGuru_drafts_slug (slug),
      KEY idx_ecommGuru_drafts_ml_push (wordpress_push_status)
    )
  `);
  const alters = [
    {
      col: "wordpress_push_status",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wordpress_push_status ENUM('idle','processing','pushed','failed') NOT NULL DEFAULT 'idle' AFTER thread_id",
    },
    {
      col: "wordpress_pushed_at",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wordpress_pushed_at TIMESTAMP NULL AFTER wordpress_push_status",
    },
    {
      col: "wordpress_push_error",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wordpress_push_error TEXT NULL AFTER wordpress_pushed_at",
    },
    {
      col: "wordpress_push_step",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wordpress_push_step VARCHAR(500) NULL AFTER wordpress_push_error",
    },
    {
      col: "newsletter_campaign_id",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN newsletter_campaign_id VARCHAR(64) NULL AFTER wordpress_push_step",
    },
    {
      col: "newsletter_sent_at",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN newsletter_sent_at TIMESTAMP NULL AFTER newsletter_campaign_id",
    },
    {
      col: "newsletter_error",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN newsletter_error TEXT NULL AFTER newsletter_sent_at",
    },
    {
      col: "wp_post_id",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wp_post_id INT UNSIGNED NULL AFTER newsletter_error",
    },
    {
      col: "wp_featured_media_id",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN wp_featured_media_id INT UNSIGNED NULL AFTER wp_post_id",
    },
    {
      col: "live_url",
      sql: "ALTER TABLE ecomm_guru_drafts ADD COLUMN live_url VARCHAR(500) NULL AFTER wp_featured_media_id",
    },
  ];
  const [cols] = await blogDb.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ecomm_guru_drafts'`,
  );
  const existing = new Set(cols.map((c) => c.COLUMN_NAME));
  for (const { col, sql } of alters) {
    if (!existing.has(col)) await blogDb.query(sql);
  }
}

function mapDraft(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    slug: row.slug,
    excerpt: row.excerpt || "",
    content: row.content,
    featured_image: row.featured_image || null,
    focus_keyword: row.focus_keyword || null,
    status: row.status,
    author_name: row.author_name || "Ecommerce Guru Team",
    wordpress_push_status: row.wordpress_push_status || "idle",
    wordpress_pushed_at: row.wordpress_pushed_at || null,
    wordpress_push_error: row.wordpress_push_error || null,
    wordpress_push_step: row.wordpress_push_step || null,
    newsletter_campaign_id: row.newsletter_campaign_id || null,
    newsletter_sent_at: row.newsletter_sent_at || null,
    newsletter_error: row.newsletter_error || null,
    wp_post_id: row.wp_post_id || null,
    wp_featured_media_id: row.wp_featured_media_id || null,
    live_url: row.live_url || null,
    client_blog_url: null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function updateDraftPushStatus(id, patch) {
  const sets = ["updated_at = CURRENT_TIMESTAMP"];
  const vals = [];
  if (patch.wordpress_push_status !== undefined) {
    sets.push("wordpress_push_status = ?");
    vals.push(patch.wordpress_push_status);
  }
  if (patch.wordpress_pushed_at !== undefined) {
    sets.push("wordpress_pushed_at = ?");
    vals.push(patch.wordpress_pushed_at);
  }
  if (patch.wordpress_push_error !== undefined) {
    sets.push("wordpress_push_error = ?");
    vals.push(patch.wordpress_push_error);
  }
  if (patch.wordpress_push_step !== undefined) {
    sets.push("wordpress_push_step = ?");
    vals.push(patch.wordpress_push_step);
  }
  if (patch.newsletter_campaign_id !== undefined) {
    sets.push("newsletter_campaign_id = ?");
    vals.push(patch.newsletter_campaign_id);
  }
  if (patch.newsletter_sent_at !== undefined) {
    sets.push("newsletter_sent_at = ?");
    vals.push(patch.newsletter_sent_at);
  }
  if (patch.newsletter_error !== undefined) {
    sets.push("newsletter_error = ?");
    vals.push(patch.newsletter_error);
  }
  vals.push(id);
  await blogDb.query(
    `UPDATE ecomm_guru_drafts SET ${sets.join(", ")} WHERE id = ?`,
    vals,
  );
}

export async function updateDraftNewsletterStatus(id, patch) {
  return updateDraftPushStatus(id, {
    newsletter_campaign_id: patch.newsletter_campaign_id,
    newsletter_sent_at: patch.newsletter_sent_at,
    newsletter_error: patch.newsletter_error,
  });
}

export async function clearDraftWordPressLink(id) {
  await blogDb.query(
    `UPDATE ecomm_guru_drafts SET
       wp_post_id = NULL,
       wp_featured_media_id = NULL,
       live_url = NULL,
       wordpress_push_status = 'idle',
       wordpress_push_error = NULL,
       wordpress_push_step = NULL,
       wordpress_pushed_at = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [Number(id)],
  );
}

export async function updateDraftAfterPush(id, patch) {
  const sets = ["updated_at = CURRENT_TIMESTAMP"];
  const vals = [];
  if (patch.wp_post_id !== undefined) {
    sets.push("wp_post_id = ?");
    vals.push(patch.wp_post_id);
  }
  if (patch.wp_featured_media_id !== undefined) {
    sets.push("wp_featured_media_id = ?");
    vals.push(patch.wp_featured_media_id);
  }
  if (patch.live_url !== undefined) {
    sets.push("live_url = ?");
    vals.push(patch.live_url);
  }
  vals.push(id);
  await blogDb.query(
    `UPDATE ecomm_guru_drafts SET ${sets.join(", ")} WHERE id = ?`,
    vals,
  );
}

export async function createDraft(data) {
  const title = String(data.title || "").trim();
  const slug = data.slug || slugify(title);
  const [result] = await blogDb.query(
    `INSERT INTO ecomm_guru_drafts
      (title, slug, excerpt, content, featured_image, focus_keyword, status, author_name, created_by, thread_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      title,
      slug,
      data.excerpt || title.slice(0, 160),
      data.content,
      data.featured_image || null,
      data.focus_keyword || null,
      data.status || "draft",
      data.author_name || "Ecommerce Guru Team",
      data.created_by || null,
      data.thread_id || null,
    ],
  );
  return getDraftById(result.insertId);
}

export async function updateDraftStatus(id, status) {
  await blogDb.query(
    `UPDATE ecomm_guru_drafts SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [status, Number(id)],
  );
}

export async function getDraftById(id) {
  const [rows] = await blogDb.query(
    "SELECT * FROM ecomm_guru_drafts WHERE id = ? LIMIT 1",
    [id],
  );
  const draft = mapDraft(rows[0]);
  if (draft) {
    draft.client_blog_url = null;
    draft.wordpress_note =
      "E-comm Guru Blogs draft — push to WordPress via REST API after approval.";
  }
  return draft;
}

export async function deleteDraftById(id) {
  const draftId = Number(id);
  const draft = await getDraftById(draftId);
  if (!draft) return null;
  await blogDb.query(
    `DELETE FROM ecomm_guru_draft_approvals WHERE draft_id = ?`,
    [draftId],
  );
  await blogDb.query(`DELETE FROM ecomm_guru_drafts WHERE id = ?`, [draftId]);
  return draft;
}

export async function deleteDraftsByIds(ids = []) {
  const draftIds = [...new Set(ids.map((id) => Number(id)).filter((id) => id > 0))];
  if (!draftIds.length) {
    return { deleted: [], notFound: [], onWordPress: 0 };
  }

  const placeholders = draftIds.map(() => "?").join(", ");
  const [rows] = await blogDb.query(
    `SELECT id, title, wordpress_push_status
     FROM ecomm_guru_drafts WHERE id IN (${placeholders})`,
    draftIds,
  );
  const foundIds = rows.map((row) => row.id);
  const notFound = draftIds.filter((id) => !foundIds.includes(id));
  if (!foundIds.length) {
    return { deleted: [], notFound, onWordPress: 0 };
  }

  const foundPlaceholders = foundIds.map(() => "?").join(", ");
  await blogDb.query(
    `DELETE FROM ecomm_guru_draft_approvals WHERE draft_id IN (${foundPlaceholders})`,
    foundIds,
  );
  await blogDb.query(
    `DELETE FROM ecomm_guru_drafts WHERE id IN (${foundPlaceholders})`,
    foundIds,
  );

  const onWordPress = rows.filter((row) => row.wordpress_push_status === "pushed").length;
  return {
    deleted: rows.map((row) => ({ id: row.id, title: row.title })),
    notFound,
    onWordPress,
  };
}

/** When the bot is idle but DB still says processing (manual stop, crash, pm2 restart). */
export async function failOrphanedProcessingDrafts(
  message = "Push stopped — bot is not running. Use Retry push.",
) {
  const [result] = await blogDb.query(
    `UPDATE ecomm_guru_drafts
     SET wordpress_push_status = 'failed',
         wordpress_push_error = ?,
         wordpress_push_step = 'Stopped',
         updated_at = CURRENT_TIMESTAMP
     WHERE wordpress_push_status = 'processing'`,
    [String(message).slice(0, 2000)],
  );
  return result.affectedRows ?? 0;
}

export async function listDrafts({ limit = 20 } = {}) {
  const [rows] = await blogDb.query(
    `SELECT id, title, slug, excerpt, status, featured_image, author_name,
            wordpress_push_status, wordpress_pushed_at, wordpress_push_error,
            wordpress_push_step, wp_post_id, live_url,
            newsletter_campaign_id, newsletter_sent_at, newsletter_error,
            created_at, updated_at
     FROM ecomm_guru_drafts
     ORDER BY created_at DESC
     LIMIT ?`,
    [Number(limit)],
  );
  return rows.map(mapDraft);
}

/** @returns {Record<number, number>} wp_post_id → admin draft id */
export async function mapWpPostIdsToAdminDraftIds() {
  const [rows] = await blogDb.query(
    `SELECT id, wp_post_id FROM ecomm_guru_drafts WHERE wp_post_id IS NOT NULL`,
  );
  const map = {};
  for (const row of rows) {
    const wpId = Number(row.wp_post_id);
    if (wpId) map[wpId] = Number(row.id);
  }
  return map;
}

export async function findDraftIdByWpPostId(wpPostId) {
  const [rows] = await blogDb.query(
    `SELECT id FROM ecomm_guru_drafts WHERE wp_post_id = ? LIMIT 1`,
    [Number(wpPostId)],
  );
  return rows[0]?.id ? Number(rows[0].id) : null;
}
