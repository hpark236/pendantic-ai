"use strict";
/* =====================================================================
   Pendantic speech engine — browser-side acoustic biomarker extraction.

   Runs on raw microphone audio via the Web Audio API (AudioWorklet).
   No network, no model downloads. Extracts, per analysis segment:

     f0Median      median fundamental frequency (Hz)
     pitchVar      F0 variability in semitones (SD) — low = monotone,
                   a hypokinetic-dysarthria (Parkinson's) marker
     perturb       frame-to-frame F0 perturbation, % — a jitter proxy
     ampPerturb    frame-to-frame amplitude perturbation, % — a shimmer proxy
     hnr           mean harmonics-to-noise ratio, dB — voice clarity;
                   drops with hoarseness and slurred articulation
     loudDb        mean voiced level, dBFS — hypophonia trend input
     articRate     syllable-nuclei rate over phonation time, syll/s
     pauseRatio    silent-pause share of the speaking span, %
     voicedSec     seconds of voiced speech the numbers are based on

   Honest limits: frame-based (43 ms) perturbation is a screening proxy,
   not clinical cycle-to-cycle jitter/shimmer from a sustained vowel with
   pitch-mark extraction. Values are for within-person trend comparison,
   never population diagnosis.
   ===================================================================== */

const PendanticSpeech = (() => {

  const FRAME = 2048;               // samples per analysis frame (no overlap)
  const F0_MIN = 70, F0_MAX = 400;  // plausible elderly speech F0 range

  const WORKLET = `
    class PendanticTap extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(${FRAME}); this.n = 0; this.dead = 0; }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (!ch || ch.length === 0) {
          /* The graph is pulling us but the capture is handing over no channels.
             Report it periodically: "the worklet never ran" and "the worklet ran
             but the microphone gave nothing" look identical from the page (no
             frames either way) yet have completely different causes and fixes. */
          if ((this.dead++ % 64) === 0) this.port.postMessage({ silent: true });
          return true;
        }
        this.dead = 0;
        let i = 0;
        while (i < ch.length) {
          const take = Math.min(ch.length - i, ${FRAME} - this.n);
          this.buf.set(ch.subarray(i, i + take), this.n);
          this.n += take; i += take;
          if (this.n === ${FRAME}) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
        }
        return true;
      }
    }
    registerProcessor("pendantic-tap", PendanticTap);
  `;

  /* ---------- per-frame analysis ---------- */
  function analyzeFrame(x, sr) {
    const N = x.length;
    let mean = 0;
    for (let i = 0; i < N; i++) mean += x[i];
    mean /= N;
    let e = 0;
    for (let i = 0; i < N; i++) { const v = x[i] - mean; e += v * v; }
    const rms = Math.sqrt(e / N);
    const db = 20 * Math.log10(rms + 1e-9);

    // normalized autocorrelation over the plausible pitch lag range
    const minLag = Math.floor(sr / F0_MAX), maxLag = Math.min(Math.floor(sr / F0_MIN), N - 2);
    let bestR = 0, bestLag = 0;
    if (rms > 1e-4) {
      for (let lag = minLag; lag <= maxLag; lag++) {
        let num = 0, e1 = 0, e2 = 0;
        for (let i = 0; i < N - lag; i++) {
          const a = x[i] - mean, b = x[i + lag] - mean;
          num += a * b; e1 += a * a; e2 += b * b;
        }
        const r = num / (Math.sqrt(e1 * e2) + 1e-12);
        if (r > bestR) { bestR = r; bestLag = lag; }
      }
    }
    let f0 = null;
    if (bestLag && bestR > 0.35) {
      // parabolic refinement around the peak lag for sub-sample precision
      const rAt = lag => {
        let num = 0, e1 = 0, e2 = 0;
        for (let i = 0; i < N - lag; i++) {
          const a = x[i] - mean, b = x[i + lag] - mean;
          num += a * b; e1 += a * a; e2 += b * b;
        }
        return num / (Math.sqrt(e1 * e2) + 1e-12);
      };
      const rm = rAt(bestLag - 1), rp = rAt(bestLag + 1);
      const denom = rm - 2 * bestR + rp;
      const shift = Math.abs(denom) > 1e-9 ? 0.5 * (rm - rp) / denom : 0;
      f0 = sr / (bestLag + Math.max(-0.5, Math.min(0.5, shift)));
      if (f0 < F0_MIN || f0 > F0_MAX) f0 = null;
    }
    return { rms, db, f0, r: bestR };
  }

  /* ---------- segment summary (retrospective, robust) ---------- */
  const median = a => {
    const s = a.slice().sort((x, y) => x - y);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
  };
  const percentile = (a, p) => {
    const s = a.slice().sort((x, y) => x - y);
    return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null;
  };

  function summarize(frames, frameDur) {
    if (!frames || frames.length < 8) return null;
    const dbs = frames.map(f => f.db);
    const noiseDb = percentile(dbs, 0.1);
    const speechThresh = Math.max(noiseDb + 10, -55);
    frames.forEach(f => {
      f.speech = f.db > speechThresh;
      f.voiced = f.speech && f.f0 != null && f.r > 0.4;
    });

    const voiced = frames.filter(f => f.voiced);
    if (voiced.length < 6) return null;

    // pitch statistics
    const f0s = voiced.map(f => f.f0);
    const f0Median = median(f0s);
    const semis = f0s.map(f => 12 * Math.log2(f / f0Median));
    const semiMean = semis.reduce((a, b) => a + b, 0) / semis.length;
    const pitchVar = Math.sqrt(semis.reduce((a, s) => a + (s - semiMean) ** 2, 0) / semis.length);

    // frame-to-frame perturbation on consecutive voiced frames only
    let pj = [], aj = [];
    for (let i = 1; i < frames.length; i++) {
      if (frames[i].voiced && frames[i - 1].voiced) {
        pj.push(Math.abs(frames[i].f0 - frames[i - 1].f0) / frames[i - 1].f0);
        aj.push(Math.abs(frames[i].rms - frames[i - 1].rms) / (frames[i - 1].rms + 1e-9));
      }
    }
    const perturb = pj.length ? 100 * pj.reduce((a, b) => a + b, 0) / pj.length : null;
    const ampPerturb = aj.length ? 100 * aj.reduce((a, b) => a + b, 0) / aj.length : null;

    // harmonics-to-noise ratio from the normalized autocorrelation peak
    const hnrs = voiced.map(f => {
      const r = Math.min(0.999, Math.max(0.01, f.r));
      return 10 * Math.log10(r / (1 - r));
    });
    const hnr = hnrs.reduce((a, b) => a + b, 0) / hnrs.length;

    const loudDb = voiced.reduce((a, f) => a + f.db, 0) / voiced.length;

    // pause structure inside the speaking span
    const first = frames.findIndex(f => f.speech);
    let last = frames.length - 1;
    while (last > first && !frames[last].speech) last--;
    const span = frames.slice(first, last + 1);
    let pauseFrames = 0, run = 0;
    const minPause = Math.round(0.28 / frameDur);   // >=280 ms of quiet = a pause
    span.forEach(f => {
      if (!f.speech) run++;
      else { if (run >= minPause) pauseFrames += run; run = 0; }
    });
    const pauseRatio = span.length ? 100 * pauseFrames / span.length : null;

    // syllable-nuclei rate: energy-envelope peaks over speech frames
    const env = frames.map(f => f.db);
    const sm = env.map((_, i) =>
      (env[Math.max(0, i - 1)] + env[i] + env[Math.min(env.length - 1, i + 1)]) / 3);
    let peaks = 0, lastPeak = -10;
    for (let i = 1; i < sm.length - 1; i++) {
      if (frames[i].speech && sm[i] > sm[i - 1] && sm[i] >= sm[i + 1] &&
          sm[i] > speechThresh + 3 && i - lastPeak >= 2) { peaks++; lastPeak = i; }
    }
    const speechSec = frames.filter(f => f.speech).length * frameDur;
    const articRate = speechSec > 0.8 ? peaks / speechSec : null;

    const r1 = v => v == null ? null : Math.round(v * 10) / 10;
    return {
      f0Median: Math.round(f0Median),
      pitchVar: r1(pitchVar),
      perturb: r1(perturb),
      ampPerturb: r1(ampPerturb),
      hnr: r1(hnr),
      loudDb: r1(loudDb),
      articRate: r1(articRate),
      pauseRatio: r1(pauseRatio),
      voicedSec: r1(voiced.length * frameDur),
    };
  }

  /* ---------- engine lifecycle ---------- */
  async function create({ onFrame = null, onStatus = null, stream: given = null } = {}) {
    if (!navigator.mediaDevices || !window.AudioWorkletNode) return null;
    let stream, ctx;
    try {
      // Accept a caller-owned stream so a MediaRecorder can share one capture.
      // Two getUserMedia calls on one device works but doubles AGC drift, which
      // would corrupt the loudness baseline.
      stream = given || await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
      });
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
    } catch (e) { return null; }

    const node = new AudioWorkletNode(ctx, "pendantic-tap");
    const mute = ctx.createGain(); mute.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(node);
    node.connect(mute).connect(ctx.destination);

    const sr = ctx.sampleRate, frameDur = FRAME / sr;
    let collecting = false, frames = [], t = 0;

    node.port.onmessage = ev => {
      if (ev.data && ev.data.silent) { if (onStatus) onStatus("no-input"); return; }
      const f = analyzeFrame(ev.data, sr);
      f.t = t; t += frameDur;
      if (collecting) frames.push(f);
      // Raw PCM is passed through as a third argument so a caller can keep its
      // own ring buffer and cut utterances out of it. This is what lets the
      // hands-free mode capture the beginning of a sentence: by the time voice
      // activity is confirmed, the onset is already in the buffer.
      if (onFrame) onFrame(f, frameDur, ev.data);
    };

    /* Browsers create an AudioContext suspended until a user gesture. Callers
       that drive voice-activity detection from onFrame MUST resume it or no
       frames ever arrive: waiting until begin() deadlocks, because begin() is
       what detected speech was supposed to trigger. create() is normally called
       from a click handler, so resume here and let the caller re-resume. */
    if (ctx.state === "suspended") { try { await ctx.resume(); } catch (e) {} }

    return {
      sampleRate: sr,
      frameDur,
      get state() { return ctx.state; },
      // Exposed so the caller can play audio OUT through the same context.
      // HTMLAudioElement playback of blob URLs is unreliable under autoplay
      // policy, and can leave play() pending forever; Web Audio is not.
      get context() { return ctx; },
      async resume() { if (ctx.state === "suspended") { try { await ctx.resume(); } catch (e) {} } return ctx.state; },
      /* Everything needed to explain a silent microphone in plain words rather
         than telling the wearer to "check permissions" when that is not it. */
      diagnostics() {
        const t = stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
        return {
          contextState: ctx.state,
          sampleRate: sr,
          secureContext: window.isSecureContext,
          protocol: location.protocol,
          track: t ? { label: t.label, readyState: t.readyState, muted: t.muted, enabled: t.enabled } : null,
        };
      },
      begin() { frames = []; collecting = true; if (ctx.state === "suspended") ctx.resume(); },
      end() { collecting = false; return summarize(frames, frameDur); },
      rawFrames() { return frames; },
      destroy() {
        collecting = false;
        try { node.disconnect(); } catch (e) {}
        // Only stop tracks we opened ourselves; the caller owns a given stream.
        if (!given) { try { stream.getTracks().forEach(tr => tr.stop()); } catch (e) {} }
        try { ctx.close(); } catch (e) {}
      },
    };
  }

  /* weighted aggregation of several segment summaries (one per task) */
  function aggregate(summaries) {
    const segs = (summaries || []).filter(Boolean);
    if (!segs.length) return null;
    const wsum = segs.reduce((a, s) => a + s.voicedSec, 0);
    if (!wsum) return null;
    const wmean = k => {
      const rows = segs.filter(s => s[k] != null);
      const w = rows.reduce((a, s) => a + s.voicedSec, 0);
      if (!w) return null;
      return Math.round(10 * rows.reduce((a, s) => a + s[k] * s.voicedSec, 0) / w) / 10;
    };
    return {
      f0Median: Math.round(wmean("f0Median")),
      pitchVar: wmean("pitchVar"), perturb: wmean("perturb"),
      ampPerturb: wmean("ampPerturb"), hnr: wmean("hnr"),
      loudDb: wmean("loudDb"), articRate: wmean("articRate"),
      pauseRatio: wmean("pauseRatio"),
      voicedSec: Math.round(wsum * 10) / 10,
    };
  }

  return { create, summarize, aggregate };
})();

if (typeof window !== "undefined") window.PendanticSpeech = PendanticSpeech;
if (typeof module !== "undefined") module.exports = PendanticSpeech;
