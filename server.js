// Must stay the first import: ES modules are evaluated in source order, and the
// lib modules below read process.env while they initialize. Loading .env from
// the body of this file would run too late for them to see it.
import "dotenv/config";

import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { numberFromEnv } from "./lib/config.js";
import { generateText, llmModel, llmProvider, llmReady } from "./lib/llm.js";
import {
  embedTexts,
  embeddingModel,
  embeddingsReady,
  initEmbeddings
} from "./lib/embeddings.js";

const app = express();
const PORT = numberFromEnv("PORT", 3000, { min: 1, max: 65535, integer: true });

// ---------------------------------------------------------
// 0) Providers
//     Generation goes through lib/llm.js (Anthropic today),
//     embeddings through lib/embeddings.js (local, no key).
// ---------------------------------------------------------

// Number of question/answer exchanges kept per session.
const MAX_CONVERSATION_EXCHANGES = numberFromEnv(
  "MAX_CONVERSATION_EXCHANGES",
  6,
  { min: 1, max: 50, integer: true }
);

// Passages handed to the summarization stage.
const RETRIEVAL_TOP_K = numberFromEnv("RETRIEVAL_TOP_K", 3, {
  min: 1,
  max: 20,
  integer: true
});

// ---------------------------------------------------------
// 1) Basic Express setup
// ---------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(cors());
app.use(express.json());
// __dirname-relative so the server can be started from any working directory.
app.use(express.static(path.join(__dirname, "public")));

// ---------------------------------------------------------
// Shared disclaimer text
// ---------------------------------------------------------

const BASE_DISCLAIMER =
  "This chatbot provides general health information and is NOT a substitute for professional medical advice, diagnosis, or treatment. " +
  "Always talk to a licensed healthcare provider about your own health, and call emergency services in urgent situations.";

// ---------------------------------------------------------
// 2) Load & CHUNK medical corpus for retrieval (RAG)
// ---------------------------------------------------------

function chunkText(text, maxChars = 800, overlap = 150) {
  const chunks = [];
  if (!text) return chunks;

  let start = 0;
  while (start < text.length) {
    const end = Math.min(text.length, start + maxChars);
    const slice = text.slice(start, end).trim();
    if (slice.length > 0) {
      chunks.push(slice);
    }
    if (end >= text.length) break;
    start = Math.max(0, end - overlap);
  }
  return chunks;
}

let rawCorpus = [];
let medicalCorpus = []; // expanded into chunks

try {
  const corpusPath = path.join(__dirname, "data", "medical_corpus.json");
  const raw = fs.readFileSync(corpusPath, "utf8");
  rawCorpus = JSON.parse(raw);
  console.log(`Loaded raw medical corpus with ${rawCorpus.length} entries.`);

  rawCorpus.forEach((doc) => {
    const chunks = chunkText(doc.text);
    chunks.forEach((chunkText, idx) => {
      medicalCorpus.push({
        id: `${doc.id}_chunk_${idx + 1}`,
        source: doc.source,
        title: doc.title,
        url: doc.url,
        text: chunkText
      });
    });
  });

  console.log(`Expanded corpus into ${medicalCorpus.length} chunks.`);
} catch (err) {
  console.warn(
    "Could not load data/medical_corpus.json. RAG will be disabled and only generic answers will be used.",
    err.message
  );
  rawCorpus = [];
  medicalCorpus = [];
}

// ---------------------------------------------------------
// 3) Lexical tokenizer + Jaccard retrieval (RAG)
// ---------------------------------------------------------

// Common English words carry no retrieval signal. Without this list a query
// like "Why is the sky blue?" matches any document containing "the".
const STOPWORDS = new Set([
  "the", "and", "but", "for", "nor", "yet", "you", "your", "yours", "our",
  "ours", "his", "her", "hers", "its", "their", "theirs", "this", "that",
  "these", "those", "who", "whom", "whose", "what", "which", "when", "where",
  "why", "how", "are", "was", "were", "been", "being", "have", "has", "had",
  "having", "does", "did", "doing", "can", "could", "should", "would", "shall",
  "will", "may", "might", "must", "not", "with", "without", "from", "into",
  "onto", "over", "under", "about", "after", "before", "between", "during",
  "than", "then", "there", "here", "some", "any", "all", "each", "every",
  "other", "such", "own", "same", "too", "very", "just", "also", "more",
  "most", "much", "many", "get", "got", "make", "made", "like", "want",
  "need", "know", "tell", "say", "said", "one", "two", "way", "thing",
  "things", "please", "help"
]);

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

// Index the title alongside the body, matching what the semantic index embeds.
// Titles carry the topical term, so without them a query for "sore throat"
// ranks "Sore Throat Overview" below documents that merely mention the words.
const corpusWithTokens = medicalCorpus.map((doc) => ({
  ...doc,
  tokens: new Set(tokenize(`${doc.title || ""} ${doc.text}`))
}));

function jaccardSimilarity(setA, setB) {
  let intersection = 0;
  const unionSize = new Set([...setA, ...setB]).size;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection++;
    }
  }
  return unionSize === 0 ? 0 : intersection / unionSize;
}

// A single shared content word between a short query and a short document
// still scores above zero, so require a floor rather than accepting any match.
const LEXICAL_MIN_SCORE = numberFromEnv("LEXICAL_MIN_SCORE", 0.04, {
  min: 0,
  max: 1
});

// Kept as the fallback path for when embeddings are unavailable.
function retrieveLexicalPassages(question, k = RETRIEVAL_TOP_K) {
  if (!corpusWithTokens.length || !question) return [];

  const qTokens = new Set(tokenize(question));

  const scored = corpusWithTokens
    .map((doc) => ({
      doc,
      score: jaccardSimilarity(qTokens, doc.tokens)
    }))
    .filter((item) => item.score >= LEXICAL_MIN_SCORE);

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k).map((item) => item.doc);
}

// ---------------------------------------------------------
// 3a) Local embedding semantic retrieval
//      Corpus embeddings are computed once at startup and
//      held in memory (41 chunks — no vector DB needed).
// ---------------------------------------------------------

const SIMILARITY_THRESHOLD = numberFromEnv("SEMANTIC_MIN_SIMILARITY", 0.25, {
  min: 0,
  max: 1
});

// A semantic match this strong is treated as evidence that the question is
// health-related even when it contains no keyword from the list (§3b).
const HEALTH_SEMANTIC_CONFIDENCE = numberFromEnv(
  "HEALTH_SEMANTIC_CONFIDENCE",
  0.3,
  { min: 0, max: 1 }
);

// Parallel array to medicalCorpus: corpusEmbeddings[i] belongs to medicalCorpus[i].
let corpusEmbeddings = [];
let semanticReady = false;

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function initSemanticIndex() {
  if (!medicalCorpus.length) {
    console.warn("Semantic retrieval disabled: corpus is empty.");
    return;
  }

  // Loads the local model. No API key and no outbound request per query.
  const loaded = await initEmbeddings();
  if (!loaded) {
    console.warn(
      "Semantic retrieval unavailable. Falling back to lexical Jaccard retrieval."
    );
    return;
  }

  try {
    corpusEmbeddings = await embedTexts(
      medicalCorpus.map((doc) => `${doc.title}\n${doc.text}`)
    );
    semanticReady = corpusEmbeddings.length === medicalCorpus.length;

    if (semanticReady) {
      console.log(
        `Semantic index ready: ${corpusEmbeddings.length} chunk embeddings via local model ${embeddingModel()}.`
      );
    } else {
      console.warn(
        "Semantic index incomplete; falling back to lexical retrieval."
      );
    }
  } catch (err) {
    corpusEmbeddings = [];
    semanticReady = false;
    console.warn(
      "Could not build semantic index; falling back to lexical retrieval.",
      err.message
    );
  }
}

// Returns an array of docs when semantic search ran (possibly empty if nothing
// cleared the threshold), or null when semantic search is unavailable.
async function retrieveSemanticPassages(question, k = RETRIEVAL_TOP_K) {
  if (!semanticReady || !question) return null;

  let queryEmbedding;
  try {
    const [vector] = await embedTexts([question]);
    queryEmbedding = vector;
  } catch (err) {
    console.warn(
      "Query embedding failed; falling back to lexical retrieval.",
      err.message
    );
    return null;
  }
  if (!queryEmbedding) return null;

  const scored = medicalCorpus
    .map((doc, idx) => ({
      doc,
      score: cosineSimilarity(queryEmbedding, corpusEmbeddings[idx])
    }))
    .filter((item) => item.score >= SIMILARITY_THRESHOLD);

  scored.sort((a, b) => b.score - a.score);

  // Remember the best score so the health-question gate can use semantic
  // evidence instead of relying on the keyword list alone.
  lastSemanticTopScore = scored.length ? scored[0].score : 0;

  return scored.slice(0, k).map((item) => item.doc);
}

// Which retriever produced the last result set — for the /ask log line only.
let lastRetrievalMode = "none";

// Best cosine score from the last semantic search, 0 when nothing scored.
let lastSemanticTopScore = 0;

// Semantic first. Lexical Jaccard is used when embeddings are unavailable AND
// when semantic search ran but nothing cleared the threshold, so a query the
// lexical retriever would have matched is not answered without context.
// This is a fallback, not hybrid scoring: the two score sets are never mixed.
async function retrieveRelevantPassages(question, k = RETRIEVAL_TOP_K) {
  lastSemanticTopScore = 0;

  const semantic = await retrieveSemanticPassages(question, k);

  if (semantic && semantic.length) {
    lastRetrievalMode = "semantic";
    return semantic;
  }

  lastRetrievalMode = semantic === null ? "lexical" : "lexical-fallback";
  return retrieveLexicalPassages(question, k);
}

// ---------------------------------------------------------
// 3b) Heuristic: is this likely a health-related question?
//      (Used ONLY to decide when to show sources.)
// ---------------------------------------------------------

const HEALTH_KEYWORDS = [
  "health",
  "healthy",
  "illness",
  "disease",
  "symptom",
  "symptoms",
  "diagnosis",
  "treatment",
  "medicine",
  "medication",
  "drug",
  "pill",
  "vaccine",
  "shot",
  "dose",
  "pain",
  "ache",
  "fever",
  "cough",
  "cold",
  "flu",
  "infection",
  "virus",
  "bacteria",
  "antibiotic",
  "rash",
  "headache",
  "migraine",
  "dizzy",
  "dizziness",
  "nausea",
  "vomit",
  "vomiting",
  "diarrhea",
  "constipation",
  "bleeding",
  "blood",
  "pressure",
  "heart",
  "chest",
  "lung",
  "breath",
  "breathing",
  "short of breath",
  "shortness of breath",
  "numb",
  "numbness",
  "tingle",
  "tingling",
  "weakness",
  "swelling",
  "swollen",
  "sore",
  "hurt",
  "injury",
  "wound",
  "sprain",
  "fracture",
  "broken bone",
  "diabetes",
  "asthma",
  "cancer",
  "pregnant",
  "pregnancy",
  "period",
  "menstruation",
  "mental health",
  "anxiety",
  "depression",
  "stress",
  "therapy",
  "doctor",
  "nurse",
  "hospital",
  "clinic",
  "urgent care",
  // Safe to keep only because matching is word-boundary based: as a substring
  // "er" also hits "weather", "computers", and "where".
  "er",
  "emergency"
];

// Collapses text to single-space-separated words wrapped in spaces, so a
// keyword can be tested as " keyword " — word-boundary matching that still
// supports multi-word keywords like "short of breath".
function padWords(text) {
  const words = (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return ` ${words.join(" ")} `;
}

function isLikelyHealthQuestion(text) {
  const padded = padWords(text);
  return HEALTH_KEYWORDS.some((kw) => padded.includes(` ${kw} `));
}

// Looks at last 2 user turns for health-related context
function recentConversationLooksHealthRelated(history) {
  const userTurns = history.filter((t) => t.role === "user");
  const recent = userTurns.slice(-2);
  return recent.some((t) => isLikelyHealthQuestion(t.content));
}

// ---------------------------------------------------------
// 4) Conversation memory (per-session, in-memory)
//     Each browser gets a session id cookie; the history for
//     that id lives in the `sessions` map. Cleared on restart.
// ---------------------------------------------------------

const MAX_TURNS = MAX_CONVERSATION_EXCHANGES;
const SESSION_COOKIE = "chat_sid";
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours idle
const MAX_SESSIONS = 5000;

// sessionId -> { history: [{ role, content }], lastSeen: number }
const sessions = new Map();

function parseCookies(header) {
  const out = {};
  (header || "").split(";").forEach((part) => {
    const eq = part.indexOf("=");
    if (eq === -1) return;
    const key = part.slice(0, eq).trim();
    if (key) out[key] = part.slice(eq + 1).trim();
  });
  return out;
}

function pruneSessions(now) {
  for (const [id, session] of sessions) {
    if (now - session.lastSeen > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
  // Hard cap so a flood of one-off clients can't grow memory forever.
  // Map iteration is insertion-ordered, so this drops the oldest entries.
  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
  }
}

// Finds the caller's conversation, creating (and cookie-ing) one if needed.
function getSession(req, res) {
  const now = Date.now();
  pruneSessions(now);

  const existingId = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  let session = existingId ? sessions.get(existingId) : null;

  if (!session) {
    const id = crypto.randomUUID();
    session = { history: [], lastSeen: now };
    sessions.set(id, session);
    res.cookie(SESSION_COOKIE, id, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_TTL_MS
    });
  }

  session.lastSeen = now;
  return session;
}

function addToHistory(session, role, content) {
  session.history.push({ role, content });
  if (session.history.length > MAX_TURNS * 2) {
    session.history = session.history.slice(-MAX_TURNS * 2);
  }
}

function buildHistoryBlock(history) {
  if (!history.length) return "No previous conversation.";
  return history
    .map((turn) =>
      turn.role === "user"
        ? `User: ${turn.content}`
        : `Assistant: ${turn.content}`
    )
    .join("\n");
}

// ---------------------------------------------------------
// 4a) Sanitize model HTML + extract plain text
//      The answer string goes straight into innerHTML on the
//      client, so it is filtered here rather than trusting
//      the model (or a prompt-injected corpus document).
// ---------------------------------------------------------

// Formatting tags only. Everything else is unwrapped, and attributes are
// dropped unconditionally — that removes href, style, and every on* handler.
const ALLOWED_HTML_TAGS = new Set([
  "p", "br", "ul", "ol", "li", "strong", "em", "b", "i", "h3", "h4"
]);

// Elements whose text content is itself dangerous, so content is dropped too.
const VOID_CONTENT_TAGS = "script|style|iframe|object|embed|template|svg|math";

// Escapes text that sits between tags. `&` is only escaped when it does not
// already begin an entity, so "&amp;" and "&nbsp;" survive intact.
function escapeHtmlText(text) {
  return text
    .replace(/&(?!#?[a-zA-Z0-9]+;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeAnswerHtml(html) {
  if (typeof html !== "string") return "";

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      new RegExp(`<\\s*(${VOID_CONTENT_TAGS})\\b[\\s\\S]*?<\\s*/\\s*\\1\\s*>`, "gi"),
      ""
    )
    .replace(
      new RegExp(`<\\s*/?\\s*(${VOID_CONTENT_TAGS})\\b[^>]*>`, "gi"),
      ""
    );

  // Rewrite each tag: allowlisted ones are re-emitted bare, the rest are
  // removed. Anything that is not a tag is escaped, so a stray "<" left by the
  // model cannot open an element.
  const tagPattern = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let out = "";
  let cursor = 0;
  let match;

  while ((match = tagPattern.exec(stripped)) !== null) {
    out += escapeHtmlText(stripped.slice(cursor, match.index));

    const isClosing = Boolean(match[1]);
    const name = match[2].toLowerCase();
    if (ALLOWED_HTML_TAGS.has(name)) {
      out += isClosing ? `</${name}>` : `<${name}>`;
    }

    cursor = tagPattern.lastIndex;
  }
  out += escapeHtmlText(stripped.slice(cursor));

  return out.trim();
}

// Conversation history is replayed into later prompts, so store readable text
// instead of markup — fewer tokens and no tag noise for the model.
function htmlToPlainText(html) {
  return String(html || "")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|li|ul|ol|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------
// 5) Shared mock response (when OpenAI is missing or errors)
// ---------------------------------------------------------

// A citation is { name, title, url } so the UI can render a real link.
function toCitation(doc) {
  return {
    name: doc.source,
    title: doc.title || doc.source,
    url: doc.url || null
  };
}

// Static answers must not imply they were grounded in the corpus, so callers
// pass in whatever retrieval actually produced — usually nothing.
function buildMockResponse(question, isFallback = false, sources = []) {
  return {
    answer:
      "Here is a general, non-diagnostic explanation based on common medical guidance. " +
      "Because this is a demo, the information may be incomplete. For personalized advice, talk to a licensed healthcare provider.\n\n" +
      `You asked: '${question}'. Reputable organizations such as CDC, Mayo Clinic, and MedlinePlus emphasize lifestyle support, monitoring symptoms, and seeking timely care for red-flag signs like trouble breathing, chest pain, or sudden confusion.`,
    sources,
    disclaimer:
      (isFallback
        ? "The main model is temporarily unavailable, so this answer is based on a static template and may be less accurate. "
        : "") + BASE_DISCLAIMER,
    followUps: [],
    // Static template, not a model answer — true for both mock mode and the
    // post-error fallback so clients and monitoring can tell them apart.
    degraded: true
  };
}

function buildSourcesFromRetrieved(retrieved, maxSources = 2) {
  // No retrieval means no citations. Never substitute stand-in sources.
  if (!retrieved || !retrieved.length) return [];

  const unique = [];
  const seen = new Set();

  // Dedupe by url when we have one, otherwise by org name, so two chunks of
  // the same article don't show up as two citations.
  for (const doc of retrieved) {
    const key = doc.url || doc.source;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(toCitation(doc));
    }
    if (unique.length >= maxSources) break;
  }

  return unique;
}

// ---------------------------------------------------------
// 6) /ask endpoint with RAG + conversation + robust JSON
// ---------------------------------------------------------

app.post("/ask", async (req, res) => {
  const { question } = req.body || {};

  if (!question || typeof question !== "string") {
    return res
      .status(400)
      .json({ error: "Missing 'question' field in request body." });
  }

  const session = getSession(req, res);

  addToHistory(session, "user", question);

  // Heuristic: should we TREAT this message as health-related?
  // - yes if this question looks health-related OR
  // - recent user questions looked health-related (for follow-ups like "what should I do next?")
  const looksHealthNow = isLikelyHealthQuestion(question);
  const recentHealthContext = recentConversationLooksHealthRelated(
    session.history
  );
  let treatAsHealth = looksHealthNow || recentHealthContext;

  if (!llmReady()) {
    // No retrieval ran, so there is nothing legitimate to cite.
    const mock = buildMockResponse(question);
    addToHistory(session, "assistant", mock.answer);
    return res.json(mock);
  }

  // Declared out here so the error path below can still cite whatever
  // retrieval legitimately produced before the failure.
  let retrieved = [];

  try {
    // 6a) Retrieve relevant passages (semantic, lexical fallback)
    retrieved = await retrieveRelevantPassages(question);

    // The keyword list cannot cover clinical vocabulary like "dyspnea", so a
    // confident semantic match also counts as evidence that this is a health
    // question. Off-topic questions score far below the bar and stay excluded.
    if (
      !treatAsHealth &&
      lastRetrievalMode === "semantic" &&
      lastSemanticTopScore >= HEALTH_SEMANTIC_CONFIDENCE
    ) {
      treatAsHealth = true;
    }

    // 6b) Summarize RAG context
    let ragSummary = "No clearly relevant documents were found in the corpus.";
    if (retrieved.length) {
      const summaryPrompt = `
You are summarizing trusted medical reference snippets.

Task:
- Combine the information into a short, neutral medical brief.
- Focus only on facts that are clearly stated in the snippets.
- Keep it under 120 words.
- Do NOT add new facts or speculate.

Snippets:
${retrieved
  .map(
    (doc, idx) =>
      `(${idx + 1}) [${doc.source}] ${doc.title}: ${doc.text}`
  )
  .join("\n\n")}
      `.trim();

      ragSummary = (await generateText(summaryPrompt)).trim();
    }

    // 6c) Main conversational prompt with JSON-only response

    const systemInstruction = `
You are a calm, empathetic medical information assistant.

GOALS:
- Provide clear, friendly, easy-to-understand explanations.
- Speak in a natural, conversational tone—avoid rigid templates.
- Use short paragraphs. Use bullet points only when they genuinely improve clarity.
- Adapt your style to the user's question rather than forcing a fixed structure.

SAFETY RULES:
- You provide general, evidence-based health information only.
- You are NOT a doctor and do NOT give diagnoses, medical advice, or treatment plans.
- Never tell the user what condition they 'have' or that their symptoms prove a specific disease.
- You may explain when it is reasonable to contact a clinician and why.
- Mention emergency warning signs ONLY when they clearly apply to the question.
- Never provide medication dosages or prescribe medication.
- Never invent or speculate beyond established medical knowledge.
- If information is uncertain or depends on individual factors, clearly say so.
- If the user asks about something clearly unrelated to health (for example, 'the sky is blue'),
  gently explain that you can only answer health-related questions.

RESPONSE FORMAT (IMPORTANT):
- You must respond with JSON ONLY. Do not include any extra text before or after the JSON.
- The JSON must have the shape:
  {
    "answer": "<p>HTML answer here...</p>",
    "follow_ups": ["question 1", "question 2"]
  }
- "answer" must be a single HTML string using <p> and, if useful, <ul><li>...</li></ul>.
- "follow_ups" should be an array of 0–2 short, natural follow-up questions.
- Do not use markdown or code fences, just raw JSON.
    `.trim();

    const historyBlock = buildHistoryBlock(session.history);

    const mainPrompt = `
${systemInstruction}

Conversation so far:
${historyBlock}

Summarized medical context from trusted sources:
${ragSummary}

User's latest question:
'${question}'

Now respond in JSON ONLY, following the required format exactly.
    `.trim();

    const rawText = (await generateText(mainPrompt)).trim();

    // 6d) Parse JSON robustly
    let answer;
    let followUps = [];
    // Set whenever the reply is a static template rather than a model answer.
    let degraded = false;

    function useSafeFallback(reason) {
      console.warn("Using safe fallback answer because:", reason);
      degraded = true;

      answer = `
<p>I am here to provide general medical information, but something went wrong while formatting this reply.</p>
<p>Please try asking your health question again, or rephrase it. I can explain symptoms, conditions, tests, and general treatment options, but I cannot diagnose or give personalized medical advice.</p>
      `.trim();

      followUps = [];
    }

    try {
      let parsed;

      // First try: parse whole output
      try {
        parsed = JSON.parse(rawText);
      } catch {
        // Second try: slice between first { and last }
        const firstBrace = rawText.indexOf("{");
        const lastBrace = rawText.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          const jsonSlice = rawText.slice(firstBrace, lastBrace + 1);
          parsed = JSON.parse(jsonSlice);
        } else {
          throw new Error("No JSON object found in model output.");
        }
      }

      if (!parsed || typeof parsed.answer !== "string") {
        useSafeFallback("Parsed JSON missing 'answer' field.");
      } else {
        answer = parsed.answer.trim();
        if (Array.isArray(parsed.follow_ups)) {
          followUps = parsed.follow_ups
            .filter((q) => typeof q === "string" && q.trim().length > 0)
            .slice(0, 2);
        } else {
          followUps = [];
        }

        // If model forgot HTML tags, wrap in <p>
        if (!answer.includes("<p")) {
          answer = `<p>${answer}</p>`;
        }
      }
    } catch (parseErr) {
      console.warn(
        "Could not parse JSON from OpenAI response.",
        parseErr.message
      );
      useSafeFallback("JSON parse error.");
    }

    answer = sanitizeAnswerHtml(answer);

    // A reply made entirely of disallowed markup sanitizes down to nothing;
    // fall back rather than sending the client an empty bubble.
    if (!htmlToPlainText(answer)) {
      useSafeFallback("Answer was empty after sanitization.");
      answer = sanitizeAnswerHtml(answer);
    }

    addToHistory(session, "assistant", htmlToPlainText(answer));

    // -----------------------------------------------------
    // Decide when to show sources:
    // - Only if we are treating this as health-related AND
    //   RAG actually found relevant corpus chunks.
    // - Otherwise: no sources.
    // - If it's health-related but RAG found nothing, add
    //   a note to the disclaimer.
    // -----------------------------------------------------
    const usedCorpus = treatAsHealth && retrieved.length > 0;

    let sources = [];
    let disclaimer = BASE_DISCLAIMER;

    if (usedCorpus) {
      sources = buildSourcesFromRetrieved(retrieved, 2);
    } else if (treatAsHealth) {
      // Health question, but corpus didn't match well
      disclaimer =
        "Note: I could not find a closely matching document in the reference library for this question. " +
        "This answer is based on general medical knowledge and may be less complete.\n\n" +
        BASE_DISCLAIMER;
    } else {
      // Non-health question: no sources, normal disclaimer is fine
      sources = [];
    }

    const responsePayload = {
      answer,
      sources,
      disclaimer,
      followUps,
      degraded
    };

    console.log(
      `POST /ask 200 - question='${question.slice(
        0,
        80
      )}...' (retrieved ${retrieved.length} chunks via ${lastRetrievalMode}, treatAsHealth=${treatAsHealth}, usedCorpus=${usedCorpus})`
    );

    return res.json(responsePayload);
  } catch (err) {
    console.error("Error in /ask with generation/RAG:", err);

    // Cite only documents retrieval actually returned for a health question;
    // an off-topic question gets no sources at all.
    const fallbackSources =
      treatAsHealth && retrieved.length
        ? buildSourcesFromRetrieved(retrieved, 2)
        : [];

    const fallback = buildMockResponse(question, true, fallbackSources);
    addToHistory(session, "assistant", fallback.answer);
    return res.json(fallback);
  }
});

// ---------------------------------------------------------
// 7) Reset conversation endpoint
// ---------------------------------------------------------

app.post("/reset", (req, res) => {
  // Only touches the caller's own session.
  const session = getSession(req, res);
  session.history = [];
  return res.json({ ok: true, message: "Conversation history cleared." });
});

// ---------------------------------------------------------
// 8) Start server
// ---------------------------------------------------------

// Only listen when run directly, so tests can import the helpers below
// without starting a server or loading the embedding model.
const isRunDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isRunDirectly) {
  app.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
    console.log(
      `Generation: ${llmProvider()} / ${llmModel()} — embeddings: local / ${embeddingModel()}`
    );
    // Load the local model and build corpus embeddings once, after the server
    // is accepting requests.
    initSemanticIndex();
  });
}

// Exported for testing. These are all pure except initSemanticIndex.
export {
  app,
  chunkText,
  tokenize,
  jaccardSimilarity,
  retrieveLexicalPassages,
  cosineSimilarity,
  isLikelyHealthQuestion,
  sanitizeAnswerHtml,
  htmlToPlainText,
  buildSourcesFromRetrieved,
  buildMockResponse,
  initSemanticIndex,
  retrieveRelevantPassages,
  embeddingsReady,
  medicalCorpus,
  LEXICAL_MIN_SCORE,
  SIMILARITY_THRESHOLD,
  RETRIEVAL_TOP_K,
  HEALTH_SEMANTIC_CONFIDENCE
};