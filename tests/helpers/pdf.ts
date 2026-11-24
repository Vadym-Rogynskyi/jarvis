/** Builds a tiny valid PDF. Pages with text use Helvetica; `null` pages have no text (like a scan). */
export function makePdf(pages: (string | null)[]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => (objs.push(s), objs.length);
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids: number[] = [];
  const pagesIdx = objs.length + 1 + pages.length * 2; // placeholder computed below
  void pagesIdx;
  const pageObjs: { content: number; page: number }[] = [];
  for (const text of pages) {
    const lines = (text ?? "").split("\n");
    const stream = text ? `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, "")}) Tj T*`).join(" ")} ET` : "q 0 0 0 rg 72 72 100 100 re f Q";
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    pageObjs.push({ content, page: 0 });
  }
  const pagesNum = objs.length + pages.length + 1;
  for (const p of pageObjs) {
    p.page = add(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${p.content} 0 R >>`);
    kids.push(p.page);
  }
  add(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
