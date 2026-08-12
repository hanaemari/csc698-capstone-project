# AI Medical Support Chatbot

A web chatbot that answers general health questions in plain language, grounded in a curated corpus of
public medical reference material (CDC, NHS, NIH, Mayo Clinic, MedlinePlus). Every answer cites the
documents it was built from, carries a disclaimer, and is explicitly non-diagnostic.

Retrieval runs locally with sentence embeddings — no embedding API — and generation uses Anthropic Claude.

<!-- Screenshot: no current UI screenshot is committed to this repository yet.
     If one is added later, place it here — ideally showing a health question,
     the generated answer, the citations block, and the follow-up chips. -->

---

## Project Background

This repository began as a **CSC 698 group capstone project**, built collaboratively by a three-person
team. The original project delivered the working product: the chat frontend, the Express backend, the
curated corpus with lexical retrieval, LLM integration, the citation system, and the QA pass. In that
phase Hana Emari worked primarily on **Frontend / QA**.

After the capstone concluded, this fork continued as **independently developed work** by Hana Emari.
That later work is where the semantic retrieval, provider architecture, session model, and
safety/reliability changes come from — it was not part of the original group project.

| Phase | Development |
| --- | --- |
| **Original CSC 698 Capstone** | Team-developed medical-support chatbot: frontend, Express backend, corpus retrieval, LLM integration, citations, and QA |
| **Continued Development** (this fork) | Semantic retrieval, local embeddings, lexical fallback improvements, session isolation, Claude integration, provider/config abstraction, sanitization, citation fixes, follow-up UI, and expanded testing |

See [Original Team](#original-team) for credits, and `PROJECT_REPORT.md` for the detailed technical
report.

---

## Current Architecture

```mermaid
flowchart TD
    U[User] --> ASK["Express POST /ask"]
    ASK --> SESS["Session context<br/>cookie -> last 6 exchanges"]
    SESS --> QEMB["Local query embedding<br/>Xenova/all-MiniLM-L6-v2, 384-dim"]
    QEMB --> SEM{"Cosine similarity<br/>>= SEMANTIC_MIN_SIMILARITY?"}
    SEM -->|matches| CTX["Top-k retrieved chunks"]
    SEM -->|no matches| LEX["Lexical Jaccard fallback"]
    LEX --> CTX
    IDX[("41-document medical corpus<br/>embedded once at startup<br/>in memory, no vector DB")] -.-> SEM
    IDX -.-> LEX
    CTX --> S1["Claude call 1<br/>summarize retrieved context"]
    S1 --> S2["Claude call 2<br/>conversational answer as JSON"]
    S2 --> PARSE["Defensive JSON parsing<br/>+ HTML sanitization"]
    PARSE --> OUT["Answer + citations + follow-ups"]
    OUT --> FE[Frontend]
    OUT -.-> SESS
```

Key properties:

- **41-document medical corpus** (`data/medical_corpus.json`) — NHS 24, CDC 7, MedlinePlus 4,
  Mayo Clinic 4, NIH 2.
- **Local embeddings** via `Xenova/all-MiniLM-L6-v2`, loaded in-process. Weights download once to the
  local cache; after that retrieval works offline and makes no per-query network call.
- **Anthropic Claude** for both generation stages.
- **Per-session conversation history**, keyed by an HTTP-only cookie and held in memory with TTL
  eviction.
- **No vector database** — 41 embeddings live in a plain array scanned linearly.

---

## Tech Stack

| Area | Technology |
| --- | --- |
| Backend | Node.js, Express 5 |
| Frontend | Vanilla HTML/CSS/JavaScript (no framework, no build step) |
| LLM | Anthropic Claude (`@anthropic-ai/sdk`) |
| Embeddings | `Xenova/all-MiniLM-L6-v2` via `@huggingface/transformers` |
| Retrieval | Cosine similarity, with a lexical Jaccard fallback |
| Corpus | 41 curated CDC / NHS / NIH / Mayo Clinic / MedlinePlus documents |
| State | In-memory per-session conversation history |
| Configuration | dotenv / `.env` |

Embeddings run **locally** — no embedding API key and no embedding request per query. Only generation
calls an external API.

---

## RAG Flow

1. `POST /ask` resolves the caller's session from its cookie and appends the question to that
   session's history.
2. The question is embedded locally with MiniLM.
3. Corpus chunks are scored by cosine similarity against the startup-built index; those at or above
   `SEMANTIC_MIN_SIMILARITY` are ranked and the top `RETRIEVAL_TOP_K` kept.
4. If semantic retrieval is unavailable or returns nothing, the lexical Jaccard retriever runs instead
   (stopword-filtered, title-indexed, with a minimum score). Scores are never blended.
5. **Claude call 1** condenses the retrieved passages into a short neutral brief, keeping raw source
   text out of the answer prompt.
6. **Claude call 2** receives the safety rules, the recent conversation, the brief, and the question,
   and returns JSON with an HTML answer plus up to two follow-up questions.
7. The reply is parsed defensively (three tiers), the HTML is sanitized server-side against a
   formatting-tag allowlist, and the disclaimer is attached.
8. Citations are shown only when the question is treated as health-related **and** retrieval actually
   matched. The plain-text answer goes back into session history.

---

## Key Improvements After the Original Capstone

These were added during continued development of this fork, not in the original group project.

| Area | Improvement |
| --- | --- |
| Retrieval | Lexical-only → semantic embedding retrieval |
| Embeddings | Local 384-dimensional MiniLM, no embedding API |
| Ranking | Cosine similarity with top-k selection |
| Robustness | Semantic → lexical fallback when semantic returns nothing |
| Lexical path | Stopword list, minimum score floor, title indexing |
| Gating | Semantic health gating so clinical terms like *dyspnea* get citations |
| Sessions | Per-session conversation isolation (was one shared history) |
| Sessions | `/reset` scoped to the calling session |
| Generation | Anthropic Claude integration |
| Structure | Small provider abstraction (`lib/llm.js`, `lib/embeddings.js`) |
| Config | Environment-driven configuration with validation |
| Safety | Server-side HTML sanitization of model output |
| Reliability | `degraded` flag on static/fallback responses |
| Correctness | Degraded-path citation leak fixed |
| Frontend | Clickable follow-up suggestion chips |
| Correctness | `.env` ESM load-order fix |

---

## Verified Results

Development verification results actually observed while building this fork. These are **not** a formal
benchmark — no precision/recall, latency, or safety scoring was measured.

| Test | Result |
| --- | --- |
| Corpus embedding | 41/41 chunks embedded locally |
| `dyspnea` retrieval | *Shortness of Breath* ranked #1 (~0.35 cosine observed during testing) |
| `pharyngitis` retrieval | *Sore Throat Overview* and *Strep Throat Basics* retrieved |
| Off-topic retrieval | weather / sky / world-series / computers queries returned no medical citations |
| Semantic fallback | forcing a high threshold fell back to lexical retrieval as intended |
| Session isolation | separate cookie sessions maintained separate histories |
| Session reset | resetting one session did not clear another |
| Local assertions | 29 existing + 16 new assertions passed |
| Live Claude smoke test | passed |
| Live retrieval mode | semantic |
| Live generation | both Claude stages completed |
| Structured output | JSON parsed on the first tier |
| Live citations | correct retrieved CDC sources returned |
| Degraded state | `false` on the successful live test |

The live check was a single focused smoke test, not a model-quality or clinical-safety evaluation.

---

## Configuration / Quick Start

Requires Node.js 18 or newer (developed on v22).

```bash
git clone https://github.com/zoebowe/csc698-capstone-project.git
cd csc698-capstone-project
npm install
cp .env.example .env     # then add your Anthropic API key
npm start                # http://localhost:3000
```

`.env.example` is the source of truth for configuration. Minimal `.env`:

```env
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-opus-5

EMBEDDING_PROVIDER=local
EMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2

SEMANTIC_MIN_SIMILARITY=0.25
RETRIEVAL_TOP_K=3
LEXICAL_MIN_SCORE=0.04
HEALTH_SEMANTIC_CONFIDENCE=0.3

MAX_CONVERSATION_EXCHANGES=6
PORT=3000
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `LLM_PROVIDER` | `anthropic` | Generation provider. An unsupported value logs a warning and runs in degraded mock mode |
| `ANTHROPIC_API_KEY` | *(none)* | Required for real answers. Without it the server runs and returns static templates with `degraded: true` |
| `ANTHROPIC_MODEL` | `claude-opus-5` | Model for both generation stages |
| `ANTHROPIC_MAX_TOKENS` | `4096` | Per-call output bound (covers thinking plus visible answer) |
| `ANTHROPIC_EFFORT` | *(unset)* | Optional reasoning-effort hint; only sent when set |
| `EMBEDDING_PROVIDER` | `local` | Embedding source |
| `EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Local embedding model |
| `SEMANTIC_MIN_SIMILARITY` | `0.25` | Cosine floor for a corpus match |
| `RETRIEVAL_TOP_K` | `3` | Chunks retrieved per query |
| `LEXICAL_MIN_SCORE` | `0.04` | Jaccard floor for the fallback retriever |
| `HEALTH_SEMANTIC_CONFIDENCE` | `0.3` | Semantic bar for treating a question as health-related |
| `MAX_CONVERSATION_EXCHANGES` | `6` | Exchanges kept per session |
| `PORT` | `3000` | Listen port |

Invalid numeric values log a warning and fall back to the default rather than crashing. API keys have
no defaults, and `.env` is gitignored — never commit a real key.

The first run downloads the embedding model (~25 MB) into the local cache; later runs work offline.

> **Note:** [`docs/SETUP.md`](docs/SETUP.md) has additional install and QA notes, but its configuration
> section predates the move to Claude and local embeddings and still refers to `OPENAI_*` variables.
> Use `.env.example` and the table above as the source of truth until that guide is updated.

---

## API

### `POST /ask`

```json
{ "question": "What are common symptoms of the flu?" }
```

```json
{
  "answer": "<p>Sanitized HTML…</p>",
  "sources": [
    { "name": "CDC", "title": "Flu: Symptoms and When to Seek Care", "url": "https://www.cdc.gov/…" }
  ],
  "disclaimer": "This chatbot provides general health information…",
  "followUps": ["How can I tell the flu apart from COVID-19?"],
  "degraded": false
}
```

- `answer` — sanitized HTML; only formatting tags survive and all attributes are stripped.
- `sources` — may be empty for non-health questions or when nothing was retrieved.
- `degraded` — `true` when the answer is a static template (missing key, upstream error, unparseable
  reply). The status code is still `200`.
- `400` if `question` is missing or not a string.

### `POST /reset`

No body. Clears the calling session's history only, identified by the `chat_sid` cookie.

---

## Project Structure

```
csc698-capstone-project/
├─ server.js                  # Express app, RAG pipeline, sessions, /ask + /reset
├─ lib/
│  ├─ llm.js                  # generation provider adapter (Anthropic)
│  ├─ embeddings.js           # local embedding provider
│  └─ config.js               # validated numeric env reader
├─ data/medical_corpus.json   # 41 curated reference documents
├─ public/
│  ├─ index.html              # chat UI
│  ├─ script.js               # fetch /ask, render answers, sources, follow-up chips
│  └─ style.css
├─ docs/SETUP.md              # setup, run, and QA guide
├─ PROJECT_REPORT.md          # detailed technical report
├─ CHANGES_REPORT.md          # continued-development changelog
├─ .env.example               # configuration reference
└─ package.json
```

---

## Original Team

The original CSC 698 capstone project and its role split:

- **Zoe Elias** — PM / Docs / Flex
- **Jason Anousaya** — Backend / AI
- **Hana Emari** — Frontend / QA

### Continued Development

After the capstone concluded, **Hana Emari** continued developing this fork independently. That work
covers the RAG and retrieval changes (semantic embeddings, cosine ranking, lexical fallback and its
fixes, health gating), backend and session architecture (per-session history, scoped reset,
environment-driven configuration), LLM and provider integration (Anthropic Claude, the provider
abstraction, local embeddings), safety and output handling (HTML sanitization, citation gating fixes,
degraded-response handling), frontend improvements (follow-up chips, safe citation rendering), and the
verification described above.

The original frontend, Express foundation, curated corpus, prompt structure, and citation concept
remain the team's work.

---

## Current Limitations

- The curated corpus is still small — 41 short documents, and NHS-weighted (24 of 41).
- Chunking is effectively 1:1: no current document exceeds the 800-character threshold, so the
  chunker and its overlap have not been exercised on data that actually splits.
- Conversation history is in-memory, so it is lost on restart and does not span instances.
- No vector database; retrieval is a linear scan (fine at this corpus size).
- Retrieval thresholds have not been through a formal labeled evaluation — no precision/recall numbers.
- Testing so far is development verification, not a committed comprehensive automated test suite.
- Medical safety behavior is prompt-enforced and spot-checked; it should **not** be represented as
  clinically validated.
- No authentication or rate limiting, and CORS is open.

---

## Disclaimer

This project is coursework and a personal learning project. It provides general health information
only and is **not** a substitute for professional medical advice, diagnosis, or treatment. It does not
diagnose. Call emergency services for urgent or life-threatening situations.
