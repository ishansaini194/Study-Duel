import { createClient } from "@supabase/supabase-js";
import webpush from "web-push";
import { lookup as systemLookup } from "node:dns";
import { Agent } from "node:https";
import ipaddr from "ipaddr.js";

type WebhookPayload = {
  type: string;
  table: string;
  schema: string;
  record?: { id?: string } | null;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function constantTimeEqual(left: string, right: string) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a[i] ^ b[i];
  return result === 0;
}

function getSupabaseSecretKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const parsed = JSON.parse(keys);
    if (typeof parsed.default === "string") return parsed.default;
  }
  throw new Error("Supabase service secret is not available to this function.");
}

function isValidPushEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      (!url.port || url.port === "443") &&
      !["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(url.hostname.toLowerCase()) &&
      !/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname);
  } catch {
    return false;
  }
}

function isPublicAddress(address: string) {
  try {
    return ipaddr.process(address).range() === "unicast";
  } catch {
    return false;
  }
}

// Resolve once inside the HTTPS Agent and hand it only public addresses. The
// Agent connects to one of those exact addresses while retaining the URL host
// for TLS SNI/certificate checks, so a second DNS lookup cannot rebind the
// request to a private destination between validation and connection.
function validatedDnsLookup(hostname: string, options: any, callback: any) {
  const resolvedOptions = typeof options === "object" && options ? options : {};
  const done = typeof options === "function" ? options : callback;
  systemLookup(hostname, { all: true, verbatim: true }, (error, records) => {
    if (error) {
      done(error);
      return;
    }

    const addresses = records as Array<{ address: string; family: number }>;
    const family = Number(resolvedOptions.family) || 0;
    const selected = family ? addresses.filter(record => record.family === family) : addresses;
    if (!selected.length || selected.some(record => !isPublicAddress(record.address))) {
      const blocked = new Error("Push endpoint resolved to a non-public IP address.") as Error & { code?: string };
      blocked.code = "EACCES";
      done(blocked);
      return;
    }

    if (resolvedOptions.all) done(null, selected);
    else done(null, selected[0].address, selected[0].family);
  });
}

const pushAgent = new Agent({ lookup: validatedDnsLookup, maxSockets: 4 });

Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const expectedSecret = Deno.env.get("STUDY_DUEL_WEBHOOK_SECRET");
  const suppliedSecret = request.headers.get("x-study-duel-webhook-secret") || "";
  if (!expectedSecret || !constantTimeEqual(suppliedSecret, expectedSecret)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const vapidPublicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const vapidPrivateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const vapidSubject = Deno.env.get("VAPID_SUBJECT");
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    console.error("Web Push VAPID secrets are not configured.");
    return json({ error: "Push sender is not configured" }, 503);
  }

  let payload: WebhookPayload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  if (
    payload.schema !== "public" ||
    payload.table !== "study_duel_notification_events" ||
    !["INSERT", "RETRY"].includes(payload.type) ||
    !payload.record?.id
  ) {
    return json({ error: "Unsupported notification event" }, 400);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  if (!supabaseUrl) return json({ error: "Supabase URL is not configured" }, 503);

  let admin;
  try {
    admin = createClient(supabaseUrl, getSupabaseSecretKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } catch (error) {
    console.error("Could not initialize Supabase admin client:", error);
    return json({ error: "Push sender is not configured" }, 503);
  }

  const { data: event, error: eventError } = await admin
    .from("study_duel_notification_events")
    .select("id,actor_id,recipient_id,actor_name,event_type")
    .eq("id", payload.record.id)
    .maybeSingle();
  if (eventError) {
    console.error("Could not load notification event:", eventError.message);
    return json({ error: "Could not load event" }, 500);
  }
  if (!event) return json({ ok: true, skipped: "event not found" });
  if (event.actor_id === event.recipient_id || !["started", "paused"].includes(event.event_type)) {
    return json({ error: "Invalid notification event" }, 400);
  }

  const { data: duelMembers, error: membersError } = await admin
    .from("duel_members")
    .select("user_id");
  if (membersError) {
    console.error("Could not verify current duel membership:", membersError.message);
    return json({ error: "Could not verify duel membership" }, 500);
  }
  const memberIds = (duelMembers || []).map((member) => member.user_id);
  if (
    memberIds.length !== 2 ||
    !memberIds.includes(event.actor_id) ||
    !memberIds.includes(event.recipient_id)
  ) {
    return json({ ok: true, skipped: "event is not between the two configured duel members" });
  }

  const { data: subscriptions, error: subscriptionError } = await admin
    .from("study_duel_push_subscriptions")
    .select("id,endpoint,p256dh,auth_key")
    .eq("user_id", event.recipient_id);
  if (subscriptionError) {
    console.error("Could not load recipient subscriptions:", subscriptionError.message);
    return json({ error: "Could not load subscriptions" }, 500);
  }
  if (!subscriptions?.length) return json({ ok: true, sent: 0 });

  try {
    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  } catch (error) {
    console.error("VAPID configuration is invalid:", error);
    return json({ error: "Push sender is not configured correctly" }, 503);
  }
  const title = "Study Duel";
  const body = `${event.actor_name} ${event.event_type} studying.`;
  let retryableFailures = 0;

  await Promise.all(subscriptions.map(async (subscription) => {
    if (!isValidPushEndpoint(subscription.endpoint)) {
      const { error } = await admin.from("study_duel_push_subscriptions")
        .delete().eq("id", subscription.id);
      if (error) console.error("Could not remove invalid push endpoint:", error.message);
      return;
    }

    const { data: claimed, error: claimError } = await admin.rpc(
      "claim_study_duel_push_delivery",
      { p_event_id: event.id, p_subscription_id: subscription.id },
    );
    if (claimError) {
      console.error("Could not claim push delivery:", claimError.message);
      retryableFailures++;
      return;
    }
    if (!claimed) return;

    try {
      await webpush.sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth_key },
        },
        JSON.stringify({ title, body, eventId: event.id }),
        { TTL: 3600, urgency: "normal", agent: pushAgent },
      );
      const { error } = await admin.from("study_duel_push_deliveries")
        .update({ status: "sent", sent_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("event_id", event.id)
        .eq("subscription_id", subscription.id)
        .eq("status", "sending");
      if (error) throw error;
    } catch (error) {
      const statusCode = Number((error as { statusCode?: number })?.statusCode);
      const gone = statusCode === 404 || statusCode === 410;
      if (gone) {
        const { error } = await admin.from("study_duel_push_subscriptions")
          .delete().eq("id", subscription.id);
        if (error) console.error("Could not remove expired subscription:", error.message);
      } else {
        retryableFailures++;
      }

      const { error: deliveryError } = await admin.from("study_duel_push_deliveries")
        .update({
          status: gone ? "gone" : "failed",
          updated_at: new Date().toISOString(),
          last_error: String(error).slice(0, 500),
        })
        .eq("event_id", event.id)
        .eq("subscription_id", subscription.id)
        .eq("status", "sending");
      if (deliveryError) {
        console.error("Could not update failed push delivery:", deliveryError.message);
        retryableFailures++;
      }
    }
  }));

  if (retryableFailures) return json({ error: "Some push deliveries failed and can be retried" }, 502);
  return json({ ok: true, subscriptions: subscriptions.length });
});
