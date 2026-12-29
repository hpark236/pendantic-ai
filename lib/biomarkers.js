"use strict";
/* =====================================================================
   Pendantic biomarker engine.

   Built directly against research/Pendantic Speech Biomarker Research
   Review.pdf. The design rules it imposes, and where each lives:

     Tier 1 linguistic first (Theme 4)      -> turnMetrics(), LING_PANEL
     MATTR, not raw TTR (Heitz)             -> mattr()
     Personal baseline, not population norm -> frozen + rolling baselines
     Frozen enrolment anchor                -> freezeBaseline(), never rewritten
     Subtract healthy-ageing drift (Rojas)  -> AGEING_DRIFT, driftAdjust()
     Aggregate before scoring (Illner)      -> MIN_WINDOW_SPEECH_SEC
     Sustained change only (rule 16)        -> SUSTAIN_WINDOWS
     Buy specificity with sensitivity       -> Z_SHIFT = 2.5, not 1.96
     Never name a disease (rule 13)         -> assess() returns benign copy
     Speech cannot see memory (Theme 7)     -> no memory-domain claim anywhere
     Version-lock the toolchain (Rojas)     -> FEATURE_VERSION

   Everything here answers "has this person changed relative to their own
   past", never "does this person have X".
   ===================================================================== */

/* Bump this if any extraction below changes. A changed extractor invalidates
   every stored baseline, exactly as Rojas et al. found between MDVP and Praat. */
export const FEATURE_VERSION = 3;

/* ---------- tuning ---------- */
export const ENROL_SESSIONS = 14;       // sessions before the frozen baseline locks
export const ENROL_DAYS = 21;           // and it must span at least this long
export const ROLLING_SESSIONS = 30;     // trailing window for the adaptive baseline
export const WINDOW_DAYS = 7;           // one aggregation window
export const MIN_WINDOW_SPEECH_SEC = 900;  // Illner's ~18 min floor, scored per window
export const SUSTAIN_WINDOWS = 3;       // consecutive windows before anything surfaces
export const Z_SHIFT = 2.5;             // gradual-change threshold, tuned for specificity
export const Z_SUDDEN = 4.0;            // acute-deviation threshold, single session
export const Z_QUIET = 2.0;             // engagement dip, lower bar because acting is benign

/* ---------- word lists ---------- */
const FUNCTION_WORDS = new Set(`
a an the this that these those my your his her its our their some any each every no
i me you he she it we they him them us who whom which what whose
is am are was were be been being do does did done have has had having
will would shall should can could may might must
and or but so yet nor if because although though while whereas unless until since
in on at by for with about against between into through during before after above
below to from up down out off over under again further then once here there
of as not very just only also too more most much many few
`.trim().split(/\s+/));

const SUBORDINATORS = new Set(`
because although though while whereas unless until since if when whenever wherever
after before whether that which who whom whose so as though
`.trim().split(/\s+/));

const FILLERS = new Set(["um", "uh", "er", "erm", "ah", "hmm", "mm", "like", "well"]);

const VAGUE = new Set(`
thing things stuff whatsit whatchamacallit thingy someone somebody something
somewhere sometime whatever whoever anything anyone everything place person
`.trim().split(/\s+/));

const PRONOUNS = new Set(`
he she it they him her them his hers its their theirs this that these those
`.trim().split(/\s+/));

/* Reference to other people is the cheapest social-engagement proxy there is,
   and unlike the acoustic panel it is robust to a bad microphone. */
const SOCIAL_MARKERS = new Set(`
mother father mum mom dad son daughter grandson granddaughter grandchild grandchildren
sister brother husband wife friend neighbour neighbor doctor nurse church family
visit visited visiting called phoned spoke talked together lunch dinner
`.trim().split(/\s+/));

/* ---------- healthy-ageing drift ----------
   Expected change per year in a healthy older adult, sex-stratified, from the
   direction of effect in Rojas, Kefalianos & Vogel (2020). Rojas reports
   cross-sectional differences, not longitudinal rates, so these MAGNITUDES ARE
   PLACEHOLDERS. They exist so the subtraction is wired in and testable, not
   because these are the right numbers. Recalibrate from your own cohort before
   any of this is shown to a real family. Sign is more trustworthy than size. */
const AGEING_DRIFT = {
  F: { perturb: +0.06, ampPerturb: +0.10, hnr: -0.22, pitchVar: -0.02, f0Median: -0.55, articRate: -0.015 },
  M: { perturb: +0.05, ampPerturb: +0.09, hnr: -0.20, pitchVar: -0.02, f0Median: +0.60, articRate: -0.015 },
};

/* Panels, weighted per Theme 4: linguistic features outperform acoustic ones,
   and are far less contaminated by healthy vocal ageing. */
export const LING_PANEL = {
  mattr:            { w: 1.0, dir: -1, label: "lexical variety" },
  contentDensity:   { w: 1.0, dir: -1, label: "content density" },
  vocabRange:       { w: 0.8, dir: -1, label: "vocabulary range" },
  syntacticDepth:   { w: 0.8, dir: -1, label: "sentence complexity" },
  pronounRatio:     { w: 0.6, dir: +1, label: "pronoun reliance" },
  vagueRate:        { w: 0.6, dir: +1, label: "vague wording" },
  fillerRate:       { w: 0.5, dir: +1, label: "hesitation" },
  repetitionRate:   { w: 0.5, dir: +1, label: "repetition" },
};

export const TEMPORAL_PANEL = {
  speechRateWpm:    { w: 0.9, dir: -1, label: "speech rate" },
  articRate:        { w: 0.7, dir: -1, label: "articulation rate" },
  pauseFraction:    { w: 0.9, dir: +1, label: "pausing" },
  meanPauseMs:      { w: 0.7, dir: +1, label: "pause length" },
  responseLatency:  { w: 0.6, dir: +1, label: "response delay" },
};

export const ACOUSTIC_PANEL = {
  pitchVar:         { w: 0.6, dir: -1, label: "pitch variation" },
  loudDb:           { w: 0.4, dir: -1, label: "loudness" },
  hnr:              { w: 0.4, dir: -1, label: "voice clarity" },
  perturb:          { w: 0.3, dir: +1, label: "pitch steadiness" },
  ampPerturb:       { w: 0.3, dir: +1, label: "volume steadiness" },
};

export const ENGAGEMENT_PANEL = {
  wordsPerDay:      { w: 1.0, dir: -1, label: "how much is said" },
  turnsPerDay:      { w: 0.8, dir: -1, label: "how often you talk" },
  selfInitiated:    { w: 0.9, dir: -1, label: "starting conversations" },
  socialRefRate:    { w: 0.7, dir: -1, label: "talking about people" },
  sentiment:        { w: 0.6, dir: -1, label: "mood in words" },
};

const FULL_PANEL = { ...LING_PANEL, ...TEMPORAL_PANEL, ...ACOUSTIC_PANEL };

/* ---------- small stats ---------- */
const num = a => a.filter(v => typeof v === "number" && Number.isFinite(v));
export function median(a) {
  const s = num(a).sort((x, y) => x - y);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
/* Median absolute deviation. Robust to the one day someone had a cold, which a
   standard deviation is not. */
export function mad(a) {
  const m = median(a);
  if (m == null) return null;
  const d = median(num(a).map(v => Math.abs(v - m)));
  return d == null ? null : d * 1.4826;
}
const mean = a => { const s = num(a); return s.length ? s.reduce((x, y) => x + y, 0) / s.length : null; };
const round = (v, p = 2) => v == null ? null : Math.round(v * 10 ** p) / 10 ** p;

/* ---------- linguistic extraction ---------- */
const words = t => (t || "").toLowerCase().replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);

/* Crude suffix stemmer. Enough to stop "walk/walks/walked" inflating vocabulary
   range; not enough to be called morphology. */
const stem = w => w.replace(/(ing|edly|ed|ies|es|s|ly)$/, "");

/* Moving-average type-token ratio. Heitz et al. specify this over raw TTR
   because raw TTR falls as sample length rises, so on a chatty day a healthy
   person looks impaired.

   Window of 25 rather than the 50 used on picture-description monologues:
   conversational turns are short, and at 50 most turns would be discarded.

   Below one full window we return null rather than falling back to raw TTR.
   Falling back would be worse than useless here: short turns would yield
   inflated diversity, and turn length is itself one of the decline signals we
   are measuring, so the fallback would silently correlate two features. A
   turn too short to measure is simply not measured; session aggregation is
   word-weighted and skips nulls. */
const MATTR_WINDOW = 25;
export function mattr(ws, window = MATTR_WINDOW) {
  if (ws.length < window) return null;
  let total = 0, n = 0;
  for (let i = 0; i + window <= ws.length; i++) {
    total += new Set(ws.slice(i, i + window)).size / window;
    n++;
  }
  return total / n;
}

function bigrams(t) {
  const w = words(t);
  const out = new Set();
  for (let i = 0; i < w.length - 1; i++) out.add(w[i] + " " + w[i + 1]);
  return out;
}
export function bigramOverlap(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size);
}

/* ---------- per-turn metrics ----------
   text      : Whisper transcript of this turn
   stt       : Whisper verbose_json (segments carry the timing the pauses need)
   acoustic  : one PendanticSpeech segment summary from the browser, or null
   meta      : { latencyMs, initiated } from the client
   priorText : previous turns in this session, for repetition
*/
export function turnMetrics(text, stt = null, acoustic = null, meta = {}, priorText = []) {
  const ws = words(text);
  const n = ws.length;
  if (!n) return null;

  const content = ws.filter(w => !FUNCTION_WORDS.has(w));
  const stems = new Set(content.map(stem));
  const sentences = (text.match(/[^.!?]+[.!?]?/g) || [text]).filter(s => s.trim());

  /* Pause structure straight from Whisper segment boundaries. This is the
     cheapest high-yield feature in the whole review and it needs no DSP. */
  let pauses = [];
  let spokenSec = null;
  if (stt?.segments?.length) {
    const segs = stt.segments;
    for (let i = 1; i < segs.length; i++) {
      const gap = (segs[i].start - segs[i - 1].end) * 1000;
      if (gap >= 250) pauses.push(gap);
    }
    spokenSec = segs[segs.length - 1].end - segs[0].start;
  } else if (stt?.duration) {
    spokenSec = stt.duration;
  }

  const pauseMs = pauses.reduce((a, b) => a + b, 0);
  /* Compare against a FIXED number of recent turns. A max over every prior turn
     would climb through a session purely because there are more chances to
     match, which would read as increasing repetition in anyone who talks a lot. */
  const recent = priorText.slice(-5);
  const repetition = recent.length
    ? Math.max(...recent.map(p => bigramOverlap(text, p)))
    : 0;

  return {
    v: FEATURE_VERSION,
    ts: Date.now(),
    nWords: n,
    spokenSec: round(spokenSec, 1),

    // Tier 1 linguistic
    mattr: round(mattr(ws), 3),
    contentDensity: round(content.length / n, 3),
    /* Same moving-average treatment as MATTR, and for the same reason: this is
       a type-token ratio over content stems, so a raw version would fall with
       turn length. Smaller window because content words are a subset. */
    vocabRange: round(mattr(content.map(stem), 15), 3),
    syntacticDepth: round(
      (n / sentences.length) + 3 * (ws.filter(w => SUBORDINATORS.has(w)).length / n) * 10, 2),
    pronounRatio: round(ws.filter(w => PRONOUNS.has(w)).length / Math.max(1, content.length), 3),
    vagueRate: round(1000 * ws.filter(w => VAGUE.has(w)).length / n, 1),
    fillerRate: round(1000 * ws.filter(w => FILLERS.has(w)).length / n, 1),
    repetitionRate: round(repetition, 3),

    // temporal
    speechRateWpm: spokenSec > 1 ? round(60 * n / spokenSec, 1) : null,
    pauseFraction: spokenSec > 1 ? round(pauseMs / (spokenSec * 1000), 3) : null,
    meanPauseMs: pauses.length ? round(mean(pauses), 0) : null,
    longPauseRate: spokenSec > 1
      ? round(60 * pauses.filter(p => p > 1000).length / spokenSec, 2) : null,
    responseLatency: meta.latencyMs ?? null,

    // Tier 2 acoustic, carried through from the browser engine
    pitchVar: acoustic?.pitchVar ?? null,
    loudDb: acoustic?.loudDb ?? null,
    hnr: acoustic?.hnr ?? null,
    perturb: acoustic?.perturb ?? null,
    ampPerturb: acoustic?.ampPerturb ?? null,
    articRate: acoustic?.articRate ?? null,
    voicedSec: acoustic?.voicedSec ?? null,

    // engagement
    socialRefRate: round(1000 * ws.filter(w => SOCIAL_MARKERS.has(w)).length / n, 1),
    initiated: !!meta.initiated,
  };
}

/* ---------- session aggregation ----------
   Word-weighted, so a two-word "yes" cannot drag a session mean around. */
export function sessionMetrics(turns, extra = {}) {
  const rows = turns.filter(Boolean);
  if (!rows.length) return null;
  const W = rows.reduce((a, r) => a + r.nWords, 0);

  const wmean = k => {
    const have = rows.filter(r => typeof r[k] === "number" && Number.isFinite(r[k]));
    const w = have.reduce((a, r) => a + r.nWords, 0);
    return w ? round(have.reduce((a, r) => a + r[k] * r.nWords, 0) / w, 3) : null;
  };

  const out = { v: FEATURE_VERSION, ts: Date.now(), nWords: W, nTurns: rows.length };
  for (const k of [...Object.keys(FULL_PANEL), "longPauseRate", "socialRefRate", "voicedSec", "spokenSec"]) {
    out[k] = wmean(k);
  }
  out.spokenSec = round(rows.reduce((a, r) => a + (r.spokenSec || 0), 0), 1);
  out.voicedSec = round(rows.reduce((a, r) => a + (r.voicedSec || 0), 0), 1);
  out.selfInitiated = rows.filter(r => r.initiated).length / rows.length;
  out.sentiment = extra.sentiment ?? null;    // scored once per session by the LLM
  return out;
}

/* ---------- windows ----------
   Nothing is ever scored from a single conversation. Illner reached best
   sensitivity at ~18 minutes of aggregated speech; the stroke-dysphagia study
   lifted AUC from 0.80 to 0.91 purely by voting clip-level up to person-level.
   Aggregation is the single cheapest accuracy gain available. */
export function buildWindows(sessions, days = WINDOW_DAYS) {
  if (!sessions.length) return [];
  const ms = days * 86400000;
  const t0 = sessions[0].ts;
  const buckets = new Map();
  for (const s of sessions) {
    const idx = Math.floor((s.ts - t0) / ms);
    if (!buckets.has(idx)) buckets.set(idx, []);
    buckets.get(idx).push(s);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([idx, rows]) => {
    const W = rows.reduce((a, r) => a + r.nWords, 0);
    const wmean = k => {
      const have = rows.filter(r => typeof r[k] === "number" && Number.isFinite(r[k]));
      const w = have.reduce((a, r) => a + r.nWords, 0);
      return w ? round(have.reduce((a, r) => a + r[k] * r.nWords, 0) / w, 3) : null;
    };
    const out = { idx, from: rows[0].ts, to: rows[rows.length - 1].ts, nSessions: rows.length, nWords: W };
    for (const k of Object.keys(FULL_PANEL)) out[k] = wmean(k);
    out.sentiment = wmean("sentiment");
    out.socialRefRate = wmean("socialRefRate");
    out.spokenSec = round(rows.reduce((a, r) => a + (r.spokenSec || 0), 0), 1);
    out.wordsPerDay = round(W / days, 1);
    out.turnsPerDay = round(rows.reduce((a, r) => a + r.nTurns, 0) / days, 2);
    out.selfInitiated = round(mean(rows.map(r => r.selfInitiated)), 3);
    /* The gate from Illner. Below this, the window exists for display but is
       never allowed to contribute to a judgement. */
    out.scorable = out.spokenSec >= MIN_WINDOW_SPEECH_SEC;
    return out;
  });
}

/* ---------- baselines ---------- */
const ALL_KEYS = [...Object.keys(FULL_PANEL), ...Object.keys(ENGAGEMENT_PANEL)];

function summarise(rows) {
  const out = {};
  for (const k of ALL_KEYS) {
    const vals = num(rows.map(r => r[k]));
    if (vals.length >= 3) out[k] = { m: round(median(vals), 4), s: round(mad(vals), 4), n: vals.length };
  }
  return out;
}

/* The frozen baseline is written exactly once and then treated as immutable.
   This is the guard against the review's nastiest failure mode: a rolling
   baseline drifts along with a slow decline and therefore never sees it. */
export function freezeBaseline(sessions) {
  if (sessions.length < ENROL_SESSIONS) return null;
  const span = (sessions[ENROL_SESSIONS - 1].ts - sessions[0].ts) / 86400000;
  if (span < ENROL_DAYS) return null;
  const rows = sessions.slice(0, ENROL_SESSIONS);
  return {
    v: FEATURE_VERSION,
    frozenAt: new Date().toISOString(),
    fromTs: rows[0].ts,
    toTs: rows[rows.length - 1].ts,
    nSessions: rows.length,
    stats: summarise(rows),
  };
}

export const rollingBaseline = sessions =>
  sessions.length < 5 ? null : { stats: summarise(sessions.slice(-ROLLING_SESSIONS)) };

/* Subtract the change a healthy person of this age and sex would show anyway.
   Rojas et al: roughly 30% of over-50s have measurably altered vocal function
   with no pathology at all, so an un-adjusted acoustic trend is mostly ageing. */
function driftAdjust(key, baseValue, yearsElapsed, sex) {
  const rate = AGEING_DRIFT[sex === "M" ? "M" : "F"][key];
  if (rate == null || baseValue == null) return baseValue;
  return baseValue + rate * yearsElapsed;
}

/* Robust z of an observed value against a baseline entry. */
function zOf(value, entry) {
  if (value == null || !entry || entry.s == null) return null;
  const s = Math.max(entry.s, Math.abs(entry.m) * 0.02 + 1e-6);   // floor stops divide-by-tiny
  return (value - entry.m) / s;
}

/* Composite deviation across a panel, signed so positive always means
   "in the direction of concern", and weighted by the panel weights. */
export function panelScore(window, baseline, panel, { sex = "F", yearsElapsed = 0 } = {}) {
  if (!baseline?.stats) return null;
  let num_ = 0, den = 0;
  const parts = [];
  for (const [k, spec] of Object.entries(panel)) {
    const entry = baseline.stats[k];
    if (!entry) continue;
    const adjusted = { ...entry, m: driftAdjust(k, entry.m, yearsElapsed, sex) };
    const z = zOf(window[k], adjusted);
    if (z == null) continue;
    const signed = z * spec.dir;
    parts.push({ key: k, label: spec.label, z: round(signed, 2) });
    num_ += signed * spec.w;
    den += spec.w;
  }
  if (!den) return null;
  parts.sort((a, b) => b.z - a.z);
  return { score: round(num_ / den, 2), parts, n: parts.length };
}

/* ---------- the judgement ----------
   Returns display state for the family. Every string here is deliberately
   about change and about action, never about a condition. */
export function assess(windows, frozen, rolling, opts = {}) {
  const scorable = windows.filter(w => w.scorable);
  const latest = windows[windows.length - 1] || null;

  const base = {
    version: FEATURE_VERSION,
    windows: windows.length,
    scorableWindows: scorable.length,
    enrolled: !!frozen,
    latest,
  };

  if (!frozen) {
    return {
      ...base, level: "learning",
      headline: "Still learning what normal sounds like",
      detail: `Pendantic needs about ${ENROL_SESSIONS} conversations across ${ENROL_DAYS} days before it can tell an ordinary day from an unusual one. Nothing here is a health signal yet.`,
      action: null,
    };
  }

  const years = frozen.toTs ? (Date.now() - frozen.toTs) / (365.25 * 86400000) : 0;
  const ctx = { sex: opts.sex || "F", yearsElapsed: years };

  const vsFrozen = scorable.map(w => ({ w, s: panelScore(w, frozen, FULL_PANEL, ctx) })).filter(r => r.s);
  const vsRolling = rolling ? scorable.map(w => ({ w, s: panelScore(w, rolling, FULL_PANEL, ctx) })).filter(r => r.s) : [];
  const engage = scorable.map(w => ({ w, s: panelScore(w, frozen, ENGAGEMENT_PANEL, ctx) })).filter(r => r.s);

  const tail = arr => arr.slice(-SUSTAIN_WINDOWS);
  const sustained = arr => arr.length >= SUSTAIN_WINDOWS && tail(arr).every(r => r.s.score >= Z_SHIFT);
  const latestScore = arr => arr.length ? arr[arr.length - 1].s : null;

  const out = {
    ...base,
    scores: {
      vsFrozen: latestScore(vsFrozen),
      vsRolling: latestScore(vsRolling),
      engagement: latestScore(engage),
    },
    trend: vsFrozen.map(r => ({ to: r.w.to, score: r.s.score })),
  };

  /* Acute: one window far outside the personal baseline. The review is explicit
     that nothing in the literature supports detecting a stroke from a wearable
     microphone, so this says "check on them" and nothing more. Aphasia would
     break the transcript pipeline before it reached this code anyway. */
  const acute = latestScore(vsRolling);
  if (acute && acute.score >= Z_SUDDEN) {
    return {
      ...out, level: "sudden",
      headline: `Something sounds different right now`,
      detail: `${opts.name || "She"} is speaking quite differently today compared with the last few weeks. This is often something ordinary such as a cold, tiredness, a new medication or a bad night. It is worth a phone call to check.`,
      action: "Give them a call now. If they seem confused, weak, or their face or speech has changed suddenly, call 995.",
      drivers: acute.parts.filter(p => p.z >= 1.5).slice(0, 3),
    };
  }

  /* Engagement dip. Higher base rate than anything neurological, verifiable in
     one phone call, and acting on a false positive costs a phone call and
     produces a phone call. Lower threshold is justified by that asymmetry. */
  const eng = latestScore(engage);
  const engSustained = engage.length >= 2 && engage.slice(-2).every(r => r.s.score >= Z_QUIET);
  if (eng && engSustained) {
    return {
      ...out, level: "quieter",
      headline: `${opts.name || "She"} has been quieter than usual`,
      detail: `Over the past couple of weeks there has been less conversation than normal, and fewer chats started by ${opts.name || "her"}. This often tracks mood, sleep, pain, or simply having had less company than usual.`,
      action: "A visit or a longer call is the best thing here. If it has lasted more than a few weeks, mention it to the GP.",
      drivers: eng.parts.filter(p => p.z >= 1.0).slice(0, 3),
    };
  }

  /* Gradual shift. Requires SUSTAIN_WINDOWS consecutive windows over threshold,
     which is where most of the false-positive suppression comes from. */
  if (sustained(vsFrozen)) {
    const s = latestScore(vsFrozen);
    const rollingAbsorbed = latestScore(vsRolling);
    const slow = rollingAbsorbed && rollingAbsorbed.score < Z_SHIFT / 2;
    return {
      ...out, level: "shift",
      headline: "Speech patterns have shifted gradually",
      detail: `Compared with ${opts.name || "her"} own pattern from when Pendantic started, several things about how ${opts.name || "she"} speaks have changed steadily over ${SUSTAIN_WINDOWS * WINDOW_DAYS} days or more` +
        (slow ? ", slowly enough that it would be easy to miss week to week." : ".") +
        ` This is not a diagnosis and it is not an emergency. Many ordinary things cause it, including low mood, hearing changes, new dentures, medication, and simply getting older.`,
      action: "Worth mentioning at the next GP appointment. Bring this trend view with you.",
      drivers: s.parts.filter(p => p.z >= 1.5).slice(0, 4),
    };
  }

  return {
    ...out, level: "steady",
    headline: "Sounding like themselves",
    detail: scorable.length
      ? `Speech and conversation are tracking ${opts.name || "her"} usual pattern.`
      : `Not enough conversation in the last while to say much. Pendantic needs about ${Math.round(MIN_WINDOW_SPEECH_SEC / 60)} minutes of talking per week before it will judge anything.`,
    action: null,
  };
}
