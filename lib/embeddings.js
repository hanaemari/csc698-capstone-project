// ---------------------------------------------------------
// Local embeddings for semantic retrieval
//   Runs entirely in-process via transformers.js — no API
//   key, no network call per query, no vector database.
//   Swapping in another embedder means adding a branch here,
//   not touching the retrieval pipeline in server.js.
// ---------------------------------------------------------

import { pipeline } from "@huggingface/transformers";

const PROVIDER = (process.env.EMBEDDING_PROVIDER || "local").trim().toLowerCase();
const MODEL = process.env.EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";

// Small batches keep peak memory low; the corpus is only 41 chunks.
const BATCH_SIZE = 16;

let extractor = null;
let ready = false;

export function embeddingProvider() {
  return PROVIDER;
}

export function embeddingModel() {
  return MODEL;
}

export function embeddingsReady() {
  return ready;
}

// Loads the model once. The first run downloads quantized weights (~25 MB) into
// the local Hugging Face cache; later runs work offline.
export async function initEmbeddings() {
  if (PROVIDER !== "local") {
    console.warn(
      `Unsupported EMBEDDING_PROVIDER "${PROVIDER}" — only "local" is supported. Semantic retrieval disabled.`
    );
    return false;
  }

  try {
    extractor = await pipeline("feature-extraction", MODEL, { dtype: "q8" });
    ready = true;
    return true;
  } catch (err) {
    extractor = null;
    ready = false;
    console.warn(
      `Could not load local embedding model "${MODEL}":`,
      err.message
    );
    return false;
  }
}

// Mean pooling plus L2 normalization produces sentence embeddings that are
// directly comparable by cosine similarity.
export async function embedTexts(texts) {
  if (!ready) throw new Error("Local embedder is not initialized.");

  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const output = await extractor(batch, { pooling: "mean", normalize: true });
    vectors.push(...output.tolist());
  }
  return vectors;
}
