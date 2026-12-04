import * as settingsModel from "./blog20.model.js";
import * as draftsModel from "./blog20.drafts.model.js";
import {
  buildExcerptLinkHtml,
  createAndSendNewsletterCampaign,
} from "./blog20.mailerlite.js";

function stripHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildPublicBlogUrl(settings, draft) {
  const base = String(settings.client_blog_url || settings.client_site_url || "")
    .trim()
    .replace(/\/+$/, "");
  const slug = String(draft.slug || "").trim().replace(/^\/+/, "");
  if (!base) return "";
  if (!slug) return base;
  if (/\/blog$/i.test(base)) return `${base}/${slug}`;
  return `${base}/${slug}`;
}

/**
 * After a draft is published live on the MailerLite website, optionally
 * email the configured subscriber group (timing = on_approve).
 * Never throws to the caller — failures are stored on the draft.
 */
export async function maybeSendNewsletterAfterLivePublish(draftId) {
  const id = Number(draftId);
  if (!id) return { skipped: true, reason: "invalid_draft" };

  try {
    const draft = await draftsModel.getDraftById(id);
    if (!draft) return { skipped: true, reason: "draft_not_found" };

    if (draft.newsletter_campaign_id) {
      console.log(
        `[blog-2.0] newsletter skip draft #${id}: already sent campaign ${draft.newsletter_campaign_id}`,
      );
      return {
        skipped: true,
        reason: "already_sent",
        campaign_id: draft.newsletter_campaign_id,
      };
    }

    const settings = await settingsModel.getSettingsWithSecret();
    if (settings.newsletter_send_timing !== "on_approve") {
      console.log(
        `[blog-2.0] newsletter skip draft #${id}: timing=${settings.newsletter_send_timing}`,
      );
      return { skipped: true, reason: "timing_not_on_approve" };
    }

    const apiKey = settings.mailerlite_api_key;
    const groupId = String(settings.mailerlite_group_id || "").trim();
    if (!apiKey || !groupId) {
      const reason = !apiKey ? "missing_api_key" : "missing_group_id";
      console.log(`[blog-2.0] newsletter skip draft #${id}: ${reason}`);
      await draftsModel.updateDraftNewsletterStatus(id, {
        newsletter_error: `Newsletter skipped: ${reason}. Set API token + subscriber group in MailerLite Blogs settings.`,
      });
      return { skipped: true, reason };
    }

    const blogUrl = buildPublicBlogUrl(settings, draft);
    const excerpt =
      draft.excerpt ||
      stripHtml(draft.content).slice(0, 280) ||
      draft.title;
    const html = buildExcerptLinkHtml({
      title: draft.title,
      excerpt,
      blogUrl,
    });

    const result = await createAndSendNewsletterCampaign({
      apiKey,
      groupId,
      name: `${draft.title} - BLOG-${id}`.slice(0, 255),
      subject: draft.title,
      from: settings.mailerlite_from_email,
      fromName: settings.mailerlite_from_name || "Bright CRM",
      replyTo: settings.mailerlite_from_email,
      html,
    });

    await draftsModel.updateDraftNewsletterStatus(id, {
      newsletter_campaign_id: result.campaign_id,
      newsletter_sent_at: new Date(),
      newsletter_error: null,
    });

    console.log(
      `[blog-2.0] newsletter sent for draft #${id} campaign=${result.campaign_id}`,
    );
    return { ok: true, campaign_id: result.campaign_id };
  } catch (err) {
    const message = err?.message || String(err);
    console.error(`[blog-2.0] newsletter failed for draft #${id}:`, message);
    try {
      await draftsModel.updateDraftNewsletterStatus(id, {
        newsletter_campaign_id: err?.campaign_id || null,
        newsletter_error: message.slice(0, 2000),
      });
    } catch (persistErr) {
      console.error(
        `[blog-2.0] could not persist newsletter error for draft #${id}:`,
        persistErr.message,
      );
    }
    return { ok: false, error: message };
  }
}
