import { spawn } from "child_process";
import fs from "fs";
import net from "net";
import path from "path";
import { chromium } from "playwright";
import * as settingsModel from "./blog20.model.js";
import * as draftsModel from "./blog20.drafts.model.js";
import { maybeSendNewsletterAfterLivePublish } from "./blog20.newsletter.service.js";

const SESSION_DIR = path.join(process.cwd(), "storage", "blog-2.0");
const SESSION_FILE = path.join(SESSION_DIR, "mailerlite-session.json");
const PROFILE_DIR = path.join(SESSION_DIR, "browser-profile");
const DEBUG_DIR = path.join(process.cwd(), "uploads", "blog20-bot-debug");
const OTP_WAIT_MS =
  Number(process.env.BLOG_20_BOT_OTP_WAIT_MS) || 15 * 60 * 1000;
const BOT_TIMEOUT_MS =
  Number(process.env.BLOG_20_BOT_TIMEOUT_MS) || 12 * 60 * 1000;

let botBusy = false;

const PUSH_PHASES = [
  { id: 1, label: "Starting" },
  { id: 2, label: "Checking session" },
  { id: 3, label: "Opening blog" },
  { id: 4, label: "Creating post" },
  { id: 5, label: "Opening editor" },
  { id: 6, label: "Filling content" },
  { id: 7, label: "Saving draft" },
];

/** @type {null | { draft_id: number, draft_title: string, step: number, total_steps: number, label: string, message: string, phase: string, started_at: string, updated_at: string }} */
let currentBotJob = null;

function persistJobStep(message) {
  const draftId = currentBotJob?.draft_id;
  if (!draftId) return;
  draftsModel
    .updateDraftPushStatus(draftId, { mailerlite_push_step: message })
    .catch(() => {});
}

function startBotJob(draft) {
  currentBotJob = {
    draft_id: Number(draft.id),
    draft_title: draft.title,
    step: 1,
    total_steps: PUSH_PHASES.length,
    label: PUSH_PHASES[0].label,
    message: "Starting MailerLite push",
    phase: "running",
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  persistJobStep(currentBotJob.message);
}

function setBotJobPhase(phaseId, message) {
  if (!currentBotJob || currentBotJob.phase !== "running") return;
  const phase = PUSH_PHASES.find((p) => p.id === phaseId) || PUSH_PHASES[0];
  currentBotJob.step = phaseId;
  currentBotJob.label = phase.label;
  currentBotJob.message = message || phase.label;
  currentBotJob.updated_at = new Date().toISOString();
  persistJobStep(currentBotJob.message);
}

function finishBotJob({ ok = true, error = null } = {}) {
  if (!currentBotJob) return;
  currentBotJob.phase = ok ? "done" : "failed";
  currentBotJob.step = ok ? PUSH_PHASES.length : currentBotJob.step;
  currentBotJob.label = ok ? "Complete" : "Failed";
  currentBotJob.message = ok
    ? "Push completed successfully"
    : String(error || "Push failed");
  currentBotJob.updated_at = new Date().toISOString();
  persistJobStep(ok ? "Push completed" : currentBotJob.message);
  const jobRef = currentBotJob;
  setTimeout(() => {
    if (currentBotJob === jobRef) currentBotJob = null;
  }, 60000);
}

export function getBotJobSnapshot() {
  if (!currentBotJob) return null;
  const total = currentBotJob.total_steps || PUSH_PHASES.length;
  const step = Math.min(Math.max(currentBotJob.step || 1, 1), total);
  const percent =
    currentBotJob.phase === "done"
      ? 100
      : Math.min(99, Math.round(((step - 0.5) / total) * 100));
  return {
    draft_id: currentBotJob.draft_id,
    draft_title: currentBotJob.draft_title,
    step,
    total_steps: total,
    percent,
    label: currentBotJob.label,
    message: currentBotJob.message,
    phase: currentBotJob.phase,
    started_at: currentBotJob.started_at,
    updated_at: currentBotJob.updated_at,
  };
}

function logStep(message) {
  console.log(`[blog-2.0-bot] ${message}`);
  if (currentBotJob?.phase === "running") {
    currentBotJob.message = message;
    currentBotJob.updated_at = new Date().toISOString();
    persistJobStep(message);
  }
}

async function withBotLock(fn) {
  if (botBusy) {
    const err = new Error(
      "MailerLite bot is already running. Wait for it to finish before starting another job.",
    );
    err.status = 409;
    throw err;
  }
  botBusy = true;
  try {
    return await fn();
  } finally {
    botBusy = false;
  }
}

async function withBotTimeout(fn, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `MailerLite bot timed out after ${Math.round(BOT_TIMEOUT_MS / 1000)}s (${label}).`,
      );
      err.status = 504;
      reject(err);
    }, BOT_TIMEOUT_MS);
  });
  try {
    const work = typeof fn === "function" ? fn() : fn;
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function useHeadedBrowser() {
  return (
    process.env.BLOG_20_BOT_HEADED === "1" ||
    Boolean(process.env.DISPLAY)
  );
}

const BROWSER_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
];

function hasBrowserProfile() {
  try {
    return fs.existsSync(PROFILE_DIR) && fs.readdirSync(PROFILE_DIR).length > 0;
  } catch {
    return false;
  }
}

function hasSavedLogin() {
  if (process.platform === "linux") {
    return fs.existsSync(SESSION_FILE);
  }
  return hasBrowserProfile() || fs.existsSync(SESSION_FILE);
}

function sessionJsonMissingOnLinuxError() {
  const err = new Error(
    "Missing storage/blog-2.0/mailerlite-session.json on server. " +
      "Windows browser-profile does NOT work on Linux. On your PC: npm run blog20:save-session " +
      "(complete OTP once), then scp storage/blog-2.0/mailerlite-session.json to the server " +
      "at /root/t2g_backend/storage/blog-2.0/ — or run npm run blog20:save-session on the VPS with xvfb.",
  );
  err.status = 500;
  return err;
}

/** Windows Chrome profile cookies are OS-encrypted and fail on Linux — use Playwright JSON there. */
function shouldUseSessionJson() {
  if (process.env.BLOG20_USE_SESSION_JSON === "0") return false;
  if (!fs.existsSync(SESSION_FILE)) return false;
  if (process.env.BLOG20_USE_SESSION_JSON === "1") return true;
  return process.platform === "linux";
}

function shouldUseInstalledChrome({ headed, useChromeChannel } = {}) {
  if (process.env.BLOG20_USE_CHROME === "0") return false;
  return (
    useChromeChannel ||
    process.env.BLOG20_USE_CHROME === "1" ||
    (process.platform === "win32" && headed)
  );
}

function buildPersistentContextOptions({ headed, useChromeChannel } = {}) {
  const useChrome = shouldUseInstalledChrome({ headed, useChromeChannel });
  const options = {
    headless: !headed,
    timeout: 30000,
    viewport: { width: 1366, height: 900 },
    locale: "en-US",
    timezoneId: "America/New_York",
  };

  if (useChrome) {
    options.channel = process.env.BLOG20_CHROME_CHANNEL || "chrome";
    if (process.platform === "win32" && headed) {
      // No Playwright flags (--no-sandbox etc.) — Cloudflare Turnstile rejects them.
      options.ignoreDefaultArgs = true;
      options.args = [];
    } else {
      options.ignoreDefaultArgs = ["--enable-automation"];
    }
  } else {
    options.args =
      headed && process.platform === "win32"
        ? ["--disable-dev-shm-usage"]
        : BROWSER_ARGS;
    options.userAgent = BOT_USER_AGENT;
  }

  return { options, useChrome };
}

/** Persistent browser profile — keeps MailerLite login across runs (more reliable than JSON cookies). */
async function launchBotContext({ headedOverride, useChromeChannel } = {}) {
  const headed =
    headedOverride !== undefined ? headedOverride : useHeadedBrowser();
  if (!headed && hasSavedLogin()) {
    logStep(
      "No DISPLAY — use xvfb-run for push/save-session: xvfb-run -a npm run test:blog20-push -- <id>",
    );
  }
  ensureDirs();
  if (process.platform === "linux") {
    logStep(
      `Session file ${SESSION_FILE} — ${fs.existsSync(SESSION_FILE) ? "found" : "MISSING"}`,
    );
    if (!fs.existsSync(SESSION_FILE)) {
      throw sessionJsonMissingOnLinuxError();
    }
  }
  const { options, useChrome } = buildPersistentContextOptions({
    headed,
    useChromeChannel,
  });
  if (shouldUseSessionJson()) {
    logStep("Using MailerLite session JSON (Linux — Windows browser profile cookies do not transfer)");
    const browser = await chromium.launch({
      headless: !headed,
      timeout: 30000,
      args: BROWSER_ARGS,
    });
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      userAgent: BOT_USER_AGENT,
      locale: "en-US",
      timezoneId: "America/New_York",
      storageState: SESSION_FILE,
    });
    const page = await context.newPage();
    return {
      context,
      page,
      headed,
      close: async () => {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
      },
    };
  }

  if (useChrome) {
    logStep(
      `Using installed ${options.channel} (better Cloudflare/Turnstile than bundled Chromium)`,
    );
  }
  const context = await chromium.launchPersistentContext(PROFILE_DIR, options);
  const page = context.pages()[0] || await context.newPage();
  return {
    context,
    page,
    headed,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

const SAVE_SESSION_CDP_PORT = Number(process.env.BLOG20_CDP_PORT) || 9333;

function findWindowsChrome() {
  const candidates = [
    process.env.BLOG20_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function waitForTcpPort(port, host = "127.0.0.1", timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const socket = net.connect({ port, host }, () => {
        socket.end();
        resolve();
      });
      socket.on("error", () => {
        if (Date.now() - started > timeoutMs) {
          reject(new Error(`Timed out waiting for Chrome on port ${port}`));
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

/** Windows: spawn real Chrome (no Playwright flags) and attach over CDP for Cloudflare-friendly login. */
async function launchWindowsChromeCdpContext() {
  const chromePath = findWindowsChrome();
  if (!chromePath) {
    const err = new Error(
      "Google Chrome not found. Install Chrome or set BLOG20_CHROME_PATH to chrome.exe",
    );
    err.status = 500;
    throw err;
  }

  ensureDirs();
  const port = SAVE_SESSION_CDP_PORT;
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ];

  logStep(`Opening Google Chrome for manual login (no automation flags, CDP ${port})`);
  const chromeProc = spawn(chromePath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  chromeProc.unref();

  await waitForTcpPort(port);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  if (!context) {
    const err = new Error("Chrome started but Playwright could not attach a browser context");
    err.status = 500;
    throw err;
  }
  const page = context.pages()[0] || await context.newPage();

  return {
    context,
    page,
    headed: true,
    close: async () => {
      await browser.close().catch(() => {});
      if (chromeProc.pid) {
        spawn("taskkill", ["/PID", String(chromeProc.pid), "/T", "/F"], {
          stdio: "ignore",
        });
      }
    },
  };
}

async function launchSaveSessionContext() {
  if (process.platform === "win32" && process.env.BLOG20_CDP_SAVE !== "0") {
    return await launchWindowsChromeCdpContext();
  }
  return await launchBotContext({
    headedOverride: true,
    useChromeChannel: true,
  });
}

export const BOT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export function getBotContextOptions(extra = {}) {
  return {
    viewport: { width: 1366, height: 900 },
    userAgent: BOT_USER_AGENT,
    locale: "en-US",
    timezoneId: "America/New_York",
    ...extra,
  };
}

function ensureDirs() {
  for (const dir of [SESSION_DIR, PROFILE_DIR, DEBUG_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

async function persistLoginBackup(context) {
  try {
    await context.storageState({ path: SESSION_FILE });
  } catch {
    /* profile is primary; JSON backup is optional */
  }
}

async function captureDebug(page, label) {
  ensureDirs();
  const stamp = `${Date.now()}-${label.replace(/\W+/g, "-")}`;
  const png = path.join(DEBUG_DIR, `${stamp}.png`);
  const html = path.join(DEBUG_DIR, `${stamp}.html`);
  try {
    await page.screenshot({ path: png, fullPage: true });
    const content = await page.content();
    fs.writeFileSync(html, content, "utf8");
    return { screenshot: png, html };
  } catch {
    return null;
  }
}

async function hasVisibleBlockingOverlay(page) {
  const selectors = [
    'div.fixed[class*="bg-opacity-60"]',
    'div.fixed[class*="bg-black"]',
    '[class*="z-100"].fixed',
    '[role="dialog"]',
  ];
  for (const selector of selectors) {
    const el = page.locator(selector).first();
    if (await el.isVisible({ timeout: 250 }).catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function dismissBlockingModals(page) {
  for (let round = 0; round < 6; round += 1) {
    if (!(await hasVisibleBlockingOverlay(page))) break;

    logStep("Dismissing MailerLite modal overlay");

    const dismissPatterns = [
      /close/i,
      /not now/i,
      /skip/i,
      /maybe later/i,
      /remind me later/i,
      /dismiss/i,
      /no thanks/i,
      /^cancel$/i,
      /got it/i,
      /i understand/i,
      /later/i,
    ];
    for (const pattern of dismissPatterns) {
      const btn = page.getByRole("button", { name: pattern }).first();
      if (await btn.isVisible({ timeout: 350 }).catch(() => false)) {
        await btn.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(450);
      }
    }

    const closeIcons = page.locator(
      'button[aria-label*="close" i], button[aria-label*="Close"], button:has-text("×")',
    );
    const iconCount = await closeIcons.count().catch(() => 0);
    for (let i = 0; i < iconCount; i += 1) {
      const icon = closeIcons.nth(i);
      if (await icon.isVisible({ timeout: 250 }).catch(() => false)) {
        await icon.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(450);
      }
    }

    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(450);
  }
}

async function dismissOverlays(page) {
  for (const label of ["Accept all", "Accept", "Allow all", "Got it", "I agree"]) {
    const btn = page.locator(`button:has-text("${label}")`).first();
    if (await btn.isVisible({ timeout: 400 }).catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(300);
    }
  }
  await dismissBlockingModals(page);
}

async function clickLocatorResilient(page, locator, { label = "control", timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;

  while (Date.now() < deadline) {
    await dismissOverlays(page);
    try {
      await locator.scrollIntoViewIfNeeded().catch(() => {});
      await locator.click({ timeout: 5000 });
      return;
    } catch (err) {
      lastError = err;
      const message = String(err?.message || "");
      if (message.includes("intercepts pointer events") || message.includes("Timeout")) {
        logStep(`Retrying click on ${label} after overlay interference`);
        await dismissBlockingModals(page);
        await page.waitForTimeout(600);
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error(`Could not click ${label}`);
}

async function fillReactInput(page, locator, value) {
  await locator.waitFor({ state: "visible", timeout: 30000 });
  await locator.click();
  await locator.evaluate((el, text) => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await locator.blur();
}

async function typeIntoInput(page, locator, value) {
  await fillReactInput(page, locator, value);
  const current = await locator.inputValue().catch(() => "");
  if (current !== value) {
    await locator.click();
    await locator.pressSequentially(value, { delay: 40 });
    await locator.dispatchEvent("input");
    await locator.dispatchEvent("change");
  }
}

async function typeLikeHuman(page, locator, text) {
  await locator.waitFor({ state: "visible", timeout: 30000 });
  await locator.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(text, { delay: 55 });
  await locator.dispatchEvent("input");
  await locator.dispatchEvent("change");
  await locator.blur();
}

async function submitLoginForm(page) {
  const emailInput = page
    .locator('input[type="email"], input[data-test-id="email-input"]')
    .first();
  const passInput = page.locator('input[type="password"]').first();
  const submit = page
    .locator('#login-submit-button, [data-test-id="signin-button"], button[type="submit"]')
    .first();
  await submit.waitFor({ state: "visible", timeout: 30000 });

  await passInput.click().catch(() => {});
  await page.waitForTimeout(300);
  await emailInput.click().catch(() => {});
  await page.waitForTimeout(300);
  await passInput.click().catch(() => {});
  await page.keyboard.press("Tab");
  await page.waitForTimeout(800);

  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await submit.isEnabled().catch(() => false)) {
      logStep("Clicking MailerLite Log in button");
      await submit.click({ timeout: 10000 });
      return;
    }
    await page.waitForTimeout(500);
  }

  const emailVal = await emailInput.inputValue().catch(() => "");
  const passLen = (await passInput.inputValue().catch(() => "")).length;

  if (emailVal.length > 3 && passLen > 3) {
    logStep("Login button still disabled — trying programmatic submit");
    const clicked = await page
      .evaluate(() => {
        const btn = document.querySelector(
          '#login-submit-button, [data-test-id="signin-button"], button[type="submit"]',
        );
        if (!btn) return false;
        btn.removeAttribute("disabled");
        btn.disabled = false;
        btn.click();
        return true;
      })
      .catch(() => false);
    if (clicked) {
      await page.waitForTimeout(3000);
      return;
    }
  }

  await captureDebug(page, "login-submit-disabled");
  const err = new Error(
    `MailerLite login button stayed disabled (email chars: ${emailVal.length}, password chars: ${passLen}). Headless login may be blocked — run: xvfb-run -a npm run blog20:save-session`,
  );
  err.status = 400;
  throw err;
}

async function tryOpenDashboardFromAccounts(page) {
  const clicked = await page
    .evaluate(() => {
      const links = [...document.querySelectorAll('a[href*="dashboard.mailerlite.com"]')];
      const preferred =
        links.find((a) => /dashboard|open app|go to/i.test(a.textContent || "")) || links[0];
      if (!preferred) return false;
      preferred.click();
      return true;
    })
    .catch(() => false);
  if (!clicked) return false;
  await page.waitForTimeout(3000);
  return isOnDashboard(page);
}

async function gotoPage(page, url, label) {
  logStep(`Navigating: ${label}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForLoadState("load", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1200);
}

function isOnDashboard(page) {
  const url = page.url();
  return url.includes("dashboard.mailerlite.com") && !url.includes("login");
}

async function waitForDashboard(page, timeoutMs = 90000) {
  let portalAttempts = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isOnDashboard(page)) {
      logStep(`Dashboard ready (${page.url()})`);
      return;
    }
    const url = page.url();
    if (url.includes("accounts.mailerlite.com") && !url.includes("login")) {
      portalAttempts += 1;
      if (portalAttempts > 2) break;
      logStep("On accounts portal — trying to open dashboard");
      if (await tryOpenDashboardFromAccounts(page)) continue;
      await gotoPage(page, "https://dashboard.mailerlite.com/", "dashboard");
      continue;
    }
    if (url.includes("login")) break;
    await page.waitForTimeout(1500);
  }

  await captureDebug(page, "dashboard-not-reached");
  const err = new Error(
    `MailerLite login did not reach dashboard (stuck at ${page.url()}). Wrong password, 2FA enabled, or captcha blocked headless login. Re-save bot credentials in admin or complete one manual login on the server.`,
  );
  err.status = 401;
  throw err;
}

async function ensureMailerLiteSession(page, creds) {
  if (hasSavedLogin()) {
    logStep(
      shouldUseSessionJson()
        ? "Trying saved MailerLite session (JSON)"
        : hasBrowserProfile()
          ? "Trying saved MailerLite login (browser profile)"
          : "Trying saved MailerLite session (JSON)",
    );
    const blogUrls = buildBlogUrls(creds.siteId);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await assertMailerLiteSessionUsable(page, { creds });
        if (page.url().includes("accounts.mailerlite.com") || attempt > 1) {
          logStep(`Opening blog directly (attempt ${attempt})`);
          await gotoPage(page, blogUrls[0], "blog (session)");
          await page.waitForTimeout(2500);
        }
        await assertMailerLiteSessionUsable(page, { creds });
        await openBlogList(page, creds.siteId, creds);
        await settingsModel.clearMailerLiteSessionAlert();
        logStep("Saved session is valid");
        return;
      } catch (err) {
        if (err?.status === 401) throw err;
        if (attempt < 3) {
          logStep("Session not on blog yet — retrying dashboard navigation");
          await gotoPage(page, "https://dashboard.mailerlite.com/", "dashboard");
          await page.waitForTimeout(2000);
          await assertMailerLiteSessionUsable(page, { creds });
        }
      }
    }
    await captureDebug(page, "session-invalid");
    const err2 = new Error(
      `Saved MailerLite session could not open the blog (at ${page.url()}). ` +
        "Open Blog-2.0 → MailerLite in admin — session refresh steps are shown there.",
    );
    err2.status = 401;
    err2.sessionStatus = "needed";
    await markMailerLiteSessionNeeded(page, err2);
    throw err2;
  }
  await loginIfNeeded(page, creds);
  await waitForDashboard(page);
}

async function getBotCredentials() {
  const full = await settingsModel.getSettingsWithSecrets();
  const email = full.mailerlite_login_email;
  const password = full.mailerlite_login_password;
  const siteId = full.mailerlite_site_id || "196949098888169226";
  if (!email || !password) {
    const err = new Error(
      "MailerLite bot login email and password are required in Blog-2.0 → MailerLite → Browser bot.",
    );
    err.status = 400;
    throw err;
  }
  if (email.includes("://") || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const err = new Error(
      "Bot login email in settings is invalid (must be a MailerLite account email, not a URL). Re-save in Blog-2.0 → MailerLite.",
    );
    err.status = 400;
    throw err;
  }
  return { email, password, siteId };
}

async function loginIfNeeded(page, { email, password }) {
  const url = page.url();
  if (!url.includes("login") && !url.includes("accounts.mailerlite")) {
    const onApp =
      url.includes("dashboard.mailerlite.com") && !url.includes("login");
    if (onApp) return;
  }

  await gotoPage(page, "https://accounts.mailerlite.com/login", "login page");
  await dismissOverlays(page);

  const emailInput = page
    .locator(
      'input[data-test-id="email-input"], input[type="email"], input[name="email"], input[autocomplete="email"]',
    )
    .first();
  const passInput = page
    .locator('input[data-test-id="password-input"], input[type="password"]')
    .first();

  logStep(`Filling MailerLite login for *@${email.split("@")[1] || "unknown"}`);
  await typeLikeHuman(page, emailInput, email);
  await page.waitForTimeout(700);
  await passInput.click();
  await typeLikeHuman(page, passInput, password);
  await page.waitForTimeout(1000);
  await submitLoginForm(page);
  await page.waitForTimeout(3000);
  await waitForDashboard(page);

  ensureDirs();
  await page.context().storageState({ path: SESSION_FILE });
}

function buildBlogUrls(siteId) {
  return [
    blogListNewestUrl(siteId),
    `https://dashboard.mailerlite.com/sites/${siteId}/blog`,
    `https://dashboard.mailerlite.com/sites/${siteId}`,
  ];
}

function blogListNewestUrl(siteId) {
  return blogListPageUrl(siteId, 1);
}

function blogListPageUrl(siteId, pageNum = 1) {
  const page = Math.max(1, Number(pageNum) || 1);
  return `https://dashboard.mailerlite.com/sites/${siteId}/blog?sort=-id&page=${page}`;
}

function titleSnippets(title) {
  const full = String(title || "").trim();
  if (!full) return [];
  return [...new Set([full, full.slice(0, 48), full.slice(0, 32), full.slice(0, 24)].filter((s) => s.length >= 12))];
}

async function goToBlogListNewestFirst(page, siteId, label = "blog list (newest first)") {
  if (!siteId) return;
  const target = blogListNewestUrl(siteId);
  const current = page.url();
  if (current.includes("/blog") && current.includes(String(siteId))) {
    try {
      const parsed = new URL(current);
      const pageNum = Number(parsed.searchParams.get("page") || "1");
      if (pageNum <= 1 && parsed.searchParams.get("sort") === "-id") {
        return;
      }
    } catch {
      /* fall through to goto */
    }
  }
  await gotoPage(page, target, label);
  await page.waitForTimeout(1200);
  await dismissOverlays(page);
}

async function getMailerLiteSessionBlockReason(page) {
  if (await isMailerLiteVerificationPage(page)) {
    const err = new Error(
      "MailerLite session needs email OTP. Open Blog-2.0 → MailerLite in admin for steps. " +
        "On Windows: npm run blog20:save-session → enter OTP → scp mailerlite-session.json to server.",
    );
    err.status = 401;
    err.sessionStatus = "awaiting_otp";
    return err;
  }
  const url = page.url();
  if (url.includes("/login") || (await hasVisibleLoginForm(page))) {
    const err = new Error(
      "MailerLite browser session expired. Open Blog-2.0 → MailerLite in admin for steps. " +
        "On Windows: npm run blog20:save-session → scp mailerlite-session.json to server.",
    );
    err.status = 401;
    err.sessionStatus = "needed";
    return err;
  }
  return null;
}

async function notifyMailerLiteSessionNeeded(message) {
  try {
    const settings = await settingsModel.getSettings();
    const url = String(settings.teams_webhook_url || "").trim();
    if (!url) return;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text:
          `Blog-2.0 — MailerLite session action required\n\n${message}\n\n` +
          "Admin: Blog-2.0 → MailerLite",
      }),
    });
  } catch {
    /* optional notification */
  }
}

async function markMailerLiteSessionNeeded(page, err) {
  const isOtp = err?.sessionStatus === "awaiting_otp" || (await isMailerLiteVerificationPage(page));
  const status = isOtp ? "awaiting_otp" : "needed";
  const message =
    err?.message ||
    (isOtp
      ? "MailerLite sent an email verification code. Enter the OTP below in Blog-2.0 admin (MailerLite page)."
      : "MailerLite browser session expired. Ask your developer to refresh the session, or save bot login credentials in admin.");
  await settingsModel.setMailerLiteSessionAlert({ status, message });
  await notifyMailerLiteSessionNeeded(message);
  logStep(`Session alert set (${status})`);
}

async function clickSendEmailCodeIfNeeded(page) {
  const sendBtn = page.locator('button:has-text("Send email code")').first();
  if (await sendBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    logStep("Clicking Send email code");
    await sendBtn.click({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(2500);
  }
}

async function fillMailerLiteOtp(page, code) {
  const digits = String(code || "").replace(/\D/g, "").slice(0, 12);
  if (!digits) return false;

  const singleInputSelectors = [
    'input[autocomplete="one-time-code"]',
    'input[name*="otp" i]',
    'input[name*="code" i]',
    'input[inputmode="numeric"]',
    'input[type="tel"]',
  ];
  for (const selector of singleInputSelectors) {
    const input = page.locator(selector).first();
    if (await input.isVisible({ timeout: 1500 }).catch(() => false)) {
      await input.click({ timeout: 5000 }).catch(() => {});
      await input.fill(digits);
      await input.dispatchEvent("input");
      await input.dispatchEvent("change");
      break;
    }
  }

  const boxes = page.locator(
    'input[maxlength="1"], input[aria-label*="digit" i], input[data-index]',
  );
  const boxCount = await boxes.count().catch(() => 0);
  if (boxCount >= 4 && digits.length >= 4) {
    for (let i = 0; i < Math.min(boxCount, digits.length); i += 1) {
      await boxes.nth(i).fill(digits[i]);
    }
  }

  const verifyBtn = page
    .locator("button")
    .filter({ hasText: /verify|continue|submit|confirm|log in/i })
    .first();
  if (await verifyBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await verifyBtn.click({ timeout: 10000 }).catch(() => {});
  } else {
    await page.keyboard.press("Enter").catch(() => {});
  }
  await page.waitForTimeout(3500);
  return true;
}

async function waitForMailerLiteOtpAndResolve(page) {
  logStep(`Waiting for MailerLite OTP from admin (up to ${Math.round(OTP_WAIT_MS / 60000)} min)`);
  await settingsModel.setBotWaitingOtp(true);
  await markMailerLiteSessionNeeded(page, {
    sessionStatus: "awaiting_otp",
    message:
      "MailerLite sent a verification code to the bot login email. Enter the OTP in Blog-2.0 → MailerLite.",
  });
  await clickSendEmailCodeIfNeeded(page);
  await captureDebug(page, "awaiting-otp");

  const deadline = Date.now() + OTP_WAIT_MS;
  let lastResendAt = Date.now();
  const RESEND_MS = 3 * 60 * 1000;

  const finishOtpOk = async (label) => {
    logStep(label);
    await settingsModel.clearBotOtpState();
    await settingsModel.clearMailerLiteSessionAlert();
    await persistLoginBackup(page.context());
    logStep("Saved MailerLite session JSON after OTP (fewer prompts on next push)");
  };

  while (Date.now() < deadline) {
    if (!(await isMailerLiteVerificationPage(page))) {
      const stillLogin = await hasVisibleLoginForm(page);
      if (!stillLogin || isOnDashboard(page)) {
        await finishOtpOk("MailerLite OTP verification succeeded");
        return;
      }
    }

    const code = await settingsModel.consumeMailerLiteOtpCode();
    if (code) {
      logStep("OTP received from admin — submitting to MailerLite");
      await fillMailerLiteOtp(page, code);
      await page.waitForTimeout(2000);
      if (!(await isMailerLiteVerificationPage(page))) {
        await finishOtpOk("MailerLite OTP accepted");
        return;
      }
      logStep("OTP not accepted yet — waiting for another code (request a fresh code from MailerLite if expired)");
    } else if (Date.now() - lastResendAt >= RESEND_MS) {
      await clickSendEmailCodeIfNeeded(page);
      lastResendAt = Date.now();
      logStep("Still waiting for OTP — clicked Send email code again if button was visible");
    }

    await page.waitForTimeout(2000);
  }

  await settingsModel.setBotWaitingOtp(false);
  const err = new Error(
    "MailerLite OTP timed out. Check the bot login email for a new code, submit OTP in admin, and push again.",
  );
  err.status = 401;
  err.sessionStatus = "awaiting_otp";
  throw err;
}

async function assertMailerLiteSessionUsable(page, { allowOtpWait = true, creds = null } = {}) {
  if (await isMailerLiteVerificationPage(page)) {
    if (allowOtpWait) {
      await waitForMailerLiteOtpAndResolve(page);
      return;
    }
    const err = await getMailerLiteSessionBlockReason(page);
    await markMailerLiteSessionNeeded(page, err);
    await captureDebug(page, "session-blocked");
    throw err;
  }

  const onLoginPage =
    page.url().includes("/login") || (await hasVisibleLoginForm(page));
  if (onLoginPage) {
    let loginCreds = creds;
    if (!loginCreds?.email && allowOtpWait) {
      try {
        loginCreds = await getBotCredentials();
      } catch {
        loginCreds = null;
      }
    }
    if (loginCreds?.email && loginCreds?.password && allowOtpWait) {
      logStep("MailerLite session expired — logging in with saved bot credentials");
      await loginIfNeeded(page, loginCreds);
      if (await isMailerLiteVerificationPage(page)) {
        await waitForMailerLiteOtpAndResolve(page);
        return;
      }
      if (isOnDashboard(page) || page.url().includes("dashboard.mailerlite.com")) {
        await settingsModel.clearBotOtpState();
        await settingsModel.clearMailerLiteSessionAlert();
        return;
      }
    }
    const err = new Error(
      "MailerLite browser session expired. Save bot login email/password in Blog-2.0 → MailerLite, then push again.",
    );
    err.status = 401;
    err.sessionStatus = "needed";
    await markMailerLiteSessionNeeded(page, err);
    await captureDebug(page, "session-blocked");
    throw err;
  }
}

async function isMailerLite404Page(page) {
  if (!page.url().includes("dashboard.mailerlite.com")) return false;
  return (
    page
      .locator("text=404 Error")
      .first()
      .isVisible({ timeout: 600 })
      .catch(() => false) ||
    page
      .locator("h1:has-text('Looks like you got lost')")
      .first()
      .isVisible({ timeout: 600 })
      .catch(() => false)
  );
}

async function navigateToBlogViaSitesUi(page) {
  logStep("Opening Sites list — pick your website, then Blog");
  await gotoPage(page, "https://dashboard.mailerlite.com/sites", "sites list");
  await dismissOverlays(page);

  const siteLink = page.locator('a[href*="/sites/"]').first();
  if (await siteLink.isVisible({ timeout: 8000 }).catch(() => false)) {
    await siteLink.click({ timeout: 10000 }).catch(() => {});
    await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }

  const blogNav = page
    .locator('a[href*="/blog"], [role="tab"]:has-text("Blog"), nav a:has-text("Blog")')
    .first();
  if (await blogNav.isVisible({ timeout: 8000 }).catch(() => false)) {
    logStep("Opening Blog section from site navigation");
    await blogNav.click({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(2500);
  }
}

async function findCreatePostButton(page, { timeout = 60000, click = true } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const candidates = [
      page.getByRole("button", { name: /create a post/i }),
      page.getByRole("link", { name: /create a post/i }),
      page.locator('button:has-text("Create a post")'),
      page.locator('a:has-text("Create a post")'),
      page.locator('button:has-text("Create post")'),
      page.locator('[data-test-id*="create-post"], [data-test-id*="create_post"]'),
    ];
    for (const candidate of candidates) {
      const btn = candidate.first();
      if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) {
        if (click) {
          await clickLocatorResilient(page, btn, {
            label: "Create a post",
            timeout: 20000,
          });
        }
        return btn;
      }
    }
    await dismissOverlays(page);
    await page.waitForTimeout(1000);
  }
  return null;
}

async function ensureBlogPostsPage(page, siteId, creds = null) {
  await assertMailerLiteSessionUsable(page, { creds });
  const urls = buildBlogUrls(siteId);

  for (const url of urls) {
    await gotoPage(page, url, "blog posts");
    await assertMailerLiteSessionUsable(page, { creds });
    if (await isMailerLite404Page(page)) {
      logStep(`MailerLite 404 at ${url}`);
      continue;
    }
    await dismissOverlays(page);

    const blogTab = page
      .locator(
        'a[href*="/blog"]:has-text("Blog"), [role="tab"]:has-text("Blog"), nav a:has-text("Blog")',
      )
      .first();
    if (await blogTab.isVisible({ timeout: 3000 }).catch(() => false)) {
      logStep("Opening Blog tab");
      await blogTab.click().catch(() => {});
      await page.waitForTimeout(2500);
    }

    const createBtn = await findCreatePostButton(page, { timeout: 12000, click: false });
    if (createBtn) {
      logStep(`Blog posts page ready (${page.url()})`);
      return;
    }
  }

  await navigateToBlogViaSitesUi(page);
  const viaUi = await findCreatePostButton(page, { timeout: 12000, click: false });
  if (viaUi) {
    logStep(`Blog posts page ready via Sites UI (${page.url()})`);
    return;
  }

  await captureDebug(page, "blog-posts-page-missing");
  const blocked = await getMailerLiteSessionBlockReason(page);
  if (blocked) throw blocked;
  const err = new Error(
    `Could not open MailerLite blog posts page (current URL: ${page.url()}). ` +
      `Session may be expired — re-save on Windows (npm run blog20:save-session) and scp mailerlite-session.json to server. ` +
      `Site ID ${siteId} may also be wrong.`,
  );
  err.status = 500;
  throw err;
}

async function openBlogList(page, siteId, creds = null) {
  if (
    isOnDashboard(page) &&
    page.url().includes("/blog") &&
    (await findCreatePostButton(page, { timeout: 5000, click: false }))
  ) {
    logStep("Already on MailerLite blog posts page");
    return;
  }
  await ensureBlogPostsPage(page, siteId, creds);
}

async function findPostOnCurrentBlogListPage(page, title) {
  const snippets = titleSnippets(title);
  if (!snippets.length) return false;

  for (const snippet of snippets) {
    for (const hrefPart of ["/content/", "/blog/posts/"]) {
      const link = page.locator(`a[href*="${hrefPart}"]`).filter({ hasText: snippet }).first();
      if (await link.isVisible({ timeout: 2000 }).catch(() => false)) {
        return true;
      }
    }
    const row = page
      .locator("div")
      .filter({ hasText: snippet })
      .filter({ has: page.locator('a[href*="/content/"], a[href*="/blog/posts/"], button:has-text("Edit")') })
      .first();
    if (await row.isVisible({ timeout: 1500 }).catch(() => false)) {
      return true;
    }
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    for (const snippet of snippets) {
      const match = page.getByText(snippet, { exact: false }).first();
      if (await match.isVisible({ timeout: 1500 }).catch(() => false)) {
        return true;
      }
    }
    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(600);
  }
  return false;
}

async function findPostOnBlogList(page, title, siteId = null) {
  if (!siteId) {
    return findPostOnCurrentBlogListPage(page, title);
  }

  for (let pageNum = 1; pageNum <= 4; pageNum += 1) {
    await gotoPage(page, blogListPageUrl(siteId, pageNum), `blog list search page ${pageNum}`);
    await page.waitForTimeout(900);
    if (await findPostOnCurrentBlogListPage(page, title)) {
      logStep(`Found post title on blog list page ${pageNum}`);
      return true;
    }
  }

  await gotoPage(page, blogListPageUrl(siteId, 1), "blog list pagination search");
  await page.waitForTimeout(900);
  for (let hops = 0; hops < 6; hops += 1) {
    if (await findPostOnCurrentBlogListPage(page, title)) {
      logStep(`Found post title via Next pagination (hop ${hops + 1})`);
      return true;
    }
    const nextBtn = page.getByRole("button", { name: /^next$/i }).first();
    if (!(await nextBtn.isVisible({ timeout: 800 }).catch(() => false))) break;
    if (!(await nextBtn.isEnabled().catch(() => false))) break;
    logStep("Searching next blog list page");
    await nextBtn.click({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1200);
  }

  return false;
}

async function clickEnabledButton(page, labels) {
  await dismissOverlays(page);
  for (const label of labels) {
    const loose = page.locator(`button:not([disabled]):has-text("${label}")`).first();
    if (await loose.isVisible({ timeout: 3000 }).catch(() => false)) {
      await clickLocatorResilient(page, loose, { label, timeout: 15000 });
      return true;
    }
  }
  return false;
}

async function waitForMailerLiteEditorIdle(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = await page
      .locator('button:has-text("Please wait"), [aria-busy="true"]')
      .first()
      .isVisible({ timeout: 400 })
      .catch(() => false);
    if (!busy) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

async function clickSaveAsDraftViaDom(page) {
  const label = await page
    .evaluate(() => {
      const candidates = [...document.querySelectorAll("button, a, [role='button']")];
      for (const el of candidates) {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 48) continue;
        if (!/^save as draft$/i.test(text) && !/^save draft$/i.test(text)) continue;
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return text;
      }
      return null;
    })
    .catch(() => null);
  if (!label) return false;
  logStep(`Clicked Save as draft via DOM ("${label}")`);
  await page.waitForTimeout(2500);
  return true;
}

async function openMailerLiteSaveMenu(page) {
  const menus = [
    page.locator("button").filter({ hasText: /^actions$/i }).first(),
    page.locator("button").filter({ hasText: /toggle dropdown/i }).first(),
    page.locator('button[aria-haspopup="menu"]').first(),
    page.locator('button').filter({ hasText: /save and publish/i }).first(),
  ];
  for (const menu of menus) {
    if (!(await menu.isVisible({ timeout: 1500 }).catch(() => false))) continue;
    if (!(await menu.isEnabled().catch(() => false))) continue;
    logStep("Opening MailerLite save menu");
    await menu.click({ timeout: 10000 });
    await page.waitForTimeout(1000);
    if (await clickSaveAsDraftViaDom(page)) return true;
    if (await clickEnabledButton(page, ["Save as draft", "Save draft"])) return true;
    await page.keyboard.press("Escape").catch(() => {});
  }
  return false;
}

async function clickSaveAndPublishViaDom(page) {
  const label = await page
    .evaluate(() => {
      const candidates = [...document.querySelectorAll("button, a, [role='button']")];
      for (const el of candidates) {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 48) continue;
        if (/unpublish/i.test(text)) continue;
        if (!/^save and publish$/i.test(text) && !/^publish$/i.test(text)) continue;
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return text;
      }
      return null;
    })
    .catch(() => null);
  if (!label) return false;
  logStep(`Clicked Publish via DOM ("${label}")`);
  await page.waitForTimeout(3000);
  return true;
}

async function openMailerLitePublishMenu(page) {
  const menus = [
    page.locator("button").filter({ hasText: /^actions$/i }).first(),
    page.locator("button").filter({ hasText: /toggle dropdown/i }).first(),
    page.locator('button[aria-haspopup="menu"]').first(),
    page.locator("button").filter({ hasText: /save and publish/i }).first(),
  ];
  for (const menu of menus) {
    if (!(await menu.isVisible({ timeout: 1500 }).catch(() => false))) continue;
    if (!(await menu.isEnabled().catch(() => false))) continue;
    logStep("Opening MailerLite publish menu");
    await menu.click({ timeout: 10000 });
    await page.waitForTimeout(1000);
    if (await clickSaveAndPublishViaDom(page)) return true;
    if (await clickEnabledButton(page, ["Save and publish", "Publish"])) return true;
    await page.keyboard.press("Escape").catch(() => {});
  }
  return false;
}

async function saveMailerLiteContentDraft(page) {
  await dismissOverlays(page);
  await page.keyboard.press("Escape").catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(1000);
  await waitForMailerLiteEditorIdle(page, 30000);

  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    const draftSelectors = [
      page.getByRole("button", { name: /^save as draft$/i }).first(),
      page.locator("button, a").filter({ hasText: /^save as draft$/i }).last(),
      page.locator("button, a").filter({ hasText: /^save draft$/i }).last(),
    ];
    for (const btn of draftSelectors) {
      if (!(await btn.isVisible({ timeout: 800 }).catch(() => false))) continue;
      if (!(await btn.isEnabled().catch(() => false))) continue;
      logStep("Clicking Save as draft");
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 10000 });
      await page.waitForTimeout(2500);
      return true;
    }

    if (await clickSaveAsDraftViaDom(page)) return true;
    if (await clickEnabledButton(page, ["Save as draft", "Save draft"])) return true;
    if (await openMailerLiteSaveMenu(page)) return true;

    await page.waitForTimeout(700);
  }

  await logVisibleButtons(page, "Save-draft");
  return false;
}

async function saveMailerLiteContentPublish(page) {
  await dismissOverlays(page);
  await page.keyboard.press("Escape").catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(1000);
  await waitForMailerLiteEditorIdle(page, 30000);

  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const publishSelectors = [
      page.getByRole("button", { name: /^save and publish$/i }).first(),
      page.getByRole("button", { name: /^publish$/i }).first(),
      page.locator("button, a").filter({ hasText: /^save and publish$/i }).last(),
      page
        .locator("button, a")
        .filter({ hasText: /^publish$/i })
        .filter({ hasNotText: /unpublish/i })
        .last(),
    ];
    for (const btn of publishSelectors) {
      if (!(await btn.isVisible({ timeout: 800 }).catch(() => false))) continue;
      if (!(await btn.isEnabled().catch(() => false))) continue;
      logStep("Clicking Save and publish / Publish");
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 10000 });
      await page.waitForTimeout(3000);
      return true;
    }

    if (await clickSaveAndPublishViaDom(page)) return true;
    if (await clickEnabledButton(page, ["Save and publish", "Publish"])) return true;
    if (await openMailerLitePublishMenu(page)) return true;

    await page.waitForTimeout(700);
  }

  await logVisibleButtons(page, "Publish-live");
  return false;
}

async function saveMailerLiteContent(page, { publishLive = false } = {}) {
  if (publishLive) return saveMailerLiteContentPublish(page);
  return saveMailerLiteContentDraft(page);
}

function isMailerLiteContentUrl(url = "") {
  return /\/sites\/\d+\/content\/[^/?#]+/i.test(url);
}

function isMailerLitePostUrl(url = "") {
  return (
    /\/blog\/posts\/[^/?#]+/i.test(url) &&
    !/\/blog\/posts\/(new|create)/i.test(url)
  );
}

function isPostCreateSuccessUrl(url = "") {
  const normalized = String(url || "").trim();
  return isMailerLiteContentUrl(normalized) || isMailerLitePostUrl(normalized);
}

async function waitForPostCreateNavigation(page, timeoutMs = 28000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = page.url();
    if (isPostCreateSuccessUrl(url)) return url;
    await page.waitForTimeout(450);
  }
  return page.url();
}

function htmlToPlainText(html = "") {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function isMailerLiteBlockEditorOpen(page) {
  if (!isMailerLiteContentUrl(page.url())) return false;
  const markers = [
    page.locator('button').filter({ hasText: /save as draft/i }).first(),
    page.locator('button').filter({ hasText: /^all blocks$/i }).first(),
    page.locator('button').filter({ hasText: /save and publish/i }).first(),
    page.locator('button').filter({ hasText: /remove content blocks/i }).first(),
  ];
  for (const marker of markers) {
    if (await marker.isVisible({ timeout: 2000 }).catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function waitForMailerLiteEditor(page, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isBlogEditorOpen(page)) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

async function isBlogEditorOpen(page) {
  const url = page.url();
  if (/\/posts\/[^/]+\/(edit|content|write)/i.test(url)) return true;
  if (isMailerLiteContentUrl(url) && (await isMailerLiteBlockEditorOpen(page))) {
    return true;
  }
  const richEditor = page.locator(
    '[contenteditable="true"], .ProseMirror, [data-test-id*="editor"], textarea[class*="editor"], iframe[title*="editor" i]',
  );
  if (await richEditor.first().isVisible({ timeout: 1500 }).catch(() => false)) {
    return true;
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const frameEditor = frame.locator('[contenteditable="true"], .ProseMirror, textarea').first();
    if (await frameEditor.isVisible({ timeout: 400 }).catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function isBodyPlaceholderVisible(page) {
  return page
    .getByText(/start writing your text|start writing|start typing/i)
    .last()
    .isVisible({ timeout: 800 })
    .catch(() => false);
}

async function findMailerLiteBodyEditable(page, draftTitle = "") {
  const titleSnippet = String(draftTitle).trim().slice(0, 80).toLowerCase();
  const roots = [page, ...page.frames().filter((f) => f !== page.mainFrame())];

  for (const root of roots) {
    const editables = root.locator('[contenteditable="true"]');
    const count = await editables.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i -= 1) {
      const loc = editables.nth(i);
      if (!(await loc.isVisible({ timeout: 500 }).catch(() => false))) continue;
      const meta = await loc
        .evaluate((el) => ({
          tag: el.tagName,
          text: (el.textContent || el.innerText || "").trim().toLowerCase(),
          top: el.getBoundingClientRect().top,
          height: el.getBoundingClientRect().height,
        }))
        .catch(() => null);
      if (!meta || meta.tag === "H1" || meta.height < 12) continue;
      if (titleSnippet && meta.text === titleSnippet) continue;
      if (titleSnippet && meta.text.includes(titleSnippet) && meta.height < 100) continue;
      if (/start writing|start typing|click to edit|write something/.test(meta.text)) {
        return { loc };
      }
      if (meta.text.length < 24 && meta.top > 200) {
        return { loc };
      }
    }
  }
  return null;
}

async function clickMailerLiteBodyPlaceholder(page) {
  const patterns = [
    /start writing your text/i,
    /start writing/i,
    /start typing/i,
    /click to edit/i,
    /write something/i,
  ];

  for (const pattern of patterns) {
    const inEditable = page
      .locator('[contenteditable="true"]')
      .filter({ hasText: pattern })
      .last();
    if (await inEditable.isVisible({ timeout: 1500 }).catch(() => false)) {
      logStep(`Activating body contenteditable (${pattern})`);
      await inEditable.scrollIntoViewIfNeeded().catch(() => {});
      await inEditable.click({ timeout: 10000 });
      await page.waitForTimeout(1200);
      return true;
    }

    const placeholder = page.getByText(pattern).last();
    if (!(await placeholder.isVisible({ timeout: 1500 }).catch(() => false))) continue;
    logStep(`Activating MailerLite body block (${pattern})`);
    await placeholder.scrollIntoViewIfNeeded().catch(() => {});
    await placeholder.click({ timeout: 10000 });
    await placeholder.dblclick({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1200);
    return true;
  }
  return false;
}

function plainTextToEditorHtml(text) {
  const chunks = String(text || "")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!chunks.length) return "";
  return chunks.map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`).join("");
}

async function findBestContentEditable(page, { excludeTitle = "" } = {}) {
  const titleSnippet = String(excludeTitle).trim().slice(0, 80).toLowerCase();
  const candidates = [];
  const roots = [page, ...page.frames().filter((f) => f !== page.mainFrame())];

  for (const root of roots) {
    const editables = root.locator('[contenteditable="true"]');
    const count = await editables.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const loc = editables.nth(i);
      if (!(await loc.isVisible({ timeout: 400 }).catch(() => false))) continue;
      const meta = await loc
        .evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            text: (el.textContent || el.innerText || "").trim().toLowerCase(),
            top: rect.top,
            width: rect.width,
            height: rect.height,
          };
        })
        .catch(() => null);
      if (!meta || meta.width < 120 || meta.height < 16 || meta.top < 60) continue;
      if (meta.tag === "H1") continue;
      if (titleSnippet && meta.text === titleSnippet) continue;
      if (titleSnippet && meta.text.includes(titleSnippet) && meta.height < 120) continue;
      candidates.push({
        loc,
        top: meta.top,
        area: meta.width * meta.height,
        text: meta.text,
      });
    }
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) => a.top - b.top);
  if (candidates.length > 1 && titleSnippet) {
    const first = candidates[0];
    if (first.text.includes(titleSnippet) || first.top < 220) {
      candidates.shift();
    }
  }

  candidates.sort((a, b) => b.area - a.area);
  return { loc: candidates[0].loc };
}

async function findFocusedContentEditable(page) {
  const roots = [page, ...page.frames().filter((f) => f !== page.mainFrame())];
  for (const root of roots) {
    const focused = root.locator('[contenteditable="true"]:focus').first();
    if (await focused.isVisible({ timeout: 800 }).catch(() => false)) {
      return { loc: focused };
    }
  }
  return null;
}

async function readEditableLength(loc) {
  return loc
    .evaluate((el) => (el.textContent || el.innerText || el.value || "").trim().length)
    .catch(() => 0);
}

async function insertIntoEditable(page, target, text) {
  const { loc } = target;
  const value = String(text || "").slice(0, 50000);
  if (!value) return false;

  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await loc.click({ timeout: 10000 });
  await page.waitForTimeout(400);

  const htmlBody = plainTextToEditorHtml(value);
  const viaDom = await loc
    .evaluate((el, payload) => {
      const { body, html } = payload;
      el.focus();
      if (el.isContentEditable) {
        el.innerHTML = html || "";
        if ((el.textContent || "").trim().length < 10) {
          el.textContent = body;
        }
        try {
          document.execCommand("selectAll", false, null);
          document.execCommand("insertText", false, body);
        } catch {
          /* ignore */
        }
      } else if ("value" in el) {
        el.value = body;
      } else {
        return false;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return (el.textContent || el.innerText || el.value || "").trim().length > 10;
    }, { body: value, html: htmlBody })
    .catch(() => false);
  if (viaDom) return true;

  try {
    await loc.fill(value);
    if ((await readEditableLength(loc)) > 20) return true;
  } catch {
    // fill() is not supported on every contenteditable implementation
  }

  const keyboard = page?.keyboard;
  if (keyboard?.press) {
    const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
    await loc.click({ timeout: 5000 }).catch(() => {});
    await keyboard.press(selectAll).catch(() => {});
    await keyboard.insertText(value).catch(() => {});
    await page.waitForTimeout(500);
    if ((await readEditableLength(loc)) > 20) return true;
  }

  return (await readEditableLength(loc)) > 0;
}

async function addBlockFromSidebar(page, blockPattern) {
  const allBlocksBtn = page.locator('button').filter({ hasText: /^all blocks$/i }).first();
  if (!(await allBlocksBtn.isVisible({ timeout: 2500 }).catch(() => false))) {
    return false;
  }
  await allBlocksBtn.click({ timeout: 10000 });
  await page.waitForTimeout(1200);
  const blockBtn = page
    .locator('button, [role="button"], [role="menuitem"], a, [class*="block"]')
    .filter({ hasText: blockPattern })
    .first();
  if (!(await blockBtn.isVisible({ timeout: 4000 }).catch(() => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
  await blockBtn.click({ timeout: 10000 });
  await page.waitForTimeout(1500);
  return true;
}

async function fillMailerLiteBlockEditor(page, html, plainBody, draftTitle = "") {
  const text = plainBody || htmlToPlainText(html);
  if (!text) return false;

  try {
    logStep("Filling MailerLite block editor body");
    await dismissOverlays(page);
    await page.waitForTimeout(1500);

    await clickMailerLiteBodyPlaceholder(page);
    const value = text.slice(0, 50000);

    let target =
      (await findMailerLiteBodyEditable(page, draftTitle)) ||
      (await findFocusedContentEditable(page)) ||
      (await findBestContentEditable(page, { excludeTitle: draftTitle }));

    if (!target) {
      const bodyBlock = draftTitle
        ? page.locator('[contenteditable="true"]').filter({ hasNotText: draftTitle }).last()
        : page.locator('[contenteditable="true"]').last();
      if (await bodyBlock.isVisible({ timeout: 2000 }).catch(() => false)) {
        target = { loc: bodyBlock };
      }
    }

    if (!target) {
      for (const pattern of [/custom html/i, /^html$/i, /rich text/i, /^text$/i, /paragraph/i]) {
        if (await addBlockFromSidebar(page, pattern)) {
          target =
            (await findFocusedContentEditable(page)) ||
            (await findBestContentEditable(page, { excludeTitle: draftTitle }));
          if (target) break;
        }
      }
    }

    if (!target) {
      await clickMailerLiteBodyPlaceholder(page);
      target =
        (await findFocusedContentEditable(page)) ||
        (await findBestContentEditable(page, { excludeTitle: draftTitle }));
    }

    if (!target) {
      logStep("MailerLite body block not found after placeholder click");
      return false;
    }

    const inserted = await insertIntoEditable(page, target, value);
    const bodyLen = await readEditableLength(target.loc);
    const placeholderGone = !(await isBodyPlaceholderVisible(page));
    if (inserted && (placeholderGone || bodyLen > 40)) {
      logStep(`MailerLite block editor body filled (${bodyLen} chars)`);
      return true;
    }

    logStep(`MailerLite block editor body fill did not stick (${bodyLen} chars)`);
    await captureDebug(page, "body-fill-stuck");
    return false;
  } catch (err) {
    logStep(`MailerLite block editor body fill error: ${err.message}`);
    return false;
  }
}

async function fillMailerLiteBody(page, html, draftTitle = "") {
  const plainBody = htmlToPlainText(html.replace(/<h1[^>]*>.*?<\/h1>/i, ""));
  const blockEditor = await isMailerLiteBlockEditorOpen(page);
  if (blockEditor) {
    return fillMailerLiteBlockEditor(page, html, plainBody, draftTitle);
  }

  const codeBtn = page.locator('button:has-text("HTML"), button:has-text("Code")').first();
  if (await codeBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await codeBtn.click();
    await page.waitForTimeout(800);
  }

  const target = await findBestContentEditable(page, { excludeTitle: draftTitle });
  if (target) {
    try {
      return await insertIntoEditable(page, target, plainBody);
    } catch (err) {
      logStep(`MailerLite body fill error: ${err.message}`);
      return false;
    }
  }

  const bodyTextarea = page.locator("textarea:visible").first();
  if (await bodyTextarea.isVisible({ timeout: 3000 }).catch(() => false)) {
    await bodyTextarea.fill(plainBody.slice(0, 50000));
    return true;
  }

  return false;
}

async function logVisibleButtons(page, label = "debug") {
  const sample = await page
    .evaluate(() =>
      [...document.querySelectorAll("button, a")]
        .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
        .filter((t) => t && t.length < 80)
        .slice(0, 20),
    )
    .catch(() => []);
  if (sample.length) {
    logStep(`${label} buttons: ${sample.join(" | ")}`);
  }
}

function isMailerLitePostEditorUrl(url = "") {
  return isMailerLiteContentUrl(url) || isMailerLitePostUrl(url);
}

async function clickPostInBlogList(page, title) {
  const snippets = titleSnippets(title);
  if (!snippets.length) return false;

  for (const snippet of snippets) {
    for (const hrefPart of ["/content/", "/blog/posts/"]) {
      const matches = page.locator(`a[href*="${hrefPart}"]`).filter({ hasText: snippet });
      const count = await matches.count().catch(() => 0);
      const postLink = count > 1 ? matches.last() : matches.first();
      if (await postLink.isVisible({ timeout: 4000 }).catch(() => false)) {
        logStep(`Opening post via ${hrefPart} link: ${snippet.slice(0, 40)}`);
        await postLink.click({ timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(2500);
        if (isMailerLitePostEditorUrl(page.url())) return true;
      }
    }

    const row = page
      .locator("div")
      .filter({ hasText: snippet })
      .filter({ has: page.locator('a[href*="/content/"], a[href*="/blog/posts/"]') })
      .last();
    if (await row.isVisible({ timeout: 3000 }).catch(() => false)) {
      logStep(`Opening post row: ${snippet.slice(0, 40)}`);
      const contentLink = row.locator('a[href*="/content/"]').first();
      const postsLink = row.locator('a[href*="/blog/posts/"]').first();
      if (await contentLink.isVisible({ timeout: 1500 }).catch(() => false)) {
        await contentLink.click({ timeout: 10000 }).catch(() => {});
      } else if (await postsLink.isVisible({ timeout: 1500 }).catch(() => false)) {
        await postsLink.click({ timeout: 10000 }).catch(() => {});
      } else {
        const editBtn = row
          .locator('button:has-text("Edit"), a:has-text("Edit"), button:has-text("Write")')
          .first();
        if (await editBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
          await editBtn.click({ timeout: 10000 }).catch(() => {});
        } else {
          await row.click({ timeout: 10000 }).catch(() => {});
        }
      }
      await page.waitForTimeout(2500);
      if (isMailerLitePostEditorUrl(page.url())) return true;
    }
  }

  const titleHit = page.getByText(snippets[0], { exact: false }).first();
  if (await titleHit.isVisible({ timeout: 4000 }).catch(() => false)) {
    await titleHit.click({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);
    for (const hrefPart of ["/content/", "/blog/posts/"]) {
      const nearbyLink = page.locator(`a[href*="${hrefPart}"]`).first();
      if (await nearbyLink.isVisible({ timeout: 2000 }).catch(() => false)) {
        await nearbyLink.click({ timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(2000);
        if (isMailerLitePostEditorUrl(page.url())) return true;
      }
    }
  }

  return false;
}

async function clickSetupContinueButton(page) {
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
  await page.waitForTimeout(600);

  const labels = [
    "Save and edit content",
    "Save & edit content",
    "Save and edit",
    "Save & edit",
    "Save and continue",
    "Edit content",
    "Start writing",
    "Write content",
    "Go to editor",
    "Open editor",
    "Continue",
    "Next",
    "Edit post",
  ];
  if (await clickEnabledButton(page, labels)) {
    return true;
  }

  const roleBtn = page.getByRole("button", { name: /save.*edit/i }).first();
  if (await roleBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await roleBtn.click({ timeout: 10000 }).catch(() => {});
    return true;
  }

  const loose = page.locator("button, a").filter({ hasText: /save.*edit|edit content|start writing/i }).first();
  if (await loose.isVisible({ timeout: 2000 }).catch(() => false)) {
    await loose.click({ timeout: 10000 }).catch(() => {});
    return true;
  }

  const clicked = await page
    .evaluate(() => {
      const candidates = [...document.querySelectorAll("button, a")];
      const patterns = [
        /save.*edit/i,
        /edit content/i,
        /start writing/i,
        /write content/i,
        /^continue$/i,
        /^next$/i,
      ];
      for (const el of candidates) {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 80) continue;
        if (patterns.some((re) => re.test(text))) {
          el.click();
          return text;
        }
      }
      return null;
    })
    .catch(() => null);

  if (clicked) {
    logStep(`Opened editor via "${clicked}"`);
    return true;
  }

  return false;
}

async function openBlogContentEditor(page, draftTitle = "") {
  if (isMailerLiteContentUrl(page.url())) {
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await dismissOverlays(page);
    if (await waitForMailerLiteEditor(page, 20000)) {
      logStep("MailerLite block/content editor already open");
      return true;
    }
  }

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (await isBlogEditorOpen(page)) {
      logStep("MailerLite content editor already open — skipping setup button");
      return true;
    }

    logStep(`Opening content editor (attempt ${attempt}, URL: ${page.url()})`);

    if (draftTitle && page.url().includes("/blog") && !page.url().includes("/posts/")) {
      await clickPostInBlogList(page, draftTitle);
    }

    if (await clickSetupContinueButton(page)) {
      await page.waitForTimeout(3000);
      if (await isBlogEditorOpen(page)) return true;
    }

    await page.waitForTimeout(2000);
  }

  await logVisibleButtons(page, "Post-setup");
  return false;
}

async function findNewPostTitleInput(page) {
  const selectors = [
    '[role="dialog"] input[type="text"]',
    '[class*="modal"] input[type="text"]',
    '[class*="Modal"] input[type="text"]',
    'input[placeholder*="post title" i]',
    'input[placeholder*="title" i]',
    'input[name*="title" i]',
    "form input[type=\"text\"]",
    'main input[type="text"]',
  ];
  for (const selector of selectors) {
    const input = page.locator(selector).first();
    if (await input.isVisible({ timeout: 1500 }).catch(() => false)) {
      return input;
    }
  }
  return null;
}

async function waitForNewPostTitleInput(page, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const input = await findNewPostTitleInput(page);
    if (input) return input;
    await page.waitForTimeout(500);
  }
  return null;
}

async function clickMailerLiteCreatePostModalSubmit(page) {
  const clicked = await page
    .evaluate(() => {
      const isVisible = (el) => {
        if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== "hidden" && style.display !== "none";
      };
      const patterns = [
        /^create post$/i,
        /^create$/i,
        /^save and edit/i,
        /^save & edit/i,
        /^continue$/i,
        /^next$/i,
      ];
      const roots = [
        ...document.querySelectorAll('[role="dialog"]'),
        ...document.querySelectorAll(".fixed[class*='z-']"),
        ...document.querySelectorAll('[class*="modal"], [class*="Modal"]'),
      ];
      for (const root of roots) {
        if (!isVisible(root) && root.getAttribute("role") !== "dialog") continue;
        for (const btn of root.querySelectorAll("button")) {
          if (!isVisible(btn)) continue;
          const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
          if (!text || text.length > 48) continue;
          if (/create a post/i.test(text)) continue;
          if (patterns.some((re) => re.test(text))) {
            btn.click();
            return `modal:${text}`;
          }
        }
      }
      return null;
    })
    .catch(() => null);
  if (!clicked) return false;
  logStep(`Clicked MailerLite create modal via DOM (${clicked})`);
  await page.waitForTimeout(2800);
  return true;
}

async function resolveCreatePostSuccess(page, title, siteId, label = "") {
  const url = page.url();
  if (isPostCreateSuccessUrl(url)) {
    logStep(`Post shell ready${label ? ` (${label})` : ""} at ${url}`);
    return { ok: true, mode: isMailerLiteContentUrl(url) ? "content-url" : "url" };
  }
  if (await findPostOnBlogList(page, title, siteId)) {
    return { ok: true, mode: "list" };
  }
  if (await isBlogEditorOpen(page)) {
    return { ok: true, mode: "editor" };
  }
  if (await clickSetupContinueButton(page)) {
    await page.waitForTimeout(2000);
    if (await isBlogEditorOpen(page)) {
      return { ok: true, mode: "editor-after-save" };
    }
  }
  return null;
}

async function openNewPostForm(page, siteId) {
  for (const suffix of ["new", "create"]) {
    const path = `/sites/${siteId}/blog/posts/${suffix}`;
    await gotoPage(page, `https://dashboard.mailerlite.com${path}`, "new post page");
    await page.waitForTimeout(2000);
    if (await isMailerLite404Page(page)) continue;
    if (await findNewPostTitleInput(page)) return true;
  }
  return false;
}

async function submitNewPostForm(page, title, siteId = null) {
  const titleInput =
    (await findNewPostTitleInput(page)) || page.locator('input[type="text"]').first();
  if (!(await titleInput.isVisible({ timeout: 3000 }).catch(() => false))) {
    return { ok: false, reason: "title-input-missing", url: page.url() };
  }

  const maxTitleLen = 95;
  let titleForCreate = String(title || "").trim();
  if (titleForCreate.length > maxTitleLen) {
    logStep(`Trimming title for MailerLite modal (${titleForCreate.length} → ${maxTitleLen} chars)`);
    titleForCreate = titleForCreate.slice(0, maxTitleLen).trim();
  }

  await titleInput.click({ timeout: 10000 });
  await titleInput.fill("").catch(() => {});
  await titleInput.pressSequentially(titleForCreate, { delay: 35 });
  await titleInput.dispatchEvent("input");
  await titleInput.dispatchEvent("change");
  await page.waitForTimeout(1200);

  const entered = await titleInput.inputValue().catch(() => "");
  if (!entered || entered.length < 3) {
    return { ok: false, reason: `title-not-filled (${entered.length} chars)` };
  }

  const createButtonPattern =
    /^(create post|create|save and edit|save & edit|continue|next)$/i;

  for (const attempt of [1, 2, 3]) {
    if (attempt === 2) {
      logStep("Submitting new post title (Enter)");
      await titleInput.press("Enter").catch(() => {});
      await page.waitForTimeout(2200);
    } else if (attempt === 1) {
      if (await clickMailerLiteCreatePostModalSubmit(page)) {
        await waitForPostCreateNavigation(page, 12000).catch(() => {});
      }
    } else {
      logStep("New post modal still open — DOM create retry");
      await clickMailerLiteCreatePostModalSubmit(page);
      await page.waitForTimeout(2200);
    }

    let resolved = await resolveCreatePostSuccess(page, title, siteId, `attempt ${attempt}`);
    if (resolved?.ok) return resolved;

    const dialog = page.locator('[role="dialog"]').first();
    const modalScope = (await dialog.isVisible({ timeout: 400 }).catch(() => false))
      ? dialog
      : page.locator('[class*="modal"]').first();

    let createBtn = null;
    for (const scope of [modalScope, page.locator("main"), page]) {
      if (scope !== page && !(await scope.isVisible({ timeout: 400 }).catch(() => false))) {
        continue;
      }
      const candidate = scope
        .locator("button")
        .filter({ hasText: createButtonPattern })
        .first();
      if (!(await candidate.isVisible({ timeout: 1500 }).catch(() => false))) continue;

      for (let i = 0; i < 30; i += 1) {
        if (await candidate.isEnabled().catch(() => false)) break;
        await page.waitForTimeout(300);
      }
      if (!(await candidate.isEnabled().catch(() => false))) continue;
      createBtn = candidate;
      break;
    }

    if (createBtn && attempt >= 2) {
      logStep(`Clicking create/save on new post form (attempt ${attempt})`);
      await dismissOverlays(page);
      await clickLocatorResilient(page, createBtn, {
        label: "create/save on new post form",
        timeout: 35000,
      });
      await waitForPostCreateNavigation(page, 28000);
      await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1500);
      resolved = await resolveCreatePostSuccess(page, title, siteId, `after click ${attempt}`);
      if (resolved?.ok) return resolved;
    }
  }

  const finalUrl = page.url();
  if (siteId) {
    await goToBlogListNewestFirst(page, siteId);
    if (await findPostOnBlogList(page, title, siteId)) {
      logStep("Post found on blog list after create attempts");
      return { ok: true, mode: "list-after-create" };
    }
  }

  return { ok: false, reason: "no-post-created", url: finalUrl };
}

async function extractBlogPostId(page) {
  const match = page.url().match(/\/blog\/posts\/([^/?#]+)/i);
  const id = match?.[1];
  if (!id || id === "new" || id === "create") return null;
  return id;
}

async function tryOpenPostEditorByUrl(page, siteId) {
  const contentMatch = page.url().match(/\/content\/([^/?#]+)/i);
  if (contentMatch?.[1]) {
    logStep(`On MailerLite content page (${contentMatch[1]}) — opening editor`);
    await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    if (await waitForMailerLiteEditor(page, 25000)) {
      logStep("MailerLite block/content editor ready");
      return true;
    }
    if (await clickSetupContinueButton(page)) {
      await page.waitForTimeout(2500);
      if (await waitForMailerLiteEditor(page, 15000)) return true;
    }
  }

  let postId = await extractBlogPostId(page);
  if (!postId) {
    postId = await page
      .evaluate(() => {
        const link = document.querySelector('a[href*="/blog/posts/"]');
        const href = link?.getAttribute("href") || "";
        const m = href.match(/\/blog\/posts\/([^/?#]+)/i);
        const id = m?.[1];
        return id && id !== "new" && id !== "create" ? id : null;
      })
      .catch(() => null);
  }
  if (!postId) return false;

  const suffixes = ["edit", "content", "write", ""];
  for (const suffix of suffixes) {
    const path = suffix
      ? `/sites/${siteId}/blog/posts/${postId}/${suffix}`
      : `/sites/${siteId}/blog/posts/${postId}`;
    await gotoPage(page, `https://dashboard.mailerlite.com${path}`, "post editor URL");
    if (await isBlogEditorOpen(page)) return true;
    if (await clickSetupContinueButton(page)) {
      await page.waitForTimeout(2500);
      if (await isBlogEditorOpen(page)) return true;
    }
  }
  return false;
}

async function ensureMailerLitePostShell(page, title, siteId) {
  await goToBlogListNewestFirst(page, siteId);
  if (await findPostOnBlogList(page, title, siteId)) {
    logStep("Post title already on MailerLite list — opening existing row");
    await clickPostInBlogList(page, title);
    if (
      isPostCreateSuccessUrl(page.url()) ||
      isMailerLiteContentUrl(page.url()) ||
      (await isBlogEditorOpen(page)) ||
      page.url().includes("/posts/")
    ) {
      return { ok: true, mode: "existing-list" };
    }
  }

  logStep("Create a post modal on blog list");
  await goToBlogListNewestFirst(page, siteId);
  const createBtn = await findCreatePostButton(page, { timeout: 25000, click: true });
  if (!createBtn) {
    return { ok: false, reason: "create-button-missing", url: page.url() };
  }
  await page.waitForTimeout(1200);
  await waitForNewPostTitleInput(page, 25000);

  let createResult = await submitNewPostForm(page, title, siteId);
  if (createResult.ok) return createResult;

  logStep(`Modal create failed (${createResult.reason || "unknown"}) — trying /blog/posts/new URL`);
  if (await openNewPostForm(page, siteId)) {
    createResult = await submitNewPostForm(page, title, siteId);
    if (createResult.ok) return createResult;
  }

  if (createResult.reason === "no-post-created") {
    await goToBlogListNewestFirst(page, siteId);
    if (await findPostOnBlogList(page, title, siteId)) {
      await clickPostInBlogList(page, title);
      return { ok: true, mode: "list-late-recovery" };
    }
  }
  return createResult;
}

async function createBlogDraft(page, draft, siteId, creds = null, options = {}) {
  const { publishLive = false } = options;
  setBotJobPhase(4, `Creating post: ${draft.title.slice(0, 60)}`);
  logStep(`Creating MailerLite post: ${draft.title.slice(0, 80)}`);
  await dismissOverlays(page);
  await openBlogList(page, siteId, creds);

  const createResult = await ensureMailerLitePostShell(page, draft.title, siteId);
  if (!createResult.ok) {
    await captureDebug(page, "create-title-stuck");
    const err = new Error(
      `MailerLite did not create the post (${createResult.reason || "unknown"} at ${createResult.url || page.url()}).`,
    );
    err.status = 500;
    throw err;
  }
  logStep(`Post shell ready (${createResult.mode || "ok"}) at ${page.url()}`);
  await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);

  const onContentSetup = isMailerLiteContentUrl(page.url());

  const excerptArea = page
    .locator(
      'textarea[name*="excerpt" i], textarea[placeholder*="excerpt" i], label:has-text("Excerpt") + textarea, textarea:visible',
    )
    .first();
  if (await excerptArea.isVisible({ timeout: 5000 }).catch(() => false)) {
    await typeIntoInput(page, excerptArea, draft.excerpt || draft.title.slice(0, 160));
    await page.waitForTimeout(800);
  }

  if (!page.url().includes("/posts/") && !onContentSetup) {
    await clickPostInBlogList(page, draft.title);
    logStep(`After opening post from list: ${page.url()}`);
  }

  await tryOpenPostEditorByUrl(page, siteId);

  setBotJobPhase(5, "Opening MailerLite content editor");
  logStep("Opening MailerLite content editor");
  const openedEditor = await openBlogContentEditor(page, draft.title);
  if (!openedEditor) {
    await captureDebug(page, "save-edit-missing");
    const buttons = await page
      .evaluate(() =>
        [...document.querySelectorAll("button, a")]
          .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
          .filter((t) => t && t.length < 80)
          .slice(0, 12),
      )
      .catch(() => []);
    const err = new Error(
      `Could not open MailerLite content editor at ${page.url()}. ` +
        `Buttons seen: ${buttons.join(" | ") || "none"}. ` +
        "Check uploads/blog20-bot-debug/.",
    );
    err.status = 500;
    throw err;
  }
  await page.waitForTimeout(3000);

  setBotJobPhase(6, "Filling blog content in editor");
  const html = String(draft.content || "").trim();
  let filled = false;
  try {
    filled = await fillMailerLiteBody(page, html, draft.title);
  } catch (err) {
    logStep(`Body fill error: ${err.message}`);
    await captureDebug(page, "body-fill-error");
  }
  if (!filled) {
    logStep(
      "Could not auto-fill body in MailerLite editor — will still save title-only draft",
    );
    await captureDebug(page, "body-fill-skipped");
  }

  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(2000);

  setBotJobPhase(
    7,
    publishLive
      ? "Publishing post live on MailerLite"
      : "Saving post as draft in MailerLite",
  );
  logStep(
    publishLive
      ? "Publishing post live in MailerLite editor"
      : "Saving post as draft in MailerLite editor",
  );
  const saved = await saveMailerLiteContent(page, { publishLive });
  if (!saved) {
    await captureDebug(page, publishLive ? "publish-live-missing" : "save-draft-missing");
    if (filled) {
      logStep(
        publishLive
          ? "Publish button not found — content was filled; check MailerLite manually"
          : "Save as draft button not found — content was filled; post may already be auto-saved in MailerLite",
      );
    } else {
      const err = new Error(
        publishLive
          ? "Could not find Publish / Save and publish in MailerLite editor. Check uploads/blog20-bot-debug/."
          : "Could not find Save as draft in MailerLite editor. Check uploads/blog20-bot-debug/.",
      );
      err.status = 500;
      throw err;
    }
  }

  await page.waitForTimeout(4000);

  const settings = await settingsModel.getSettings();
  const blogBase =
    settings.client_blog_url ||
    `https://dashboard.mailerlite.com/sites/${siteId}/blog`;
  const contentUrl = isMailerLiteContentUrl(page.url()) ? page.url() : null;

  await openBlogList(page, siteId, creds);
  const foundOnList = await findPostOnBlogList(page, draft.title, siteId);
  if (!foundOnList) {
    await captureDebug(page, "post-not-on-list-warning");
    logStep(
      `Post saved but "${draft.title.slice(0, 60)}" not visible on blog list yet — check Drafts in MailerLite`,
    );
  }

  await captureDebug(page, "push-ok");

  return {
    ok: true,
    title: draft.title,
    slug: draft.slug,
    mailerlite_dashboard_url: contentUrl || blogBase,
    published: publishLive,
    note: publishLive
      ? foundOnList
        ? `"${draft.title}" published live on the MailerLite website.`
        : `"${draft.title}" publish was clicked — verify it is live in MailerLite Posts.`
      : foundOnList
        ? `Draft "${draft.title}" created on MailerLite. It may show as unpublished/draft in Posts.`
        : `Draft "${draft.title}" saved in MailerLite editor. Open Posts → Drafts if it is not on the list yet.`,
  };
}

export async function testMailerLiteBotLogin() {
  return withBotLock(async () =>
    withBotTimeout(async () => {
      const creds = await getBotCredentials();
      const { context, page } = await launchBotContext();
      try {
        context.setDefaultTimeout(60000);
        await ensureMailerLiteSession(page, creds);
        if (!page.url().includes("/blog")) {
          await openBlogList(page, creds.siteId);
        }
        await captureDebug(page, "bot-test-ok");
        await persistLoginBackup(context);
        await settingsModel.clearMailerLiteSessionAlert();
        return {
          ok: true,
          message: "Bot logged in and opened MailerLite blog list.",
          url: page.url(),
        };
      } finally {
        await context.close().catch(() => {});
      }
    }, "login test"),
  );
}

export async function pushDraftToMailerLite(draftId, options = {}) {
  const publishLive = Boolean(options.publishLive);
  return withBotLock(async () =>
    withBotTimeout(async () => {
      logStep(
        `Push started for draft #${draftId}${publishLive ? " (publish live)" : " (save as draft)"}`,
      );
      const draft = await draftsModel.getDraftById(draftId);
      if (!draft) {
        const err = new Error(`Draft ${draftId} not found`);
        err.status = 404;
        throw err;
      }

      const settings = await settingsModel.getSettings();
      if (!settings.mailerlite_bot_enabled) {
        const err = new Error(
          "MailerLite browser bot is disabled. Enable it in Blog-2.0 → MailerLite.",
        );
        err.status = 400;
        throw err;
      }

      startBotJob(draft);

      const creds = await getBotCredentials();
      ensureDirs();

      await draftsModel.updateDraftPushStatus(draftId, {
        mailerlite_push_status: "processing",
        mailerlite_push_error: null,
        mailerlite_push_step: "Starting MailerLite push",
      });

      const { context, page } = await launchBotContext();

      try {
        context.setDefaultTimeout(60000);
        setBotJobPhase(2, "Ensuring MailerLite session");
        logStep("Ensuring MailerLite session");
        await ensureMailerLiteSession(page, creds);
        if (!page.url().includes("/blog")) {
          setBotJobPhase(3, "Opening MailerLite blog list");
          logStep("Opening MailerLite blog list");
          await openBlogList(page, creds.siteId);
        }
        const result = await createBlogDraft(page, draft, creds.siteId, creds, {
          publishLive,
        });
        logStep(
          `Push completed for draft #${draftId}${publishLive ? " (published)" : ""}`,
        );
        await persistLoginBackup(context);
        await settingsModel.clearMailerLiteSessionAlert();

        finishBotJob({ ok: true });

        await draftsModel.updateDraftPushStatus(draftId, {
          mailerlite_push_status: "pushed",
          mailerlite_pushed_at: new Date(),
          mailerlite_push_error: null,
          mailerlite_push_step: "Push completed",
        });

        if (publishLive) {
          // Fire-and-forget: never block / fail the site publish on newsletter issues.
          void maybeSendNewsletterAfterLivePublish(draftId).catch((err) => {
            console.error(
              `[blog-2.0] newsletter hook failed for draft #${draftId}:`,
              err?.message || err,
            );
          });
        }

        return { draftId, ...result };
      } catch (err) {
        finishBotJob({ ok: false, error: err.message });
        await settingsModel.setBotWaitingOtp(false).catch(() => {});
        if (err?.status === 401 && err?.sessionStatus !== "awaiting_otp") {
          await markMailerLiteSessionNeeded(page, err).catch(() => {});
        }
        await draftsModel.updateDraftPushStatus(draftId, {
          mailerlite_push_status: "failed",
          mailerlite_push_error: err.message,
          mailerlite_push_step: err.message,
        });
        throw err;
      } finally {
        await settingsModel.setBotWaitingOtp(false).catch(() => {});
        await context.close().catch(() => {});
      }
    }, `push draft ${draftId}`),
  );
}

const SETUP_STEPS = [
  { id: 1, key: "started", label: "Script started — opening MailerLite" },
  { id: 2, key: "login", label: "Login page — enter your MailerLite email & password" },
  { id: 3, key: "accounts", label: "Accounts portal — completing sign-in" },
  { id: 4, key: "dashboard", label: "Dashboard reached" },
  { id: 5, key: "blog", label: "Blog section opened (Tech2globe site)" },
  { id: 6, key: "ready", label: 'Blog posts page ready — "Create a post" visible' },
  { id: 7, key: "saved", label: "Session saved successfully" },
];

function logSetupStep(step, extra = "") {
  const suffix = extra ? ` — ${extra}` : "";
  console.log(`[blog-2.0-setup] Step ${step.id}/7: ${step.label}${suffix}`);
}

async function hasVisibleLoginForm(page) {
  return page
    .locator('input[type="password"], input[data-test-id="password-input"]')
    .first()
    .isVisible({ timeout: 800 })
    .catch(() => false);
}

async function isMailerLiteVerificationPage(page) {
  const url = page.url();
  if (/\/verify-email|\/verify\b|\/mfa|two-factor/i.test(url)) return true;
  if (
    await page
      .locator('text=Login verification')
      .first()
      .isVisible({ timeout: 400 })
      .catch(() => false)
  ) {
    return true;
  }
  return page
    .locator('button:has-text("Send email code")')
    .first()
    .isVisible({ timeout: 400 })
    .catch(() => false);
}

async function detectSetupStep(page, siteId) {
  const url = page.url();
  if (await isMailerLite404Page(page)) return "lost";
  if (url.includes("/login")) return "login";
  if (await isMailerLiteVerificationPage(page)) return "verify";
  if (url.includes("accounts.mailerlite.com")) {
    if (await hasVisibleLoginForm(page)) return "login";
    return "accounts";
  }
  if (url.includes("dashboard.mailerlite.com") && url.includes("/blog")) {
    const hasCreate = await findCreatePostButton(page, { timeout: 1500, click: false });
    if (hasCreate) return "ready";
    return "blog";
  }
  if (url.includes("dashboard.mailerlite.com")) return "dashboard";
  return null;
}

async function autoOpenBlogFromAccounts(page, siteId) {
  if (await isMailerLite404Page(page)) return;
  logStep("Auto-opening blog URL (accounts portal does not redirect automatically)");
  for (const blogUrl of buildBlogUrls(siteId)) {
    await gotoPage(page, blogUrl, "auto-open blog");
    if (!(await isMailerLite404Page(page))) return;
    logStep(`Blog URL 404: ${blogUrl}`);
  }
  await tryOpenDashboardFromAccounts(page).catch(() => {});
}

/**
 * Watch the browser while the user logs in manually. Logs each milestone once.
 * Resolves when blog posts page is ready (Create a post visible).
 */
export async function watchMailerLiteSetupProgress(page, siteId, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const seen = new Set(["started"]);
  logSetupStep(SETUP_STEPS[0], page.url());

  let lastHintAt = 0;
  let lastAutoNavAt = 0;
  let lastScreenshotAt = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = page.url();
    const current = await detectSetupStep(page, siteId);
    const onVerification = current === "verify";
    const onLost = current === "lost";

    // Stuck on accounts after login — MailerLite often does not auto-redirect
    if (
      url.includes("accounts.mailerlite.com") &&
      !(await hasVisibleLoginForm(page)) &&
      !onVerification &&
      !onLost &&
      Date.now() - lastAutoNavAt > 8000
    ) {
      lastAutoNavAt = Date.now();
      await autoOpenBlogFromAccounts(page, siteId);
    }

    if (current && !seen.has(current)) {
      seen.add(current);
      const step = SETUP_STEPS.find((s) => s.key === current);
      if (step) logSetupStep(step, page.url());
      if (current === "login") {
        console.log(
          "[blog-2.0-setup] Login form visible — enter email & password in THIS browser window.",
        );
      }
      if (current === "verify") {
        console.log(
          "[blog-2.0-setup] Email OTP required — click Send email code, check inbox/spam, enter code.\n" +
            "[blog-2.0-setup] Script will NOT redirect while you are on this page.",
        );
      }
      if (current === "lost") {
        console.log(
          `[blog-2.0-setup] 404 — site ID ${siteId} not found in this MailerLite account.\n` +
            "[blog-2.0-setup] Click Back to Dashboard → Sites → open the CLIENT website → Blog.\n" +
            "[blog-2.0-setup] When you see Create a post, the script will continue (no auto-redirect).",
        );
      }
      if (current === "ready") return { ok: true, steps: [...seen] };
    } else if (Date.now() - lastHintAt > 30000 && !seen.has("ready")) {
      lastHintAt = Date.now();
      const onLogin = await hasVisibleLoginForm(page);
      if (onLogin) {
        console.log(
          "[blog-2.0-setup] Still on LOGIN page — enter credentials in THIS browser window.",
        );
      } else if (onVerification) {
        console.log(
          "[blog-2.0-setup] Still on email verification — finish OTP here (check spam folder).",
        );
      } else if (onLost) {
        console.log(
          "[blog-2.0-setup] Still on 404 — navigate manually: Sites → your website → Blog.",
        );
      } else {
        console.log(
          `[blog-2.0-setup] Still waiting… ${page.url()} — auto-opening blog URL…`,
        );
        await autoOpenBlogFromAccounts(page, siteId);
      }
    }

    if (Date.now() - lastScreenshotAt > 60000) {
      lastScreenshotAt = Date.now();
      const shot = await captureDebug(page, "setup-progress");
      if (shot?.screenshot) {
        console.log(`[blog-2.0-setup] Debug screenshot: ${shot.screenshot}`);
      }
    }

    await page.waitForTimeout(1200);
  }

  const err = new Error(
    "Timed out waiting for MailerLite blog page. Open Sites → Tech2globe → Blog → Posts, then re-run save-session.",
  );
  err.status = 408;
  throw err;
}

/**
 * Manual session save (xvfb-run). Tracks each step while you log in, then auto-saves.
 */
export async function interactiveSaveMailerLiteSession({ waitForUser, autoWatch = true } = {}) {
  let siteId = process.env.BLOG20_SITE_ID || "196949098888169226";
  try {
    const settings = await settingsModel.getSettingsWithSecrets();
    siteId = settings.mailerlite_site_id || siteId;
  } catch {
    logStep(`Using default site ID ${siteId} (DB settings unavailable)`);
  }
  ensureDirs();

  const canHeaded = process.platform === "win32" || Boolean(process.env.DISPLAY);
  if (!canHeaded) {
    const err = new Error(
      "No display available. On server run: npm run blog20:save-session (auto xvfb) " +
        "OR run on Windows PC and copy storage/blog-2.0/browser-profile to server.",
    );
    err.status = 500;
    throw err;
  }

  const session = await launchSaveSessionContext();
  const { context, page } = session;

  try {
    console.log("\n[blog-2.0-setup] Follow along in the browser. Steps will print below:\n");
    console.log(`[blog-2.0-setup] Browser profile: ${PROFILE_DIR}`);
    console.log(`[blog-2.0-setup] Configured site ID: ${siteId}\n`);
    if (process.platform === "win32") {
      console.log(
        "[blog-2.0-setup] Opening real Google Chrome (no --no-sandbox / automation flags).\n" +
          "[blog-2.0-setup] Close any Chrome window from a previous save-session attempt first.\n" +
          "[blog-2.0-setup] If Cloudflare still fails: click Troubleshoot, refresh, or try another network.\n",
      );
    }

    if (process.platform === "linux" && Boolean(process.env.DISPLAY)) {
      console.log(
        "╔══════════════════════════════════════════════════════════════════╗\n" +
          "║  SSH + xvfb: the browser is INVISIBLE — not on your PC screen!   ║\n" +
          "║  Logging into MailerLite on your laptop does NOT help.           ║\n" +
          "║                                                                  ║\n" +
          "║  EASIER: run save-session on your Windows PC instead:            ║\n" +
          "║    cd t2g_backend && npm run blog20:save-session                 ║\n" +
          "║  Then copy folder to server:                                     ║\n" +
          "║    storage/blog-2.0/browser-profile                              ║\n" +
          "╚══════════════════════════════════════════════════════════════════╝\n",
      );
    } else {
      console.log("[blog-2.0-setup] A browser window should open on this PC — log in there.\n");
    }

    await gotoPage(page, "https://dashboard.mailerlite.com/dashboard", "MailerLite dashboard");

    console.log(
      "[blog-2.0-setup] After login: Sites → open the website → Blog → wait for Create a post.\n" +
        "[blog-2.0-setup] If you see 404, the site ID is wrong — use the site that has the blog.\n" +
        "[blog-2.0-setup] Do NOT press Ctrl+C until Step 6/7 auto-save.\n",
    );

    if (autoWatch) {
      await watchMailerLiteSetupProgress(page, siteId);
    } else if (typeof waitForUser === "function") {
      await waitForUser("\nWhen you see Create a post, press Enter…\n");
    }

    logStep("Verifying blog access before saving login");
    const alreadyReady = await findCreatePostButton(page, { timeout: 4000, click: false });
    if (!alreadyReady) {
      await openBlogList(page, siteId);
    }
    await persistLoginBackup(context);
    logSetupStep(SETUP_STEPS[6], PROFILE_DIR);
    logStep(`Login saved to browser profile: ${PROFILE_DIR}`);
    return { ok: true, profileDir: PROFILE_DIR, sessionFile: SESSION_FILE, url: page.url() };
  } finally {
    await session.close().catch(() => {});
  }
}

export function isMailerLiteBotBusy() {
  return botBusy;
}

/**
 * DB flags can outlive the in-memory bot (manual SQL, pm2 restart, kill -9).
 * Clears ghost OTP UI and orphaned draft "processing" rows when nothing is running.
 */
async function reconcileIdleBotWithDatabase() {
  if (botBusy || currentBotJob) return;

  const settings = await settingsModel.getSettings();
  const ghostOtp =
    settings.mailerlite_bot_waiting_otp ||
    settings.mailerlite_session_status === "awaiting_otp";

  if (ghostOtp) {
    await settingsModel.clearBotOtpState().catch(() => {});
    if (settings.mailerlite_session_status === "awaiting_otp") {
      await settingsModel.clearMailerLiteSessionAlert().catch(() => {});
    }
  }

  await draftsModel.failOrphanedProcessingDrafts().catch(() => {});
}

export async function getMailerLiteBotStatus() {
  await reconcileIdleBotWithDatabase();
  const settings = await settingsModel.getSettings();
  const job = getBotJobSnapshot();
  const settingsWaitingOtp = Boolean(settings.mailerlite_bot_waiting_otp);
  const waiting_otp = botBusy && settingsWaitingOtp;
  let session_status = settings.mailerlite_session_status || "ok";
  let session_message = settings.mailerlite_session_message || "";
  if (!botBusy && session_status === "awaiting_otp") {
    session_status = "ok";
    session_message = "";
  }
  return {
    ok: true,
    bot_busy: botBusy,
    waiting_otp,
    session_status,
    session_message,
    login_email_hint: settings.mailerlite_login_email_hint || null,
    runtime_version: BOT_RUNTIME_VERSION,
    job,
    phases: PUSH_PHASES.map((p) => p.label),
  };
}

/** Admin cancel when bot is stuck on OTP or ghost "already running". */
export async function forceResetMailerLiteBot() {
  const job = getBotJobSnapshot();
  const draftId = job?.draft_id;

  if (currentBotJob) {
    finishBotJob({ ok: false, error: "Cancelled by admin" });
  }
  botBusy = false;
  currentBotJob = null;

  const orphaned = await draftsModel.failOrphanedProcessingDrafts(
    "Push cancelled — start again and enter OTP from the bot login email when prompted.",
  );

  if (draftId && orphaned === 0) {
    await draftsModel.updateDraftPushStatus(draftId, {
      mailerlite_push_status: "failed",
      mailerlite_push_error:
        "Push cancelled — enter MailerLite OTP from the bot login email and push again.",
      mailerlite_push_step: "Cancelled",
    });
  }

  await settingsModel.clearBotOtpState().catch(() => {});
  await settingsModel.clearMailerLiteSessionAlert().catch(() => {});

  logStep("Bot state force-reset by admin");
  return {
    ok: true,
    message:
      "Bot stopped and draft unlocked. Use Retry push when ready (OTP only appears while the bot is running).",
    draft_id: draftId || null,
    drafts_cleared: orphaned,
  };
}

export async function submitMailerLiteBotOtp(code) {
  const settings = await settingsModel.getSettings();
  const canAccept =
    botBusy ||
    settings.mailerlite_bot_waiting_otp ||
    settings.mailerlite_session_status === "awaiting_otp";
  if (!canAccept) {
    const err = new Error(
      "No MailerLite bot job is waiting for OTP. Start a push first, then submit the code when prompted.",
    );
    err.status = 409;
    throw err;
  }
  const normalized = await settingsModel.submitMailerLiteOtpCode(code);
  logStep(`OTP code queued from admin (${normalized.length} digits)`);
  return {
    ok: true,
    message: "OTP submitted. The bot will enter it automatically within a few seconds.",
  };
}

export const BOT_RUNTIME_VERSION = "2026-09-30-c";

/**
 * FUTURE — see docs/BLOG-2.0-FUTURE.md
 * - Newsletter via MailerLite API + Monday scheduler
 */
