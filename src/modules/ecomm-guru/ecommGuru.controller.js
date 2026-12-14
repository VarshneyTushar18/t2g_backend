import * as model from "./ecommGuru.model.js";
import * as draftsModel from "./ecommGuru.drafts.model.js";
import {
  testWordPressConnection,
  pushDraftToWordPress,
  removeDraftFromWordPress,
  listWordPressPosts,
  deleteWordPressPost,
} from "./ecommGuru.wordpress.js";
import { getPublicApiBase } from "../agents/automations/blogApproval.email.js";
import {
  handleEcommGuruSignedAction,
  requestEcommGuruDraftApproval,
  sendTestEcommGuruApprovalEmail,
} from "./ecommGuru.approval.service.js";
import {
  showEcommGuruRevisionForm,
  submitEcommGuruRevision,
} from "./ecommGuru.approval.revision.js";

export async function getOverview(req, res) {
  try {
    const settings = await model.getSettings();
    const checklist = model.buildSetupChecklist(settings);
    res.json({
      success: true,
      project: {
        name: settings.project_name,
        module: "E-comm Guru Blogs",
        client: "ecomm-guru.in WordPress",
      },
      settings,
      checklist,
      public_api_configured: Boolean(getPublicApiBase()),
      public_api_base: getPublicApiBase() || null,
    });
  } catch (err) {
    console.error("[ecomm-guru] overview failed:", err);
    res.status(500).json({ message: err.message || "Failed to load overview" });
  }
}

export async function getChecklist(req, res) {
  try {
    const settings = await model.getSettings();
    res.json({ success: true, checklist: model.buildSetupChecklist(settings) });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to load checklist" });
  }
}

export async function getSettings(req, res) {
  try {
    const settings = await model.getSettings();
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to load settings" });
  }
}

export async function updateSettings(req, res) {
  try {
    const settings = await model.upsertSettings(req.body || {}, req.user?.email || null);
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to save settings" });
  }
}

export async function testWordPress(req, res) {
  try {
    const result = await testWordPressConnection(req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message || "WordPress test failed" });
  }
}

export async function listWordPressSitePosts(req, res) {
  try {
    const page = Number(req.query.page) || 1;
    const perPage = Number(req.query.per_page) || 20;
    const status = String(req.query.status || "any").trim() || "any";
    const search = String(req.query.search || "").trim();
    const [wpResult, draftLinks] = await Promise.all([
      listWordPressPosts({ page, perPage, status, search }),
      draftsModel.mapWpPostIdsToAdminDraftIds(),
    ]);
    const posts = wpResult.posts.map((p) => ({
      ...p,
      admin_draft_id: draftLinks[p.id] || null,
    }));
    res.json({
      success: true,
      posts,
      total: wpResult.total,
      total_pages: wpResult.total_pages,
      page: wpResult.page,
      per_page: wpResult.per_page,
      status_filter_note: wpResult.status_filter_note || null,
    });
  } catch (err) {
    console.error("[ecomm-guru] list WP posts failed:", err);
    res.status(err.status || 500).json({
      message: err.message || "Failed to load WordPress posts",
    });
  }
}

export async function removeWordPressSitePost(req, res) {
  const wpPostId = Number(req.params.wpPostId);
  const purge = Boolean(req.body?.purge_from_site);
  const force = Boolean(req.body?.force_permanent) || purge;
  try {
    const result = await deleteWordPressPost(wpPostId, { force, purge });
    const draftId = await draftsModel.findDraftIdByWpPostId(wpPostId);
    if (draftId) {
      await draftsModel.clearDraftWordPressLink(draftId);
    }
    res.json({
      success: true,
      ...result,
      admin_draft_id: draftId || null,
      note: purge
        ? "Post removed from the site (trashed then permanently deleted)."
        : force
          ? "Post permanently deleted on WordPress."
          : "Post moved to Trash on WordPress. Use Status → Trash to find it, or Delete from site to remove in one step.",
    });
  } catch (err) {
    console.error("[ecomm-guru] delete WP post failed:", err);
    res.status(err.status || 500).json({
      message: err.message || "Failed to delete WordPress post",
    });
  }
}

export async function listDrafts(req, res) {
  try {
    const drafts = await draftsModel.listDrafts({ limit: 50 });
    res.json({ success: true, drafts });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to list drafts" });
  }
}

export async function getDraft(req, res) {
  try {
    const draft = await draftsModel.getDraftById(req.params.id);
    if (!draft) return res.status(404).json({ message: "Draft not found" });
    res.json({ success: true, draft });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to load draft" });
  }
}

export async function deleteDraft(req, res) {
  try {
    const draft = await draftsModel.deleteDraftById(req.params.id);
    if (!draft) return res.status(404).json({ message: "Draft not found" });
    res.json({
      success: true,
      deleted_id: draft.id,
      note:
        draft.wordpress_push_status === "pushed"
          ? "Removed from Admin only. The WordPress post was not deleted."
          : "Draft deleted.",
    });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to delete draft" });
  }
}

export async function deleteDraftsBulk(req, res) {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) {
      return res.status(400).json({ message: "ids array is required" });
    }
    const result = await draftsModel.deleteDraftsByIds(ids);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to delete drafts" });
  }
}

export async function removeDraftFromWordPressSite(req, res) {
  const draftId = Number(req.params.id);
  const force = Boolean(req.body?.force_permanent);
  try {
    const draft = await draftsModel.getDraftById(draftId);
    if (!draft) {
      return res.status(404).json({ message: `Draft ${draftId} not found` });
    }
    const result = await removeDraftFromWordPress(draftId, { force });
    res.json({
      success: true,
      ...result,
      note: force
        ? "Post permanently deleted on WordPress. Admin draft kept — use Delete to remove from list."
        : "Post moved to Trash on WordPress. Admin draft kept — link cleared.",
    });
  } catch (err) {
    console.error("[ecomm-guru] remove from WP failed:", err);
    res.status(err.status || 500).json({
      message: err.message || "Failed to remove post from WordPress",
    });
  }
}

export async function pushDraftToWordPressSite(req, res) {
  const draftId = Number(req.params.id);
  const publishLive = Boolean(req.body?.publish_live);
  try {
    const draft = await draftsModel.getDraftById(draftId);
    if (!draft) {
      return res.status(404).json({ message: `Draft ${draftId} not found` });
    }
    const result = await pushDraftToWordPress(draftId, { publishLive });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[ecomm-guru] push failed:", err);
    res.status(err.status || 500).json({ message: err.message || "WordPress push failed" });
  }
}

export async function requestDraftApproval(req, res) {
  try {
    const draft = await draftsModel.getDraftById(req.params.id);
    if (!draft) return res.status(404).json({ message: "Draft not found" });
    const settings = await model.getSettings();
    const result = await requestEcommGuruDraftApproval({
      draft,
      requestedBy: req.user?.sub || req.user?.id,
      requesterEmail: req.user?.email,
      approvalEmails: settings.approval_emails,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || "Failed to send approval email",
    });
  }
}

export async function testApprovalEmail(req, res) {
  try {
    const settings = await model.getSettings();
    const recipients =
      req.body?.approval_emails || settings.approval_emails;
    const result = await sendTestEcommGuruApprovalEmail(recipients);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || "Failed to send test approval email",
    });
  }
}

export async function goEcommGuruApproval(req, res) {
  try {
    const token =
      req.body?.token || req.query?.token || req.query?.Token;
    const hasSigned =
      (req.query.aid || req.body?.aid) && (req.query.s || req.body?.s);
    if (!token && !hasSigned) {
      return res.status(400).send("<h1>Missing link</h1><p>Open the full link from your email.</p>");
    }
    const result = await handleEcommGuruSignedAction({
      token,
      aid: req.query.aid || req.body?.aid,
      act: req.query.act || req.body?.act,
      e: req.query.e || req.body?.e,
      s: req.query.s || req.body?.s,
      actorEmail: req.body?.email || null,
      method: req.method,
    });
    res.status(result.status || 200).send(result.html || "OK");
  } catch (err) {
    console.error("[ecommGuru-approval] go failed:", err);
    res.status(500).send("Approval link failed. Contact admin.");
  }
}

export async function showEcommGuruRevisionFormHandler(req, res) {
  try {
    const token = req.query?.token;
    const hasSigned = req.query?.aid && req.query?.s;
    if (!token && !hasSigned) {
      return res.status(400).send("<h1>Missing link</h1>");
    }
    const html = await showEcommGuruRevisionForm({
      token,
      query: req.query,
    });
    res.status(html.status || 200).send(html.body);
  } catch (err) {
    console.error("[ecommGuru-approval] revise form failed:", err);
    res.status(500).send("Could not load revision form.");
  }
}

export async function submitEcommGuruRevisionHandler(req, res) {
  try {
    const html = await submitEcommGuruRevision({
      token: req.body?.token,
      query: { ...req.query, ...req.body },
      feedback: req.body?.feedback,
    });
    res.status(html.status || 200).send(html.body);
  } catch (err) {
    console.error("[ecommGuru-approval] revise submit failed:", err);
    res.status(500).send("Revision failed.");
  }
}