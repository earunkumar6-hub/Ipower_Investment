import type { LeadSource, LeadStatus, OwnerPaidSlipStatus, PaymentMode, Prisma, ProductType, RdStatus } from "@prisma/client";
import type { Tone } from "@/components/status-badge";
import { addDays, fmtDate, istDayStart } from "@/lib/dates";
import { DEPOSIT_WHERE } from "@/lib/deposit-status";
import { longEnough, nameLike, numberLike, type Fuzzy } from "@/lib/fuzzy";
import { LEAD_SOURCE_LABEL, LEAD_STATUS_LABEL } from "@/lib/lead-labels";
import { RECEIPT_MODES } from "@/lib/payment-modes";
import { ownerScope, recordScope } from "@/lib/leads";
import { seesAllRecords } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";

// Search-param parsing, query filters and labels shared by each list screen and its Excel
// export, so a download always holds the rows the screen is showing (without the row cap).

export type Params = Record<string, string | undefined>;

export const PRODUCT_SHORT: Record<ProductType, string> = { Insurance: "Insurance", MutualFund: "MF", PoRd: "RD", PoTd: "TD", PoKvp: "KVP", PoNsc: "NSC", PoMis: "MIS", PoScss: "SCSS", PoSsa: "SSA", PoPpf: "PPF" };

export const MESSAGE_TEMPLATE: Record<string, string> = {
  kyc_consent_link: "KYC consent link",
  maturity_reminder: "Maturity reminder",
  receipt: "Receipt",
  receipt_share: "Receipt shared",
  direct_bill: "Direct bill",
  renewal_reminder: "Renewal reminder",
  low_wallet_balance: "Low wallet balance",
  ticketAlert: "New ticket (developer alert)",
};

/** Sent messages search box: the number / address it went to, or words (a name) in the text. */
export function messageSearch(q: string | undefined): Prisma.MessageLogWhereInput {
  const term = q?.trim();
  if (!term) return {};
  return { OR: [{ to: { contains: term, mode: "insensitive" } }, { body: { contains: term, mode: "insensitive" } }] };
}

export const SLIP_STATUS: Record<OwnerPaidSlipStatus, [string, Tone]> = {
  CustomerOwes: ["Owner paid – customer owes", "indigo"],
  CollectedReturnToOwner: ["Collected – return to owner", "orange"],
  Settled: ["Settled", "green"],
  Cancelled: ["Cancelled", "slate"],
};

export const monthLabel = (d: Date) => d.toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });

/** Rows the typo-tolerant name search (`fuzzyMatches`) found, as an extra OR branch next to the exact matches. */
export const fuzzyIds = (ids?: string[]) => (ids?.length ? [{ id: { in: ids } }] : []);

export function leadFilter(user: SessionUser, sp: Params, fuzzy: Fuzzy = {}) {
  const status = sp.status && sp.status in LEAD_STATUS_LABEL ? (sp.status as LeadStatus) : undefined;
  const source = sp.source && sp.source in LEAD_SOURCE_LABEL ? (sp.source as LeadSource) : undefined;
  const q = sp.q?.trim();
  const where: Prisma.LeadWhereInput = {
    tenantId: user.tenantId,
    ...ownerScope(user),
    ...(status && { status }),
    ...(source && { source }),
    ...(q && {
      OR: [
        ...nameLike("name", q),
        ...(longEnough(q) ? [{ mobiles: { some: { number: { contains: q } } } }] : []),
        ...numberLike("leadNo", q),
        ...fuzzyIds(fuzzy.lead),
      ],
    }),
  };
  return { status, source, q, where };
}

export const HOLDING_STATUS = [["all", "All"], ["Active", "Active"], ["Matured", "Matured"], ["PrematureClosed", "Premature closed"], ["Withdrawn", "Withdrawn"], ["Deactivated", "Deactivated"], ["Lapsed", "Lapsed"]] as const;

/**
 * Customers list: search (name, any mobile, policy no.) and a holdings filter – product → company → scheme
 * (same choices as Renewals) and the holding's status. `holdingWhere` marks which holdings matched.
 */
export function customerFilter(user: SessionUser, sp: Params, fuzzy: Fuzzy = {}) {
  const q = sp.q?.trim();
  const product = RENEWAL_PRODUCTS.find(([k]) => k === sp.product)?.[0] ?? "all";
  const byCompany = product === "insurance" || product === "mf";
  const company = byCompany ? sp.company || undefined : undefined;
  const plan = byCompany ? sp.scheme || undefined : undefined;
  const poScheme = product === "po" ? PO_SCHEMES.find((s) => s === sp.scheme) : undefined;
  const status = HOLDING_STATUS.find(([k]) => k === sp.status)?.[0] ?? "all";
  const holdingWhere: Prisma.PolicyWhereInput = {
    ...(product === "insurance" && { productType: "Insurance" }),
    ...(product === "mf" && { productType: "MutualFund" }),
    ...(product === "po" && { productType: poScheme ?? { in: [...PO_SCHEMES] } }),
    ...(company && { partner: company }),
    ...(plan && { productName: plan }),
    ...(status !== "all" && { status }),
  };
  const filtered = Object.keys(holdingWhere).length > 0;
  const where: Prisma.CustomerWhereInput = {
    tenantId: user.tenantId,
    ...recordScope(user),
    ...(q && { OR: [
      ...nameLike("name", q),
      ...(longEnough(q) ? [{ mobiles: { some: { number: { contains: q } } } }, { policies: { some: { OR: [...numberLike("policyNumber", q), ...numberLike("folioNo", q)] } } }] : []),
      ...fuzzyIds(fuzzy.customer),
    ] }),
    ...(filtered && { policies: { some: holdingWhere } }),
  };
  const filterLabel = [
    product !== "all" && RENEWAL_PRODUCTS.find(([k]) => k === product)?.[1], company, poScheme ? PRODUCT_SHORT[poScheme] : plan,
    status !== "all" && HOLDING_STATUS.find(([k]) => k === status)?.[1],
  ].filter(Boolean).join(" · ");
  return { q, product, company, scheme: plan ?? poScheme, status, where, holdingWhere, filtered, filterLabel };
}

// Renewals (premium due) and Maturity are separate tabs (owner change list, #20).
export const RENEWAL_TABS = [["due", "Due"], ["overdue", "Overdue"], ["maturity", "Maturity"], ["paid", "Paid"], ["customers", "By customer"]] as const;
export type RenewalTab = (typeof RENEWAL_TABS)[number][0];

/** Quick picks for the Renewals date range. */
export const RANGE_PICKS = [["today", "Today"], ["week", "This week"], ["month", "This month"], ["next30", "Next 30 days"], ["next3m", "Next 3 months"], ["lastmonth", "Last month"]] as const;

const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const monthEndOf = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const isoDay = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : undefined);

/** Inclusive date range for a quick pick (weeks run Monday–Sunday). */
export function pickRange(key: string, today: Date): { from: Date; to: Date } | null {
  switch (key) {
    case "today": return { from: today, to: today };
    case "week": { const mon = addDays(today, -((today.getUTCDay() + 6) % 7)); return { from: mon, to: addDays(mon, 6) }; }
    case "month": return { from: monthStart(today), to: monthEndOf(today) };
    case "next30": return { from: today, to: addDays(today, 29) };
    case "next3m": return { from: today, to: addDays(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 3, today.getUTCDate())), -1) };
    case "lastmonth": { const last = monthStart(addDays(monthStart(today), -1)); return { from: last, to: monthEndOf(last) }; }
    default: return null;
  }
}

/**
 * The Renewals date range: From / To, else a quick pick, else the old `within` days, else the tab's default
 * (Due: next 30 days · Paid: last 30 days · Overdue / By customer: no limit · Maturity: none – see `maturityShown`).
 */
export function renewalRange(tab: RenewalTab, sp: Params, today: Date): { from: Date; to: Date; pick: string } | null {
  const from = isoDay(sp.from), to = isoDay(sp.to);
  if (from || to) return { from: from ?? new Date(Date.UTC(2000, 0, 1)), to: to ?? new Date(Date.UTC(2100, 0, 1)), pick: "custom" };
  const pick = RANGE_PICKS.find(([k]) => k === sp.range)?.[0];
  if (pick) return { ...pickRange(pick, today)!, pick };
  if (sp.within) {
    const days = Math.min(Math.max(Number(sp.within) || 30, 1), 365);
    return { from: today, to: addDays(today, days - 1), pick: "within" };
  }
  if (tab === "due") return { ...pickRange("next30", today)!, pick: "next30" };
  if (tab === "paid") return { from: addDays(today, -29), to: today, pick: "last30" };
  return null;
}

/** "01/10/2026 – 31/10/2026" */
export const rangeLabel = (r: { from: Date; to: Date } | null) => {
  if (!r) return "any date";
  return r.from.getTime() === r.to.getTime() ? fmtDate(r.from) : `${fmtDate(r.from)} – ${fmtDate(r.to)}`;
};
export const RENEWAL_PRODUCTS = [["all", "All products"], ["insurance", "Insurance"], ["po", "Post office"], ["mf", "Mutual fund"]] as const;
export const PAID_TO = [["all", "All"], ["pending", "Pending"], ["paid", "Paid"]] as const;
/** Paid tab: has the money collected from the customer reached the company (insurer, AMC, post office)? */
const PAID_TO_WHERE: Record<"pending" | "paid", Prisma.RenewalItemWhereInput> = {
  // RD waits for the Day Book PO deposit; everything else for "Pay to company".
  pending: { paidReceipt: { status: "Saved", ownerPaid: false, OR: [{ rdStatus: "Collected" }, { rdStatus: null, companyPaymentId: null }] } },
  paid: { OR: [{ paidReceiptId: null }, { paidReceipt: { OR: [{ ownerPaid: true }, { rdStatus: { in: ["Deposited", "Verified"] } }, { companyPaymentId: { not: null } }] } }] },
};

/** Post office schemes, in the order the scheme filter lists them. */
export const PO_SCHEMES = ["PoRd", "PoTd", "PoMis", "PoScss", "PoSsa", "PoPpf", "PoNsc", "PoKvp"] as const satisfies readonly ProductType[];
/** One-time deposits: nothing falls due again, so Renewals reminds about their maturity instead. */
export const MATURITY_SCHEMES: ProductType[] = ["PoTd", "PoMis", "PoScss", "PoNsc", "PoKvp"];

/**
 * Product → company → scheme. Company and scheme are the insurer/AMC and plan for insurance
 * and mutual funds; for the post office the scheme is the product type (RD, TD, SSA…).
 */
export function renewalFilter(user: SessionUser, sp: Params, today: Date, fuzzy: Fuzzy = {}) {
  const tab: RenewalTab = RENEWAL_TABS.find(([k]) => k === sp.tab)?.[0] ?? "due";
  const product = RENEWAL_PRODUCTS.find(([k]) => k === sp.product)?.[0] ?? "all";
  const byCompany = product === "insurance" || product === "mf";
  const company = byCompany ? sp.company || undefined : undefined;
  const plan = byCompany ? sp.scheme || undefined : undefined;
  const poScheme = product === "po" ? PO_SCHEMES.find((s) => s === sp.scheme) : undefined;
  const scheme = plan ?? poScheme;
  const q = sp.q?.trim() || undefined;
  const range = renewalRange(tab, sp, today);
  const paidTo = tab === "paid" ? (PAID_TO.find(([k]) => k === sp.paidto)?.[0] ?? "all") : "all";
  const policyWhere: Prisma.PolicyWhereInput = {
    ...recordScope(user),
    ...(product === "insurance" && { productType: "Insurance" }),
    ...(product === "mf" && { productType: "MutualFund" }),
    ...(product === "po" && { productType: poScheme ?? { in: [...PO_SCHEMES] } }),
    ...(company && { partner: company }),
    ...(plan && { productName: plan }),
    // Search box: customer name (typos allowed). Under AND so it can't replace a customer scope above.
    ...(q && { AND: [{ customer: { OR: [...nameLike("name", q), ...fuzzyIds(fuzzy.customer)] } }] }),
  };
  // Maturity tab (#20; owner, 20 Oct 2026: every scheme with a maturity, from a month before). Health renews until
  // closed and mutual funds are open-ended, so they have none. Billed policies mature by themselves; one-time deposits
  // stay listed after maturity until "Mark matured" (see `maturityShown`).
  const maturityWhere: Prisma.PolicyWhereInput | null = tab === "maturity"
    ? {
        tenantId: user.tenantId, AND: [policyWhere, { productType: { not: "MutualFund" } }],
        status: "Active", termMonths: { not: null }, NOT: { product: { invoiceRule: "UntilClosed" } },
      }
    : null;
  const filterLabel = [RENEWAL_PRODUCTS.find(([k]) => k === product)?.[1], company, poScheme ? PRODUCT_SHORT[poScheme] : plan, range && rangeLabel(range), q && `Name "${q}"`].filter(Boolean).join(" · ")
    + (paidTo === "all" ? "" : ` · ${paidTo === "pending" ? "not yet paid" : "paid"} to Post office / insurer`);
  const where: Prisma.RenewalItemWhereInput = {
    tenantId: user.tenantId,
    policy: policyWhere,
    ...(tab === "due" && { status: "Due", ...(range && { dueDate: { gte: range.from, lte: range.to } }) }),
    ...(tab === "overdue" && { status: "Overdue", ...(range && { dueDate: { gte: range.from, lte: range.to } }) }),
    // Pending money is listed however old it is; otherwise the Paid tab covers the date range (default last 30 days).
    ...(tab === "paid" && { status: "Paid", ...(paidTo !== "pending" && range && { paidOn: { gte: range.from, lte: range.to } }) }),
    ...(paidTo !== "all" && PAID_TO_WHERE[paidTo]),
  };
  const orderBy: Prisma.RenewalItemOrderByWithRelationInput = tab === "paid" ? { paidOn: "desc" } : { dueDate: "asc" };
  return { tab, q, product, company, scheme, paidTo, range, policyWhere, where, orderBy, maturityWhere, filterLabel };
}

/**
 * Is a maturity listed on the Maturity tab? With a date range: when it falls inside it. Without one: from a month
 * before (the next 30 days), and after the date only for one-time deposits not yet marked matured.
 */
export function maturityShown(p: { productType: ProductType }, date: Date, today: Date, range: { from: Date; to: Date } | null) {
  if (date < today && !MATURITY_SCHEMES.includes(p.productType)) return false; // billed policies mature by themselves
  if (range) return date >= range.from && date <= range.to;
  return date < today || date <= addDays(today, 29);
}

export const EXPENSE_TABS = [["all", "All"], ["approve", "Waiting for my approval"], ["repay", "To be repaid"]] as const;

/** The "approve" tab is narrowed further with canApprove() after the query. */
export function expenseFilter(user: SessionUser, sp: Params, fuzzy: Fuzzy = {}) {
  const tab = EXPENSE_TABS.find(([k]) => k === sp.tab)?.[0] ?? "all";
  const q = sp.q?.trim() || undefined;
  const where: Prisma.ExpenseWhereInput = {
    tenantId: user.tenantId,
    ...(q && { AND: [{ OR: [
      ...nameLike("description", q), ...numberLike("expenseNo", q), ...numberLike("billNo", q),
      { vendor: { OR: [...nameLike("name", q), ...fuzzyIds(fuzzy.vendor)] } },
    ] }] }),
    ...(seesAllRecords(user.role) ? {} : { createdById: user.id }),
    ...(tab === "approve" && { status: "Waiting" as const }),
    ...(tab === "repay" && { repaymentStatus: "ToBeRepaid" as const, status: { in: ["Saved" as const, "Approved" as const] } }),
  };
  return { tab, q, where };
}

/** Prefix of a Receipts "mode" filter value that names one of the agency's own pay modes. */
export const OWN_MODE = "own:";
export const RECEIPT_TABS = [["customer", "Customer receipts"], ["owner", "Owner-paid receipts"], ["combined", "Combined receipts"], ["family", "Family grouped receipts"]] as const;
export type ReceiptTab = (typeof RECEIPT_TABS)[number][0];
export const receiptTab = (sp: Params): ReceiptTab => RECEIPT_TABS.find(([k]) => k === sp.tab)?.[0] ?? "customer";
/** Receipts list: has the money reached the company? (see `DEPOSIT_WHERE`) */
export const depositFilter = (sp: Params) => (sp.deposit === "pending" || sp.deposit === "paid" ? sp.deposit : "all");

/** The Receipts filter fields, as search params (also what the export link carries). */
export const RECEIPT_FILTER_KEYS = ["q", "cif", "group", "product", "scheme", "rd", "policy", "mode", "account", "status", "from", "to", "deposit"] as const;
/** Receipts filter "RD status" (owner, 4 Nov 2026): Collected = not yet deposited at the post office. */
export const RD_STATUSES: RdStatus[] = ["Collected", "Deposited", "Verified"];
/** A verified receipt has been deposited too, so "RD deposited" lists both (owner, 1 Jan 2027). */
const rdMatches = (rd: RdStatus) => (rd === "Deposited" ? { in: ["Deposited", "Verified"] satisfies RdStatus[] } : rd);

/**
 * Receipts screen filters: name or mobile, customer ID, bill group, product, policy / account no., mode, account,
 * status, bill date from / to (and deposit status on customer receipts). They combine (AND), run in the database and
 * apply to every tab and the export. Users see only the receipts they entered, and slips on their own customers.
 * Owner-paid slips have no payment mode, so a mode filter lists none; account and deposit status don't apply to them; the slip's date is when it was recorded.
 * Customer receipts are the ones not inside a combined / bill-group receipt (those have their own tabs, matched
 * when any of their lines matches; name or mobile also matches the payer).
 */
export function receiptFilter(user: SessionUser, sp: Params, fuzzy: Fuzzy = {}) {
  const text = (v?: string) => v?.trim() || undefined;
  const q = text(sp.q), cif = text(sp.cif), policyNo = text(sp.policy), group = text(sp.group);
  const product = RENEWAL_PRODUCTS.find(([k]) => k === sp.product)?.[0] ?? "all";
  // A built-in mode (which takes in the agency's modes that work like it), or "own:<name>" for one of the agency's own.
  const builtIn = RECEIPT_MODES.find((m) => m === sp.mode);
  const own = sp.mode?.startsWith(OWN_MODE) ? sp.mode.slice(OWN_MODE.length).trim() || undefined : undefined;
  const mode = own ? `${OWN_MODE}${own}` : builtIn;
  const byMode = own ? { modeName: own } : builtIn ? { mode: builtIn } : {};
  const account = text(sp.account);
  const status = sp.status === "Saved" || sp.status === "Cancelled" ? sp.status : undefined;
  const from = isoDay(sp.from), to = isoDay(sp.to);
  const deposit = depositFilter(sp);
  // Post office scheme (RD, TD, MIS, …) and RD status filters (owner, 4 Nov 2026). A scheme narrows past "Product".
  const scheme = PO_SCHEMES.find((s) => s === sp.scheme);
  const rd = RD_STATUSES.find((s) => s === sp.rd);

  const customer: Prisma.CustomerWhereInput = {
    ...(q && { OR: [...nameLike("name", q), ...numberLike("mobile", q, false), ...(longEnough(q) ? [{ mobiles: { some: { number: { contains: q } } } }] : []), ...fuzzyIds(fuzzy.customer)] }),
    ...(cif && { cifNo: { contains: cif, mode: "insensitive" } }),
  };
  const policy: Prisma.PolicyWhereInput = {
    ...(product === "insurance" && { productType: "Insurance" }),
    ...(product === "mf" && { productType: "MutualFund" }),
    ...(product === "po" && { productType: { in: [...PO_SCHEMES] } }),
    ...(scheme && { productType: scheme }),
    ...(policyNo && { policyNumber: { contains: policyNo, mode: "insensitive" } }),
    ...(group && { billGroup: { billGroupId: group } }),
  };
  const byCustomer = Object.keys(customer).length > 0, byPolicy = Object.keys(policy).length > 0;

  const receiptWhere: Prisma.ReceiptWhereInput = {
    tenantId: user.tenantId,
    ...(!seesAllRecords(user.role) && { createdById: user.id }),
    ...(byCustomer && { customer }),
    ...(byPolicy && { policy }),
    ...byMode,
    ...(account && { accountId: account }),
    ...(status && { status }),
    ...(rd && { rdStatus: rdMatches(rd) }),
    ...((from || to) && { receiptDate: { ...(from && { gte: from }), ...(to && { lte: to }) } }),
    // Deposit status goes under AND: it sets `status` itself and must not replace the Status filter.
    AND: [{ OR: [{ paymentId: null }, { payment: { kind: "Customer" } }] }, ...(deposit === "all" ? [] : [DEPOSIT_WHERE[deposit]])],
  };
  const slipWhere: Prisma.OwnerPaidSlipWhereInput = {
    tenantId: user.tenantId,
    policy: { ...recordScope(user), ...policy },
    ...(byCustomer && { customer }),
    ...(mode && { id: { in: [] } }), // a slip has no payment mode, so none can match one
    ...(status === "Cancelled" ? { status: "Cancelled" } : status === "Saved" ? { status: { not: "Cancelled" } } : {}),
    ...((from || to) && { createdAt: { ...(from && { gte: istDayStart(from) }), ...(to && { lt: istDayStart(addDays(to, 1)) }) } }),
  };
  const matchQ: Prisma.CustomerWhereInput | undefined = q
    ? { OR: [...nameLike("name", q), ...numberLike("mobile", q, false), ...(longEnough(q) ? [{ mobiles: { some: { number: { contains: q } } } }] : []), ...fuzzyIds(fuzzy.customer)] }
    : undefined;
  const line: Prisma.ReceiptWhereInput = {
    ...(cif && { customer: { cifNo: { contains: cif, mode: "insensitive" } } }),
    ...(byPolicy && { policy }),
    ...(account && { accountId: account }),
    ...(rd && { rdStatus: rdMatches(rd) }),
  };
  const paymentWhere = (kind: "Combined" | "BillGroup"): Prisma.PaymentWhereInput => ({
    tenantId: user.tenantId, kind,
    ...(!seesAllRecords(user.role) && { createdById: user.id }),
    ...byMode,
    ...(status && { status }),
    ...((from || to) && { receiptDate: { ...(from && { gte: from }), ...(to && { lte: to }) } }),
    AND: [
      ...(matchQ && q ? [{ OR: [...nameLike("payerName", q), ...numberLike("payerMobile", q, false), ...fuzzyIds(fuzzy.payment), { receipts: { some: { customer: matchQ } } }] }] : []),
      ...(Object.keys(line).length ? [{ receipts: { some: line } }] : []),
    ],
  });
  const params: Params = Object.fromEntries(RECEIPT_FILTER_KEYS.map((k) => [k, k === "deposit" ? (deposit === "all" ? undefined : deposit) : text(sp[k])]));
  const active = RECEIPT_FILTER_KEYS.some((k) => k !== "deposit" && params[k]);
  return { q, cif, group, product, scheme, rd, policyNo, mode, account, status, from: sp.from, to: sp.to, deposit, receiptWhere, slipWhere, paymentWhere, params, active };
}

/** A past or today's date from ?date=YYYY-MM-DD; anything else is today. */
export function dayBookDate(sp: Params, today: Date) {
  const requested = sp.date;
  return requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) && new Date(`${requested}T00:00:00Z`) <= today ? new Date(`${requested}T00:00:00Z`) : today;
}

/** A month key up to the current one from ?month=YYYY-MM; anything else is the current month. */
export function pnlMonth(sp: Params, current: string) {
  const requested = sp.month;
  return requested && /^\d{4}-\d{2}$/.test(requested) && requested <= current ? requested : current;
}
