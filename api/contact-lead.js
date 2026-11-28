'use strict';

/**
 * POST /api/contact-lead
 *
 * Creates a Zoho CRM Lead from the main-site contact form.
 * Node 18+ (built-in fetch), no dependencies.
 *
 * Env: ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN
 *
 * Never log personal data (name, email, phone, company, message),
 * tokens or request bodies. Only Zoho codes, HTTP status and Lead ids.
 */

const TOKEN_URL = 'https://accounts.zoho.in/oauth/v2/token';
const LEADS_URL = 'https://www.zohoapis.in/crm/v2/Leads';
const SITE_URL = 'https://www.zyvextech.co';
const FETCH_TIMEOUT_MS = 5000;
const TOKEN_SAFETY_MARGIN_S = 300;
const LOG = '[contact-lead]';

// slug -> exact Zoho Lead_Type picklist label. Never accept a label from the browser.
const SERVICE_MAP = Object.freeze({
  'business-technology-consulting': 'Business & Technology Consulting',
  'shopify-ecommerce-development': 'Shopify Ecommerce Development',
  'performance-marketing': 'Performance Marketing',
  'seo': 'SEO',
  'conversion-rate-optimization': 'Conversion Rate Optimization',
  'marketing-automation-funnels': 'Marketing Automation & Funnels',
  'branding-website-development': 'Branding & Website Development',
  'mobile-app-development': 'Mobile App Development',
  'custom-software-development': 'Custom Software Development',
  'b2b-lead-generation-systems': 'B2B Lead Generation Systems',
});

const ALLOWED_ORIGINS = new Set([
  'https://www.zyvextech.co',
  'https://zyvextech.co',
  'https://zyvextech-nu.vercel.app',
]);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function send(res, status, body, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const k of Object.keys(extraHeaders)) res.setHeader(k, extraHeaders[k]);
  }
  res.end(JSON.stringify(body));
}

function header(req, name) {
  const v = req.headers ? req.headers[name] : undefined;
  if (Array.isArray(v)) return v[0];
  return typeof v === 'string' ? v : undefined;
}

function isAllowedOrigin(origin) {
  let u;
  try {
    u = new URL(origin);
  } catch (_) {
    return false;
  }
  // Reject anything that is not a bare origin (paths, credentials, etc.).
  if (u.origin !== origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  // This project's Vercel preview / branch URLs only.
  if (/^https:\/\/zyvextech-[a-z0-9-]+\.vercel\.app$/.test(origin)) return true;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
  return false;
}

// Single-line fields: remove every C0/C1 control char, collapse whitespace runs, trim.
function cleanLine(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Multi-line field (message): keep \n and \t, drop other control chars, normalise newlines.
function cleanMultiline(v) {
  if (typeof v !== 'string') return '';
  return v
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .trim();
}

// Cut to max UTF-16 units without leaving a dangling high surrogate.
function truncate(s, max) {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)*\.[^\s@.]{2,}$/;
const PHONE_CHARS_RE = /^\+?[0-9\s().\-]+$/;

function parseBody(req) {
  let body;
  try {
    // On Vercel, req.body is a getter that throws on malformed JSON.
    body = req.body;
  } catch (_) {
    return { error: true };
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (_) {
      return { error: true };
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: true };
  return { value: body };
}

function validate(body) {
  const bad = [];

  const name = cleanLine(body.name);
  // Zoho limits: Last_Name 80, First_Name 40.
  if (name.length < 1 || name.length > 80) bad.push('name');

  const company = cleanLine(body.company);
  if (company.length < 1 || company.length > 200) bad.push('company');

  const email = cleanLine(body.email);
  if (!email || email.length > 100 || !EMAIL_RE.test(email)) bad.push('email');

  const phoneRaw = cleanLine(body.phone);
  const digits = phoneRaw.replace(/\D/g, '');
  const phone = '+' + digits;
  if (
    !phoneRaw ||
    phoneRaw.length > 30 ||
    !PHONE_CHARS_RE.test(phoneRaw) ||
    digits.length < 8 ||
    digits.length > 16
  ) {
    bad.push('phone');
  }

  const service = cleanLine(body.service);
  if (!service || !hasOwn(SERVICE_MAP, service)) bad.push('service');

  const message = cleanMultiline(body.message);
  if (message.length < 1 || message.length > 5000) bad.push('message');

  // Optional; silently ignored when invalid.
  const pageRaw = cleanLine(body.page);
  const page = /^\/\S*$/.test(pageRaw) && pageRaw.length <= 200 ? pageRaw : '';

  return { bad, data: { name, company, email, phone, service, message, page } };
}

function splitName(name) {
  const parts = name.split(' ').filter(Boolean);
  // One word, or a first word too long for First_Name (max 40): whole name as Last_Name.
  if (parts.length <= 1 || parts[0].length > 40) return { First_Name: undefined, Last_Name: name };
  return { First_Name: parts[0], Last_Name: parts.slice(1).join(' ') };
}

function clientIp(req) {
  const xff = header(req, 'x-forwarded-for');
  let ip = xff ? xff.split(',')[0] : header(req, 'x-real-ip');
  ip = cleanLine(ip);
  return ip ? truncate(ip, 255) : undefined;
}

function buildRecord(d, req) {
  const ua = cleanLine(header(req, 'user-agent'));
  const record = {
    ...splitName(d.name),
    Company: d.company,
    Email: d.email,
    Mobile: d.phone,
    Lead_Source: 'Organic Website',
    Lead_Status: 'Not Contacted',
    Lead_Type: SERVICE_MAP[d.service],
    Description: d.message + '\n\nSubmitted from: ' + SITE_URL + d.page,
    Client_IP: clientIp(req),
    User_Agent: ua ? truncate(ua, 255) : undefined,
  };
  for (const k of Object.keys(record)) {
    if (record[k] === undefined) delete record[k];
  }
  return record;
}

/* ------------------------------------------------------------------ */
/* Zoho                                                                */
/* ------------------------------------------------------------------ */

let tokenCache = null; // { token, expiresAt }
let tokenInflight = null;

function resetTokenCache() {
  tokenCache = null;
  tokenInflight = null;
}

async function readJson(resp) {
  try {
    return await resp.json();
  } catch (_) {
    return null;
  }
}

async function fetchNewToken(cfg) {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: cfg.refreshToken,
  });
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const json = await readJson(resp);
  // Zoho can answer 200 with {"error":"..."} instead of a token.
  if (!resp.ok || !json || typeof json.access_token !== 'string' || !json.access_token) {
    const code = json && typeof json.error === 'string' ? json.error : 'no_access_token';
    console.error(`${LOG} token refresh failed: http=${resp.status} code=${code}`);
    throw new Error('token_failed');
  }
  const ttl = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600;
  tokenCache = {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(0, ttl - TOKEN_SAFETY_MARGIN_S) * 1000,
  };
  return tokenCache.token;
}

async function getToken(cfg) {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  if (!tokenInflight) {
    tokenInflight = fetchNewToken(cfg).finally(() => {
      tokenInflight = null;
    });
  }
  return tokenInflight;
}

async function postLead(token, record) {
  const resp = await fetch(LEADS_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Zoho-oauthtoken ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data: [record] }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return { resp, json: await readJson(resp) };
}

async function createLead(cfg, record) {
  let token = await getToken(cfg);
  let { resp, json } = await postLead(token, record);

  if (resp.status === 401 && json && json.code === 'INVALID_TOKEN') {
    console.error(`${LOG} CRM returned INVALID_TOKEN, refreshing once`);
    tokenCache = null;
    token = await getToken(cfg);
    ({ resp, json } = await postLead(token, record));
  }

  const row = json && Array.isArray(json.data) ? json.data[0] : undefined;
  if (resp.ok && row && row.status === 'success') {
    const id = row.details && row.details.id ? String(row.details.id) : 'unknown';
    console.info(`${LOG} lead created: id=${id}`);
    return true;
  }

  const code = (row && row.code) || (json && json.code) || 'unknown';
  const field = row && row.details && row.details.api_name ? ` field=${row.details.api_name}` : '';
  console.error(`${LOG} lead create failed: http=${resp.status} code=${code}${field}`);
  return false;
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

async function handler(req, res) {
  if (req.method !== 'POST') {
    return send(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' });
  }

  const origin = header(req, 'origin');
  if (origin !== undefined && !isAllowedOrigin(origin)) {
    return send(res, 403, { ok: false, error: 'forbidden' });
  }

  const parsed = parseBody(req);
  if (parsed.error) return send(res, 400, { ok: false, error: 'invalid_json' });
  const body = parsed.value;

  // Honeypot: pretend success, never touch Zoho.
  if (typeof body.hp === 'string' && body.hp.length > 0) {
    return send(res, 200, { ok: true });
  }

  const { bad, data } = validate(body);
  if (bad.length) return send(res, 400, { ok: false, error: 'validation', fields: bad });

  const cfg = {
    clientId: process.env.ZOHO_CLIENT_ID,
    clientSecret: process.env.ZOHO_CLIENT_SECRET,
    refreshToken: process.env.ZOHO_REFRESH_TOKEN,
  };
  const missing = Object.entries({
    ZOHO_CLIENT_ID: cfg.clientId,
    ZOHO_CLIENT_SECRET: cfg.clientSecret,
    ZOHO_REFRESH_TOKEN: cfg.refreshToken,
  })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    console.error(`${LOG} not configured, missing env: ${missing.join(', ')}`);
    return send(res, 500, { ok: false, error: 'not_configured' });
  }

  try {
    const ok = await createLead(cfg, buildRecord(data, req));
    if (ok) return send(res, 200, { ok: true });
  } catch (err) {
    const kind = err && err.message === 'token_failed' ? 'token_failed' : (err && err.name) || 'error';
    if (kind !== 'token_failed') console.error(`${LOG} CRM request error: ${kind}`);
  }
  return send(res, 502, { ok: false, error: 'crm_failed' });
}

module.exports = handler;
module.exports.SERVICE_MAP = SERVICE_MAP;
module.exports._resetTokenCache = resetTokenCache;
