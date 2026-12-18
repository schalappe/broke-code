/**
 * @module pdfFixture
 * Test-only PDFs, built at test time so no binary file is committed: `pdfBytes` writes a small valid PDF of text pages
 * by hand (Helvetica, one text line per entry), and `lockedPdf` encrypts one with a password through macOS PDFKit.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A PDF with one page per entry of `pages`, each page showing its lines top-down; a page with no line has no text.
 * Lines hold printable ASCII only, with no `(`, `)`, or `\`.
 */
export function pdfBytes(pages: readonly (readonly string[])[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [index, lines] of pages.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
    );
    const shown = lines.map((line) => `(${line}) Tj T*`).join(" ");
    const stream = lines.length === 0 ? "" : `BT /F1 12 Tf 14 TL 72 720 Td ${shown} ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** `pdf` encrypted by PDFKit with a user password, so it opens only with it. Throws when `osascript` fails. */
export function lockedPdf(pdf: Buffer): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "broke-code-pdf-"));
  try {
    const plain = join(dir, "plain.pdf");
    const locked = join(dir, "locked.pdf");
    writeFileSync(plain, pdf);
    const script = [
      'ObjC.import("PDFKit");',
      "function run(argv) {",
      "  const doc = $.PDFDocument.alloc.initWithData($.NSData.dataWithContentsOfFile(argv[0]));",
      "  const options = $.NSMutableDictionary.alloc.init;",
      '  options.setObjectForKey($("user"), $("kCGPDFContextUserPassword"));',
      '  options.setObjectForKey($("owner"), $("kCGPDFContextOwnerPassword"));',
      '  if (!doc.writeToFileWithOptions(argv[1], options)) throw new Error("write failed");',
      "}",
    ].join("\n");
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, plain, locked]);
    return readFileSync(locked);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
