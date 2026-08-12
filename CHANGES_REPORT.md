# Changes Report — Improvement Pass

**Date:** 2026-08-11
**Baseline:** the state described in `PROJECT_REPORT.md` (report date 2026-08-09)
**Scope:** this document covers only the changes made during this improvement pass. It is not a project
report; see `PROJECT_REPORT.md` for architecture, corpus, prompts, and QA matrix.

All items below were driven by the Priority 1–3 list in `PROJECT_REPORT.md` §20.

---

## 1. Retrieval

### 1.1 Semantic embedding retrieval

Retrieval is now embedding-based, with the original lexical retriever kept as a fallback.

- At startup, every corpus chunk is embedded once as `"<title>\n<text>"` using
  `OPENAI_EMBEDDING_MODEL` (default `text-embedding-3-small`), batched at 100 inputs per request.
  Vectors are held in an in-memory array parallel to the corpus — no vector database.
- Embeddings are built after the server begins accepting requests, so startup is not blocked. If the
  build fails, or no API key is present, the server logs a warning and continues on the lexical path
  rather than erroring.
- Per request, the question is embedded and scored against all 41 chunks.
- Results are sorted by index before use, so an out-of-order API response cannot misalign a vector
  with its document.

Resolves §19.1 and §20 item 9.

### 1.2 Cosine similarity and top-k behavior

- Scoring is cosine similarity between the query vector and each chunk vector.
- Chunks scoring **at or above** `SEMANTIC_MIN_SIMILARITY` are kept, sorted descending, and truncated
  to the top 3 (`k = 3`, unchanged from the lexical implementation).
- Zero-magnitude or mismatched-length vectors score 0 rather than producing `NaN`.

### 1.3 Semantic similarity threshold

- New env var `SEMANTIC_MIN_SIMILARITY`, default **0.25**.
- **This default is an uncalibrated guess.** It has never been checked against real
  `text-embedding-3-small` output. Set too high, health questions silently retrieve nothing and are
  answered without grounding; set too low, irrelevant chunks get cited. Calibrating it is the first
  thing to do once a real API key is available.

### 1.4 Semantic → lexical fallback

If semantic retrieval is available but returns **zero** documents above the threshold, retrieval falls
back to the lexical retriever instead of proceeding with no context.

This is a fallback, not hybrid retrieval — semantic and lexical scores are never combined, and no
reranking occurs. The order is strictly:

```
semantic retrieval → results exist?  → use them
                   → zero results?   → use lexical retrieval
```

Four resulting modes, all logged per request:

| Mode | Condition |
| --- | --- |
| `semantic` | embeddings available, ≥1 chunk above threshold |
| `lexical-fallback` | embeddings available, 0 chunks above threshold |
| `lexical` | embeddings unavailable (index build or query embedding failed) |
| *(retrieval skipped)* | no API key — mock mode returns before retrieval |

The per-request log line now reports the mode that actually produced the result set. Previously it
printed `semantic` whenever the index existed, which would have been wrong for fallback requests.

### 1.5 Lexical retrieval fixes

The lexical retriever was left in place as the fallback and repaired:

- **Stopword list.** Roughly 90 common English words are dropped at tokenization. Previously the only
  filter was length > 2, so `the`, `and`, and `for` were indexed as ordinary terms and
  "Why is the sky blue?" matched 3 chunks on `the` alone. Resolves §19.2 in part.
- **Minimum score threshold.** New env var `LEXICAL_MIN_SCORE`, default **0.04**. Previously any score
  above 0 was accepted.
- **Known remaining weakness.** Jaccard has no inverse-document-frequency weighting, so a document
  matching only a generic term such as "symptoms" still scores comparably to one matching a topical
  term. Measured on the current corpus, all nonzero scores cluster between roughly 0.04 and 0.09, so
  **no single threshold separates good matches from weak ones.** BM25 (§20 item 6) is the real fix;
  the threshold is only a noise floor. Affects the fallback path only.

### 1.6 Title indexing

The lexical index previously tokenized `doc.text` only, while the semantic index embedded title and
body. The lexical path now indexes `"<title> <text>"` too, matching the semantic path.

Measured effect on the real corpus:

| Query | Before | After |
| --- | --- | --- |
| "how do I treat a sore throat?" | *Sore Throat Overview* at rank 5 (outside top-3) | rank 1 |
| "what are the symptoms of the flu?" | *Constipation*, *UTI Symptoms* in top 3 | *Flu: Symptoms and When to Seek Care* enters top 3 |
| "what should I do for a bad headache?" | *Headache* absent | *Headache* present |

No regressions observed across the probed queries.

---

## 2. Sessions

### 2.1 Per-user session isolation

Conversation state was a single module-level array shared by every client — a correctness and privacy
defect for a health application. It is now a `Map` of session id → `{ history, lastSeen }`:

- Each browser is issued an **HTTP-only** session cookie (`chat_sid`) on first request.
- Idle sessions are evicted after a TTL; the map is also capped, evicting oldest-first, so the process
  cannot grow without bound.
- Still in-process: history is lost on restart and does not span multiple instances.

Resolves §19.6 and §20 item 4, except for externalized state (§20 item 22).

### 2.2 Session-specific reset

`POST /reset` previously cleared the one global array, wiping every connected client's conversation.
It now resolves the caller's session from the cookie and clears only that session's history. Other
clients are unaffected. The **New chat** button calls it and restores the intro bubble locally.

---

## 3. Safety and output handling

### 3.1 HTML sanitization

Model-generated `answer` HTML reached the DOM via `innerHTML` with no filtering. It is now sanitized
**server-side** before being returned:

- Elements whose content is itself dangerous — `script`, `style`, `iframe`, `object`, `embed`,
  `template`, `svg`, `math` — are removed **along with their contents**. HTML comments are stripped.
- Every remaining tag is re-emitted only if allowlisted; others are unwrapped, keeping their text.
  Allowlist: `p`, `br`, `ul`, `ol`, `li`, `strong`, `em`, `b`, `i`, `h3`, `h4`.
- **All attributes are dropped unconditionally**, which removes `href`, `style`, and every `on*`
  handler without needing to enumerate them.
- Text between tags is escaped, so a stray `<` cannot open an element. `&` is escaped only when it does
  not already begin an entity, so `&amp;` and `&nbsp;` are not double-escaped.
- If a reply consists entirely of disallowed markup it sanitizes to empty; that case now falls through
  to the safe fallback answer and is marked `degraded` rather than sending an empty chat bubble.

Resolves §19.9 and §20 item 5. Note this narrows formatting: the model cannot emit links in the answer
body. Citations are unaffected — they are rendered from structured `sources` objects, which retain the
existing `http`/`https`-only URL validation.

### 3.2 Plain-text conversation history

Assistant answers were stored as HTML and replayed into every later prompt, spending tokens on markup.
Answers are now converted to plain text before being appended to history: block-level tags become
newlines, `<br>` becomes a newline, entities are decoded, and whitespace is collapsed. Resolves §19.17
and §20 item 19.

### 3.3 Degraded response flag

`/ask` responses now carry a `degraded` boolean. It is `true` for static templates — mock mode, the
post-API-error fallback, and the safe fallback used when the model's JSON cannot be parsed or the
answer sanitizes to nothing — and `false` for real model answers. The status code remains `200`, so
this is the only programmatic way to distinguish a real answer from a template. Nothing in the UI
surfaces it yet. Resolves §19.16 in part and §20 item 16.

---

## 4. Frontend

### 4.1 Follow-up chips

The backend had been generating and validating up to two follow-up questions per answer that the
frontend never rendered. They now appear beneath each answer as clickable chips:

- A click fills the textarea and focuses it, leaving the user to send.
- Chips in earlier messages remain clickable — the handler is delegated on the message container.
- Capped at 2, blank entries dropped, and text escaped in both the visible label and the
  `data-question` attribute.

Resolves §19.7 and §20 item 13.

---

## 5. Hygiene fixes

| Change | Detail |
| --- | --- |
| **Static path** | `express.static("public")` was CWD-relative, so starting the server from another directory served a working API with a 404 UI. Now `path.join(__dirname, "public")`. Resolves §19.13. |
| **OpenAI SDK floor** | `package.json` declared `openai: ^4.67.3`, but the code calls `client.responses.create()`, added in **4.87**. A fresh install honoring only the declared floor could have resolved a version without that API. Floor raised to `^4.87.0`. Resolves §19.12. |
| **Testability groundwork** | Pure helpers are exported from `server.js`, and `app.listen` is guarded so importing the module no longer starts a server or triggers embedding calls. Partial groundwork for §20 item 15; no test suite committed. |

---

## 6. Verification performed

All checks below were executed and passed.

**Unit assertions — 29 passed, 0 failed** (run against the real corpus, no API key needed):

- Tokenizer and stopword filtering; "Why is the sky blue?" and "What is the weather tomorrow?" now
  retrieve 0 chunks.
- Word-boundary health classification: "weather", "computers", "Where", "newer" no longer flag as
  health-related; "Should I go to the er?", "shortness of breath", "My chest hurts" still do.
- Sanitizer: `<script>` with contents, `onclick`, `<img onerror>`, `javascript:` anchor, `<iframe>`,
  `<svg><script>`, stray `<`, entity preservation, bare `&`, non-string input, malformed `</ p>`.
- HTML-to-text extraction: tag stripping, block tags to newlines, `<br>`, entity decoding.
- Retrieval still returns results for real health queries, with title indexing verified.

**Follow-up chip renderer:** empty and `undefined` input, cap at 2, blank filtering, and escaping in
both attribute and text position.

**Endpoint and integration checks:**

- Server booted from `/tmp` — `/` and `/style.css` both HTTP 200, confirming the static-path fix.
- `/ask` happy path, `400` on missing `question`, `/reset` returns `ok`.
- Session isolation: two separate cookie jars received two distinct `chat_sid` values; cookie is
  `HttpOnly`.
- Full two-stage pipeline against a local stub OpenAI API: embedding index built (41 chunks), both
  completion calls made, JSON parsed, follow-ups round-tripped, `degraded: false` on the real path.
- Sanitizer in situ: a hostile stub response containing `<script>alert(1)</script>`, a `javascript:`
  anchor, `<img src=x onerror=...>`, and `<p onclick=...>` returned as
  `<p>Hi</p>link<p>temp &lt; 100 &amp; rising</p>`.
- Empty-after-sanitization: a stub returning only `<script>alert(1)</script>` produced the safe
  fallback answer with `degraded: true`.

**Fallback verification** — all four retrieval modes exercised against the stub:

| Test | Setup | Result |
| --- | --- | --- |
| A | threshold 0.25, stub embeddings score below it | `3 chunks via lexical-fallback`, citations *Cold vs Flu Differences* + *Flu: Symptoms and When to Seek Care*. Same query previously returned **0 chunks and no sources**. |
| B | `SEMANTIC_MIN_SIMILARITY=0` | `3 chunks via semantic` — lexical not consulted when semantic succeeds. |
| E | `SEMANTIC_MIN_SIMILARITY=0.999`, forcing fallback on every query | "What is the weather tomorrow?" → `0 chunks`, `sources: []`; "Why is the sky blue?" → `0 chunks`, `sources: []`; "how do I treat a sore throat?" → `3 chunks`, *Sore Throat Overview* first. The fallback does not resurrect off-topic citations. |
| F | embeddings endpoint returns 500 | index build fails, logs a warning, request served `via lexical`, `degraded: false`. |

An off-topic query was also checked on the default-threshold server: the stub's crude 64-dimension
hashed embeddings did clear 0.25 for "What is the weather tomorrow?", but citations were still
suppressed by the health gate (`usedCorpus=false`, `sources: []`). This is an artifact of the stub, not
of real embeddings.

---

## 7. Live OpenAI API testing — still not performed

**Nothing in this pass ran against a real OpenAI API key.** The live path was verified only against a
local stub API that returns deterministic hashed-bag-of-words vectors and canned completions.

The stub validates plumbing: index construction, batching, request/response shape, base64 vector
decoding, two-stage call sequencing, JSON parsing, sanitization, session handling, and the fallback
logic. It says **nothing** about:

- Whether the model refuses diagnosis, dosage, and non-health requests as instructed.
- Answer tone, accuracy, or emergency handling.
- Real JSON-format compliance, and therefore how often parse tiers 2 and 3 are actually needed.
- Whether `SEMANTIC_MIN_SIMILARITY=0.25` is anywhere near correct.
- Real retrieval quality, latency, or token cost.

The stub's embeddings are **not** a proxy for `text-embedding-3-small`; retrieval quality measured
against it is meaningless. The 13-scenario QA matrix in `PROJECT_REPORT.md` remains unexecuted, and it
is still the largest gap in the project's evidence base.

---

## 8. Remaining limitations

Carried forward or newly introduced by this pass:

1. **No live-model verification.** Every claim about model behavior remains unobserved (§7 above).
2. **`SEMANTIC_MIN_SIMILARITY` is uncalibrated.** Highest-value next task once a key exists.
3. **Retrieval quality is unmeasured.** No labeled evaluation set, no precision/recall/MRR. Embedding
   retrieval was implemented ahead of the evaluation set that was supposed to justify it, so the
   accuracy gain over lexical is asserted, not measured.
4. **Lexical fallback has no IDF weighting** (§1.5 above). Needs BM25.
5. **Session state is in-process.** Lost on restart, cannot span instances.
6. **No automated test suite.** All verification in §6 was manual or ad-hoc; helpers are exported but
   no test files or framework are committed.
7. **Answer HTML cannot contain links,** a deliberate consequence of stripping all attributes.
8. **Per-question cost rose:** one embedding call plus the two existing completion calls.
9. **Corpus unchanged:** still 41 short documents, 59% NHS, no cardiac emergency coverage, and the
   chunker remains inert since no document exceeds 800 characters.
10. **Corpus edits require a restart,** and now also re-embedding the corpus at next boot.
11. **No observability, authentication, or rate limiting.** One log line per request; CORS open.
12. **`degraded` is not surfaced in the UI** — available in the payload only.

---

## 9. Provider and configuration change (2026-08-11)

A second pass moved the project off OpenAI entirely: **Claude for generation, local
embeddings for retrieval**, with the important settings lifted into `.env`.

### 9.1 OpenAI dependency removed

The `openai` package is uninstalled and no longer appears in `package.json`,
`package-lock.json`, or any source file. Both places it was used — generation and
embeddings — now have replacements, so nothing in the pipeline depends on an OpenAI
key. The `OPENAI_*` variables are gone from `.env.example`.

### 9.2 Anthropic for generation

Both existing LLM stages — retrieved-context summarization, then the conversational
answer — now call Claude through `@anthropic-ai/sdk` (`client.messages.create`).

- Model comes from `ANTHROPIC_MODEL`, defaulting to `claude-opus-5`; it is not
  hard-coded as the only option.
- Key comes from `ANTHROPIC_API_KEY`. Missing key → the documented mock mode.
- `ANTHROPIC_MAX_TOKENS` (default 4096) is required by the API and bounds thinking
  plus visible output together, so it is set generously to keep the JSON answer from
  being truncated mid-object.
- `ANTHROPIC_EFFORT` is optional and only sent when set, since not every model
  accepts it.

**Prompts are unchanged.** Both stages still send a single concatenated prompt with
the safety rules, retrieved context, and conversation history exactly as before —
passed as the user message rather than as OpenAI's `input` field. Retrieved-context
grounding, structured JSON answers, follow-up generation, three-tier defensive
parsing, sanitization, the `degraded` flag, and citation gating all behave as
documented in §1–§5 above.

### 9.3 Local embeddings

Semantic retrieval no longer calls an embedding API. `Xenova/all-MiniLM-L6-v2`
(384-dimensional, q8-quantized, ~25 MB) runs in-process via
`@huggingface/transformers`.

- Selected because it is the standard small sentence-embedding model for Node, needs
  no API key, loads in ~12 s, and is more than adequate for 41 short documents.
- Weights download once into the local Hugging Face cache; later runs are offline.
- Corpus chunks are embedded once at startup into an in-memory array parallel to the
  corpus — still no vector database.
- Cosine similarity, the `SEMANTIC_MIN_SIMILARITY` threshold, and top-k selection are
  unchanged, as is the semantic → lexical fallback.

Retrieval quality improved markedly, and this is the first pass where the threshold
has been exercised against real embeddings rather than a stub:

| Query | Before (lexical / stub) | Now (local embeddings) |
| --- | --- | --- |
| "What does dyspnea mean?" | 0 chunks (§19.1 defect) | *Shortness of Breath* at rank 1 |
| "What is pharyngitis?" | 0 chunks (§19.1 defect) | *Sore Throat Overview*, *Strep Throat Basics* |
| "when should I worry about a fever?" | *Joint Pain*, *Abdominal Pain* | *Adult Fever Guidance*, *Child Fever Guidance* |
| "What is the weather tomorrow?" | 0 chunks | 0 chunks (unchanged — correct) |

Both synonym failures recorded in `PROJECT_REPORT.md` §6.5 and §19.1 now resolve.

### 9.4 Environment-based configuration

Hard-coded values moved into `.env`, all optional with sensible defaults, all
documented in `.env.example`. **API keys have no defaults.**

| Variable | Default | Controls |
| --- | --- | --- |
| `LLM_PROVIDER` | `anthropic` | Generation provider |
| `ANTHROPIC_API_KEY` | *(none)* | Required for real answers |
| `ANTHROPIC_MODEL` | `claude-opus-5` | Model for both LLM stages |
| `ANTHROPIC_MAX_TOKENS` | `4096` | Per-call output bound |
| `ANTHROPIC_EFFORT` | *(unset)* | Optional reasoning-effort hint |
| `EMBEDDING_PROVIDER` | `local` | Embedding source |
| `EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Local embedding model |
| `SEMANTIC_MIN_SIMILARITY` | `0.25` | Cosine floor for a match |
| `RETRIEVAL_TOP_K` | `3` | Chunks retrieved per query |
| `LEXICAL_MIN_SCORE` | `0.04` | Jaccard floor for the fallback |
| `HEALTH_SEMANTIC_CONFIDENCE` | `0.3` | Semantic bar for the health gate (§9.7) |
| `MAX_CONVERSATION_EXCHANGES` | `6` | Exchanges kept per session |
| `PORT` | `3000` | Listen port |

Numeric variables are validated on load. An out-of-range or non-numeric value logs a
one-line warning and falls back to the default rather than crashing the server.

### 9.5 Provider abstraction

Two small modules keep vendor calls out of the RAG pipeline:

- `lib/llm.js` — exposes `generateText(prompt)` plus `llmReady()` / `llmProvider()` /
  `llmModel()`. `server.js` never imports the Anthropic SDK.
- `lib/embeddings.js` — exposes `embedTexts()` / `initEmbeddings()` /
  `embeddingsReady()` / `embeddingModel()`.
- `lib/config.js` — the validated numeric env reader.

Adding OpenAI back would mean writing an adapter and one branch in `generateText()`,
not touching retrieval, prompts, or the endpoints. This is deliberately not a plugin
framework — there is no registry and no dynamic loading.

**Unsupported `LLM_PROVIDER`:** logs a clear warning and runs in the existing degraded
mock mode rather than failing at startup, matching the missing-key behavior so a
config typo never takes the demo down. Same for an unsupported `EMBEDDING_PROVIDER`,
which disables semantic retrieval and leaves the lexical fallback.

### 9.6 Degraded citation leak fixed

Live testing found that when generation failed, `buildMockResponse()` attached the
first three corpus sources to *every* answer, so "What is the weather tomorrow?"
displayed medical citations. The helper that produced those stand-in sources is
deleted. Static responses now carry only citations that came from actual retrieval:

- Off-topic degraded response → `sources: []`.
- Health question whose retrieval succeeded before the failure → those retrieved
  sources, still subject to the normal health gate.
- Mock mode (no key) → `sources: []`, because no retrieval ran.
- `buildSourcesFromRetrieved([])` returns `[]` instead of substituting defaults.

### 9.7 Dyspnea gating fixed

`isLikelyHealthQuestion()` is keyword-based, and "dyspnea" is not a keyword — so even
once semantic retrieval found the right document, the citation gate suppressed the
sources. Rather than growing the keyword list, a confident semantic match now counts
as evidence on its own: if retrieval ran semantically and the top cosine score clears
`HEALTH_SEMANTIC_CONFIDENCE` (0.3), the question is treated as health-related.

Measured on the current corpus: "dyspnea" tops out at ~0.35 and clears the bar, while
off-topic queries fail to clear even the 0.25 retrieval threshold and so retrieve
nothing at all. Keyword matching and sticky conversation context are unchanged and
still apply first.

**Limitation:** this only helps when semantic retrieval is available. On the lexical
fallback path the gate is still keyword-only, so a clinical term with no keyword and
no embedding index gets no citations. The threshold is also tuned against one corpus
and one embedding model.

### 9.8 Verification performed

Executed and passing:

- **29 existing unit assertions** (tokenizer, stopwords, word-boundary health gate,
  sanitizer, HTML-to-text) — unchanged by this pass.
- **16 new assertions** covering local embeddings and the two fixes.
- **Local embeddings:** server starts with no OpenAI key and no Anthropic key; all
  **41 corpus chunks embedded**; semantic index reports ready in ~12 s. The whole run
  was performed with `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` set and
  succeeded, confirming no embedding API request occurs.
- **Dyspnea:** returns *Shortness of Breath* at rank 1; citations map to the retrieved
  documents; the keyword gate alone still returns false, so the semantic path is what
  supplies the evidence.
- **Off-topic:** "weather tomorrow", "sky blue", "world series", "buy computers" each
  retrieve 0 chunks and display no citations.
- **Semantic → lexical fallback:** with `SEMANTIC_MIN_SIMILARITY=0.99` forcing semantic
  to return nothing, "how do I treat a sore throat?" still returns 3 chunks with
  *Sore Throat Overview* first, while the off-topic query still returns 0.
- **Config validation:** `SEMANTIC_MIN_SIMILARITY=abc`, `RETRIEVAL_TOP_K=-4`,
  `LEXICAL_MIN_SCORE=9`, `MAX_CONVERSATION_EXCHANGES=0`,
  `ANTHROPIC_MAX_TOKENS=notanumber`, `ANTHROPIC_EFFORT=turbo`, `PORT=99999` each warned
  and fell back to the default; the server loaded normally.
- **Sessions:** two cookie jars received distinct `chat_sid` values; `/reset` on one
  session left the other working.
- **Endpoints:** `GET /` 200, `POST /ask` with no question 400, `/reset` returns `ok`.
- `node --check` clean on `server.js` and all three `lib/` modules.

### 9.9 Not tested live

**No Anthropic API call has been made.** `ANTHROPIC_API_KEY` is not set in the
environment or `.env`, so every verification above ran in mock mode. Unverified:

- That either LLM stage returns usable output from Claude.
- Structured JSON parsing against real Claude responses, and therefore how often the
  tier-2 and tier-3 parse paths fire.
- Safety behavior — refusals, diagnosis and dosage guardrails, emergency handling.
- Citation rendering end to end on a real generated answer.
- Whether `ANTHROPIC_MAX_TOKENS=4096` is comfortable once Claude's thinking tokens
  count against it.

The retrieval half of the pipeline *is* now verified against real embeddings; only
generation remains unexercised. The 13-scenario QA matrix in `PROJECT_REPORT.md` is
still unrun.

---

## 10. `.env` load-order fix and live Claude verification (2026-08-12)

**Regression.** ES module imports are evaluated in source order *before* the importing module's body runs. `lib/llm.js` and `lib/embeddings.js` read `process.env` while they initialize, so `dotenv.config()` called from the body of `server.js` executed too late for them to see it. Anything present only in `.env` — `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_MAX_TOKENS`, `ANTHROPIC_EFFORT`, `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` — was invisible, so the app silently ran in mock mode despite a valid key being configured. Config read inside `server.js` itself (thresholds, top-k, session size, port) was unaffected, which is why the defect only surfaced on the Anthropic path.

**Fix.** Replaced `import dotenv from "dotenv"` plus `dotenv.config()` with the standard dotenv ESM side-effect import, `import "dotenv/config"`, placed as the **first** import in `server.js` so it evaluates before the provider modules. A comment marks it order-sensitive. `server.js` only; no other file touched.

**Verification.** Started normally with `npm start` and **no manually exported key**; the shell was confirmed to contain zero `ANTHROPIC_*` variables. Results:

| Check | Result |
| --- | --- |
| Key read from `.env` without manual export | Yes — `Generation provider "anthropic" initialized`, no mock-mode warning |
| Model read from configuration | `claude-opus-5` (`ANTHROPIC_MODEL` unset in shell, populated only after dotenv loads) |
| Local embeddings | 41/41 chunks embedded |
| Live Anthropic smoke test | Passed — one `/ask` request, "What are common symptoms of the flu?" |
| Retrieval mode | `semantic`, 3 chunks |
| Both Claude stages | Completed (summarization, then answer) |
| Structured output | JSON parsed on the first tier |
| Citations | *CDC / Flu: Symptoms and When to Seek Care*, *CDC / Cold vs Flu Differences* — both from the retrieved set |
| `degraded` | `false` |
| API errors | None |

This supersedes §7 and §9.9 above, which recorded the live path as unverified. It was a single focused smoke test — not a model-quality or clinical-safety evaluation.

---

## 11. Files changed

| File | Change |
| --- | --- |
| `server.js` | Semantic index and cosine retrieval; semantic→lexical fallback; stopwords, score floor, title indexing; per-session state and reset; HTML sanitizer; plain-text history; `degraded` flag; `__dirname` static path; helper exports and guarded `listen`. **2026-08-11:** provider modules wired in, OpenAI removed, env-driven config, degraded citation fix, semantic health gate |
| `lib/llm.js` | **New.** Generation provider adapter (`generateText`) |
| `lib/embeddings.js` | **New.** Local embedding provider |
| `lib/config.js` | **New.** Validated numeric env reader |
| `public/script.js` | Follow-up chips with delegated handler; New-chat reset; safe citation link rendering |
| `public/style.css` | Follow-up chip and New-chat button styles |
| `public/index.html` | New-chat button |
| `package.json` | **2026-08-11:** `openai` removed; `@anthropic-ai/sdk` and `@huggingface/transformers` added; description and keywords corrected |
| `package-lock.json` | Regenerated to match |
| `.env.example` | **2026-08-11:** rewritten around the provider/retrieval/conversation/server variables in §9.4 |
| `server.js` | **2026-08-12:** `import "dotenv/config"` as the first import (load-order fix, §10) |
| `README.md` | **2026-08-12:** rewritten around the current architecture, with project-history attribution and verified results |
| `PROJECT_REPORT.md` | **2026-08-12:** architecture sections updated to the current system; project-evolution and authoritative verification sections added |
| `docs/SETUP.md` | Updated in the first pass only — **configuration section is stale** (still documents `OPENAI_*`) |
| `CHANGES_REPORT.md` | This document |
