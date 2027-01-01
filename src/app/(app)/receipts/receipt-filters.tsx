import { AutoSubmitForm } from "@/components/auto-submit-form";
import { Button, buttonVariants } from "@/components/ui/button";
import { DmyDateInput } from "@/components/dmy-date-input";
import { Input } from "@/components/ui/input";
import { LiveSearchInput } from "@/components/live-search-input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { OWN_MODE, PO_SCHEMES, PRODUCT_SHORT, RD_STATUSES, RENEWAL_PRODUCTS, type receiptFilter } from "@/lib/lists";
import { MODE_LABEL, RECEIPT_MODES } from "@/lib/payment-modes";

type Filter = ReturnType<typeof receiptFilter>;

/** Filter bar above every Receipts tab: a plain GET form, so the filters live in the address and the export link. */
export function ReceiptFilters({ f, tab, accounts, groups, ownModes }: { f: Filter; tab: string; accounts: { id: string; label: string }[]; groups: { id: string; name: string }[]; ownModes: string[] }) {
  const cls = "h-8 w-full";
  return (
    // Each box is keyed on its applied value: a box only reads defaultValue when new, so after an in-app link
    // (side menu) or Back it would go on showing a filter that is no longer applied.
    <AutoSubmitForm className="mb-4 grid grid-cols-2 gap-2 rounded-xl border bg-white p-3 text-sm sm:grid-cols-4 lg:grid-cols-6">
      <input type="hidden" name="tab" value={tab} />
      {f.deposit !== "all" && <input type="hidden" name="deposit" value={f.deposit} />}
      <LiveSearchInput id="rf-q" name="q" defaultValue={f.q} aria-label="Name or mobile" className={cls} />
      <NativeSelect key={`group:${f.group ?? ""}`} name="group" defaultValue={f.group ?? ""} aria-label="Bill group" className={cls}>
        <NativeSelectOption value="">Any bill group</NativeSelectOption>
        {groups.map((g) => <NativeSelectOption key={g.id} value={g.id}>{g.name}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect key={`product:${f.product}`} name="product" defaultValue={f.product} aria-label="Product" className={cls}>
        {RENEWAL_PRODUCTS.map(([k, label]) => <NativeSelectOption key={k} value={k}>{label}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect key={`scheme:${f.scheme ?? ""}`} name="scheme" defaultValue={f.scheme ?? ""} aria-label="Post office scheme" className={cls}>
        <NativeSelectOption value="">All post office schemes</NativeSelectOption>
        {PO_SCHEMES.map((s) => <NativeSelectOption key={s} value={s}>{PRODUCT_SHORT[s]}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect key={`rd:${f.rd ?? ""}`} name="rd" defaultValue={f.rd ?? ""} aria-label="RD status" className={cls}>
        <NativeSelectOption value="">Any RD status</NativeSelectOption>
        {RD_STATUSES.map((s) => <NativeSelectOption key={s} value={s}>RD {s.toLowerCase()}</NativeSelectOption>)}
      </NativeSelect>
      <Input key={`policy:${f.policyNo}`} id="rf-policy" name="policy" defaultValue={f.policyNo} aria-label="Policy / account no." className={cls} />
      <NativeSelect key={`mode:${f.mode ?? ""}`} name="mode" defaultValue={f.mode ?? ""} aria-label="Payment mode" className={cls}>
        <NativeSelectOption value="">All modes</NativeSelectOption>
        {RECEIPT_MODES.map((m) => <NativeSelectOption key={m} value={m}>{MODE_LABEL[m]}</NativeSelectOption>)}
        {ownModes.map((n) => <NativeSelectOption key={n} value={`${OWN_MODE}${n}`}>{n}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect key={`account:${f.account ?? ""}`} name="account" defaultValue={f.account ?? ""} aria-label="Account" className={cls}>
        <NativeSelectOption value="">All accounts</NativeSelectOption>
        {accounts.map((a) => <NativeSelectOption key={a.id} value={a.id}>{a.label}</NativeSelectOption>)}
      </NativeSelect>
      <NativeSelect key={`status:${f.status ?? ""}`} name="status" defaultValue={f.status ?? ""} aria-label="Status" className={cls}>
        <NativeSelectOption value="">Any status</NativeSelectOption>
        <NativeSelectOption value="Saved">Saved</NativeSelectOption>
        <NativeSelectOption value="Cancelled">Cancelled</NativeSelectOption>
      </NativeSelect>
      <label className="flex items-center gap-1"><span className="shrink-0 text-muted-foreground">From</span><DmyDateInput key={`from:${f.from}`} id="rf-from" name="from" defaultValue={f.from} className={cls} /></label>
      <label className="flex items-center gap-1"><span className="shrink-0 text-muted-foreground">To</span><DmyDateInput key={`to:${f.to}`} id="rf-to" name="to" defaultValue={f.to} className={cls} /></label>
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="outline">Filter</Button>
        {/* A full page load, not an in-app link: the boxes only read their defaultValue when new, so they would keep the old filters. */}
        {f.active && <a href={`/receipts?tab=${tab}`} className={buttonVariants({ size: "sm", variant: "ghost" })}>Clear</a>}
      </div>
    </AutoSubmitForm>
  );
}
