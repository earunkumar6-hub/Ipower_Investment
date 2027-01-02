"use server";

import { Frequency, Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/app/(app)/leads/actions";
import { audit, changedOnly } from "@/lib/audit";
import { EncryptionKeyMissing, encryptJson } from "@/lib/crypto";
import { addMonths, fmtDate, istToday } from "@/lib/dates";
import { pickSecondHolder } from "@/lib/holders";
import { readExtras } from "@/lib/product-extras";
import { db } from "@/lib/db";
import { AADHAAR_MESSAGE, isValidAadhaar, duplicateCompanyCif, duplicateMessage, fmtAadhaar, identityData, PAN_RE } from "@/lib/identity";
import { canWorkOn } from "@/lib/leads";
import { mobilesText, readMobiles } from "@/lib/mobiles";
import { nextNumber } from "@/lib/numbering";
import { deleteStoredFile } from "@/lib/attachments";
import { CUSTOMER_IN_USE, inUseReason } from "@/lib/customer-delete";
import { deletePhoto, photoProblem, savePhoto } from "@/lib/photos";
import { createPolicyWithSchedule } from "@/lib/policies";
import { BILLED_FROM_AMOUNT, isHealthCover, isPostal, isPostalInvestmentType, lockInUntil, missingInsuranceDetails, needsSipDay, PAY_MODE_LABEL, rateOn } from "@/lib/products";
import { authorize } from "@/lib/session";
import { customerVersion } from "@/lib/customer-version";
import { seesAll } from "@/lib/permissions";
import { acquireEditLock, editLockHolder, editLockMessage, releaseEditLock, takeOverEditLock } from "@/lib/customer-lock";

const fail = (error: string, fieldErrors?: Record<string, string>): ActionResult => ({ ok: false, error, fieldErrors });

const closeSchema = z.object({
  policyId: z.string().min(1),
  kind: z.enum(["close", "withdraw"]),
  closedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date").transform((s) => new Date(`${s}T00:00:00Z`)),
  reason: z.string().trim().max(200).default(""),
});

/**
 * Premature closure (every product except mutual funds) or a mutual fund withdrawal. Bills and reminders
 * stop: unpaid instalments become Stopped, paid history stays. No money moves in the Day Book – the
 * partner pays the customer directly.
 */
export async function closePolicy(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Policy.Create");
  const parsed = closeSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const v = parsed.data;

  const policy = await db.policy.findFirst({ where: { id: v.policyId, tenantId: user.tenantId }, include: { product: true, customer: { select: { id: true, name: true } } } });
  if (!policy) return fail("This policy no longer exists");
  if (!canWorkOn(user, policy.ownerId)) return fail("This policy belongs to another user's customer");
  if (policy.status !== "Active") return fail(`This policy is already ${policy.status === "PrematureClosed" ? "closed early" : policy.status.toLowerCase()}`);
  const isMf = policy.productType === "MutualFund";
  if (isMf && v.kind === "close") return fail("Mutual funds are withdrawn, not closed early – enter the withdraw date");
  if (!isMf && v.kind === "withdraw") return fail("Only mutual funds are withdrawn; use premature closure");
  if (v.kind === "close" && v.reason.length < 3) return fail("Enter the reason for closing early", { reason: "Required" });
  if (v.closedOn > istToday()) return fail("The date can't be in the future");
  if (v.closedOn < policy.startDate) return fail(`The date can't be before the start date (${fmtDate(policy.startDate)})`);
  if (v.kind === "close" && policy.product) {
    if (!policy.product.prematureClosure) return fail(`${policy.product.name} can't be closed early (Settings → Products and schemes)`);
    const lockIn = lockInUntil(policy.startDate, policy.product.lockInMonths);
    if (lockIn && v.closedOn < lockIn && !policy.product.closeDuringLockIn) return fail(`Lock-in runs until ${fmtDate(lockIn)}; it can't be closed before then`);
  }

  const status = v.kind === "close" ? "PrematureClosed" : "Withdrawn";
  const label = v.kind === "close" ? "Closed early" : "Withdrawn";
  await db.$transaction(async (tx) => {
    const updated = await tx.policy.updateMany({ where: { id: policy.id, status: "Active" }, data: { status, closedOn: v.closedOn, closeReason: v.reason || null } });
    if (updated.count !== 1) throw new Error("The policy changed while saving; reload and try again");
    const stopped = await tx.renewalItem.updateMany({ where: { policyId: policy.id, status: { in: ["Due", "Overdue"] } }, data: { status: "Stopped" } });
    await audit(tx, user, {
      entity: "Policy", entityId: policy.id, action: label,
      summary: `${policy.customer.name} · ${policy.partner} ${policy.productName} ${policy.policyNumber} ${label.toLowerCase()} on ${fmtDate(v.closedOn)}${stopped.count ? ` · ${stopped.count} unpaid instalment(s) stopped` : ""}`,
      before: { status: "Active" },
      after: { status: label, date: fmtDate(v.closedOn) },
      reason: v.reason || null,
    });
  });
  revalidatePath(`/customers/${policy.customer.id}`);
  revalidatePath("/renewals");
  return { ok: true };
}

// ── Add product directly (no quotation) ──

const money = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "Enter the amount");
const yearsField = z.string().trim().regex(/^(\d{1,2}(\.5)?)?$/, "Years must be a number like 5 or 2.5").transform((v) => (v ? Math.round(Number(v) * 12) : null));
const addSchema = z.object({
  customerId: z.string().min(1),
  productId: z.string().min(1, "Pick the product"),
  schemeId: z.string().default(""),
  policyNumber: z.string().trim().toUpperCase().max(40).default(""),
  amount: z.union([z.literal(""), money]), // may be blank for RD, TD, KVP, NSC, SCSS and MIS; checked against the product below
  sumAssured: z.union([z.literal(""), money]).default(""),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date of commencement").transform((v) => new Date(`${v}T00:00:00Z`)),
  frequency: z.enum(Frequency, "Pick the pay mode"),
  term: yearsField.default(null),
  premiumPayingTerm: yearsField.default(null),
  nominee: z.string().trim().max(80).default(""),
  nomineeRelation: z.string().trim().max(40).default(""), // dropdown value, or "Other" with the typed text below
  nomineeRelationOther: z.string().trim().max(40).default(""),
  sipDay: z.string().default(""),
  folioNo: z.string().trim().toUpperCase().max(40, "Folio number is too long").default(""),
  firstHolderCif: z.string().trim().toUpperCase().max(40, "CIF is too long").default(""), // post office only
  // Joint account: the customer is the first holder.
  jointAccount: z.enum(["on", "off"]).default("off"),
  secondHolderId: z.string().trim().default(""),
  secondHolderName: z.string().trim().max(80).default(""),
  secondHolderMobile: z.union([z.literal(""), z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit mobile number")]).default(""),
  secondHolderCif: z.string().trim().toUpperCase().max(40, "CIF is too long").default(""),
});

/**
 * "Add product directly" on a customer: every rule comes from Settings → Products and schemes (pay modes, shown /
 * required fields, bank details, custom fields). With a policy number it is saved as an Active policy with its
 * renewal schedule; without one it waits in Proposals (no consent step – the customer already exists).
 */
export async function addProductDirect(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Policy.Create");
  const parsed = addSchema.safeParse(Object.fromEntries([...form.entries()].filter(([k]) => !k.startsWith("cf_") && !k.startsWith("bank_"))));
  if (!parsed.success) return fail(parsed.error.issues[0].message, { [String(parsed.error.issues[0].path[0])]: parsed.error.issues[0].message });
  const v = parsed.data;

  const customer = await db.customer.findFirst({ where: { id: v.customerId, tenantId: user.tenantId } });
  if (!customer) return fail("Customer not found");
  if (!canWorkOn(user, customer.ownerId)) return fail("This customer belongs to another user");
  const product = await db.product.findFirst({
    where: { id: v.productId, tenantId: user.tenantId, active: true },
    include: { schemes: { where: { active: true }, include: { rates: true } }, customFields: { orderBy: { sort: "asc" } } },
  });
  if (!product) return fail("Pick an active product");
  const scheme = product.schemes.find((s) => s.id === v.schemeId) ?? null;
  if (product.schemes.length > 0 && !scheme) return fail("Pick the scheme", { schemeId: "Required" });
  if (!product.payModes.includes(v.frequency)) return fail(`${product.name} is paid ${product.payModes.map((m) => PAY_MODE_LABEL[m].toLowerCase()).join(" or ")}`, { frequency: "Not allowed" });
  if (v.startDate > addMonths(istToday(), 1)) return fail("Date of commencement can't be more than a month ahead", { startDate: "Too far ahead" });
  // Amount / premium: needed for everything except the post office schemes (owner, 11 Nov 2026 – PLI is insurance and
  // still needs it), where blank means none (stored as 0).
  const amountOptional = isPostalInvestmentType(product.productType);
  if (!v.amount && !amountOptional) return fail("Enter the amount", { amount: "Required" });
  if (v.amount && Number(v.amount) <= 0 && !amountOptional) return fail("Amount must be more than 0", { amount: "Too small" });
  const amount = v.amount || "0";
  // RD, SSA and PPF bills are made from it, so it can't be blank once the policy number is entered.
  const billedFrom = BILLED_FROM_AMOUNT[product.productType];
  if (v.policyNumber && billedFrom && !(Number(amount) > 0)) return fail(`Enter the amount: the bills are made from it (${billedFrom})`, { amount: "Required" });
  // Mutual fund SIP: the SIP date (1–28) is required; bills fall on it.
  const sipDay = needsSipDay(product.productType, v.frequency) ? Number(v.sipDay) : null;
  if (sipDay !== null && !(Number.isInteger(sipDay) && sipDay >= 1 && sipDay <= 28)) return fail("Pick the SIP date (1–28)", { sipDay: "Required" });

  const shown = (f: string) => product.fields.includes(f);
  const needed = (f: string) => product.requiredFields.includes(f);
  const termMonths = scheme?.tenureMonths ?? v.term;
  if (needed("premiumPayingTerm") && !v.premiumPayingTerm) return fail("Enter the premium paying term", { premiumPayingTerm: "Required" });
  if (v.premiumPayingTerm && termMonths && v.premiumPayingTerm > termMonths) return fail("Premium paying term can't be longer than the term", { premiumPayingTerm: "Too long" });
  // Insurance saved straight as a policy needs DOC, sum assured, plan, premium (+ term, PPT for life) – owner, 3 Nov 2026.
  if (v.policyNumber && product.productType === "Insurance") {
    const missing = missingInsuranceDetails({
      health: isHealthCover({ invoiceRule: product.invoiceRule }), hasPlans: product.schemes.length > 0, pptShown: shown("premiumPayingTerm"),
      startDate: v.startDate, sumAssured: v.sumAssured, schemeId: scheme?.id, termMonths, premiumPayingTermMonths: v.premiumPayingTerm, premiumOk: Number(amount) > 0,
    });
    if (missing.length) {
      const field: Record<string, string> = { "sum assured": "sumAssured", term: "term", "premium paying term": "premiumPayingTerm", plan: "schemeId" };
      return fail(`Fill in before the policy number: ${missing.join(", ")}`, Object.fromEntries(missing.filter((m) => field[m]).map((m) => [field[m], "Required"])));
    }
  }

  // Post office: the holder's CIF from the post office (optional), unique within the company like on proposals.
  const firstHolderCif = isPostal(product) ? v.firstHolderCif || null : null;
  if (firstHolderCif) {
    const duplicate = await duplicateCompanyCif(db, user.tenantId, product.partner, firstHolderCif, { customerId: customer.id, mobile: customer.mobile }, "");
    if (duplicate) return { ok: false, error: `${firstHolderCif}: ${duplicateMessage(duplicate)}`, duplicate, fieldErrors: { firstHolderCif: "Already used" } };
  }

  // Joint account: an existing customer, or a new person who becomes a customer with the policy.
  const joint = v.jointAccount === "on";
  let second: { id: string; name: string; mobile: string } | null = null;
  if (joint) {
    const picked = await pickSecondHolder(db, user.tenantId, v, { customerId: customer.id, mobile: customer.mobile ?? "" });
    if ("error" in picked) return fail(picked.error, { [picked.field]: "Required" });
    second = picked.second;
  }
  const secondHolderCif = joint && isPostal(product) ? v.secondHolderCif || null : null;
  if (secondHolderCif) {
    if (secondHolderCif === firstHolderCif) return fail("The two holders can't have the same CIF", { secondHolderCif: "Same CIF" });
    const duplicate = await duplicateCompanyCif(db, user.tenantId, product.partner, secondHolderCif, second ? { customerId: second.id, mobile: second.mobile } : { mobile: v.secondHolderMobile }, "");
    if (duplicate) return { ok: false, error: `${secondHolderCif}: ${duplicateMessage(duplicate)}`, duplicate, fieldErrors: { secondHolderCif: "Already used" } };
  }

  // Nominee, custom fields and bank details, as the product asks for them in Settings.
  const extras = readExtras(form, product, true);
  if ("error" in extras) return fail(extras.error, { [extras.field]: extras.error });
  let bankDetailsEnc: string | null = null;
  if (extras.bank) {
    try {
      bankDetailsEnc = encryptJson(extras.bank);
    } catch (e) {
      if (e instanceof EncryptionKeyMissing) return fail(e.message);
      throw e;
    }
  }

  const details = {
    productType: product.productType, partner: product.partner,
    // Post office accounts show their scheme ("TD 5 years"); insurance and funds their product name.
    productName: product.productType === "Insurance" || product.productType === "MutualFund" || !scheme ? product.name : scheme.name,
    productId: product.id, schemeId: scheme?.id ?? null, secondHolderCif, frequency: v.frequency, startDate: v.startDate, sipDay, folioNo: product.productType === "MutualFund" ? v.folioNo || null : null, firstHolderCif, termMonths,
    premiumPayingTermMonths: shown("premiumPayingTerm") ? v.premiumPayingTerm : null, nominee: extras.nominee, nomineeRelation: extras.nomineeRelation,
    rateAtOpen: scheme ? rateOn(scheme.rates, v.startDate)?.rate ?? null : null,
    customValues: Object.keys(extras.customValues).length ? extras.customValues : undefined, bankDetailsEnc,
  };

  try {
    if (v.policyNumber) {
      const policy = await db.$transaction(async (tx) => {
        const secondHolderId = !joint ? null : second?.id ?? (await tx.customer.create({
          data: {
            tenantId: user.tenantId, name: v.secondHolderName, mobile: v.secondHolderMobile, ownerId: customer.ownerId,
            mobiles: { create: [{ tenantId: user.tenantId, number: v.secondHolderMobile, isWhatsApp: false, sort: 0 }] },
          },
        })).id;
        const created = await createPolicyWithSchedule(tx, {
          secondHolderId,
          tenantId: user.tenantId, customerId: customer.id, ownerId: customer.ownerId, policyNumber: v.policyNumber!, premiumAmount: amount,
          sumAssured: v.sumAssured || null, invoiceRule: product.invoiceRule, ...details,
        });
        await audit(tx, user, { entity: "Policy", entityId: created.id, action: "Create", summary: `${v.policyNumber} added directly · ${customer.name} · ${details.partner} ${details.productName}` });
        return created;
      });
      revalidatePath("/", "layout");
      return { ok: true, id: policy.id, href: `/customers/${customer.id}`, message: `${details.productName} ${v.policyNumber} added as Active` };
    }
    const { partner, ...proposalDetails } = details;
    const proposal = await db.$transaction(async (tx) => tx.proposal.create({
      data: {
        tenantId: user.tenantId, proposalNo: await nextNumber(tx, user.tenantId, "proposal"), customerId: customer.id, customerName: customer.name,
        mobile: customer.mobile, insurer: partner, premium: amount, sumInsured: v.sumAssured || null, status: "Draft", ownerId: customer.ownerId, ...proposalDetails,
        ...(joint && { jointAccount: true, secondHolderId: second?.id ?? null, ...(!second && { secondHolderName: v.secondHolderName, secondHolderMobile: v.secondHolderMobile }) }),
      },
    }));
    revalidatePath("/", "layout");
    return { ok: true, id: proposal.id, href: `/proposals/${proposal.id}`, message: `Saved as proposal ${proposal.proposalNo} – enter the policy number when it is issued` };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return fail(`Policy number ${v.policyNumber} already exists`, { policyNumber: "Duplicate" });
    throw e;
  }
}

// ── Customer details ──

const customerSchema = z.object({
  customerId: z.string().min(1),
  name: z.string().trim().min(2, "Enter the name").max(80),
  email: z.union([z.literal(""), z.email("Enter a valid email")]),
  address: z.string().trim().max(300),
  gender: z.enum(["", "Female", "Male", "Other"]),
  maritalStatus: z.enum(["", "Single", "Married"]),
});

/** Correct a customer's name, mobiles, email and address. Owner or Admin; the change log keeps the old values. */
export async function editCustomer(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Policy.Create");
  const parsed = customerSchema.safeParse({ customerId: form.get("customerId"), name: form.get("name") ?? "", email: form.get("email") ?? "", address: form.get("address") ?? "", gender: form.get("gender") ?? "", maritalStatus: form.get("maritalStatus") ?? "" });
  if (!parsed.success) return fail(parsed.error.issues[0].message, { [String(parsed.error.issues[0].path[0])]: parsed.error.issues[0].message });
  const v = parsed.data;
  const m = readMobiles(form);
  if ("error" in m) return fail(m.error, { mobile: m.error });
  const c = await db.customer.findFirst({ where: { id: v.customerId, tenantId: user.tenantId }, include: { mobiles: { orderBy: { sort: "asc" } } } });
  if (!c) return fail("Customer not found");
  if (!canWorkOn(user, c.ownerId)) return fail("This customer belongs to another user");

  // Someone else saved this customer after this form was opened (two PCs, D-02): refuse, don't overwrite.
  const opened = String(form.get("version") ?? "");
  const clash = async (tx: Pick<typeof db, "customer" | "auditLog" | "user">) => {
    const now = await tx.customer.findUniqueOrThrow({ where: { id: c.id }, include: { mobiles: { orderBy: { sort: "asc" } } } });
    if (!opened || customerVersion(now) === opened) return null;
    const last = await tx.auditLog.findFirst({ where: { entityId: c.id, entity: "Customer" }, orderBy: { createdAt: "desc" }, select: { userId: true } });
    const who = last ? (await tx.user.findUnique({ where: { id: last.userId }, select: { name: true } }))?.name : null;
    return `This customer was just changed${who ? ` by ${who}` : " by someone else"}. Close and reopen Edit details to see the latest, then make your change again.`;
  };

  const refused = await db.$transaction(async (tx) => {
    // Lock the customer row so two saves can't both pass the check.
    await tx.$executeRaw`SELECT id FROM "Customer" WHERE id = ${c.id} FOR UPDATE`;
    // Someone else holds the "editing" ticket (QA D-02): look, but no saving.
    const other = await editLockHolder(tx, c.id, user.id);
    if (other) return editLockMessage(other.holder, other.since);
    const why = await clash(tx);
    if (why) return why;
    await tx.customer.update({ where: { id: c.id }, data: { name: v.name, gender: v.gender || null, maritalStatus: v.maritalStatus || null, email: v.email || null, address: v.address || null, mobile: m.numbers[0].number } });
    await tx.customerMobile.deleteMany({ where: { customerId: c.id } });
    await tx.customerMobile.createMany({ data: m.numbers.map((n, sort) => ({ tenantId: user.tenantId, customerId: c.id, number: n.number, isWhatsApp: n.isWhatsApp, sort })) });
    const snap = (x: { name: string; gender: string | null; maritalStatus: string | null; email: string | null; address: string | null }, ms: { number: string; isWhatsApp: boolean }[]) => ({ name: x.name, gender: x.gender, maritalStatus: x.maritalStatus, mobiles: mobilesText(ms), email: x.email, address: x.address });
    const diff = changedOnly(snap(c, c.mobiles), snap({ name: v.name, gender: v.gender || null, maritalStatus: v.maritalStatus || null, email: v.email || null, address: v.address || null }, m.numbers));
    if (Object.keys(diff.after).length) await audit(tx, user, { entity: "Customer", entityId: c.id, action: "Updated", summary: `Customer ${v.name} details corrected`, ...diff });
    await releaseEditLock(tx, c.id, user.id);
    return null;
  });
  if (refused) return fail(refused);
  revalidatePath(`/customers/${c.id}`);
  revalidatePath("/customers");
  return { ok: true };
}

/** What the Edit details box shows: it holds the ticket, or who has it (and whether the user may take it over). */
export type EditingDetails = { id: string; name: string; gender: string; maritalStatus: string; email: string; address: string; mobiles: { number: string; isWhatsApp: boolean }[] };
export type EditingState = { ok: true; details: EditingDetails } | { ok: false; error: string; holder?: string; canTakeOver?: boolean };

async function editableCustomer(customerId: string) {
  const user = await authorize("Policy.Create");
  const c = await db.customer.findFirst({ where: { id: customerId, tenantId: user.tenantId }, select: { id: true, ownerId: true } });
  if (!c) return { user, c: null, error: "Customer not found" } as const;
  if (!canWorkOn(user, c.ownerId)) return { user, c: null, error: "This customer belongs to another user" } as const;
  return { user, c, error: null } as const;
}

/** The customer as saved right now: the box opens with this, not with what the page showed when it loaded. */
async function latestDetails(customerId: string): Promise<EditingDetails> {
  const c = await db.customer.findUniqueOrThrow({ where: { id: customerId }, include: { mobiles: { orderBy: { sort: "asc" } } } });
  return { id: c.id, name: c.name, gender: c.gender ?? "", maritalStatus: c.maritalStatus ?? "", email: c.email ?? "", address: c.address ?? "", mobiles: c.mobiles.map((m) => ({ number: m.number, isWhatsApp: m.isWhatsApp })) };
}

/** Edit details opened (and every minute while it stays open): take or renew the 5-minute "editing" ticket. */
export async function startEditing(customerId: string): Promise<EditingState> {
  const r = await editableCustomer(customerId);
  if (!r.c) return { ok: false, error: r.error };
  const got = await acquireEditLock(db, r.user.tenantId, r.c.id, r.user.id);
  if (got.ok) return { ok: true, details: await latestDetails(r.c.id) };
  return { ok: false, error: editLockMessage(got.holder, got.since), holder: got.holder, canTakeOver: seesAll(r.user.role) };
}

/** Save, Cancel or closing the box: give the ticket back. */
export async function stopEditing(customerId: string): Promise<void> {
  const r = await editableCustomer(customerId);
  if (!r.c) return;
  await releaseEditLock(db, r.c.id, r.user.id);
}

/** Admin / Super Admin: the person who walked away loses the ticket; it is logged. */
export async function takeOverEditing(customerId: string): Promise<EditingState> {
  const r = await editableCustomer(customerId);
  if (!r.c) return { ok: false, error: r.error };
  if (!seesAll(r.user.role)) return { ok: false, error: "Only an Admin can take over editing" };
  await db.$transaction(async (tx) => {
    const previous = await takeOverEditLock(tx, r.user.tenantId, r.c.id, r.user.id);
    await audit(tx, r.user, { entity: "Customer", entityId: r.c.id, action: "EditTakeover", summary: `Editing taken over${previous ? ` from ${previous}` : ""}` });
  });
  return { ok: true, details: await latestDetails(r.c.id) };
}

/** "Change photo" on the customer record: JPG / PNG up to 2 MB, logged. */
export async function changeCustomerPhoto(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Policy.View");
  const customerId = String(form.get("customerId") ?? "");
  const file = form.get("photo");
  const photo = file instanceof File ? file : null;
  const problem = photoProblem(photo);
  if (problem) return fail(problem, { photo: problem });
  const c = await db.customer.findFirst({ where: { id: customerId, tenantId: user.tenantId } });
  if (!c) return fail("Customer not found");
  if (!canWorkOn(user, c.ownerId)) return fail("This customer belongs to another user");
  const name = await savePhoto(photo!, c.id, c.photoPath);
  await db.$transaction(async (tx) => {
    await tx.customer.update({ where: { id: c.id }, data: { photoPath: name } });
    await audit(tx, user, { entity: "Customer", entityId: c.id, action: "Photo", summary: `${c.name}: photo${c.photoPath ? "changed" : "added"}` });
  });
  revalidatePath(`/customers/${c.id}`);
  return { ok: true };
}

const identitySchema = z.object({
  customerId: z.string().min(1),
  consent: z.string().default(""),
  pan: z.string().trim().toUpperCase().pipe(z.union([z.literal(""), z.string().regex(PAN_RE, "PAN looks like ABCDE1234F")])),
  aadhaar: z.string().transform((v) => v.replace(/[\s-]/g, "")).pipe(z.union([z.literal(""), z.string().refine(isValidAadhaar, AADHAAR_MESSAGE)])),
});

/**
 * Aadhaar / PAN on the customer page (#1): only after "Customer consent taken"; stored and shown in full, and the same
 * number may be on several customers (owner, 24 Nov 2026).
 */
export async function saveCustomerIdentity(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("PII.Edit");
  const parsed = identitySchema.safeParse({ customerId: form.get("customerId"), consent: form.get("consent") ?? "", pan: form.get("pan") ?? "", aadhaar: form.get("aadhaar") ?? "" });
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return { ok: false, error: i.message, fieldErrors: { [String(i.path[0])]: i.message } };
  }
  const { customerId, pan, aadhaar } = parsed.data;
  const res = await db.$transaction(async (tx): Promise<ActionResult> => {
    const c = await tx.customer.findFirst({ where: { id: customerId, tenantId: user.tenantId } });
    if (!c) return { ok: false, error: "Customer not found" };
    if (!canWorkOn(user, c.ownerId)) return { ok: false, error: "This customer belongs to another user" };
    const consentNow = !c.consentAt && parsed.data.consent === "on";
    if (!c.consentAt && !consentNow) return { ok: false, error: "Tick “Customer consent taken” first", fieldErrors: { consent: "Required" } };
    const consent = consentNow ? { consentAt: new Date(), consentById: user.id } : {};
    if (!pan && !aadhaar) {
      if (!consentNow) return { ok: false, error: "Enter the Aadhaar or PAN to save" };
      await tx.customer.update({ where: { id: c.id }, data: consent });
      await audit(tx, user, { entity: "Customer", entityId: c.id, action: "Consent", summary: `${c.name}: customer consent taken` });
      return { ok: true, message: "Consent recorded" };
    }
    const data = identityData(aadhaar, pan);
    await tx.customer.update({ where: { id: c.id }, data: { ...data, ...consent } });
    await audit(tx, user, {
      entity: "Customer", entityId: c.id, action: "Updated",
      summary: `${c.name}: ${[aadhaar && `Aadhaar ${fmtAadhaar(aadhaar)}`, pan && `PAN ${pan}`].filter(Boolean).join(" · ")}${consentNow ? " · consent taken" : ""}`,
    });
    return { ok: true };
  });
  if (res.ok) revalidatePath(`/customers/${customerId}`);
  return res;
}

// ── Delete ──

/**
 * Delete a customer that has no records (owner, 4 Nov 2026): no products, joint accounts, proposals, quotations,
 * receipts, payments, owner-paid slips, direct bills or E-Sevai entries. Their follow-ups, extra mobiles, photo and
 * attached files go too. `Customer.Delete` (Admin, Super Admin); type DELETE to confirm; logged.
 */
export async function deleteCustomer(customerId: string, confirmText: string): Promise<ActionResult> {
  const user = await authorize("Customer.Delete");
  if (confirmText.trim() !== "DELETE") return fail("Type DELETE to confirm");
  const res = await db.$transaction(async (tx) => {
    const c = await tx.customer.findFirst({ where: { id: customerId, tenantId: user.tenantId }, include: { _count: { select: CUSTOMER_IN_USE } } });
    if (!c) return { ok: false as const, error: "Customer not found" };
    if (!canWorkOn(user, c.ownerId)) return { ok: false as const, error: "This customer belongs to another user" };
    const reason = inUseReason(c._count);
    if (reason) return { ok: false as const, error: reason };
    const where = { tenantId: user.tenantId, ownerType: "Customer" as const, ownerId: c.id };
    const files = (await tx.attachment.findMany({ where, select: { storedName: true } })).map((f) => f.storedName);
    await tx.attachment.deleteMany({ where });
    await tx.call.deleteMany({ where: { customerId: c.id } });
    await tx.customerMobile.deleteMany({ where: { customerId: c.id } });
    await tx.customer.delete({ where: { id: c.id } });
    await audit(tx, user, { entity: "Customer", entityId: c.id, action: "Deleted", summary: `${c.name}: customer deleted (no records)` });
    return { ok: true as const, files, photo: c.photoPath, name: c.name };
  });
  if (!res.ok) return res;
  for (const f of res.files) await deleteStoredFile(f);
  if (res.photo) await deletePhoto(res.photo);
  revalidatePath("/customers");
  return { ok: true, message: `${res.name} deleted` };
}
