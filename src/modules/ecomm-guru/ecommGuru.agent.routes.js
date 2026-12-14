import express from "express";
import {
  verifyAdminOrApiKey,
  requireModule,
} from "../auth/auth.middleware.js";
import { canPerform } from "../auth/modulePermissions.js";
import { requireBlogDb } from "../../middleware/requireBlogDb.js";
import * as controller from "./ecommGuru.agent.controller.js";

const router = express.Router();
const MODULE = "ecomm_guru";

const isSuperAdminUser = (user) =>
  user?.role === "super_admin" || user?.role === "admin";

const requireEcommGuruView = [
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

router.use(requireBlogDb);

router.get("/status", ...requireEcommGuruView, controller.getStatus);
router.get("/drafts", ...requireEcommGuruView, controller.listDrafts);
router.get("/threads", ...requireEcommGuruView, controller.listThreads);
router.post("/threads", ...requireEcommGuruView, controller.createThread);
router.get("/threads/:threadId", ...requireEcommGuruView, controller.getThread);
router.delete("/threads/:threadId", ...requireEcommGuruView, controller.deleteThread);
router.get("/threads/:threadId/messages", ...requireEcommGuruView, controller.getMessages);
router.post("/threads/:threadId/messages", ...requireEcommGuruView, controller.sendMessage);
router.post("/threads/:threadId/feedback", ...requireEcommGuruView, controller.addFeedback);
router.get("/guidelines", ...requireEcommGuruView, controller.getGuidelines);

export default router;
