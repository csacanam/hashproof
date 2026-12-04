/**
 * HashProof Express app factory.
 *
 * All routes live here. Exported as createApp() so tests can instantiate it
 * with skipPayment=true to bypass x402.
 *
 * Paid routes (x402, USDC on Base):
 *   POST /issueCredential
 *   POST /entities/:id/verificationRequests
 */

import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { ISSUE_CREDENTIAL_PRICE_USD, ENTITY_VERIFICATION_PRICE_USD } from "./utils/constants.js";
import { createThirdwebPaymentMiddleware } from "./middleware/thirdwebPayment.js";
import { executeIssueCredential, getIssuanceLoad, validateIssuancePayload } from "./services/issueCredential.js";
import { createIssuanceJob, getIssuanceJob } from "./services/issuanceJobs.js";
import { getCredentialById } from "./services/getCredential.js";
import { getEntityById } from "./services/getEntity.js";
import { createVerificationRequest } from "./services/createVerificationRequest.js";
import { deductCredit, refundCredit, createKey, listKeys, addCredits, getByPlainKey } from "./services/apiKeys.js";
import { declareProof, verifyEntityProofs, normalizeDomain } from "./services/entityProofs.js";
import { approveEntity } from "./services/approveEntity.js";
import { isPlatformAuthorized, upsertIssuerAuthorization } from "./services/issuerAuthorization.js";
import { supabase } from "./supabase.js";
import { CHAIN_CONFIG } from "./utils/chains.js";
import { createCronRouter } from "./routes/cron.js";
import { createMcpRouter } from "./routes/mcp.js";
import { requireCaller } from "./middleware/caller.js";
import { revokeCredential } from "./services/revokeCredential.js";
import { listCredentials } from "./services/listCredentials.js";
import { createAppRouter } from "./routes/app.js";
import { createQuotesRouter } from "./routes/quotes.js";
import { addMember, ensurePanelKey } from "./services/accounts.js";
import { handleStripeWebhook, syncVoultiInvoice, verifyVoultiSignature } from "./services/payments.js";
import { applySendgridEvents, forwardSendgridEvents, verifySendgridSignature } from "./services/holderNotify.js";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { sendError, classifyError } from "./utils/errors.js";
import { sendTelegramAlert } from "./utils/notify.js";
import { generateCredentialPdf, fitFontSize } from "./services/generatePdf.js";
import { getCredentialMeta } from "./services/getCredentialMeta.js";
import { getStoredPdf, storePdf } from "./services/pdfStore.js";
import {
  runVerificationPipeline,
  verifyContractOnly,
  verifyIpfsOnly,
} from "./services/verifyPipeline.js";

/**
 * Turn a refused credit reservation into the right error for the caller.
 *
 * "Out of credits" and "could not reach the database" both stop the issuance,
 * but they need opposite reactions: the first is final and means top up, the
 * second is transient and means retry. Reporting an outage as
 * insufficient_credits would tell an integrator to stop retrying and go buy
 * credits it already has.
 */
function creditFailureError(reason) {
  return reason === "unavailable"
    ? new Error("database unavailable while reserving the credit")
    : new Error("Insufficient credits");
}

export function createApp(options = {}) {
  const { skipPayment = false } = options;

  const RATE_LIMIT_WINDOW_MS =
    Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
  const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 60;
  const RATE_LIMIT_NO_PAYMENT_MAX =
    Number(process.env.RATE_LIMIT_NO_PAYMENT_MAX) || 10;

  const paymentMw = createThirdwebPaymentMiddleware(skipPayment);

  const app = express();
  app.set("trust proxy", 1);
  app.use(cors({
    origin: true,
    exposedHeaders: ["PAYMENT-REQUIRED", "payment-required", "X-PAYMENT-RESPONSE", "X-Quote-Number"],
  }));
  // Stripe signs the exact bytes it sent, so this route reads the raw body and
  // has to be registered before the JSON parser.
  app.post("/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    try {
      const out = await handleStripeWebhook(req.body, req.get("stripe-signature") || "");
      return res.json({ received: true, ...out });
    } catch (err) {
      console.error("[stripe/webhook]", err.message);
      // 400 on a bad signature so Stripe shows it as rejected; anything else is
      // a 500 so Stripe retries the delivery.
      const badSignature = err?.type === "StripeSignatureVerificationError";
      return res.status(badSignature ? 400 : 500).json({ error: badSignature ? "Invalid signature" : "Webhook failed" });
    }
  });

  // Voulti signs `${t}.${rawBody}` and gives up after ~2s, so: check the
  // signature on the raw bytes, answer, and only then look the invoice up and
  // credit it. The webhook only names the invoice; syncVoultiInvoice re-reads it
  // from Voulti before crediting anything.
  app.post("/voulti/webhook", express.raw({ type: "*/*", limit: "256kb" }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    if (!verifyVoultiSignature(raw, req.get("x-voulti-signature"), process.env.VOULTI_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: "Invalid signature" });
    }
    let invoiceId = null;
    try {
      const body = JSON.parse(raw);
      if (body?.status === "Paid") invoiceId = body.invoice_id;
    } catch {
      return res.status(400).json({ error: "Invalid JSON" });
    }
    res.json({ received: true });
    if (invoiceId) {
      syncVoultiInvoice(invoiceId).catch((err) =>
        console.error(`[voulti/webhook] could not credit invoice ${invoiceId}:`, err.message),
      );
    }
  });

  // SendGrid's Event Webhook: delivery outcomes of the credential emails. The
  // signature covers the raw bytes, so this also sits before the JSON parser.
  app.post("/sendgrid/events", express.raw({ type: "*/*", limit: "5mb" }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const ok = verifySendgridSignature(
      raw,
      req.get("x-twilio-email-event-webhook-signature"),
      req.get("x-twilio-email-event-webhook-timestamp"),
      process.env.SENDGRID_WEBHOOK_PUBLIC_KEY,
    );
    if (!ok) return res.status(401).json({ error: "Invalid signature" });
    let events;
    try {
      events = JSON.parse(raw);
    } catch {
      return res.status(400).json({ error: "Invalid JSON" });
    }
    // The single Event Webhook of the shared SendGrid account: other products
    // (peewah.co's certificates) get the same signed batch. Not awaited.
    void forwardSendgridEvents(raw, {
      signature: req.get("x-twilio-email-event-webhook-signature"),
      timestamp: req.get("x-twilio-email-event-webhook-timestamp"),
    }, events);
    try {
      return res.json(await applySendgridEvents(events));
    } catch (err) {
      console.error("[sendgrid/events]", err.message);
      return res.status(500).json({ error: "Could not apply events" });
    }
  });

  app.use(express.json());

  // Correlation id, echoed to the caller on every error. When someone reports
  // "I got error r_k3f9x2", that string appears verbatim in the logs next to the
  // real stack trace — which beats asking them to reproduce it.
  app.use((req, res, next) => {
    req.id = req.get("x-request-id") || `r_${randomUUID().slice(0, 8)}`;
    res.setHeader("X-Request-Id", req.id);
    next();
  });

  const noPaymentRateLimit = rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: RATE_LIMIT_NO_PAYMENT_MAX,
    message: { error: "Too many requests. Include x402 payment to proceed." },
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.use((req, res, next) => {
    const isIssueCredential =
      req.method === "POST" && req.path === "/issueCredential";
    const isVerificationRequest =
      req.method === "POST" && /^\/entities\/[^/]+\/verificationRequests$/.test(req.path);
    const isPaidRoute = isIssueCredential || isVerificationRequest;
    if (!isPaidRoute) return next();
    const hasPayment = req.get("payment-signature") || req.get("x-payment");
    const hasApiKey =
      isIssueCredential &&
      (req.get("authorization")?.startsWith("Bearer ") || req.get("x-api-key"));
    if (hasPayment || hasApiKey) return next();
    noPaymentRateLimit(req, res, next);
  });

  // Load shedding, before payment: a request that would sit in the on-chain
  // queue longer than the CDN allows must be refused now, not silently killed
  // at 100s. A 524 is indistinguishable from a failure to the client, so it
  // retries and issues the credential twice. Runs ahead of paymentMw so nobody
  // is charged for a request we reject.
  // Sized against the proxy's cutoff, not the CDN's. A 250-request burst showed
  // every success landing under 24.1s and every failure at 25.4s, so the gateway
  // gives up around 25s. At ~110ms per credential through the broadcast lock,
  // 180 queued is ~20s for the last one — it gets an answer just before the
  // proxy would have killed it.
  //
  // Shedding early is what a client wants here: a 429 arrives immediately and
  // definitely did not issue anything, whereas a 504 arrives after 25s and may
  // well have issued the credential anyway, which is how duplicates happen.
  const MAX_ISSUANCE_QUEUE = Number(process.env.MAX_ISSUANCE_QUEUE) || 180;

  app.use((req, res, next) => {
    if (!(req.method === "POST" && req.path === "/issueCredential")) return next();
    const { pendingSends } = getIssuanceLoad();
    if (pendingSends >= MAX_ISSUANCE_QUEUE) {
      console.warn(`[issueCredential] shedding request — ${pendingSends} already queued`);
      return res
        .status(429)
        .set("Retry-After", "10")
        .json({
          error: "Issuance queue is full. Retry after a few seconds.",
          code: "queue_full",
          retryable: true,
          queued: pendingSends,
        });
    }
    next();
  });

  app.use(paymentMw);

  const baseUrl = process.env.BASE_URL || "https://hashproof.example.com";

  const readOnlyRateLimit = rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: RATE_LIMIT_MAX,
    message: { error: "Too many requests, please try again later." },
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.post("/issueCredential", async (req, res) => {
    try {
      const payload = req.body;

      // API key (prepaid): bind issuer to the key's entity and skip wallet checks
      if (req.apiKey) {
        const keyEntity = await getEntityById(req.apiKey.entity_id);
        if (!keyEntity) {
          return res.status(400).json({ error: "API key entity not found" });
        }
        if (keyEntity.status === "suspended") {
          return res.status(403).json({
            error: "This entity is suspended and cannot issue credentials.",
          });
        }
        payload.issuer_entity_id = req.apiKey.entity_id;
        payload.issuer = payload.issuer || {};
        const expectedSlug = (keyEntity.slug || "").toLowerCase();
        const sentSlug = (payload.issuer.slug || "").trim().toLowerCase();
        if (sentSlug && sentSlug !== expectedSlug) {
          return res.status(403).json({
            error: "API key is for a different issuer. Use issuer.slug matching your key's entity.",
          });
        }
        payload.issuer.slug = keyEntity.slug;
        payload.issuer.display_name = payload.issuer.display_name || keyEntity.display_name;
      }

      // Consistency: if entity IDs are provided, they must match the slugs in issuer/platform objects.
      const normalizeSlug = (s) =>
        String(s || "")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, "-");

      if (payload.issuer_entity_id && payload.issuer?.slug) {
        const issuerEntityForId = await getEntityById(payload.issuer_entity_id);
        const expected = normalizeSlug(payload.issuer.slug);
        if (issuerEntityForId?.slug && issuerEntityForId.slug !== expected) {
          return res.status(400).json({
            error: "issuer_entity_id does not match issuer.slug",
          });
        }
      }

      if (payload.platform_entity_id && payload.platform?.slug) {
        const platformEntityForId = await getEntityById(payload.platform_entity_id);
        const expected = normalizeSlug(payload.platform.slug);
        if (platformEntityForId?.slug && platformEntityForId.slug !== expected) {
          return res.status(400).json({
            error: "platform_entity_id does not match platform.slug",
          });
        }
      }

      // Enforce issuer access control based on entity status (skip when using API key)
      if (payload.issuer_entity_id && !req.apiKey) {
        const VERIFIED_STATUSES = ["individual_verified", "organization_verified"];

        const [issuerEntity, platformEntity] = await Promise.all([
          getEntityById(payload.issuer_entity_id),
          payload.platform_entity_id && payload.platform_entity_id !== payload.issuer_entity_id
            ? getEntityById(payload.platform_entity_id)
            : null,
        ]);

        if (issuerEntity?.status === "suspended") {
          return res.status(403).json({
            error: "This entity is suspended and cannot issue credentials.",
          });
        }

        if (VERIFIED_STATUSES.includes(issuerEntity?.status)) {
          // Extract the paying wallet from the x402 payment header
          const paymentHeader = req.get("X-PAYMENT") || req.get("PAYMENT-SIGNATURE");
          let payingWallet = null;
          if (paymentHeader) {
            try {
              const decoded = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));
              payingWallet = decoded?.payload?.authorization?.from?.toLowerCase();
            } catch { /* ignore decode errors */ }
          }

          const isSelfIssuance = !platformEntity; // issuer == platform or no platform specified
          const issuerWallets = (issuerEntity.authorized_wallets ?? []).map((w) => String(w).toLowerCase());

          if (isSelfIssuance) {
            // Wallet must be directly authorized by the issuer
            if (!payingWallet || !issuerWallets.includes(payingWallet)) {
              return res.status(403).json({
                error: "Wallet not authorized to issue credentials for this entity.",
              });
            }
          } else {
            // Platform is different from issuer — require an approved authorization
            const platformWallets = (platformEntity?.authorized_wallets ?? []).map((w) => String(w).toLowerCase());
            const walletIsFromPlatform = payingWallet && platformWallets.includes(payingWallet);
            const walletIsFromIssuer = payingWallet && issuerWallets.includes(payingWallet);

            if (!walletIsFromPlatform && !walletIsFromIssuer) {
              return res.status(403).json({
                error: "Wallet not authorized to issue credentials for this entity.",
              });
            }

            // The paying wallet must come from an entity that has an approved authorization
            if (walletIsFromPlatform) {
              const authorized = await isPlatformAuthorized(
                payload.issuer_entity_id,
                payload.platform_entity_id
              );
              if (!authorized) {
                return res.status(403).json({
                  error: "This platform is not authorized to issue credentials on behalf of this issuer. Request an authorization first.",
                });
              }
            }
            // If wallet is from the issuer's own wallets, always allow (issuer can always self-issue)
          }
        }
      }

      // Async path: answer now, issue in the background. Opt-in, so existing
      // clients (and x402 agents that want the proof in one call) are unchanged.
      // Holding the connection open until the chain confirms is what made bursts
      // die on proxy timeouts and pushed users into clicking again.
      const wantsAsync =
        payload.async === true || (req.get("prefer") || "").toLowerCase().includes("respond-async");

      if (wantsAsync) {
        // Reject malformed payloads while the caller is still here, rather than
        // accepting and failing later where they'd have to poll to find out.
        validateIssuancePayload(payload);

        const idempotencyKey = req.get("idempotency-key") || payload.idempotency_key || null;

        // Charge before queueing, so the credit is what authorizes the job.
        if (req.apiKey) {
          const deduct = await deductCredit(req.apiKey.id);
          if (!deduct.ok) {
            return sendError(res, creditFailureError(deduct.reason), {
              api_key_id: req.apiKey.id,
              reason: deduct.reason,
            });
          }
        }

        let job;
        let created;
        try {
          ({ job, created } = await createIssuanceJob({
            payload,
            issuerEntityId: payload.issuer_entity_id ?? null,
            apiKeyId: req.apiKey?.id ?? null,
            idempotencyKey,
          }));
        } catch (err) {
          if (req.apiKey) await refundCredit(req.apiKey.id);
          throw err;
        }

        // Only charge for work we actually queued: a repeat click that collapses
        // onto an existing job must not cost another credit, so give back the
        // credit taken a moment ago.
        if (req.apiKey && !created) {
          await refundCredit(req.apiKey.id);
        }

        return res.status(202).json({
          job_id: job.id,
          status: job.status,
          status_url: `${baseUrl.replace(/\/$/, "")}/issuanceJobs/${job.id}`,
        });
      }

      // Charge before the work, not after. Deducting afterwards left the whole
      // issuance — including the on-chain wait — between the middleware's
      // balance check and the write, so simultaneous requests all saw the same
      // balance and each got a credential for the same credit.
      if (req.apiKey) {
        const deduct = await deductCredit(req.apiKey.id);
        if (!deduct.ok) {
          return sendError(res, creditFailureError(deduct.reason), {
            api_key_id: req.apiKey.id,
            reason: deduct.reason,
          });
        }
      }

      let result;
      try {
        result = await executeIssueCredential(payload);
      } catch (err) {
        // The credit paid for a credential that does not exist. Give it back
        // before the error goes out, so a transient chain failure is not billed.
        if (req.apiKey) await refundCredit(req.apiKey.id);
        throw err;
      }

      return res.json(result);
    } catch (err) {
      return sendError(res, err, {
        issuer_slug: req.body?.issuer?.slug,
        holder: req.body?.holder?.full_name,
        context_title: req.body?.context?.title,
        api_key_id: req.apiKey?.id,
        async: req.body?.async === true,
      });
    }
  });

  /**
   * Status of an async issuance. This is what a "generating your certificate…"
   * spinner polls; once status is "completed" the download links are live.
   *
   * Deliberately cheap and not rate-limited like the read-only routes: hundreds
   * of attendees polling at the end of an event is the expected load, not abuse.
   */
  app.get("/issuanceJobs/:id", async (req, res) => {
    try {
      const job = await getIssuanceJob(req.params.id);
      if (!job) return res.status(404).json({ error: "Job not found" });

      const body = { id: job.id, status: job.status };

      if (job.status === "completed" && job.credential_id) {
        const base = baseUrl.replace(/\/$/, "");
        body.credential = {
          id: job.credential_id,
          verification_url: `${base}/verify/${job.credential_id}`,
          pdf_url: `${base}/verify/${job.credential_id}/pdf`,
        };
      }

      if (job.status === "failed") {
        // last_error holds the raw internal message for debugging; the client
        // gets the same curated wording as a synchronous failure would produce.
        const classified = classifyError(job.last_error || "Issuance failed");
        body.error = classified.message;
        body.code = classified.code;
        body.retryable = classified.retryable;
      }

      // Surface that a retry is pending so a client can distinguish "still
      // working" from "stuck", without exposing internals.
      if (job.status !== "completed" && job.attempts > 1) {
        body.attempts = job.attempts;
      }

      return res.json(body);
    } catch (err) {
      return sendError(res, err, { handler: "issuanceJobs" });
    }
  });

  app.get("/verify/:id/pdf", readOnlyRateLimit, async (req, res) => {
    try {
      // A certificate is immutable, so it is rendered once and kept. Rendering
      // per download capped throughput at ~4.6/s, which is what an event with
      // hundreds of simultaneous downloads runs straight into.
      let pdf = await getStoredPdf(req.params.id);

      if (!pdf) {
        pdf = await generateCredentialPdf(req.params.id, baseUrl);
        if (!pdf) {
          return res.status(404).json({ error: "Credential not found" });
        }
        // Not awaited: storing is an optimisation for later downloads, and the
        // person waiting for this one shouldn't pay for it.
        storePdf(req.params.id, pdf).catch((err) =>
          console.warn("[verify/pdf] store failed:", err.message),
        );
      }

      const inline = req.query.inline === "1";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        inline
          ? `inline; filename="credential-${req.params.id}.pdf"`
          : `attachment; filename="credential-${req.params.id}.pdf"`
      );
      // Immutable content: let the CDN absorb repeat downloads entirely.
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      return res.send(pdf);
    } catch (err) {
      return sendError(res, err, { handler: "verify/pdf" });
    }
  });

  function normalizeSlug(s) {
    return String(s || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-");
  }

  function extractPayingWallet(req) {
    const paymentHeader = req.get("X-PAYMENT") || req.get("PAYMENT-SIGNATURE");
    if (!paymentHeader) return null;
    try {
      const decoded = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));
      return decoded?.payload?.authorization?.from?.toLowerCase() || null;
    } catch {
      return null;
    }
  }

  // Template requirements (for agents): required keys + full fields_json.
  // The same endpoint accepts either a slug or a UUID template ID.
  // Public and private templates are readable by anyone.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  app.get("/templates/:ref/requirements", readOnlyRateLimit, async (req, res) => {
    try {
      const refRaw = String(req.params.ref || "").trim();
      const isUuid = UUID_RE.test(refRaw);

      let query = supabase
        .from("templates")
        .select("id, entity_id, name, slug, visibility, fields_json")
        .limit(1);
      if (isUuid) query = query.eq("id", refRaw);
      else query = query.eq("slug", normalizeSlug(refRaw));

      const { data: rows, error } = await query;
      if (error) throw new Error(error.message);

      const tpl = rows?.[0];
      if (!tpl) return res.status(404).json({ error: "Template not found" });

      const fields = Array.isArray(tpl.fields_json) ? tpl.fields_json : [];
      const required_keys = fields
        .filter((f) => f && f.key && f.required === true)
        .map((f) => f.key);

      return res.json({
        id: tpl.id,
        slug: tpl.slug,
        name: tpl.name,
        visibility: tpl.visibility,
        owner_entity_id: tpl.entity_id,
        required_keys,
        fields_json: fields,
      });
    } catch (err) {
      return sendError(res, err, { handler: "templates/requirements" });
    }
  });

  // Template preview: generates a PDF with watermark, no blockchain/IPFS.
  app.post("/templates/:ref/preview", readOnlyRateLimit, async (req, res) => {
    try {
      const refRaw = String(req.params.ref || "").trim();
      const isUuid = UUID_RE.test(refRaw);

      let query = supabase
        .from("templates")
        .select("id, name, slug, fields_json, background_url, page_width, page_height")
        .limit(1);
      if (isUuid) query = query.eq("id", refRaw);
      else query = query.eq("slug", normalizeSlug(refRaw));

      const { data: rows, error } = await query;
      if (error) throw new Error(error.message);
      const tpl = rows?.[0];
      if (!tpl) return res.status(404).json({ error: "Template not found" });

      const { background_url, fields: fieldValues, locale } = req.body || {};
      const bgUrl = background_url || tpl.background_url;
      const page_width = Number(tpl.page_width) || 595;
      const page_height = Number(tpl.page_height) || 842;
      const fieldsSpec = Array.isArray(tpl.fields_json) ? tpl.fields_json : [];

      // Build the preview URL that the QR will point to
      const baseUrl = process.env.FRONTEND_URL || "https://hashproof.dev";
      const qrParams = new URLSearchParams();
      if (bgUrl) qrParams.set("background_url", bgUrl);
      if (fieldValues && typeof fieldValues === "object") {
        for (const [k, v] of Object.entries(fieldValues)) {
          qrParams.set(k, v);
        }
      }
      const previewUrl = `${baseUrl}/preview/${tpl.slug}?${qrParams.toString()}`;

      // Generate PDF with watermark
      const { default: PDFDocument } = await import("pdfkit");
      const QRCode = (await import("qrcode")).default;

      const doc = new PDFDocument({
        size: [page_width, page_height],
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      const chunks = [];
      const pdfPromise = new Promise((resolve, reject) => {
        doc.on("data", (chunk) => chunks.push(chunk));
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);
      });

      // Background
      if (bgUrl) {
        try {
          const bgRes = await fetch(bgUrl);
          if (bgRes.ok) {
            const buf = Buffer.from(await bgRes.arrayBuffer());
            doc.image(buf, 0, 0, { width: page_width, height: page_height });
          }
        } catch (e) {
          console.warn("[preview] background fetch failed:", e.message);
        }
      }

      // Fields
      for (const f of fieldsSpec) {
        const key = f?.key;
        if (!key) continue;
        const text = String((fieldValues && fieldValues[key]) || "").trim();
        if (!text) continue;
        const x = Number(f.x) ?? 0;
        const y = Number(f.y) ?? 0;
        const w = Math.max(1, Number(f.width) || page_width - x - 20);
        const fontSize = Math.min(200, Math.max(6, Number(f.font_size) || 12));
        const fontColor = f.font_color ?? "#000000";
        const align = f.align === "center" ? "center" : f.align === "right" ? "right" : "left";
        const bold = f.bold === true;
        const italic = f.italic === true;
        const fontName = bold && italic ? "Helvetica-BoldOblique" : bold ? "Helvetica-Bold" : italic ? "Helvetica-Oblique" : "Helvetica";
        doc.font(fontName);
        doc.fontSize(fitFontSize(doc, text, f, fontSize, w)).fillColor(fontColor).text(text, x, y, {
          width: w,
          align,
          ellipsis: true,
          ...(f.underline === true && { underline: true }),
          ...(f.strike === true && { strike: true }),
        });
      }

      // QR code (same logic as generatePdf.js)
      const REFERENCE_PAGE_WIDTH = 3508;
      const REFERENCE_QR_SIZE = 360;
      const QR_SIZE_MIN = 96;
      const QR_SIZE_MAX = 360;
      const qrSize = Math.round(
        Math.min(QR_SIZE_MAX, Math.max(QR_SIZE_MIN, REFERENCE_QR_SIZE * (page_width / REFERENCE_PAGE_WIDTH)))
      );
      const qrMargin = Math.round(qrSize * 0.4);
      const qrX = page_width - qrSize - qrMargin;
      const qrY = qrMargin;
      const qrDataUrl = await QRCode.toDataURL(previewUrl, { width: qrSize });
      doc.image(qrDataUrl, qrX, qrY, { width: qrSize, height: qrSize });

      // Watermark: diagonal "PREVIEW" / "VISTA PREVIA".
      // Dark fill + white outline so it reads on light AND dark backgrounds.
      const watermarkText = locale === "es" ? "VISTA PREVIA" : "PREVIEW";
      doc.save();
      doc.translate(page_width / 2, page_height / 2);
      doc.rotate(-45);
      const wmFontSize = Math.round(page_width * 0.12);
      doc.font("Helvetica-Bold").fontSize(wmFontSize);
      const wmWidth = doc.widthOfString(watermarkText);
      doc.lineWidth(Math.max(2, Math.round(wmFontSize * 0.025)));
      doc.fillColor("#000000", 0.16).strokeColor("#ffffff", 0.5);
      doc.text(watermarkText, -wmWidth / 2, -wmFontSize / 2, { lineBreak: false, fill: true, stroke: true });
      doc.restore();

      doc.end();
      const pdfBuffer = await pdfPromise;

      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="preview-${tpl.slug}.pdf"`);
      return res.send(pdfBuffer);
    } catch (err) {
      return sendError(res, err, { handler: "templates/preview" });
    }
  });

  // Stateless preview: render a watermarked PDF from an INLINE template definition,
  // without touching the database and without payment. Complements
  // POST /templates/:ref/preview (which requires an existing template): since
  // templates are create-only and only created at issuance, this is the only way
  // to iterate field positions before committing to a paid issuance.
  app.post("/template-previews", readOnlyRateLimit, async (req, res) => {
    try {
      const { background_url, page_width, page_height, fields_json, values, locale } = req.body || {};

      const pageWidth = Number(page_width) || 595;
      const pageHeight = Number(page_height) || 842;
      if (
        !Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) ||
        pageWidth < 100 || pageWidth > 10000 || pageHeight < 100 || pageHeight > 10000
      ) {
        return res.status(400).json({ error: "page_width and page_height must be numbers between 100 and 10000" });
      }
      if (!Array.isArray(fields_json) || fields_json.length === 0) {
        return res.status(400).json({ error: "fields_json must be a non-empty array of field definitions" });
      }
      if (fields_json.length > 50) {
        return res.status(400).json({ error: "fields_json supports at most 50 fields" });
      }
      const fieldValues = values && typeof values === "object" ? values : {};

      const baseUrl = process.env.FRONTEND_URL || "https://hashproof.dev";

      const { default: PDFDocument } = await import("pdfkit");
      const QRCode = (await import("qrcode")).default;

      const doc = new PDFDocument({
        size: [pageWidth, pageHeight],
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      const chunks = [];
      const pdfPromise = new Promise((resolve, reject) => {
        doc.on("data", (chunk) => chunks.push(chunk));
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);
      });

      // Background
      if (background_url) {
        try {
          const bgRes = await fetch(background_url);
          if (bgRes.ok) {
            const buf = Buffer.from(await bgRes.arrayBuffer());
            doc.image(buf, 0, 0, { width: pageWidth, height: pageHeight });
          }
        } catch (e) {
          console.warn("[template-previews] background fetch failed:", e.message);
        }
      }

      // Fields (same rendering rules as the stored-template preview)
      for (const f of fields_json) {
        const key = f?.key;
        if (!key) continue;
        const text = String((fieldValues && fieldValues[key]) || "").trim();
        if (!text) continue;
        const x = Number(f.x) ?? 0;
        const y = Number(f.y) ?? 0;
        const w = Math.max(1, Number(f.width) || pageWidth - x - 20);
        const fontSize = Math.min(200, Math.max(6, Number(f.font_size) || 12));
        const fontColor = f.font_color ?? "#000000";
        const align = f.align === "center" ? "center" : f.align === "right" ? "right" : "left";
        const bold = f.bold === true;
        const italic = f.italic === true;
        const fontName = bold && italic ? "Helvetica-BoldOblique" : bold ? "Helvetica-Bold" : italic ? "Helvetica-Oblique" : "Helvetica";
        doc.font(fontName);
        doc.fontSize(fitFontSize(doc, text, f, fontSize, w)).fillColor(fontColor).text(text, x, y, {
          width: w,
          align,
          ellipsis: true,
          ...(f.underline === true && { underline: true }),
          ...(f.strike === true && { strike: true }),
        });
      }

      // QR placeholder (same size/position as issued PDFs, so the layout is honest)
      const REFERENCE_PAGE_WIDTH = 3508;
      const REFERENCE_QR_SIZE = 360;
      const QR_SIZE_MIN = 96;
      const QR_SIZE_MAX = 360;
      const qrSize = Math.round(
        Math.min(QR_SIZE_MAX, Math.max(QR_SIZE_MIN, REFERENCE_QR_SIZE * (pageWidth / REFERENCE_PAGE_WIDTH)))
      );
      const qrMargin = Math.round(qrSize * 0.4);
      const qrX = pageWidth - qrSize - qrMargin;
      const qrY = qrMargin;
      const qrDataUrl = await QRCode.toDataURL(baseUrl, { width: qrSize });
      doc.image(qrDataUrl, qrX, qrY, { width: qrSize, height: qrSize });

      // Watermark: diagonal "PREVIEW" / "VISTA PREVIA".
      // Dark fill + white outline so it reads on light AND dark backgrounds.
      const watermarkText = locale === "es" ? "VISTA PREVIA" : "PREVIEW";
      doc.save();
      doc.translate(pageWidth / 2, pageHeight / 2);
      doc.rotate(-45);
      const wmFontSize = Math.round(pageWidth * 0.12);
      doc.font("Helvetica-Bold").fontSize(wmFontSize);
      const wmWidth = doc.widthOfString(watermarkText);
      doc.lineWidth(Math.max(2, Math.round(wmFontSize * 0.025)));
      doc.fillColor("#000000", 0.16).strokeColor("#ffffff", 0.5);
      doc.text(watermarkText, -wmWidth / 2, -wmFontSize / 2, { lineBreak: false, fill: true, stroke: true });
      doc.restore();

      doc.end();
      const pdfBuffer = await pdfPromise;

      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", 'inline; filename="template-preview.pdf"');
      return res.send(pdfBuffer);
    } catch (err) {
      return sendError(res, err, { handler: "template-previews" });
    }
  });

  app.get("/stats", readOnlyRateLimit, async (req, res) => {
    try {
      const contractAddress = process.env.REGISTRY_CONTRACT_ADDRESS;
      if (!contractAddress) {
        return res.status(503).json({ error: "Chain not configured" });
      }

      const { Contract } = await import("ethers");
      const { getCeloProvider } = await import("./utils/celoProvider.js");
      const provider = getCeloProvider();
      const registry = new Contract(
        contractAddress,
        ["function totalIssued() view returns (uint256)"],
        provider
      );

      const [totalBn, entitiesResult] = await Promise.all([
        registry.totalIssued(),
        supabase
          .from("entities")
          .select("*", { count: "exact", head: true })
          .in("status", ["individual_verified", "organization_verified"]),
      ]);

      return res.json({
        total_credentials: Number(totalBn),
        verified_entities: entitiesResult.count ?? 0,
      });
    } catch (err) {
      return sendError(res, err, { handler: "stats" });
    }
  });

  app.get("/verify/:id", readOnlyRateLimit, async (req, res) => {
    try {
      const cred = await getCredentialById(req.params.id);
      if (!cred) {
        return res.status(404).json({ error: "Credential not found" });
      }
      const template = Array.isArray(cred.templates) ? cred.templates[0] : cred.templates;
      const context = Array.isArray(cred.contexts) ? cred.contexts[0] : cred.contexts;
      const platformEntity = Array.isArray(cred.platform) ? cred.platform[0] : cred.platform;
      const issuerEntity = Array.isArray(cred.issuer) ? cred.issuer[0] : cred.issuer;
      const cj = cred.credential_json ?? {};
      const pageWidth = template?.page_width ?? 595;
      const pageHeight = template?.page_height ?? 842;
      // Run full verification pipeline: contract → IPFS → DB
      const samePlatform = cred.platform_entity_id === cred.issuer_entity_id;
      const [pipeline, issuerProofs, platformProofsRaw] = await Promise.all([
        runVerificationPipeline({ credentialId: cred.id, dbCredential: cred }),
        verifyEntityProofs(cred.issuer_entity_id),
        samePlatform ? Promise.resolve(null) : verifyEntityProofs(cred.platform_entity_id),
      ]);

      // Only proofs that currently hold. An unverified claim is noise here.
      const verifiedIssuerProofs = issuerProofs.filter((p) => p.verified);
      const verifiedPlatformProofs = samePlatform
        ? verifiedIssuerProofs
        : (platformProofsRaw ?? []).filter((p) => p.verified);

      // Reviewed *and* proven. Our review establishes that the organisation is
      // real and which domain is theirs; the DNS proof is the half a reader can
      // check without trusting us, and it lapses on its own if the domain moves.
      // Granting the badge for the review alone puts it back on our word, which
      // is the thing this whole mechanism exists to stop relying on.
      const VERIFIED_STATUSES = ["individual_verified", "organization_verified"];
      const issuerReviewed = VERIFIED_STATUSES.includes(issuerEntity?.status);
      const platformReviewed = VERIFIED_STATUSES.includes(platformEntity?.status);
      const issuerVerified = issuerReviewed && verifiedIssuerProofs.length > 0;
      const platformVerified = platformReviewed && verifiedPlatformProofs.length > 0;

      // Always the database copy. It used to prefer the IPFS JSON whenever the
      // two matched, which produced an identical value — but the pinned document
      // is now a reduced projection (no issuer-defined subject fields), so
      // preferring it would silently drop data this response has always carried.
      const effectiveCredentialJson = cred.credential_json;

      // Prefer self-contained credential JSON; fallback to DB for legacy credentials
      return res.json({
        credential: effectiveCredentialJson,
        status: pipeline.effectiveStatus ?? "unknown",
        status_source: pipeline.statusSource ?? "unknown",
        verification_report: pipeline.report,
        verification_url: `${baseUrl}/verify/${cred.id}`,
        id: cred.id,
        title: cj.name ?? null,
        context_title: cj.context?.title ?? context?.title ?? null,
        credential_type: cred.credential_type ?? null,
        created_at: cred.created_at ?? null,
        expires_at: cred.expires_at ?? null,
        revoked_at: cred.revoked_at ?? null,
        tx_hash: cred.tx_hash ?? null,
        issuer_verified: issuerVerified,
        issuer_status: issuerEntity?.status ?? null,
        issuer_proofs: verifiedIssuerProofs,
        // none → nothing; reviewed → we checked the organisation but the domain
        // is still unproven; verified → both hold.
        issuer_verification_level: !issuerReviewed ? "none" : issuerVerified ? "verified" : "reviewed",
        platform_verification_level: !platformReviewed ? "none" : platformVerified ? "verified" : "reviewed",
        platform_verified: platformVerified,
        platform_status: platformEntity?.status ?? null,
        issuer_entity_id: cred.issuer_entity_id ?? null,
        platform_entity_id: cred.platform_entity_id ?? null,
        platform_name: cj.platform?.display_name ?? platformEntity?.display_name ?? null,
        page_width: pageWidth,
        page_height: pageHeight,
        ipfs_uri: cred.ipfs_cid ? `https://gateway.pinata.cloud/ipfs/${cred.ipfs_cid}` : null,
      });
    } catch (err) {
      return sendError(res, err, { handler: "verify" });
    }
  });

  // Step 1: Smart contract verification only
  app.get("/verify/:id/contract", readOnlyRateLimit, async (req, res) => {
    try {
      const { contract } = await verifyContractOnly({ credentialId: req.params.id });
      return res.json({ contract });
    } catch (err) {
      return sendError(res, err, { handler: "verify/contract" });
    }
  });

  // Step 2: IPFS vs DB JSON comparison
  app.get("/verify/:id/ipfs", readOnlyRateLimit, async (req, res) => {
    try {
      const cred = await getCredentialById(req.params.id);
      if (!cred) {
        return res.status(404).json({ error: "Credential not found" });
      }
      const { contract, ipfs } = await verifyIpfsOnly({
        credentialId: req.params.id,
        dbCredential: cred,
      });
      return res.json({ contract, ipfs });
    } catch (err) {
      return sendError(res, err, { handler: "verify/ipfs" });
    }
  });

  // Cheap metadata for link previews. Database only — no contract, no IPFS.
  // The full /verify/:id runs the three-layer pipeline and takes seconds; a
  // social crawler abandons the request long before it answers.
  app.get("/verify/:id/meta", readOnlyRateLimit, async (req, res) => {
    try {
      const meta = await getCredentialMeta(req.params.id);
      if (!meta) return res.status(404).json({ error: "Credential not found" });

      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600");
      return res.json(meta);
    } catch (err) {
      return sendError(res, err, { handler: "verify/meta" });
    }
  });

  // Declare a domain to prove. Returns the TXT record to publish; the proof
  // then verifies itself on every read, with nothing for us to approve.
  //
  // Open to the entity's own API key as well as to an admin: the point of a
  // domain proof is that it needs no gatekeeper, and a claim on a domain you
  // do not control simply never passes.
  // Declaring a domain proof.
  //
  // A proof only ever says "whoever controls this domain published a token tied
  // to this entity" — which is one-directional. Left open, anyone could hang a
  // domain *they* control off someone else's issuer page, where it would read
  // as that issuer's own. That is a phishing surface, not a harmless claim.
  //
  // So the open path is narrowed to confirming what the entity already asserts:
  // if the domain matches the website on record, no credentials are needed,
  // because nothing new is being introduced. Proving any other domain requires
  // the entity's own API key. Self-service survives where it matters — the
  // issuer publishes the TXT record and checks it themselves.
  //
  // Idempotent: calling it again re-checks, so it doubles as "look again".
  app.post("/entities/:id/proofs", readOnlyRateLimit, async (req, res) => {
    try {
      const entity = await getEntityById(req.params.id);
      if (!entity) return res.status(404).json({ error: "Entity not found" });

      const requested = normalizeDomain(req.body?.domain);
      if (!requested) {
        return res.status(400).json({ error: "A valid domain is required, e.g. example.com" });
      }

      const onRecord = normalizeDomain(entity.website);
      if (requested !== onRecord) {
        const auth = (req.get("Authorization") || "").replace(/^Bearer\s+/i, "");
        const key = auth ? await getByPlainKey(auth) : null;
        const allowed = (auth && auth === process.env.ADMIN_SECRET) || key?.entity_id === req.params.id;
        if (!allowed) {
          return res.status(403).json({
            error: "Domain not authorized for this entity",
            code: "domain_not_authorized",
            message: onRecord
              ? `Only ${onRecord} can be proven without credentials, since it is the website on record for this issuer. Use this entity's API key to prove a different domain.`
              : "This issuer has no website on record yet. Use this entity's API key to prove a domain.",
          });
        }
      }

      return res.status(201).json(await declareProof(req.params.id, requested));
    } catch (err) {
      return sendError(res, err, { handler: "entities/proofs" });
    }
  });

  // Public, and only what currently holds. Reproducible without us: resolve the
  // TXT record on the domain and compare it to expected_record.
  app.get("/entities/:id/proofs", readOnlyRateLimit, async (req, res) => {
    try {
      const proofs = await verifyEntityProofs(req.params.id);
      return res.json({ entity_id: req.params.id, proofs: proofs.filter((p) => p.verified) });
    } catch (err) {
      return sendError(res, err, { handler: "entities/proofs/list" });
    }
  });

  app.get("/entities/:id", readOnlyRateLimit, async (req, res) => {
    try {
      const entity = await getEntityById(req.params.id);
      if (!entity) {
        return res.status(404).json({ error: "Entity not found" });
      }

      // Same bar as a credential: reviewed by us *and* proven by DNS.
      const VERIFIED_STATUSES = ["individual_verified", "organization_verified"];
      const reviewed = VERIFIED_STATUSES.includes(entity.status);

      // What this issuer has actually done is as much a part of its profile as
      // what we checked about it — an issuer with thousands of credentials over
      // months reads differently from one registered yesterday.
      const [proofsRaw, issuedCount, firstIssued] = await Promise.all([
        verifyEntityProofs(entity.id),
        supabase
          .from("credentials")
          .select("id", { count: "exact", head: true })
          .eq("issuer_entity_id", entity.id)
          .then(({ count }) => count ?? 0, () => null),
        supabase
          .from("credentials")
          .select("created_at")
          .eq("issuer_entity_id", entity.id)
          .order("created_at", { ascending: true })
          .limit(1)
          .then(({ data }) => data?.[0]?.created_at ?? null, () => null),
      ]);

      const proofs = proofsRaw.filter((p) => p.verified);
      const isVerified = reviewed && proofs.length > 0;

      return res.json({
        proofs,
        verification_level: !reviewed ? "none" : isVerified ? "verified" : "reviewed",
        credentials_issued: issuedCount,
        first_issued_at: firstIssued,
        entity,
        id: entity.id,
        display_name: entity.display_name,
        slug: entity.slug,
        website: entity.website,
        logo_url: entity.logo_url,
        status: entity.status,
        is_verified: isVerified,
        email_verified: entity.email_verified,
        last_verified_at: entity.last_verified_at,
        created_at: entity.created_at,
        updated_at: entity.updated_at,
      });
    } catch (err) {
      return sendError(res, err, { handler: "entity" });
    }
  });

  app.post("/entities/:id/verificationRequests", async (req, res) => {
    try {
      const entityId = req.params.id;
      const { type, form } = req.body || {};

      if (!entityId) {
        return res.status(400).json({ error: "entityId is required" });
      }
      if (type !== "organization" && type !== "individual") {
        return res.status(400).json({ error: "type must be 'organization' or 'individual'" });
      }
      if (!form || typeof form !== "object") {
        return res.status(400).json({ error: "form payload is required" });
      }

      const priceUsd = ENTITY_VERIFICATION_PRICE_USD;

      const txHash = res.getHeader("X-PAYMENT-RESPONSE") || null;
      const networkKey = req.get("x-payment-network")
        ?? process.env.X402_NETWORKS?.split(",")[0]?.trim()
        ?? "base";
      const explorerTxUrl = txHash && CHAIN_CONFIG[networkKey]
        ? CHAIN_CONFIG[networkKey].explorerTxUrl(txHash)
        : null;

      const request = await createVerificationRequest(entityId, type, form, {
        price_usd: priceUsd,
        currency: "USDC",
        network: networkKey,
        tx_hash: txHash,
        tx_explorer_url: explorerTxUrl,
      });

      // Someone just paid and is now waiting on a human. Without this the only
      // way to notice was querying the database, so a request could sit unseen
      // for days. Best-effort: a failed notification must not fail the request
      // they already paid for.
      const entity = await getEntityById(entityId).catch(() => null);
      sendTelegramAlert(
        "verification_request",
        [
          "🔔 New verification request",
          `Entity: ${entity?.display_name ?? entityId} (${type})`,
          `Domain: ${form.website ?? "—"}`,
          `Contact: ${form.contactName ?? "—"} <${form.contactEmail ?? "—"}> · ${form.role ?? "—"}`,
          `Paid: ${priceUsd} USDC${txHash ? ` · ${explorerTxUrl ?? txHash}` : ""}`,
          `Review: ${baseUrl}/entities/${entityId}`,
        ].join("\n")
      ).catch((err) => console.warn("[verificationRequests] telegram alert failed:", err.message));

      return res.status(201).json({
        request,
      });
    } catch (err) {
      return sendError(res, err, { handler: "entities/verificationRequests" });
    }
  });

  // ── Admin: approve entity verification ──────────────────────────────────
  app.post("/admin/entities/:id/verify", async (req, res) => {
    const adminSecret = process.env.ADMIN_SECRET;
    const authHeader = req.get("Authorization") || "";
    if (!adminSecret || authHeader !== `Bearer ${adminSecret}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const entityId = req.params.id;
      const { type, wallets, request_id } = req.body || {};

      if (type !== "organization" && type !== "individual") {
        return res.status(400).json({ error: "type must be 'organization' or 'individual'" });
      }
      if (!request_id && (!Array.isArray(wallets) || wallets.length === 0)) {
        return res.status(400).json({ error: "provide request_id (wallets will be read from the request) or an explicit wallets[] array" });
      }

      const result = await approveEntity({ entityId, type, wallets, requestId: request_id });
      return res.json(result);
    } catch (err) {
      return sendError(res, err, { handler: "admin/verify" });
    }
  });

  // ── Admin: manage issuer authorizations ─────────────────────────────────
  app.post("/admin/issuer-authorizations", async (req, res) => {
    const adminSecret = process.env.ADMIN_SECRET;
    const authHeader = req.get("Authorization") || "";
    if (!adminSecret || authHeader !== `Bearer ${adminSecret}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const { issuer_entity_id, platform_entity_id, status } = req.body || {};

      if (!issuer_entity_id || !platform_entity_id) {
        return res.status(400).json({ error: "issuer_entity_id and platform_entity_id are required" });
      }
      if (!["pending", "approved", "revoked"].includes(status)) {
        return res.status(400).json({ error: "status must be 'pending', 'approved', or 'revoked'" });
      }

      const result = await upsertIssuerAuthorization(issuer_entity_id, platform_entity_id, status);
      return res.json(result);
    } catch (err) {
      return sendError(res, err, { handler: "admin/issuer-authorizations" });
    }
  });

  // ── Admin: API keys (prepaid credits for institutions, no crypto) ─────────
  const requireAdmin = (req, res, next) => {
    const adminSecret = process.env.ADMIN_SECRET;
    const authHeader = req.get("Authorization") || "";
    if (!adminSecret || authHeader !== `Bearer ${adminSecret}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  };

  app.post("/admin/api-keys", requireAdmin, async (req, res) => {
    try {
      const { entity_id, initial_credits, name } = req.body || {};
      if (!entity_id) {
        return res.status(400).json({ error: "entity_id is required" });
      }
      const credits = Math.max(0, Number(initial_credits) ?? 0);
      const key = await createKey(entity_id, credits, name || null);
      return res.status(201).json({
        id: key.id,
        entity_id: key.entity_id,
        name: key.name,
        credits_balance: key.credits_balance,
        api_key: key.secret,
        message: "Store the api_key securely. It is shown only once.",
      });
    } catch (err) {
      return sendError(res, err, { handler: "admin/api-keys" });
    }
  });

  app.get("/admin/api-keys", requireAdmin, async (_req, res) => {
    try {
      const keys = await listKeys();
      return res.json(keys);
    } catch (err) {
      return sendError(res, err, { handler: "admin/api-keys list" });
    }
  });

  app.patch("/admin/api-keys/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { add_credits } = req.body || {};
      const amount = Math.max(0, Number(add_credits) ?? 0);
      if (amount === 0) {
        return res.status(400).json({ error: "add_credits must be a positive number" });
      }
      await addCredits(id, amount);
      const { data } = await supabase.from("api_keys").select("credits_balance").eq("id", id).single();
      return res.json({ id, credits_balance: data?.credits_balance ?? 0 });
    } catch (err) {
      return sendError(res, err, { handler: "admin/api-keys patch" });
    }
  });

  // ── Credential management (API key of the issuing entity) ─────────────

  app.get("/credentials", readOnlyRateLimit, requireCaller(), async (req, res) => {
    try {
      // An admin has no entity of its own, so it names one.
      const entityId = req.caller.kind === "admin" ? req.query.entity_id : req.caller.entityId;
      if (!UUID_RE.test(String(entityId || ""))) {
        return res.status(400).json({ error: "entity_id (UUID) is required with the admin secret" });
      }
      const { status, q, context, from, to, limit, offset } = req.query;
      return res.json(
        await listCredentials({ entityId, status, q, context, from, to, limit, offset }, baseUrl),
      );
    } catch (err) {
      return sendError(res, err, { handler: "credentials list", entity_id: req.caller?.entityId });
    }
  });

  // Irreversible, so it asks for { "confirm": true } rather than trusting that a
  // POST to this path was meant. Repeating it is safe: an already revoked
  // credential answers 200 with already_revoked: true and sends nothing.
  app.post("/credentials/:id/revoke", readOnlyRateLimit, requireCaller(), async (req, res) => {
    try {
      if (req.body?.confirm !== true) {
        return res.status(400).json({
          error: 'Revocation is permanent. Send { "confirm": true } to proceed.',
          code: "confirmation_required",
        });
      }
      const result = await revokeCredential({
        credentialId: req.params.id,
        caller: req.caller,
        reason: req.body?.reason,
      });
      return res.json(result);
    } catch (err) {
      if (err?.code === "revoke_chain_failed") {
        console.error(`[error] ${JSON.stringify({ request_id: req.id, credential_id: req.params.id, cause: err.cause?.message })}`);
        return res.status(503).set("Retry-After", "10").json({
          error: "Could not revoke the credential on-chain right now. Nothing changed — retry in a few seconds.",
          code: "chain_unavailable",
          retryable: true,
          request_id: req.id,
        });
      }
      return sendError(res, err, { handler: "credentials revoke", credential_id: req.params.id });
    }
  });

  // ── Public quote calculator ────────────────────────────────────────────
  app.use("/quotes", createQuotesRouter());

  // ── Dashboard (session auth) ───────────────────────────────────────────
  app.use(
    "/app",
    createAppRouter({
      baseUrl,
      frontendUrl: (process.env.FRONTEND_URL || baseUrl).replace(/\/$/, ""),
      skipPayment,
    }),
  );

  // Give someone dashboard access to an entity that already exists — one created
  // before accounts did (Peewah), or one we set up for a client.
  app.post("/admin/entities/:id/members", requireAdmin, async (req, res) => {
    try {
      const entity = await getEntityById(req.params.id);
      if (!entity) return res.status(404).json({ error: "Entity not found" });
      const frontendUrl = (process.env.FRONTEND_URL || baseUrl).replace(/\/$/, "");
      const member = await addMember({
        entityId: entity.id,
        email: req.body?.email,
        role: req.body?.role || "owner",
        redirectTo: `${frontendUrl}/app/auth`,
      });
      await ensurePanelKey(entity.id);
      return res.status(201).json({ entity_id: entity.id, ...member });
    } catch (err) {
      if (err?.status && err?.code) return res.status(err.status).json({ error: err.message, code: err.code });
      return sendError(res, err, { handler: "admin/entities/members" });
    }
  });

  // ── Cron / monitoring ──────────────────────────────────────────────────
  app.use("/cron", createCronRouter());

  // ── Remote MCP (Streamable HTTP) ───────────────────────────────────────
  app.use("/mcp", createMcpRouter());

  app.get("/", readOnlyRateLimit, (_req, res) => {
    res.json({
      name: "HashProof API",
      description: "Issue verifiable credentials with IPFS backup and on-chain registry. Paid endpoints use x402 (USDC).",
      endpoints: {
        "POST /issueCredential": `Paid ($${ISSUE_CREDENTIAL_PRICE_USD} USDC via x402). Issue one credential.`,
        "POST /entities/:id/verificationRequests": `Paid ($${ENTITY_VERIFICATION_PRICE_USD} USDC via x402). Submit a verification request for an entity.`,
      },
    });
  });

  return app;
}
