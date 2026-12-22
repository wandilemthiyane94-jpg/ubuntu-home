# Ubuntu Pay + Escrow.com: sandbox setup

This connects Ubuntu Pay to Escrow.com's **sandbox**, which uses fake money, and runs one stage of a job end to end. Nothing here touches the live site or real money.

## How it works

One Escrow.com transaction per stage. Ubuntu Pay is the **broker**, the homeowner is the **buyer**, and the contractor is the **seller**. Escrow.com holds the money. Ubuntu Pay never does.

| Step | Who | What happens on Escrow.com |
|---|---|---|
| Fund stage | Ubuntu Pay | Creates the stage's transaction with Ubuntu Pay's fee as a broker fee, then agrees for both people (`As-Customer`) |
| Pay | Homeowner | Pays on Escrow.com's payment page |
| Submit stage | Contractor taps done | Ubuntu Pay marks it **shipped** for the contractor and **received** for the homeowner. Escrow.com's 48-hour inspection period starts |
| Approve | Homeowner | **Accepts on Escrow.com**, and the money is released. Escrow.com doesn't let a partner accept for the buyer, so Ubuntu Pay sends them the link |
| No reply | Nobody | Escrow.com accepts automatically when the 48 hours end. That's the site's "no reply in 48 hours counts as yes" |
| Reject | Homeowner, in Ubuntu Pay | Ubuntu Pay rejects for them, with what needs fixing |

## Files

| File | What |
|---|---|
| `supabase/functions/escrow/escrow-core.js` | all the logic: the Escrow.com calls, stage status, webhook handling |
| `supabase/functions/escrow/index.ts` | the Supabase Edge Function: connects the logic to the database and secrets |
| `supabase/migrations/20261222000000_escrow.sql` | the database: `jobs`, `stages`, `escrow_events` |
| `supabase/config.toml` | turns off Supabase's login check for this function (it checks its own keys) |
| `dev/escrow-sandbox.html` | the console you use to run a stage by hand |
| `tests/escrow-core.test.html` | 31 checks against a fake Escrow.com. Open it through a local server, as in step 8 |

## Setup (about an hour)

**1. Escrow.com sandbox accounts.** At https://www.escrow-sandbox.com, sign up three times:
- Ubuntu Pay, the broker. This one holds the API key.
- A test homeowner.
- A test contractor.

Gmail "plus" addresses work: `you+ubuntupay@gmail.com`, `you+home@gmail.com`, `you+builder@gmail.com`.

**2. API key.** Signed in as the Ubuntu Pay account, create an API key in the account settings. Copy it straight away, because it's shown once.

**3. Make the Ubuntu Pay account a sandbox partner.** This is what lets it act for the homeowner and the contractor. In Git Bash:
```
curl -u "UBUNTUPAY_EMAIL:API_KEY" -X POST https://api.escrow-sandbox.com/2017-09-01/customer/me/sandbox_partner
```

**4. Supabase project.** At https://supabase.com, create a project, choosing a US region. Go to **SQL Editor → New query**, paste all of `supabase/migrations/20261222000000_escrow.sql`, and click **Run**.

**5. Deploy the function.** Go to **Edge Functions → Deploy a new function → Via editor**.
- Name it `escrow`.
- Add two files, `index.ts` and `escrow-core.js`, and paste in each one's contents.
- Turn **Verify JWT** off.

If you have Node installed, `npx supabase functions deploy escrow` from this folder does the same.

**6. Secrets.** Go to **Edge Functions → Secrets** and add:

| Name | Value |
|---|---|
| `ESCROW_EMAIL` | the Ubuntu Pay sandbox email |
| `ESCROW_API_KEY` | the key from step 2 |
| `ESCROW_ENV` | `sandbox` |
| `UP_DEV_KEY` | any long random text. The console uses it |
| `UP_WEBHOOK_TOKEN` | another long random text |
| `UP_FEE_PAYER` | `buyer` (homeowner pays Escrow.com's fee), `seller` or `split` |
| `UP_INSPECTION_HOURS` | `48` |

**7. Register the webhook** so Escrow.com tells Ubuntu Pay when money arrives or a stage is accepted:
```
curl -u "UBUNTUPAY_EMAIL:API_KEY" -X POST https://api.escrow-sandbox.com/2017-09-01/customer/me/webhook \
  -H "Content-Type: application/json" \
  -d '{"url":"https://YOUR-PROJECT.supabase.co/functions/v1/escrow?webhook=YOUR_WEBHOOK_TOKEN"}'
```

**8. Run a stage.** From this folder, run `python -m http.server 8000`, then open http://localhost:8000/dev/escrow-sandbox.html.
- Fill in the function URL (`https://YOUR-PROJECT.supabase.co/functions/v1/escrow`), the dev key, and the test homeowner's and contractor's emails.
- Then go through steps 1 to 4. The log shows every reply from Escrow.com.

## Check these in the sandbox

The docs were unclear on these points. Each is marked `VERIFY` in `escrow-core.js`.

1. **Agree for both people.** Does `As-Customer` agree work for both buyer and seller? The log shows each agree as `ok: true` or `false`.
2. **Ubuntu Pay's fee.** Does the broker fee item, paid by the homeowner to Ubuntu Pay, show correctly on the payment page?
3. **Item type.** Is `general_merchandise` accepted for building work, or does Escrow.com want another type? Ask sales too.
4. **Shipping a service.** Does `ship` need tracking details? If Escrow.com refuses, the code retries with the stage's photo record as the "tracking" reference.
5. **Webhook body.** Look at `escrow_events.payload` in Supabase (Table Editor). Check which field holds the event name and transaction id, then tidy `readWebhook()`.
6. **Funding state.** Does the fetched transaction show whether it's paid? If so, `stateFromTransaction()` can read it, rather than relying on webhooks alone.
7. **Auto-accept.** With a 1-day period (`UP_INSPECTION_HOURS=24`), check that an unanswered stage releases by itself.

## Before real money

- Escrow.com partner approval for Ubuntu Pay, Inc. Then set `ESCROW_ENV=live` and use the live account's key.
- Real logins (Supabase Auth) in place of the dev key, so only a job's contractor and homeowner can act on it.
- Homeowner payments by ACH or wire for large stages. Cards are capped at $5,000 and cost 3.05% more.
- A lawyer reads the contract. Receiving the stage for the homeowner when the contractor submits, and accepting automatically after 48 hours, must be written into the agreement the homeowner signs.
