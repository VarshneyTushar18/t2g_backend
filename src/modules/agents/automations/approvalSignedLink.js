import crypto from "crypto";
import jwt from "jsonwebtoken";

/** JWT header for HS256 tokens we issue — email clients often lowercase the whole URL and break JWT. */
const JWT_HEADER_B64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
const JWT_HEADER_B64_LOWER = JWT_HEADER_B64.toLowerCase();

export function normalizeApprovalToken(raw) {
  let t = String(raw || "").trim();
  if (!t) return "";
  try {
    t = decodeURIComponent(t);
  } catch {
    /* keep */
  }
  t = t.replace(/\s+/g, "");
  const parts = t.split(".");
  if (parts.length === 3 && parts[0] === JWT_HEADER_B64_LOWER) {
    parts[0] = JWT_HEADER_B64;
    t = parts.join(".");
  }
  return t;
}

export function approvalLinkHmac(secret, approvalId, action, expiryUnix) {
  return crypto
    .createHmac("sha256", String(secret))
    .update(`${approvalId}|${action}|${expiryUnix}`, "utf8")
    .digest("hex");
}

/**
 * Email-safe approval URL (hex signature — survives lowercasing).
 * @param {string} goUrlBase e.g. https://example.com/api/blog-2.0/approvals/go
 */
export function buildSignedApprovalGoUrl(goUrlBase, approvalId, action, expiresAt, secret) {
  const e = Math.floor(new Date(expiresAt).getTime() / 1000);
  const s = approvalLinkHmac(secret, approvalId, action, e);
  const params = new URLSearchParams({
    aid: String(approvalId),
    act: String(action),
    e: String(e),
    s,
  });
  return `${goUrlBase}?${params.toString()}`;
}

/**
 * @returns {{ aid: string, act: string } | null}
 */
export function verifySignedApprovalQuery(query, secret) {
  const aid = query?.aid;
  const act = query?.act;
  const e = query?.e;
  const s = query?.s;
  if (!aid || !act || !e || !s) return null;

  const exp = Number(e);
  if (!Number.isFinite(exp)) {
    const err = new Error("Invalid approval link");
    err.status = 400;
    throw err;
  }
  if (exp < Math.floor(Date.now() / 1000)) {
    const err = new Error("This approval link has expired.");
    err.status = 400;
    err.code = "EXPIRED";
    throw err;
  }

  const expected = approvalLinkHmac(secret, aid, act, exp);
  const got = Buffer.from(String(s).trim().toLowerCase(), "utf8");
  const want = Buffer.from(expected, "utf8");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    const err = new Error("Invalid approval link");
    err.status = 400;
    throw err;
  }

  return { aid: String(aid), act: String(act) };
}

export function verifyJwtApprovalToken(token, secret, expectedTyp) {
  const normalized = normalizeApprovalToken(token);
  let payload;
  try {
    payload = jwt.verify(normalized, secret);
  } catch (err) {
    if (err?.name === "TokenExpiredError") {
      const e = new Error("This approval link has expired.");
      e.status = 400;
      e.code = "EXPIRED";
      throw e;
    }
    const e = new Error("Invalid approval token");
    e.status = 400;
    throw e;
  }
  if (payload?.typ !== expectedTyp || !payload?.aid || !payload?.act) {
    const e = new Error("Invalid approval token");
    e.status = 400;
    throw e;
  }
  return { aid: String(payload.aid), act: String(payload.act) };
}

/** Prefer signed query (email-safe); fall back to legacy JWT ?token= */
export function resolveApprovalPayload({ query, token, secret, expectedTyp }) {
  try {
    const signed = verifySignedApprovalQuery(
      {
        aid: query?.aid,
        act: query?.act,
        e: query?.e,
        s: query?.s,
      },
      secret,
    );
    if (signed) return signed;
  } catch (err) {
    if (err.code === "EXPIRED") throw err;
    /* try JWT next */
  }

  if (token) {
    return verifyJwtApprovalToken(token, secret, expectedTyp);
  }

  return null;
}