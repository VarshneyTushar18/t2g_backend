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
    const msg =
      json?.message ||
      json?.code ||
      `WordPress HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.details = json;
    throw err;
  }
  return json;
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
  if (status && status !== "any") {
    params.set("status", status);
  } else {
    params.set("status", "publish,draft,pending,future,private,trash");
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
    const msg = json?.message || json?.code || `WordPress HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.details = json;
    throw err;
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

/** Trash or permanently delete a post by WordPress post ID (not admin draft id). */
export async function deleteWordPressPost(wpPostId, { force = false } = {}) {
  const id = Number(wpPostId);
  if (!id) {
    const err = new Error("Invalid WordPress post id");
    err.status = 400;
    throw err;
  }
  const query = force ? "?force=true" : "";
  const deleted = await wpFetch(`/wp-json/wp/v2/posts/${id}${query}`, {
    method: "DELETE",
  });
  return { ok: true, wp_post_id: id, force: Boolean(force), deleted };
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

  const res = await fetch(`${base}/wp-json/wp/v2/users/me`, {
    headers: {
      Authorization: authHeader(username, password),
      Accept: "application/json",
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: data.message || `HTTP ${res.status}` };
  }
  return {
    ok: true,
    message: `Connected as ${data.name || data.slug || username}`,
    user: { id: data.id, name: data.name, slug: data.slug },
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