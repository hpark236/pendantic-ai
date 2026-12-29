"use strict";
/* =====================================================================
   Thin OpenAI wrapper. No SDK: four endpoints, native fetch, so there is
   nothing to keep in step with an SDK major version.
   ===================================================================== */

/* Overridable so this can point at a proxy, a gateway, or Azure, and so an
   outage can be simulated in tests without unplugging anything. */
const BASE = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");

function key() {
  const k = process.env.OPENAI_API_KEY;
  if (!k) throw new Error("OPENAI_API_KEY is not set. Copy .env.example to .env and fill it in.");
  return k;
}

/* Transient failures are the norm, not the exception: a home broadband blip, a
   VPN reconnect, a 429, a 502 from the edge. None of those should cost the
   wearer her sentence, so everything outbound retries with backoff. Genuine
   4xx (bad key, bad request) fails immediately, because retrying will not help. */
const TRANSIENT =
  /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR|socket hang up|aborted|network/i;

export const isOffline = e =>
  !!e && (TRANSIENT.test(e.message || "") && !e.status);

async function withRetry(fn, { tries = 3, base = 500, label = "" } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const retryable =
        (TRANSIENT.test(e.message || "") && !e.status) ||
        e.status === 429 || (e.status >= 500 && e.status < 600);
      if (!retryable || i === tries - 1) throw e;
      const wait = Math.round(base * 2 ** i + Math.random() * 250);
      console.warn("[openai] %s attempt %d/%d failed (%s), retrying in %dms",
        label, i + 1, tries, (e.message || "").slice(0, 90), wait);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw last;
}

async function post(pathname, body, { raw = false, timeoutMs = 45000 } = {}) {
  return withRetry(async () => {
    const res = await fetch(BASE + pathname, {
      method: "POST",
      headers: { "Authorization": `Bearer ${key()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // Without this a stalled socket can hang a conversation turn indefinitely.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = new Error(`OpenAI ${pathname} ${res.status}: ${(await res.text()).slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return raw ? res : res.json();
  }, { label: pathname });
}

/* ---------- chat ---------- */
export async function chat(messages, { model, tools, temperature = 0.7, maxTokens = 500 } = {}) {
  const body = {
    model: model || process.env.CHAT_MODEL || "gpt-4o",
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (tools) { body.tools = tools; body.tool_choice = "auto"; }
  const out = await post("/chat/completions", body);
  return out.choices[0].message;
}

/* Structured extraction. Returns a parsed object, or null rather than throwing,
   because every caller of this is a background nicety and none of them should
   be able to take down a conversation. */
export async function extract(messages, { model, temperature = 0 } = {}) {
  try {
    /* json_object mode is rejected outright unless the word "json" appears
       somewhere in the messages. Enforce it here rather than trusting every
       prompt author to remember: forgetting it fails the whole call with a 400,
       and these run in the background where nobody sees it happen. */
    const msgs = messages.some(m => /json/i.test(m.content || ""))
      ? messages
      : [...messages, { role: "system", content: "Reply with a single JSON object." }];

    const out = await post("/chat/completions", {
      model: model || process.env.UTILITY_MODEL || "gpt-4o-mini",
      messages: msgs,
      temperature,
      response_format: { type: "json_object" },
    });
    return JSON.parse(out.choices[0].message.content);
  } catch (e) {
    console.warn("[openai] extract failed:", e.message);
    return null;
  }
}

/* ---------- speech to text ---------- */
export async function transcribe(audioBuffer, mimeType = "audio/webm") {
  const ext = mimeType.includes("wav") ? "wav"
    : mimeType.includes("mp4") || mimeType.includes("m4a") ? "mp4"
    : mimeType.includes("mpeg") || mimeType.includes("mp3") ? "mp3"
    : "webm";
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: mimeType }), `turn.${ext}`);
  form.append("model", process.env.STT_MODEL || "whisper-1");
  // verbose_json gives segment timings, which the pause metrics depend on.
  form.append("response_format", "verbose_json");

  return withRetry(async () => {
    const res = await fetch(BASE + "/audio/transcriptions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${key()}` },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      const err = new Error(`OpenAI transcribe ${res.status}: ${(await res.text()).slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return res.json();   // { text, duration, segments: [{start,end,text,...}] }
  }, { label: "transcribe" });
}

/* ---------- text to speech ----------
   Delivery matters more than fidelity for this audience. gpt-4o-mini-tts takes
   an `instructions` field that steers tone, pace and warmth, which is the single
   biggest quality difference available; tts-1-hd is the fallback if the account
   cannot reach it, and tts-1 the fallback after that.

   The working configuration is cached after the first success so a degraded
   account does not pay three failed round trips on every single reply. */
const DELIVERY = `Accent: a warm, gentle British accent. Southern English, softly spoken, the way a kind woman in her fifties from the home counties speaks. Not clipped or posh, not regional to the point of caricature.

Speak like a warm, unhurried friend sitting in the same room, not like an assistant or a narrator.

Tone: gentle, affectionate, genuinely interested. A little softer and lower than a customer-service voice.
Pace: relaxed and clearly articulated. Leave natural breathing room at commas and full stops. Never rush.
Warmth: let real feeling through. Smile in the voice on light moments, soften on tender ones.
Never sound brisk, chirpy, clinical, or performative.

The listener is in her late seventies and may have some hearing loss, so keep consonants crisp and do not trail off at the end of sentences.`;

const LADDER = [
  { model: "gpt-4o-mini-tts", instructions: true },
  { model: "tts-1-hd", instructions: false },
  { model: "tts-1", instructions: false },
];

let ttsConfig = null;   // remembered once something works

export async function speak(text, { voice, model } = {}) {
  const v = voice || process.env.TTS_VOICE || "coral";
  const input = text.slice(0, 4000);

  // An explicit model or a previously working one is tried first and alone.
  const chain = model ? [{ model, instructions: model.startsWith("gpt-4o") }]
    : ttsConfig ? [ttsConfig, ...LADDER.filter(c => c.model !== ttsConfig.model)]
    : LADDER;

  let lastErr;
  for (const cfg of chain) {
    try {
      const body = {
        model: cfg.model, voice: v, input, response_format: "mp3",
      };
      if (cfg.instructions) body.instructions = DELIVERY;
      else body.speed = 0.92;   // older models cannot be steered, so just slow down

      const res = await post("/audio/speech", body, { raw: true });
      if (!ttsConfig || ttsConfig.model !== cfg.model) {
        ttsConfig = cfg;
        console.log("[tts] using %s (voice %s)", cfg.model, v);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      // A connection failure is not the model's fault; do not burn the ladder on it.
      if (/fetch failed|ENOTFOUND|ETIMEDOUT|UND_ERR/i.test(e.message)) throw e;
      console.warn("[tts] %s unavailable, falling back: %s", cfg.model, e.message.slice(0, 120));
    }
  }
  throw lastErr;
}
