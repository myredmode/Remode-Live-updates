#!/usr/bin/env node
/**
 * REDMODE 7-Template WhatsApp Automation — End-to-End Verification Suite
 *
 * Tests all 7 approved Meta Utility templates against the real `server.ts` backend
 * with local mock Meta Graph API + Delhivery servers:
 *  1. redmode_cod_confirmation (6 body params + 2 quick-reply buttons)
 *  2. redmode_prepaid_payment (5 body params, 0 buttons)
 *  3. redmode_order_confirmed (2 body params, WhatsApp YES & Admin manual confirm)
 *  4. redmode_cancel_reason (2 body params, 0 button components sent; save order on edit request, cancel on reason)
 *  5. redmode_order_cancelled (2 body params, WhatsApp / Website / Admin cancel, stock restored once)
 *  6. redmode_order_shipped (5 body params + 1 Dynamic URL button with AWB, only on genuine Delhivery pickup/transit)
 *  7. redmode_order_delivered (4 body params, on verified Delhivery Delivered scan)
 */

import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';
import { spawn } from 'child_process';

const ROOT_DIR = process.cwd();
const BACKEND_PORT = 3997;
const MOCK_UPSTREAM_PORT = 3998;

const VERIFY_TOKEN = 'redmode_wa_verify_2026';
const META_APP_SECRET = 'test_meta_app_secret_templates_2026';
const TEST_META_TOKEN = 'EAATEST_TEMPLATES_7_ACTIVE_TOKEN_99999';
const TEST_ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const TEST_SHIPPING_SECRET = 'test_shipping_wh_templates_2026';
let sharedAdminHeaders = { 'Content-Type': 'application/json' };

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'redmode-wa-7tpl-'));
const backendDataDir = path.join(tempRoot, 'backend-data');
fs.mkdirSync(backendDataDir, { recursive: true });

const mockState = {
  metaMessagesSent: [],
  delhiveryCreateCount: 0,
  delhiveryCreatedOrders: [],
};

function createMockUpstreamServer() {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url || '/', `http://127.0.0.1:${MOCK_UPSTREAM_PORT}`);

      if (req.method === 'POST' && /^\/v21\.0\/[^/]+\/messages$/.test(url.pathname)) {
        const parsed = JSON.parse(rawBody || '{}');
        const wamid = `wamid.TPL7_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        mockState.metaMessagesSent.push({
          wamid,
          timestamp: new Date().toISOString(),
          payload: parsed,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            messaging_product: 'whatsapp',
            contacts: [{ input: parsed.to, wa_id: parsed.to }],
            messages: [{ id: wamid }],
          })
        );
      }

      if (req.method === 'GET' && url.pathname.startsWith('/c/api/pin-codes/json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            delivery_codes: [
              { postal_code: { pin: 250002, city: 'Meerut', state_code: 'UP', cod: 'Y', pre_paid: 'Y' } },
            ],
          })
        );
      }

      if (req.method === 'POST' && url.pathname === '/api/cmu/create.json') {
        mockState.delhiveryCreateCount += 1;
        const waybill = `14528999${String(100000 + mockState.delhiveryCreateCount).slice(-6)}`;
        let orderRef = 'UNKNOWN';
        try {
          const params = new URLSearchParams(rawBody);
          const dataJson = JSON.parse(params.get('data') || '{}');
          orderRef = dataJson?.shipments?.[0]?.order || 'UNKNOWN';
        } catch {}
        mockState.delhiveryCreatedOrders.push({ orderRef, waybill });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            success: true,
            rmk: 'Shipment created successfully',
            packages: [{ status: 'Success', waybill, refnum: orderRef, sort_code: 'UP/MRT/01', remarks: ['Manifested'] }],
          })
        );
      }

      if (req.method === 'GET' && url.pathname === '/api/p/packing_slip') {
        const wbns = url.searchParams.get('wbns') || '14528999100001';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            packages: [
              {
                wbn: wbns,
                oid: 'TEST',
                sort_code: 'UP/MRT/01',
                destination: 'Meerut',
                pin: '250002',
                pt: 'COD',
                cod: 1299,
                name: 'Rohan Verma',
                address: '42 Civil Lines, Meerut',
              },
            ],
          })
        );
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unhandled mock route ${req.method} ${url.pathname}` }));
    });
  });
}

function seedBackendData() {
  // Uses default template config (no legacy redmode_order_confirmation override!)
  const integrations = {
    whatsappIntegrationDeleted: false,
    whatsappAppSecret: META_APP_SECRET,
    whatsappSettings: {
      enabled: true,
      provider: 'meta_cloud_api',
      phoneNumber: '+917302797464',
      phoneNumberId: '1019090087965187',
      wabaId: '954586127319428',
      accessToken: TEST_META_TOKEN,
      webhookVerifyToken: VERIFY_TOKEN,
      apiEndpoint: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}/v21.0`,
      orderConfirmationEnabled: true,
      orderDispatchTrackingEnabled: true,
      deliveredReviewEnabled: true,
      reminder23hEnabled: true,
      confirmCodOrders: true,
      confirmPrepaidOrders: true,
      respectSendingWindow: false,
      templateLanguageCode: 'en',
    },
    delhiverySettings: {
      enabled: true,
      apiToken: 'DELHIVERY_TEST_TOKEN_7TPL',
      clientName: 'Redmode',
      warehouseName: 'REDMODE B2C',
      pickupPincode: '250002',
      pickupAddress: 'Shop 12, RedMode Studio, Meerut',
      pickupPhone: '7302797464',
      environment: 'production',
    },
    activeShippingChannelId: 'delhivery',
    shippingChannels: [
      {
        id: 'delhivery',
        provider: 'delhivery',
        name: 'Delhivery Logistics',
        enabled: true,
        apiKey: 'DELHIVERY_TEST_TOKEN_7TPL',
        clientId: 'Redmode',
        warehouseName: 'REDMODE B2C',
        environment: 'production',
      },
    ],
  };

  const products = [
    {
      id: 'prod-polo-1',
      name: 'RedMode Classic Polo T-Shirt',
      sku: 'RM-POLO-L-01',
      price: 1299,
      inStock: true,
      salesCount: 3,
      stockBySize: { S: 5, M: 5, L: 10, XL: 4 },
      colorOptions: [{ name: 'Black', hex: '#111111', stockBySize: { S: 5, M: 5, L: 10, XL: 4 } }],
    },
  ];

  fs.writeFileSync(path.join(backendDataDir, 'integrations-config.json'), JSON.stringify(integrations, null, 2));
  fs.writeFileSync(path.join(backendDataDir, 'products.json'), JSON.stringify(products, null, 2));
  fs.writeFileSync(path.join(backendDataDir, 'orders.json'), JSON.stringify([], null, 2));
}

async function waitForHttp(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function signMetaBody(rawJsonString) {
  const digest = crypto.createHmac('sha256', META_APP_SECRET).update(rawJsonString, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

async function postDirectMetaWebhook(messages) {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '954586127319428',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '917302797464', phone_number_id: '1019090087965187' },
              messages,
            },
          },
        ],
      },
    ],
  };
  const raw = JSON.stringify(payload);
  const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': signMetaBody(raw),
    },
    body: raw,
  });
  return { status: res.status, json: await res.json() };
}

function makeOrder(id, overrides = {}) {
  return {
    id,
    createdAt: new Date().toISOString(),
    paymentMode: 'COD',
    paymentStatus: 'Pending',
    orderStatus: 'NEW',
    total: 1299,
    subtotal: 1299,
    discount: 0,
    gst: 0,
    deliveryCharge: 0,
    customer: {
      name: 'Rohan Verma',
      phone: '9876500001',
      mobile: '9876500001',
      address: '42 Civil Lines',
      city: 'Meerut',
      state: 'Uttar Pradesh',
      pincode: '250002',
    },
    items: [
      {
        productId: 'prod-polo-1',
        name: 'RedMode Classic Polo T-Shirt',
        size: 'L',
        color: 'Black',
        quantity: 1,
        price: 1299,
      },
    ],
    _syntheticWhatsappFixture: true,
    ...overrides,
  };
}

async function getOrder(id) {
  const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, { headers: sharedAdminHeaders });
  const data = await res.json();
  return (data.orders || []).find((o) => o.id === id);
}

async function getStockL() {
  const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/products`);
  const data = await res.json();
  const prod = (data.products || []).find((p) => p.id === 'prod-polo-1');
  return prod?.stockBySize?.L;
}

let mockServer;
let backendProc;

async function cleanup() {
  try {
    if (backendProc && !backendProc.killed) backendProc.kill('SIGTERM');
  } catch {}
  try {
    if (mockServer) await new Promise((r) => mockServer.close(() => r()));
  } catch {}
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
}

async function main() {
  seedBackendData();
  mockServer = createMockUpstreamServer();
  await new Promise((resolve) => mockServer.listen(MOCK_UPSTREAM_PORT, '127.0.0.1', resolve));

  backendProc = spawn(path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx'), ['server.ts'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(BACKEND_PORT),
      HOST: '127.0.0.1',
      REDMODE_DATA_DIR: backendDataDir,
      ALLOW_LOCAL_TEST_ENDPOINTS: 'true',
      ADMIN_MASTER_PASSWORD: TEST_ADMIN_PASSWORD,
      DELHIVERY_WEBHOOK_SECRET: TEST_SHIPPING_SECRET,
      WHATSAPP_TEST_API_ENDPOINT: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}/v21.0`,
      DELHIVERY_TEST_BASE_URL: `http://127.0.0.1:${MOCK_UPSTREAM_PORT}`,
      WHATSAPP_APP_SECRET: META_APP_SECRET,
      WHATSAPP_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await waitForHttp(`http://127.0.0.1:${BACKEND_PORT}/api/settings/public`);

  const loginRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'myredmode@gmail.com',
      password: TEST_ADMIN_PASSWORD,
    }),
  });
  const loginJson = await loginRes.json();
  assert.equal(loginJson.success, true, 'Admin login must succeed');
  const adminHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${loginJson.token}`,
  };
  sharedAdminHeaders = adminHeaders;

  let passed = 0;
  const step = async (idx, name, fn) => {
    const info = await fn();
    passed++;
    console.log(`PASS [${String(idx).padStart(2, '0')}/10] ${name}${info ? ` — ${info}` : ''}`);
  };

  // 1. COD Order -> redmode_cod_confirmation (6 params + 2 quick-reply buttons)
  const codId = 'RM-TPL7-COD-01';
  await step(1, 'COD order triggers redmode_cod_confirmation (6 vars + 2 buttons)', async () => {
    const beforeCount = mockState.metaMessagesSent.length;
    const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: makeOrder(codId) }),
    });
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(mockState.metaMessagesSent.length, beforeCount + 1);
    const msg = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(msg.type, 'template');
    assert.equal(msg.template.name, 'redmode_cod_confirmation');
    const bodyComp = msg.template.components.find((c) => c.type === 'body');
    const btnComps = msg.template.components.filter((c) => c.type === 'button');
    assert.equal(bodyComp.parameters.length, 6);
    assert.equal(bodyComp.parameters[0].text, 'Rohan Verma');
    assert.equal(bodyComp.parameters[1].text, codId);
    assert.equal(bodyComp.parameters[3].text, 'COD');
    assert.equal(btnComps.length, 2);
    assert.equal(btnComps[0].parameters[0].payload, `CONFIRM_ORDER::${codId}`);
    assert.equal(btnComps[1].parameters[0].payload, `CANCEL_ORDER::${codId}`);
    return `${msg.template.name} (6 vars, YES/Cancel)`;
  });

  // 2. Prepaid Order -> redmode_prepaid_payment (5 params, 0 buttons)
  const prepaidId = 'RM-TPL7-PRE-01';
  await step(2, 'Prepaid order triggers redmode_prepaid_payment (5 vars, 0 buttons)', async () => {
    const beforeCount = mockState.metaMessagesSent.length;
    const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: makeOrder(prepaidId, {
          paymentMode: 'Prepaid',
          paymentStatus: 'Paid',
          razorpayPaymentId: 'pay_RZP_99887766',
          customer: {
            name: 'Priya Singh',
            phone: '9876500002',
            mobile: '9876500002',
            address: '18 Saket',
            city: 'New Delhi',
            state: 'Delhi',
            pincode: '110017',
          },
        }),
      }),
    });
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(mockState.metaMessagesSent.length, beforeCount + 1);
    const msg = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(msg.type, 'template');
    assert.equal(msg.template.name, 'redmode_prepaid_payment');
    const bodyComp = msg.template.components.find((c) => c.type === 'body');
    const btnComps = msg.template.components.filter((c) => c.type === 'button');
    assert.equal(bodyComp.parameters.length, 5);
    assert.equal(bodyComp.parameters[0].text, 'Priya Singh');
    assert.equal(bodyComp.parameters[1].text, prepaidId);
    assert.equal(bodyComp.parameters[3].text, 'pay_RZP_99887766');
    assert.match(bodyComp.parameters[4].text, /Razorpay/i);
    assert.equal(btnComps.length, 0);
    return `${msg.template.name} (5 vars, ref pay_RZP_99887766)`;
  });

  // 3. WhatsApp YES on COD -> Confirmed + AWB (stays Confirmed) + redmode_order_confirmed (2 vars)
  let codAwb = '';
  await step(3, 'WhatsApp YES confirms COD order & sends redmode_order_confirmed (2 vars, once)', async () => {
    const beforeCount = mockState.metaMessagesSent.length;
    const wh = await postDirectMetaWebhook([
      {
        from: '919876500001',
        id: 'wamid.in.yes.cod01',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: `CONFIRM_ORDER::${codId}`, text: 'YES' },
      },
    ]);
    assert.equal(wh.status, 200);
    const ord = await getOrder(codId);
    assert.equal(ord.orderStatus, 'Confirmed');
    assert.equal(ord.customerConfirmed, true);
    assert.ok(ord.awb_number && ord.awb_number.length >= 8, 'Real Delhivery AWB must be generated');
    codAwb = ord.awb_number;

    const sentSince = mockState.metaMessagesSent.slice(beforeCount);
    assert.equal(sentSince.length, 1);
    const msg = sentSince[0].payload;
    assert.equal(msg.type, 'template');
    assert.equal(msg.template.name, 'redmode_order_confirmed');
    const bodyComp = msg.template.components.find((c) => c.type === 'body');
    assert.equal(bodyComp.parameters.length, 2);
    assert.equal(bodyComp.parameters[0].text, 'Rohan Verma');
    assert.match(bodyComp.parameters[1].text, /RedMode Classic Polo T-Shirt/);

    // Duplicate YES with different wamid must NOT resend redmode_order_confirmed
    await postDirectMetaWebhook([
      {
        from: '919876500001',
        id: 'wamid.in.yes.cod01.dup',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: `CONFIRM_ORDER::${codId}`, text: 'YES' },
      },
    ]);
    assert.equal(mockState.metaMessagesSent.length, beforeCount + 1, 'No duplicate confirmed template');
    return `AWB ${codAwb}, redmode_order_confirmed (2 vars)`;
  });

  // 4. Admin Manual Confirm on Prepaid -> redmode_order_confirmed (2 vars, once)
  await step(4, 'Admin manual confirm sends redmode_order_confirmed (2 vars, once)', async () => {
    const beforeCount = mockState.metaMessagesSent.length;
    const res = await fetch(
      `http://127.0.0.1:${BACKEND_PORT}/api/admin/orders/${encodeURIComponent(prepaidId)}/confirm-manual`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ note: 'Verified prepaid payment & address', adminConfirmedCustomerContact: true }),
      }
    );
    const data = await res.json();
    assert.equal(data.success, true);
    const sentSince = mockState.metaMessagesSent.slice(beforeCount);
    assert.equal(sentSince.length, 1);
    const msg = sentSince[0].payload;
    assert.equal(msg.template.name, 'redmode_order_confirmed');
    assert.equal(msg.template.components[0].parameters.length, 2);
    assert.equal(msg.template.components[0].parameters[0].text, 'Priya Singh');
    return `${msg.template.name} sent on manual confirm`;
  });

  // 5. Cancel -> redmode_cancel_reason (2 vars, 0 button components) -> Change size or color -> Order SAVED + free 24h reply
  const editOrderId = 'RM-TPL7-EDIT-01';
  await step(5, 'Cancel -> redmode_cancel_reason -> Change size or color saves order + sends free 24h reply', async () => {
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: makeOrder(editOrderId, {
          customer: {
            name: 'Kabir Mehta',
            phone: '9876500003',
            mobile: '9876500003',
            address: '10 MG Road',
            city: 'Pune',
            state: 'Maharashtra',
            pincode: '411001',
          },
        }),
      }),
    });

    const beforeCancelClick = mockState.metaMessagesSent.length;
    await postDirectMetaWebhook([
      {
        from: '919876500003',
        id: 'wamid.in.cancel.edit01',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: `CANCEL_ORDER::${editOrderId}`, text: 'Cancel' },
      },
    ]);

    // Order must NOT be cancelled yet; redmode_cancel_reason must be sent with 2 body params and 0 button components
    let ord = await getOrder(editOrderId);
    assert.equal(ord.orderStatus, 'NEW', 'Order must stay Upcoming while awaiting cancel reason');
    assert.ok(ord.whatsappCancelReasonRequestedAt, 'whatsappCancelReasonRequestedAt must be set');
    assert.equal(mockState.metaMessagesSent.length, beforeCancelClick + 1);
    const reasonPrompt = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(reasonPrompt.type, 'template');
    assert.equal(reasonPrompt.template.name, 'redmode_cancel_reason');
    assert.equal(reasonPrompt.template.components.length, 1, 'No button components sent so Meta renders template quick replies');
    assert.equal(reasonPrompt.template.components[0].parameters.length, 2);
    assert.equal(reasonPrompt.template.components[0].parameters[0].text, 'Kabir Mehta');
    assert.equal(reasonPrompt.template.components[0].parameters[1].text, editOrderId);

    // Customer taps "Change size or color" (static template button, no orderId in payload)
    const beforeEditTap = mockState.metaMessagesSent.length;
    await postDirectMetaWebhook([
      {
        from: '919876500003',
        id: 'wamid.in.edit.size01',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: 'Change size or color', text: 'Change size or color' },
      },
    ]);

    ord = await getOrder(editOrderId);
    assert.equal(ord.orderStatus, 'NEW', 'Order MUST remain saved in Upcoming');
    assert.equal(ord.needsManualFollowUp, true, 'Order flagged for team manual follow-up');
    assert.equal(mockState.metaMessagesSent.length, beforeEditTap + 1);
    const supportReply = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(supportReply.type, 'text', 'Must send FREE 24h session text reply');
    assert.match(supportReply.text.body, /NOT been cancelled/i);
    assert.match(supportReply.text.body, /size or color/i);
    return 'order saved in Upcoming + free 24h reply sent';
  });

  // 6. Cancel -> redmode_cancel_reason -> Ordered by mistake -> Cancelled + stock restored once + redmode_order_cancelled (2 vars)
  const cancelOrderId = 'RM-TPL7-CXL-01';
  await step(6, 'Cancel -> redmode_cancel_reason -> Ordered by mistake cancels + restores stock + sends redmode_order_cancelled', async () => {
    const stockBefore = await getStockL();
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: makeOrder(cancelOrderId, {
          customer: {
            name: 'Ananya Rao',
            phone: '9876500004',
            mobile: '9876500004',
            address: '22 Indiranagar',
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560038',
          },
        }),
      }),
    });

    await postDirectMetaWebhook([
      {
        from: '919876500004',
        id: 'wamid.in.cancel.cxl01',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: `CANCEL_ORDER::${cancelOrderId}`, text: 'Cancel' },
      },
    ]);
    assert.equal((await getOrder(cancelOrderId)).orderStatus, 'NEW');

    const beforeReasonTap = mockState.metaMessagesSent.length;
    await postDirectMetaWebhook([
      {
        from: '919876500004',
        id: 'wamid.in.reason.cxl01',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'button',
        button: { payload: 'Ordered by mistake', text: 'Ordered by mistake' },
      },
    ]);

    const ord = await getOrder(cancelOrderId);
    assert.equal(ord.orderStatus, 'Cancelled');
    assert.equal(ord.inventoryRestored, true);
    assert.equal(await getStockL(), stockBefore + 1, 'Stock restored atomically once');
    assert.equal(mockState.metaMessagesSent.length, beforeReasonTap + 1);
    const cxlMsg = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(cxlMsg.type, 'template');
    assert.equal(cxlMsg.template.name, 'redmode_order_cancelled');
    assert.equal(cxlMsg.template.components[0].parameters.length, 2);
    assert.equal(cxlMsg.template.components[0].parameters[0].text, 'Ananya Rao');
    assert.equal(cxlMsg.template.components[0].parameters[1].text, cancelOrderId);
    return `Cancelled + stock ${stockBefore}→${stockBefore + 1} + redmode_order_cancelled`;
  });

  // 7. Website Customer Cancel (POST /api/orders) & Admin Manual Cancel -> redmode_order_cancelled (zero duplicates)
  await step(7, 'Website cancel (POST /api/orders) & Admin cancel both send redmode_order_cancelled once', async () => {
    const webCxlId = 'RM-TPL7-WEBCXL-01';
    const createdRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: makeOrder(webCxlId, {
          customer: {
            name: 'Vikram Joshi',
            phone: '9876500005',
            mobile: '9876500005',
            address: '5 Park Street',
            city: 'Kolkata',
            state: 'West Bengal',
            pincode: '700016',
          },
        }),
      }),
    });
    const createdOrder = (await createdRes.json()).order;

    const beforeWebCxl = mockState.metaMessagesSent.length;
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/customer/orders/${encodeURIComponent(webCxlId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9876500005', pincode: '700016', reason: 'Cancelled via website' }),
    });
    assert.equal(mockState.metaMessagesSent.length, beforeWebCxl + 1);
    assert.equal(mockState.metaMessagesSent.at(-1).payload.template.name, 'redmode_order_cancelled');

    // Repeat website cancel POST must NOT resend
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/customer/orders/${encodeURIComponent(webCxlId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9876500005', pincode: '700016', reason: 'Cancelled via website' }),
    });
    assert.equal(mockState.metaMessagesSent.length, beforeWebCxl + 1);

    // Admin cancel on editOrderId
    const beforeAdminCxl = mockState.metaMessagesSent.length;
    const admCxlRes = await fetch(
      `http://127.0.0.1:${BACKEND_PORT}/api/admin/orders/${encodeURIComponent(editOrderId)}/cancel`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Customer requested cancellation on call' }),
      }
    );
    assert.equal((await admCxlRes.json()).success, true);
    assert.equal(mockState.metaMessagesSent.length, beforeAdminCxl + 1);
    assert.equal(mockState.metaMessagesSent.at(-1).payload.template.name, 'redmode_order_cancelled');
    return 'Website + Admin cancel verified (0 duplicates)';
  });

  // 8. Delhivery In Transit Webhook -> redmode_order_shipped (5 vars + Dynamic AWB URL button, zero duplicates)
  await step(8, 'Delhivery In Transit webhook sends redmode_order_shipped (5 vars + Dynamic AWB URL button)', async () => {
    // First download Delhivery label -> moves Confirmed -> RTD (strictly required before transit)
    const confirmedCod = await getOrder(codId);
    const lblRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/delhivery/download-label`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ order: confirmedCod, awb: codAwb }),
    });
    assert.equal(lblRes.ok, true, 'Delhivery label download must succeed');
    const lblText = await lblRes.text();
    assert.ok(lblText.includes(codAwb), 'Label HTML must contain AWB');

    // Persist explicit manual label download completion -> RTD (must NOT prematurely send redmode_order_shipped!)
    const beforeRtdCount = mockState.metaMessagesSent.length;
    const rtdIso = new Date().toISOString();
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/orders`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        order: { ...confirmedCod, orderStatus: 'RTD', labelDownloaded: true, labelDownloadedAt: rtdIso, rtdAt: rtdIso },
      }),
    });
    assert.equal((await getOrder(codId)).orderStatus, 'RTD');
    assert.equal(mockState.metaMessagesSent.length, beforeRtdCount, 'RTD must NOT send redmode_order_shipped before courier pickup');

    const beforeTransit = mockState.metaMessagesSent.length;
    const whRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/shipping/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': TEST_SHIPPING_SECRET },
      body: JSON.stringify({
        Shipment: {
          AWB: codAwb,
          Status: { Status: 'In Transit', StatusCode: 'UD', StatusLocation: 'Meerut Hub' },
        },
      }),
    });
    const whJson = await whRes.json();
    assert.equal(whJson.transitionedToStatus, 'In Transit');
    assert.equal(mockState.metaMessagesSent.length, beforeTransit + 1);
    const shipMsg = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(shipMsg.type, 'template');
    assert.equal(shipMsg.template.name, 'redmode_order_shipped');
    const bodyComp = shipMsg.template.components.find((c) => c.type === 'body');
    const urlBtn = shipMsg.template.components.find((c) => c.type === 'button');
    assert.equal(bodyComp.parameters.length, 5);
    assert.equal(bodyComp.parameters[0].text, 'Rohan Verma');
    assert.equal(bodyComp.parameters[1].text, codId);
    assert.equal(bodyComp.parameters[2].text, 'Delhivery');
    assert.equal(bodyComp.parameters[3].text, codAwb);
    assert.equal(urlBtn.sub_type, 'url');
    assert.equal(urlBtn.index, '0');
    assert.equal(urlBtn.parameters[0].text, codAwb);

    // Second In Transit webhook must NOT resend redmode_order_shipped
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/shipping/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': TEST_SHIPPING_SECRET },
      body: JSON.stringify({
        Shipment: {
          AWB: codAwb,
          Status: { Status: 'In Transit', StatusCode: 'UD', StatusLocation: 'Delhi Hub' },
        },
      }),
    });
    assert.equal(mockState.metaMessagesSent.length, beforeTransit + 1, 'No duplicate shipped template');
    return `${shipMsg.template.name} (AWB ${codAwb}, Dynamic URL button)`;
  });

  // 9. Delhivery Delivered Webhook -> redmode_order_delivered (4 vars, zero duplicates)
  await step(9, 'Delhivery Delivered webhook sends redmode_order_delivered (4 vars, once)', async () => {
    const beforeDel = mockState.metaMessagesSent.length;
    const whRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/shipping/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': TEST_SHIPPING_SECRET },
      body: JSON.stringify({
        Shipment: {
          AWB: codAwb,
          Status: { Status: 'Delivered', StatusCode: 'DL', StatusLocation: 'Meerut' },
        },
      }),
    });
    const whJson = await whRes.json();
    assert.equal(whJson.transitionedToStatus, 'Delivered');
    assert.equal(mockState.metaMessagesSent.length, beforeDel + 1);
    const delMsg = mockState.metaMessagesSent.at(-1).payload;
    assert.equal(delMsg.type, 'template');
    assert.equal(delMsg.template.name, 'redmode_order_delivered');
    const bodyComp = delMsg.template.components.find((c) => c.type === 'body');
    assert.equal(bodyComp.parameters.length, 4);
    assert.equal(bodyComp.parameters[0].text, 'Rohan Verma');
    assert.equal(bodyComp.parameters[1].text, codId);
    assert.match(bodyComp.parameters[2].text, /RedMode Classic Polo T-Shirt/);
    assert.ok(bodyComp.parameters[3].text.length >= 6, 'IST delivery date formatted');

    // Duplicate Delivered scan must NOT resend
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/shipping/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': TEST_SHIPPING_SECRET },
      body: JSON.stringify({
        Shipment: {
          AWB: codAwb,
          Status: { Status: 'Delivered', StatusCode: 'DL', StatusLocation: 'Meerut' },
        },
      }),
    });
    assert.equal(mockState.metaMessagesSent.length, beforeDel + 1, 'No duplicate delivered template');
    return `${delMsg.template.name} (4 vars, date "${bodyComp.parameters[3].text}")`;
  });

  // 10. Verify ZERO excluded templates were ever sent
  await step(10, 'Verify excluded templates (out_for_delivery, ndr, rto, welcome_offer) were never sent', async () => {
    const sentTemplateNames = mockState.metaMessagesSent
      .filter((m) => m.payload?.type === 'template')
      .map((m) => m.payload.template.name);
    const forbidden = ['redmode_out_for_delivery', 'redmode_ndr_update', 'redmode_rto_update', 'redmode_welcome_offer'];
    for (const name of forbidden) {
      assert.equal(sentTemplateNames.includes(name), false, `Forbidden template ${name} must not be sent`);
    }
    const expectedAll7 = [
      'redmode_cod_confirmation',
      'redmode_prepaid_payment',
      'redmode_order_confirmed',
      'redmode_cancel_reason',
      'redmode_order_cancelled',
      'redmode_order_shipped',
      'redmode_order_delivered',
    ];
    for (const name of expectedAll7) {
      assert.equal(sentTemplateNames.includes(name), true, `Expected active template ${name} to be sent`);
    }
    return `all 7 active templates verified (${sentTemplateNames.length} total template sends)`;
  });

  console.log(`\nALL ${passed}/10 7-TEMPLATE WORKFLOW TESTS PASSED!`);
}

main()
  .catch((err) => {
    console.error('\nTEST FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
  });
