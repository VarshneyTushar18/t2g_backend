import * as settingsModel from "./ecommGuru.model.js";
import * as draftsModel from "./ecommGuru.drafts.model.js";

function normalizeBase(url) {
  return String(url || "")
    .trim()
    .replace(/\/$/, "");
}

function authHeader(username, appPassword) {
  const raw = `${String(username || "").trim()}:${String(appPassword || "").replace(/\s+/g, "")}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

async function wpFetch(path, { method = "GET", body, headers = {} } = {}) {
  const full = await settingsModel.getSettingsWithSecret();
  const base = normalizeBase(full.site_url || "https://www.ecomm-guru.in");
  const username = full.wp_username;
  const password = full.wp_app_password;
  if (!username || !password) {
    const err = new Error(
      "WordPress credentials missing. Set username and Application Password in E-comm Guru Blogs → WordPress.",
    );
    err.status = 400;
    throw err;
  }

  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: authHeader(username, password),
      Accept: "application/json",
      ...headers,
    },
    body,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 500) };
  }

  if (!res.ok) {
    const err = formatWordPressError(res.status, json);
    throw err;
  }
  return json;
}

function formatWordPressError(status, json) {
  const code = json?.code ? String(json.code) : "";
  let msg =
    json?.message ||
    code ||
    `WordPress HTTP ${status}`;
  if (status === 403) {
    if (code === "rest_cannot_delete") {
      msg +=
        " The WordPress user for your Application Password must be an Administrator (delete_posts / delete_others_posts).";
    } else {
      msg +=
        " Often caused by REST DELETE being blocked — we retry via POST trash; if it persists, check security plugins or use wp-admin.";
    }
  }
  const err = new Error(msg);
  err.status = status;
  err.details = json;
  return err;
}

function stripHtmlTitle(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
}

function mapWpListPost(row) {
  const title = row.title;
  const rendered =
    typeof title === "object" && title !== null
      ? title.rendered
      : typeof title === "string"
        ? title
        : "";
  return {
    id: row.id,
    title: stripHtmlTitle(rendered),
    slug: row.slug,
    status: row.status,
    link: row.link,
    date: row.date,
    modified: row.modified,
  };
}

/** List posts on the client WordPress site (authenticated REST). */
export async function listWordPressPosts({
  page = 1,
  perPage = 20,
  status = "any",
  search = "",
} = {}) {
  const full = await settingsModel.getSettingsWithSecret();
  const base = normalizeBase(full.site_url || "https://www.ecomm-guru.in");
  const username = full.wp_username;
  const password = full.wp_app_password;
  if (!username || !password) {
    const err = new Error(
      "WordPress credentials missing. Set username and Application Password in E-comm Guru Blogs → WordPress.",
    );
    err.status = 400;
    throw err;
  }

  const params = new URLSearchParams({
    per_page: String(Math.min(100, Math.max(1, Number(perPage) || 20))),
    page: String(Math.max(1, Number(page) || 1)),
    context: "edit",
    _fields: "id,date,modified,slug,status,link,title",
    orderby: "date",
    order: "desc",
  });
  if (String(search || "").trim()) {
    params.set("search", String(search).trim());
  }
  const allowedStatuses = new Set([
    "publish",
    "draft",
    "pending",
    "future",
    "private",
    "trash",
  ]);
  if (status && status !== "any" && allowedStatuses.has(status)) {
    params.append("status", status);
  } else if (status === "any" || !status) {
    // WP REST expects repeated ?status=… params, not one comma-separated value.
    for (const s of allowedStatuses) {
      params.append("status", s);
    }
  } else {
    params.append("status", "publish");
  }

  const res = await fetch(`${base}/wp-json/wp/v2/posts?${params}`, {
    headers: {
      Authorization: authHeader(username, password),
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : [];
  } catch {
    json = null;
  }
  if (!res.ok) {
    const invalidStatus =
      res.status === 400 &&
      /status/i.test(String(json?.message || "")) &&
      (String(json?.code || "").includes("invalid") ||
        String(json?.code || "").includes("rest_invalid"));
    if (invalidStatus && (status === "any" || !status)) {
    const fallback = new URLSearchParams({
      per_page: params.get("per_page"),
      page: params.get("page"),
      context: "edit",
      _fields: "id,date,modified,slug,status,link,title",
      orderby: "date",
      order: "desc",
    });
    if (String(search || "").trim()) {
      fallback.set("search", String(search).trim());
    }
    fallback.append("status", "publish");
    fallback.append("status", "draft");
    const res2 = await fetch(`${base}/wp-json/wp/v2/posts?${fallback}`, {
      headers: {
        Authorization: authHeader(username, password),
        Accept: "application/json",
      },
    });
    const text2 = await res2.text();
    let json2 = null;
    try {
      json2 = text2 ? JSON.parse(text2) : [];
    } catch {
      json2 = null;
    }
    if (!res2.ok) {
      throw formatWordPressError(res2.status, json2);
    }
    const rows2 = Array.isArray(json2) ? json2 : [];
    return {
      posts: rows2.map(mapWpListPost),
      total: Number(res2.headers.get("x-wp-total") || rows2.length),
      total_pages: Number(res2.headers.get("x-wp-totalpages") || 1),
      page: Math.max(1, Number(page) || 1),
      per_page: Number(fallback.get("per_page")),
      status_filter_note:
        "WordPress limited status filter — showing published + draft only. Pick a specific status for trash/private.",
    };
    }
    throw formatWordPressError(res.status, json);
  }
  const rows = Array.isArray(json) ? json : [];
  return {
    posts: rows.map(mapWpListPost),
    total: Number(res.headers.get("x-wp-total") || rows.length),
    total_pages: Number(res.headers.get("x-wp-totalpages") || 1),
    page: Math.max(1, Number(page) || 1),
    per_page: Number(params.get("per_page")),
  };
}

async function fetchWordPressPostStatus(id) {
  try {
    const row = await wpFetch(
      `/wp-json/wp/v2/posts/${id}?context=edit&_fields=status`,
    );
    return row?.status || null;
  } catch {
    return null;
  }
}

async function trashWordPressPostById(id) {
  const postTrash = () =>
    wpFetch(`/wp-json/wp/v2/posts/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "trash" }),
    });
  const deleteToTrash = () =>
    wpFetch(`/wp-json/wp/v2/posts/${id}`, { method: "DELETE" });

  try {
    const updated = await postTrash();
    return { method: "post_status_trash", deleted: updated };
  } catch (err1) {
    const retryable =
      err1.status === 400 || err1.status === 403 || err1.status === 405 || err1.status === 501;
    if (!retryable) throw err1;
    try {
      const deleted = await deleteToTrash();
      return { method: "delete", deleted };
    } catch (err2) {
      const err = formatWordPressError(err2.status, err2.details);
      err.message = `Could not move post to Trash. ${err.message}`;
      throw err;
    }
  }
}

async function forceDeleteWordPressPostById(id) {
  try {
    const deleted = await wpFetch(`/wp-json/wp/v2/posts/${id}?force=true`, {
      method: "DELETE",
    });
    return { method: "delete_force", deleted };
  } catch (err) {
    const err2 = formatWordPressError(err.status, err.details);
    err2.message = `Permanent delete failed. ${err2.message}`;
    throw err2;
  }
}

/** Trash or permanently delete a post by WordPress post ID (not admin draft id). */
export async function deleteWordPressPost(wpPostId, { force = false, purge = false } = {}) {
  const id = Number(wpPostId);
  if (!id) {
    const err = new Error("Invalid WordPress post id");
    err.status = 400;
    throw err;
  }

  if (purge) {
    const status = await fetchWordPressPostStatus(id);
    if (status && status !== "trash") {
      await trashWordPressPostById(id);
    } else if (!status) {
      await trashWordPressPostById(id);
    }
    const out = await forceDeleteWordPressPostById(id);
    return {
      ok: true,
      wp_post_id: id,
      force: true,
      purged: true,
      ...out,
    };
  }

  if (!force) {
    const out = await trashWordPressPostById(id);
    return {
      ok: true,
      wp_post_id: id,
      force: false,
      ...out,
    };
  }

  const status = await fetchWordPressPostStatus(id);
  if (status && status !== "trash") {
    await trashWordPressPostById(id);
  }
  const out = await forceDeleteWordPressPostById(id);
  return { ok: true, wp_post_id: id, force: true, ...out };
}

export async function testWordPressConnection(overrides = {}) {
  const full = await settingsModel.getSettingsWithSecret();
  const username =
    String(overrides.wp_username || "").trim() || full.wp_username;
  const password =
    String(overrides.wp_app_password || "").replace(/\s+/g, "") ||
    full.wp_app_password;
  const base = normalizeBase(
    overrides.site_url || full.site_url || "https://www.ecomm-guru.in",
  );

  if (!username || !password) {
    return { ok: false, message: "Username and Application Password required" };
  }

  const res = await fetch(`${base}/wp-json/wp/v2/users/me?context=edit`, {
    headers: {
      Authorization: authHeader(username, password),
      Accept: "application/json",
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: data.message || `HTTP ${res.status}` };
  }
  const roles = Array.isArray(data.roles) ? data.roles : [];
  const canDelete =
    data.capabilities?.delete_posts ||
    data.capabilities?.delete_others_posts ||
    roles.includes("administrator");
  let message = `Connected as ${data.name || data.slug || username}`;
  if (roles.length) message += ` (${roles.join(", ")})`;
  if (!canDelete) {
    message +=
      " — warning: this account may not delete posts via REST; use an Administrator for Trash/Delete in Site posts.";
  }
  return {
    ok: true,
    message,
    user: { id: data.id, name: data.name, slug: data.slug, roles },
    can_delete_posts: Boolean(canDelete),
  };
}

async function uploadMediaFromUrl(imageUrl, title) {
  const url = String(imageUrl || "").trim();
  if (!url) return null;
  const media = await wpFetch("/wp-json/wp/v2/media", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: title || "Featured image",
      status: "publish",
      source_url: url,
    }),
  });
  return media?.id || null;
}

export async function pushDraftToWordPress(draftId, { publishLive = false } = {}) {
  const draft = await draftsModel.getDraftById(draftId);
  if (!draft) {
    const err = new Error(`Draft ${draftId} not found`);
    err.status = 404;
    throw err;
  }

  const settings = await settingsModel.getSettings();
  const categoryIds = (settings.default_category_ids || [1]).map(Number).filter(Boolean);

  await draftsModel.updateDraftPushStatus(draftId, {
    wordpress_push_status: "processing",
    wordpress_push_step: "Preparing WordPress post",
    wordpress_push_error: null,
  });

  try {
    let featuredMediaId = draft.wp_featured_media_id || null;
    if (!featuredMediaId && draft.featured_image) {
      await draftsModel.updateDraftPushStatus(draftId, {
        wordpress_push_step: "Uploading featured image",
      });
      featuredMediaId = await uploadMediaFromUrl(
        draft.featured_image,
        draft.title,
      );
    }

    const status = publishLive ? "publish" : "draft";
    const payload = {
      title: draft.title,
      content: draft.content,
      excerpt: draft.excerpt || "",
      slug: draft.slug,
      status,
      categories: categoryIds.length ? categoryIds : [1],
    };
    if (featuredMediaId) payload.featured_media = featuredMediaId;

    await draftsModel.updateDraftPushStatus(draftId, {
      wordpress_push_step: publishLive ? "Publishing live" : "Saving as draft",
    });

    let post;
    if (draft.wp_post_id) {
      post = await wpFetch(`/wp-json/wp/v2/posts/${draft.wp_post_id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } else {
      post = await wpFetch("/wp-json/wp/v2/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    const liveUrl = post.link || null;
    await draftsModel.updateDraftAfterPush(draftId, {
      wp_post_id: post.id,
      live_url: liveUrl,
    });
    await draftsModel.updateDraftPushStatus(draftId, {
      wordpress_push_status: "pushed",
      wordpress_pushed_at: new Date(),
      wordpress_push_error: null,
      wordpress_push_step: "Done",
    });

    return {
      ok: true,
      published: publishLive,
      wp_post_id: post.id,
      live_url: liveUrl,
      status: post.status,
    };
  } catch (err) {
    await draftsModel.updateDraftPushStatus(draftId, {
      wordpress_push_status: "failed",
      wordpress_push_error: String(err.message || err).slice(0, 2000),
      wordpress_push_step: "Failed",
    });
    throw err;
  }
}

/** Trash or permanently delete the WordPress post linked to an admin draft. */
export async function removeDraftFromWordPress(draftId, { force = false } = {}) {
  const draft = await draftsModel.getDraftById(draftId);
  if (!draft) {
    const err = new Error(`Draft ${draftId} not found`);
    err.status = 404;
    throw err;
  }
  const wpPostId = Number(draft.wp_post_id);
  if (!wpPostId) {
    const err = new Error(
      "This draft was never linked to a WordPress post (no wp_post_id). Delete the post in wp-admin if it exists.",
    );
    err.status = 400;
    throw err;
  }

  const query = force ? "?force=true" : "";
  const deleted = await wpFetch(`/wp-json/wp/v2/posts/${wpPostId}${query}`, {
    method: "DELETE",
  });

  await draftsModel.clearDraftWordPressLink(draftId);

  return {
    ok: true,
    wp_post_id: wpPostId,
    force: Boolean(force),
    deleted,
  };
}