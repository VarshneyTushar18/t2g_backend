import * as approvalModel from "./ecommGuru.approval.model.js";
import * as draftsModel from "./ecommGuru.drafts.model.js";
import * as settingsModel from "./ecommGuru.model.js";
import { pushDraftToWordPress } from "./ecommGuru.wordpress.js";
import { wordpressConfigured } from "./ecommGuru.model.js";
import {
  buildEcommGuruApprovalRequestEmail,
  buildEcommGuruAutomationSwitchNoticeEmail,
  buildEcommGuruAutomationSwitchUrls,
  buildEcommGuruDecisionConfirmationEmail,
  buildEcommGuruDecisionUrls,
  getPublicApiBase,
  renderEcommGuruAutomationSwitchConfirmPage,
  renderEcommGuruAutomationSwitchDonePage,
  renderEcommGuruDecisionPage,
  renderEcommGuruPreviewPage,
  sendHtmlEmail,
  resolveEcommGuruApprovalPayload,
  verifyEcommGuruAutomationSwitchToken,
} from "./ecommGuru.approval.email.js";

function parseEmails(value) {
  if (Array.isArray(value)) {
    return [
      ...new Set(
        value.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean),
      ),
    ];
  }
  return [
    ...new Set(
      String(value || "")
        .split(/[,;\n]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

async function sendApprovalMail({
  approvalId,
  draft,
  settings,
  recipients,
  requesterEmail,
  expiresAt,
  isReminder = false,
}) {
  const urls = buildEcommGuruDecisionUrls(approvalId, expiresAt);
  if (urls.missingBase) {
    const err = new Error(
      "BACKEND_PUBLIC_URL is not set. Approve/Reject email links need the public API base URL.",
    );
    err.status = 503;
    throw err;
  }

  const clientBlogUrl =
    settings.client_blog_url || settings.site_url || "";
  const mail = buildEcommGuruApprovalRequestEmail({
    draft,
    clientBlogUrl,
    approveDraftUrl: urls.approveDraftUrl,
    approvePublishUrl: urls.approvePublishUrl,
    reviseUrl: urls.reviseUrl,
    rejectUrl: urls.rejectUrl,
    previewUrl: urls.previewUrl,
    requesterEmail,
    expiresAt,
    isReminder,
    allowDirectPublish: settings.wordpress_allow_direct_publish !== false,
  });

  const sent = await sendHtmlEmail({
    to: recipients,
    subject: mail.subject,
    html: mail.html,
    replyTo: requesterEmail || undefined,
  });

  return { ...sent, ...urls };
}

async function sendDecisionConfirmation({
  approval,
  draft,
  settings,
  decision,
  decidedByEmail,
  pushResult = null,
}) {
  const clientBlogUrl =
    settings.client_blog_url || settings.site_url || "";
  const recipients = [
    ...parseEmails(approval.approval_emails),
    ...parseEmails(approval.requester_email),
  ];
  const mail = buildEcommGuruDecisionConfirmationEmail({
    draft,
    clientBlogUrl,
    decision,
    decidedByEmail,
    pushResult,
  });
  await sendHtmlEmail({
    to: recipients,
    subject: mail.subject,
    html: mail.html,
  });
}

function runWordPressPushInBackground({
  approvalId,
  draftId,
  decidedByEmail,
  approval,
  publishLive = false,
}) {
  void (async () => {
    let pushResult = { ok: false, error: "unknown" };
    try {
      await approvalModel.updateApprovalPushStatus(approvalId, {
        wordpress_push_status: "processing",
        wordpress_push_error: null,
      });
      const result = await pushDraftToWordPress(draftId, { publishLive });
      pushResult = { ok: true, ...result };
      await approvalModel.updateApprovalPushStatus(approvalId, {
        wordpress_push_status: "pushed",
        wordpress_push_error: null,
      });
    } catch (err) {
      pushResult = { ok: false, error: err.message || String(err) };
      await approvalModel.updateApprovalPushStatus(approvalId, {
        wordpress_push_status: "failed",
        wordpress_push_error: pushResult.error,
      });
    }

    try {
      const draft = await draftsModel.getDraftById(draftId);
      const settings = await settingsModel.getSettings();
      if (draft) {
        await sendDecisionConfirmation({
          approval,
          draft,
          settings,
          decision: "approved",
          decidedByEmail,
          pushResult,
        });
      }
    } catch (err) {
      console.error("[ecommGuru-approval] push confirmation email failed:", err.message);
    }
  })();
}

/**
 * Email approvers when a E-comm Guru Blogs draft is ready for WordPress push.
 */
export async function requestEcommGuruDraftApproval({
  draft,
  requestedBy = "ecomm-guru-agent",
  requesterEmail = "ecomm-guru@system.local",
  approvalEmails = [],
  expiryHours = 168,
}) {
  const recipients = parseEmails(approvalEmails);
  if (!recipients.length) {
    const err = new Error(
      "No approval emails configured. Add them in Admin → E-comm Guru Blogs → Setup.",
    );
    err.status = 400;
    throw err;
  }
  if (!getPublicApiBase()) {
    const err = new Error(
      "BACKEND_PUBLIC_URL is not set. Approve/Reject email links need the public API base URL.",
    );
    err.status = 503;
    throw err;
  }

  if (draft.status !== "pending") {
    await draftsModel.updateDraftStatus(draft.id, "pending");
    draft = await draftsModel.getDraftById(draft.id);
  }

  const existing = await approvalModel.getLatestPendingForDraft(draft.id);
  if (existing) {
    await approvalModel.markDecision(existing.id, "expired", "superseded");
  }

  const approval = await approvalModel.createApproval({
    draftId: draft.id,
    requestedBy,
    requesterEmail,
    approvalEmails: recipients,
    expiryHours,
  });

  const settings = await settingsModel.getSettings();
  const sent = await sendApprovalMail({
    approvalId: approval.id,
    draft,
    settings,
    recipients,
    requesterEmail,
    expiresAt: approval.expiresAt,
    isReminder: false,
  });

  return {
    skipped: false,
    approvalId: approval.id,
    draftId: draft.id,
    status: "pending",
    recipients: sent.recipients,
    expiresAt: approval.expiresAt,
    approveUrl: sent.approveUrl,
    rejectUrl: sent.rejectUrl,
    previewUrl: sent.previewUrl,
  };
}

async function applyEcommGuruAutomationSwitch({ token, action, method }) {
  const urls = buildEcommGuruAutomationSwitchUrls();
  if (String(method || "GET").toUpperCase() !== "POST") {
    return {
      ok: true,
      status: 200,
      html: renderEcommGuruAutomationSwitchConfirmPage({ action, token }),
    };
  }

  const enabled = action === "resume";
  await settingsModel.upsertAutomationSettings(
    { automation_enabled: enabled },
    "email-switch",
  );
  const otherUrl = enabled ? urls.pauseUrl : urls.resumeUrl;
  const settings = await settingsModel.getSettings();
  const recipients = parseEmails(settings.approval_emails);
  if (recipients.length) {
    const mail = buildEcommGuruAutomationSwitchNoticeEmail({ enabled, otherUrl });
    try {
      await sendHtmlEmail({
        to: recipients,
        subject: mail.subject,
        html: mail.html,
      });
    } catch (err) {
      console.error("[ecommGuru-approval] automation switch email failed:", err.message);
    }
  }

  return {
    ok: true,
    status: 200,
    html: renderEcommGuruAutomationSwitchDonePage({ enabled, otherUrl }),
  };
}

export async function handleEcommGuruSignedAction({
  token,
  aid = null,
  act = null,
  e = null,
  s = null,
  actorEmail = null,
  method = "GET",
} = {}) {
  const switchPayload = token ? verifyEcommGuruAutomationSwitchToken(token) : null;
  if (switchPayload) {
    return applyEcommGuruAutomationSwitch({
      token,
      action: switchPayload.act,
      method,
    });
  }

  let payload;
  let failMessage = "This approval link is invalid or corrupted.";
  try {
    payload = resolveEcommGuruApprovalPayload({
      token,
      query: { aid, act, e, s },
    });
  } catch (err) {
    if (err.code === "EXPIRED") {
      failMessage = "This approval link has expired. Ask for a new approval email from Admin.";
    }
    payload = null;
  }
  if (!payload) {
    return {
      ok: false,
      status: 400,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: null,
        postTitle: null,
        message: failMessage,
      }),
    };
  }

  const approval = await approvalModel.getApprovalById(payload.aid);
  if (!approval) {
    return {
      ok: false,
      status: 404,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: null,
        postTitle: null,
        message: "This approval request was not found.",
      }),
    };
  }

  const draftShape = {
    id: approval.draft_id,
    title: approval.title,
    slug: approval.slug,
    excerpt: approval.excerpt,
    content: approval.content,
    featured_image: approval.featured_image,
    author_name: approval.author_name,
    status: approval.draft_status,
  };

  const settings = await settingsModel.getSettings();
  const allowDirectPublish = settings.wordpress_allow_direct_publish !== false;

  if (payload.act === "preview") {
    const urls = buildEcommGuruDecisionUrls(approval.id, approval.expires_at);
    return {
      ok: true,
      status: 200,
      html: renderEcommGuruPreviewPage({
        draft: draftShape,
        approveDraftUrl: urls.approveDraftUrl,
        approvePublishUrl: urls.approvePublishUrl,
        reviseUrl: urls.reviseUrl,
        rejectUrl: urls.rejectUrl,
        decision: approval.decision,
        expiresAt: approval.expires_at,
        allowDirectPublish,
      }),
    };
  }

  const approveActs = ["approve", "approve_draft", "approve_publish"];
  if (!approveActs.includes(payload.act) && payload.act !== "reject") {
    return {
      ok: false,
      status: 400,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: null,
        postTitle: approval.title,
        message: "Unknown action in approval link.",
      }),
    };
  }

  if (approval.decision !== "pending") {
    return {
      ok: false,
      status: 409,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: approval.decision,
        postTitle: approval.title,
        message: `This request was already ${approval.decision}. No further action was taken.`,
      }),
    };
  }

  if (new Date(approval.expires_at).getTime() < Date.now()) {
    await approvalModel.markDecision(approval.id, "expired", actorEmail);
    return {
      ok: false,
      status: 410,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: "expired",
        postTitle: approval.title,
        message: "This approval link has expired. Ask admin to resend from E-comm Guru Blogs Drafts.",
      }),
    };
  }

  const wantApprove = approveActs.includes(payload.act);
  const publishLive = payload.act === "approve_publish";
  const decision = wantApprove ? "approved" : "rejected";

  if (publishLive && !allowDirectPublish) {
    return {
      ok: false,
      status: 403,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: null,
        postTitle: approval.title,
        message:
          "Direct publish is disabled in E-comm Guru Blogs settings. Use Save as draft instead, or ask admin to enable Publish live in approval emails.",
      }),
    };
  }

  const updated = await approvalModel.markDecision(
    approval.id,
    decision,
    actorEmail,
    wantApprove ? (publishLive ? "live" : "draft") : null,
  );
  if (!updated || updated.decision !== decision) {
    return {
      ok: false,
      status: 409,
      html: renderEcommGuruDecisionPage({
        ok: false,
        decision: updated?.decision || null,
        postTitle: approval.title,
        message: "Could not record decision — it may have been decided by someone else.",
      }),
    };
  }

  const siteUrl = settings.client_blog_url || settings.site_url || null;

  if (wantApprove) {
    await draftsModel.updateDraftStatus(approval.draft_id, "ready_for_wordpress");

    if (!wordpressConfigured(settings)) {
      try {
        await sendDecisionConfirmation({
          approval,
          draft: draftShape,
          settings,
          decision,
          decidedByEmail: actorEmail,
          pushResult: {
            ok: false,
            error:
              "WordPress Application Password not configured in E-comm Guru Blogs settings.",
          },
        });
      } catch (err) {
        console.error("[ecommGuru-approval] confirmation email failed:", err.message);
      }

      return {
        ok: true,
        status: 200,
        decision,
        html: renderEcommGuruDecisionPage({
          ok: true,
          decision,
          postTitle: approval.title,
          message:
            "Approved, but WordPress credentials are missing. Add Application Password in Admin → E-comm Guru Blogs → WordPress, then push from Drafts.",
          mailerLiteUrl: siteUrl,
        }),
      };
    }

    await approvalModel.updateApprovalPushStatus(approval.id, {
      wordpress_push_status: "queued",
      wordpress_push_error: null,
    });

    runWordPressPushInBackground({
      approvalId: approval.id,
      draftId: approval.draft_id,
      decidedByEmail: actorEmail,
      approval,
      publishLive,
    });

    return {
      ok: true,
      status: 200,
      decision,
      html: renderEcommGuruDecisionPage({
        ok: true,
        decision,
        postTitle: approval.title,
        message: publishLive
          ? "Thank you. This post is being published live on ecomm-guru.in now. You will receive a confirmation email when it finishes."
          : "Thank you. This post is being saved as a WordPress draft now. You will receive a confirmation email when it finishes.",
        mailerLiteUrl: siteUrl,
      }),
    };
  }

  await draftsModel.updateDraftStatus(approval.draft_id, "draft");

  try {
    await sendDecisionConfirmation({
      approval,
      draft: draftShape,
      settings,
      decision,
      decidedByEmail: actorEmail,
    });
  } catch (err) {
    console.error("[ecommGuru-approval] rejection confirmation email failed:", err.message);
  }

  return {
    ok: true,
    status: 200,
    decision,
    html: renderEcommGuruDecisionPage({
      ok: true,
      decision,
      postTitle: approval.title,
      message: "Understood. The blog stays as a draft in E-comm Guru Blogs Admin.",
    }),
  };
}

export async function sendTestEcommGuruApprovalEmail(recipientsInput) {
  const recipients = parseEmails(recipientsInput);
  if (!recipients.length) {
    const err = new Error("Add at least one approval email");
    err.status = 400;
    throw err;
  }
  if (!getPublicApiBase()) {
    const err = new Error(
      "Set BACKEND_PUBLIC_URL so Approve/Reject/Preview links work in real emails",
    );
    err.status = 503;
    throw err;
  }

  const sampleDraft = {
    title: "Sample Ecommerce Guru Blog — Approval Test",
    slug: "sample-bright-crm-blog-test",
    excerpt:
      "This is a test approval email. Real runs include Preview + Yes/No buttons for WordPress push.",
    author_name: "Ecommerce Guru Team",
    featured_image: "",
    content: "<p>Sample content only — not a real draft.</p>",
  };
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const settings = await settingsModel.getSettings();
  const urls = buildEcommGuruDecisionUrls("00000000-0000-4000-8000-000000000002", expiresAt);
  const mail = buildEcommGuruApprovalRequestEmail({
    draft: sampleDraft,
    clientBlogUrl: "https://preview.wordpress.io/example/blog",
    approveDraftUrl: urls.approveDraftUrl,
    approvePublishUrl: urls.approvePublishUrl,
    reviseUrl: urls.reviseUrl,
    rejectUrl: urls.rejectUrl,
    previewUrl: urls.previewUrl,
    requesterEmail: "ecomm-guru@tech2globe.com",
    expiresAt,
    isReminder: false,
    allowDirectPublish: settings.wordpress_allow_direct_publish !== false,
  });

  await sendHtmlEmail({
    to: recipients,
    subject: `[TEST] ${mail.subject}`,
    html: mail.html.replace(
      /Approve blog:/,
      "TEST EMAIL — sample only. Approve blog:",
    ),
  });

  return {
    sent: true,
    recipients,
    note: "Test links use a fake id and will not push to WordPress.",
    publicApiBase: getPublicApiBase(),
  };
}
