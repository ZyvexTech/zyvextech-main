'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../api/contact-lead.js');

/* ------------------------------------------------------------------ */
/* Harness: fake req/res, mocked global fetch, captured console        */
/* ------------------------------------------------------------------ */

const ENV = {
  ZOHO_CLIENT_ID: 'test-client-id',
  ZOHO_CLIENT_SECRET: 'test-client-secret',
  ZOHO_REFRESH_TOKEN: 'test-refresh-token',
};

const realFetch = global.fetch;
const realConsole = { error: console.error, info: console.info, log: console.log, warn: console.warn };
let logs = [];
let calls = [];
let fetchImpl = null;

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const TOKEN_OK = () => jsonResponse(200, { access_token: 'access-1', expires_in: 3600, token_type: 'Bearer' });
const LEAD_OK = () =>
  jsonResponse(201, { data: [{ code: 'SUCCESS', status: 'success', details: { id: '5550001' }, message: 'record added' }] });

// Default Zoho mock: token OK, lead OK.
function defaultZoho(url) {
  if (url.startsWith('https://accounts.zoho.in/')) return TOKEN_OK();
  if (url.startsWith('https://www.zohoapis.in/')) return LEAD_OK();
  throw new Error('unexpected fetch to ' + url);
}

test.beforeEach(() => {
  handler._resetTokenCache();
  Object.assign(process.env, ENV);
  calls = [];
  logs = [];
  fetchImpl = defaultZoho;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return fetchImpl(String(url), opts, calls.length);
  };
  for (const k of Object.keys(realConsole)) console[k] = (...a) => logs.push(a.join(' '));
});

test.afterEach(() => {
  global.fetch = realFetch;
  Object.assign(console, realConsole);
  for (const k of Object.keys(ENV)) delete process.env[k];
});

function makeReq({ method = 'POST', body, headers = {} } = {}) {
  return {
    method,
    headers: { 'user-agent': 'TestAgent/1.0', 'x-forwarded-for': '203.0.113.7, 10.0.0.1', ...headers },
    body,
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      this.body = chunk === undefined ? undefined : JSON.parse(chunk);
    },
  };
  return res;
}

function validBody(overrides = {}) {
  return {
    name: 'Asha Mary Joseph',
    company: 'Acme Retail Pvt Ltd',
    email: 'asha@example.com',
    phone: '+91 98765-43210',
    service: 'performance-marketing',
    message: 'We want to scale our Meta ads.\nBudget is flexible.',
    page: '/contact/performance-marketing',
    hp: '',
    ...overrides,
  };
}

async function call(reqOpts) {
  const res = makeRes();
  await handler(makeReq(reqOpts), res);
  return res;
}

function leadCalls() {
  return calls.filter((c) => c.url === 'https://www.zohoapis.in/crm/v2/Leads');
}
function tokenCalls() {
  return calls.filter((c) => c.url === 'https://accounts.zoho.in/oauth/v2/token');
}
function sentRecord(i = 0) {
  return JSON.parse(leadCalls()[i].opts.body).data[0];
}

/* ------------------------------------------------------------------ */
/* Method / origin / body                                              */
/* ------------------------------------------------------------------ */

test('GET → 405 with Allow: POST', async () => {
  const res = await call({ method: 'GET' });
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'POST');
  assert.equal(calls.length, 0);
});

test('foreign Origin → 403', async () => {
  for (const origin of [
    'https://evil.example',
    'http://zyvextech.co',
    'null',
    'https://zyvextech.co.evil.com',
    'https://vercel.app.evil.com',
    'https://evil.vercel.app',
    'https://zyvextech-nu.vercel.app.evil.com',
    'https://notzyvextech-x.vercel.app',
    'https://zyvextech-.evil.vercel.app',
    'http://zyvextech-git-master-abc.vercel.app',
    'https://zyvextech-git-master-abc.vercel.app/path',
  ]) {
    const res = await call({ body: validBody(), headers: { origin } });
    assert.equal(res.statusCode, 403, origin);
  }
  assert.equal(calls.length, 0);
});

test('allowed Origins pass the origin check', async () => {
  for (const origin of [
    'https://www.zyvextech.co',
    'https://zyvextech.co',
    'https://zyvextech-nu.vercel.app',
    'https://zyvextech-git-feature-abc.vercel.app',
    'https://zyvextech-git-master-abc.vercel.app',
    'http://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
  ]) {
    handler._resetTokenCache();
    const res = await call({ body: validBody(), headers: { origin } });
    assert.equal(res.statusCode, 200, origin);
  }
});

test('no Origin header is allowed', async () => {
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 200);
});

test('invalid JSON string body → 400 invalid_json', async () => {
  const res = await call({ body: '{"name": "x",' });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { ok: false, error: 'invalid_json' });
});

test('req.body getter that throws (Vercel malformed JSON) → 400 invalid_json', async () => {
  const req = makeReq();
  Object.defineProperty(req, 'body', {
    get() {
      throw new Error('Invalid JSON');
    },
  });
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'invalid_json');
});

test('array / missing body → 400 invalid_json', async () => {
  assert.equal((await call({ body: [] })).body.error, 'invalid_json');
  assert.equal((await call({ body: undefined })).body.error, 'invalid_json');
});

test('JSON string body is parsed', async () => {
  const res = await call({ body: JSON.stringify(validBody()) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true });
});

/* ------------------------------------------------------------------ */
/* Honeypot                                                            */
/* ------------------------------------------------------------------ */

test('honeypot filled → 200 and fetch never called', async () => {
  const res = await call({ body: validBody({ hp: 'http://spam.example' }) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(calls.length, 0);
});

test('honeypot filled with otherwise invalid fields → still 200, no fetch', async () => {
  const res = await call({ body: { hp: 'x' } });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const INVALID_CASES = {
  name: [undefined, '', '   ', 'x'.repeat(81), 'Asha ' + 'y'.repeat(76), 42],
  company: [undefined, '', 'c'.repeat(201)],
  email: [undefined, '', 'not-an-email', 'a@b', 'a b@c.com', 'x'.repeat(95) + '@ab.com'],
  phone: [undefined, '', '1234567', '+1 2345 6789 0123 4567', 'call me maybe', '+91 98765 43210 ext 5', '1-2-3-4-5-6-7-8-9-0-1-2-3-4-5-6'],
  service: [undefined, '', 'Performance Marketing', 'unknown-service', '__proto__', 'constructor', 'hasOwnProperty', 'toString'],
  message: [undefined, '', '  \n ', 'm'.repeat(5001)],
};

for (const [field, values] of Object.entries(INVALID_CASES)) {
  test(`invalid ${field} → 400 listing "${field}"`, async () => {
    for (const v of values) {
      const body = validBody();
      if (v === undefined) delete body[field];
      else body[field] = v;
      const res = await call({ body });
      assert.equal(res.statusCode, 400, `${field}=${JSON.stringify(v)}`);
      assert.equal(res.body.error, 'validation');
      assert.deepEqual(res.body.fields, [field], `${field}=${JSON.stringify(v)}`);
    }
    assert.equal(calls.length, 0);
  });
}

test('all required fields missing → 400 listing all of them', async () => {
  const res = await call({ body: {} });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body.fields, ['name', 'company', 'email', 'phone', 'service', 'message']);
});

test('unknown service slug and "__proto__" → 400 service', async () => {
  for (const service of ['not-a-service', '__proto__']) {
    const res = await call({ body: validBody({ service }) });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.fields, ['service']);
  }
});

test('invalid page is ignored, not rejected', async () => {
  for (const page of ['https://evil.example/x', 'contact', '/' + 'p'.repeat(200), '/has space', 123]) {
    handler._resetTokenCache();
    calls = [];
    const res = await call({ body: validBody({ page }) });
    assert.equal(res.statusCode, 200, String(page));
    assert.ok(sentRecord().Description.endsWith('\n\nSubmitted from: https://www.zyvextech.co'), String(page));
  }
});

/* ------------------------------------------------------------------ */
/* Happy path                                                          */
/* ------------------------------------------------------------------ */

test('valid request: token call then Leads call with correct record', async () => {
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://accounts.zoho.in/oauth/v2/token');
  assert.equal(calls[0].opts.method, 'POST');
  const form = new URLSearchParams(calls[0].opts.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), ENV.ZOHO_REFRESH_TOKEN);
  assert.equal(form.get('client_id'), ENV.ZOHO_CLIENT_ID);
  assert.equal(form.get('client_secret'), ENV.ZOHO_CLIENT_SECRET);

  assert.equal(calls[1].url, 'https://www.zohoapis.in/crm/v2/Leads');
  assert.equal(calls[1].opts.method, 'POST');
  assert.equal(calls[1].opts.headers.Authorization, 'Zoho-oauthtoken access-1');

  const payload = JSON.parse(calls[1].opts.body);
  assert.equal(payload.data.length, 1);
  const r = payload.data[0];

  assert.equal(r.First_Name, 'Asha');
  assert.equal(r.Last_Name, 'Mary Joseph');
  assert.equal(r.Company, 'Acme Retail Pvt Ltd');
  assert.equal(r.Email, 'asha@example.com');
  assert.equal(r.Mobile, '+919876543210');
  assert.equal(r.Lead_Source, 'Organic Website');
  assert.equal(r.Lead_Status, 'Not Contacted');
  assert.equal(r.Lead_Type, 'Performance Marketing');
  assert.equal(
    r.Description,
    'We want to scale our Meta ads.\nBudget is flexible.\n\nSubmitted from: https://www.zyvextech.co/contact/performance-marketing',
  );
  assert.equal(r.Client_IP, '203.0.113.7');
  assert.equal(r.User_Agent, 'TestAgent/1.0');

  // Forbidden keys
  for (const k of Object.keys(r)) assert.ok(!k.startsWith('Meta_'), `unexpected key ${k}`);
  for (const k of ['Budget', 'Timeline', 'Owner', 'hp', 'page', 'service']) assert.ok(!(k in r), `unexpected key ${k}`);
  for (const v of Object.values(r)) assert.notEqual(v, undefined);
});

test('Lead_Type maps from slug for several services', async () => {
  const cases = {
    seo: 'SEO',
    'shopify-ecommerce-development': 'Shopify Ecommerce Development',
    'marketing-automation-funnels': 'Marketing Automation & Funnels',
    'b2b-lead-generation-systems': 'B2B Lead Generation Systems',
  };
  let i = 0;
  for (const [slug, label] of Object.entries(cases)) {
    const res = await call({ body: validBody({ service: slug }) });
    assert.equal(res.statusCode, 200);
    assert.equal(sentRecord(i++).Lead_Type, label);
  }
});

test('single-word name → Last_Name only', async () => {
  await call({ body: validBody({ name: '  Madonna  ' }) });
  const r = sentRecord();
  assert.equal(r.Last_Name, 'Madonna');
  assert.ok(!('First_Name' in r));
});

test('81-char name → 400 listing "name"', async () => {
  const res = await call({ body: validBody({ name: 'n'.repeat(81) }) });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body.fields, ['name']);
  assert.equal(calls.length, 0);
});

test('80-char name → 200, split within Zoho limits', async () => {
  const name = 'f'.repeat(40) + ' ' + 'l'.repeat(39); // 80 chars
  assert.equal(name.length, 80);
  const res = await call({ body: validBody({ name }) });
  assert.equal(res.statusCode, 200);
  const r = sentRecord();
  assert.equal(r.First_Name, 'f'.repeat(40));
  assert.equal(r.Last_Name, 'l'.repeat(39));
});

test('first word of 41+ chars → whole name in Last_Name, no First_Name', async () => {
  const name = 'w'.repeat(41) + ' Smith';
  const res = await call({ body: validBody({ name }) });
  assert.equal(res.statusCode, 200);
  const r = sentRecord();
  assert.equal(r.Last_Name, name);
  assert.ok(!('First_Name' in r));
});

test('phone normalisation and control-char stripping', async () => {
  await call({ body: validBody({ phone: '(044) 2345-6789', name: 'Ravi\u0000 \u0007Kumar', company: 'Co\tName' }) });
  const r = sentRecord();
  assert.equal(r.Mobile, '+04423456789');
  assert.equal(r.First_Name, 'Ravi');
  assert.equal(r.Last_Name, 'Kumar');
  assert.equal(r.Company, 'Co Name');
});

test('x-real-ip used when x-forwarded-for absent; UA cut to 255 without half surrogate', async () => {
  const ua = 'a'.repeat(254) + '😀' + 'tail'; // emoji straddles position 255
  const req = makeReq({ body: validBody(), headers: { 'x-real-ip': '198.51.100.4', 'user-agent': ua } });
  delete req.headers['x-forwarded-for'];
  await handler(req, makeRes());
  const r = sentRecord();
  assert.equal(r.Client_IP, '198.51.100.4');
  assert.equal(r.User_Agent, 'a'.repeat(254));
  assert.ok(r.User_Agent.length <= 255);
});

test('missing IP / UA headers → keys omitted', async () => {
  const req = makeReq({ body: validBody() });
  req.headers = {};
  await handler(req, makeRes());
  const r = sentRecord();
  assert.ok(!('Client_IP' in r));
  assert.ok(!('User_Agent' in r));
});

/* ------------------------------------------------------------------ */
/* Zoho failures                                                       */
/* ------------------------------------------------------------------ */

test('Zoho returns status "error" in data[0] → 502 crm_failed', async () => {
  fetchImpl = (url) =>
    url.includes('accounts.zoho.in')
      ? TOKEN_OK()
      : jsonResponse(202, { data: [{ code: 'INVALID_DATA', status: 'error', details: { api_name: 'Lead_Type' }, message: 'invalid data' }] });
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.body, { ok: false, error: 'crm_failed' });
  assert.ok(logs.some((l) => l.includes('INVALID_DATA') && l.includes('Lead_Type')));
});

test('non-2xx from Leads → 502', async () => {
  fetchImpl = (url) => (url.includes('accounts.zoho.in') ? TOKEN_OK() : jsonResponse(500, { code: 'INTERNAL_ERROR' }));
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 502);
});

test('token endpoint returns error → 502 and Leads never called', async () => {
  fetchImpl = (url) => (url.includes('accounts.zoho.in') ? jsonResponse(200, { error: 'invalid_code' }) : LEAD_OK());
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 502);
  assert.equal(leadCalls().length, 0);
  assert.ok(logs.some((l) => l.includes('invalid_code')));
});

test('network error → 502', async () => {
  fetchImpl = () => {
    throw new TypeError('fetch failed');
  };
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 502);
});

test('401 INVALID_TOKEN → refresh once and retry once', async () => {
  let leadAttempts = 0;
  fetchImpl = (url) => {
    if (url.includes('accounts.zoho.in')) return TOKEN_OK();
    leadAttempts++;
    return leadAttempts === 1 ? jsonResponse(401, { code: 'INVALID_TOKEN', status: 'error' }) : LEAD_OK();
  };
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 200);
  assert.equal(tokenCalls().length, 2);
  assert.equal(leadCalls().length, 2);
});

test('401 INVALID_TOKEN twice → 502 after exactly one retry', async () => {
  fetchImpl = (url) =>
    url.includes('accounts.zoho.in') ? TOKEN_OK() : jsonResponse(401, { code: 'INVALID_TOKEN', status: 'error' });
  const res = await call({ body: validBody() });
  assert.equal(res.statusCode, 502);
  assert.equal(tokenCalls().length, 2);
  assert.equal(leadCalls().length, 2);
});

/* ------------------------------------------------------------------ */
/* Token cache / config                                                */
/* ------------------------------------------------------------------ */

test('token cached across two requests (one token call total)', async () => {
  assert.equal((await call({ body: validBody() })).statusCode, 200);
  assert.equal((await call({ body: validBody({ service: 'seo' }) })).statusCode, 200);
  assert.equal(tokenCalls().length, 1);
  assert.equal(leadCalls().length, 2);
});

test('token refreshed when cached token is within the 300 s margin', async () => {
  fetchImpl = (url) =>
    url.includes('accounts.zoho.in') ? jsonResponse(200, { access_token: 'short', expires_in: 300 }) : LEAD_OK();
  await call({ body: validBody() });
  await call({ body: validBody() });
  assert.equal(tokenCalls().length, 2);
});

test('missing env vars → 500 not_configured, no fetch, no values logged', async () => {
  for (const missing of Object.keys(ENV)) {
    Object.assign(process.env, ENV);
    delete process.env[missing];
    logs = [];
    const res = await call({ body: validBody() });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { ok: false, error: 'not_configured' });
    assert.ok(logs.some((l) => l.includes(missing)));
    for (const v of Object.values(ENV)) assert.ok(!logs.join('\n').includes(v));
  }
  assert.equal(calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* Logging hygiene                                                     */
/* ------------------------------------------------------------------ */

test('logs never contain PII or tokens', async () => {
  await call({ body: validBody() });
  fetchImpl = (url) =>
    url.includes('accounts.zoho.in') ? TOKEN_OK() : jsonResponse(400, { data: [{ code: 'MANDATORY_NOT_FOUND', status: 'error', details: {} }] });
  handler._resetTokenCache();
  await call({ body: validBody() });

  const all = logs.join('\n');
  assert.ok(all.includes('id=5550001'), 'lead id logged on success');
  for (const secret of ['Asha', 'Joseph', 'asha@example.com', '9876543210', 'Acme', 'Meta ads', 'access-1', ...Object.values(ENV)]) {
    assert.ok(!all.includes(secret), `log leaked ${secret}`);
  }
});
