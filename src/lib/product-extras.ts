import { NOMINEE_RELATIONS } from "@/lib/nominee";
import { BANK_FIELDS, type BankField } from "@/lib/products";

// The boxes a product asks for in Settings → Products and schemes: nominee, custom fields and bank details.
// Shared by "Add product directly" and the proposal page, so both follow the same settings.

export type ExtrasProduct = {
  fields: string[]; requiredFields: string[]; bankDetailsRequired: boolean; bankFields: string[];
  customFields: { id: string; label: string; type: string; options: string[]; required: boolean }[];
};

export type Extras = {
  nominee: string | null; nomineeRelation: string | null;
  customValues: Record<string, string | number>;
  /** null = the product asks for none, or nothing was entered. */
  bank: Record<string, string> | null;
};

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const MICR = /^\d{9}$/;

/**
 * Reads and checks those boxes. `required` = refuse a required one left blank (always on "Add product directly",
 * on a proposal once the policy number is entered); what is filled in is always checked.
 * `savedBank` = details already stored: a blank box keeps the stored value.
 */
export function readExtras(form: FormData, product: ExtrasProduct, required: boolean, savedBank: Record<string, string> | null = null): Extras | { error: string; field: string } {
  const text = (k: string) => String(form.get(k) ?? "").trim();
  const fail = (field: string, error: string) => ({ error, field });
  const shown = product.fields.includes("nominee");

  const nominee = shown ? text("nominee") : "";
  if (required && product.requiredFields.includes("nominee") && !nominee) return fail("nominee", "Enter the nominee");
  // A nominee needs a relationship; "Other" needs it typed.
  const picked = text("nomineeRelation");
  const relation = shown && nominee ? (picked === "Other" ? text("nomineeRelationOther").slice(0, 40) : picked) : "";
  if (shown && nominee && !relation) return fail("nomineeRelation", picked === "Other" ? "Type the nominee's relationship" : "Pick the nominee's relationship");
  if (picked && picked !== "Other" && !(NOMINEE_RELATIONS as readonly string[]).includes(picked)) return fail("nomineeRelation", "Pick the nominee's relationship from the list");

  // Custom fields: cf_<id>
  const customValues: Extras["customValues"] = {};
  for (const f of product.customFields) {
    const name = `cf_${f.id}`;
    const raw = text(name);
    if (!raw) {
      if (required && f.required) return fail(name, `Enter ${f.label}`);
      continue;
    }
    if (f.type === "Number" && !/^-?\d+(\.\d+)?$/.test(raw)) return fail(name, `${f.label} must be a number`);
    if (f.type === "Date" && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return fail(name, `${f.label} must be a date`);
    if (f.type === "Dropdown" && !f.options.includes(raw)) return fail(name, `Pick ${f.label} from the list`);
    customValues[f.label] = f.type === "Number" ? Number(raw) : raw;
  }

  // Bank details: bank_<field> (the caller encrypts them)
  const bank: Record<string, string> = {};
  if (product.bankDetailsRequired) {
    for (const k of product.bankFields as BankField[]) {
      const typed = text(`bank_${k}`);
      const raw = typed.toUpperCase();
      const name = `bank_${k}`;
      if (!raw) {
        if (savedBank?.[k]) bank[k] = savedBank[k];
        else if (required) return fail(name, `Enter the ${BANK_FIELDS[k].toLowerCase()}`);
        continue;
      }
      if (k === "ifsc" && !IFSC.test(raw)) return fail(name, "IFSC looks like SBIN0001234");
      if (k === "micr" && !MICR.test(raw)) return fail(name, "MICR code is 9 digits");
      if (k === "accountNo" && !/^\d{6,18}$/.test(raw)) return fail(name, "Account number should be 6–18 digits");
      if (k === "accountType" && raw !== "SAVINGS" && raw !== "CURRENT") return fail(name, "Pick Savings or Current");
      bank[k] = k === "holder" || k === "bank" || k === "branch" ? typed : k === "accountType" ? (raw === "SAVINGS" ? "Savings" : "Current") : raw;
    }
  }
  return { nominee: nominee || null, nomineeRelation: relation || null, customValues, bank: Object.keys(bank).length ? bank : null };
}
