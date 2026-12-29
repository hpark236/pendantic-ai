"use strict";
/* =====================================================================
   Tiny JSON-file store. Deliberately dependency-free: this is a single
   wearer per instance, the working set is small, and a file that a human
   can open and read is worth more here than query power.

   Everything is loaded once at boot and written back debounced. If you
   ever run more than one wearer per process, replace this with SQLite
   before you replace anything else.
   ===================================================================== */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(HERE, "..", "data", "store.json");

const EMPTY = {
  profile: {},
  memories: [],      // durable facts about the wearer
  reminders: [],     // one-off and recurring, fired by the scheduler
  turns: [],         // every conversational turn, with per-turn metrics
  sessions: [],      // closed conversation sessions with aggregated metrics
  windows: [],       // multi-day biomarker aggregation windows
  baseline: null,    // frozen enrolment baseline, written once and never rewritten
  notices: [],       // what the family has been shown, and when
  meta: { createdAt: null, lastSeenAt: null, lastInitiatedAt: null },
};

let state = null;
let writeTimer = null;

function load() {
  if (state) return state;
  try {
    state = { ...structuredClone(EMPTY), ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch {
    state = structuredClone(EMPTY);
    state.meta.createdAt = new Date().toISOString();
  }
  return state;
}

function flush() {
  if (!state) return;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);   // rename is atomic on the same filesystem
}

/* Debounced so a burst of turns does not mean a burst of disk writes. */
export function save() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => { writeTimer = null; flush(); }, 400);
}

export function saveNow() {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  flush();
}

export function db() { return load(); }

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

process.on("SIGINT", () => { saveNow(); process.exit(0); });
process.on("SIGTERM", () => { saveNow(); process.exit(0); });
