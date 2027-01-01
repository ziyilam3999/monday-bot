import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";

import { embed, EMBEDDING_MODEL } from "../embeddings/embed";

export interface Chunk {
  id?: string;
  text: string;
  source: string;
  heading?: string;
  section?: string;
  /** What the source line says about the state of a Jira ticket. */
  ticketState?: string;
}

export interface SearchResult extends Chunk {
  id: string;
  score: number;
}

interface IndexFile {
  model: string;
  chunks: Array<Chunk & { id: string }>;
  vectors: number[][];
}

function autoId(chunk: Chunk): string {
  const hash = crypto.createHash("sha1");
  hash.update(chunk.source);
  hash.update("\n");
  hash.update(chunk.text);
  return hash.digest("hex").slice(0, 16);
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 0;
  return dot / denom;
}

export class VectorIndex {
  private chunks: Array<Chunk & { id: string }> = [];
  private vectors: number[][] = [];

  async add(chunks: Chunk[]): Promise<void> {
    for (const c of chunks) {
      if (!c || typeof c.text !== "string" || typeof c.source !== "string") {
        throw new TypeError("VectorIndex.add: each chunk must have text and source");
      }
      const id = c.id ?? autoId(c);
      if (this.chunks.some((existing) => existing.id === id)) {
        console.warn(`VectorIndex.add: skipping duplicate id "${id}" (source: ${c.source})`);
        continue;
      }
      const vec = await embed(c.text);
      this.chunks.push({ ...c, id });
      this.vectors.push(vec);
      // 3286 (decision rule R1): cooperative yield between passages. Each
      // embed is cheap and off-thread, but an await-chained embed loop never
      // reaches the timers phase, so every due timer in the process is starved
      // for the WHOLE sync — measured at fixture scale: handler wake stand-ins
      // fired 2 of ~35 expected wakes, loop-delay max 6.7s, while CPU sat at
      // 0.33 of 18 cores (the operator-visible "bot goes deaf" defect). One
      // setImmediate per passage restores on-time timer wake-ups at no
      // measurable throughput cost.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async search(query: string, k: number): Promise<SearchResult[]> {
    if (this.chunks.length === 0) return [];
    const qvec = await embed(query);
    const scored = this.chunks.map((c, i) => ({
      ...c,
      score: cosine(qvec, this.vectors[i]),
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(0, k));
  }

  async remove(id: string): Promise<void> {
    const idx = this.chunks.findIndex((c) => c.id === id);
    if (idx === -1) return;
    this.chunks.splice(idx, 1);
    this.vectors.splice(idx, 1);
  }

  async removeBySource(sourcePath: string): Promise<number> {
    if (typeof sourcePath !== "string" || sourcePath.length === 0) {
      throw new TypeError("VectorIndex.removeBySource: sourcePath must be a non-empty string");
    }
    let removed = 0;
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      if (this.chunks[i].source === sourcePath) {
        this.chunks.splice(i, 1);
        this.vectors.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Chunks currently indexed under `source`, in INDEX ORDER (insertion order —
   * for passage-chunked sources this is document order). Copies, so callers
   * cannot mutate the index. Used by #3299's exact-key pinning to lift a named
   * issue's first passages into the answer context ahead of vector hits.
   */
  getChunksBySource(sourcePath: string): Array<Chunk & { id: string }> {
    if (typeof sourcePath !== "string" || sourcePath.length === 0) {
      throw new TypeError(
        "VectorIndex.getChunksBySource: sourcePath must be a non-empty string",
      );
    }
    const out: Array<Chunk & { id: string }> = [];
    for (const c of this.chunks) {
      if (c.source === sourcePath) out.push({ ...c });
    }
    return out;
  }

  /**
   * Count chunks currently in the index that share the given `source` identifier.
   * Used by callers (e.g. Confluence sync) to verify dedup/replace semantics.
   */
  getChunkCountForSource(sourcePath: string): number {
    if (typeof sourcePath !== "string" || sourcePath.length === 0) {
      throw new TypeError(
        "VectorIndex.getChunkCountForSource: sourcePath must be a non-empty string",
      );
    }
    let n = 0;
    for (const c of this.chunks) {
      if (c.source === sourcePath) n++;
    }
    return n;
  }

  async save(dir: string): Promise<void> {
    fs.mkdirSync(dir, { recursive: true });
    const payload: IndexFile = {
      model: EMBEDDING_MODEL,
      chunks: this.chunks,
      vectors: this.vectors,
    };
    const target = path.join(dir, "index.json");
    fs.writeFileSync(target, JSON.stringify(payload), "utf-8");
  }

  async load(dir: string): Promise<void> {
    const target = path.join(dir, "index.json");
    const raw = fs.readFileSync(target, "utf-8");
    const parsed = JSON.parse(raw) as IndexFile;
    if (parsed.model && parsed.model !== EMBEDDING_MODEL) {
      throw new Error(
        `VectorIndex.load: index model "${parsed.model}" does not match loaded model "${EMBEDDING_MODEL}"`,
      );
    }
    const chunks = parsed.chunks ?? [];
    const vectors = parsed.vectors ?? [];
    if (chunks.length !== vectors.length) {
      throw new Error(
        `VectorIndex.load: corrupt index — chunks.length (${chunks.length}) !== vectors.length (${vectors.length})`,
      );
    }
    this.chunks = chunks;
    this.vectors = vectors;
  }

  size(): number {
    return this.chunks.length;
  }
}
