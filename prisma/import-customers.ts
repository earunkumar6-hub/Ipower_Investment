// One-off: imports customers (and their mobile numbers) from an Excel file. Customers only – no policies, bills or money.
//   pnpm tsx prisma/import-customers.ts template [file.xlsx]      writes the blank Excel template
//   pnpm tsx prisma/import-customers.ts <file.xlsx>               DRY RUN: checks every row, writes nothing, prints a report
//   pnpm tsx prisma/import-customers.ts <file.xlsx> --apply       saves the good rows (all in one transaction)
//   add --consent-taken to mark "customer consent taken" on rows that have an Aadhaar / PAN (only if consent was taken on paper)
// The sheet's Id / No columns are ignored: the app makes its own ID (CIF) and numbers. A customer that already exists
// (same name and same first mobile) is skipped, so the same file can be run again safely. Reads DATABASE_URL from .env.
import ExcelJS from "exceljs";
import { db, prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { dmyToIso } from "@/lib/dates";
import { identityData, isValidAadhaar, PAN_RE } from "@/lib/identity";

const COLUMNS = [
  "Id", "No", "Name", "Mobile", "Other mobiles", "WhatsApp number", "Email", "Address", "Aadhaar", "PAN", "Assigned staff", "Added on",
] as const;
const HELP: Record<string, string> = {
  Id: "Ignored – the app makes its own customer ID",
  No: "Ignored – the app makes its own numbers",
  Name: "Required",
  Mobile: "Required, 10 digits (main number)",
  "Other mobiles": "Optional, comma-separated",
  "WhatsApp number": "Optional, must be one of the mobiles",
  Email: "Optional",
  Address: "Optional",
  Aadhaar: "Optional, 12 digits, starts 2-9, valid check digit",
  PAN: "Optional, like ABCDE1234F",
  "Assigned staff": "Required: a username from Settings > Users",
  "Added on": "Optional, dd/mm/yyyy (blank = import date)",
};

const text = (v: ExcelJS.CellValue): string => {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if ("text" in v) return String(v.text).trim(); // hyperlink
    if ("richText" in v) return v.richText.map((r) => r.text).join("").trim();
    if ("result" in v) return String(v.result ?? "").trim(); // formula
  }
  return String(v).trim();
};
/** 98400 12000 / +91 98400-12000 / 098400 12000 → 9840012000 */
const mobile = (s: string) => s.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
const MOBILE_RE = /^[6-9]\d{9}$/;

async function writeTemplate(file: string) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Customers");
  ws.columns = COLUMNS.map((c) => ({ header: c, key: c, width: c === "Address" ? 40 : c === "Name" ? 28 : 18 }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE9C9" } };
  ws.getRow(2).values = COLUMNS.map((c) => HELP[c]);
  ws.getRow(2).font = { italic: true, color: { argb: "FF888888" } };
  ws.views = [{ state: "frozen", ySplit: 2 }];
  for (const c of ["Mobile", "Other mobiles", "WhatsApp number", "Aadhaar", "PAN", "Added on"]) ws.getColumn(c).numFmt = "@"; // keep as text
  const info = wb.addWorksheet("Instructions");
  info.getColumn(1).width = 110;
  [
    "Fill one row per customer on the Customers sheet, starting at row 3 (row 2 is a reminder – delete or leave it, it is skipped).",
    "Required: Name, Mobile, Assigned staff. Everything else is optional.",
    "Id and No columns can hold your old numbers; the app ignores them and makes its own.",
    "A customer already in the app (same name and same Mobile) is skipped, so re-running is safe.",
    "Dates are dd/mm/yyyy. Mobiles are 10 digits (+91 or a leading 0 is removed).",
    "Aadhaar / PAN are stored as typed once they pass the format checks.",
  ].forEach((l, i) => { info.getCell(i + 1, 1).value = l; });
  await wb.xlsx.writeFile(file);
  console.log(`Template written: ${file}`);
}

type Row = { line: number; name: string; mobiles: { number: string; isWhatsApp: boolean }[]; email: string; address: string; aadhaar: string; pan: string; staff: string; added: Date | null };

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (!first) throw new Error("Usage: import-customers.ts template [file] | <file.xlsx> [--apply] [--consent-taken]");
  if (first === "template") return writeTemplate(rest[0] ?? "customer-import-template.xlsx");
  const apply = rest.includes("--apply");
  const consent = rest.includes("--consent-taken");

  const tenants = await prisma.tenant.findMany({ select: { id: true, name: true } });
  if (tenants.length !== 1) throw new Error(`Expected one agency, found ${tenants.length}`);
  const tenantId = tenants[0].id;
  const admin = await prisma.user.findFirst({ where: { tenantId, role: "SuperAdmin", active: true }, orderBy: { createdAt: "asc" }, select: { id: true, name: true } });
  if (!admin) throw new Error("No active Super Admin to record the import under");
  const staff = new Map((await prisma.user.findMany({ where: { tenantId, deletedAt: null }, select: { id: true, username: true } }))
    .filter((u) => u.username).map((u) => [u.username!.toLowerCase(), u.id]));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(first);
  const ws = wb.getWorksheet("Customers") ?? wb.worksheets[0];
  const head = new Map<string, number>();
  ws.getRow(1).eachCell((c, n) => head.set(text(c.value).toLowerCase(), n));
  for (const c of ["Name", "Mobile", "Assigned staff"]) if (!head.has(c.toLowerCase())) throw new Error(`Column "${c}" not found in row 1`);
  const col = (r: ExcelJS.Row, name: string) => (head.has(name.toLowerCase()) ? text(r.getCell(head.get(name.toLowerCase())!).value) : "");

  const rows: Row[] = [], rejected: string[] = [], skipped: string[] = [];
  const existing = new Set((await prisma.customer.findMany({ where: { tenantId }, select: { name: true, mobile: true } }))
    .map((c) => `${c.name.trim().toLowerCase()}|${c.mobile}`));
  const seen = new Set<string>();

  ws.eachRow((r, line) => {
    if (line === 1) return;
    const name = col(r, "Name").replace(/\s+/g, " ");
    if (!name && !col(r, "Mobile")) return; // blank row
    if (name === HELP.Name || name === "Required") return; // the reminder row
    const bad = (why: string) => rejected.push(`Row ${line} (${name || "no name"}): ${why}`);
    if (name.length < 2) return bad("name is required");
    const main = mobile(col(r, "Mobile"));
    if (!MOBILE_RE.test(main)) return bad(`mobile "${col(r, "Mobile")}" is not a 10-digit number`);
    const others = col(r, "Other mobiles").split(/[,;/\n]/).map(mobile).filter(Boolean);
    const badOther = others.find((m) => !MOBILE_RE.test(m));
    if (badOther) return bad(`other mobile "${badOther}" is not a 10-digit number`);
    const numbers = [...new Set([main, ...others])];
    const wa = mobile(col(r, "WhatsApp number"));
    if (wa && !numbers.includes(wa)) return bad(`WhatsApp number ${wa} is not one of the mobiles`);
    const aadhaar = col(r, "Aadhaar").replace(/\s|-/g, "");
    if (aadhaar && !isValidAadhaar(aadhaar)) return bad("Aadhaar is not valid (12 digits, starts 2-9, correct check digit)");
    const pan = col(r, "PAN").toUpperCase().replace(/\s/g, "");
    if (pan && !PAN_RE.test(pan)) return bad("PAN is not valid (like ABCDE1234F)");
    const username = col(r, "Assigned staff").toLowerCase();
    if (!staff.has(username)) return bad(`assigned staff "${col(r, "Assigned staff")}" is not a username in Settings > Users`);
    const addedText = col(r, "Added on");
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(addedText) ? addedText : dmyToIso(addedText);
    if (addedText && !iso) return bad(`"Added on" ${addedText} is not a dd/mm/yyyy date`);
    const key = `${name.toLowerCase()}|${main}`;
    if (existing.has(key)) return void skipped.push(`Row ${line} (${name}, ${main}): already in the app`);
    if (seen.has(key)) return void skipped.push(`Row ${line} (${name}, ${main}): repeated in this file`);
    seen.add(key);
    rows.push({
      line, name, email: col(r, "Email"), address: col(r, "Address"), aadhaar, pan, staff: username,
      mobiles: numbers.map((number) => ({ number, isWhatsApp: number === wa })),
      added: iso ? new Date(`${iso}T00:00:00+05:30`) : null,
    });
  });

  console.log(`${apply ? "APPLY" : "DRY RUN"} – ${tenants[0].name}`);
  console.log(`  to add: ${rows.length}   skipped (existing / repeated): ${skipped.length}   rejected: ${rejected.length}`);
  skipped.slice(0, 50).forEach((s) => console.log(`  skip   ${s}`));
  rejected.forEach((s) => console.log(`  REJECT ${s}`));
  if (!apply) return void console.log("Nothing was written. Fix the rejected rows, then add --apply.");
  if (rejected.length) throw new Error("Not applied: fix the rejected rows first (nothing was saved).");

  await db.$transaction(async (tx) => {
    for (const r of rows) {
      const c = await tx.customer.create({
        data: {
          tenantId, name: r.name, mobile: r.mobiles[0].number, email: r.email || null, address: r.address || null,
          ...identityData(r.aadhaar, r.pan),
          ...(consent && (r.aadhaar || r.pan) && { consentAt: new Date(), consentById: admin.id }),
          ownerId: staff.get(r.staff)!,
          ...(r.added && { createdAt: r.added }),
          mobiles: { create: r.mobiles.map((m, i) => ({ tenantId, number: m.number, isWhatsApp: m.isWhatsApp, sort: i })) },
        },
      });
      await audit(tx, { id: admin.id, tenantId }, {
        entity: "Customer", entityId: c.id, action: "Created", summary: `Imported customer ${r.name} from Excel`,
      });
    }
  }, { timeout: 120_000 });
  console.log(`Saved ${rows.length} customers.`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
