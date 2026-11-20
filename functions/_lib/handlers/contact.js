// DeskTerminal contact form — replaces Netlify Forms.
// Stores every submission in Supabase, then emails an alert via Resend.
// If RESEND_API_KEY is absent the submission is still stored, so the form
// keeps working while email is being set up.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD = 5000;

function parseBody(event) {
  const contentType = (event.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(event.body || "{}");
    } catch {
      return {};
    }
  }
  const out = {};
  for (const [key, value] of new URLSearchParams(event.body || "")) out[key] = value;
  return out;
}

function clean(value) {
  return typeof value === "string" ? value.trim().slice(0, MAX_FIELD) : "";
}

async function storeInSupabase(fields) {
  const supabaseUrl = supabaseBase();
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error("Supabase credentials not configured");

  const res = await fetch(`${supabaseUrl}/rest/v1/contact_messages`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(fields),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Supabase insert failed (${res.status}): ${detail.slice(0, 300)}`);
  }
}

async function sendEmailAlert(fields) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { sent: false, reason: "RESEND_API_KEY not set" };

  const to = process.env.CONTACT_TO_EMAIL || "deskterminalfx@gmail.com";
  const from = process.env.CONTACT_FROM_EMAIL || "DeskTerminal <onboarding@resend.dev>";

  const lines = [
    `Name: ${fields.name}`,
    `Email: ${fields.email}`,
    `Phone: ${fields.phone || "—"}`,
    `Country: ${fields.country || "—"}`,
    "",
    fields.message,
    "",
    "—",
    `Received: ${fields.created_at}`,
    fields.page_url ? `Page: ${fields.page_url}` : "",
  ].filter(Boolean);

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [to],
      reply_to: fields.email,
      subject: `DeskTerminal contact — ${fields.name}`,
      text: lines.join("\n"),
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    return { sent: false, reason: `Resend ${res.status}: ${detail.slice(0, 200)}` };
  }
  return { sent: true };
}

import { supabaseBase } from "../supabase.js";

export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  const payload = parseBody(event);

  // Netlify's honeypot equivalent: real users leave this empty.
  if (clean(payload["bot-field"])) {
    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  }

  const fields = {
    name: clean(payload.name),
    email: clean(payload.email),
    phone: clean(payload.phone),
    country: clean(payload.country),
    message: clean(payload.message),
    page_url: clean(payload.page_url),
    user_agent: clean(event.headers["user-agent"]),
    ip_address: clean(event.headers["cf-connecting-ip"]),
    created_at: new Date().toISOString(),
  };

  if (!fields.name || !fields.message || !EMAIL_RE.test(fields.email)) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Please provide a name, a valid email, and a message." }),
    };
  }

  const errors = [];

  try {
    await storeInSupabase(fields);
  } catch (err) {
    errors.push(err.message);
  }

  let email;
  try {
    email = await sendEmailAlert(fields);
  } catch (err) {
    email = { sent: false, reason: err.message };
  }
  if (!email.sent) errors.push(`email: ${email.reason}`);

  if (errors.length === 2) {
    console.error("Contact form failed:", errors.join(" | "));
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Could not send your message." }),
    };
  }

  if (!email.sent) console.warn("Contact stored but email not sent:", email.reason);

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ok: true,
      emailed: email.sent,
      emailError: email.sent ? undefined : email.reason,
    }),
  };
}
