const BASE_URL = "https://connect.mailerlite.com/api";

function authHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

async function parseJson(res) {
  return res.json().catch(() => ({}));
}

export async function testMailerLiteConnection(apiKey) {
  if (!apiKey) {
    const err = new Error(
      "MailerLite API key is missing. Add it in MailerLite Blogs → MailerLite.",
    );
    err.status = 400;
    throw err;
  }

  const res = await fetch(`${BASE_URL}/groups?limit=20`, {
    headers: authHeaders(apiKey),
  });

  const body = await parseJson(res);

  if (res.status === 401) {
    const err = new Error("MailerLite rejected the API key (401 Unauthenticated).");
    err.status = 401;
    throw err;
  }

  if (!res.ok) {
    const err = new Error(body?.message || `MailerLite API error (${res.status})`);
    err.status = res.status;
    throw err;
  }

  const groups = Array.isArray(body?.data) ? body.data : [];
  return {
    ok: true,
    group_count: groups.length,
    groups: groups.map((g) => ({
      id: String(g.id),
      name: g.name,
      active_count: g.active_count,
    })),
  };
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Build a short excerpt+CTA HTML body for newsletter campaigns.
 */
export function buildExcerptLinkHtml({ title, excerpt, blogUrl }) {
  const safeTitle = escapeHtml(title || "New blog post");
  const safeExcerpt = escapeHtml(
    String(excerpt || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 320) || "We just published a new article. Read it on our blog.",
  );
  const href = String(blogUrl || "").trim();
  const cta = href
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(href)}" style="display:inline-block;background:#1A3760;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:600;">Read the full article</a></p>
       <p style="font-size:13px;color:#64748b;"><a href="${escapeHtml(href)}">${escapeHtml(href)}</a></p>`
    : "";

  return `<!DOCTYPE html>
<html><body style="font-family:Arial,sans-serif;line-height:1.55;color:#333;max-width:560px;margin:0 auto;padding:24px;">
  <h1 style="font-size:22px;line-height:1.3;color:#1A3760;margin:0 0 12px;">${safeTitle}</h1>
  <p style="margin:0 0 8px;font-size:16px;">${safeExcerpt}</p>
  ${cta}
  <p style="font-size:12px;color:#94a3b8;margin-top:32px;">You're receiving this because you subscribed to our blog updates.</p>
</body></html>`;
}

/**
 * Create a regular campaign and send it immediately to a group.
 * @returns {{ ok: true, campaign_id: string, status?: string }}
 */
export async function createAndSendNewsletterCampaign({
  apiKey,
  groupId,
  name,
  subject,
  from,
  fromName,
  replyTo,
  html,
}) {
  if (!apiKey) {
    const err = new Error("MailerLite API key is missing.");
    err.status = 400;
    throw err;
  }
  if (!groupId) {
    const err = new Error("MailerLite subscriber group ID is missing.");
    err.status = 400;
    throw err;
  }
  if (!from || !fromName) {
    const err = new Error(
      "Newsletter from email and from name are required in MailerLite settings.",
    );
    err.status = 400;
    throw err;
  }

  const createRes = await fetch(`${BASE_URL}/campaigns`, {
    method: "POST",
    headers: authHeaders(apiKey),
    body: JSON.stringify({
      name: String(name || subject || "Blog newsletter").slice(0, 255),
      type: "regular",
      emails: [
        {
          subject: String(subject || name || "New blog post").slice(0, 255),
          from: String(from).trim(),
          from_name: String(fromName).trim().slice(0, 255),
          reply_to: String(replyTo || from).trim(),
          content: html,
        },
      ],
      groups: [String(groupId)],
    }),
  });

  const createBody = await parseJson(createRes);
  if (!createRes.ok) {
    const detail =
      createBody?.message ||
      createBody?.errors?.[0]?.message ||
      JSON.stringify(createBody?.errors || createBody).slice(0, 400);
    const err = new Error(
      `MailerLite create campaign failed (${createRes.status}): ${detail}`,
    );
    err.status = createRes.status;
    throw err;
  }

  const campaignId = String(createBody?.data?.id || "");
  if (!campaignId) {
    const err = new Error("MailerLite created a campaign but returned no id.");
    err.status = 502;
    throw err;
  }

  const scheduleRes = await fetch(`${BASE_URL}/campaigns/${campaignId}/schedule`, {
    method: "POST",
    headers: authHeaders(apiKey),
    body: JSON.stringify({ delivery: "instant" }),
  });
  const scheduleBody = await parseJson(scheduleRes);
  if (!scheduleRes.ok) {
    const detail =
      scheduleBody?.message ||
      scheduleBody?.errors?.[0]?.message ||
      JSON.stringify(scheduleBody?.errors || scheduleBody).slice(0, 400);
    const err = new Error(
      `MailerLite schedule/send failed (${scheduleRes.status}) for campaign ${campaignId}: ${detail}`,
    );
    err.status = scheduleRes.status;
    err.campaign_id = campaignId;
    throw err;
  }

  return {
    ok: true,
    campaign_id: campaignId,
    status: scheduleBody?.data?.status || createBody?.data?.status || "sent",
  };
}
