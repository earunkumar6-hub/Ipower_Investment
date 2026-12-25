"use client";

import type { CustomFieldType } from "@prisma/client";
import { useState } from "react";
import type { SummaryRow } from "@/components/confirm-save";
import { DmyDateInput } from "@/components/dmy-date-input";
import { OtherOptionSelect } from "@/components/other-option-select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { NOMINEE_RELATIONS } from "@/lib/nominee";
import { BANK_FIELDS, type BankField } from "@/lib/products";

export type ProposalExtras = {
  nominee: { value: string; relation: string; required: boolean } | null;
  custom: { id: string; label: string; type: CustomFieldType; options: string[]; required: boolean; value: string }[];
  /** `saved` is the hint shown for a stored account number, which is never sent back to the screen. */
  bank: { key: BankField; value: string; saved?: string }[];
  poBranch: { options: string[]; value: string } | null;
};

const star = (on: boolean) => on && <span className="text-destructive"> *</span>;

/** "Check before saving" rows for these boxes. */
export function productRows(extras: ProposalExtras, form: FormData): SummaryRow[] {
  const get = (k: string) => String(form.get(k) ?? "").trim();
  const branch = get("poBranch") === "Other" ? get("poBranchOther") : get("poBranch");
  return [
    ...(branch ? [["Post office branch", branch] as SummaryRow] : []),
    ...(get("nominee") ? [["Nominee", `${get("nominee")} · ${get("nomineeRelation") === "Other" ? get("nomineeRelationOther") : get("nomineeRelation")}`] as SummaryRow] : []),
    ...extras.custom.flatMap((f): SummaryRow[] => (get(`cf_${f.id}`) ? [[f.label, get(`cf_${f.id}`)]] : [])),
    ...(get("bank_accountNo") ? [["Bank account", `••${get("bank_accountNo").slice(-4)}`] as SummaryRow] : []),
  ];
}

/** What the product asks for in Settings → Products and schemes, plus the post office branch. */
export function ProductFields({ extras }: { extras: ProposalExtras }) {
  const { nominee, custom, bank, poBranch } = extras;
  const known = !nominee?.relation || (NOMINEE_RELATIONS as readonly string[]).includes(nominee.relation);
  const [relation, setRelation] = useState(known ? nominee?.relation ?? "" : "Other");
  if (!nominee && !custom.length && !bank.length && !poBranch) return null;
  // A branch since removed from the list stays selectable on the record that has it.
  const branches = poBranch && poBranch.value && !poBranch.options.includes(poBranch.value) ? [...poBranch.options, poBranch.value] : poBranch?.options ?? [];

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <input type="hidden" name="extras" value="1" />
      <h3 className="text-sm font-medium">Product details</h3>
      <div className="grid grid-cols-3 gap-3">
        {poBranch && (
          <div className="space-y-1.5">
            <Label htmlFor="poBranch">Post office branch</Label>
            <OtherOptionSelect id="poBranch" name="poBranch" options={branches} defaultValue={poBranch.value} placeholder="" label="Post office branch" />
          </div>
        )}
        {nominee && (
          <>
            <div className="space-y-1.5"><Label htmlFor="nominee">Nominee{star(nominee.required)}</Label><Input id="nominee" name="nominee" defaultValue={nominee.value} /></div>
            <div className="space-y-1.5">
              <Label htmlFor="nomineeRelation">Nominee relationship</Label>
              <NativeSelect id="nomineeRelation" name="nomineeRelation" value={relation} onChange={(e) => setRelation(e.target.value)} className="w-full">
                <NativeSelectOption value=""></NativeSelectOption>
                {NOMINEE_RELATIONS.map((r) => <NativeSelectOption key={r} value={r}>{r}</NativeSelectOption>)}
              </NativeSelect>
              {relation === "Other" && <Input name="nomineeRelationOther" aria-label="Relationship (type)" maxLength={40} defaultValue={known ? "" : nominee.relation} />}
            </div>
          </>
        )}
        {custom.map((f) => (
          <div key={f.id} className="space-y-1.5">
            <Label htmlFor={`cf_${f.id}`}>{f.label}{star(f.required)}</Label>
            {f.type === "Dropdown" ? (
              <NativeSelect id={`cf_${f.id}`} name={`cf_${f.id}`} defaultValue={f.value} className="w-full">
                <NativeSelectOption value=""></NativeSelectOption>
                {f.options.map((o) => <NativeSelectOption key={o} value={o}>{o}</NativeSelectOption>)}
              </NativeSelect>
            ) : f.type === "Date" ? <DmyDateInput name={`cf_${f.id}`} defaultValue={f.value} />
              : <Input id={`cf_${f.id}`} name={`cf_${f.id}`} defaultValue={f.value} inputMode={f.type === "Number" ? "decimal" : undefined} />}
          </div>
        ))}
        {bank.map(({ key, value, saved }) => (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={`bank_${key}`}>{key === "bank" || key === "branch" || key === "holder" ? `${BANK_FIELDS[key]} (bank account)` : BANK_FIELDS[key]}{star(true)}</Label>
            {key === "accountType" ? (
              <NativeSelect id="bank_accountType" name="bank_accountType" defaultValue={value} className="w-full">
                <NativeSelectOption value=""></NativeSelectOption>
                <NativeSelectOption value="Savings">Savings</NativeSelectOption>
                <NativeSelectOption value="Current">Current</NativeSelectOption>
              </NativeSelect>
            ) : (
              <Input id={`bank_${key}`} name={`bank_${key}`} defaultValue={value} placeholder={saved} inputMode={key === "accountNo" || key === "micr" ? "numeric" : undefined}
                maxLength={key === "micr" ? 9 : undefined} className={key === "ifsc" ? "uppercase" : undefined} />
            )}
          </div>
        ))}
      </div>
      {(nominee?.required || bank.length > 0 || custom.some((f) => f.required)) && <p className="text-xs text-muted-foreground">* needed before the policy number can be saved.</p>}
    </div>
  );
}
