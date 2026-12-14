import { ensureEcommGuruTables } from "./ecommGuru.model.js";
import { ensureEcommGuruDraftsTable } from "./ecommGuru.drafts.model.js";
import { ensureEcommGuruApprovalTables } from "./ecommGuru.approval.model.js";
import { ensureEcommGuruAutomationTopicsTable } from "./ecommGuru.automation.topics.model.js";

export async function ensureEcommGuruReady() {
  await ensureEcommGuruTables();
  await ensureEcommGuruDraftsTable();
  await ensureEcommGuruApprovalTables();
  await ensureEcommGuruAutomationTopicsTable();
  console.log("[ecomm-guru] settings + drafts + approvals + automations ready");
}