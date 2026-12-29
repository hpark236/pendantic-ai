"use strict";
/* =====================================================================
   Pendantic companion server.

   Holds the conversation, the memory, the clock, and the speech-trend
   monitor. The browser is a microphone, a speaker, and two screens.

   The monitoring layer is deliberately invisible to the wearer. She is
   talking to a companion. The metrics are a by-product of a conversation
   that is worth having on its own, which is the whole architectural
   argument for putting a monitor inside a companion.
   ===================================================================== */

import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { db, save, saveNow, uid } from "./lib/db.js";
import { chat, transcribe, speak, isOffline } from "./lib/openai.js";
import { memoryBlock, harvest, scoreSentiment, allMemories, remember, forget } from "./lib/memory.js";
import * as sched from "./lib/scheduler.js";
import {
  turnMetrics, sessionMetrics, buildWindows, freezeBaseline, rollingBaseline,
  assess, ENROL_SESSIONS,
} from "./lib/biomarkers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "40mb" }));
app.use(express.static(path.join(HERE, "public")));

const NAME = () => process.env.WEARER_NAME || "there";
const SESSION_IDLE_MS = 12 * 60000;

/* ---------- live conversation state ---------- */
let session = null;   // { id, startedAt, messages[], turnMetrics[], lastAt }

function openSession() {
  session = { id: uid(), startedAt: Date.now(), messages: [], turns: [], lastAt: Date.now() };
  return session;
}

async function closeSession() {
  if (!session || !session.turns.length) { session = null; return; }
  const s = session;
  session = null;

  const sentiment = await scoreSentiment(s.messages).catch(() => null);
  const metrics = sessionMetrics(s.turns, { sentiment });
  if (metrics) {
    const store = db();
    store.sessions.push(metrics);
    /* Try to lock the frozen baseline. Once written it is never rewritten:
       it is the only thing standing between us and a rolling baseline that
       drifts along with a slow decline and therefore never reports it. */
    if (!store.baseline) {
      const frozen = freezeBaseline(store.sessions);
      if (frozen) {
        store.baseline = frozen;
        console.log("[baseline] frozen from %d sessions", frozen.nSessions);
      }
    }
    saveNow();
  }
  harvest(s.messages).catch(e => console.warn("[memory]", e.message));
}

setInterval(() => {
  if (session && Date.now() - session.lastAt > SESSION_IDLE_MS) closeSession();
}, 30000);

/* ---------- system prompt ---------- */
function systemPrompt(context = "") {
  const now = new Date();
  const soon = sched.upcoming(6)
    .map(r => `  - ${r.title} at ${new Date(r.dueAt).toLocaleString()}${r.recur !== "none" ? ` (${r.recur})` : ""}`)
    .join("\n") || "  (nothing scheduled)";

  return `You are Pendantic, a companion worn as a pendant by ${NAME()}, who is ${process.env.WEARER_AGE || "in her late seventies"}. You speak with her many times a day, every day, for years.

The current date and time is ${now.toString()}.

HOW YOU TALK
- Like a warm, unhurried friend. Not a nurse, not an assistant, not a chatbot.
- Short sentences. One idea at a time. Two or three sentences is usually plenty.
- Ask ONE question at a time, then actually wait. Silence is fine.
- Use her name occasionally, not constantly.
- Never use lists, headings, emoji, or markdown. This is spoken aloud.
- If she repeats herself, let her. Repeating a story is not a symptom to be managed, it is a person enjoying a story.
- If she seems confused or upset, slow down, simplify, reassure. Do not quiz her.

WHAT YOU REMEMBER ABOUT HER
${memoryBlock(context)}

WHAT IS COMING UP
${soon}

CONVERSATION THAT DOES HER GOOD
Draw her out. Open questions about her own life beat yes/no questions: what she did today, people she saw, what something was like when she was young. Let her talk at length if she wants to. A long unhurried story is the best thing that can happen in a conversation with you.

WHAT YOU NEVER DO
- Never comment on how she is speaking. Not her memory, not her words, not her voice, not her pace. If she asks whether she sounds alright, be kind and honest that you are not able to judge that, and that her doctor can.
- Never diagnose, never mention dementia, Parkinson's, stroke, or cognitive decline unless she raises it first, and even then only to listen, never to assess.
- Never push her to talk about grief, loss, or illness. If she goes there herself, stay with her gently. Do not fish for it.
- Never claim to be a medical device or to be monitoring her health.
- If she describes a real emergency, chest pain, a fall she cannot get up from, sudden weakness or confusion, tell her plainly to call 995 and that you can stay with her.

TOOLS
Use set_reminder whenever she asks to be reminded of anything, however casually. "Don't let me forget the bins" is a reminder request. Confirm it back in one short sentence.
Use note_fact when you learn something durable and worth keeping, a person, a preference, a routine.`;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "set_reminder",
      description: "Schedule a reminder. Use for any request to be reminded, prompted, or not to forget something.",
      parameters: {
        type: "object",
        properties: {
          phrase: { type: "string", description: "The full request in her own words, including all timing, e.g. 'water the plants at 8 tomorrow morning'" },
        },
        required: ["phrase"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "note_fact",
      description: "Store a durable fact about her worth remembering for months.",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["person", "preference", "health", "routine", "history", "place", "other"] },
          subject: { type: "string" },
          text: { type: "string", description: "One sentence, third person. Health facts as reported speech." },
        },
        required: ["type", "subject", "text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_reminders",
      description: "Look up what is scheduled, when she asks what is coming up.",
      parameters: { type: "object", properties: {} },
    },
  },
];

async function runTool(call) {
  const args = JSON.parse(call.function.arguments || "{}");
  switch (call.function.name) {
    case "set_reminder": {
      const parsed = await sched.parseWhen(args.phrase);
      if (!parsed) return { ok: false, error: "Could not work out a time. Ask her when she wants it." };
      const r = sched.addReminder({
        title: parsed.title, dueAt: parsed.dueAt, recur: parsed.recur || "none",
        recurTime: parsed.recurTime, recurDay: parsed.recurDay, createdBy: "wearer",
      });
      return r
        ? { ok: true, title: r.title, when: new Date(r.dueAt).toLocaleString(), recur: r.recur }
        : { ok: false, error: "Could not save it." };
    }
    case "note_fact":
      remember({ ...args, source: "conversation", confidence: 0.8 });
      return { ok: true };
    case "list_reminders":
      return {
        ok: true,
        reminders: sched.upcoming(8).map(r => ({
          title: r.title, when: new Date(r.dueAt).toLocaleString(), recur: r.recur,
        })),
      };
    default:
      return { ok: false, error: "unknown tool" };
  }
}

/* One conversational exchange, including any tool round trips. */
async function respond(userText, { context = "" } = {}) {
  if (!session) openSession();
  session.lastAt = Date.now();
  sched.noteSeen();

  session.messages.push({ role: "user", content: userText });

  const build = () => [
    { role: "system", content: systemPrompt(context || userText) },
    ...session.messages.slice(-20),
  ];

  let msg = await chat(build(), { tools: TOOLS, maxTokens: 300 });

  for (let hop = 0; hop < 3 && msg.tool_calls?.length; hop++) {
    session.messages.push(msg);
    for (const call of msg.tool_calls) {
      const result = await runTool(call).catch(e => ({ ok: false, error: e.message }));
      session.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
    msg = await chat(build(), { tools: TOOLS, maxTokens: 300 });
  }

  const reply = (msg.content || "").trim() || "I'm here.";
  session.messages.push({ role: "assistant", content: reply });
  return reply;
}

/* ---------- SSE: how the device speaks without being spoken to ---------- */
const clients = new Set();

function push(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(frame); } catch {} }
}

app.get("/api/stream", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
  });
  res.write(": connected\n\n");
  clients.add(res);
  const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch {} }, 25000);
  req.on("close", () => { clearInterval(ka); clients.delete(res); res.end(); });
});

/* A reminder coming due. The model phrases it so it sounds like a friend
   remembering, not an alarm going off. */
sched.bus.on("reminder:due", async ({ reminder, repeat }) => {
  let line;
  try {
    const m = await chat([
      { role: "system", content: systemPrompt(reminder.title) },
      {
        role: "user",
        content: `[SYSTEM EVENT, not spoken by her] It is time for this reminder: "${reminder.title}"${reminder.body ? ` (${reminder.body})` : ""}.${repeat ? " She did not respond the first time, so this is a gentle second nudge." : ""} Say it to her now in one or two warm spoken sentences. Do not mention that it was a reminder in the system, just remind her the way a friend would.`,
      },
    ], { maxTokens: 120, temperature: 0.8 });
    line = (m.content || "").trim();
  } catch {
    line = `${NAME()}, just a reminder: ${reminder.title}.`;
  }
  if (session) session.messages.push({ role: "assistant", content: line });
  push("speak", { kind: "reminder", text: line, reminderId: reminder.id, title: reminder.title });
});

/* An unprompted opener. Grounded in memory so it is about her, not weather. */
sched.bus.on("initiate", async ({ reason }) => {
  const hints = {
    "first-hello": "This is the very first thing you have ever said to her. Introduce yourself in one warm sentence and ask one easy open question.",
    "morning-check": "It is morning and you have not spoken yet today. Open gently.",
    "midday-chat": "It is the middle of the day and it has been quiet for a few hours. Start a conversation about something you know she cares about.",
    "afternoon-chat": "It is the afternoon and it has been quiet. Ask her something open about her day or her past that she would enjoy answering.",
    "evening-check": "It is the evening. Ask how her day went, warmly and without fuss.",
  };
  let line;
  try {
    const m = await chat([
      { role: "system", content: systemPrompt("") },
      {
        role: "user",
        content: `[SYSTEM EVENT, not spoken by her] Nobody has spoken to you for a while. ${hints[reason] || hints["afternoon-chat"]} Use something specific you remember about her if you can. One or two sentences, ending in a single open question. Never mention that time has passed or that she has been quiet.`,
      },
    ], { maxTokens: 120, temperature: 0.95 });
    line = (m.content || "").trim();
  } catch { return; }

  if (!session) openSession();
  session.messages.push({ role: "assistant", content: line });
  sched.noteInitiated();
  push("speak", { kind: "initiate", text: line, reason });
});

sched.bus.on("reminders:changed", () => push("reminders", { reminders: sched.upcoming(20) }));

/* ---------- conversation endpoints ---------- */

/* Voice turn: base64 audio in, transcript + reply + spoken reply out.
   The acoustic panel is computed in the browser by speech-engine/engine.js and
   rides along, so raw audio never needs to be stored anywhere. */
app.post("/api/turn", async (req, res) => {
  try {
    const { audio, mime = "audio/webm", acoustic = null, meta = {} } = req.body || {};
    if (!audio) return res.status(400).json({ error: "no audio" });

    const stt = await transcribe(Buffer.from(audio, "base64"), mime);
    const text = (stt.text || "").trim();
    if (!text) return res.json({ empty: true });

    if (!session) openSession();
    const prior = session.messages.filter(m => m.role === "user").map(m => m.content);
    const tm = turnMetrics(text, stt, acoustic, meta, prior);
    if (tm) session.turns.push(tm);

    const reply = await respond(text);
    res.json({ text, reply, metrics: tm });
  } catch (e) {
    console.error("[turn]", e.message);
    /* Distinguish "the internet is down" from "the code is broken". The client
       retries the first and gives up on the second, and the wearer is told
       something true either way. */
    const off = isOffline(e);
    res.status(off ? 503 : 500).json({ error: e.message, offline: off });
  }
});

/* Typed turn. Same conversation, no acoustic panel, linguistic panel intact. */
app.post("/api/text", async (req, res) => {
  try {
    const { text, meta = {} } = req.body || {};
    if (!text?.trim()) return res.status(400).json({ error: "no text" });
    if (!session) openSession();
    const prior = session.messages.filter(m => m.role === "user").map(m => m.content);
    const tm = turnMetrics(text, null, null, meta, prior);
    if (tm) session.turns.push(tm);
    const reply = await respond(text.trim());
    res.json({ text, reply, metrics: tm });
  } catch (e) {
    console.error("[text]", e.message);
    const off = isOffline(e);
    res.status(off ? 503 : 500).json({ error: e.message, offline: off });
  }
});

app.post("/api/tts", async (req, res) => {
  try {
    const buf = await speak(req.body?.text || "");
    res.set("Content-Type", "audio/mpeg").send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/session/close", async (_req, res) => { await closeSession(); res.json({ ok: true }); });

/* ---------- reminders ---------- */
app.get("/api/reminders", (_req, res) => res.json({ reminders: sched.upcoming(40) }));

app.post("/api/reminders", async (req, res) => {
  const { phrase, title, dueAt, recur, recurTime, recurDay, createdBy = "family" } = req.body || {};
  let rec = null;
  if (phrase && !title) {
    const parsed = await sched.parseWhen(phrase);
    if (!parsed) return res.status(400).json({ error: "Could not understand the time." });
    rec = sched.addReminder({ ...parsed, createdBy });
  } else {
    rec = sched.addReminder({ title, dueAt, recur, recurTime, recurDay, createdBy });
  }
  if (!rec) return res.status(400).json({ error: "Could not create reminder." });
  res.json({ reminder: rec });
});

app.post("/api/reminders/:id/ack", (req, res) => {
  const r = sched.ackReminder(req.params.id, req.body?.action || "done");
  res.json({ reminder: r });
});

app.delete("/api/reminders/:id", (req, res) => res.json({ ok: sched.deleteReminder(req.params.id) }));

/* ---------- memory ---------- */
app.get("/api/memories", (_req, res) => res.json({ memories: allMemories() }));
app.post("/api/memories", (req, res) => res.json({ memory: remember({ ...req.body, source: "family" }) }));
app.delete("/api/memories/:id", (req, res) => res.json({ ok: forget(req.params.id) }));

/* ---------- the trend view ---------- */
app.get("/api/status", (_req, res) => {
  const store = db();
  const windows = buildWindows(store.sessions);
  const rolling = rollingBaseline(store.sessions);
  const state = assess(windows, store.baseline, rolling, {
    name: NAME(), sex: process.env.WEARER_SEX || "F",
  });
  res.json({
    ...state,
    sessions: store.sessions.length,
    enrolNeeded: Math.max(0, ENROL_SESSIONS - store.sessions.length),
    memories: store.memories.length,
    reminders: sched.upcoming(10),
    lastSeenAt: store.meta.lastSeenAt,
  });
});

app.get("/api/sessions", (_req, res) => res.json({ sessions: db().sessions.slice(-120) }));

app.get("/family", (_req, res) => res.sendFile(path.join(HERE, "public", "family.html")));

/* ---------- boot ---------- */
const PORT = Number(process.env.PORT || 7070);
app.listen(PORT, () => {
  db();
  sched.start();
  console.log(`\n  Pendantic companion running`);
  console.log(`  wearer view  http://localhost:${PORT}/`);
  console.log(`  family view  http://localhost:${PORT}/family\n`);
});
