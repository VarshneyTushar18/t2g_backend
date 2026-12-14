import express from "express";
import {
  verifyAdminOrApiKey,
  requireModule,
} from "../auth/auth.middleware.js";
import { canPerform } from "../auth/modulePermissions.js";
import { requireBlogDb } from "../../middleware/requireBlogDb.js";
import * as controller from "./ecommGuru.controller.js";
import * as automationController from "./ecommGuru.automation.controller.js";

const router = express.Router();
const MODULE = "ecomm_guru_blogs";

const isSuperAdminUser = (user) =>
  user?.role === "super_admin" || user?.role === "admin";

const requireView = [
  verifyAdminOrApiKey,
  requireModule(MODULE),
  (req, res, next) => {
    if (isSuperAdminUser(req.user)) return next();
    const permissions = req.user?.permissions;
    if (permissions && Object.keys(permissions).length) {
      if (!canPerform(permissions, MODULE, "view")) {
        return res.status(403).json({ message: "No E-comm Guru Blogs view access" });
      }
    }
    next();
  },
];

const requireEdit = [
  verifyAdminOrApiKey,
  requireModule(MODULE),
  (req, res, next) => {
    if (isSuperAdminUser(req.user)) return next();
    const permissions = req.user?.permissions;
    if (permissions && Object.keys(permissions).length) {
      if (!canPerform(permissions, MODULE, "edit")) {
        return res.status(403).json({ message: "No E-comm Guru Blogs edit access" });
      }
    }
    next();
  },
];

router.use(requireBlogDb);

router.get("/approvals/go", controller.goEcommGuruApproval);
router.post("/approvals/go", controller.goEcommGuruApproval);
router.get("/approvals/revise", controller.showEcommGuruRevisionFormHandler);
router.post("/approvals/revise", controller.submitEcommGuruRevisionHandler);

router.get("/overview", ...requireView, controller.getOverview);
router.get("/checklist", ...requireView, controller.getChecklist);
router.get("/settings", ...requireView, controller.getSettings);
router.put("/settings", ...requireEdit, controller.updateSettings);
router.post("/wordpress/test", ...requireEdit, controller.testWordPress);
router.get("/wordpress/posts", ...requireView, controller.listWordPressSitePosts);
router.delete(
  "/wordpress/posts/:wpPostId",
  ...requireEdit,
  controller.removeWordPressSitePost,
);

router.get("/drafts", ...requireView, controller.listDrafts);
router.post("/drafts/bulk-delete", ...requireEdit, controller.deleteDraftsBulk);
router.get("/drafts/:id", ...requireView, controller.getDraft);
router.delete("/drafts/:id", ...requireEdit, controller.deleteDraft);
router.post(
  "/drafts/:id/push-wordpress",
  ...requireEdit,
  controller.pushDraftToWordPressSite,
);
router.post(
  "/drafts/:id/remove-wordpress",
  ...requireEdit,
  controller.removeDraftFromWordPressSite,
);
router.post(
  "/drafts/:id/request-approval",
  ...requireEdit,
  controller.requestDraftApproval,
);
router.post(
  "/approvals/test-email",
  ...requireEdit,
  controller.testApprovalEmail,
);

router.get("/automations", ...requireView, automationController.getAutomationState);
router.put(
  "/automations/settings",
  ...requireEdit,
  automationController.updateAutomationSettings,
);
router.post("/automations/topics", ...requireEdit, automationController.createAutomationTopic);
router.put(
  "/automations/topics/:id",
  ...requireEdit,
  automationController.updateAutomationTopic,
);
router.delete(
  "/automations/topics/:id",
  ...requireEdit,
  automationController.deleteAutomationTopic,
);
router.post(
  "/automations/topics/:id/retry",
  ...requireEdit,
  automationController.retryAutomationTopic,
);
router.post("/automations/run-now", ...requireEdit, automationController.runAutomationNowHandler);

export default router;