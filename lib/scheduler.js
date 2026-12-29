"use strict";
/* =====================================================================
   The temporal layer.

   Two kinds of unprompted behaviour, and they are deliberately different:

   1. Reminders. Precise, promised, must fire. "Take your tablets at 12."
      A missed medication reminder is a real failure, so these are checked
      every tick, survive restarts, and repeat until acknowledged.

   2. Initiations. Fuzzy, social, must NOT feel mechanical. If the device
      opens conversation on a fixed timer it reads as a machine and wear
      compliance dies, which is the exact failure mode that PERS pendants
      have. So these are jittered, quota-limited, waking-hours only, and
      suppressed whenever the wearer has been talking anyway.

   The scheduler decides WHEN and WHY. It never decides what is said; that
   is the model's job, in server.js.
   ===================================================================== */

import { EventEmitter } from "node:events";
import { db, save, uid } from "./db.js";
import { extract } from "./openai.js";

export const bus = new EventEmitter();

/* 5s rather than 15s: "remind me in one minute" should not be able to land 25%
   late. Polling a handful of records this often costs nothing. */
const TICK_MS = 5000;
const SNOOZE_MS = 10 * 60000;
const REPEAT_UNACKED_MS = 8 * 60000;   // an unacknowledged reminder asks again
const MAX_REPEATS = 3;

/* ---------- clock helpers (server local time) ---------- */
const hhmm = s => {
  const [h, m] = (s || "00:00").split(":").map(Number);
  return { h: h || 0, m: m || 0 };
};

function atLocal(date, timeStr) {
  const { h, m } = hhmm(timeStr);
  const d = new Date(date);
  d.setHours(h, m, 0, 0);
  return d;
}

function inWakingHours(now = new Date()) {
  const s = atLocal(now, process.env.WAKING_START || "07:30");
  const e = atLocal(now, process.env.WAKING_END || "21:30");
  return now >= s && now <= e;
}

/* Next wall-clock occurrence of a recurring reminder, in local time. */
function nextOccurrence(rem, from = new Date()) {
  const time = rem.recurTime || "09:00";
  let d = atLocal(from, time);
  if (d <= from) d = new Date(d.getTime() + 86400000);

  if (rem.recur === "weekdays") {
    while (d.getDay() === 0 || d.getDay() === 6) d = new Date(d.getTime() + 86400000);
  } else if (rem.recur === "weekly") {
    const want = rem.recurDay ?? d.getDay();
    while (d.getDay() !== want) d = new Date(d.getTime() + 86400000);
  }
  return d.toISOString();
}

/* ---------- reminder CRUD ---------- */
export function addReminder({ title, body = null, dueAt = null, recur = "none",
                              recurTime = null, recurDay = null, createdBy = "wearer" }) {
  if (!title) return null;
  const store = db();
  // The model returns titles inconsistently cased; the family list looks untidy otherwise.
  const clean = title.trim().replace(/^./, c => c.toUpperCase());
  const rec = {
    id: uid(), title: clean, body, recur, recurTime, recurDay, createdBy,
    status: "pending", repeats: 0, lastFiredAt: null, ackAt: null,
    createdAt: new Date().toISOString(),
    dueAt: dueAt || (recur !== "none" ? nextOccurrence({ recur, recurTime, recurDay }) : null),
  };
  if (!rec.dueAt) return null;
  store.reminders.push(rec);
  save();
  bus.emit("reminders:changed");
  return rec;
}

export function ackReminder(id, action = "done") {
  const store = db();
  const r = store.reminders.find(x => x.id === id);
  if (!r) return null;
  const now = new Date();

  if (action === "snooze") {
    r.dueAt = new Date(now.getTime() + SNOOZE_MS).toISOString();
    r.status = "pending";
    r.repeats = 0;
  } else if (r.recur !== "none") {
    r.ackAt = now.toISOString();
    r.dueAt = nextOccurrence(r, now);
    r.status = "pending";
    r.repeats = 0;
  } else {
    r.status = "done";
    r.ackAt = now.toISOString();
  }
  save();
  bus.emit("reminders:changed");
  return r;
}

export function deleteReminder(id) {
  const store = db();
  const i = store.reminders.findIndex(x => x.id === id);
  if (i < 0) return false;
  store.reminders.splice(i, 1);
  save();
  bus.emit("reminders:changed");
  return true;
}

export const upcoming = (limit = 20) =>
  db().reminders
    .filter(r => r.status !== "done")
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
    .slice(0, limit);

/* ---------- natural language time ----------
   "remind me to water the plants at 8 tomorrow morning" -> structured.
   The model gets the current local time explicitly, because it does not
   otherwise know it and will silently invent one. */
/* Deterministic parser for relative offsets, tried BEFORE the model.

   "Remind me in ten minutes" is the most timing-critical thing anyone will ask
   for and the least ambiguous, so it should not depend on a network round trip
   or on a model doing arithmetic. If this matches we never call the API at all,
   which also makes it instant and free. Anything it does not recognise falls
   through to the model, which handles clock times and recurrence. */
const NUMWORD = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  thirty: 30, forty: 40, fortyfive: 45, forty_five: 45, sixty: 60, couple: 2, few: 3,
};

export function parseRelative(phrase, now = new Date()) {
  const t = (phrase || "").toLowerCase();
  if (/\b(every|each|daily|weekly|weekdays)\b/.test(t)) return null;   // recurrence is the model's job

  let mins = null;
  if (/\bin\s+(half\s+an?\s+hour|a\s+half\s+hour)\b/.test(t)) mins = 30;
  else if (/\bin\s+(three\s+quarters\s+of\s+an\s+hour)\b/.test(t)) mins = 45;
  else if (/\bin\s+(a\s+quarter\s+of\s+an\s+hour)\b/.test(t)) mins = 15;
  else {
    /* Quantifier is optional and may be separated from the unit by "of", so
       "in an hour", "in 20 minutes" and "in a couple of hours" all parse. The
       count is taken from the last word before the unit. */
    const m = t.match(/\bin\s+(?:about\s+|around\s+|roughly\s+)?(?:an?\s+)?((?:[0-9]+|[a-z]+)(?:\s+of)?\s+)?(minute|min|hour|hr)s?\b/);
    if (m) {
      const qual = (m[1] || "").replace(/\s+of\s*$/, "").trim();
      const last = qual.split(/\s+/).filter(Boolean).pop();
      const n = !last ? 1
        : /^[0-9]+$/.test(last) ? Number(last)
        : NUMWORD[last] ?? null;
      if (n) mins = /hour|hr/.test(m[2]) ? n * 60 : n;
    }
  }
  if (mins == null || mins <= 0 || mins > 24 * 60) return null;

  /* Strip the timing clause and the request framing to leave the task itself. */
  let title = phrase
    .replace(/\bin\s+(?:about\s+|around\s+|roughly\s+)?(?:an?\s+)?(?:(?:[0-9]+|[a-z]+)(?:\s+of)?\s+)?(?:minute|min|hour|hr)s?\b/i, "")
    .replace(/\bin\s+(?:half\s+an?\s+hour|a\s+half\s+hour|three\s+quarters\s+of\s+an\s+hour|a\s+quarter\s+of\s+an\s+hour)\b/i, "")
    .replace(/^\s*(?:please\s+)?(?:can you\s+|could you\s+|would you\s+)?remind me\s*(?:to|about|that)?\s*/i, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,\s.]+|[,\s.]+$/g, "")
    .trim();
  if (!title) return null;

  return {
    ok: true,
    title: title.replace(/^./, c => c.toUpperCase()),
    dueAt: new Date(now.getTime() + mins * 60000).toISOString(),
    recur: "none", recurTime: null, recurDay: null,
    via: "relative",
  };
}

export async function parseWhen(phrase, now = new Date()) {
  const quick = parseRelative(phrase, now);
  if (quick) return quick;

  const out = await extract([
    {
      role: "system",
      content: `Convert a spoken reminder request into JSON. The current local date and time is ${now.toString()}.

Return: {"ok":true,"title":"short imperative, no time words","dueAt":"ISO 8601 with timezone offset","recur":"none|daily|weekdays|weekly","recurTime":"HH:MM or null","recurDay":0-6 or null}

Rules:
- RELATIVE offsets are counted from the current time given above. "in 10 minutes" -> dueAt exactly 10 minutes after now. Also handle "in half an hour", "in a couple of hours", "in three quarters of an hour", "shortly" (10 minutes), "in a bit" (15 minutes), "later" (2 hours). Compute the arithmetic carefully and return an absolute timestamp.
- "every morning at 8" -> recur daily, recurTime "08:00", dueAt the next 8am.
- "at 12" with no other detail means the next 12:00 to occur, today if still ahead.
- Vague clock times: morning 09:00, lunchtime 12:30, afternoon 15:00, evening 18:30, night 20:30.
- A relative offset is never recurring unless she also says every day/week.
- title is what to DO: "Take your tablets", "Water the plants". Never include the time.
- If there is no usable time at all, return {"ok":false}.`,
    },
    { role: "user", content: phrase },
  ]);
  if (!out?.ok || !out.dueAt) return null;
  const d = Date.parse(out.dueAt);
  if (!Number.isFinite(d)) return null;
  return { ...out, dueAt: new Date(d).toISOString() };
}

/* ---------- initiation policy ----------
   Returns a reason string, or null for "stay quiet". Everything about this
   function is designed to make the device err toward silence. */
function initiationReason(now = new Date()) {
  const store = db();
  const meta = store.meta;

  if (!inWakingHours(now)) return null;

  const idleMin = meta.lastSeenAt ? (now - Date.parse(meta.lastSeenAt)) / 60000 : Infinity;
  const sinceInit = meta.lastInitiatedAt ? (now - Date.parse(meta.lastInitiatedAt)) / 60000 : Infinity;
  const threshold = Number(process.env.IDLE_INITIATE_MINUTES || 150);

  if (sinceInit < 90) return null;                    // hard cooldown between openers

  const today = now.toDateString();
  const todayCount = (meta.initiationLog || []).filter(t => new Date(t).toDateString() === today).length;
  if (todayCount >= 4) return null;                   // daily quota

  if (idleMin === Infinity) return "first-hello";
  if (idleMin < threshold) return null;

  /* Jitter so it never lands at the same minute two days running. A device that
     speaks at 14:03 every afternoon stops feeling like company. */
  if (Math.random() < 0.45) return null;

  const h = now.getHours();
  if (h < 11) return "morning-check";
  if (h < 15) return "midday-chat";
  if (h < 19) return "afternoon-chat";
  return "evening-check";
}

export function noteSeen() {
  db().meta.lastSeenAt = new Date().toISOString();
  save();
}

export function noteInitiated() {
  const meta = db().meta;
  const now = new Date().toISOString();
  meta.lastInitiatedAt = now;
  meta.initiationLog = [...(meta.initiationLog || []), now].slice(-40);
  save();
}

/* ---------- the tick ---------- */
let timer = null;

function tick() {
  const now = new Date();
  const store = db();

  for (const r of store.reminders) {
    if (r.status === "done") continue;
    const due = Date.parse(r.dueAt);
    if (!Number.isFinite(due) || due > now.getTime()) continue;

    const fired = r.lastFiredAt ? Date.parse(r.lastFiredAt) : 0;
    const isRepeat = r.status === "fired";

    if (isRepeat) {
      if (now.getTime() - fired < REPEAT_UNACKED_MS) continue;
      if (r.repeats >= MAX_REPEATS) {
        /* Stop nagging. A recurring reminder rolls to tomorrow; a one-off is
           left visible for the family rather than silently dropped. */
        if (r.recur !== "none") { r.dueAt = nextOccurrence(r, now); r.status = "pending"; r.repeats = 0; }
        else { r.status = "missed"; }
        save();
        bus.emit("reminders:changed");
        continue;
      }
    }

    r.status = "fired";
    r.lastFiredAt = now.toISOString();
    r.repeats = (r.repeats || 0) + 1;
    save();
    bus.emit("reminder:due", { reminder: r, repeat: r.repeats > 1 });
  }

  const reason = initiationReason(now);
  if (reason) bus.emit("initiate", { reason, at: now.toISOString() });
}

export function start() {
  if (timer) return;
  timer = setInterval(() => { try { tick(); } catch (e) { console.error("[scheduler]", e); } }, TICK_MS);
  tick();
  console.log("[scheduler] running, tick %ds", TICK_MS / 1000);
}

export function stop() { if (timer) clearInterval(timer); timer = null; }
