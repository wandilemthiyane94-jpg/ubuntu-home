// Ubuntu Pay <-> Escrow.com, sandbox first.
//
// One Escrow.com transaction per stage. Ubuntu Pay is the broker; the homeowner is the buyer
// and the contractor is the seller. Ubuntu Pay never holds the money: Escrow.com does.
//
// How a stage moves:
//   fund-stage    Ubuntu Pay creates the stage's transaction and agrees to it for both parties
//                 (As-Customer), then the homeowner pays on Escrow.com's payment page.
//   submit-stage  The contractor finishes the stage and sends photos. Ubuntu Pay marks it shipped
//                 for the contractor and received for the homeowner, which starts Escrow.com's
//                 inspection period (48 hours by default).
//   approve       Escrow.com does not let a partner accept for the buyer. The homeowner accepts on
//                 Escrow.com (we give them the link), or does nothing and Escrow.com accepts
//                 automatically when the 48 hours end. This is the site's "no reply in 48 hours
//                 counts as yes".
//   reject-stage  The homeowner rejects in Ubuntu Pay, and Ubuntu Pay rejects for them.
//
// Plain JavaScript on purpose: the Supabase Edge Function imports it, and tests/escrow-core.test.html
// runs it in a browser with a fake Escrow.com and an in-memory database.
//
// Checked against Escrow.com's API docs on 22 Dec 2026. Marked "VERIFY" where the docs were unclear:
// confirm in the sandbox before relying on it.

export const SANDBOX_API = "https://api.escrow-sandbox.com/2017-09-01";
export const SANDBOX_WEB = "https://www.escrow-sandbox.com";
export const LIVE_API = "https://api.escrow.com/2017-09-01";
export const LIVE_WEB = "https://www.escrow.com";

export const money = cents => (Math.round(cents) / 100).toFixed(2);

// ---------- Escrow.com client ----------

export function escrowClient({ base = SANDBOX_API, email, apiKey, fetchImpl = fetch }) {
  const auth = "Basic " + btoa(`${email}:${apiKey}`);
  async function call(method, path, body, asCustomer) {
    const headers = { Authorization: auth, "Content-Type": "application/json", Accept: "application/json" };
    if (asCustomer) headers["As-Customer"] = asCustomer;
    const res = await fetchImpl(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new Error(`Escrow.com ${method} ${path} returned ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  return {
    createTransaction: body => call("POST", "/transaction", body),
    getTransaction: id => call("GET", `/transaction/${id}`),
    // action: agree | ship | receive | reject | cancel. asCustomer: the party's email (needs partner approval).
    act: (id, action, asCustomer, extra = {}) => call("PATCH", `/transaction/${id}`, { action, ...extra }, asCustomer),
    paymentMethods: (id, asCustomer) => call("GET", `/transaction/${id}/payment_methods`, undefined, asCustomer),
  };
}

// ---------- The stage's transaction ----------

export function escrowFees(feePayer, client, provider) {
  if (feePayer === "seller") return [{ type: "escrow", payer_customer: provider, split: "1.0" }];
  if (feePayer === "split") return [
    { type: "escrow", payer_customer: client, split: "0.5" },
    { type: "escrow", payer_customer: provider, split: "0.5" },
  ];
  return [{ type: "escrow", payer_customer: client, split: "1.0" }];
}

export function buildStageTransaction({ job, stage, feeCents = 0, inspectionSeconds = 172800, feePayer = "buyer" }) {
  const client = job.client_email, provider = job.provider_email;
  const items = [{
    type: "general_merchandise", // VERIFY: Escrow.com may prefer another type or category for building work. Ask sales.
    title: `Stage ${stage.n}: ${stage.title}`.slice(0, 200),
    description: `${job.title}. Paid to ${provider} when ${client} approves the stage, or 48 hours after it is sent for approval with no reply.`.slice(0, 500),
    quantity: 1,
    inspection_period: inspectionSeconds,
    shipping_type: "no_shipping",
    schedule: [{ amount: money(stage.amount_cents), payer_customer: client, beneficiary_customer: provider }],
    fees: escrowFees(feePayer, client, provider),
  }];
  if (feeCents > 0) items.push({
    type: "broker_fee",
    title: "Ubuntu Pay fee",
    description: `Ubuntu Pay fee for stage ${stage.n}`,
    quantity: 1,
    schedule: [{ amount: money(feeCents), payer_customer: client, beneficiary_customer: "me" }], // VERIFY payer in sandbox
  });
  return {
    parties: [
      { role: "broker", customer: "me" },
      { role: "buyer", customer: client },
      { role: "seller", customer: provider },
    ],
    currency: "usd",
    description: `${job.title}: stage ${stage.n} of the job, through Ubuntu Pay`.slice(0, 500),
    reference: `ubuntupay-${stage.id}`,
    items,
  };
}

// ---------- Stage status ----------

// Ubuntu Pay's stage states, in the order a stage moves through them.
export const ORDER = ["unfunded", "awaiting_funding", "funded", "review", "paid"];
const END = new Set(["paid", "rejected", "cancelled"]);

// Never move a stage backwards because of a late or repeated webhook.
export function advance(current, next) {
  if (!next || next === current) return current;
  if (END.has(current)) return current;
  if (next === "rejected" || next === "cancelled") return next;
  return ORDER.indexOf(next) > ORDER.indexOf(current) ? next : current;
}

const EVENT_TO_STATE = {
  create: "awaiting_funding", agree: "awaiting_funding",
  payment_approved: "funded", payment_received: "funded",
  ship: "review", receive: "review",
  accept: "paid", payment_disbursed: "paid", complete: "paid",
  reject: "rejected", cancel: "cancelled",
};
export const stateFromEvent = ev => EVENT_TO_STATE[ev] || null;

// The item status booleans on a fetched transaction say where the work is.
// Funding is not shown there (VERIFY), so funding comes from webhooks.
export function stateFromTransaction(tx) {
  const item = (tx && tx.items || []).find(i => i.type !== "broker_fee");
  const s = item && item.status || {};
  if (s.rejected) return "rejected";
  if (s.accepted) return "paid";
  if (s.received || s.shipped) return "review";
  return null;
}

// Webhook body fields were not in the docs (VERIFY): try the likely names.
export function readWebhook(body) {
  const b = body || {};
  const txId = b.transaction_id ?? (b.transaction && b.transaction.id) ?? b.id ?? null;
  const ev = b.event ?? b.action ?? (b.event_type !== "transaction" ? b.event_type : null) ?? null;
  return { txId: txId == null ? null : String(txId), event: ev };
}

// ---------- HTTP handler ----------

// deps.db: upsertJob(job), upsertStage(stage) -> stage with id, getStage(id) -> { stage, job },
//          getStageByTransaction(txId) -> { stage, job } | null, updateStage(id, patch), logEvent(row)
// deps.env: { devKey, webhookToken, web, feePayer, inspectionSeconds }
export function createHandler({ escrow, db, env }) {
  const web = env.web || SANDBOX_WEB;
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "content-type, x-dev-key, authorization, apikey",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
  const fail = (message, status = 400, detail) => json({ error: message, detail }, status);

  // Run an action for a party; a failed agree is reported, not fatal (the party may have agreed already).
  async function tryAct(txId, action, asCustomer, extra) {
    try { await escrow.act(txId, action, asCustomer, extra); return { action, as: asCustomer || "broker", ok: true }; }
    catch (e) { return { action, as: asCustomer || "broker", ok: false, status: e.status, detail: e.data }; }
  }

  async function setState(stage, next, extra = {}) {
    const state = advance(stage.status, next);
    await db.updateStage(stage.id, { ...extra, status: state });
    return state;
  }

  const actions = {
    // Body: { job: { id, title, client_email, provider_email }, stage: { n, title, amount_cents }, fee_cents }
    async "fund-stage"(b) {
      const { job, stage } = b;
      if (!job || !job.id || !job.title || !job.client_email || !job.provider_email) return fail("job needs id, title, client_email and provider_email");
      if (!stage || !stage.n || !stage.title || !(stage.amount_cents > 0)) return fail("stage needs n, title and amount_cents above 0");
      await db.upsertJob(job);
      const saved = await db.upsertStage({ job_id: job.id, n: stage.n, title: stage.title, amount_cents: Math.round(stage.amount_cents) });
      if (saved.escrow_transaction_id) {
        return json({ stage: saved, transactionId: saved.escrow_transaction_id, paymentUrl: `${web}/transactions/${saved.escrow_transaction_id}/payment`, note: "This stage already has a transaction." });
      }
      const body = buildStageTransaction({ job, stage: saved, feeCents: Math.round(b.fee_cents || 0), inspectionSeconds: env.inspectionSeconds, feePayer: env.feePayer });
      let tx;
      try { tx = await escrow.createTransaction(body); }
      catch (e) { return fail("Escrow.com would not create the transaction", 502, { status: e.status, data: e.data }); }
      const txId = String(tx.id);
      const agreed = [
        await tryAct(txId, "agree"),
        await tryAct(txId, "agree", job.provider_email),
        await tryAct(txId, "agree", job.client_email),
      ];
      const status = await setState(saved, "awaiting_funding", { escrow_transaction_id: txId });
      return json({ stage: { ...saved, status, escrow_transaction_id: txId }, transactionId: txId, agreed, paymentUrl: `${web}/transactions/${txId}/payment` });
    },

    // Body: { stage_id }. The contractor finished the stage and sent photos.
    async "submit-stage"(b) {
      const found = await db.getStage(b.stage_id);
      if (!found || !found.stage.escrow_transaction_id) return fail("No transaction for this stage yet. Fund it first.", 404);
      const { stage, job } = found, txId = found.stage.escrow_transaction_id;
      let ship = await tryAct(txId, "ship", job.provider_email);
      if (!ship.ok && ship.status === 422) {
        // VERIFY: if Escrow.com insists on shipping details for a service, send the stage's photo record instead.
        ship = await tryAct(txId, "ship", job.provider_email, { shipping_information: { tracking_information: { carrier: "Ubuntu Pay", tracking_id: `photos-${stage.id}` } } });
      }
      if (!ship.ok) return fail("Escrow.com would not mark the stage delivered", 502, ship);
      const receive = await tryAct(txId, "receive", job.client_email);
      const status = await setState(stage, "review");
      return json({ stage: { ...stage, status }, ship, receive, approveUrl: `${web}/transactions/${txId}`, inspectionHours: Math.round((env.inspectionSeconds || 172800) / 3600) });
    },

    // Body: { stage_id }. Where the homeowner accepts, to release the money now.
    async "approve-link"(b) {
      const found = await db.getStage(b.stage_id);
      if (!found || !found.stage.escrow_transaction_id) return fail("No transaction for this stage yet.", 404);
      return json({ approveUrl: `${web}/transactions/${found.stage.escrow_transaction_id}` });
    },

    // Body: { stage_id, reason }
    async "reject-stage"(b) {
      const found = await db.getStage(b.stage_id);
      if (!found || !found.stage.escrow_transaction_id) return fail("No transaction for this stage yet.", 404);
      if (!b.reason || !String(b.reason).trim()) return fail("Say what needs fixing.");
      const r = await tryAct(found.stage.escrow_transaction_id, "reject", found.job.client_email, { rejection_information: { rejection_reason: String(b.reason).slice(0, 500) } });
      if (!r.ok) return fail("Escrow.com would not record the rejection", 502, r);
      const status = await setState(found.stage, "rejected");
      return json({ stage: { ...found.stage, status } });
    },

    // Body: { stage_id }. Reads the transaction from Escrow.com and updates the stage.
    async status(b) {
      const found = await db.getStage(b.stage_id);
      if (!found) return fail("Unknown stage", 404);
      if (!found.stage.escrow_transaction_id) return json({ stage: found.stage });
      let tx;
      try { tx = await escrow.getTransaction(found.stage.escrow_transaction_id); }
      catch (e) { return fail("Could not read the transaction from Escrow.com", 502, { status: e.status, data: e.data }); }
      const status = await setState(found.stage, stateFromTransaction(tx));
      return json({ stage: { ...found.stage, status }, transaction: tx });
    },
  };

  async function webhook(req) {
    let body = null;
    try { body = await req.json(); } catch { /* keep null */ }
    const { txId, event } = readWebhook(body);
    await db.logEvent({ transaction_id: txId, event, payload: body });
    if (!txId) return json({ ok: true, note: "no transaction id" });
    const found = await db.getStageByTransaction(txId);
    if (!found) return json({ ok: true, note: "not one of our stages" });
    // Never trust the webhook body alone: read the transaction back from Escrow.com.
    let fromTx = null;
    try { fromTx = stateFromTransaction(await escrow.getTransaction(txId)); }
    catch (e) { return json({ ok: false, note: "could not confirm with Escrow.com; it will retry" }, 503); }
    let state = advance(found.stage.status, stateFromEvent(event));
    state = advance(state, fromTx);
    await db.updateStage(found.stage.id, { status: state });
    return json({ ok: true, status: state });
  }

  return async function handle(req) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return fail("Use POST", 405);
    const url = new URL(req.url);
    if (url.searchParams.has("webhook")) {
      if (!env.webhookToken || url.searchParams.get("webhook") !== env.webhookToken) return fail("Not allowed", 401);
      return webhook(req);
    }
    if (!env.devKey || req.headers.get("x-dev-key") !== env.devKey) return fail("Not allowed", 401);
    let b;
    try { b = await req.json(); } catch { return fail("Send JSON"); }
    const run = actions[b && b.action];
    if (!run) return fail(`Unknown action. Use one of: ${Object.keys(actions).join(", ")}`);
    try { return await run(b); }
    catch (e) { return fail("Something went wrong", 500, String(e && e.message || e)); }
  };
}
