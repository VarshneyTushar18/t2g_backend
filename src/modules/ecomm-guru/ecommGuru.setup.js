import { ensureEcommGuruTables } from "./ecommGuru.model.js";
import { ensureEcommGuruDraftsTable } from "./ecommGuru.drafts.model.js";
import { ensureEcommGuruApprovalTables } from "./ecommGuru.approval.model.js";

export async function ensureEcommGuruReady() {
  await ensureEcommGuruTables();
  await ensureEcommGuruDraftsTable();
  await ensureEcommGuruApprovalTables();
  console.log("[ecomm-guru] settings + drafts + approvals ready");
}