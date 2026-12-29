/* Offline checks of the pure logic: no API calls, no server. */
import {
  turnMetrics, sessionMetrics, buildWindows, freezeBaseline, rollingBaseline,
  assess, mattr, panelScore,
} from "../lib/biomarkers.js";

let fails = 0;
const ok = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) fails++;
};

/* 1. MATTR must not fall with sample length the way raw TTR does.
   Same generative process at two lengths, which is the comparison that matters:
   one person on a quiet day vs the same person on a talkative day. */
/* Alphabetic only: the tokenizer strips digits, so a "w0 w1 w2" vocabulary
   would collapse to a single token and the test would compare a constant
   against itself. */
const vocab = `garden roses morning kitchen window curtain letter parcel doctor sister
brother husband daughter neighbour village harbour cottage weather summer winter
picture record concert dancing walking cooking baking sewing knitting reading
market bakery butcher chemist library station platform carriage journey holiday
seaside mountain valley meadow orchard hedgerow blossom thistle heather bramble
teapot kettle saucer blanket cushion mantel hearth carpet mirror wardrobe
telephone envelope calendar birthday wedding christening funeral service chapel organ
pension savings allowance cardigan slippers spectacles walking crossword puzzle newspaper`
  .trim().split(/\s+/);
const gen = n => Array.from({ length: n }, () => vocab[Math.floor(Math.random() * vocab.length)]);
const s60 = gen(60), s600 = gen(600);
const rawDrop = (new Set(s60).size / 60) - (new Set(s600).size / 600);
ok("raw TTR collapses with length (the bug we are avoiding)", rawDrop > 0.4,
   `drop of ${rawDrop.toFixed(2)}`);

/* Length-stability is a property of the ESTIMATOR, not of any one sample, so
   compare expectations over repeated draws. Testing a single 60-token draw
   against a tight tolerance fails about a quarter of the time purely on
   sampling noise, which is a fact about short samples, not about the code. */
const avg = (n, reps = 40) => {
  let t = 0;
  for (let i = 0; i < reps; i++) t += mattr(gen(n));
  return t / reps;
};
const m60 = avg(60), m600 = avg(600);
ok("MATTR is length-stable in expectation", Math.abs(m60 - m600) < 0.03,
   `E[60]=${m60.toFixed(3)} E[600]=${m600.toFixed(3)}`);

/* And document the variance that motivates the aggregation gate: a single short
   turn is a noisy estimate, which is exactly why nothing is scored per turn. */
const spread = (n, reps = 40) => {
  const xs = Array.from({ length: reps }, () => mattr(gen(n)));
  const m = xs.reduce((a, b) => a + b, 0) / reps;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / reps);
};
const sd60 = spread(60), sd600 = spread(600);
ok("short samples are visibly noisier than long ones (why we aggregate)",
   sd60 > sd600 * 1.5, `sd(60)=${sd60.toFixed(4)} sd(600)=${sd600.toFixed(4)}`);
ok("MATTR refuses turns below one window rather than guessing",
   mattr(gen(10)) === null && mattr(gen(30)) !== null);

/* 1b. vocabRange must be length-stable too: it is a TTR in disguise. */
const vr = ws => turnMetrics(ws.join(" "), null, null, {}, [])?.vocabRange;
ok("vocabRange is length-stable", Math.abs(vr(s60) - vr(s600)) < 0.08,
   `${vr(s60)} vs ${vr(s600)}`);

/* 1c. repetitionRate must not climb just because a session is long. */
const priors = Array.from({ length: 40 }, (_, i) => `some sentence number ${i} about nothing much at all`);
const rEarly = turnMetrics("a completely different remark about the garden roses", null, null, {}, priors.slice(0, 2)).repetitionRate;
const rLate = turnMetrics("a completely different remark about the garden roses", null, null, {}, priors).repetitionRate;
ok("repetitionRate does not inflate with session length", rEarly === rLate, `${rEarly} vs ${rLate}`);

/* 1d. Relative reminder offsets must parse deterministically, with no API call:
   "remind me in ten minutes" is the most timing-critical request there is and
   must not depend on a network round trip. */
const { parseRelative } = await import("../lib/scheduler.js");
const T0 = new Date("2026-08-04T15:00:00+08:00");
const mins = p => { const r = parseRelative(p, T0); return r ? Math.round((Date.parse(r.dueAt) - T0) / 60000) : null; };
for (const [phrase, want] of [
  ["remind me in 10 minutes to take the bread out", 10],
  ["remind me in ten minutes to call David", 10],
  ["remind me in an hour to take my tablets", 60],
  ["remind me in half an hour to turn the oven off", 30],
  ["remind me in a couple of hours about the washing", 120],
  ["remind me in a few minutes to check the post", 3],
  ["remind me in three quarters of an hour to check the roast", 45],
  ["remind me in about 20 minutes that the kettle is on", 20],
  ["remind me in 90 minutes to ring my sister", 90],
]) ok(`relative: "${phrase.slice(10, 40)}" -> +${want}min`, mins(phrase) === want, `got ${mins(phrase)}`);

ok("relative parser strips the timing clause from the title",
   parseRelative("remind me in 10 minutes to take the bread out of the oven", T0).title === "Take the bread out of the oven");
for (const p of ["remind me at 8 tomorrow morning to water the plants",
                 "take my tablets at 12pm every day",
                 "remind me in 5 minutes every day to stretch"])
  ok(`clock times and recurrence defer to the model: "${p.slice(0, 34)}"`, parseRelative(p, T0) === null);

/* 2. turnMetrics produces the Tier 1 panel from a transcript + fake whisper segments. */
const stt = {
  duration: 12,
  segments: [
    { start: 0.0, end: 3.2, text: "I went down to the garden this morning" },
    { start: 4.9, end: 7.1, text: "because the roses needed cutting back" },
    { start: 9.4, end: 12.0, text: "and I sat there a while afterwards" },
  ],
};
const tm = turnMetrics(
  "I went down to the garden this morning because the roses needed cutting back and I sat there a while afterwards",
  stt, { pitchVar: 2.4, loudDb: -28, hnr: 12.5, perturb: 1.2, ampPerturb: 8.0, articRate: 4.1, voicedSec: 8.2 },
  { latencyMs: 900 }, []);
ok("turnMetrics returns a panel", tm && tm.nWords === 21, `nWords=${tm?.nWords}`);
ok("pause metrics derived from whisper segments", tm.meanPauseMs > 1000 && tm.pauseFraction > 0.1,
   `meanPause=${tm.meanPauseMs}ms frac=${tm.pauseFraction}`);
ok("speech rate computed", tm.speechRateWpm > 50 && tm.speechRateWpm < 250, `${tm.speechRateWpm} wpm`);
ok("acoustic panel carried through", tm.pitchVar === 2.4 && tm.hnr === 12.5);

/* 3. Baseline will NOT freeze early, and freezes once enrolment is satisfied. */
const mkSession = (dayOffset, drift = 0, words = 400) => ({
  v: 3,
  ts: Date.UTC(2026, 0, 1) + dayOffset * 86400000,
  nWords: words, nTurns: 8, spokenSec: 1400,
  mattr: 0.72 - drift * 0.02 + (Math.random() - 0.5) * 0.01,
  contentDensity: 0.52 - drift * 0.015 + (Math.random() - 0.5) * 0.01,
  vocabRange: 0.80 - drift * 0.01, syntacticDepth: 14 - drift * 0.4,
  pronounRatio: 0.18 + drift * 0.012, vagueRate: 12 + drift * 1.4,
  fillerRate: 20 + drift * 1.2, repetitionRate: 0.10 + drift * 0.012,
  speechRateWpm: 132 - drift * 3.0, articRate: 4.2 - drift * 0.06,
  pauseFraction: 0.22 + drift * 0.012, meanPauseMs: 640 + drift * 40,
  responseLatency: 900 + drift * 60,
  pitchVar: 2.6 - drift * 0.05, loudDb: -28 - drift * 0.2, hnr: 12 - drift * 0.15,
  perturb: 1.2 + drift * 0.03, ampPerturb: 8 + drift * 0.15,
  selfInitiated: 0.4, socialRefRate: 9, sentiment: 1,
});

const tooFew = Array.from({ length: 8 }, (_, i) => mkSession(i * 2));
ok("baseline refuses to freeze on too few sessions", freezeBaseline(tooFew) === null);

const tooFast = Array.from({ length: 14 }, (_, i) => mkSession(i));   // 14 sessions in 13 days
ok("baseline refuses to freeze on too short a span", freezeBaseline(tooFast) === null);

const enrol = Array.from({ length: 14 }, (_, i) => mkSession(i * 2)); // 14 sessions over 26 days
const frozen = freezeBaseline(enrol);
ok("baseline freezes once enrolment is satisfied", !!frozen, `n=${frozen?.nSessions}`);

/* 4. A stable person stays "steady". */
const stable = [...enrol, ...Array.from({ length: 30 }, (_, i) => mkSession(28 + i * 2))];
let w = buildWindows(stable);
ok("windows are built and scorable", w.length > 5 && w.filter(x => x.scorable).length > 3,
   `${w.length} windows, ${w.filter(x => x.scorable).length} scorable`);
let a = assess(w, frozen, rollingBaseline(stable), { name: "Margaret" });
ok("stable person reads steady", a.level === "steady", `level=${a.level} score=${a.scores?.vsFrozen?.score}`);

/* 5. A genuine sustained decline is caught. */
const declining = [...enrol, ...Array.from({ length: 30 }, (_, i) => mkSession(28 + i * 2, i * 0.5))];
w = buildWindows(declining);
a = assess(w, frozen, rollingBaseline(declining), { name: "Margaret" });
ok("sustained decline is surfaced", a.level === "shift" || a.level === "quieter",
   `level=${a.level} score=${a.scores?.vsFrozen?.score}`);
const copy = a.headline + " " + a.detail + " " + (a.action || "");
ok("output never names a disease",
   !/parkinson|dementia|alzheimer|stroke|cognitive decline|impairment/i.test(copy), a.headline);
ok("output explicitly disclaims being a diagnosis", /not a diagnosis/i.test(copy));

/* 6. A moderate single bad week must NOT trigger a gradual shift: that is what
   the sustained-window gate is for. */
const blip = [...enrol, ...Array.from({ length: 24 }, (_, i) => mkSession(28 + i * 2, i > 21 ? 2.5 : 0))];
w = buildWindows(blip);
a = assess(w, frozen, rollingBaseline(blip), { name: "Margaret" });
ok("a single moderate bad week surfaces nothing", a.level === "steady", `level=${a.level}`);

/* 6b. A large abrupt change SHOULD surface, but only as "check on them". */
const abrupt = [...enrol, ...Array.from({ length: 24 }, (_, i) => mkSession(28 + i * 2, i > 21 ? 9 : 0))];
w = buildWindows(abrupt);
a = assess(w, frozen, rollingBaseline(abrupt), { name: "Margaret" });
ok("a large abrupt change surfaces as sudden", a.level === "sudden", `level=${a.level}`);
ok("the sudden path routes to 995 and never says stroke",
   /995/.test(a.action) && !/stroke/i.test(a.headline + a.detail + a.action));

/* 7. Low speech volume is never scored. */
const quietWindows = buildWindows(enrol.map(s => ({ ...s, spokenSec: 200 })));
ok("under-volume windows are not scorable", quietWindows.every(x => !x.scorable));

/* 8. Pre-enrolment always reports 'learning' and never a health signal. */
const early = assess(buildWindows(tooFew), null, null, { name: "Margaret" });
ok("pre-enrolment reports learning", early.level === "learning", early.headline);

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
