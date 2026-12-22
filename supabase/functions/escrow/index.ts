// Supabase Edge Function: Ubuntu Pay's link to Escrow.com (sandbox first).
// All the logic is in escrow-core.js. This file only connects it to Supabase and the secrets.
//
// Secrets (Supabase dashboard -> Edge Functions -> Secrets):
//   ESCROW_EMAIL        the email of your Escrow.com sandbox account
//   ESCROW_API_KEY      an API key from that account
//   ESCROW_ENV          "sandbox" (default) or "live". Keep sandbox until Escrow.com approves you as a partner.
//   UP_DEV_KEY          any long random text; the sandbox console sends it so strangers can't call this
//   UP_WEBHOOK_TOKEN    any long random text; part of the webhook URL you register with Escrow.com
//   UP_FEE_PAYER        who pays Escrow.com's fee: "buyer" (default), "seller" or "split"
//   UP_INSPECTION_HOURS hours the homeowner has to approve before Escrow.com accepts for them (default 48)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { createHandler, escrowClient, LIVE_API, LIVE_WEB, SANDBOX_API, SANDBOX_WEB } from "./escrow-core.js";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const live = env("ESCROW_ENV", "sandbox") === "live";

const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

const must = <T>(r: { data: T; error: unknown }) => {
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r.data;
};

const withJob = async (stage: Record<string, unknown> | null) => {
  if (!stage) return null;
  const job = must(await sb.from("jobs").select("*").eq("id", stage.job_id).single());
  return { stage, job };
};

const db = {
  upsertJob: async (j: Record<string, unknown>) =>
    must(await sb.from("jobs").upsert({ id: String(j.id), title: j.title, client_email: j.client_email, provider_email: j.provider_email }).select().single()),
  upsertStage: async (s: Record<string, unknown>) => {
    const existing = must(await sb.from("stages").select("*").eq("job_id", s.job_id).eq("n", s.n).maybeSingle());
    if (existing) return existing;
    return must(await sb.from("stages").insert({ job_id: s.job_id, n: s.n, title: s.title, amount_cents: s.amount_cents }).select().single());
  },
  getStage: async (id: string) => withJob(must(await sb.from("stages").select("*").eq("id", id).maybeSingle())),
  getStageByTransaction: async (tx: string) => withJob(must(await sb.from("stages").select("*").eq("escrow_transaction_id", tx).maybeSingle())),
  updateStage: async (id: string, patch: Record<string, unknown>) => must(await sb.from("stages").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id)),
  logEvent: async (row: Record<string, unknown>) => must(await sb.from("escrow_events").insert(row)),
};

Deno.serve(createHandler({
  escrow: escrowClient({ base: live ? LIVE_API : SANDBOX_API, email: env("ESCROW_EMAIL"), apiKey: env("ESCROW_API_KEY") }),
  db,
  env: {
    devKey: env("UP_DEV_KEY"),
    webhookToken: env("UP_WEBHOOK_TOKEN"),
    web: live ? LIVE_WEB : SANDBOX_WEB,
    feePayer: env("UP_FEE_PAYER", "buyer"),
    inspectionSeconds: Math.max(24, Number(env("UP_INSPECTION_HOURS", "48")) || 48) * 3600,
  },
}));
