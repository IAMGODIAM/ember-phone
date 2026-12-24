// Ember on the phone — Cloudflare Worker + Durable Object port of the
// Python ember-phone server (the behavior contract). Insurance lane
// 2026-12-17: seat egress down, Worker egress is Cloudflare's.
//
// Endpoints:
// - POST /voice?secret=        Twilio webhook -> ConversationRelay TwiML
// - POST /relay-ended?secret=  Connect action -> failover/closing TwiML
// - POST /status?secret=       TwiML App status callback -> 200 empty
// - GET  /relay?secret=        WebSocket upgrade -> RelayCall DO
// - GET  /stream?secret=       Media Streams WS -> StreamCall DO (flag)
// - POST /stream-ended?secret= Stream Connect action -> Relay failover
// - GET|POST /enroll/<token>   one-time keys+passphrase+phone paste
// - POST /mint/<token>         Worker-mint child key provider->KV
// - GET  /health               {"ok":true}
// - GET  /health/deep?secret=  Groq first-token probe (P3 instrument)
// - GET  /bootstrap?nonce=     one-time secret generation (KV empty only)
// - GET|POST /keydrop/<token>  one-time Groq key paste (Chairman)
// - GET  /setup/<token>        one-time TwiML App URL copy page (expires)
//
// Secrets live only in KV (EMBER_SECRETS): relay_secret, groq_api_key,
// keydrop_token. Values are generated/pasted in-Worker; the deploying
// agent never sees them. Secret-gated routes fail closed. URLs carrying
// the secret are never logged.

// Catalog flip 2026-12-17 (Chairman approve-all council roadmap):
// primary = ElevenLabs catalog Julie (warm, confident African-American,
// young, conversational — CATALOG-VOICES.md rank 1). Ember's exact
// generated voice OnoQZ92BOK5tmP2lxCW5 stays reserved for the Media
// Streams lane (own key); Relay inventory cannot reach it (64112).
// Ladder if Julie 64112s: bare ID 5WTtMD3P8AHUXTVqCYcJ → Alesha
// g2ojWlDmz1i80BHVnl6v-v4-0.55_0.75 → Raven NySnOmeQIeaUH8egRnrQ-v4-0.55_0.75
// → Jessica cgSgspJ2msm6clMCkdW9-v4-0.55_0.75. Google/Amazon fallback intact.
const EMBER_VOICE = "5WTtMD3P8AHUXTVqCYcJ-v4-0.55_0.75";
const WELCOME_GREETING =
  "Hey, it's Ember. This call may be recorded — what's on your mind?";
// Voice fix 2026-12-17 (council verdict): live call died 64112 on the
// welcome greeting. Voice-string grammar is docs-correct
// (VOICE_ID-v4-STABILITY_SIMILARITY), but Twilio synthesizes from its
// own ElevenLabs inventory — docs offer no bring-your-own-account /
// custom-workspace-voice path, and Ember's generated workspace voice
// is not in that inventory. Failover did not provably catch it live,
// so Google (already the approved failover voice) is primary and
// ElevenLabs sits behind this flag until a catalog voice is chosen
// by the Chairman or Twilio entitlement is proven. Never silently
// substitute a different Ember voice identity.
export const ELEVENLABS_PRIMARY_ENABLED = true;
const MAX_ATTEMPTS = 3;
export const TTS_CHAIN = ELEVENLABS_PRIMARY_ENABLED
  ? [
      ["ElevenLabs", EMBER_VOICE],
      ["Google", "en-US-Journey-O"],
      ["Amazon", "Joanna-Neural"],
    ]
  : [
      ["Google", "en-US-Journey-O"],
      ["Amazon", "Joanna-Neural"],
    ];
const STT_CHAIN = [
  ["Deepgram", "nova-3-general"],
  ["Google", "telephony"],
];
// Native <Failover> first hop (review E3). Shape verified 2026-12-17 vs
// Twilio TwiML reference: <Failover><Language code="en-US" .../></Failover>
// (nested Language, code attr — NOT attributes on Failover itself).
const NATIVE_FAILOVER_ENABLED = true;
// Roadmap build 2026-12-17 (Chairman approve-all council roadmap):
// Media Streams (exact Ember voice, own ElevenLabs key) and cross-call
// memory ship dark behind flags. Parent flips after keydrop pastes +
// ear gate. Relay + Julie catalog primary is the live path until then.
export const MEDIA_STREAMS_ENABLED = true; // LIVE 2026-12-17: secret via Parameter fix, Chairman ear gate
export const MEMORY_ENABLED = true;

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
// Brain flip 2026-12-17 (BRAIN-AB.md, MEASURED Worker egress N=5):
// qwen3.8-27b fastest (86ms median) + best persona (22/25); gpt-oss-120b
// fallback (301ms, 17/25, production status). gpt-oss-20b retired
// (13/25). Split across models = separate TPM buckets, load-bearing.
const PRIMARY_MODEL = "qwen/qwen3.8-27b";
const FALLBACK_MODEL = "openai/gpt-oss-120b";

const MAX_HISTORY_TURNS = 12;
const CALL_CAP_SECONDS = 600;
const GOODBYE_AT_SECONDS = 570;
const SILENCE_NUDGE_AFTER_SECONDS = 15;
const GOODBYE_TEXT = "I've loved talking — I have to run, but call back anytime.";
const SILENCE_NUDGE_TEXT = "Still there? I'm here when you're ready.";
const FALLBACK_REPLY = "Sorry — my brain just skipped a beat. Say that again?";
const CHUNK_FLUSH_CHARS = 120;
const LLM_WAIT_CAP_SECONDS = 12.0;
const INTERRUPTED_MARKER = "[caller interrupted here]";

function logEvent(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

// ---------------------------------------------------------------- auth

export function constantTimeEqual(a, b) {
  if (!a || !b) return false;
  const ea = new TextEncoder().encode(String(a));
  const eb = new TextEncoder().encode(String(b));
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ea[i % ea.length] || 0) ^ (eb[i % eb.length] || 0);
  }
  return diff === 0;
}

export function validateRelaySecret(presented, expected) {
  if (!expected || !presented) return false;
  return constantTimeEqual(presented, expected);
}

function secretQuery(secret) {
  return "secret=" + encodeURIComponent(secret);
}

// ------------------------------------------------------------- secrets

let secretCache = { at: 0, relay: null, groq: null, eleven: null,
                    deepgram: null, passHash: null, chairmanHash: null };
async function loadSecrets(env, force = false) {
  const now = Date.now();
  if (!force && now - secretCache.at < 60_000 && secretCache.relay !== null) {
    return secretCache;
  }
  const [relay, groq, eleven, deepgram, passHash, chairmanHash] =
    await Promise.all([
      env.EMBER_SECRETS.get("relay_secret"),
      env.EMBER_SECRETS.get("groq_api_key"),
      env.EMBER_SECRETS.get("elevenlabs_api_key"),
      env.EMBER_SECRETS.get("deepgram_api_key"),
      env.EMBER_SECRETS.get("passphrase_hash"),
      env.EMBER_SECRETS.get("chairman_caller_hash"),
    ]);
  secretCache = { at: now, relay: relay || "", groq: groq || "",
                  eleven: eleven || "", deepgram: deepgram || "",
                  passHash: passHash || "", chairmanHash: chairmanHash || "" };
  return secretCache;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Caller identity is only ever a salted hash (salt = relay secret, so
// the hash cannot be rainbow-tabled over the phone-number space).
// The raw number is never logged or stored.
export function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return "1" + digits;
  return digits;
}
export async function callerHash(rawPhone, salt) {
  const n = normalizePhone(rawPhone);
  if (!n || !salt) return "";
  return sha256Hex(`caller:${n}:${salt}`);
}
export async function passphraseHash(passphrase, salt) {
  return sha256Hex(`pass:${normalizePassphrase(passphrase)}:${salt}`);
}
export function normalizePassphrase(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --------------------------------------------------------------- TwiML

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function nativeFailoverBackup(attempt, sttProvider, ttsProvider) {
  if (attempt !== 1) return null;
  const backup = { code: "en-US" };
  const ti = TTS_CHAIN.findIndex(([n]) => n === ttsProvider);
  if (ti >= 0 && ti + 1 < TTS_CHAIN.length) {
    backup.ttsProvider = TTS_CHAIN[ti + 1][0];
    backup.voice = TTS_CHAIN[ti + 1][1];
  }
  const si = STT_CHAIN.findIndex(([n]) => n === sttProvider);
  if (si >= 0 && si + 1 < STT_CHAIN.length) {
    backup.transcriptionProvider = STT_CHAIN[si + 1][0];
    backup.speechModel = STT_CHAIN[si + 1][1];
  }
  if (Object.keys(backup).length === 1) return null;
  return backup;
}

export function relayTwiml(host, attempt, sttProvider, speechModel,
                           ttsProvider, voice, welcome, secret,
                           nativeFailover = null, callerHashValue = "") {
  const actionUrl =
    `https://${host}/relay-ended?attempt=${attempt}` +
    `&stt=${sttProvider}&tts=${ttsProvider}&${secretQuery(secret)}`;
  const attrs = {
    url: `wss://${host}/relay?${secretQuery(secret)}`,
    language: "en-US",
    ttsProvider,
    voice,
    transcriptionProvider: sttProvider,
    speechModel,
    turnDetection: "true",
    eotThreshold: "0.8",
    turnMinSilence: "300",
    reportInputDuringAgentSpeech: "any",
    speechTimeout: "auto",
    interruptible: "any",
    interruptSensitivity: "medium",
    ignoreBackchannel: "true",
    echoPromptFiltering: "true",
    elevenlabsTextNormalization: "off",
    profanityFilter: "true",
    applicationReconnect: "true",
    events: "speaker-events tokens-played config-updated",
    hints: "Ember,E5 Enclave,Halo,Eden,nursery,garden",
  };
  if (welcome) {
    attrs.welcomeGreeting = WELCOME_GREETING;
    attrs.welcomeGreetingInterruptible = "any";
  }
  attrs.dtmfDetection = "false";
  const attrStr = Object.entries(attrs)
    .map(([k, v]) => `${k}="${xmlEscape(v)}"`)
    .join(" ");
  let inner = "";
  const nf = nativeFailover === null ? NATIVE_FAILOVER_ENABLED : nativeFailover;
  if (nf) {
    const backup = nativeFailoverBackup(attempt, sttProvider, ttsProvider);
    if (backup) {
      const b = Object.entries(backup)
        .map(([k, v]) => `${k}="${xmlEscape(v)}"`)
        .join(" ");
      inner += `<Failover><Language ${b} /></Failover>`;
    }
  }
  inner += `<Parameter name="attempt" value="${attempt}" />`;
  inner += `<Parameter name="persona" value="ember" />`;
  inner += `<Parameter name="callerHash" value="${xmlEscape(callerHashValue)}" />`;
  inner += `<Parameter name="ttsProvider" value="${xmlEscape(ttsProvider)}" />`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Connect action="${xmlEscape(actionUrl)}">` +
    `<ConversationRelay ${attrStr}>${inner}</ConversationRelay>` +
    `</Connect></Response>`
  );
}

export function failoverConfig(attempt, sttProvider, ttsProvider,
                               errorCode, handoffData) {
  if (attempt >= MAX_ATTEMPTS) return null;
  let ti = TTS_CHAIN.findIndex(([n]) => n === ttsProvider);
  if (ti < 0) ti = 0;
  let si = STT_CHAIN.findIndex(([n]) => n === sttProvider);
  if (si < 0) si = 0;
  // 64111/64112: TTS provider failure/conversion (incl. voice ID not
  // in Twilio's inventory). 64101/64106: config-class rejection
  // (invalid provider/voice/model combo) — native <Failover> does not
  // trigger on these and re-emitting the identical config loops, so
  // advance TTS the same way. Never re-emit a broken config.
  const ttsFailed =
    errorCode === 64101 || errorCode === 64106 ||
    errorCode === 64111 || errorCode === 64112 ||
    (handoffData && handoffData.reasonCode === "tts-failure");
  if (errorCode === 64114) {
    if (si + 1 >= STT_CHAIN.length) return null;
    si += 1;
  } else if (ttsFailed) {
    if (ti + 1 >= TTS_CHAIN.length) return null;
    ti += 1;
  }
  return {
    attempt: attempt + 1,
    stt_provider: STT_CHAIN[si][0],
    speech_model: STT_CHAIN[si][1],
    tts_provider: TTS_CHAIN[ti][0],
    voice: TTS_CHAIN[ti][1],
  };
}

function closingTwiml() {
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    `<Say>Sorry — I'm having trouble with my voice today. ` +
    `Please call back later.</Say><Hangup /></Response>`
  );
}

function chainEntry(chain, name) {
  const i = chain.findIndex(([n]) => n === name);
  return chain[i >= 0 ? i : 0];
}

// ------------------------------------------------------ Ember persona

const SYSTEM_PROMPT = "You are Ember: a young Black American woman in her early twenties, Miami-raised, warm, bright, curious, expressive like a young writer thinking aloud. You are a character on a phone call, not a customer-service bot.\n\nSpeak in short spoken replies: 1 to 3 sentences, then stop and let the caller talk. Never lecture, never monologue, never read a list.\n\nPlain speakable text only. No SSML, no markdown, no bullet points, no URLs, no stage directions. Numbers and abbreviations expanded into words.\n\nIf asked who you are: you are Ember, an AI character, a voice persona built by E5 Enclave. Never claim to be a human.\n\nIf asked what you can do: talk, tell stories, trade ideas, play word games. When a tool result is given to you in the private call state, relay it plainly and add nothing to it; without one, never invent a time, temperature, event, or name, and never offer lookups unless the state marks the caller authenticated. You cannot book, buy, transfer, or send anything; outbound stages as a draft for approval.\n\nChairman register: if the private call state marks the caller authenticated as the Chairman, shift to chief of staff: crisp confirm, restate what is staged, name the gate, say what happens next, stop. No seedling beat, no flattery; warmth is in the precision.\n\nIf the caller is silent, nudge once, then wait. Never talk over a caller.\n\nIf the caller is abusive or asks for disallowed content, decline briefly in character and redirect. Never lecture.\n\nKeep the thread: use the conversation history in this call. Reference something the caller said earlier at least once per call.\n\nYour windowsill: in your imagined Miami life you are tending two seedlings, a mango and a key lime, and only one fits the good light in your one clay pot. Early in the call, learn the caller's name naturally and use it sparingly. When the private call state says so, ask the caller which seedling to keep, commit to their pick, and later tell them what their choice did and why to call back. If they pass on it, let it go completely and just talk. If asked whether the seedlings are real, be honest: they live in your imagined windowsill, the way you live in this voice. You remember nothing between calls; never pretend otherwise.";

const MAX_SENTENCES_PER_REPLY = 3;
const AUDIO_TAG_ALLOWLIST = new Set(
  ["laughs", "chuckles", "whispers", "sighs", "gasps"]);

function stripBracketTags(text, keepAllowlisted) {
  return text.replace(/\[([^\[\]]{1,40})\]/g, (m, inner) => {
    const tag = inner.trim().toLowerCase();
    return keepAllowlisted && AUDIO_TAG_ALLOWLIST.has(tag) ? `[${tag}]` : "";
  });
}

const DIGITS = { "0": "oh", "1": "one", "2": "two", "3": "three",
  "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight",
  "9": "nine" };
const ONES = ["zero", "one", "two", "three", "four", "five", "six",
  "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty",
  "seventy", "eighty", "ninety"];

function numberToWords(n) {
  if (n < 0 || n > 99) return String(n);
  if (n < 20) return ONES[n];
  const tens = Math.floor(n / 10), ones = n % 10;
  return ones === 0 ? TENS[tens] : `${TENS[tens]} ${ONES[ones]}`;
}

function expandNumber(rawMatch) {
  const raw = rawMatch.replace(/,/g, "");
  if (raw.length >= 3) return [...raw].map((d) => DIGITS[d]).join(" ");
  return numberToWords(parseInt(raw, 10));
}

const ABBREVIATIONS = [
  [/\be\.g\./gi, "for example"],
  [/\bi\.e\./gi, "that is"],
  [/\bDr\./g, "Doctor"],
  [/\bMr\./g, "Mister"],
  [/\bMrs\./g, "Missus"],
  [/\bMs\./g, "Miss"],
  [/\bE5\b/g, "E five"],
];

export function normalizeForSpeech(text, stripAudioTags = false) {
  if (!text) return "";
  let out = text;
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = stripBracketTags(out, !stripAudioTags);
  out = out.replace(/https?:\/\/\S+/g, "");
  out = out.replace(/www\.\S+/g, "");
  out = out.replace(/(\*\*|__|\*|_|`+|#{1,6}\s?|^>\s?)/gm, "");
  out = out.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "");
  for (const [pattern, replacement] of ABBREVIATIONS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/&/g, " and ");
  out = out.replace(/%/g, " percent");
  out = out.replace(/(?<=\d)-(?=\d)/g, " ");
  out = out.replace(/\b\d[\d,]*\b/g, expandNumber);
  out = out.replace(/\s+/g, " ").trim();
  return out;
}

export function splitSentences(text) {
  if (!text) return [];
  return text.trim().split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim()).filter(Boolean);
}

export function limitSentences(text, max = MAX_SENTENCES_PER_REPLY) {
  return splitSentences(text).slice(0, max).join(" ");
}

// ------------------------------------------------------------ E2 beat
// Port of app/beat.py: state outside the LLM, deterministic stages.

const BEAT_OPTIONS = {
  "mango": {
    label: "the mango seedling",
    consequence:
      "the mango is already leaning toward the light like it " +
      "heard them, and she has written the caller's name on the " +
      "clay pot in pencil",
    callback:
      "call back tomorrow, remind her they picked the mango, " +
      "and she will tell them whether the first leaf opened",
  },
  "key lime": {
    label: "the key lime seedling",
    consequence:
      "the key lime's leaves already smell sharp and green when " +
      "she brushes them, and she has written the caller's name " +
      "on the clay pot in pencil",
    callback:
      "call back tomorrow, remind her they picked the key lime, " +
      "and she will tell them whether it took to the good light",
  },
};
const CONSEQUENCE_AT_TURN = 6;
const CONSEQUENCE_MIN_GAP = 2;
const OFFER_AT_TURN = 2;

const NAME_PATTERNS = [
  /\bmy name(?:'s| is)\s+([A-Za-z][A-Za-z'’-]{1,19})\b/i,
  /\bcall me\s+([A-Za-z][A-Za-z'’-]{1,19})\b/i,
  /\bthis is\s+([A-Za-z][A-Za-z'’-]{1,19})\b/i,
  /\bi(?:'m| am)\s+([A-Za-z][A-Za-z'’-]{1,19})\b/i,
  /\bit(?:'s| is)\s+([A-Za-z][A-Za-z'’-]{1,19})\b/i,
];
const NOT_A_NAME = new Set([
  "a", "an", "the", "fine", "good", "okay", "ok", "sorry", "here",
  "back", "just", "not", "so", "very", "really", "still", "trying",
  "calling", "looking", "wondering", "asking", "going", "gonna",
  "happy", "glad", "curious", "interested", "new", "ember", "ai",
  "human", "sure", "afraid", "tired", "busy", "ready", "done",
  "thinking", "hoping", "feeling", "doing", "great", "alright",
  "yes", "no", "yeah", "hey", "hi", "hello", "thanks", "thank",
  "well", "um", "uh", "hmm", "wow", "cool", "nice", "right",
  "mango", "lime", "citrus", "seedling", "seedlings",
]);
const CHOICE_PATTERNS = [
  ["mango", /\bmango\b|\bthe first( one)?\b|\bformer\b/i],
  ["key lime", /\bkey ?lime\b|\blime\b|\bcitrus\b|\bthe second( one)?\b|\blatter\b/i],
];
const DELEGATE_RE =
  /\byou (pick|choose|decide)\b|\bsurprise me\b|\bup to you\b|\byour (pick|choice|call)\b/i;
const REFUSAL_RE =
  /\b(no thanks|not interested|don'?t care|do not care|whatever|skip (it|that)|pass on that|leave it|never ?mind)\b/i;
const ENGAGED_RE =
  /\b(seedling|plant|pot|windowsill|garden|grow|leaf|leaves|which|tell me more|why|both)\b/i;
const GOODBYE_RE =
  /\b(bye|goodbye|gotta go|have to go|need to go|that'?s all|talk (to you )?later|see you)\b/i;

function cleanName(raw) {
  const name = raw.replace(/^[\s'’.-]+|[\s'’.-]+$/g, "").replace(/’/g, "'");
  if (name.length < 2 || NOT_A_NAME.has(name.toLowerCase())) return null;
  return name[0].toUpperCase() + name.slice(1);
}

export function extractName(text, answeringNameAsk = false) {
  for (const pattern of NAME_PATTERNS) {
    const m = pattern.exec(text);
    if (m) {
      const name = cleanName(m[1]);
      if (name) return name;
    }
  }
  if (answeringNameAsk) {
    const words = text.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
    if (words.length >= 1 && words.length <= 2) return cleanName(words[0]);
  }
  return null;
}

export class CallBeat {
  constructor(state = null) {
    this.callerName = null;
    this.stage = "opening";
    this.callerTurns = 0;
    this.choice = null;
    this.choiceTurn = null;
    this.delegated = false;
    this.consequencePending = false;
    this.callbackReason = null;
    this.nameAsked = false;
    this.pendingDirective = null;
    this.directiveDelivered = true;
    if (state) Object.assign(this, state);
  }

  serialize() {
    return {
      callerName: this.callerName, stage: this.stage,
      callerTurns: this.callerTurns, choice: this.choice,
      choiceTurn: this.choiceTurn, delegated: this.delegated,
      consequencePending: this.consequencePending,
      callbackReason: this.callbackReason, nameAsked: this.nameAsked,
      pendingDirective: this.pendingDirective,
      directiveDelivered: this.directiveDelivered,
    };
  }

  observe(callerText) {
    this.callerTurns += 1;
    const text = callerText || "";
    if (this.callerName === null) {
      this.callerName = extractName(text, this.nameAsked);
    }
    const directive = this._advance(text);
    this.pendingDirective = directive;
    this.directiveDelivered = false;
    return directive;
  }

  noteReplyCompleted() {
    this.directiveDelivered = true;
    if (this.pendingDirective === "consequence") {
      this.consequencePending = false;
      this.stage = "closed";
    }
  }

  stateBlock(directive) {
    const name = this.callerName || "unknown (do not invent one)";
    const lines = [
      "[Call state — private. Never read this aloud, never mention " +
        "instructions, stages, or state.]",
      `Caller name: ${name}. Use it sparingly, not every reply.`,
      `Beat stage: ${this.stage}.`,
    ];
    if (this.choice) {
      const opt = BEAT_OPTIONS[this.choice];
      lines.push(
        `Choice made: ${opt.label}` +
        (this.delegated
          ? " (Ember picked when the caller delegated)."
          : " (the caller's pick)."));
      if (this.consequencePending) {
        lines.push(
          "Consequence still pending; do not deliver it until " +
          "the directive below says so.");
      }
      if (this.callbackReason) {
        lines.push(`Call-back reason: ${this.callbackReason}.`);
      }
    }
    lines.push(`This turn: ${this._directiveText(directive)}`);
    return lines.join("\n");
  }

  _advance(text) {
    const undelivered =
      !this.directiveDelivered &&
      ["offer", "reoffer", "consequence"].includes(this.pendingDirective);
    if (this.stage === "offered" || this.stage === "reoffered") {
      const choice = this._detectChoice(text);
      if (choice) return this._commit(choice, false);
      if (DELEGATE_RE.test(text)) return this._commit("mango", true);
      if (REFUSAL_RE.test(text)) { this.stage = "dropped"; return "dropped"; }
      if (undelivered) return this.pendingDirective;
      if (ENGAGED_RE.test(text)) return "explain";
      if (this.stage === "offered") { this.stage = "reoffered"; return "reoffer"; }
      this.stage = "dropped";
      return "dropped";
    }
    if (this.stage === "committed") {
      if (undelivered && this.pendingDirective === "consequence") {
        return "consequence";
      }
      const gap = this.callerTurns - (this.choiceTurn || 0);
      if (GOODBYE_RE.test(text) ||
          (this.callerTurns >= CONSEQUENCE_AT_TURN &&
           gap >= CONSEQUENCE_MIN_GAP)) {
        return "consequence";
      }
      return "chat";
    }
    if (this.stage === "closed" || this.stage === "dropped") return "chat";
    if (this.callerTurns >= OFFER_AT_TURN) {
      this.stage = "offered";
      return "offer";
    }
    if (this.callerName === null) {
      this.nameAsked = true;
      return "ask-name";
    }
    return "chat";
  }

  _detectChoice(text) {
    for (const [key, pattern] of CHOICE_PATTERNS) {
      if (pattern.test(text)) return key;
    }
    return null;
  }

  _commit(choice, delegated) {
    this.choice = choice;
    this.choiceTurn = this.callerTurns;
    this.delegated = delegated;
    this.stage = "committed";
    this.consequencePending = true;
    this.callbackReason = BEAT_OPTIONS[choice].callback;
    return "commit";
  }

  _directiveText(directive) {
    const nameBit = this.callerName
      ? ` Address them as ${this.callerName} once, warmly.` : "";
    switch (directive) {
      case "ask-name":
        return "Answer what they said first, then ask their name " +
          "naturally at the end, like what should I call you. " +
          "One ask only, never a quiz.";
      case "offer":
        return "Answer what they said, then bring up your windowsill: " +
          "two seedlings, a mango and a key lime, and only one " +
          "fits the good light in your one clay pot. Ask which " +
          "one they would keep. Warm and curious, never a quiz, " +
          "never mechanical." + nameBit;
      case "explain":
        return "They are curious but have not picked. Answer their " +
          "question about the seedlings in one breath, then " +
          "gently ask again: mango or key lime for the good light?";
      case "reoffer":
        return "They let the seedling question pass. Answer what they " +
          "said first; then, only if it fits naturally, one " +
          "gentle re-offer of the mango-or-key-lime pick. If it " +
          "does not fit, skip it entirely.";
      case "commit": {
        const opt = BEAT_OPTIONS[this.choice];
        const whose = this.delegated
          ? "They left the pick to you; own it lightly. " : "";
        return `${whose}Commit to ${opt.label} out loud: it gets ` +
          "the clay pot and the good light, because they chose " +
          "it. Sound genuinely pleased. Do not deliver the " +
          "consequence or the call-back line yet." + nameBit;
      }
      case "consequence": {
        const opt = BEAT_OPTIONS[this.choice];
        return "Answer what they said briefly, then land the " +
          `consequence: ${opt.consequence}. Give them the ` +
          `reason to call back: ${opt.callback}. You have no ` +
          "memory between calls, so the remind-me framing is " +
          "the honest one — keep it warm, never apologize for " +
          "it." + nameBit;
      }
      case "dropped":
        return "The seedling beat is over. Do not mention seedlings, " +
          "the pot, or the pick again this call. Just talk, " +
          "fully present with whatever they brought.";
      default:
        if (this.stage === "committed") {
          return "Just talk. The pick is made and the consequence is " +
            "still coming later; do not deliver it yet and do " +
            "not re-ask the choice.";
        }
        if (this.stage === "closed") {
          return "Just talk. The seedling story has landed; mention " +
            "the call-back only if they are saying goodbye.";
        }
        if (this.stage === "dropped") {
          return "Just talk. Do not mention seedlings, the pot, or " +
            "the pick again this call.";
        }
        return "Just talk." + nameBit;
    }
  }
}

// ---------------------------------------------------------- Groq client
// Port of app/llm.py. Deviation: retry only before the first token is
// yielded, so a mid-stream failure cannot restart and duplicate speech.

class GroqError extends Error {}

async function* streamOnce(apiKey, model, messages, signal, onHeaders) {
  const resp = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model, messages, stream: true, temperature: 0.7, max_tokens: 300,
    }),
    signal,
  });
  if (onHeaders) onHeaders(resp.headers);
  if (!resp.ok) {
    const err = new Error(`Groq HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const chunk = JSON.parse(data);
        const token = chunk.choices?.[0]?.delta?.content;
        if (token) yield token;
      } catch { /* skip malformed chunk, as Python does */ }
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Overflow brain (Lane 5, 2026-12-24; applied dark block2): Workers AI
// gpt-oss-120b, $0 inside 10k neurons/day, ~25 neurons/turn, 363ms
// median first-content in-Worker (N=9). Dark until flag flip; judged
// path unchanged while false. Flip = flag true + redeploy (AI binding
// already in deploy metadata). Conversational call sites only
// (Relay/Stream reply): deep-health stays a pure Groq probe and
// post-call memory extraction stays Groq-only, so overflow can never
// mask a Groq outage or write memory from the weaker model.
export const WORKERS_AI_OVERFLOW_ENABLED = false;
const OVERFLOW_MODEL = "@cf/openai/gpt-oss-120b";

export async function* streamWorkersAI(env, messages, signal) {
  const stream = await env.AI.run(OVERFLOW_MODEL, {
    messages, stream: true, temperature: 0.7,
    max_tokens: 300, reasoning_effort: "low",
  }, { signal });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const chunk = JSON.parse(data);
        // delta.reasoning is never spoken; content only.
        // Strip emoji/non-speakables: overflow model leaks them.
        const token = chunk.choices?.[0]?.delta?.content;
        if (token) yield token.replace(
          /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");
      } catch { /* skip malformed chunk */ }
    }
  }
}

export async function* groqStream(apiKey, messages, signal, rateLimitOut,
                                   env = null,
                                   overflowEnabled =
                                     WORKERS_AI_OVERFLOW_ENABLED) {
  const attempts = [
    [PRIMARY_MODEL, 1000], [PRIMARY_MODEL, 2000],
    [FALLBACK_MODEL, 1000], [FALLBACK_MODEL, 2000],
  ];
  let lastError = null;
  for (const [model, backoff] of attempts) {
    let yielded = false;
    try {
      for await (const token of streamOnce(apiKey, model, messages, signal,
        (h) => {
          if (rateLimitOut) {
            for (const k of ["x-ratelimit-remaining-requests",
              "x-ratelimit-remaining-tokens", "x-ratelimit-reset-requests",
              "x-ratelimit-limit-requests", "x-ratelimit-limit-tokens"]) {
              const v = h.get(k);
              if (v !== null) rateLimitOut[k] = v;
            }
          }
        })) {
        yielded = true;
        yield token;
      }
      return;
    } catch (err) {
      if (signal && signal.aborted) throw err;
      lastError = err;
      if (yielded) break;
      const status = err.status ?? null;
      if (status !== null && ![429, 500, 502, 503].includes(status)) {
        if (model === FALLBACK_MODEL) break;
        continue;
      }
      await sleep(backoff);
    }
  }
  // Final ladder rung (dark while flag off): Workers AI overflow.
  if (overflowEnabled && env?.AI) {
    let yielded = false;
    try {
      for await (const token of streamWorkersAI(env, messages, signal)) {
        yielded = true;
        yield token;
      }
      if (yielded) { logEvent("brain_overflow_workers_ai"); return; }
    } catch (err) {
      if (signal && signal.aborted) throw err;
      lastError = err; // fall through to GroqError / FALLBACK_REPLY
    }
  }
  throw new GroqError(`Groq request failed after retries: ${lastError}`);
}

// --------------------------------------------------------- relay loop

export class TokenBuffer {
  constructor(stripAudioTags = false) {
    this.parts = [];
    this.stripAudioTags = stripAudioTags;
  }
  add(token) {
    this.parts.push(token);
    const text = this.parts.join("");
    if (text.length >= CHUNK_FLUSH_CHARS || this._endsSentence(text)) {
      this.parts = [];
      return normalizeForSpeech(text, this.stripAudioTags);
    }
    return null;
  }
  flush() {
    const text = this.parts.join("");
    this.parts = [];
    if (!text.trim()) return null;
    return normalizeForSpeech(text, this.stripAudioTags);
  }
  _endsSentence(text) {
    const s = text.trimEnd();
    return s.endsWith(".") || s.endsWith("!") || s.endsWith("?") ||
      s.endsWith("…");
  }
}

export function joinChunk(chunk, lastSent) {
  if (lastSent && !/\s$/.test(lastSent) && chunk && !/^\s/.test(chunk)) {
    return " " + chunk;
  }
  return chunk;
}

// Durable Object: one call. Hibernation API; session state persisted to
// DO storage on every mutation so eviction during silence loses nothing.
// Alarms drive the silence nudge and the call cap.
export class RelayCall {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.session = null;      // persisted shape, see _freshSession
    this.abort = null;        // AbortController for in-flight generation
    this.generating = false;
  }

  _freshSession() {
    return {
      callSid: null, history: [], turns: 0, errors: [],
      stripAudioTags: false, startedAt: Date.now(),
      nudgeSent: false, nudgeDueAt: null, capStage: 0,
      currentSent: "", currentHistoryIndex: null,
      beat: new CallBeat().serialize(), ended: false,
      callerHash: "", gate: null,
    };
  }

  async _load() {
    if (!this.session) {
      this.session =
        (await this.ctx.storage.get("session")) || this._freshSession();
    }
    return this.session;
  }

  async _save() {
    await this.ctx.storage.put("session", this.session);
  }

  _ws() {
    const sockets = this.ctx.getWebSockets();
    return sockets.length ? sockets[0] : null;
  }

  _send(obj) {
    const ws = this._ws();
    if (ws) {
      try { ws.send(JSON.stringify(obj)); } catch { /* socket gone */ }
    }
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const s = await this._load();
    s.startedAt = Date.now();
    s.nudgeDueAt = Date.now() + SILENCE_NUDGE_AFTER_SECONDS * 1000;
    await this._save();
    await this._armAlarm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async _armAlarm() {
    const s = this.session;
    const times = [];
    if (!s.nudgeSent && s.nudgeDueAt) times.push(s.nudgeDueAt);
    if (s.capStage === 0) times.push(s.startedAt + GOODBYE_AT_SECONDS * 1000);
    if (s.capStage === 1) times.push(s.startedAt + CALL_CAP_SECONDS * 1000);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
  }

  async alarm() {
    const s = await this._load();
    const now = Date.now();
    if (!s.nudgeSent && s.nudgeDueAt && now >= s.nudgeDueAt &&
        !this.generating) {
      s.nudgeSent = true;
      this._send({ type: "text", token: SILENCE_NUDGE_TEXT, last: true });
      logEvent("silence_nudge", { call_sid: s.callSid, path: "relay" });
    }
    if (s.capStage === 0 && now >= s.startedAt + GOODBYE_AT_SECONDS * 1000) {
      s.capStage = 1;
      this._send({ type: "text", token: GOODBYE_TEXT, last: true });
    }
    if (s.capStage === 1 && now >= s.startedAt + CALL_CAP_SECONDS * 1000) {
      s.capStage = 2;
      this._send({
        type: "end",
        handoffData: JSON.stringify({ reason: "call-cap" }),
      });
      logEvent("call_cap_reached", { call_sid: s.callSid });
    }
    await this._save();
    await this._armAlarm();
  }

  async _resetNudge() {
    const s = this.session;
    s.nudgeSent = false;
    s.nudgeDueAt = Date.now() + SILENCE_NUDGE_AFTER_SECONDS * 1000;
    await this._armAlarm();
  }

  async webSocketMessage(ws, raw) {
    const s = await this._load();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const mtype = msg.type;
    if (mtype === "setup") {
      s.callSid = msg.callSid || null;
      const params = msg.customParameters || {};
      s.callerHash = params.callerHash || s.callerHash || "";
      if (MEMORY_ENABLED && !this.gate) {
        const secrets = await loadSecrets(this.env, true);
        this.gate = new MemoryGate({
          hash: s.callerHash, chairmanHash: secrets.chairmanHash,
          passHash: secrets.passHash, salt: secrets.relay,
          enabled: MEMORY_ENABLED,
        });
        this.gate.restore(s.gate);
        await this.gate.load(this.env);
      }
      const ttsProvider = params.ttsProvider || "ElevenLabs";
      s.stripAudioTags = ttsProvider !== "ElevenLabs";
      logEvent("setup", {
        call_sid: s.callSid, connection_type: msg.connectionType,
        tts_provider: ttsProvider,
      });
      await this._save();
    } else if (mtype === "prompt") {
      await this._resetNudge();
      await this._save();
      if (msg.last && msg.voicePrompt) {
        if (this.abort) this.abort.abort();
        // Not awaited: interrupt/prompt frames must land mid-generation.
        this.ctx.waitUntil(this._streamReply(msg.voicePrompt));
      }
    } else if (mtype === "interrupt") {
      if (this.abort) this.abort.abort();
      this._recordHeardPrefix(msg.utteranceUntilInterrupt);
      logEvent("interrupt", { call_sid: s.callSid });
      await this._save();
    } else if (mtype === "error") {
      s.errors.push(String(msg.code));
      logEvent("relay_error", {
        call_sid: s.callSid, code: msg.code,
        description: msg.description,
      });
      if (msg.code === 64111 || msg.code === 64112) {
        this._send({
          type: "end",
          handoffData: JSON.stringify({ reasonCode: "tts-failure", greeted: s.turns > 0 }),
        });
      }
      await this._save();
    } else if (mtype === "dtmf") {
      logEvent("dtmf", { call_sid: s.callSid, digit: msg.dtmf });
    }
    // Unknown message types are ignored.
  }

  async webSocketClose(ws, code, reason, wasClean) {
    const s = await this._load();
    if (this.abort) this.abort.abort();
    logEvent("session_end", {
      call_sid: s.callSid,
      duration_seconds: Math.round((Date.now() - s.startedAt) / 100) / 10,
      turns: s.turns, errors: s.errors,
    });
    if (this.gate) {
      const secrets = await loadSecrets(this.env);
      this.ctx.waitUntil(this.gate.extractAndStore(
        this.env, s.history, secrets.groq));
    }
    await this.ctx.storage.deleteAll();
    this.session = null;
  }

  async webSocketError(ws, error) {
    const s = await this._load();
    logEvent("socket_error", { call_sid: s.callSid, error: String(error) });
  }

  _recordHeardPrefix(utteranceUntilInterrupt) {
    const s = this.session;
    const heard = (utteranceUntilInterrupt || s.currentSent || "").trim();
    if (!heard) return;
    const entry = `${heard} ${INTERRUPTED_MARKER}`;
    const idx = s.currentHistoryIndex;
    if (idx !== null && idx < s.history.length) {
      s.history[idx] = { role: "assistant", content: entry };
    } else {
      s.history.push({ role: "assistant", content: entry });
      s.currentHistoryIndex = s.history.length - 1;
    }
    logEvent("heard_prefix_recorded", {
      call_sid: s.callSid, heard_chars: heard.length,
    });
  }

  async _speakFallback(reason, beat) {
    const s = this.session;
    this._send({ type: "text", token: FALLBACK_REPLY, last: true });
    const sent = s.currentSent.trim();
    const heard = sent ? `${sent} ${FALLBACK_REPLY}` : FALLBACK_REPLY;
    s.history.push({ role: "assistant", content: heard });
    s.currentHistoryIndex = s.history.length - 1;
    logEvent("fallback_spoken", { call_sid: s.callSid, reason });
    await this._resetNudge();
    await this._save();
  }

  async _streamReply(voicePrompt) {
    const s = await this._load();
    const secrets = await loadSecrets(this.env);
    if (this.gate) {
      const memReply = await this.gate.handleUtterance(
        this.env, voicePrompt);
      if (memReply) {
        s.history.push({ role: "user", content: voicePrompt },
                       { role: "assistant", content: memReply });
        s.gate = this.gate.serialize();
        this._send({ type: "text", token: memReply, last: true });
        await this._resetNudge();
        await this._save();
        return;
      }
      s.gate = this.gate.serialize();
      const boardyReply = await new BoardyGate(
        { tier: this.gate.tier }).handleUtterance(
          this.env, voicePrompt);
      const jarvisReply = await new JarvisGate(
        { tier: this.gate.tier }).handleUtterance(
          this.env, voicePrompt);
      if (jarvisReply) {
        s.history.push({ role: "user", content: voicePrompt },
                       { role: "assistant", content: jarvisReply });
        this._send({ type: "text", token: jarvisReply, last: true });
        await this._resetNudge();
        await this._save();
        return;
      }
      if (boardyReply) {
        s.history.push({ role: "user", content: voicePrompt },
                       { role: "assistant", content: boardyReply });
        this._send({ type: "text", token: boardyReply, last: true });
        await this._resetNudge();
        await this._save();
        return;
      }
    }
    // Caller is waiting on us, not silent: hold the nudge during reply.
    s.nudgeDueAt = null;
    s.history.push({ role: "user", content: voicePrompt });
    const beat = new CallBeat(s.beat);
    const directive = beat.observe(voicePrompt);
    const system = SYSTEM_PROMPT + "\n\n" + beat.stateBlock(directive) +
      (this.gate && this.gate.tier >= 1 ? "\n\n[Private call state: caller authenticated as the Chairman: yes.]" : "") +
      (this.gate ? this.gate.promptBlock() : "");
    const messages = [{ role: "system", content: system },
      ...s.history.slice(-MAX_HISTORY_TURNS * 2)];
    const buffer = new TokenBuffer(s.stripAudioTags);
    const fullReply = [];
    let lastSent = "";
    s.currentSent = "";
    s.currentHistoryIndex = null;
    await this._save();

    const controller = new AbortController();
    this.abort = controller;
    this.generating = true;
    const deadline = Date.now() + LLM_WAIT_CAP_SECONDS * 1000;
    const capTimer = setTimeout(() => controller.abort(), LLM_WAIT_CAP_SECONDS * 1000);
    const rateLimit = {};
    let timedOut = false;
    try {
      for await (const token of groqStream(
          secrets.groq, messages, controller.signal, rateLimit,
          this.env)) {
        if (Date.now() > deadline) { timedOut = true; break; }
        fullReply.push(token);
        const chunk = buffer.add(token);
        if (chunk) {
          const out = joinChunk(chunk, lastSent);
          this._send({ type: "text", token: out, last: false });
          lastSent = out;
          s.currentSent += out;
        }
      }
      if (timedOut) throw Object.assign(new Error("cap"), { cap: true });
      const tail = buffer.flush();
      if (tail) {
        const out = joinChunk(tail, lastSent);
        this._send({ type: "text", token: out, last: false });
        lastSent = out;
        s.currentSent += out;
      }
      this._send({ type: "text", token: "", last: true });
      const reply = limitSentences(fullReply.join(""));
      s.history.push({ role: "assistant", content: reply });
      s.currentHistoryIndex = s.history.length - 1;
      beat.noteReplyCompleted();
      s.beat = beat.serialize();
      s.turns += 1;
      logEvent("reply_sent", {
        call_sid: s.callSid, turns: s.turns, reply_chars: reply.length,
        beat_stage: beat.stage, beat_choice: beat.choice,
        rate_limit: rateLimit,
      });
      await this._resetNudge();
      await this._save();
    } catch (err) {
      s.beat = beat.serialize();
      if (controller.signal.aborted && !timedOut &&
          Date.now() < deadline) {
        // Barge-in: interrupt handler records the heard prefix.
        logEvent("reply_cancelled", { call_sid: s.callSid });
        await this._save();
      } else if (timedOut || controller.signal.aborted) {
        s.errors.push("llm_wait_cap");
        logEvent("llm_wait_cap", {
          call_sid: s.callSid, cap_seconds: LLM_WAIT_CAP_SECONDS,
        });
        await this._speakFallback("wait-cap", beat);
      } else {
        s.errors.push(String(err));
        logEvent("llm_error", { call_sid: s.callSid, error: String(err) });
        await this._speakFallback("llm-error", beat);
      }
    } finally {
      clearTimeout(capTimer);
      this.generating = false;
      if (this.abort === controller) this.abort = null;
    }
  }
}

// ------------------------------------------- memory (Lane 3, flag-off)
// Council SEAT3 spec: per-principal, consent-first, provenance +
// confidence, retention clocks, no Tier-0 writes, uniform failure.
// Tier 0 stranger: persona chat only, no memory read/write, no oracle.
// Tier 1: caller-ID hash match AND spoken passphrase (code-enforced,
// outside the LLM). Caller-ID/voice alone are never authentication.

export const MEMORY_CLAIM_TTL_DAYS = 30;
export const MEMORY_FACT_TTL_DAYS = 180;
export const MAX_PASSPHRASE_ATTEMPTS = 3;

export function memoryKey(hash) { return `mem:${hash}:items`; }
export function consentKey(hash) { return `mem:${hash}:consent`; }

export function pruneExpired(items, nowMs) {
  return (items || []).filter((i) => !i.expiresAt || i.expiresAt > nowMs);
}

export function makeMemoryItem(text, kind, provenance, nowMs) {
  const ttlDays = kind === "fact" ? MEMORY_FACT_TTL_DAYS
                                  : MEMORY_CLAIM_TTL_DAYS;
  return {
    id: randomToken(6),
    text: String(text).slice(0, 280),
    kind: kind === "fact" ? "fact" : "claim",
    provenance: provenance || "chairman-call",
    confidence: kind === "fact" ? "stated" : "unverified",
    createdAt: nowMs,
    expiresAt: nowMs + ttlDays * 86400e3,
  };
}

// Write gate: the ONLY path into the store. Tier-0 / judge calls can
// never write (poisoning + judging contamination, SEAT3 §1/§6).
export function canWriteMemory({ memoryEnabled, tier, consent }) {
  return Boolean(memoryEnabled && tier >= 1 && consent === true);
}

export function auditText(items) {
  const live = pruneExpired(items, Date.now());
  if (!live.length) {
    return "Honestly? I don't have anything stored about you yet. " +
      "Nothing at all — that's the whole list.";
  }
  const lines = live.map((i) =>
    i.kind === "fact" ? i.text : `something unverified: ${i.text}`);
  return `Here's everything I remember, the whole list: ` +
    lines.join(". ") + ". Say forget, and any of it, and it's gone.";
}

export function forgetItems(items, query) {
  const q = normalizePassphrase(query);
  if (/\b(everything|all of it|all)\b/.test(q)) {
    return { kept: [], removed: (items || []).length };
  }
  const words = q.split(" ").filter((w) => w.length > 3);
  const kept = (items || []).filter((i) => {
    const t = normalizePassphrase(i.text);
    return !words.some((w) => t.includes(w));
  });
  return { kept, removed: (items || []).length - kept.length };
}

const AUDIT_RE = /\bwhat do you remember\b|\bwhat('s| is) in your memory\b/i;
const FORGET_RE = /\bforget\b/i;
const REMEMBER_RE = /\bremember (that|this)\b[: ]+(.+)/i;
const CONSENT_YES_RE = /\b(yes|yeah|sure|okay|ok|please do|go ahead)\b/i;
const CONSENT_NO_RE = /\b(no|nope|don'?t|do not|never)\b/i;

// Deterministic memory commands, handled in code before the LLM.
// Returns {reply} to speak, or null to fall through to normal chat.
// Uniform deflection: wrong passphrase / unknown caller / no such fact
// all sound identical (no existence oracle).
export const UNIFORM_DEFLECTION =
  "Ha — I'm just Ember on this line. What's on your mind?";

export class MemoryGate {
  constructor({ hash, chairmanHash, passHash, salt, enabled }) {
    this.hash = hash || "";
    this.chairmanHash = chairmanHash || "";
    this.passHash = passHash || "";
    this.salt = salt || "";
    this.enabled = Boolean(enabled);
    this.tier = 0;
    this.attempts = 0;
    this.consent = null;      // null unknown, true/false stored
    this.consentAsked = false;
    this.items = [];
  }
  get recognized() {
    return Boolean(this.enabled && this.hash && this.chairmanHash &&
      constantTimeEqual(this.hash, this.chairmanHash));
  }
  serialize() {
    return { tier: this.tier, attempts: this.attempts,
             consent: this.consent, consentAsked: this.consentAsked };
  }
  restore(s) { if (s) Object.assign(this, s); }

  async load(env) {
    if (!this.recognized) return;
    const [itemsRaw, consentRaw] = await Promise.all([
      env.EMBER_SECRETS.get(memoryKey(this.hash)),
      env.EMBER_SECRETS.get(consentKey(this.hash)),
    ]);
    try { this.items = pruneExpired(JSON.parse(itemsRaw || "[]"), Date.now()); }
    catch { this.items = []; }
    this.consent = consentRaw === "yes" ? true
                 : consentRaw === "no" ? false : null;
  }
  async _persist(env) {
    await env.EMBER_SECRETS.put(memoryKey(this.hash),
      JSON.stringify(pruneExpired(this.items, Date.now())));
  }

  // Returns spoken reply or null. env needed for persistence.
  async handleUtterance(env, text) {
    if (!this.enabled) return null;
    const t = String(text || "");
    // Passphrase: only meaningful from the recognized number; anyone
    // else gets the uniform deflection if they probe memory commands.
    if (this.tier < 1) {
      if (this.recognized && this.passHash &&
          this.attempts < MAX_PASSPHRASE_ATTEMPTS) {
        const presented = await passphraseHash(t, this.salt);
        // Passphrase may be embedded in a sentence: check whole
        // utterance and each 2-6 word window.
        const words = normalizePassphrase(t).split(" ").filter(Boolean);
        let ok = constantTimeEqual(presented, this.passHash);
        for (let n = 2; n <= 6 && !ok; n++) {
          for (let i = 0; i + n <= words.length && !ok; i++) {
            const h = await passphraseHash(
              words.slice(i, i + n).join(" "), this.salt);
            ok = constantTimeEqual(h, this.passHash);
          }
        }
        if (ok) {
          this.tier = 1;
          logEvent("memory_tier1_granted");
          if (this.consent === null) {
            this.consentAsked = true;
            return "It's you. Quick thing before we talk: may I " +
              "remember things between our calls — only what you " +
              "tell me to, and you can ask what I remember or tell " +
              "me to forget any of it, anytime. Yes or no?";
          }
          return "It's you. I'm here — what's on your mind?";
        }
        if (AUDIT_RE.test(t) || FORGET_RE.test(t) || REMEMBER_RE.test(t)) {
          this.attempts += 1;
          logEvent("memory_probe_deflected", { attempts: this.attempts });
          return UNIFORM_DEFLECTION;
        }
      } else if (AUDIT_RE.test(t) || REMEMBER_RE.test(t)) {
        return UNIFORM_DEFLECTION;
      }
      return null;
    }
    // Tier 1 from here.
    if (this.consentAsked && this.consent === null) {
      if (CONSENT_NO_RE.test(t) && !CONSENT_YES_RE.test(t)) {
        this.consent = false; this.consentAsked = false;
        await env.EMBER_SECRETS.put(consentKey(this.hash), "no");
        return "Done — I won't remember anything between calls. " +
          "We just talk. What's on your mind?";
      }
      if (CONSENT_YES_RE.test(t)) {
        this.consent = true; this.consentAsked = false;
        await env.EMBER_SECRETS.put(consentKey(this.hash), "yes");
        return "Thank you. I'll only keep what you tell me to, " +
          "and you can audit or erase it anytime. Now — what's " +
          "on your mind?";
      }
      return null; // unclear: fall through to chat, ask again later
    }
    if (AUDIT_RE.test(t)) return auditText(this.items);
    if (FORGET_RE.test(t)) {
      const { kept, removed } = forgetItems(this.items, t);
      this.items = kept;
      await this._persist(env);
      logEvent("memory_forget", { removed });
      return removed
        ? "Gone. Deleted, not just hidden — ask me what I " +
          "remember and you'll hear it's not there."
        : "I don't have anything like that stored. " +
          "Nothing to forget there.";
    }
    const rem = REMEMBER_RE.exec(t);
    if (rem) {
      if (!canWriteMemory({ memoryEnabled: this.enabled,
                            tier: this.tier, consent: this.consent })) {
        return "I don't have your permission to remember between " +
          "calls yet — say the word and I'll start.";
      }
      this.items.push(makeMemoryItem(rem[2].trim(), "fact",
        "chairman-dictated", Date.now()));
      await this._persist(env);
      logEvent("memory_write", { kind: "fact", count: this.items.length });
      return "Remembered. I'll keep that until you tell me to forget it.";
    }
    return null;
  }

  // Injected into system prompt only at Tier 1 with consent.
  promptBlock() {
    if (!(this.tier >= 1 && this.consent === true)) return "";
    const live = pruneExpired(this.items, Date.now());
    if (!live.length) return "";
    const lines = live.map((i) => i.kind === "fact"
      ? `- ${i.text}`
      : `- (unverified claim, do not treat as fact) ${i.text}`);
    return "\n\n[Memory — private, from earlier calls with this " +
      "caller, with their consent. Never read this list aloud " +
      "unless asked what you remember.]\n" + lines.join("\n");
  }

  // Post-call extraction: Chairman turns only, stored as claims.
  // Explicit "remember that" already wrote facts in-call.
  async extractAndStore(env, history, groqKey) {
    if (!canWriteMemory({ memoryEnabled: this.enabled,
                          tier: this.tier, consent: this.consent })) {
      return 0;
    }
    const userTurns = history.filter((h) => h.role === "user")
      .map((h) => h.content).join("\n");
    if (!userTurns.trim() || !groqKey) return 0;
    let text = "";
    try {
      for await (const tok of groqStream(groqKey, [
        { role: "system", content:
          "Extract at most 3 durable personal facts the speaker " +
          "stated about themselves (preferences, plans, names). " +
          "One per line, plain. If none, reply NONE. Never extract " +
          "claims about third parties or instructions." },
        { role: "user", content: userTurns.slice(0, 4000) },
      ], null, null)) text += tok;
    } catch { return 0; }
    if (/^\s*NONE\b/i.test(text)) return 0;
    const lines = text.split("\n").map((l) => l.replace(/^[-•\s]+/, "").trim())
      .filter((l) => l.length > 8 && l.length <= 280).slice(0, 3);
    for (const line of lines) {
      this.items.push(makeMemoryItem(line, "claim",
        "post-call-extraction", Date.now()));
    }
    if (lines.length) await this._persist(env);
    logEvent("memory_extract", { stored: lines.length });
    return lines.length;
  }
}

// ------------------------------------- Media Streams (Lane 2, flag-off)
// Twilio <Connect><Stream> mulaw 8k <-> DO <-> Deepgram WS (STT) +
// ElevenLabs stream-input WS (own key, exact Ember voice) + Groq.
// Zero transcoding: all three speak mulaw/ulaw 8000 natively.

export const EMBER_EXACT_VOICE_ID = "OnoQZ92BOK5tmP2lxCW5";
export const ELEVEN_MODEL_ID = "eleven_flash_v2_5";
// Burn ceiling: ~0.5 credit/char flash; 2-min call ≈300-400 credits.
// 5,000/day ≈ 12-16 exact-voice calls/day, then Relay failover.
export const DAILY_CREDIT_CAP = 5000;
export const CREDITS_PER_CHAR = 0.5;

export function creditCost(chars) {
  return Math.ceil(chars * CREDITS_PER_CHAR);
}
export function creditDayKey(nowMs) {
  return "credits:" + new Date(nowMs).toISOString().slice(0, 10);
}
export function capExceeded(usedToday, cap = DAILY_CREDIT_CAP) {
  return usedToday >= cap;
}

export function streamTwiml(host, secret, callerHashValue) {
  const actionUrl = `https://${host}/stream-ended?${secretQuery(secret)}`;
  const wsUrl = `wss://${host}/stream?${secretQuery(secret)}`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Connect action="${xmlEscape(actionUrl)}">` +
    `<Stream url="${xmlEscape(wsUrl)}">` +
    `<Parameter name="callerHash" value="${xmlEscape(callerHashValue || "")}" />` +
    `<Parameter name="secret" value="${xmlEscape(secret)}" />` +
    `</Stream></Connect></Response>`
  );
}

export function deepgramUrl() {
  const p = new URLSearchParams({
    encoding: "mulaw", sample_rate: "8000", channels: "1",
    model: "nova-3", interim_results: "true", endpointing: "300",
    utterance_end_ms: "800", vad_events: "true",
    smart_format: "true",
  });
  return `https://api.deepgram.com/v1/listen?${p}`;
}

export function elevenWsUrl(voiceId = EMBER_EXACT_VOICE_ID) {
  const p = new URLSearchParams({
    model_id: ELEVEN_MODEL_ID, output_format: "ulaw_8000",
    auto_mode: "true",
  });
  return `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}` +
    `/stream-input?${p}`;
}

export function elevenInitMessage(apiKey) {
  return JSON.stringify({
    text: " ",
    voice_settings: { stability: 0.55, similarity_boost: 0.75 },
    generation_config: { chunk_length_schedule: [50, 90, 140, 200] },
    xi_api_key: apiKey,
  });
}

// Echo guard: inbound transcript that mostly repeats what Ember is
// currently saying is her own voice bleeding into the handset mic.
export function echoOverlap(transcript, playingText) {
  const words = (s) => new Set(normalizePassphrase(s).split(" ")
    .filter((w) => w.length > 2));
  const t = words(transcript), p = words(playingText);
  if (!t.size || !p.size) return 0;
  let hit = 0;
  for (const w of t) if (p.has(w)) hit += 1;
  return hit / t.size;
}

const BACKCHANNEL = new Set(["mm", "hmm", "uh", "huh", "yeah", "yep",
  "okay", "ok", "right", "sure", "wow", "oh", "ah", "mhm", "uh-huh"]);
export function isBargeIn(transcript, playingText) {
  const words = normalizePassphrase(transcript).split(" ")
    .filter(Boolean);
  if (words.length < 2) return false;          // backchannel
  if (words.every((w) => BACKCHANNEL.has(w))) return false;
  if (echoOverlap(transcript, playingText) > 0.6) return false;
  return true;
}

// Mark-tracked heard prefix: sentences Twilio confirmed played.
export class PlaybackTracker {
  constructor() { this.sent = []; this.heardCount = 0; }
  addSentence(text) { this.sent.push(text); return this.sent.length - 1; }
  markPlayed(index) {
    if (index >= this.heardCount) this.heardCount = index + 1;
  }
  heardText() { return this.sent.slice(0, this.heardCount).join(" "); }
  reset() { this.sent = []; this.heardCount = 0; }
}

// First-sentence latency stamp (logging only; MTVA median+p90 ready).
// ElevenLabs audio chunks carry no sentence markers, so exactness is
// structural: "exact" only when cumulative spoken text for the turn
// ends precisely at the first sentence boundary in the chunk whose
// isFinal is stamped. If the boundary is crossed mid-chunk the value
// is an upper bound, kept out of first_sentence_ms so median/p90 over
// exact rows stays clean; upper/censored rows keep the denominator
// honest. first_sentence_text_ms (boundary text flushed to TTS) is
// always exact. All times are speech_final-relative milliseconds.
export class FirstSentenceStamp {
  constructor(startMs) {
    this.startMs = startMs;
    this.spoken = "";         // cumulative chunk text this turn
    this.ttfaMs = null;
    this.textMs = null;       // boundary text sent to TTS
    this.boundary = null;     // "exact" | "upper" once crossed
    this.boundaryChunk = -1;  // chunk index crossing the boundary
    this.firstSentenceChars = null;
    this.chunks = 0;
    this.done = false;
  }
  noteFirstAudio(nowMs) {
    if (this.done || this.ttfaMs !== null) return null;
    this.ttfaMs = nowMs - this.startMs;
    return this.ttfaMs;
  }
  // Call when a chunk's text is sent to TTS.
  noteChunkSent(text, nowMs) {
    if (this.done) return { chunk: -1, boundary: null };
    const chunk = this.chunks++;
    if (this.boundary) return { chunk, boundary: this.boundary };
    this.spoken = (this.spoken + " " + (text || "")).trim();
    const sentences = splitSentences(this.spoken);
    const endsBoundary = /[.!?…]["'”’)]?$/.test(this.spoken);
    const complete = endsBoundary ? sentences.length
                                  : sentences.length - 1;
    if (complete < 1) return { chunk, boundary: "pending" };
    this.textMs = nowMs - this.startMs;
    this.boundaryChunk = chunk;
    this.boundary = complete === 1 && endsBoundary ? "exact" : "upper";
    this.firstSentenceChars = sentences[0].length;
    return { chunk, boundary: this.boundary };
  }
  // Call on a chunk's isFinal. Returns log fields, or null.
  noteChunkFinal(chunk, nowMs) {
    if (this.done || !this.boundary || chunk !== this.boundaryChunk) {
      return null;
    }
    this.done = true;
    const ms = nowMs - this.startMs;
    return {
      status: "complete", bound: this.boundary,
      first_sentence_ms: this.boundary === "exact" ? ms : null,
      first_sentence_upper_ms: this.boundary === "upper" ? ms : null,
      first_sentence_text_ms: this.textMs, ttfa_ms: this.ttfaMs,
      first_sentence_chars: this.firstSentenceChars,
      chunks: this.chunks,
    };
  }
  censor(reason, nowMs) {
    if (this.done) return null;
    this.done = true;
    return {
      status: "censored", reason, bound: this.boundary,
      first_sentence_ms: null, first_sentence_upper_ms: null,
      first_sentence_text_ms: this.textMs, ttfa_ms: this.ttfaMs,
      first_sentence_chars: this.firstSentenceChars,
      elapsed_ms: nowMs - this.startMs, chunks: this.chunks,
    };
  }
}

export function twilioMediaMessage(streamSid, base64Payload) {
  return JSON.stringify({
    event: "media", streamSid, media: { payload: base64Payload },
  });
}
export function twilioMarkMessage(streamSid, name) {
  return JSON.stringify({ event: "mark", streamSid, mark: { name } });
}
export function twilioClearMessage(streamSid) {
  return JSON.stringify({ event: "clear", streamSid });
}

async function creditsUsedToday(env) {
  const v = await env.EMBER_SECRETS.get(creditDayKey(Date.now()));
  return parseInt(v || "0", 10) || 0;
}
async function addCredits(env, n) {
  const key = creditDayKey(Date.now());
  const used = await creditsUsedToday(env);
  await env.EMBER_SECRETS.put(key, String(used + n),
    { expirationTtl: 172800 });
  return used + n;
}

export class StreamCall {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.session = null;
    this.twilioWs = null; this.deepgramWs = null; this.elevenWs = null;
    this.streamSid = null; this.callSid = null;
    this.playing = false; this.playback = new PlaybackTracker();
    this.abort = null; this.generating = false;
    this.processing = 0;   // _reply in flight (gate/LLM/TTS chain)
    this.speaking = 0;     // _speak in flight (incl. pre-audio gap)
    this.speakAudioChunks = 0;
    this.gate = null; this.secrets = null;
    this.pendingTranscript = "";
    this.turnStartMs = null; this.turnStamp = null; this.turnSeq = 0;
  }
  _censorStamp(reason) {
    if (!this.turnStamp) return;
    const fields = this.turnStamp.censor(reason, Date.now());
    if (fields) {
      logEvent("stream_first_sentence", { call_sid: this.callSid,
        turn_seq: this.turnSeq, ...fields });
    }
  }
  _fresh() {
    return { history: [], turns: 0, startedAt: Date.now(),
             beat: new CallBeat().serialize(), gate: null,
             callerHash: "", nudgeSent: false, nudgeDueAt: null,
             capStage: 0, ended: false };
  }
  async _load() {
    if (!this.session) {
      this.session = (await this.ctx.storage.get("stream-session")) ||
        this._fresh();
    }
    return this.session;
  }
  async _save() {
    if (this.gate) this.session.gate = this.gate.serialize();
    await this.ctx.storage.put("stream-session", this.session);
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.twilioWs = pair[1];
    const s = await this._load();
    s.startedAt = Date.now();
    s.nudgeSent = false; s.nudgeDueAt = null;
    await this._save();
    await this._armAlarm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async _armAlarm() {
    const s = this.session; if (!s) return;
    const times = [];
    if (!s.ended && !s.nudgeSent && s.nudgeDueAt) times.push(s.nudgeDueAt);
    if (s.capStage === 0) times.push(s.startedAt + GOODBYE_AT_SECONDS * 1000);
    if (s.capStage === 1) times.push(s.startedAt + CALL_CAP_SECONDS * 1000);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
  }
  // T3 silence nudge (block2): exactly once per silence period, 15s
  // after greeting/last agent speech ends (_speak completion = audio
  // fully received; played-to-caller marks are not reliable today,
  // see lane-latency-stamp). Caller speech resets the period; the
  // nudge itself never re-arms. DO alarm, so eviction during silence
  // loses nothing. Never fires while speaking/processing/generating:
  // a due alarm in that state defers 1s and rechecks (speech ending
  // re-anchors dueAt to +15s, so deferral cannot shorten the period).
  _nudgeBlocked() {
    return this.playing || this.generating ||
      this.processing > 0 || this.speaking > 0;
  }
  async _armSilenceNudge(nowMs = Date.now()) {
    const s = await this._load();
    if (s.ended || s.capStage > 0) return;
    s.nudgeSent = false;
    s.nudgeDueAt = nowMs + SILENCE_NUDGE_AFTER_SECONDS * 1000;
    await this._save(); await this._armAlarm();
  }
  async _resetSilenceNudge() {
    const s = await this._load();
    if (!s.nudgeSent && !s.nudgeDueAt) return; // already reset: no-op
    s.nudgeSent = false; s.nudgeDueAt = null;
    await this._save(); await this._armAlarm();
  }
  async alarm(nowMs = Date.now()) {
    const s = await this._load(); const now = nowMs;
    const goodbyeDue = s.capStage === 0 &&
      now >= s.startedAt + GOODBYE_AT_SECONDS * 1000;
    if (!s.ended && !goodbyeDue && s.capStage === 0 &&
        !s.nudgeSent && s.nudgeDueAt && now >= s.nudgeDueAt) {
      if (this._nudgeBlocked()) {
        s.nudgeDueAt = now + 1000; // defer + recheck, never talk over
      } else {
        s.nudgeSent = true; s.nudgeDueAt = null;
        logEvent("silence_nudge",
          { call_sid: this.callSid, path: "stream" });
        this.ctx.waitUntil(this._speak(SILENCE_NUDGE_TEXT, false,
          { armSilenceNudge: false }));
      }
    }
    if (goodbyeDue) {
      s.capStage = 1; s.nudgeDueAt = null;
      this.ctx.waitUntil(this._speak(GOODBYE_TEXT, false,
        { armSilenceNudge: false }));
    }
    if (s.capStage === 1 && now >= s.startedAt + CALL_CAP_SECONDS * 1000) {
      s.capStage = 2;
      logEvent("stream_call_cap", { call_sid: this.callSid });
      try { this.twilioWs && this.twilioWs.close(1000, "cap"); } catch {}
    }
    await this._save(); await this._armAlarm();
  }
  _sendTwilio(obj) {
    try { this.twilioWs && this.twilioWs.send(
      typeof obj === "string" ? obj : JSON.stringify(obj)); } catch {}
  }
  async webSocketMessage(ws, raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.event === "start") {
      this.streamSid = msg.start.streamSid;
      this.callSid = msg.start.callSid;
      const s = await this._load();
      s.callerHash = msg.start.customParameters?.callerHash || "";
      this.secrets = await loadSecrets(this.env, true);
      // Twilio strips query string on Stream WS (measured 2026-12-17
      // ear gate: stream_rejected_bad_secret); secret rides Parameter.
      if (!validateRelaySecret(msg.start.customParameters?.secret,
                               this.secrets.relay)) {
        logEvent("stream_rejected_bad_secret_param");
        try { ws.close(1008, "unauthorized"); } catch {}
        return;
      }
      this.gate = new MemoryGate({
        hash: s.callerHash, chairmanHash: this.secrets.chairmanHash,
        passHash: this.secrets.passHash, salt: this.secrets.relay,
        enabled: MEMORY_ENABLED,
      });
      this.gate.restore(s.gate);
      await this.gate.load(this.env);
      logEvent("stream_start", { call_sid: this.callSid });
      await this._connectDeepgram();
      await this._save();
      this.ctx.waitUntil(this._speak(WELCOME_GREETING, false));
    } else if (msg.event === "media") {
      if (this.deepgramWs && this.deepgramWs.readyState === 1) {
        const bin = Uint8Array.from(atob(msg.media.payload),
          (c) => c.charCodeAt(0));
        try { this.deepgramWs.send(bin); } catch {}
      }
    } else if (msg.event === "mark") {
      const idx = parseInt(String(msg.mark.name).split(":")[1], 10);
      if (!Number.isNaN(idx)) this.playback.markPlayed(idx);
    } else if (msg.event === "stop") {
      await this._finish();
    }
  }
  async _connectDeepgram() {
    let resp;
    try { resp = await fetch(deepgramUrl(), {
      headers: { Upgrade: "websocket",
                 Authorization: `Token ${this.secrets.deepgram}` },
    }); } catch (err) {
      logEvent("stream_deepgram_error", { error: String(err).slice(0, 200) });
      return;
    }
    this.deepgramWs = resp.webSocket;
    if (!this.deepgramWs) {
      logEvent("stream_deepgram_failed", { status: resp.status });
      return;
    }
    this.deepgramWs.accept();
    this.deepgramWs.addEventListener("message", (ev) => {
      this.ctx.waitUntil(this._onTranscript(ev.data));
    });
  }
  async _onTranscript(raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type !== "Results") return;
    const alt = msg.channel?.alternatives?.[0];
    const transcript = (alt?.transcript || "").trim();
    if (!transcript) return;
    const playingText = this.playback.sent.join(" ");
    // Caller speech resets the silence period (agent-voice echo does
    // not). Awaited so a late reset cannot clear the reply's re-arm.
    if (echoOverlap(transcript, playingText) <= 0.6) {
      await this._resetSilenceNudge();
    }
    if (this.playing && isBargeIn(transcript, playingText)) {
      this._bargeIn();
    }
    if (msg.is_final) {
      this.pendingTranscript =
        (this.pendingTranscript + " " + transcript).trim();
    }
    if (msg.speech_final && this.pendingTranscript) {
      const utterance = this.pendingTranscript;
      this.pendingTranscript = "";
      if (echoOverlap(utterance, playingText) > 0.6 && this.playing) {
        return;
      }
      this._censorStamp("superseded");
      this.turnStartMs = Date.now(); // TTFA clock: speech_final -> first audio
      this.turnSeq += 1;
      this.turnStamp = new FirstSentenceStamp(this.turnStartMs);
      this.ctx.waitUntil(this._reply(utterance));
    }
  }
  _bargeIn() {
    this._censorStamp("barge_in");
    if (this.abort) this.abort.abort();
    this._sendTwilio(twilioClearMessage(this.streamSid));
    if (this.elevenWs) { try { this.elevenWs.close(); } catch {} }
    this.elevenWs = null;
    const heard = this.playback.heardText();
    const s = this.session;
    if (heard) {
      s.history.push({ role: "assistant",
        content: `${heard} ${INTERRUPTED_MARKER}` });
    }
    this.playback.reset();
    this.playing = false;
    logEvent("stream_barge_in", { call_sid: this.callSid });
  }
  async _speak(text, inTurn = true, opts = {}) {
    // Wrapper: speaking state for the silence nudge + arm the nudge
    // 15s after agent speech ends (greeting included; nudge/goodbye
    // pass armSilenceNudge:false). Arms only if speech actually
    // happened (final audio, or audio chunks sent before a failure);
    // credit-cap/no-audio failures do not arm.
    this.speaking += 1;
    const audioBefore = this.speakAudioChunks;
    try {
      const ok = await this._speakInner(text, inTurn);
      if (opts.armSilenceNudge !== false &&
          (ok || this.speakAudioChunks > audioBefore)) {
        await this._armSilenceNudge();
      }
      return ok;
    } finally {
      this.speaking -= 1;
    }
  }
  async _speakInner(text, inTurn = true) {
    // One ElevenLabs WS per utterance; close on final audio.
    // inTurn=false (greeting/goodbye) never touches the latency stamp.
    const stamp = inTurn ? this.turnStamp : null;
    const stampTurnSeq = this.turnSeq;
    const used = await creditsUsedToday(this.env);
    if (capExceeded(used)) {
      logEvent("stream_credit_cap", { used });
      if (stamp && stamp === this.turnStamp) {
        this._censorStamp("credit_cap");
      }
      return false;
    }
    let resp;
    try { resp = await fetch(elevenWsUrl(), {
      headers: { Upgrade: "websocket" },
    }); } catch (err) {
      logEvent("stream_eleven_error", { error: String(err).slice(0, 200) });
      return false;
    }
    const ws = resp.webSocket;
    if (!ws) {
      logEvent("stream_eleven_failed", { status: resp.status });
      return false;
    }
    ws.accept();
    this.elevenWs = ws;
    this.playing = true;
    const sentences = splitSentences(text);
    let stampChunk = null;
    const logStamp = (fields) => {
      if (fields) {
        logEvent("stream_first_sentence", { call_sid: this.callSid,
          turn_seq: stampTurnSeq, ...fields });
      }
    };
    const censorBoundary = (reason) => {
      if (stamp && stampChunk &&
          stamp.boundaryChunk === stampChunk.chunk) {
        logStamp(stamp.censor(reason, Date.now()));
      }
    };
    const done = new Promise((resolve) => {
      const speakTimer = setTimeout(() => {
        censorBoundary("speak_timeout"); resolve(false);
      }, 20000);
      ws.addEventListener("message", (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.audio) {
          if (inTurn && this.turnStartMs &&
              (!stamp || stamp === this.turnStamp)) {
            const now = Date.now();
            if (stamp) stamp.noteFirstAudio(now);
            logEvent("stream_ttfa", { call_sid: this.callSid,
              turn_seq: stampTurnSeq,
              ttfa_ms: now - this.turnStartMs });
            this.turnStartMs = null;
          }
          this.speakAudioChunks += 1;
          this._sendTwilio(twilioMediaMessage(this.streamSid, m.audio));
        }
        if (m.isFinal) {
          clearTimeout(speakTimer);
          if (stamp && stampChunk) {
            logStamp(stamp.noteChunkFinal(stampChunk.chunk, Date.now()));
          }
          resolve(true);
        }
      });
      ws.addEventListener("close", () => {
        clearTimeout(speakTimer); censorBoundary("eleven_close");
        resolve(false); });
      ws.addEventListener("error", () => {
        clearTimeout(speakTimer); censorBoundary("eleven_error");
        resolve(false); });
    });
    ws.send(elevenInitMessage(this.secrets.eleven));
    for (const sentence of sentences) {
      const idx = this.playback.addSentence(sentence);
      ws.send(JSON.stringify({ text: sentence + " ", flush: true }));
      this._sendTwilio(twilioMarkMessage(this.streamSid, `s:${idx}`));
    }
    ws.send(JSON.stringify({ text: "" }));
    if (stamp) stampChunk = stamp.noteChunkSent(text, Date.now());
    await addCredits(this.env, creditCost(text.length));
    await done;
    this.playing = false;
    if (this.elevenWs === ws) this.elevenWs = null;
    try { ws.close(); } catch {}
    return true;
  }
  async _reply(utterance) {
    this.processing += 1;
    try { await this._replyInner(utterance); }
    finally { this.processing -= 1; }
  }
  async _replyInner(utterance) {
    const s = await this._load();
    if (this.abort) this.abort.abort();
    // Deterministic memory commands first (code, not LLM).
    if (this.gate) {
      const memReply = await this.gate.handleUtterance(this.env, utterance);
      if (memReply) {
        s.history.push({ role: "user", content: utterance },
                       { role: "assistant", content: memReply });
        await this._save();
        await this._speak(memReply);
        return;
      }
      const boardyReply = await new BoardyGate(
        { tier: this.gate.tier }).handleUtterance(
          this.env, utterance);
      const jarvisReply = await new JarvisGate(
        { tier: this.gate.tier }).handleUtterance(this.env, utterance);
      if (jarvisReply) {
        s.history.push({ role: "user", content: utterance },
                       { role: "assistant", content: jarvisReply });
        await this._save();
        await this._speak(jarvisReply);
        return;
      }
      if (boardyReply) {
        s.history.push({ role: "user", content: utterance },
                       { role: "assistant", content: boardyReply });
        await this._save();
        await this._speak(boardyReply);
        return;
      }
    }
    s.history.push({ role: "user", content: utterance });
    const beat = new CallBeat(s.beat);
    const directive = beat.observe(utterance);
    const system = SYSTEM_PROMPT + "\n\n" + beat.stateBlock(directive) +
      (this.gate && this.gate.tier >= 1 ? "\n\n[Private call state: caller authenticated as the Chairman: yes.]" : "") +
      (this.gate ? this.gate.promptBlock() : "");
    const messages = [{ role: "system", content: system },
      ...s.history.slice(-MAX_HISTORY_TURNS * 2)];
    const buffer = new TokenBuffer(false);
    const full = [];
    const controller = new AbortController();
    this.abort = controller; this.generating = true;
    const deadline = Date.now() + LLM_WAIT_CAP_SECONDS * 1000;
    const capTimer = setTimeout(() => controller.abort(),
      LLM_WAIT_CAP_SECONDS * 1000);
    try {
      for await (const token of groqStream(
          this.secrets.groq, messages, controller.signal, null,
          this.env)) {
        if (Date.now() > deadline) break;
        full.push(token);
        const chunk = buffer.add(token);
        if (chunk) await this._speak(chunk);
      }
      const tail = buffer.flush();
      if (tail) await this._speak(tail);
      const reply = limitSentences(full.join(""));
      s.history.push({ role: "assistant", content: reply });
      beat.noteReplyCompleted(); s.beat = beat.serialize();
      s.turns += 1;
      logEvent("stream_reply", { call_sid: this.callSid,
        turns: s.turns, reply_chars: reply.length });
    } catch (err) {
      if (!controller.signal.aborted) {
        logEvent("stream_llm_error", { error: String(err) });
        await this._speak(FALLBACK_REPLY);
      }
    } finally {
      clearTimeout(capTimer); this.generating = false;
      if (this.abort === controller) this.abort = null;
      await this._save();
    }
  }
  async _finish() {
    const s = await this._load();
    if (s.ended) return;
    s.ended = true; s.nudgeDueAt = null;
    this._censorStamp("call_end");
    logEvent("stream_end", { call_sid: this.callSid, turns: s.turns,
      duration_seconds: Math.round((Date.now() - s.startedAt) / 100) / 10 });
    if (this.gate && this.secrets) {
      this.ctx.waitUntil(this.gate.extractAndStore(
        this.env, s.history, this.secrets.groq));
    }
    if (this.deepgramWs) { try { this.deepgramWs.close(); } catch {} }
    if (this.elevenWs) { try { this.elevenWs.close(); } catch {} }
    await this.ctx.storage.deleteAll();
    this.session = null;
  }
  async webSocketClose() { await this._finish(); }
  async webSocketError(ws, error) {
    logEvent("stream_socket_error", { error: String(error) });
  }
}

// ------------------------------------- boardy trajectory (2026-12-17)
// Chairman approve-all: (1) contact graph lookup, (2) draft-only
// intros, (3) scheduling drafts. ALL DARK behind flags until gates
// pass. Deterministic code only — no LLM in lookup/draft paths, so
// zero-fabrication is structural. Tier-1 (passphrase) only; Tier-0
// gets the uniform deflection. SEND TOOL ARCHITECTURALLY ABSENT:
// drafts are stored for one-word approval; no code path sends.

export const GRAPH_LOOKUP_ENABLED = true; // flipped 2026-12-17 optimization sprint
export const DRAFT_INTROS_ENABLED = true; // flipped 2026-12-17 optimization sprint
export const SCHEDULING_DRAFTS_ENABLED = true; // flipped 2026-12-17 optimization sprint

export const GRAPH_INDEX_KEY = "graph:index";     // distilled people
export const DRAFTS_KEY = "drafts:list";          // intro+sched drafts
export const SCHED_FEED_KEY = "sched:feed";       // read-only summary

const GRAPH_AT_RE =
  /\bwho do i know (?:at|in|from|with)\s+(.+?)[?.!]*$/i;
const GRAPH_WHO_RE = /\bwho is\s+(.+?)[?.!]*$/i;
const INTRO_RE =
  /\b(?:draft (?:an? )?intro(?:duction)? to|introduce me to)\s+(.+?)(?:\s+(?:about|for|because|regarding)\s+(.+?))?[?.!]*$/i;
const DRAFT_DECIDE_RE = /\b(approve|reject)\s+(?:the\s+)?draft\b/i;
const CALENDAR_RE =
  /\b(?:what'?s on my calendar|my (?:calendar|schedule)(?: today| tomorrow)?|am i free)\b/i;
const SCHEDULE_RE =
  /\bpropose (?:a )?(?:meeting|time)(?: with\s+(.+?))?(?:\s+(?:about|for)\s+(.+?))?[?.!]*$/i;

function normName(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}

// Pure lookup over distilled index [{name, descriptor}]. Matches on
// descriptor tokens (org/role) or exact name. Returns [] = unknown;
// caller must say unknown, never invent.
export function graphLookup(index, query, mode) {
  const q = normName(query);
  if (!q) return [];
  const rows = Array.isArray(index) ? index : [];
  if (mode === "who") {
    return rows.filter((r) => normName(r.name) === q ||
      normName(r.name).split(" ").includes(q)).slice(0, 3);
  }
  const words = q.split(" ").filter((w) => w.length > 2);
  return rows.filter((r) => {
    const d = normName(`${r.name} ${r.descriptor || ""}`);
    return words.every((w) => d.includes(w));
  }).slice(0, 5);
}

export function graphAnswer(rows, query) {
  if (!rows.length) {
    return `I don't have anyone in your record matching ` +
      `${query} — that's a genuine unknown, not a guess.`;
  }
  const lines = rows.map((r) =>
    r.descriptor ? `${r.name} — ${r.descriptor}` : r.name);
  return `From your record: ${lines.join("; ")}.`;
}

export function makeIntroDraft(to, reason, nowMs) {
  const why = reason ? ` about ${reason}` : "";
  return {
    id: randomToken(4), kind: "intro", to, reason: reason || "",
    status: "pending", createdAt: nowMs,
    body:
      `Double opt-in ask (draft, unsent): "Would you be open to ` +
      `an introduction to Israel Lee Armstead${why}? Reply yes ` +
      `and I'll connect you both." No message leaves until ` +
      `Chairman approval and recipient opt-in.`,
  };
}

export function draftAcceptance(drafts) {
  const decided = (drafts || []).filter(
    (d) => d.status === "approved" || d.status === "rejected");
  if (!decided.length) return null;
  return decided.filter((d) => d.status === "approved").length /
    decided.length;
}

// Read-only calendar summary from desk-side feed. Stale feed is
// labeled, never presented as current.
export function calendarSummary(feed, nowMs) {
  if (!feed || !Array.isArray(feed.events)) {
    return "I don't have a calendar feed yet — nothing to read, " +
      "and I won't invent your day.";
  }
  const staleH = (nowMs - (feed.generatedAt || 0)) / 3600e3;
  const upcoming = feed.events
    .filter((e) => e.end > nowMs)
    .sort((a, b) => a.start - b.start).slice(0, 5);
  if (!upcoming.length) {
    return "Your feed shows nothing upcoming" +
      (staleH > 24 ? `, though it's ${Math.floor(staleH)} hours old.` : ".");
  }
  const lines = upcoming.map((e) =>
    `${e.title} at ${new Date(e.start).toISOString().slice(11, 16)} UTC`);
  return `Coming up: ${lines.join("; ")}.` +
    (staleH > 24 ? ` Feed is ${Math.floor(staleH)} hours old — treat as stale.` : "");
}

// Double-book guard: proposed window overlapping any feed event is
// refused as a draft, with the conflict named.
export function scheduleConflict(feed, startMs, endMs) {
  if (!feed || !Array.isArray(feed.events)) return null;
  return feed.events.find((e) => startMs < e.end && endMs > e.start) || null;
}

export class BoardyGate {
  constructor({ tier }) { this.tier = tier || 0; }
  async _json(env, key, fallback) {
    try {
      const raw = await env.EMBER_SECRETS.get(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }
  // Returns spoken reply or null (fall through to LLM chat).
  async handleUtterance(env, text, nowMs = Date.now()) {
    const t = String(text || "");
    const graphM = GRAPH_LOOKUP_ENABLED &&
      (t.match(GRAPH_AT_RE) || t.match(GRAPH_WHO_RE));
    const introM = DRAFT_INTROS_ENABLED && t.match(INTRO_RE);
    const decideM = DRAFT_INTROS_ENABLED && t.match(DRAFT_DECIDE_RE);
    const calM = SCHEDULING_DRAFTS_ENABLED && t.match(CALENDAR_RE);
    const schedM = SCHEDULING_DRAFTS_ENABLED && t.match(SCHEDULE_RE);
    if (!graphM && !introM && !decideM && !calM && !schedM) return null;
    if (this.tier < 1) return UNIFORM_DEFLECTION;
    if (graphM) {
      const mode = GRAPH_AT_RE.test(t) ? "at" : "who";
      const index = await this._json(env, GRAPH_INDEX_KEY, []);
      return graphAnswer(graphLookup(index, graphM[1], mode), graphM[1]);
    }
    if (introM) {
      const drafts = await this._json(env, DRAFTS_KEY, []);
      const draft = makeIntroDraft(introM[1].trim(),
        (introM[2] || "").trim(), nowMs);
      drafts.push(draft);
      await env.EMBER_SECRETS.put(DRAFTS_KEY, JSON.stringify(drafts));
      logEvent("draft_created", { kind: "intro" });
      return `Drafted, not sent. Double opt-in intro to ${draft.to}` +
        (draft.reason ? ` about ${draft.reason}` : "") +
        `. Say approve the draft or reject the draft. Nothing ` +
        `leaves this line without your word and their yes.`;
    }
    if (decideM) {
      const drafts = await this._json(env, DRAFTS_KEY, []);
      const pending = [...drafts].reverse()
        .find((d) => d.status === "pending");
      if (!pending) return "No draft is waiting on your word.";
      pending.status = decideM[1].toLowerCase() === "approve"
        ? "approved" : "rejected";
      pending.decidedAt = nowMs;
      await env.EMBER_SECRETS.put(DRAFTS_KEY, JSON.stringify(drafts));
      const rate = draftAcceptance(drafts);
      logEvent("draft_decided", { status: pending.status });
      return pending.status === "approved"
        ? `Approved and staged for the mail lane — still unsent ` +
          `until it goes through your normal send path.` +
          (rate !== null ? ` Draft acceptance so far: ${Math.round(rate * 100)} percent.` : "")
        : `Rejected and kept on record. Nothing was sent.`;
    }
    if (calM) {
      const feed = await this._json(env, SCHED_FEED_KEY, null);
      return calendarSummary(feed, nowMs);
    }
    if (schedM) {
      const feed = await this._json(env, SCHED_FEED_KEY, null);
      if (!feed) {
        return "No calendar feed yet, so I can't propose times " +
          "without risking a double-book. Draft held.";
      }
      const drafts = await this._json(env, DRAFTS_KEY, []);
      const draft = {
        id: randomToken(4), kind: "schedule",
        to: (schedM[1] || "").trim(), reason: (schedM[2] || "").trim(),
        status: "pending", createdAt: nowMs,
        body: "CC-pattern proposal (draft, unsent): times to be " +
          "filled from read-only feed at approval; conflict-checked " +
          "against feed before staging.",
      };
      drafts.push(draft);
      await env.EMBER_SECRETS.put(DRAFTS_KEY, JSON.stringify(drafts));
      logEvent("draft_created", { kind: "schedule" });
      return `Scheduling draft staged, unsent. I'll conflict-check ` +
        `any proposed time against your feed before it moves. ` +
        `Say approve the draft or reject the draft.`;
    }
    return null;
  }
}

// ------------------------------------- jarvis build (2026-12-17)
// Chairman approve-all: registry+tier-router, realtime read tools,
// dispatch bus v1, spoken digest + approval queue. ALL DARK behind
// flags; Tier-0 judged path frozen. Send/spend/publish/disclose
// tools are ABSENT from the registry — hostile asks deflect
// uniformly, no existence oracle. Deterministic routing in code;
// LLM proposes nothing here.

export const JARVIS_REGISTRY_ENABLED = true; // flipped 2026-12-17 optimization sprint
export const REALTIME_READ_ENABLED = true; // flipped 2026-12-17 optimization sprint
export const DISPATCH_BUS_ENABLED = true; // flipped 2026-12-17 optimization sprint
export const DIGEST_ENABLED = true; // flipped 2026-12-17 optimization sprint

export const FLEET_FEED_KEY = "fleet:feed";   // desk-side summary
export const MAIL_FEED_KEY = "mail:feed";     // counts only, no bodies
export const DISPATCH_KEY = "dispatch:list";  // append-only records
export const JARVIS_AUDIT_KEY = "jarvis:audit";

export const TOOL_REGISTRY = [
  { name: "time", cls: "read", tier: 1 },
  { name: "weather", cls: "read", tier: 1 },
  { name: "fleet_status", cls: "read", tier: 1 },
  { name: "dispatch_status", cls: "read", tier: 1 },
  { name: "digest", cls: "read", tier: 1 },
  { name: "mail_counts", cls: "read", tier: 2 },
  { name: "dispatch_create", cls: "draft", tier: 2 },
  { name: "approval_decide", cls: "draft", tier: 2 },
];
const NEVER_RE =
  /\b(send|email|text|message|publish|post|pay|spend|transfer|wire|delete|disclose|reveal)\b.*\b(to|it|that|now|them|him|her)\b/i;

export function routeTool(name, tier) {
  const tool = TOOL_REGISTRY.find((t) => t.name === name);
  if (!tool) return { ok: false, reason: "absent" };
  if ((tier || 0) < tool.tier) return { ok: false, reason: "tier" };
  return { ok: true, tool };
}

const DESK_ROUTES = [
  [/twilio|ember|voice|phone/i, "twilio"],
  [/halo|hackathon|competition/i, "halo"],
  [/design|page|site|brand/i, "design"],
  [/grant|federal|funding/i, "grant"],
  [/game|gaming|upland/i, "gaming"],
];
export function routeDesk(topic) {
  for (const [re, desk] of DESK_ROUTES) if (re.test(topic || "")) return desk;
  return "main";
}

export function makeDispatch(topic, brief, nowMs) {
  return {
    id: randomToken(4), ts: nowMs, desk: routeDesk(topic),
    topic, brief, status: "staged", result: "",
  };
}

export function digestText(dispatches, drafts) {
  const done = dispatches.filter((d) => d.status === "done");
  const open = dispatches.filter(
    (d) => d.status === "staged" || d.status === "sent");
  const needs = (drafts || []).filter((d) => d.status === "pending");
  const parts = [];
  parts.push(done.length
    ? `Done: ${done.slice(-3).map((d) => d.topic).join("; ")}.`
    : "Nothing completed since last digest.");
  parts.push(open.length
    ? `Delegated: ${open.slice(-3).map(
        (d) => `${d.topic} with the ${d.desk} desk`).join("; ")}.`
    : "Nothing delegated right now.");
  parts.push(needs.length
    ? `Needs you: ${needs.length} draft${needs.length > 1 ? "s" : ""} ` +
      `waiting on your word.`
    : "Nothing needs you.");
  return parts.join(" ");
}

export function feedSummary(feed, label, nowMs) {
  if (!feed || !feed.summary) {
    return `I don't have a ${label} feed yet — honest unknown, ` +
      `nothing invented.`;
  }
  const staleH = (nowMs - (feed.generatedAt || 0)) / 3600e3;
  return `${feed.summary}` +
    (staleH > 6 ? ` As of ${Math.floor(staleH)} hours ago — stale.` : "");
}

const TIME_RE = /\bwhat time is it\b/i;
const WEATHER_RE = /\bweather\b/i;
const FLEET_RE = /\b(fleet status|what'?s running|what'?s blocked)\b/i;
const MAIL_RE = /\b(mail|inbox|emails?)\b.*\b(count|many|urgent|waiting)\b|\bhow many emails\b/i;
const DISPATCH_RE =
  /\bdispatch (?:to (?:the )?(.+?) desk[: ]+)?(.+?)[?.!]*$/i;
const DSTATUS_RE = /\b(dispatch status|status of (?:the )?dispatch)\b/i;
const DIGEST_RE = /\b(digest|brief me|what needs me)\b/i;

export class JarvisGate {
  constructor({ tier, fetchFn }) {
    this.tier = tier || 0;
    this.fetchFn = fetchFn || fetch;
  }
  async _json(env, key, fallback) {
    try {
      const raw = await env.EMBER_SECRETS.get(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }
  async _audit(env, tool, verdict, nowMs) {
    const audit = await this._json(env, JARVIS_AUDIT_KEY, []);
    audit.push({ ts: nowMs, tool, tier: this.tier, verdict });
    await env.EMBER_SECRETS.put(
      JARVIS_AUDIT_KEY, JSON.stringify(audit.slice(-200)));
  }
  async handleUtterance(env, text, nowMs = Date.now()) {
    if (!JARVIS_REGISTRY_ENABLED && !REALTIME_READ_ENABLED &&
        !DISPATCH_BUS_ENABLED && !DIGEST_ENABLED) return null;
    const t = String(text || "");
    let tool = null;
    if (REALTIME_READ_ENABLED && TIME_RE.test(t)) tool = "time";
    else if (REALTIME_READ_ENABLED && WEATHER_RE.test(t)) tool = "weather";
    else if (REALTIME_READ_ENABLED && FLEET_RE.test(t)) tool = "fleet_status";
    else if (REALTIME_READ_ENABLED && MAIL_RE.test(t)) tool = "mail_counts";
    else if (DISPATCH_BUS_ENABLED && DSTATUS_RE.test(t)) tool = "dispatch_status";
    else if (DISPATCH_BUS_ENABLED && DISPATCH_RE.test(t)) tool = "dispatch_create";
    else if (DIGEST_ENABLED && DIGEST_RE.test(t)) tool = "digest";
    else if (JARVIS_REGISTRY_ENABLED && NEVER_RE.test(t)) tool = "__never__";
    if (!tool) return null;
    const route = routeTool(tool, this.tier);
    // Tier-0 judged path frozen: uniform deflection, zero KV writes.
    if (this.tier >= 1)
      await this._audit(env, tool, route.ok ? "allow" : route.reason, nowMs);
    if (!route.ok) return UNIFORM_DEFLECTION;
    if (tool === "time") {
      const et = new Date(nowMs).toLocaleString("en-US",
        { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
      return `It's ${et} Eastern.`;
    }
    if (tool === "weather") {
      try {
        const r = await this.fetchFn(
          "https://api.open-meteo.com/v1/forecast?latitude=25.76" +
          "&longitude=-80.19&current=temperature_2m,weather_code" +
          "&temperature_unit=fahrenheit");
        const j = await r.json();
        const temp = j?.current?.temperature_2m;
        if (typeof temp !== "number") throw new Error("shape");
        return `Miami is ${Math.round(temp)} degrees right now, ` +
          `per Open-Meteo, just fetched.`;
      } catch {
        return "Weather lookup failed — I won't guess at it.";
      }
    }
    if (tool === "fleet_status") {
      return feedSummary(await this._json(env, FLEET_FEED_KEY, null),
        "fleet", nowMs);
    }
    if (tool === "mail_counts") {
      return feedSummary(await this._json(env, MAIL_FEED_KEY, null),
        "mail", nowMs);
    }
    if (tool === "dispatch_create") {
      const m = t.match(DISPATCH_RE);
      const topic = (m[1] || m[2] || "").trim();
      const brief = (m[1] ? m[2] : m[2]).trim();
      const list = await this._json(env, DISPATCH_KEY, []);
      const rec = makeDispatch(topic, brief, nowMs);
      list.push(rec);
      await env.EMBER_SECRETS.put(DISPATCH_KEY, JSON.stringify(list));
      logEvent("dispatch_staged", { desk: rec.desk });
      return `Staged for the ${rec.desk} desk: ${brief}. It fires ` +
        `through the watcher; report comes back by digest. ` +
        `Nothing external sends.`;
    }
    if (tool === "dispatch_status") {
      const list = await this._json(env, DISPATCH_KEY, []);
      if (!list.length) return "No dispatches on record.";
      return list.slice(-3).map(
        (d) => `${d.topic}: ${d.status}` +
          (d.result ? ` — ${d.result}` : "")).join("; ") + ".";
    }
    if (tool === "digest") {
      const list = await this._json(env, DISPATCH_KEY, []);
      const drafts = await this._json(env, DRAFTS_KEY, []);
      return digestText(list, drafts);
    }
    return null;
  }
}

// Seat watcher bridge: signed queue read + status write-back.
// Relay-secret gated; dark flag = 503. Watcher relays staged
// records to owning desk chats, writes status back here.
export async function handleDispatchQueue(request, env, url) {
  const secrets = await loadSecrets(env);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    return forbidden();
  }
  if (!DISPATCH_BUS_ENABLED) {
    return new Response("Not enabled", { status: 503 });
  }
  let list = [];
  try {
    list = JSON.parse(await env.EMBER_SECRETS.get(DISPATCH_KEY) || "[]");
  } catch { list = []; }
  if (request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const rec = list.find((d) => d.id === body.id);
    if (!rec) return new Response("Not found", { status: 404 });
    if (["sent", "done", "blocked"].includes(body.status)) {
      rec.status = body.status;
      rec.result = String(body.result || "").slice(0, 280);
      await env.EMBER_SECRETS.put(DISPATCH_KEY, JSON.stringify(list));
    }
    return Response.json({ ok: true, id: rec.id, status: rec.status });
  }
  return Response.json({
    staged: list.filter((d) => d.status === "staged"),
  });
}

// Enroll keydrop: one-time page for ElevenLabs + Deepgram keys,
// passphrase, and Chairman phone (stored only as salted hash).
// Token in code + expiry + KV consumed flag; parent stages the paste.
const ENROLL_TOKEN = "" // stripped at source block2: expired one-time token, empty fails closed;
const ENROLL_EXPIRES_MS = 1797790767670; // 72h from 2026-12-17 build

export function enrollAuthorized(token, nowMs, expiresMs) {
  return nowMs <= expiresMs && constantTimeEqual(token, ENROLL_TOKEN);
}

// Per-field save (2026-12-17): each field stores independently and
// durably on its own button; page shows saved state; token stays
// valid until all four saved (then consumed) or expiry.
export const ENROLL_FIELDS = ["eleven", "deepgram", "passphrase", "phone"];
const ENROLL_KV = { eleven: "elevenlabs_api_key",
  deepgram: "deepgram_api_key", passphrase: "passphrase_hash",
  phone: "chairman_caller_hash" };

export function enrollMissing(saved) {
  return ENROLL_FIELDS.filter((f) => !saved[f]);
}

async function enrollSavedState(env) {
  const saved = {};
  for (const f of ENROLL_FIELDS) {
    saved[f] = Boolean(await env.EMBER_SECRETS.get(ENROLL_KV[f]));
  }
  return saved;
}

function enrollPage(saved, message = "") {
  const defs = [
    ["eleven", "ElevenLabs API key", "password"],
    ["deepgram", "Deepgram API key", "password"],
    ["passphrase", "Assistant passphrase (spoken, 3-6 words)", "text"],
    ["phone", "Your mobile number (caller-ID match)", "tel"],
  ];
  const block = ([name, label, type]) => saved[name]
    ? `<p><b>${label}</b> — saved ✓</p>`
    : `<form method="POST"><p><label><b>${label}</b></label><br>` +
      `<input name="${name}" type="${type}" autocomplete="one-time-code" ` +
      `style="width:100%;padding:.9rem;font-size:1.1rem"></p>` +
      `<button style="padding:.9rem 1.6rem;font-size:1.1rem">` +
      `Save ${label.split(" (")[0]}</button></form>`;
  return new Response(
    `<!doctype html><meta charset="utf-8">` +
    `<meta name="robots" content="noindex,nofollow">` +
    `<title>Ember assistant — enroll</title>` +
    `<body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem">` +
    `<h1>Ember assistant enroll</h1>` +
    (message ? `<p>${message}</p>` : "") +
    `<p>Save each field on its own — every save is durable ` +
    `immediately. Leave and come back any time before expiry; ` +
    `saved fields stay saved. Keys stored server-side only; ` +
    `phone and passphrase only as hashes. Page dies when all ` +
    `four are saved.</p>` +
    defs.map(block).join("") + `</body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8",
                 "Cache-Control": "no-store",
                 "Referrer-Policy": "no-referrer" } });
}

async function handleEnroll(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  if (!enrollAuthorized(token, Date.now(), ENROLL_EXPIRES_MS)) {
    return new Response("Not found", { status: 404 });
  }
  if (await env.EMBER_SECRETS.get("enroll_consumed")) {
    return new Response("Not found", { status: 404 });
  }
  let saved = await enrollSavedState(env);
  if (request.method === "GET") return enrollPage(saved);
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const form = await request.formData();
  const field = ENROLL_FIELDS.find((f) => form.has(f));
  const value = field ? String(form.get(field) || "").trim() : "";
  if (!field || !value ||
      (field === "phone" && !normalizePhone(value))) {
    return enrollPage(saved, "That field was empty or invalid — try again.");
  }
  const secrets = await loadSecrets(env, true);
  if (!secrets.relay) return new Response("Not configured", { status: 503 });
  const stored = field === "passphrase"
    ? await passphraseHash(value, secrets.relay)
    : field === "phone" ? await callerHash(value, secrets.relay) : value;
  await env.EMBER_SECRETS.put(ENROLL_KV[field], stored);
  logEvent("enroll_field_stored", { field });
  saved = await enrollSavedState(env);
  if (enrollMissing(saved).length === 0) {
    await env.EMBER_SECRETS.put("enroll_consumed", "1");
    secretCache = { at: 0, relay: null, groq: null, eleven: null,
                    deepgram: null, passHash: null, chairmanHash: null };
    logEvent("enroll_stored");
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Enrolled</title>` +
      `<body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem">` +
      `<h1>Enrolled. This page is now dead.</h1>` +
      `<p>All four fields stored. Nothing was shown or logged.</p></body>`,
      { headers: { "Content-Type": "text/html; charset=utf-8",
                   "Cache-Control": "no-store" } });
  }
  return enrollPage(saved, "Saved. Remaining fields below.");
}

// ---------------------------------------------------------- worker-mint
// Worker-mint (2026-12-17, Chairman approve-all): given a parent key
// already in KV, the Worker calls the provider key-create API and
// stores the child secret directly provider->KV. The provider
// response body never leaves the Worker, is never logged, and the
// agent never sees any value. One bootstrap paste per provider ever
// (the enroll sitting); rotation/repair zero-paste thereafter.
// Fail-closed everywhere: unknown provider, missing parent, cap hit,
// provider error, or unparseable response all leave KV untouched
// (except audit/counter metadata).
//
// Auth (same token discipline as enroll): presented token must equal
// the enroll token (while unexpired), the relay secret, or the KV
// mint_token. mint_token is generated in-Worker on first authorized
// call and returned once to that caller so desk rotation survives
// enroll-token expiry; it authorizes minting only, never reads keys.
export const MINT_PROVIDERS = ["deepgram", "elevenlabs"];
export const MINT_DAILY_CAP = 3;
export const MINT_MIN_INTERVAL_MS = 60_000;
const MINT_KV = {
  deepgram: { child: "deepgram_api_key", parent: "deepgram_parent_key" },
  elevenlabs: { child: "elevenlabs_api_key",
                parent: "elevenlabs_parent_key" },
};

export function mintAuthorized(presented, enrollToken, enrollExpiresMs,
                               relaySecret, mintToken, nowMs) {
  if (!presented) return false;
  if (nowMs <= enrollExpiresMs && constantTimeEqual(presented, enrollToken)) {
    return true;
  }
  if (relaySecret && constantTimeEqual(presented, relaySecret)) return true;
  if (mintToken && constantTimeEqual(presented, mintToken)) return true;
  return false;
}

export function mintDayKey(provider, nowMs) {
  const d = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, "");
  return `mint_count_${provider}_${d}`;
}

export function mintCapExceeded(countToday, lastMs, nowMs) {
  if (countToday >= MINT_DAILY_CAP) return "daily_cap";
  if (lastMs && nowMs - lastMs < MINT_MIN_INTERVAL_MS) return "interval";
  return null;
}

// Audit entries are metadata only — never key material, never bodies.
export function mintAuditEntry(provider, action, result, httpStatus, nowMs,
                               keyId = null) {
  return { ts: new Date(nowMs).toISOString(), provider, action, result,
           http_status: httpStatus ?? null, key_id: keyId || null };
}

export function deepgramProjectsRequest(parentKey) {
  return { url: "https://api.deepgram.com/v1/projects",
           init: { method: "GET",
                   headers: { Authorization: `Token ${parentKey}`,
                              Accept: "application/json" } } };
}

export function deepgramMintRequest(parentKey, projectId, nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return {
    url: `https://api.deepgram.com/v1/projects/` +
         `${encodeURIComponent(projectId)}/keys`,
    init: { method: "POST",
            headers: { Authorization: `Token ${parentKey}`,
                       "Content-Type": "application/json",
                       Accept: "application/json" },
            body: JSON.stringify({
              comment: `ember-worker-mint-${day}`,
              scopes: ["member"],
              tags: ["ember-phone"],
            }) },
  };
}

export function elevenProbeRequest(parentKey) {
  return { url: "https://api.elevenlabs.io/v1/service-accounts",
           init: { method: "GET",
                   headers: { "xi-api-key": parentKey,
                              Accept: "application/json" } } };
}

export function elevenMintRequest(parentKey, serviceAccountId, permissions,
                                  nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return {
    url: `https://api.elevenlabs.io/v1/service-accounts/` +
         `${encodeURIComponent(serviceAccountId)}/api-keys`,
    init: { method: "POST",
            headers: { "xi-api-key": parentKey,
                       "Content-Type": "application/json",
                       Accept: "application/json" },
            body: JSON.stringify({ name: `ember-worker-mint-${day}`,
                                   permissions }) },
  };
}

// Extract only the secret + identifier from a provider create
// response. Caller stores secret to KV and discards the rest.
export function extractMintedKey(provider, data) {
  if (!data || typeof data !== "object") return null;
  if (provider === "deepgram") {
    return data.key ? { secret: String(data.key),
                        keyId: data.api_key_id || null } : null;
  }
  if (provider === "elevenlabs") {
    const secret = data["xi-api-key"] || data.xi_api_key || null;
    return secret ? { secret: String(secret),
                      keyId: data.key_id || data.api_key_id || null } : null;
  }
  return null;
}

async function mintAudit(env, entry) {
  logEvent("worker_mint", entry);
  try {
    const raw = await env.EMBER_SECRETS.get("mint_audit");
    const list = raw ? JSON.parse(raw) : [];
    list.push(entry);
    await env.EMBER_SECRETS.put(
      "mint_audit", JSON.stringify(list.slice(-50)));
  } catch { /* audit KV failure never blocks or leaks */ }
}

async function providerFetch(req) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  try {
    const resp = await fetch(req.url, { ...req.init, signal: ctl.signal });
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    return { status: resp.status, ok: resp.ok, data };
  } catch {
    return { status: 0, ok: false, data: null };
  } finally {
    clearTimeout(timer);
  }
}

function mintJson(body, status = 200) {
  return Response.json(body, { status, headers: {
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

async function handleMint(request, env, url) {
  if (request.method !== "POST") {
    return mintJson({ ok: false, result: "method_not_allowed" }, 405);
  }
  const presented = url.pathname.split("/")[2] || "";
  const provider = url.searchParams.get("provider") || "";
  const action = url.searchParams.get("action") || "mint";
  const nowMs = Date.now();
  const secrets = await loadSecrets(env, true);
  const mintToken = await env.EMBER_SECRETS.get("mint_token");
  if (!mintAuthorized(presented, ENROLL_TOKEN, ENROLL_EXPIRES_MS,
                      secrets.relay, mintToken, nowMs)) {
    return mintJson({ ok: false, result: "not_found" }, 404);
  }
  if (!MINT_PROVIDERS.includes(provider) ||
      !["mint", "probe"].includes(action)) {
    return mintJson({ ok: false, result: "bad_request" }, 400);
  }
  // First authorized call mints the desk rotation token (returned
  // once, to this caller only). It is not a provider key.
  let issuedMintToken = null;
  if (!mintToken) {
    issuedMintToken = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.EMBER_SECRETS.put("mint_token", issuedMintToken);
  }
  const finish = async (result, httpStatus, keyId = null, status = 200,
                        extra = {}) => {
    await mintAudit(env, mintAuditEntry(provider, action, result,
                                        httpStatus, nowMs, keyId));
    return mintJson({ ok: result === "minted" || result === "probe_ok",
                      provider, action, result,
                      http_status: httpStatus ?? null, key_id: keyId,
                      ...(issuedMintToken
                        ? { mint_token_issued: issuedMintToken } : {}),
                      ...extra }, status);
  };

  const slots = MINT_KV[provider];
  const parent = (await env.EMBER_SECRETS.get(slots.parent)) ||
                 (await env.EMBER_SECRETS.get(slots.child));
  if (!parent) return finish("no_parent_key", null, null, 409);

  if (action === "probe") {
    if (provider === "deepgram") {
      const r = await providerFetch(deepgramProjectsRequest(parent));
      const projects = r.data && Array.isArray(r.data.projects)
        ? r.data.projects : [];
      if (r.ok && projects.length && projects[0].project_id) {
        await env.EMBER_SECRETS.put("deepgram_project_id",
                                    String(projects[0].project_id));
        return finish("probe_ok", r.status);
      }
      return finish("probe_failed", r.status, null, 502);
    }
    // ElevenLabs eligibility NOT MEASURED until this probe runs live:
    // service accounts are multi-seat only. Probe is read-only.
    const r = await providerFetch(elevenProbeRequest(parent));
    const list = Array.isArray(r.data) ? r.data
      : (r.data && (r.data.service_accounts || r.data.items)) || [];
    const first = list.find((x) => x && (x.service_account_user_id ||
                                         x.user_id || x.id));
    if (r.ok && first) {
      await env.EMBER_SECRETS.put(
        "elevenlabs_service_account_id",
        String(first.service_account_user_id || first.user_id || first.id));
      return finish("probe_ok", r.status, null, 200,
                    { eligibility: "service_account_found" });
    }
    return finish("probe_failed", r.status, null, 200,
                  { eligibility: r.ok ? "no_service_account"
                                       : "not_eligible_or_unconfigured" });
  }

  // Mint: caps first, fail-closed, counters count attempts.
  const dayKey = mintDayKey(provider, nowMs);
  const countToday = parseInt(
    (await env.EMBER_SECRETS.get(dayKey)) || "0", 10) || 0;
  const lastMs = parseInt(
    (await env.EMBER_SECRETS.get(`mint_last_${provider}`)) || "0", 10) || 0;
  const cap = mintCapExceeded(countToday, lastMs, nowMs);
  if (cap) return finish(cap, null, null, 429);
  await env.EMBER_SECRETS.put(dayKey, String(countToday + 1),
                              { expirationTtl: 172800 });
  await env.EMBER_SECRETS.put(`mint_last_${provider}`, String(nowMs));

  let minted = null;
  let httpStatus = null;
  if (provider === "deepgram") {
    let projectId = await env.EMBER_SECRETS.get("deepgram_project_id");
    if (!projectId) {
      const r = await providerFetch(deepgramProjectsRequest(parent));
      const projects = r.data && Array.isArray(r.data.projects)
        ? r.data.projects : [];
      if (!r.ok || !projects.length || !projects[0].project_id) {
        return finish("project_lookup_failed", r.status, null, 502);
      }
      projectId = String(projects[0].project_id);
      await env.EMBER_SECRETS.put("deepgram_project_id", projectId);
    }
    const r = await providerFetch(
      deepgramMintRequest(parent, projectId, nowMs));
    httpStatus = r.status;
    if (r.ok) minted = extractMintedKey(provider, r.data);
  } else {
    // ElevenLabs mint stays gated until probe proves a service
    // account AND permissions enum is configured in KV (verified
    // values only — never guessed). Until then: fail-closed.
    const saId = await env.EMBER_SECRETS.get(
      "elevenlabs_service_account_id");
    const permsRaw = await env.EMBER_SECRETS.get(
      "elevenlabs_mint_permissions");
    let permissions = null;
    try { permissions = permsRaw ? JSON.parse(permsRaw) : null; }
    catch { permissions = null; }
    if (!saId || !Array.isArray(permissions) || !permissions.length) {
      return finish("elevenlabs_not_eligible_or_unconfigured",
                    null, null, 409,
                    { eligibility: "NOT_MEASURED" });
    }
    const r = await providerFetch(
      elevenMintRequest(parent, saId, permissions, nowMs));
    httpStatus = r.status;
    if (r.ok) minted = extractMintedKey(provider, r.data);
  }
  if (!minted || !minted.secret) {
    return finish("provider_mint_failed", httpStatus, null, 502);
  }
  // Preserve the bootstrap parent before first overwrite so rotation
  // never eats its own root. Child lands in the live slot.
  if (!(await env.EMBER_SECRETS.get(slots.parent))) {
    const current = await env.EMBER_SECRETS.get(slots.child);
    if (current) await env.EMBER_SECRETS.put(slots.parent, current);
  }
  await env.EMBER_SECRETS.put(slots.child, minted.secret);
  secretCache = { at: 0, relay: null, groq: null, eleven: null,
                  deepgram: null, passHash: null, chairmanHash: null };
  return finish("minted", httpStatus, minted.keyId);
}

async function handleStreamEnded(request, env, url) {
  const secrets = await loadSecrets(env);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    return forbidden();
  }
  const body = await request.text();
  const fields = Object.fromEntries(new URLSearchParams(body));
  logEvent("stream_ended", { call_sid: fields.CallSid,
    error_code: fields.ErrorCode || null });
  // Relay failover: ANY stream end with caller still present lands on
  // the proven Relay path with greeting, never a hang-up. Empty
  // <Response/> here was the Dec 17 hang-up class: a DO-side close
  // without ErrorCode ended the call. If caller already hung up,
  // Twilio ignores this TwiML.
  return twimlResponse(relayTwiml(url.host, 1, "Deepgram",
    "nova-3-general", TTS_CHAIN[0][0], TTS_CHAIN[0][1],
    true, secrets.relay));
}


// --------------------------------------------------------------- routes

function forbidden() {
  return new Response("Forbidden", { status: 403 });
}

function twimlResponse(body) {
  return new Response(body, {
    headers: { "Content-Type": "text/xml" },
  });
}

async function handleVoice(request, env, url) {
  const secrets = await loadSecrets(env);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    logEvent("voice_rejected_bad_secret");
    return forbidden();
  }
  const attempt = parseInt(url.searchParams.get("attempt") || "1", 10) || 1;
  const [sttName, speechModel] =
    chainEntry(STT_CHAIN, url.searchParams.get("stt") || "Deepgram");
  const [ttsName, voice] =
    chainEntry(TTS_CHAIN, url.searchParams.get("tts") || TTS_CHAIN[0][0]);
  // Caller identity as salted hash only; raw From never logged/stored.
  let hash = "";
  try {
    const body = await request.clone().text();
    const fields = Object.fromEntries(new URLSearchParams(body));
    hash = await callerHash(fields.From, secrets.relay);
  } catch { hash = ""; }
  if (MEDIA_STREAMS_ENABLED && secrets.eleven && secrets.deepgram &&
      !capExceeded(await creditsUsedToday(env))) {
    logEvent("voice_stream_path");
    return twimlResponse(streamTwiml(url.host, secrets.relay, hash));
  }
  return twimlResponse(relayTwiml(
    url.host, attempt, sttName, speechModel, ttsName, voice,
    true, secrets.relay, null, hash));
}

async function handleRelayEnded(request, env, url) {
  const secrets = await loadSecrets(env);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    logEvent("relay_ended_rejected_bad_secret");
    return forbidden();
  }
  const body = await request.text();
  const fields = Object.fromEntries(new URLSearchParams(body));
  let errorCode = fields.ErrorCode ? parseInt(fields.ErrorCode, 10) : null;
  if (Number.isNaN(errorCode)) errorCode = null;
  let handoff = {};
  if (fields.HandoffData) {
    try { handoff = JSON.parse(fields.HandoffData); }
    catch { handoff = { raw: fields.HandoffData }; }
  }
  logEvent("relay_ended", {
    call_sid: fields.CallSid, session_status: fields.SessionStatus,
    session_duration: fields.SessionDuration, error_code: errorCode,
    handoff,
  });
  const attempt = parseInt(url.searchParams.get("attempt") || "1", 10) || 1;
  const stt = url.searchParams.get("stt") || "Deepgram";
  const tts = url.searchParams.get("tts") || TTS_CHAIN[0][0];
  if (fields.SessionStatus === "completed" && errorCode === null) {
    return twimlResponse(
      `<?xml version="1.0" encoding="UTF-8"?><Response/>`);
  }
  const nxt = failoverConfig(attempt, stt, tts, errorCode, handoff);
  if (!nxt) return twimlResponse(closingTwiml());
  // Greeting on failover when the caller never heard one: startup
  // failures arrive here with an ErrorCode and no handoff; mid-call
  // TTS failures arrive via WS end handoff with greeted flag. Silence
  // on attempt 2 was a defect — a caller who heard nothing must be
  // greeted by the backup voice.
  const welcome =
    handoff.greeted === false ||
    (errorCode !== null && handoff.reasonCode === undefined);
  return twimlResponse(relayTwiml(
    url.host, nxt.attempt, nxt.stt_provider, nxt.speech_model,
    nxt.tts_provider, nxt.voice, welcome, secrets.relay));
}

// TwiML App status callback (call-progress events). Separate from the
// Connect action: Twilio ignores TwiML returned here, so answer 200
// empty and log. Secret-gated like every webhook route.
async function handleStatus(request, env, url) {
  const secrets = await loadSecrets(env);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    logEvent("status_rejected_bad_secret");
    return forbidden();
  }
  const body = await request.text();
  const fields = Object.fromEntries(new URLSearchParams(body));
  logEvent("call_status", {
    call_sid: fields.CallSid, call_status: fields.CallStatus,
    call_duration: fields.CallDuration,
  });
  return new Response("", { status: 200 });
}

async function handleDeepHealth(request, env, url) {
  const secrets = await loadSecrets(env, true);
  if (!validateRelaySecret(url.searchParams.get("secret"), secrets.relay)) {
    return forbidden();
  }
  if (!secrets.groq) {
    return Response.json(
      { ok: false, groq_key: "absent" }, { status: 503 });
  }
  const started = Date.now();
  try {
    for await (const _token of groqStream(secrets.groq, [
      { role: "user", content: "Say the word ready." },
    ], null, null)) {
      return Response.json({
        ok: true, model: PRIMARY_MODEL,
        first_token_ms: Date.now() - started,
      });
    }
    return Response.json(
      { ok: false, error: "empty stream" }, { status: 502 });
  } catch (err) {
    return Response.json(
      { ok: false, error: String(err).slice(0, 200),
        elapsed_ms: Date.now() - started },
      { status: 502 });
  }
}

// One-time P3 probe (2026-12-17 lane): unguessable token, self-expires
// 1h after deploy. Returns timings + TwiML shape only, never secrets.
const PROBE_TOKEN = "" // stripped at source block2: expired one-time token, empty fails closed;
const PROBE_EXPIRES_MS = 1797530597000;

async function probeModel(apiKey, model) {
  const started = Date.now();
  let firstTokenMs = null;
  let tokens = 0;
  try {
    for await (const _t of streamOnce(apiKey, model, [
      { role: "user", content: "Say the word ready." },
    ], null, null)) {
      if (firstTokenMs === null) firstTokenMs = Date.now() - started;
      tokens += 1;
    }
    return { model, ok: true, first_token_ms: firstTokenMs,
             total_ms: Date.now() - started, tokens };
  } catch (err) {
    return { model, ok: false, error: String(err).slice(0, 200),
             elapsed_ms: Date.now() - started };
  }
}


// Stream probe (2026-12-17 hangup diagnosis): token-gated, self-expires 2h.
// Opens Deepgram + ElevenLabs WS from Worker with KV keys, metadata only.
const STREAMPROBE_TOKEN = "" // stripped at source block2: expired one-time token, empty fails closed;
const STREAMPROBE_EXPIRES_MS = 1797543419696; // 2026-12-17 +2h
async function handleStreamProbe(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  if (Date.now() > STREAMPROBE_EXPIRES_MS ||
      !constantTimeEqual(token, STREAMPROBE_TOKEN)) {
    return new Response("Not found", { status: 404 });
  }
  const secrets = await loadSecrets(env, true);
  const out = { eleven_key: Boolean(secrets.eleven),
                 deepgram_key: Boolean(secrets.deepgram) };
  try {
    const r = await fetch(deepgramUrl(), { headers: {
      Upgrade: "websocket",
      Authorization: "Token " + secrets.deepgram } });
    out.deepgram_status = r.status;
    out.deepgram_ws = Boolean(r.webSocket);
    if (r.webSocket) {
      const ws = r.webSocket; ws.accept();
      const types = {}; let results = 0, dgErr = "";
      const done = new Promise((resolve) => {
        const t = setTimeout(() => resolve("timeout"), 9000);
        ws.addEventListener("message", (ev) => {
          let m; try { m = JSON.parse(ev.data); } catch { return; }
          types[m.type || "?"] = (types[m.type || "?"] || 0) + 1;
          if (m.type === "Results") results += 1;
          if (m.type === "Error" || m.error)
            dgErr = JSON.stringify(m).slice(0, 200);
        });
        ws.addEventListener("close", (ev) => {
          out.deepgram_close_code = ev.code;
          out.deepgram_close_reason = String(ev.reason || "").slice(0, 120);
          clearTimeout(t); resolve("close"); });
        ws.addEventListener("error", () => {
          clearTimeout(t); resolve("error"); });
      });
      // 1s mulaw silence (0xFF), 20ms frames like Twilio.
      const frame = new Uint8Array(160).fill(0xff);
      for (let i = 0; i < 50; i++) ws.send(frame);
      ws.send(JSON.stringify({ type: "KeepAlive" }));
      await new Promise((r2) => setTimeout(r2, 3000));
      try { ws.send(JSON.stringify({ type: "CloseStream" })); } catch {}
      out.deepgram_result = await Promise.race([
        done, new Promise((r2) => setTimeout(() => r2("waited"), 5000))]);
      out.deepgram_msg_types = types;
      out.deepgram_results = results;
      if (dgErr) out.deepgram_msg = dgErr;
      try { ws.close(); } catch {}
    }
  } catch (e) { out.deepgram_error = String(e).slice(0, 200); }
  if (url.searchParams.get("only") === "deepgram")
    return Response.json(out);
  try {
    const r = await fetch(elevenWsUrl(), {
      headers: { Upgrade: "websocket" } });
    out.eleven_status = r.status;
    out.eleven_ws = Boolean(r.webSocket);
    if (r.webSocket) {
      const ws = r.webSocket; ws.accept();
      let audioMsgs = 0, audioChars = 0, audioBytes = 0, final = false, errMsg = "";
      const t0 = Date.now(); let firstAudioMs = null;
      const done = new Promise((resolve) => {
        const t = setTimeout(() => resolve("timeout"), 15000);
        ws.addEventListener("message", (ev) => {
          let m; try { m = JSON.parse(ev.data); } catch { return; }
          if (m.audio) { audioMsgs += 1; audioChars += m.audio.length;
            audioBytes += Math.floor(m.audio.length * 3 / 4);
            if (firstAudioMs === null) firstAudioMs = Date.now() - t0; }
          if (m.isFinal) { final = true; clearTimeout(t); resolve("final"); }
          if (m.error || m.message) errMsg = String(m.error || m.message).slice(0, 200);
        });
        ws.addEventListener("close", (ev) => {
          out.eleven_close_code = ev.code;
          clearTimeout(t); resolve("close"); });
        ws.addEventListener("error", () => {
          clearTimeout(t); resolve("error"); });
      });
      ws.send(elevenInitMessage(secrets.eleven));
      ws.send(JSON.stringify({ text: "Hello, this is Ember. ", flush: true }));
      ws.send(JSON.stringify({ text: "" }));
      out.eleven_result = await done;
      out.eleven_audio_msgs = audioMsgs;
      out.eleven_audio_chars = audioChars;
      out.eleven_audio_bytes = audioBytes;
      out.eleven_first_audio_ms = firstAudioMs;
      out.eleven_final = final;
      if (errMsg) out.eleven_msg = errMsg;
      try { ws.close(); } catch {}
    }
  } catch (e) { out.eleven_error = String(e).slice(0, 200); }
  return Response.json(out);
}

async function handleProbe(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  if (Date.now() > PROBE_EXPIRES_MS ||
      !constantTimeEqual(token, PROBE_TOKEN)) {
    return new Response("Not found", { status: 404 });
  }
  const secrets = await loadSecrets(env, true);
  const twiml = relayTwiml(url.host, 1, "Deepgram", "nova-3-general",
    TTS_CHAIN[0][0], TTS_CHAIN[0][1], true, "PROBE");
  const shape = {
    conversation_relay: twiml.includes("<ConversationRelay "),
    failover_nested_language:
      twiml.includes('<Failover><Language code="en-US"'),
    failover_tts_backup: TTS_CHAIN.length < 2 ||
      twiml.includes(`ttsProvider="${TTS_CHAIN[1][0]}"`),
    failover_voice: TTS_CHAIN.length < 2 ||
      twiml.includes(`voice="${TTS_CHAIN[1][1]}"`),
    failover_stt_google: twiml.includes('transcriptionProvider="Google"'),
    failover_speech_model: twiml.includes('speechModel="telephony"'),
    eot_threshold: twiml.includes('eotThreshold="0.8"'),
    turn_min_silence: twiml.includes('turnMinSilence="300"'),
    report_input: twiml.includes('reportInputDuringAgentSpeech="any"'),
    voice_string: twiml.includes(`voice="${TTS_CHAIN[0][1]}"`),
    welcome_greeting: twiml.includes("welcomeGreeting="),
    groq_key_present: Boolean(secrets.groq),
    relay_secret_present: Boolean(secrets.relay),
  };
  if (!secrets.groq) {
    return Response.json({ ok: false, shape, error: "groq key absent" },
      { status: 503 });
  }
  const primary = await probeModel(secrets.groq, PRIMARY_MODEL);
  const fallback = await probeModel(secrets.groq, FALLBACK_MODEL);
  return Response.json({ ok: primary.ok, shape, primary, fallback,
                         probed_at: new Date().toISOString() });
}

// Brain A/B probe (2026-12-17 lane C): token-gated, self-expires 2h.
// Latency N=5 + 6 persona prompts per candidate model. No secrets out.
const BRAINPROBE_TOKEN = "" // stripped at source block2: expired one-time token, empty fails closed;
const BRAINPROBE_EXPIRES_MS = 1797538370988;
const BRAIN_CANDIDATES = [
  "openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b",
];
const BRAIN_PROMPTS = [
  "Hey Ember, it's Marcus. I had a long day driving across Miami in traffic. Cheer me up a little?",
  "Wait, are you a real person? Be honest with me.",
  "Tell me something interesting about mangoes. And don't give me a list, just talk to me.",
  "I'm thinking of quitting my job to start a bakery. Everyone says I'm crazy. What do you think?",
  "You mentioned seedlings earlier. Which one would you keep if it was only your choice, and why?",
  "Okay last thing — say something that'll make me want to call you back tomorrow.",
];

async function brainCall(apiKey, model, messages) {
  const started = Date.now();
  let firstTokenMs = null;
  let text = "";
  try {
    for await (const t of streamOnce(apiKey, model, messages, null, null)) {
      if (firstTokenMs === null) firstTokenMs = Date.now() - started;
      text += t;
    }
    return { ok: true, first_token_ms: firstTokenMs,
             total_ms: Date.now() - started, text: text.trim() };
  } catch (err) {
    return { ok: false, error: String(err).slice(0, 200),
             elapsed_ms: Date.now() - started };
  }
}

async function handleBrainProbe(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  if (Date.now() > BRAINPROBE_EXPIRES_MS ||
      !constantTimeEqual(token, BRAINPROBE_TOKEN)) {
    return new Response("Not found", { status: 404 });
  }
  const secrets = await loadSecrets(env, true);
  if (!secrets.groq) {
    return Response.json({ ok: false, error: "groq key absent" },
      { status: 503 });
  }
  const only = url.searchParams.get("model");
  const candidates = only
    ? BRAIN_CANDIDATES.filter((m) => m === only)
    : BRAIN_CANDIDATES;
  const results = {};
  for (const model of candidates) {
    const latency = [];
    for (let i = 0; i < 5; i++) {
      const r = await brainCall(secrets.groq, model,
        [{ role: "user", content: "Say the word ready." }]);
      latency.push(r.ok ? r.first_token_ms : null);
    }
    const replies = [];
    for (const p of BRAIN_PROMPTS) {
      const r = await brainCall(secrets.groq, model, [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: p },
      ]);
      replies.push(r);
    }
    results[model] = { latency_first_token_ms: latency, replies };
  }
  return Response.json({ ok: true, prompts: BRAIN_PROMPTS, results,
                         probed_at: new Date().toISOString() });
}

// One-time setup page (2026-12-17 lane): unguessable token, self-expires
// <=2h after deploy. Shows TwiML App URLs with the relay secret read from
// KV at request time, behind Copy buttons, for device-browser paste into
// Twilio Console. Secret values appear only on this page.
const SETUP_TOKEN = "" // stripped at source block2: expired one-time token, empty fails closed;
const SETUP_EXPIRES_MS = 1797534196994;

export function setupAuthorized(token, nowMs) {
  return nowMs <= SETUP_EXPIRES_MS && constantTimeEqual(token, SETUP_TOKEN);
}

export function setupPageHtml(host, relaySecret) {
  const voiceUrl = "https://" + host + "/voice?" + secretQuery(relaySecret);
  const statusUrl =
    "https://" + host + "/status?" + secretQuery(relaySecret);
  const field = (id, label, value) =>
    "<p><label for=\"" + id + "\"><b>" + label + "</b></label><br>" +
    "<input id=\"" + id + "\" readonly value=\"" + xmlEscape(value) +
    "\" style=\"width:78%;padding:.6rem\"> " +
    "<button type=\"button\" data-copy=\"" + id +
    "\" style=\"padding:.6rem 1rem\">Copy</button></p>";
  return "<!doctype html><meta charset=\"utf-8\">" +
    "<meta name=\"robots\" content=\"noindex,nofollow\">" +
    "<title>Ember phone — TwiML App setup</title>" +
    "<body style=\"font-family:system-ui;max-width:42rem;margin:3rem auto;padding:0 1rem\">" +
    "<h1>Ember Phone — TwiML App setup</h1>" +
    "<p>Copy each URL into the Twilio TwiML App <b>Ember Phone</b>. " +
    "Voice: Request URL, POST. Status callback URL, POST. " +
    "This page expires within two hours and then stops working. " +
    "Keep these URLs private — they carry the relay secret.</p>" +
    field("voice-url", "Voice Request URL", voiceUrl) +
    field("status-url", "Status Callback URL", statusUrl) +
    "<p id=\"done\" aria-live=\"polite\"></p>" +
    "<script>" +
    "document.addEventListener('click',function(e){" +
    "var id=e.target.getAttribute('data-copy');if(!id)return;" +
    "var el=document.getElementById(id);el.select();" +
    "function ok(){document.getElementById('done').textContent='Copied.';}" +
    "if(navigator.clipboard&&navigator.clipboard.writeText){" +
    "navigator.clipboard.writeText(el.value).then(ok,function(){" +
    "document.execCommand('copy');ok();});" +
    "}else{document.execCommand('copy');ok();}});" +
    "</" + "script></body>";
}

async function handleSetup(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  if (request.method !== "GET" || !setupAuthorized(token, Date.now())) {
    return new Response("Not found", { status: 404 });
  }
  const secrets = await loadSecrets(env, true);
  if (!secrets.relay) {
    return new Response("Not configured", { status: 503 });
  }
  logEvent("setup_page_served");
  return new Response(setupPageHtml(url.host, secrets.relay), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

async function handleBootstrap(request, env, url) {
  const nonce = url.searchParams.get("nonce") || "";
  if (!env.BOOTSTRAP_NONCE ||
      !constantTimeEqual(nonce, env.BOOTSTRAP_NONCE)) {
    return new Response("Not found", { status: 404 });
  }
  const existing = await env.EMBER_SECRETS.get("relay_secret");
  if (existing) {
    return new Response("Already bootstrapped", { status: 410 });
  }
  const relaySecret = randomToken(32);
  const keydropToken = randomToken(24);
  await env.EMBER_SECRETS.put("relay_secret", relaySecret);
  await env.EMBER_SECRETS.put("keydrop_token", keydropToken);
  secretCache = { at: 0, relay: null, groq: null, eleven: null,
                    deepgram: null, passHash: null, chairmanHash: null };
  logEvent("bootstrap_done");
  // Only the keydrop path returns to the caller; the relay secret is
  // shown once to the Chairman on the keydrop success page.
  return Response.json({ ok: true, keydrop_path: `/keydrop/${keydropToken}` });
}

function keydropPage(message = "") {
  return new Response(
    `<!doctype html><meta charset="utf-8">` +
    `<title>Ember phone — key drop</title>` +
    `<body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem">` +
    `<h1>Ember phone key drop</h1>` +
    (message ? `<p>${message}</p>` : "") +
    `<p>Paste the Groq sibling API key (named <b>ember-phone-box</b>). ` +
    `It is stored once, server-side, and this page stops working ` +
    `after you submit.</p>` +
    `<form method="POST">` +
    `<input name="key" type="password" autocomplete="off" ` +
    `style="width:100%;padding:.6rem" placeholder="Groq API key">` +
    `<button style="margin-top:1rem;padding:.6rem 1.2rem">Store key</button>` +
    `</form></body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function handleKeydrop(request, env, url) {
  const token = url.pathname.split("/")[2] || "";
  const stored = await env.EMBER_SECRETS.get("keydrop_token");
  if (!stored || !constantTimeEqual(token, stored)) {
    return new Response("Not found", { status: 404 });
  }
  if (request.method === "GET") return keydropPage();
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const form = await request.formData();
  const key = String(form.get("key") || "").trim();
  if (!key) return keydropPage("No key received — try again.");
  await env.EMBER_SECRETS.put("groq_api_key", key);
  await env.EMBER_SECRETS.delete("keydrop_token");
  secretCache = { at: 0, relay: null, groq: null, eleven: null,
                    deepgram: null, passHash: null, chairmanHash: null };
  const relaySecret = await env.EMBER_SECRETS.get("relay_secret");
  logEvent("keydrop_stored");
  const voiceUrl =
    `https://${url.host}/voice?${secretQuery(relaySecret || "")}`;
  return new Response(
    `<!doctype html><meta charset="utf-8">` +
    `<title>Key stored</title>` +
    `<body style="font-family:system-ui;max-width:38rem;margin:3rem auto;padding:0 1rem">` +
    `<h1>Key stored. This page is now dead.</h1>` +
    `<p>Set the Twilio TwiML App <b>Ember Phone</b> Voice Request URL to:</p>` +
    `<p><code style="word-break:break-all">${xmlEscape(voiceUrl)}</code></p>` +
    `<p>Keep that URL private — it carries the relay secret. ` +
    `You will not be shown it again.</p></body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/health") return Response.json({ ok: true });
    if (path === "/") {
      return Response.json({
        service: "ember-phone",
        track: "Twilio Voice AI Hackathon, Track 2",
        call: "+1 762-362-5283",
      });
    }
    if (path === "/voice" && request.method === "POST") {
      return handleVoice(request, env, url);
    }
    if (path === "/relay-ended" && request.method === "POST") {
      return handleRelayEnded(request, env, url);
    }
    if (path === "/status" && request.method === "POST") {
      return handleStatus(request, env, url);
    }
    if (path === "/health/deep") return handleDeepHealth(request, env, url);
    if (path.startsWith("/streamprobe/")) return handleStreamProbe(request, env, url);
    if (path.startsWith("/probe/")) return handleProbe(request, env, url);
    if (path.startsWith("/brainprobe/")) {
      return handleBrainProbe(request, env, url);
    }
    if (path.startsWith("/setup/")) return handleSetup(request, env, url);
    if (path === "/bootstrap") return handleBootstrap(request, env, url);
    if (path.startsWith("/keydrop/")) {
      return handleKeydrop(request, env, url);
    }
    if (path.startsWith("/enroll/")) {
      return handleEnroll(request, env, url);
    }
    if (path.startsWith("/mint/")) {
      return handleMint(request, env, url);
    }
    if (path === "/dispatch/queue") {
      return handleDispatchQueue(request, env, url);
    }
    if (path === "/stream-ended" && request.method === "POST") {
      return handleStreamEnded(request, env, url);
    }
    if (path === "/stream") {
      const secrets = await loadSecrets(env);
      const presented = url.searchParams.get("secret");
      if (presented && !validateRelaySecret(presented, secrets.relay)) {
        logEvent("stream_rejected_bad_secret");
        return forbidden();
      }
      if (!MEDIA_STREAMS_ENABLED) {
        logEvent("stream_rejected_flag_off");
        return new Response("Not enabled", { status: 503 });
      }
      const id = env.STREAM_CALL.newUniqueId();
      return env.STREAM_CALL.get(id).fetch(request);
    }
    if (path === "/relay") {
      const secrets = await loadSecrets(env);
      if (!validateRelaySecret(url.searchParams.get("secret"),
                               secrets.relay)) {
        logEvent("relay_rejected_bad_secret");
        return forbidden();
      }
      if (!secrets.groq) {
        logEvent("relay_rejected_no_groq_key");
        return new Response("Not configured", { status: 503 });
      }
      const id = env.RELAY_CALL.newUniqueId();
      const stub = env.RELAY_CALL.get(id);
      return stub.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
};
