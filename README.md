# pendantic-ai

The Pendantic companion, running end to end: a voice conversation that remembers,
keeps time, starts talking on its own, and quietly tracks how speech changes over
months.

This is the software half of Pendantic, an eldercare pendant with a conversational
AI companion, fall detection, GPS, and SOS alerts. The hardware lives in a separate
private repo.

The monitoring layer was built against a review of 18 peer-reviewed papers on
speech biomarkers (not included here). Every design decision in it traces to a
specific finding, and the ones that traded accuracy for safety are marked in the
code.

## Run it

```bash
npm install
npm start          # http://localhost:7070
npm test           # biomarker logic, offline, no API calls
```

Configuration lives in `.env`; copy `.env.example` to start. The wearer profile there (`WEARER_NAME`,
`WEARER_SEX`, `WAKING_START`, `WAKING_END`) is not cosmetic: sex feeds the
ageing-drift model and waking hours gate every unprompted behaviour.

| View | Who it is for |
|---|---|
| `/` | The wearer. One green button, large text, spoken replies. |
| `/family` | The guardian. Trend, reminders, and everything the device has remembered. |

## What it does

**Conversation.** Whisper transcribes, the model replies in character, OpenAI TTS
speaks it. Typed input works too, and keeps the linguistic panel intact.

**Memory.** Durable facts are extracted after a conversation closes, deduped
against what is already held, and injected into the next system prompt. The family
can read, add, or delete any of them. Nothing about the wearer is held opaquely.

**Time.** "Remind me to water the plants at 8 tomorrow morning" becomes a scheduled
job through a tool call; the family can add one from the dashboard in the same
plain English. When it comes due the server pushes it over SSE and the device
speaks unprompted. Unacknowledged reminders repeat up to three times and then stop
nagging: recurring ones roll to tomorrow, one-offs are flagged to the family rather
than silently dropped.

**Company.** When it has been quiet for a few hours during waking hours, the device
opens a conversation itself, grounded in something it remembers. It is jittered,
capped at four a day, with a 90 minute cooldown, and suppressed entirely whenever
she has been talking anyway. A companion that speaks on a fixed timer stops feeling
like company, and wear compliance is the entire reason the conversation layer
exists.

**Monitoring.** Every turn yields a Tier 1 linguistic panel from the transcript and
Whisper's segment timings, plus a Tier 2 acoustic panel from `public/engine.js`
running in the browser on the same capture. Turns aggregate into sessions, sessions
into weekly windows, windows into a judgement.

## The monitoring layer, and why it is built to refuse

The review's central number: at the meta-analysed 80% sensitivity / 77% specificity,
monitoring 10,000 people with 5% true prevalence produces 400 true flags and 2,185
false ones. Roughly 85% of everything you surface would be wrong. Everything below
follows from that arithmetic.

**Personal baseline, never a population norm.** Around 30% of over-50s have
measurably altered voices with no pathology at all (Rojas et al.), so absolute
thresholds are meaningless. Each wearer is scored only against herself.

**A frozen baseline that is never rewritten.** Locked after 14 conversations
spanning at least 21 days, then immutable. This is the guard against the review's
nastiest failure mode: a rolling baseline drifts along with a slow decline and
therefore never registers it. Both baselines are computed; the frozen one is what
gradual change is measured against, and disagreement between them is itself
reported as "slowly enough that it would be easy to miss week to week".

**Healthy-ageing drift is subtracted** before scoring, sex-stratified.
`AGEING_DRIFT` in `lib/biomarkers.js` currently holds placeholder magnitudes taken
from the direction of effect in Rojas et al., which is cross-sectional. **These are
not calibrated. Recalibrate from a real cohort before anyone acts on an output.**
The signs are trustworthy; the sizes are not.

**Nothing is scored from one conversation.** A window needs 15 minutes of
accumulated speech before it may contribute (Illner et al. reached best sensitivity
at ~18 minutes over ~9 calls). Under-volume windows are displayed but never judged.

**Specificity is bought with sensitivity.** The gradual-change threshold is z ≥ 2.5,
not 1.96, sustained across three consecutive weekly windows. This throws away real
cases on purpose. A missed flag costs nothing in a product that never promised
detection; a false flag costs the family's trust in every alert after it.

**Length-bias is treated as a bug, not a detail.** `mattr` and `vocabRange` are
moving-average ratios and return `null` below one window rather than falling back
to a raw type-token ratio. A raw fallback would make short turns look lexically
rich, and turn length is itself a decline signal, so the fallback would silently
correlate two features. `repetitionRate` compares against a fixed five prior turns
for the same reason. There are regression tests for all three.

**The output never names a disease.** Four states, and the copy for each is in
`assess()`:

| State | Says | Because |
|---|---|---|
| `learning` | still establishing normal | pre-enrolment, no health signal exists yet |
| `steady` | sounding like themselves | |
| `quieter` | quieter than usual, worth a call | engagement dip: higher base rate than anything neurological, verifiable in one phone call |
| `shift` | changed gradually, mention at the next GP visit | sustained multi-week deviation |
| `sudden` | something sounds different, give them a call | large acute deviation |

`sudden` never says "stroke". Nothing in the literature supports detecting acute
stroke from a wearable microphone, and the one stroke paper in the review excluded
aphasic patients, which is the population that would actually present that way. It
routes to 995 and describes what to look for, and claims nothing.

**Speech cannot see memory.** Heitz et al. put the memory domain at R² = 0.04. No
copy anywhere implies memory monitoring, and the family page says so outright.

**The wearer is never told she is being measured.** The model is instructed never
to comment on her speech, memory, pace, or voice, and if asked directly to say
kindly that it cannot judge that and her doctor can. She is talking to a companion.
That is not a trick: the conversation is worth having on its own, which is the whole
architectural argument for putting a monitor inside one.

## What is missing before this is real

- **Tier 3 articulatory features (VSA/VAI).** Illner found imprecise vowel
  articulation was the most sensitive feature to survive real phone-call noise.
  It needs formant tracking, realistically Praat/Parselmouth server-side.
- **A calibrated drift model.** See above. This is the single biggest gap.
- **Within-person test-retest variance.** The number that actually decides whether
  this detects change in three months or three years, and no paper will supply it.
  Measure it on your own hardware.
- **Subgroup audit.** Sex, age band, accent, native vs non-native speaker.
- **Consent design.** Cognitive decline impairs consent capacity. An always-on
  device monitoring for it in a population that may be losing that capacity is a
  design problem, not a disclaimer.
- **Nothing here runs on the pendant.** Neither the nRF9160 nor the nRF52840 can run
  ASR. This is the phone-class half of the architecture; the pendant does capture,
  VAD, and gating.

## Layout

```
server.js            conversation orchestration, HTTP, SSE
lib/biomarkers.js    the panels, baselines, windows, and the judgement
lib/memory.js        fact extraction, dedupe, retrieval
lib/scheduler.js     reminders, recurrence, initiation policy
lib/openai.js        chat, transcribe, speak
lib/db.js            JSON store
public/index.html    wearer view
public/family.html   guardian view
public/engine.js     acoustic panel, from speech-engine/ with a shared-stream patch
test/                offline regression tests for the biomarker logic
```

`public/engine.js` is a patched copy of the Pendantic speech engine (kept in the
private hardware repo) that accepts a caller-owned MediaStream, so the recorder and
the analyser describe the same audio.
