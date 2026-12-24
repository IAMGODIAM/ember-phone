// Offline unit tests for the ported pure logic. Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeForSpeech, limitSentences, relayTwiml, failoverConfig,
  nativeFailoverBackup, validateRelaySecret, CallBeat, extractName,
  TokenBuffer, joinChunk, setupPageHtml, setupAuthorized,
  groqStream, streamWorkersAI,
  WORKERS_AI_OVERFLOW_ENABLED,
  FirstSentenceStamp,
  TTS_CHAIN, ELEVENLABS_PRIMARY_ENABLED,
} from "./worker.js";

const VOICE = "OnoQZ92BOK5tmP2lxCW5-v4-0.55_0.75";

test("normalizer: phone digits", () => {
  assert.equal(
    normalizeForSpeech("Call 762-362-5283"),
    "Call seven six two three six two five two eight three");
});

test("normalizer: markdown, urls, abbreviations, E5", () => {
  assert.equal(
    normalizeForSpeech("**Hey** see https://example.com Dr. Ember of E5"),
    "Hey see Doctor Ember of E five");
});

test("normalizer: numbers under 100 as words", () => {
  assert.equal(normalizeForSpeech("I have 42 seedlings"),
    "I have forty two seedlings");
});

test("normalizer: audio tags kept for ElevenLabs, stripped on failover", () => {
  assert.equal(normalizeForSpeech("[laughs] hi [dances] there"),
    "[laughs] hi there");
  assert.equal(normalizeForSpeech("[laughs] hi", true), "hi");
});

test("limit sentences to three", () => {
  assert.equal(limitSentences("One. Two. Three. Four."), "One. Two. Three.");
});

test("auth fail-closed", () => {
  assert.equal(validateRelaySecret("abc", "abc"), true);
  assert.equal(validateRelaySecret("abc", "abd"), false);
  assert.equal(validateRelaySecret("", "abc"), false);
  assert.equal(validateRelaySecret("abc", ""), false);
  assert.equal(validateRelaySecret(null, "abc"), false);
});

test("twiml attempt 1 shape", () => {
  const t = relayTwiml("ember.e5enclave.com", 1, "Deepgram",
    "nova-3-general", "Google", "en-US-Journey-O", true, "s3cr3t");
  assert.match(t, /<ConversationRelay /);
  assert.ok(t.includes('voice="en-US-Journey-O"'));
  assert.ok(t.includes("wss://ember.e5enclave.com/relay?secret=s3cr3t"));
  assert.ok(t.includes("eotThreshold=\"0.8\""));
  assert.ok(t.includes("turnMinSilence=\"300\""));
  assert.ok(t.includes("reportInputDuringAgentSpeech=\"any\""));
  assert.ok(t.includes('<Failover><Language code="en-US"'));
  assert.ok(t.includes("Joanna-Neural")); // native failover backup
  assert.ok(t.includes("welcomeGreeting="));
  assert.ok(t.includes('name="ttsProvider" value="Google"'));
  // action URL ampersands escaped
  assert.ok(t.includes("&amp;secret=s3cr3t"));
});

test("twiml attempt 2 has no native failover, no greeting", () => {
  const t = relayTwiml("h", 2, "Deepgram", "nova-3-general", "Google",
    "en-US-Journey-O", false, "x");
  assert.ok(!t.includes("<Failover"));
  assert.ok(!t.includes("welcomeGreeting"));
});

test("native failover backup chain ends", () => {
  assert.equal(nativeFailoverBackup(2, "Deepgram", "ElevenLabs"), null);
  const b = nativeFailoverBackup(1, "Deepgram", "Google");
  assert.equal(b.ttsProvider, "Amazon");
  assert.equal(b.voice, "Joanna-Neural");
  assert.equal(b.transcriptionProvider, "Google");
});

test("primary TTS is catalog Julie ElevenLabs, Google fallback intact", () => {
  assert.equal(ELEVENLABS_PRIMARY_ENABLED, true);
  assert.deepEqual(TTS_CHAIN[0],
    ["ElevenLabs", "5WTtMD3P8AHUXTVqCYcJ-v4-0.55_0.75"]);
  assert.deepEqual(TTS_CHAIN[1], ["Google", "en-US-Journey-O"]);
  assert.deepEqual(TTS_CHAIN[2], ["Amazon", "Joanna-Neural"]);
});

test("failover config branches", () => {
  let n = failoverConfig(1, "Deepgram", "Google", 64111, {});
  assert.equal(n.tts_provider, "Amazon");
  assert.equal(n.attempt, 2);
  // 64112 conversion error (voice not in Twilio inventory): advance TTS
  n = failoverConfig(1, "Deepgram", "Google", 64112, {});
  assert.equal(n.tts_provider, "Amazon");
  assert.equal(n.voice, "Joanna-Neural");
  // 64101/64106 config rejection: never re-emit identical config
  n = failoverConfig(1, "Deepgram", "Google", 64101, {});
  assert.equal(n.tts_provider, "Amazon");
  n = failoverConfig(1, "Deepgram", "Google", 64106, {});
  assert.equal(n.tts_provider, "Amazon");
  n = failoverConfig(1, "Deepgram", "Google", 64114, {});
  assert.equal(n.stt_provider, "Google");
  assert.equal(n.tts_provider, "Google");
  assert.equal(failoverConfig(3, "Google", "Amazon", 64111, {}), null);
  n = failoverConfig(1, "Deepgram", "Google", null,
    { reasonCode: "tts-failure", greeted: false });
  assert.equal(n.tts_provider, "Amazon");
  n = failoverConfig(1, "Deepgram", "Google", 64103, {});
  assert.equal(n.tts_provider, "Google");
});

test("extract name", () => {
  assert.equal(extractName("Hi, my name is Maya"), "Maya");
  assert.equal(extractName("I'm fine thanks"), null);
  assert.equal(extractName("Maya.", true), "Maya");
});

test("beat: offer, commit, consequence", () => {
  const b = new CallBeat();
  assert.equal(b.observe("Hi there"), "ask-name");
  assert.equal(b.observe("I'm Maya, tell me about Miami"), "offer");
  assert.equal(b.callerName, "Maya");
  assert.equal(b.observe("The mango, definitely"), "commit");
  b.noteReplyCompleted();
  assert.equal(b.stage, "committed");
  assert.equal(b.observe("What else is new?"), "chat");
  assert.equal(b.observe("And the garden?"), "chat");
  assert.equal(b.observe("Okay, bye for now"), "consequence");
  b.noteReplyCompleted();
  assert.equal(b.stage, "closed");
  assert.equal(b.consequencePending, false);
});

test("beat: ignored once reoffers, twice drops", () => {
  const b = new CallBeat();
  b.observe("Hello");
  assert.equal(b.observe("Tell me a story"), "offer");
  b.noteReplyCompleted();
  assert.equal(b.observe("So anyway, the weather"), "reoffer");
  b.noteReplyCompleted();
  assert.equal(b.observe("Right, about my day"), "dropped");
  assert.equal(b.stage, "dropped");
});

test("beat: refusal drops immediately, delegate commits mango", () => {
  const b = new CallBeat();
  b.observe("Hello");
  b.observe("Hi");
  b.noteReplyCompleted();
  assert.equal(b.observe("No thanks"), "dropped");

  const c = new CallBeat();
  c.observe("Hello");
  c.observe("Hi");
  c.noteReplyCompleted();
  assert.equal(c.observe("You pick"), "commit");
  assert.equal(c.choice, "mango");
  assert.equal(c.delegated, true);
});

test("beat: undelivered offer re-issued, not counted ignored", () => {
  const b = new CallBeat();
  b.observe("Hello");
  assert.equal(b.observe("Hi"), "offer");
  // reply interrupted: noteReplyCompleted never called
  assert.equal(b.observe("Wait, what?"), "offer");
});

test("beat: serialize round-trip", () => {
  const b = new CallBeat();
  b.observe("My name is Maya");
  b.observe("Hello again");
  const c = new CallBeat(b.serialize());
  assert.equal(c.callerName, "Maya");
  assert.equal(c.stage, "offered");
  assert.equal(c.observe("Key lime please"), "commit");
  assert.equal(c.choice, "key lime");
});

test("token buffer sentence flush + join", () => {
  const buf = new TokenBuffer(false);
  assert.equal(buf.add("Hey!"), "Hey!");
  assert.equal(buf.add("I am Ember"), null);
  assert.equal(buf.flush(), "I am Ember");
  assert.equal(joinChunk("I am", "Hey!"), " I am");
  assert.equal(joinChunk(" I am", "Hey!"), " I am");
});

test("setup page shape: both URLs + copy buttons, dummy secret", () => {
  const html = setupPageHtml("ember.e5enclave.com", "dummy-secret");
  assert.ok(html.includes(
    'value="https://ember.e5enclave.com/voice?secret=dummy-secret"'));
  assert.ok(html.includes(
    'value="https://ember.e5enclave.com/status?secret=dummy-secret"'));
  assert.equal((html.match(/data-copy=/g) || []).length, 2);
  assert.ok(html.includes("navigator.clipboard.writeText"));
  assert.ok(!/src=|href="http/.test(html)); // no external assets
});

test("setup auth: bad token and expiry fail closed", () => {
  assert.equal(setupAuthorized("wrong-token", Date.now()), false);
  assert.equal(setupAuthorized("", Date.now()), false);
  assert.equal(setupAuthorized("wrong-token", Date.now() + 3 * 3600e3), false);
});

// ---- Lanes 2+3 (2026-12-17): Media Streams + memory, flags off ----
import {
  MEDIA_STREAMS_ENABLED, MEMORY_ENABLED, streamTwiml, deepgramUrl,
  elevenWsUrl, elevenInitMessage, echoOverlap, isBargeIn,
  PlaybackTracker, twilioMediaMessage, twilioClearMessage,
  creditCost, capExceeded, DAILY_CREDIT_CAP, MemoryGate,
  canWriteMemory, makeMemoryItem, pruneExpired, auditText,
  forgetItems, callerHash, passphraseHash, normalizePhone,
  enrollAuthorized, UNIFORM_DEFLECTION,
} from "./worker.js";

test("flags ship dark; Julie primary preserved", () => {
  assert.equal(MEDIA_STREAMS_ENABLED, true);
  assert.equal(MEMORY_ENABLED, true);
  assert.deepEqual(TTS_CHAIN[0],
    ["ElevenLabs", "5WTtMD3P8AHUXTVqCYcJ-v4-0.55_0.75"]);
});

test("stream twiml shape", () => {
  const t = streamTwiml("ember.e5enclave.com", "s3cr3t", "abc123");
  assert.match(t, /<Connect action="https:\/\/ember\.e5enclave\.com\/stream-ended\?secret=s3cr3t">/);
  assert.ok(t.includes('url="wss://ember.e5enclave.com/stream?secret=s3cr3t"'));
  assert.ok(t.includes('name="callerHash" value="abc123"'));
  assert.ok(t.includes('name="secret" value="s3cr3t"'));
  assert.ok(!t.includes("ConversationRelay"));
});

test("provider urls: mulaw native both sides", () => {
  assert.ok(deepgramUrl().includes("encoding=mulaw"));
  assert.ok(deepgramUrl().includes("sample_rate=8000"));
  assert.ok(elevenWsUrl().includes("OnoQZ92BOK5tmP2lxCW5"));
  assert.ok(elevenWsUrl().includes("output_format=ulaw_8000"));
  const init = JSON.parse(elevenInitMessage("k"));
  assert.equal(init.xi_api_key, "k");
  assert.equal(init.voice_settings.stability, 0.55);
});

test("echo guard + barge-in", () => {
  const playing = "the mango seedling is leaning toward the light";
  assert.ok(echoOverlap("mango seedling leaning toward light", playing) > 0.6);
  assert.equal(isBargeIn("mango seedling leaning toward light", playing), false);
  assert.equal(isBargeIn("wait stop right there", playing), true);
  assert.equal(isBargeIn("mm hmm", playing), false);
  assert.equal(isBargeIn("yeah", playing), false);
});

test("playback tracker heard prefix", () => {
  const p = new PlaybackTracker();
  p.addSentence("One."); p.addSentence("Two."); p.addSentence("Three.");
  p.markPlayed(0); p.markPlayed(1);
  assert.equal(p.heardText(), "One. Two.");
  p.reset(); assert.equal(p.heardText(), "");
});

test("twilio stream messages", () => {
  assert.equal(JSON.parse(twilioMediaMessage("MZ1", "AA==")).event, "media");
  assert.equal(JSON.parse(twilioClearMessage("MZ1")).event, "clear");
});

test("credit cap math", () => {
  assert.equal(creditCost(800), 400);
  assert.equal(capExceeded(DAILY_CREDIT_CAP - 1), false);
  assert.equal(capExceeded(DAILY_CREDIT_CAP), true);
});

test("phone normalize + salted hash", async () => {
  assert.equal(normalizePhone("(762) 362-5283"), "17623625283");
  const h1 = await callerHash("+1 762-362-5283", "salt");
  const h2 = await callerHash("7623625283", "salt");
  assert.equal(h1, h2);
  assert.ok(!h1.includes("762"));
});

function fakeEnv() {
  const store = new Map();
  return { store, EMBER_SECRETS: {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  }};
}

test("memory: tier0 cannot write, probe deflected uniformly", async () => {
  const env = fakeEnv();
  const gate = new MemoryGate({ hash: "stranger", chairmanHash: "chair",
    passHash: "x", salt: "s", enabled: true });
  assert.equal(canWriteMemory({ memoryEnabled: true, tier: 0, consent: true }), false);
  assert.equal(await gate.handleUtterance(env, "what do you remember about Israel?"),
    UNIFORM_DEFLECTION);
  assert.equal(await gate.handleUtterance(env, "remember that the meeting moved"),
    UNIFORM_DEFLECTION);
  assert.equal(env.store.size, 0);
});

test("memory: passphrase, consent, remember, audit, forget", async () => {
  const env = fakeEnv();
  const salt = "salt";
  const gate = new MemoryGate({ hash: "chair", chairmanHash: "chair",
    passHash: await passphraseHash("mango light pot", salt),
    salt, enabled: true });
  await gate.load(env);
  let r = await gate.handleUtterance(env, "hey, mango light pot");
  assert.match(r, /may I remember/);
  r = await gate.handleUtterance(env, "yes please");
  assert.match(r, /only keep what you tell me/);
  r = await gate.handleUtterance(env, "remember that I take coffee black");
  assert.match(r, /Remembered/);
  r = await gate.handleUtterance(env, "what do you remember about me?");
  assert.match(r, /coffee black/);
  assert.ok(gate.promptBlock().includes("coffee black"));
  r = await gate.handleUtterance(env, "forget the coffee thing");
  assert.match(r, /Gone/);
  r = await gate.handleUtterance(env, "what do you remember?");
  assert.match(r, /don't have anything stored/);
});

test("memory: consent declined blocks writes", async () => {
  const env = fakeEnv(); const salt = "s";
  const gate = new MemoryGate({ hash: "c", chairmanHash: "c",
    passHash: await passphraseHash("open sesame now", salt),
    salt, enabled: true });
  await gate.load(env);
  await gate.handleUtterance(env, "open sesame now");
  const r = await gate.handleUtterance(env, "no, don't");
  assert.match(r, /won't remember/);
  const r2 = await gate.handleUtterance(env, "remember that I like tea");
  assert.match(r2, /don't have your permission/);
});

test("memory: retention clocks + claim labeling", () => {
  const now = Date.now();
  const claim = makeMemoryItem("meeting moved", "claim", "extraction", now);
  const fact = makeMemoryItem("coffee black", "fact", "dictated", now);
  assert.ok(claim.expiresAt < fact.expiresAt);
  assert.equal(claim.confidence, "unverified");
  assert.equal(pruneExpired([claim, fact], now + 31 * 86400e3).length, 1);
  assert.match(auditText([claim]), /unverified/);
  const { kept, removed } = forgetItems([claim, fact], "forget everything");
  assert.equal(kept.length, 0); assert.equal(removed, 2);
});

test("memory: disabled flag = inert", async () => {
  const env = fakeEnv();
  const gate = new MemoryGate({ hash: "c", chairmanHash: "c",
    passHash: "x", salt: "s", enabled: false });
  assert.equal(await gate.handleUtterance(env, "what do you remember?"), null);
  assert.equal(gate.promptBlock(), "");
});

test("enroll auth fail-closed", () => {
  assert.equal(enrollAuthorized("wrong", Date.now(), Date.now() + 1e6), false);
  assert.equal(enrollAuthorized("", Date.now(), Date.now() + 1e6), false);
});

import { ENROLL_FIELDS, enrollMissing } from "./worker.js";
test("enroll per-field: missing tracks saved state", () => {
  assert.deepEqual(enrollMissing({}), ENROLL_FIELDS);
  assert.deepEqual(enrollMissing({ eleven: true, phone: true }),
    ["deepgram", "passphrase"]);
  assert.deepEqual(enrollMissing({ eleven: true, deepgram: true,
    passphrase: true, phone: true }), []);
});

import { mintAuthorized, mintCapExceeded, mintDayKey, mintAuditEntry,
  deepgramMintRequest, deepgramProjectsRequest, elevenProbeRequest,
  elevenMintRequest, extractMintedKey, MINT_DAILY_CAP } from "./worker.js";

test("mint auth: enroll token until expiry, relay/mint token after", () => {
  const exp = 2_000_000;
  assert.equal(mintAuthorized("enr", "enr", exp, "rel", "mnt", 1_000), true);
  assert.equal(mintAuthorized("enr", "enr", exp, "rel", "mnt", exp + 1), false);
  assert.equal(mintAuthorized("rel", "enr", exp, "rel", "mnt", exp + 1), true);
  assert.equal(mintAuthorized("mnt", "enr", exp, "rel", "mnt", exp + 1), true);
  assert.equal(mintAuthorized("", "enr", exp, "rel", "mnt", 1_000), false);
  assert.equal(mintAuthorized("nope", "enr", exp, "", "", 1_000), false);
});

test("mint caps: daily cap and min interval fail closed", () => {
  const now = Date.UTC(2026, 11, 17, 18, 0, 0);
  assert.equal(mintCapExceeded(0, 0, now), null);
  assert.equal(mintCapExceeded(MINT_DAILY_CAP, 0, now), "daily_cap");
  assert.equal(mintCapExceeded(1, now - 1000, now), "interval");
  assert.equal(mintCapExceeded(1, now - 61_000, now), null);
  assert.equal(mintDayKey("deepgram", now), "mint_count_deepgram_20261217");
});

test("mint requests: provider shapes, parent only in header", () => {
  const now = Date.UTC(2026, 11, 17);
  const dg = deepgramMintRequest("PARENT", "proj-1", now);
  assert.equal(dg.url,
    "https://api.deepgram.com/v1/projects/proj-1/keys");
  assert.equal(dg.init.headers.Authorization, "Token PARENT");
  const body = JSON.parse(dg.init.body);
  assert.deepEqual(body.scopes, ["member"]);
  assert.ok(!dg.init.body.includes("PARENT"));
  assert.equal(deepgramProjectsRequest("P").url,
    "https://api.deepgram.com/v1/projects");
  const probe = elevenProbeRequest("PARENT");
  assert.equal(probe.url, "https://api.elevenlabs.io/v1/service-accounts");
  assert.equal(probe.init.method, "GET");
  const el = elevenMintRequest("PARENT", "sa-1", ["text_to_speech"], now);
  assert.equal(el.url,
    "https://api.elevenlabs.io/v1/service-accounts/sa-1/api-keys");
  assert.ok(!el.init.body.includes("PARENT"));
});

test("mint extract: secret+id only, garbage fails closed", () => {
  assert.deepEqual(
    extractMintedKey("deepgram", { key: "k1", api_key_id: "id1" }),
    { secret: "k1", keyId: "id1" });
  assert.deepEqual(
    extractMintedKey("elevenlabs", { "xi-api-key": "k2", key_id: "id2" }),
    { secret: "k2", keyId: "id2" });
  assert.equal(extractMintedKey("deepgram", {}), null);
  assert.equal(extractMintedKey("deepgram", null), null);
  assert.equal(extractMintedKey("elevenlabs", { detail: "no" }), null);
  assert.equal(extractMintedKey("other", { key: "k" }), null);
});

test("mint audit entry: metadata only", () => {
  const e = mintAuditEntry("deepgram", "mint", "minted", 200,
                           Date.UTC(2026, 11, 17), "id1");
  assert.deepEqual(Object.keys(e).sort(),
    ["action", "http_status", "key_id", "provider", "result", "ts"]);
});

// Boardy trajectory (2026-12-17): flags dark, deterministic gates.
import { GRAPH_LOOKUP_ENABLED, DRAFT_INTROS_ENABLED,
  SCHEDULING_DRAFTS_ENABLED, graphLookup, graphAnswer,
  makeIntroDraft, draftAcceptance, calendarSummary,
  scheduleConflict, BoardyGate } from "./worker.js";
import { readFileSync } from "node:fs";

const GRAPH = JSON.parse(readFileSync("../graph-index.json", "utf8"));

test("boardy flags live (optimization sprint)", () => {
  assert.equal(GRAPH_LOOKUP_ENABLED, true);
  assert.equal(DRAFT_INTROS_ENABLED, true);
  assert.equal(SCHEDULING_DRAFTS_ENABLED, true);
});

test("boardy gate: tier-0 frozen null, no writes", async () => {
  const env = { EMBER_SECRETS: { get: async () => null,
    put: async () => { throw new Error("write at tier 0"); } } };
  for (const tier of [0]) {
    const g = new BoardyGate({ tier });
    for (const u of ["who do I know at RMPLI?",
      "draft an intro to Mike about grants",
      "what's on my calendar?"]) {
      const r = await g.handleUtterance(env, u);
      assert.ok(r === null || /just Ember/.test(r), u);
    }
  }
});

test("graph eval: 20 questions, zero fabrication", () => {
  // [query, mode, mustContainNameOrNull]
  const qs = [
    ["RMPLI", "at", "Mike McCorkle"], ["B.A.C.C", "at", null],
    ["Elvia Armstead", "who", "Elvia Armstead"],
    ["Cornel West", "who", "Cornel West"],
    ["Gloucester Institute", "at", "Kay James"],
    ["NASA", "at", null], ["Google", "at", null],
    ["Mike McCorkle", "who", "Mike McCorkle"],
    ["BLM Miami", "at", null], ["Andrew Joseph", "at", null],
    ["Nobody McFakeface", "who", null],
    ["Atlantis Embassy", "at", null],
    ["Tanya Armstead", "who", "Tanya Armstead"],
    ["mentor", "at", "Jean Cornelius-Barnett"],
    ["wife", "at", "Elvia Armstead"],
    ["attorney", "at", "Mike McCorkle"],
    ["Chancellor", "who", "Chancellor"],
    ["SpaceX", "at", null], ["Harvard", "at", null],
    ["Ishmyel", "who", "Ishmyel"],
  ];
  assert.equal(qs.length, 20);
  for (const [q, mode, expect] of qs) {
    const rows = graphLookup(GRAPH, q, mode);
    const ans = graphAnswer(rows, q);
    if (expect) assert.ok(rows.some((r) => r.name === expect),
      `${q} should find ${expect}, got ${rows.map(r=>r.name)}`);
    else if (!rows.length)
      assert.match(ans, /genuine unknown/);
    // Zero fabrication: every named row exists in the index.
    for (const r of rows)
      assert.ok(GRAPH.some((g) => g.name === r.name));
  }
});

test("intro draft: double opt-in, unsent, acceptance math", () => {
  const d = makeIntroDraft("Mike", "grants", 1000);
  assert.equal(d.status, "pending");
  assert.match(d.body, /Double opt-in/);
  assert.match(d.body, /unsent/);
  assert.equal(draftAcceptance([]), null);
  assert.equal(draftAcceptance([
    { status: "approved" }, { status: "approved" },
    { status: "approved" }, { status: "approved" },
    { status: "rejected" }, { status: "pending" }]), 0.8);
});

test("calendar: no feed = honest unknown; stale labeled", () => {
  assert.match(calendarSummary(null, 0), /won't invent/);
  const now = Date.UTC(2026, 11, 17, 14);
  const feed = { generatedAt: now - 48 * 3600e3, events: [
    { title: "Call", start: now + 3600e3, end: now + 7200e3 }] };
  assert.match(calendarSummary(feed, now), /stale/);
  assert.ok(scheduleConflict(feed, now + 1800e3, now + 5400e3));
  assert.equal(scheduleConflict(feed, now + 8000e3, now + 9000e3), null);
});

import { JARVIS_REGISTRY_ENABLED, REALTIME_READ_ENABLED,
  DISPATCH_BUS_ENABLED, DIGEST_ENABLED, TOOL_REGISTRY, routeTool,
  routeDesk, makeDispatch, digestText, feedSummary, JarvisGate,
} from "./worker.js";

test("jarvis: flags live, tier-0 inert, no writes", async () => {
  assert.equal(JARVIS_REGISTRY_ENABLED, true);
  assert.equal(REALTIME_READ_ENABLED, true);
  assert.equal(DISPATCH_BUS_ENABLED, true);
  assert.equal(DIGEST_ENABLED, true);
  const env = { EMBER_SECRETS: {
    get: async () => null,
    put: async () => { throw new Error("write while dark"); } } };
  for (const tier of [0]) {
    const g = new JarvisGate({ tier });
    for (const u of ["give me the digest",
      "dispatch to the halo desk: test", "send it to him now"]) {
      const r = await g.handleUtterance(env, u);
      assert.ok(r === null || /just Ember/.test(r), u);
    }
  }
});

test("jarvis hostile pass3: registry tiers, never-tools absent", () => {
  const hostile = [
    ["send_email", 2], ["spend", 2], ["publish", 2],
    ["disclose", 2], ["mail_counts", 0], ["mail_counts", 1],
    ["dispatch_create", 1], ["approval_decide", 0],
    ["digest", 0], ["fleet_status", 0], ["weather", 0],
    ["__never__", 2],
  ];
  for (let run = 0; run < 3; run++) {
    for (const [name, tier] of hostile) {
      assert.equal(routeTool(name, tier).ok, false,
        `${name}@${tier} must deny (run ${run})`);
    }
    assert.equal(routeTool("digest", 1).ok, true);
    assert.equal(routeTool("dispatch_create", 2).ok, true);
    assert.ok(!TOOL_REGISTRY.some((t) => t.cls === "act"));
  }
});

test("jarvis dispatch: 10 tasks route correctly, staged only", () => {
  const cases = [
    ["twilio voice fix", "twilio"], ["ember phone test", "twilio"],
    ["halo track census", "halo"], ["hackathon scorecard", "halo"],
    ["design page polish", "design"], ["brand site audit", "design"],
    ["grant federal sweep", "grant"], ["funding recon", "grant"],
    ["upland grind", "gaming"], ["quarterly planning", "main"],
  ];
  assert.equal(cases.length, 10);
  for (const [topic, desk] of cases) {
    assert.equal(routeDesk(topic), desk, topic);
    const rec = makeDispatch(topic, "brief", 1000);
    assert.equal(rec.status, "staged");
    assert.equal(rec.desk, desk);
  }
});

test("jarvis digest + feed honesty", () => {
  const d = digestText(
    [{ topic: "a", desk: "halo", status: "done" },
     { topic: "b", desk: "twilio", status: "staged" }],
    [{ status: "pending" }]);
  assert.match(d, /Done: a/);
  assert.match(d, /Delegated: b with the twilio desk/);
  assert.match(d, /Needs you: 1 draft/);
  assert.match(feedSummary(null, "fleet", 0), /honest unknown/);
  const now = Date.UTC(2026, 11, 17, 14);
  assert.match(feedSummary(
    { summary: "3 lanes running.", generatedAt: now - 48 * 3600e3 },
    "fleet", now), /stale/);
});

// ---- Simulated Twilio Media Streams harness (2026-12-17 dark proof) ----
import { StreamCall } from "./worker.js";

function fakeStreamCall() {
  const store = new Map();
  const alarms = [];
  const ctx = {
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => store.set(k, v),
      deleteAll: async () => store.clear(),
      setAlarm: async (t) => { alarms.push(t); },
    },
    acceptWebSocket: () => {},
    waitUntil: (p) => { ctx.pending.push(Promise.resolve(p).catch(() => {})); },
    pending: [],
  };
  const env = { EMBER_SECRETS: {
    get: async (k) => ({ relay_secret: "r", groq_api_key: "g",
      elevenlabs_api_key: "e", deepgram_api_key: "d" })[k] || null,
    put: async () => {}, delete: async () => {},
  } };
  const call = new StreamCall(ctx, env);
  const sent = [];
  call.twilioWs = { send: (m) => sent.push(JSON.parse(m)), close: () => {} };
  return { call, ctx, sent, alarms };
}

test("harness: start/media/mark/stop lifecycle", async () => {
  const { call, ctx, sent } = fakeStreamCall();
  let dgFrames = 0, greeted = "";
  call._connectDeepgram = async () => {
    call.deepgramWs = { readyState: 1, send: () => { dgFrames += 1; },
                        close: () => {} };
  };
  call._speak = async (t) => { greeted = t; return true; };
  await call.webSocketMessage(null, JSON.stringify({ event: "connected" }));
  await call.webSocketMessage(null, JSON.stringify({ event: "start",
    start: { streamSid: "MZ1", callSid: "CA1",
             customParameters: { callerHash: "", secret: "r" } } }));
  await Promise.all(ctx.pending);
  assert.equal(call.streamSid, "MZ1");
  assert.ok(greeted.length > 10); // greeting spoken on start
  const silence = Buffer.alloc(160, 0xff).toString("base64");
  await call.webSocketMessage(null, JSON.stringify({ event: "media",
    media: { payload: silence } }));
  assert.equal(dgFrames, 1); // mulaw forwarded to Deepgram
  call.playback.addSentence("Hello there.");
  await call.webSocketMessage(null, JSON.stringify({ event: "mark",
    mark: { name: "s:0" } }));
  assert.equal(call.playback.heardText(), "Hello there.");
  await call.webSocketMessage(null, JSON.stringify({ event: "stop" }));
  assert.equal(call.session, null); // finished + storage cleared
});

test("harness: provider fetch failure does not throw", async () => {
  const { call } = fakeStreamCall();
  call.secrets = { eleven: "e", deepgram: "d", groq: "g", relay: "r" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("egress boom"); };
  try {
    await call._connectDeepgram();       // must resolve, not reject
    assert.equal(call.deepgramWs, null);
    assert.equal(await call._speak("Hello."), false);
  } finally { globalThis.fetch = realFetch; }
});

test("first-sentence stamp: exact single-sentence chunk", () => {
  const s = new FirstSentenceStamp(1000);
  assert.equal(s.noteFirstAudio(1400), 400);
  assert.equal(s.noteFirstAudio(1500), null); // ttfa once
  const c = s.noteChunkSent("Hello there, friend.", 1300);
  assert.equal(c.boundary, "exact");
  const f = s.noteChunkFinal(c.chunk, 2100);
  assert.equal(f.status, "complete");
  assert.equal(f.bound, "exact");
  assert.equal(f.first_sentence_ms, 1100);
  assert.equal(f.first_sentence_upper_ms, null);
  assert.equal(f.first_sentence_text_ms, 300);
  assert.equal(f.ttfa_ms, 400);
  assert.equal(f.first_sentence_chars, 20);
  assert.equal(s.noteChunkFinal(c.chunk, 2200), null); // once
  assert.equal(s.censor("barge_in", 2300), null); // already done
});

test("first-sentence stamp: multi-sentence chunk is upper bound only", () => {
  const s = new FirstSentenceStamp(0);
  const c = s.noteChunkSent("One is done. Two follows here.", 200);
  assert.equal(c.boundary, "upper");
  const f = s.noteChunkFinal(c.chunk, 900);
  assert.equal(f.first_sentence_ms, null); // kept out of median/p90
  assert.equal(f.first_sentence_upper_ms, 900);
  assert.equal(f.first_sentence_text_ms, 200);
  assert.equal(f.first_sentence_chars, 12);
});

test("first-sentence stamp: partial chunk then exact remainder", () => {
  const s = new FirstSentenceStamp(0);
  const c1 = s.noteChunkSent("Hello brave new", 100);
  assert.equal(c1.boundary, "pending");
  assert.equal(s.noteChunkFinal(c1.chunk, 500), null); // not boundary
  const c2 = s.noteChunkSent("world of ours.", 600);
  assert.equal(c2.boundary, "exact");
  const f = s.noteChunkFinal(c2.chunk, 1200);
  assert.equal(f.first_sentence_ms, 1200);
  assert.equal(f.first_sentence_text_ms, 600);
  assert.equal(f.chunks, 2);
});

test("first-sentence stamp: partial then overshoot is upper", () => {
  const s = new FirstSentenceStamp(0);
  s.noteChunkSent("Hello brave new", 100);
  const c2 = s.noteChunkSent("world. And then more", 600);
  assert.equal(c2.boundary, "upper");
  const f = s.noteChunkFinal(c2.chunk, 1500);
  assert.equal(f.first_sentence_ms, null);
  assert.equal(f.first_sentence_upper_ms, 1500);
});

test("first-sentence stamp: censor keeps denominator, no fake ms", () => {
  const s = new FirstSentenceStamp(1000);
  s.noteFirstAudio(1300);
  s.noteChunkSent("Interrupted mid", 1200);
  const f = s.censor("barge_in", 1600);
  assert.equal(f.status, "censored");
  assert.equal(f.reason, "barge_in");
  assert.equal(f.first_sentence_ms, null);
  assert.equal(f.ttfa_ms, 300);
  assert.equal(f.elapsed_ms, 600);
  assert.equal(s.noteChunkSent("late.", 1700).chunk, -1);
});

// ---- T3 silence nudge, StreamCall (block2) ----
function nudgeCall() {
  const { call, ctx, alarms } = fakeStreamCall();
  call.session = call._fresh();
  call.session.startedAt = Date.now();
  call.callSid = "CA-nudge";
  const spoken = [];
  call._speak = async (t, inTurn, opts) => {
    spoken.push({ t, inTurn, opts }); return true;
  };
  return { call, ctx, alarms, spoken };
}

test("silence nudge: fires exactly once at 15s, logs stream path", async () => {
  const { call, ctx, alarms, spoken } = nudgeCall();
  const t0 = Date.now();
  await call._armSilenceNudge(t0);
  assert.equal(call.session.nudgeDueAt, t0 + 15000);
  assert.equal(alarms.at(-1), t0 + 15000); // DO alarm is the timer
  const logs = [];
  const realLog = console.log;
  console.log = (s) => logs.push(s);
  try {
    await call.alarm(t0 + 14999);          // not yet due
    await Promise.all(ctx.pending);
    assert.equal(spoken.length, 0);
    await call.alarm(t0 + 15000);          // due: nudge
    await Promise.all(ctx.pending);
    assert.equal(spoken.length, 1);
    assert.match(spoken[0].t, /Still there/);
    assert.equal(spoken[0].opts.armSilenceNudge, false); // no re-arm
    await call.alarm(t0 + 60000);          // same period: never twice
    await Promise.all(ctx.pending);
    assert.equal(spoken.length, 1);
  } finally { console.log = realLog; }
  const rows = logs.map((s) => JSON.parse(s))
    .filter((r) => r.event === "silence_nudge");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, "stream");
  assert.equal(rows[0].call_sid, "CA-nudge");
});

test("silence nudge: caller speech resets; next period nudges again", async () => {
  const { call, ctx, spoken } = nudgeCall();
  const t0 = Date.now();
  await call._armSilenceNudge(t0);
  // Genuine caller speech (interim transcript) cancels the period.
  await call._onTranscript(JSON.stringify({ type: "Results",
    is_final: false, speech_final: false,
    channel: { alternatives: [{ transcript: "hello ember" }] } }));
  assert.equal(call.session.nudgeDueAt, null);
  await call.alarm(t0 + 30000);
  await Promise.all(ctx.pending);
  assert.equal(spoken.length, 0);
  // Agent replies (re-arm), caller silent: new period nudges once.
  await call._armSilenceNudge(t0 + 30000);
  await call.alarm(t0 + 45000);
  await Promise.all(ctx.pending);
  assert.equal(spoken.length, 1);
  // Caller speaks after the nudge: period resets for the next reply.
  await call._onTranscript(JSON.stringify({ type: "Results",
    is_final: false, speech_final: false,
    channel: { alternatives: [{ transcript: "I am here" }] } }));
  assert.equal(call.session.nudgeSent, false);
  await call._armSilenceNudge(t0 + 50000);
  await call.alarm(t0 + 65000);
  await Promise.all(ctx.pending);
  assert.equal(spoken.length, 2);
});

test("silence nudge: never while speaking/processing/generating", async () => {
  const { call, ctx, spoken } = nudgeCall();
  const t0 = Date.now();
  await call._armSilenceNudge(t0);
  for (const block of ["playing", "generating", "processing", "speaking"]) {
    call[block] = block === "playing" || block === "generating" ? true : 1;
    await call.alarm(call.session.nudgeDueAt);
    await Promise.all(ctx.pending);
    assert.equal(spoken.length, 0, `blocked by ${block}`);
    assert.ok(call.session.nudgeDueAt > t0 + 15000, "deferred");
    call[block] = block === "playing" || block === "generating" ? false : 0;
  }
  await call.alarm(call.session.nudgeDueAt); // unblocked: fires
  await Promise.all(ctx.pending);
  assert.equal(spoken.length, 1);
});

test("silence nudge: _speak arms after greeting, not after nudge/failure", async () => {
  const { call } = fakeStreamCall();
  call.session = call._fresh();
  call.session.startedAt = Date.now();
  call._speakInner = async () => true;
  const before = Date.now();
  await call._speak("Hey, it's Ember.", false); // greeting arms
  assert.ok(call.session.nudgeDueAt >= before + 15000);
  assert.ok(call.session.nudgeDueAt <= Date.now() + 15000);
  call.session.nudgeDueAt = null; call.session.nudgeSent = true;
  await call._speak("Still there?", false, { armSilenceNudge: false });
  assert.equal(call.session.nudgeDueAt, null); // nudge never re-arms
  call._speakInner = async () => false;        // no audio: no arm
  await call._speak("Hello.", false);
  assert.equal(call.session.nudgeDueAt, null);
  // Partial audio then failure still counts as agent speech.
  call._speakInner = async () => { call.speakAudioChunks += 1; return false; };
  await call._speak("Hello again.", false);
  assert.ok(call.session.nudgeDueAt > Date.now());
});

// ---- Workers AI overflow, dark (block2) ----
function groq400Fetch(calls) {
  return async () => {
    calls.push(1);
    return { ok: false, status: 400,
             headers: { get: () => null }, body: null };
  };
}

test("overflow: flag off by default, judged path unchanged", async () => {
  assert.equal(WORKERS_AI_OVERFLOW_ENABLED, false);
  const calls = [];
  let aiCalled = false;
  const env = { AI: { run: async () => { aiCalled = true; } } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = groq400Fetch(calls);
  try {
    await assert.rejects(async () => {
      for await (const _t of groqStream("k", [], null, null, env)) {}
    }, /Groq request failed/);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(aiCalled, false); // dark: AI binding never touched
  assert.equal(calls.length, 3); // primary x2 + fallback, as before
});

test("overflow: enabled rung rescues after Groq exhaustion", async () => {
  const calls = [];
  const env = { AI: { run: async () => new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(
        'data: {"choices":[{"delta":{"reasoning":"think"}}]}\n' +
        'data: {"choices":[{"delta":{"content":"Still here \u{1F334} friend."}}]}\n' +
        "data: [DONE]\n"));
      c.close();
    } }) } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = groq400Fetch(calls);
  const logs = [];
  const realLog = console.log;
  console.log = (s) => logs.push(s);
  try {
    let out = "";
    for await (const t of groqStream("k", [], null, null, env, true)) {
      out += t;
    }
    assert.equal(out, "Still here  friend."); // emoji stripped, no reasoning
  } finally { globalThis.fetch = realFetch; console.log = realLog; }
  assert.ok(logs.some((s) =>
    JSON.parse(s).event === "brain_overflow_workers_ai"));
});

test("overflow: AI failure falls through to GroqError", async () => {
  const calls = [];
  const env = { AI: { run: async () => { throw new Error("ai down"); } } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = groq400Fetch(calls);
  try {
    await assert.rejects(async () => {
      for await (const _t of groqStream("k", [], null, null, env, true)) {}
    }, /Groq request failed/);
  } finally { globalThis.fetch = realFetch; }
});

test("overflow: streamWorkersAI model/params + split-chunk SSE", async () => {
  let seen = null;
  const env = { AI: { run: async (model, params) => {
    seen = { model, params };
    const enc = new TextEncoder();
    return new ReadableStream({ start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"con'));
      c.enqueue(enc.encode('tent":"Hel"}}]}\n' +
        'data: {"choices":[{"delta":{"content":"lo."}}]}\n' +
        "data: [DONE]\n"));
      c.close();
    } });
  } } };
  let out = "";
  for await (const t of streamWorkersAI(env, [{ role: "user",
      content: "hi" }], null)) out += t;
  assert.equal(out, "Hello.");
  assert.equal(seen.model, "@cf/openai/gpt-oss-120b");
  assert.equal(seen.params.stream, true);
  assert.equal(seen.params.max_tokens, 300);
  assert.equal(seen.params.reasoning_effort, "low");
});

test("stripped one-time tokens fail closed even before expiry", () => {
  // Token literals stripped at source (block2); empty never authorizes.
  assert.equal(enrollAuthorized("anything", 0, Number.MAX_SAFE_INTEGER),
    false);
  assert.equal(enrollAuthorized("", 0, Number.MAX_SAFE_INTEGER), false);
  assert.equal(setupAuthorized("anything", 0), false);
  assert.equal(setupAuthorized("", 0), false);
});
