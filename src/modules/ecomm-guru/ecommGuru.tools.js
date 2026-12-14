import { tool } from "@openai/agents";
import { z } from "zod";
import { markdownToHtml } from "../agents/blog/blogAgent.tools.js";
import { humanizeBlogHtml } from "../agents/blog/blogAgent.humanize.js";
import * as draftsModel from "./ecommGuru.drafts.model.js";
import * as settingsModel from "./ecommGuru.model.js";
import { pushDraftToWordPress } from "./ecommGuru.wordpress.js";
import { requestEcommGuruDraftApproval } from "./ecommGuru.approval.service.js";

export function createEcommGuruAgentTools({ userId, threadId, humanizePercent = 70 }) {
  const createEcommGuruBlogDraft = tool({
    name: "create_ecomm_guru_blog_draft",
    description:
      "Save an Ecommerce Guru blog draft for www.ecomm-guru.in (WordPress). India ecommerce guides, ~1000–1800 words, H2 sections, HTML figures. NEVER use Tech2Globe blog tools.",
    parameters: z.object({
      title: z.string(),
      content: z.string().describe("Full body as clean HTML or Markdown"),
      excerpt: z.string().nullable().default(null),
      metaDescription: z.string().nullable().default(null),
      focusKeyword: z.string().nullable().default(null),
      slug: z.string().nullable().default(null),
      author_name: z.string().nullable().default("Ecommerce Guru Team"),
      featured_image: z.string().nullable().default(null),
      status: z.enum(["draft", "pending", "ready_for_wordpress"]).default("draft"),
    }),
    execute: async (params) => {
      const settings = await settingsModel.getSettings();
      let html = markdownToHtml(params.content);
      html = await humanizeBlogHtml(html, {
        humanizePercent,
        title: params.title,
      });
      const excerpt = (
        params.excerpt ||
        params.metaDescription ||
        params.title
      ).slice(0, 300);
      const draft = await draftsModel.createDraft({
        title: params.title,
        slug: params.slug,
        excerpt,
        content: html,
        featured_image: params.featured_image,
        focus_keyword: params.focusKeyword,
        status: params.status,
        author_name: params.author_name,
        created_by: userId,
        thread_id: threadId,
      });
      const blogBase = settings.client_blog_url || settings.site_url || "";
      let botPush = null;
      let approval = null;
      const hasApprovers = (settings.approval_emails || []).length > 0;

      // Manager approval email wins — auto-push only when no approvers are configured.
      if (hasApprovers) {
        try {
          approval = await requestEcommGuruDraftApproval({
            draft,
            requestedBy: userId,
            requesterEmail: null,
            approvalEmails: settings.approval_emails,
          });
        } catch (err) {
          approval = { ok: false, error: err.message };
        }
      } else if (
        !hasApprovers &&
        settings.has_wp_app_password &&
        settings.wordpress_auto_push_after_approve
      ) {
        try {
          botPush = await pushDraftToWordPress(draft.id);
        } catch (err) {
          botPush = { ok: false, error: err.message };
        }
      }

      const onWordPress = Boolean(botPush?.ok);
      const approvalSent = Boolean(approval && !approval.skipped && approval.approvalId);
      return {
        ok: true,
        id: draft.id,
        slug: draft.slug,
        title: draft.title,
        status: approvalSent ? "pending" : draft.status,
        project: "ecomm_guru_blogs",
        client_site: settings.site_url,
        client_blog: blogBase,
        wordpress_note: onWordPress
          ? "Draft pushed to WordPress."
          : approvalSent
            ? "Approval email sent. When approvers click Save draft or Publish live, WordPress is updated via REST API."
            : "Draft saved in E-comm Guru Blogs only. Add approval emails or push manually from Drafts.",
        suggested_slug: draft.slug,
        suggested_url_after_manual_publish: blogBase
          ? `${blogBase.replace(/\/$/, "")}/${draft.slug}`
          : null,
        on_wordpress_site: onWordPress,
        wordpress_bot: botPush,
        approval,
        featured_image: draft.featured_image,
        humanized: humanizePercent >= 40,
        humanize_percent: humanizePercent,
      };
    },
  });

  return [createEcommGuruBlogDraft];
}
