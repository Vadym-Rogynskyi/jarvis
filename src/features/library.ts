import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId, sha256 } from "@/lib/ids";
import { nowIso, type Ctx } from "@/server/context";
import { logActivity } from "./core";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const KIND_BY_EXT: Record<string, "pdf" | "markdown" | "text" | "csv"> = { pdf: "pdf", md: "markdown", markdown: "markdown", txt: "text", csv: "csv" };
const ALLOWED_MIME: Record<string, string[]> = {
  pdf: ["application/pdf"],
  markdown: ["text/markdown", "text/x-markdown", "text/plain", "application/octet-stream", ""],
  text: ["text/plain", "application/octet-stream", ""],
  csv: ["text/csv", "application/vnd.ms-excel", "text/plain", "application/octet-stream", ""],
};

export interface DocumentRow {
  id: string;
  filename: string;
  mime: string;
  kind: "pdf" | "markdown" | "text" | "csv";
  size_bytes: number;
  status: "processing" | "ready" | "empty" | "failed";
  status_detail: string | null;
  tags: string[];
  columns: string[] | null;
  page_count: number | null;
  created_at: string;
  chunk_count?: number;
}
export interface ChunkRow {
  id: string;
  document_id: string;
  ordinal: number;
  ref_label: string;
  page: number | null;
  section: string | null;
  row_start: number | null;
  row_end: number | null;
  text: string;
}
interface NewChunk {
  ref: string;
  text: string;
  page?: number;
  section?: string;
  rowStart?: number;
  rowEnd?: number;
}

export function validateUpload(filename: string, mime: string, size: number) {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  const kind = KIND_BY_EXT[ext];
  if (!kind) return { ok: false as const, error: `Unsupported file type “.${ext}”. Upload PDF (with selectable text), Markdown, plain text or CSV.` };
  if (size <= 0) return { ok: false as const, error: "The file is empty." };
  if (size > MAX_UPLOAD_BYTES) return { ok: false as const, error: `File is ${(size / 1048576).toFixed(1)} MB; the limit is 10 MB.` };
  if (!ALLOWED_MIME[kind].includes(mime)) return { ok: false as const, error: `File content type “${mime}” doesn't match a .${ext} file.` };
  return { ok: true as const, kind };
}

// ---------------- Extraction ----------------
export async function extractPdf(buf: Uint8Array): Promise<{ pages: string[] }> {
  if (!(buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46)) throw new Error("Not a PDF file (missing %PDF header).");
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(buf);
  const { text } = await extractText(pdf, { mergePages: false });
  return { pages: (text as string[]).map((t) => t.replace(/\s+\n/g, "\n").trim()) };
}

export function chunkMarkdown(md: string): NewChunk[] {
  const out: NewChunk[] = [];
  let section = "Introduction";
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) for (const piece of splitLong(text)) out.push({ ref: `§ ${section}`, section, text: piece });
    buf = [];
  };
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      flush();
      section = h[1].trim();
      buf.push(line);
    } else buf.push(line);
  }
  flush();
  return out;
}

export function chunkText(txt: string): NewChunk[] {
  const lines = txt.split(/\r?\n/);
  const out: NewChunk[] = [];
  let start = 0;
  let acc: string[] = [];
  let size = 0;
  lines.forEach((l, i) => {
    acc.push(l);
    size += l.length;
    if (size > 900 || i === lines.length - 1) {
      const text = acc.join("\n").trim();
      if (text) out.push({ ref: `Lines ${start + 1}–${i + 1}`, text });
      acc = [];
      size = 0;
      start = i + 1;
    }
  });
  return out;
}

function splitLong(text: string, max = 1400): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    if ((cur + "\n\n" + para).length > max && cur) {
      parts.push(cur.trim());
      cur = para;
    } else cur = cur ? `${cur}\n\n${para}` : para;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export function parseCsv(src: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = "";
  let q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') {
        f += '"';
        i++;
      } else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(f);
      f = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(f);
      rows.push(row);
      row = [];
      f = "";
    } else f += c;
  }
  if (f || row.length) {
    row.push(f);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export interface CsvQuality {
  columns: string[];
  rowCount: number;
  duplicateRows: number[];
  missing: { row: number; column: string }[];
  currencyColumns: string[];
  percentColumns: string[];
}
export function csvQuality(rows: string[][]): CsvQuality {
  const [header, ...body] = rows;
  const seen = new Map<string, number>();
  const dup: number[] = [];
  const missing: CsvQuality["missing"] = [];
  body.forEach((r, i) => {
    const k = r.map((c) => c.trim().toLowerCase()).join("|");
    if (seen.has(k)) dup.push(i + 2);
    else seen.set(k, i + 2);
    header.forEach((h, j) => {
      if (!(r[j] ?? "").trim()) missing.push({ row: i + 2, column: h });
    });
  });
  const colVals = (j: number) => body.map((r) => (r[j] ?? "").trim()).filter(Boolean);
  return {
    columns: header,
    rowCount: body.length,
    duplicateRows: dup,
    missing,
    currencyColumns: header.filter((_, j) => colVals(j).length > 0 && colVals(j).every((v) => /^-?\$/.test(v))),
    percentColumns: header.filter((_, j) => colVals(j).length > 0 && colVals(j).every((v) => /%$/.test(v))),
  };
}

export function chunkCsv(rows: string[][]): NewChunk[] {
  const [header, ...body] = rows;
  const out: NewChunk[] = [];
  for (let i = 0; i < body.length; i += 15) {
    const slice = body.slice(i, i + 15);
    const text = slice.map((r, k) => `Row ${i + k + 2}: ${header.map((h, j) => `${h}=${r[j] ?? ""}`).join("; ")}`).join("\n");
    out.push({ ref: `Rows ${i + 2}–${i + 1 + slice.length}`, rowStart: i + 2, rowEnd: i + 1 + slice.length, text });
  }
  return out;
}

// ---------------- Ingest ----------------
export async function ingestDocument(ctx: Ctx, file: { filename: string; mime: string; bytes: Uint8Array; tags?: string[] }) {
  const v = validateUpload(file.filename, file.mime, file.bytes.byteLength);
  if (!v.ok) return { ok: false as const, error: v.error, stages: ["Checked file type and size"] };
  const hash = sha256(Buffer.from(file.bytes));
  const dupe = one<{ id: string }>(ctx.db, "SELECT id FROM documents WHERE user_id = ? AND sha256 = ?", ctx.userId, hash);
  if (dupe) return { ok: false as const, error: "You already uploaded this exact file.", existingId: dupe.id, stages: ["Checked file type and size", "Found identical file"] };
  const stages = ["Checked file type and size"];
  const id = newId("doc");
  run(ctx.db, "INSERT INTO documents (id, user_id, filename, mime, kind, size_bytes, sha256, status, tags, created_at) VALUES (?,?,?,?,?,?,?, 'processing', ?, ?)",
    id, ctx.userId, file.filename.slice(0, 200), file.mime, v.kind, file.bytes.byteLength, hash, JSON.stringify(file.tags ?? []), nowIso(ctx));
  try {
    let chunks: NewChunk[] = [];
    let pageCount: number | null = null;
    let columns: string[] | null = null;
    let detail: string | null = null;
    if (v.kind === "pdf") {
      const { pages } = await extractPdf(file.bytes);
      pageCount = pages.length;
      stages.push(`Extracted text from ${pages.length} page${pages.length === 1 ? "" : "s"}`);
      pages.forEach((t, i) => {
        if (t.trim()) for (const piece of splitLong(t)) chunks.push({ ref: `Page ${i + 1}`, page: i + 1, text: piece });
      });
      const empty = pages.filter((p) => !p.trim()).length;
      if (empty && chunks.length) detail = `${empty} of ${pages.length} pages had no selectable text (likely scanned images) and were skipped.`;
    } else {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(file.bytes);
      if (text.includes("\u0000")) throw new Error("File appears to be binary, not text.");
      if (v.kind === "markdown") chunks = chunkMarkdown(text);
      else if (v.kind === "text") chunks = chunkText(text);
      else {
        const rows = parseCsv(text);
        if (rows.length < 2) throw new Error("CSV needs a header row and at least one data row.");
        const q = csvQuality(rows);
        columns = q.columns;
        detail = JSON.stringify(q);
        chunks = chunkCsv(rows);
        stages.push(`Parsed ${q.rowCount} rows × ${q.columns.length} columns`);
      }
      stages.push("Read text");
    }
    if (!chunks.length) {
      run(ctx.db, "UPDATE documents SET status = 'empty', status_detail = ?, page_count = ? WHERE id = ?", v.kind === "pdf" ? "No selectable text found. This looks like a scanned image; run OCR and upload the text version." : "The file has no readable text.", pageCount, id);
      stages.push("No readable text");
      return { ok: true as const, document: getDocument(ctx, id)!, stages };
    }
    tx(ctx.db, () => {
      chunks.forEach((c, i) => {
        const cid = newId("chk");
        run(ctx.db, "INSERT INTO document_chunks (id, document_id, user_id, ordinal, ref_label, page, section, row_start, row_end, text) VALUES (?,?,?,?,?,?,?,?,?,?)", cid, id, ctx.userId, i, c.ref, c.page, c.section, c.rowStart, c.rowEnd, c.text);
        run(ctx.db, "INSERT INTO chunk_fts (chunk_id, user_id, text) VALUES (?, ?, ?)", cid, ctx.userId, `${file.filename} ${c.section ?? ""} ${c.text}`);
      });
      run(ctx.db, "UPDATE documents SET status = 'ready', status_detail = ?, page_count = ?, columns = ? WHERE id = ?", detail, pageCount, columns ? JSON.stringify(columns) : null, id);
    });
    stages.push(`Indexed ${chunks.length} passage${chunks.length === 1 ? "" : "s"}`);
    logActivity(ctx, { kind: "library", summary: `Added “${file.filename}” (${chunks.length} passages)`, status: "completed", refKind: "document", refId: id });
    return { ok: true as const, document: getDocument(ctx, id)!, stages };
  } catch (e) {
    run(ctx.db, "UPDATE documents SET status = 'failed', status_detail = ? WHERE id = ?", (e as Error).message, id);
    stages.push(`Failed: ${(e as Error).message}`);
    return { ok: false as const, error: (e as Error).message, document: getDocument(ctx, id), stages };
  }
}

const hydrateDoc = (r: Record<string, unknown>): DocumentRow => ({ ...(r as unknown as DocumentRow), tags: parseJson(r.tags, []), columns: parseJson(r.columns, null), chunk_count: r.chunk_count === undefined ? undefined : Number(r.chunk_count) });
export function getDocument(ctx: Ctx, id: string) {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT d.*, (SELECT COUNT(*) FROM document_chunks c WHERE c.document_id = d.id) AS chunk_count FROM documents d WHERE d.id = ? AND d.user_id = ?", id, ctx.userId);
  return r ? hydrateDoc(r) : undefined;
}
export function listDocuments(ctx: Ctx, opts: { tag?: string; q?: string } = {}) {
  let rows = all<Record<string, unknown>>(ctx.db, "SELECT d.*, (SELECT COUNT(*) FROM document_chunks c WHERE c.document_id = d.id) AS chunk_count FROM documents d WHERE d.user_id = ? ORDER BY created_at DESC", ctx.userId).map(hydrateDoc);
  if (opts.tag) rows = rows.filter((d) => d.tags.includes(opts.tag!));
  if (opts.q) rows = rows.filter((d) => d.filename.toLowerCase().includes(opts.q!.toLowerCase()));
  return rows;
}
export function setTags(ctx: Ctx, id: string, tags: string[]) {
  run(ctx.db, "UPDATE documents SET tags = ? WHERE id = ? AND user_id = ?", JSON.stringify(tags.map((t) => t.trim()).filter(Boolean).slice(0, 12)), id, ctx.userId);
}
export function getChunks(ctx: Ctx, documentId: string) {
  return all<ChunkRow>(ctx.db, "SELECT * FROM document_chunks WHERE document_id = ? AND user_id = ? ORDER BY ordinal", documentId, ctx.userId);
}
export function getPassage(ctx: Ctx, chunkId: string) {
  const c = one<ChunkRow & { filename: string }>(ctx.db, "SELECT c.*, d.filename FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ? AND c.user_id = ?", chunkId, ctx.userId);
  return c;
}

export interface SearchHit {
  chunkId: string;
  documentId: string;
  filename: string;
  ref: string;
  text: string;
  score: number;
}

/** Keyword search over the owner's passages (FTS5 BM25), cached per query until a document changes. */
export function searchLibrary(ctx: Ctx, query: string, limit = 5): SearchHit[] {
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const stop = new Set(["what", "does", "this", "that", "with", "from", "have", "about", "into", "make", "those", "these", "they", "which", "when", "where", "the", "and", "for", "are", "how", "require", "requires"]);
  const useful = [...new Set(terms.filter((t) => !stop.has(t)))].slice(0, 12);
  if (!useful.length) return [];
  const qh = sha256(`${useful.join(" ")}|${limit}`);
  const cached = one<{ result: string }>(ctx.db, "SELECT result FROM retrieval_cache WHERE user_id = ? AND query_hash = ?", ctx.userId, qh);
  if (cached) return JSON.parse(cached.result);
  const match = useful.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
  const rows = all<{ chunk_id: string; s: number }>(ctx.db, "SELECT chunk_id, bm25(chunk_fts) AS s FROM chunk_fts WHERE chunk_fts MATCH ? AND user_id = ? ORDER BY s LIMIT ?", match, ctx.userId, limit);
  const hits: SearchHit[] = [];
  for (const r of rows) {
    const c = getPassage(ctx, r.chunk_id);
    if (c) hits.push({ chunkId: c.id, documentId: c.document_id, filename: c.filename, ref: c.ref_label, text: c.text, score: -r.s });
  }
  run(ctx.db, "INSERT OR REPLACE INTO retrieval_cache (user_id, query_hash, document_ids, result, created_at) VALUES (?,?,?,?,?)", ctx.userId, qh, JSON.stringify([...new Set(hits.map((h) => h.documentId))]), JSON.stringify(hits), nowIso(ctx));
  return hits;
}

/** Deletes the file, its passages, its index rows and every cached retrieval that used it. */
export function deleteDocument(ctx: Ctx, id: string) {
  const d = getDocument(ctx, id);
  if (!d) throw new Error("Document not found");
  tx(ctx.db, () => {
    const chunkIds = all<{ id: string }>(ctx.db, "SELECT id FROM document_chunks WHERE document_id = ? AND user_id = ?", id, ctx.userId).map((r) => r.id);
    for (const c of chunkIds) run(ctx.db, "DELETE FROM chunk_fts WHERE chunk_id = ?", c);
    run(ctx.db, "DELETE FROM documents WHERE id = ? AND user_id = ?", id, ctx.userId);
    // Any cached result could reference it; clear entries that mention the id, then all (cheap, safe).
    run(ctx.db, "DELETE FROM retrieval_cache WHERE user_id = ? AND document_ids LIKE ?", ctx.userId, `%${id}%`);
  });
  logActivity(ctx, { kind: "library", summary: `Deleted “${d.filename}” and its ${d.chunk_count ?? 0} indexed passages`, status: "completed" });
  return { deletedPassages: d.chunk_count ?? 0 };
}

export function exportDocument(ctx: Ctx, id: string) {
  const d = getDocument(ctx, id);
  if (!d) throw new Error("Document not found");
  return { document: d, passages: getChunks(ctx, id).map((c) => ({ ref: c.ref_label, text: c.text })) };
}
