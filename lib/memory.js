"use strict";
/* =====================================================================
   Durable memory.

   Two jobs. Remember things worth remembering about the wearer, and put
   the right subset of them in front of the model at the right moment.

   Design notes:
   - Facts are extracted after a conversation closes, not during it, so the
     conversation itself never waits on a second model call.
   - Everything is plain text a family member can read, correct, or delete.
     A companion for someone who may be losing capacity should not hold
     opaque state about them.
   - Health facts are stored as reported speech ("says her knee hurts"),
     never as clinical assertion.
   ===================================================================== */

import { db, save, uid } from "./db.js";
import { extract } from "./openai.js";

export const TYPES = ["person", "preference", "health", "routine", "history", "place", "other"];

const EXTRACT_PROMPT = `You maintain the long-term memory of a companion device worn by an older adult.

From the conversation excerpt, extract durable facts worth remembering for months. Return JSON:
{"facts":[{"type":"person|preference|health|routine|history|place|other","subject":"short noun phrase","text":"one sentence, third person","confidence":0.0-1.0}]}

Rules:
- Only things that stay true. "Her son David lives in Perth" yes. "She had toast this morning" no.
- Health facts are recorded as things she SAID, never as fact: "Says her left knee aches in the mornings".
- Never record a diagnosis, a risk assessment, or anything about how she sounded. That is not memory's job.
- Prefer specific over general. "Enjoys the ABC gardening programme on Saturdays" beats "likes television".
- If the excerpt contains nothing durable, return {"facts":[]}. That is a normal and frequent answer.
- Maximum 5 facts per call.`;

const norm = s => (s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();

function similar(a, b) {
  const A = new Set(norm(a).split(/\s+/).filter(Boolean));
  const B = new Set(norm(b).split(/\s+/).filter(Boolean));
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const w of A) if (B.has(w)) hit++;
  return hit / Math.min(A.size, B.size);
}

/* Upsert. A fact that restates one we hold refreshes it rather than piling up
   a near-duplicate, which is what makes the store still readable after a year. */
export function remember({ type, subject, text, confidence = 0.7, source = "conversation" }) {
  if (!text) return null;
  const store = db();
  const t = TYPES.includes(type) ? type : "other";

  const hit = store.memories.find(m =>
    m.type === t && (similar(m.subject, subject) > 0.6 || similar(m.text, text) > 0.75));

  if (hit) {
    hit.text = text;
    hit.confidence = Math.max(hit.confidence, confidence);
    hit.updatedAt = new Date().toISOString();
    hit.seenCount = (hit.seenCount || 1) + 1;
    save();
    return hit;
  }

  const rec = {
    id: uid(), type: t, subject: subject || text.slice(0, 40), text,
    confidence, source, pinned: false, seenCount: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  store.memories.push(rec);
  save();
  return rec;
}

export function forget(id) {
  const store = db();
  const i = store.memories.findIndex(m => m.id === id);
  if (i < 0) return false;
  store.memories.splice(i, 1);
  save();
  return true;
}

export function allMemories() {
  return db().memories.slice().sort((a, b) =>
    (b.pinned - a.pinned) || (b.updatedAt < a.updatedAt ? -1 : 1));
}

/* Retrieval. Keyword overlap rather than embeddings: at a few hundred facts
   this is indistinguishable in quality, costs nothing, and stays debuggable.
   Swap in embeddings when the store passes a thousand rows. */
export function recall(context = "", limit = 24) {
  const store = db();
  const ctx = new Set(norm(context).split(/\s+/).filter(w => w.length > 3));
  const now = Date.now();

  return store.memories
    .map(m => {
      const bag = norm(m.subject + " " + m.text).split(/\s+/);
      let overlap = 0;
      for (const w of bag) if (ctx.has(w)) overlap++;
      const ageDays = (now - Date.parse(m.updatedAt)) / 86400000;
      const score =
        (m.pinned ? 100 : 0) +
        overlap * 3 +
        Math.min(m.seenCount || 1, 5) +
        m.confidence * 2 -
        Math.min(ageDays / 30, 4);
      return { m, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(r => r.m);
}

export function memoryBlock(context = "") {
  const rows = recall(context);
  if (!rows.length) return "You have not learned anything about her yet. Ask, and listen.";
  const by = {};
  for (const m of rows) (by[m.type] ||= []).push(m.text);
  return Object.entries(by)
    .map(([t, list]) => `${t.toUpperCase()}\n` + list.map(x => "  - " + x).join("\n"))
    .join("\n");
}

/* Called after a session closes. Fire and forget. */
export async function harvest(turns) {
  const text = turns
    .filter(t => t.role === "user" || t.role === "assistant")
    .slice(-24)
    .map(t => `${t.role === "user" ? "SHE" : "DEVICE"}: ${t.content}`)
    .join("\n");
  if (text.length < 80) return [];

  const out = await extract([
    { role: "system", content: EXTRACT_PROMPT },
    { role: "user", content: text },
  ]);
  if (!out?.facts?.length) return [];
  return out.facts.map(f => remember({ ...f, source: "conversation" })).filter(Boolean);
}

/* One number per session for the engagement panel. Deliberately coarse:
   a 5-point scale is all the resolution this signal deserves. */
export async function scoreSentiment(turns) {
  const text = turns.filter(t => t.role === "user").map(t => t.content).join("\n").slice(0, 3000);
  if (text.length < 40) return null;
  const out = await extract([
    { role: "system", content: `Rate the overall emotional tone of what this person said. Return {"sentiment": n} where n is -2 (distressed, hopeless), -1 (low, flat), 0 (neutral), 1 (content), 2 (bright, engaged). Judge the content and outlook, not the grammar or fluency.` },
    { role: "user", content: text },
  ]);
  return typeof out?.sentiment === "number" ? out.sentiment : null;
}
