import cron from "node-cron";
import { runEcommGuruAutomationTick } from "./ecommGuru.automation.service.js";

const ENABLED =
  String(process.env.ECOMM_GURU_AUTOMATIONS_ENABLED || "true").toLowerCase() ===
  "true";

let tickInFlight = false;

async function guardedRun() {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    const result = await runEcommGuruAutomationTick();
    if (result.ran && result.processed) {
      const ok = (result.results || []).filter((r) => r.ok).length;
      console.log(
        `[ecomm-guru-automations] processed ${result.processed} topic(s), ${ok} succeeded`,
      );
    } else if (result.ran && result.autoResearchError) {
      console.error(
        "[ecomm-guru-automations] research error:",
        result.autoResearchError,
      );
    }
  } catch (err) {
    console.error("[ecomm-guru-automations] tick failed:", err?.message || err);
  } finally {
    tickInFlight = false;
  }
}

export function startEcommGuruAutomationsScheduler() {
  if (!ENABLED) {
    console.log(
      "[ecomm-guru-automations] scheduler disabled (ECOMM_GURU_AUTOMATIONS_ENABLED=false)",
    );
    return;
  }
  cron.schedule("* * * * *", guardedRun);
  console.log("[ecomm-guru-automations] scheduler running every minute");
}