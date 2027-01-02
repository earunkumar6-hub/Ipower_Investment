"use server";

import { Frequency, Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/app/(app)/leads/actions";
import { db, type Tx } from "@/lib/db";
import { advanceStage, canActOn } from "@/lib/leads";
import { createPolicyWithSchedule } from "@/lib/policies";
import { BILLED_FROM_AMOUNT, isHealthCover, isPostal, isPostalInvestmentType, missingInsuranceDetails, needsSipDay, rateOn } from "@/lib/products";
import { audit } from "@/lib/audit";
import { decryptJson, EncryptionKeyMissing, encryptJson } from "@/lib/crypto";
import { resolveDropdown } from "@/lib/dropdowns";
import { customerByMobile, pickSecondHolder } from "@/lib/holders";
import { readExtras } from "@/lib/product-extras";
import { AADHAAR_MESSAGE, isValidAadhaar, type Duplicate, duplicateCompanyCif, duplicateMessage, aadhaarText, fmtAadhaar, identityData, PAN_RE, panText } from "@/lib/identity";
import { maskMobile } from "@/lib/lead-labels";
import { authorize, type SessionUser } from "@/lib/session";
import { PO_BRANCH, policyNumberLabel } from "./labels";

/** Refuses an issue inside its transaction, rolling back everything written so far. */
class IssueRefused extends Error {
  constructor(message: string, public duplicate?: Duplicate) {
    super(message);
  }
}

async function loadProposal(tx: Tx, user: SessionUser, proposalId: string) {
  const p = await tx.proposal.findFirst({
    where: { id: proposalId, tenantId: user.tenantId },
    include: { quotation: true },
  });
  if (!p) return { error: "Proposal not found" } as const;
  if (!canActOn(user, p.ownerId)) return { error: "This proposal belongs to another user" } as const;
  return { p } as const;
}

const kycSchema = z.object({
  consent: z.string().default(""), // "on" = "Customer consent taken" ticked
  pan: z.string().trim().toUpperCase().pipe(z.union([z.literal(""), z.string().regex(PAN_RE, "PAN looks like ABCDE1234F")])),
  aadhaar: z.string().transform((v) => v.replace(/[\s-]/g, "")).pipe(z.union([z.literal(""), z.string().refine(isValidAadhaar, AADHAAR_MESSAGE)])),
});

/**
 * #1: Aadhaar / PAN can be saved only once "Customer consent taken" is ticked (who / when recorded). Both stay optional.
 * Stored and shown in full, and a number may repeat across customers (owner, 24 Nov 2026). Editable until the policy is issued.
 */
export async function saveKyc(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("PII.Edit");
  const proposalId = String(form.get("proposalId"));
  const parsed = kycSchema.safeParse({ consent: form.get("consent") ?? "", pan: form.get("pan") ?? "", aadhaar: form.get("aadhaar") ?? "" });
  const res = await db.$transaction(async (tx): Promise<ActionResult> => {
    const r = await loadProposal(tx, user, proposalId);
    if ("error" in r) return { ok: false, error: r.error };
    const { p } = r;
    if (p.status === "Issued") return { ok: false, error: "Policy already issued" };
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return { ok: false, error: i.message, fieldErrors: { [String(i.path[0])]: i.message } };
    }
    const { pan, aadhaar } = parsed.data;
    const consentNow = !p.consentAt && parsed.data.consent === "on";
    if (!p.consentAt && !consentNow) return { ok: false, error: "Tick “Customer consent taken” first", fieldErrors: { consent: "Required" } };
    const consent = consentNow ? { consentAt: new Date(), consentById: user.id } : {};
    if (!pan && !aadhaar) {
      if (!consentNow) return { ok: false, error: "Enter the Aadhaar or PAN to save (both are optional)" };
      await tx.proposal.update({ where: { id: p.id }, data: consent });
      await audit(tx, user, { entity: "Proposal", entityId: p.id, action: "Consent", summary: `${p.proposalNo}: customer consent taken` });
      return { ok: true, message: "Consent recorded" };
    }
    const data = identityData(aadhaar, pan);
    await tx.proposal.update({ where: { id: p.id }, data: { ...data, ...consent } });
    await audit(tx, user, {
      entity: "Proposal", entityId: p.id, action: "Updated",
      summary: `${p.proposalNo}: ${[aadhaar && `Aadhaar ${fmtAadhaar(aadhaar)}`, pan && `PAN ${pan}`].filter(Boolean).join(" · ")}${consentNow ? " · consent taken" : ""}`,
    });
    return { ok: true };
  });
  revalidatePath(`/proposals/${proposalId}`);
  return res;
}

const years = z.string().trim().regex(/^(\d{1,2}(\.5)?)?$/, "Years must be a number like 5 or 2.5").transform((v) => (v ? Math.round(Number(v) * 12) : null));

const detailsSchema = z.object({
  proposalId: z.string(),
  frequency: z.enum(Frequency, "Pick the pay mode"),
  term: years,
  premiumPayingTerm: years,
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the start date").transform((v) => new Date(`${v}T00:00:00Z`)),
  schemeId: z.string().default(""),
  sipDay: z.string().default(""),
  // Premium and sum assured can be corrected on the proposal (sent only by the proposal screen; absent = keep).
  // Checked after the proposal is loaded: RD, TD, KVP, NSC, SCSS and MIS may leave it blank (owner, 10 Nov 2026).
  premium: z.string().trim().optional(),
  sumInsured: z.union([z.literal(""), z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "Enter the sum assured as an amount")]).optional(),
});

/** Pay mode, term, start date and premium paying term – used to build the renewal schedule when the policy number comes. */
export async function savePolicyDetails(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Proposal.Create");
  const parsed = detailsSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const v = parsed.data;
  if (v.premiumPayingTerm && v.term && v.premiumPayingTerm > v.term) return { ok: false, error: "Premium paying term can't be longer than the term" };
  const res = await db.$transaction(async (tx) => {
    const r = await loadProposal(tx, user, v.proposalId);
    if ("error" in r) return { ok: false, error: r.error };
    if (r.p.status === "Issued") return { ok: false, error: "Policy already issued" };
    // Premium: blank means none for every post office scheme (stored as 0), an amount above 0 for everything else (PLI included).
    let premium: string | undefined;
    if (v.premium !== undefined) {
      const optional = isPostalInvestmentType(r.p.productType);
      if (!/^\d+(\.\d{1,2})?$/.test(v.premium) && !(optional && v.premium === "")) return { ok: false, error: optional ? "Enter the amount" : "Enter the premium" };
      if (!optional && Number(v.premium) <= 0) return { ok: false, error: "Premium must be more than 0" };
      premium = v.premium || "0";
    }
    const scheme = v.schemeId && r.p.productId ? await tx.scheme.findFirst({ where: { id: v.schemeId, productId: r.p.productId } }) : null;
    if (v.schemeId && !scheme) return { ok: false, error: "Pick a scheme of this product" };
    // Mutual fund SIP: the day of the month it is debited (1–28) is required; nothing else keeps one.
    const sip = needsSipDay(r.p.productType, v.frequency);
    const sipDay = sip ? Number(v.sipDay) : null;
    if (sip && !(Number.isInteger(sipDay) && sipDay! >= 1 && sipDay! <= 28)) return { ok: false, error: "Pick the SIP date (1–28)" };
    await tx.proposal.update({
      where: { id: r.p.id },
      data: { sipDay, ...(premium !== undefined && { premium }), ...(v.sumInsured !== undefined && { sumInsured: v.sumInsured || null }), frequency: v.frequency, termMonths: v.term ?? scheme?.tenureMonths ?? null, startDate: v.startDate, premiumPayingTermMonths: v.premiumPayingTerm, ...(scheme && { schemeId: scheme.id }) },
    });
    await audit(tx, user, { entity: "Proposal", entityId: r.p.id, action: "Details", summary: `Proposal ${r.p.proposalNo}: policy details saved (${v.frequency}${premium !== undefined ? `, ${premium}` : ""})` });
    return { ok: true };
  });
  revalidatePath(`/proposals/${v.proposalId}`);
  return res;
}

const issueSchema = z.object({
  proposalId: z.string(),
  policyNumber: z.string().trim().toUpperCase().min(4, "Enter the full policy / account number (at least 4 characters)").max(40),
});

/**
 * The policy number turns the proposal into a customer policy with its renewal schedule (pay mode, term and
 * start date from the proposal). Only the pay mode and start date are needed first; OTP consent, Aadhaar / PAN and
 * KYC documents are not required (owner, 20 Oct 2026).
 */
export async function issuePolicy(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Policy.Create");
  const parsed = issueSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const { proposalId, policyNumber } = parsed.data;
  let numberLabel = "Policy number"; // "Account number" for post office schemes, once the proposal is loaded

  try {
    const res = await db.$transaction(async (tx) => {
      const r = await loadProposal(tx, user, proposalId);
      if ("error" in r) return { ok: false, error: r.error };
      const { p } = r;
      numberLabel = policyNumberLabel(p.productType);
      if (p.status === "Issued") return { ok: false, error: "Policy already issued" };
      if (!p.frequency || !p.startDate) return { ok: false, error: "Save the pay mode and start date first" };
      if (needsSipDay(p.productType, p.frequency) && !p.sipDay) return { ok: false, error: "Save the SIP date first" };
      // RD, SSA and PPF bills are made from the premium, so it can't be left blank once the policy number is entered.
      const billedFrom = BILLED_FROM_AMOUNT[p.productType];
      if (billedFrom && !p.premium.gt(0)) return { ok: false, error: `Fill in before the ${policyNumberLabel(p.productType).toLowerCase()}: amount (${billedFrom})` };
      if (p.productType === "Insurance") {
        // Insurance: DOC, sum assured, plan, premium (+ term and premium paying term for life cover) before the number.
        const plan = p.productId ? await tx.product.findUnique({ where: { id: p.productId }, include: { schemes: { where: { active: true }, select: { id: true } } } }) : null;
        const category = p.quotationItemId ? (await tx.quotationItem.findUnique({ where: { id: p.quotationItemId }, select: { category: true } }))?.category : null;
        const missing = missingInsuranceDetails({
          health: isHealthCover({ invoiceRule: plan?.invoiceRule, category }), hasPlans: !!plan?.schemes.length, pptShown: !plan || plan.fields.includes("premiumPayingTerm"),
          startDate: p.startDate, sumAssured: p.sumInsured, schemeId: p.schemeId, termMonths: p.termMonths, premiumPayingTermMonths: p.premiumPayingTermMonths, premiumOk: p.premium.gt(0),
        });
        if (missing.length) return { ok: false, error: `Fill in before the policy number: ${missing.join(", ")}` };
      }

      // One person, many policies: reuse the customer by id, else by any of their mobile numbers.
      const lead = p.quotation?.leadId ? await tx.lead.findUnique({ where: { id: p.quotation.leadId }, include: { mobiles: { orderBy: { sort: "asc" } } } }) : null;
      // Gender is taken on the lead; it follows the person onto the customer record (not onto a differently named relative).
      const sameAsLead = !!lead && lead.name.trim().toLowerCase() === p.customerName.trim().toLowerCase();
      const gender = sameAsLead ? lead.gender : null, maritalStatus = sameAsLead ? lead.maritalStatus : null;
      const customer =
        (p.customerId && (await tx.customer.findFirst({ where: { id: p.customerId, tenantId: user.tenantId } }))) ||
        (await tx.customer.findFirst({ where: { tenantId: user.tenantId, mobiles: { some: { number: p.mobile } } } })) ||
        (await tx.customer.create({
          data: {
            tenantId: user.tenantId, name: p.customerName, gender, maritalStatus, mobile: p.mobile, ownerId: p.ownerId, email: lead?.email, address: lead?.address,
            mobiles: {
              create: (lead?.mobiles.length ? lead.mobiles : [{ number: p.mobile, isWhatsApp: false }])
                .map((m, sort) => ({ tenantId: user.tenantId, number: m.number, isWhatsApp: m.isWhatsApp, sort })),
            },
          },
        }));
      // An existing customer record gets whatever it still lacks.
      if (customer.name.trim().toLowerCase() === p.customerName.trim().toLowerCase() && ((gender && !customer.gender) || (maritalStatus && !customer.maritalStatus))) {
        await tx.customer.update({ where: { id: customer.id }, data: { gender: customer.gender ?? gender, maritalStatus: customer.maritalStatus ?? maritalStatus } });
      }
      // Joint account: the second holder is the customer picked, else the customer with that mobile, else a new one.
      let secondHolderId: string | null = null;
      if (p.jointAccount) {
        const second =
          (p.secondHolderId && (await tx.customer.findFirst({ where: { id: p.secondHolderId, tenantId: user.tenantId } }))) ||
          (p.secondHolderMobile && (await customerByMobile(tx, user.tenantId, p.secondHolderMobile))) ||
          (p.secondHolderName && p.secondHolderMobile
            ? await tx.customer.create({
                data: {
                  tenantId: user.tenantId, name: p.secondHolderName, mobile: p.secondHolderMobile, ownerId: p.ownerId,
                  mobiles: { create: [{ tenantId: user.tenantId, number: p.secondHolderMobile, isWhatsApp: false, sort: 0 }] },
                },
              })
            : null);
        // Thrown, not returned, so a first-holder customer created above is rolled back too.
        if (!second) throw new IssueRefused("Pick the second holder, or untick Joint account");
        if (second.id === customer.id) throw new IssueRefused("The second holder can't be the first holder");
        secondHolderId = second.id;
      }
      // Aadhaar / PAN are optional; copy whichever was entered, never over a different one. Records saved before 24 Nov 2026
      // may only have the fingerprint, so those are compared by it.
      const differs = (a: string | null, b: string | null, ha: string | null, hb: string | null) => (a && b ? a !== b : !!ha && !!hb && ha !== hb);
      if (differs(p.aadhaarNo, customer.aadhaarNo, p.aadhaarHash, customer.aadhaarHash)) {
        throw new IssueRefused(`The Aadhaar on this proposal doesn't match ${customer.name}'s (${aadhaarText(customer.aadhaarNo, customer.aadhaarLast4)}); correct it first`);
      }
      if (differs(p.panNo, customer.panNo, p.panHash, customer.panHash)) throw new IssueRefused(`The PAN on this proposal doesn't match ${customer.name}'s (${panText(customer.panNo, customer.panMasked)}); correct it first`);
      if (p.panMasked || p.aadhaarLast4 || p.consentAt) {
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            panMasked: p.panMasked ?? customer.panMasked, aadhaarLast4: p.aadhaarLast4 ?? customer.aadhaarLast4,
            ...(p.aadhaarNo && { aadhaarNo: p.aadhaarNo }),
            ...(p.panNo && { panNo: p.panNo }),
            ...(p.consentAt && !customer.consentAt && { consentAt: p.consentAt, consentById: p.consentById }),
          },
        });
      }

      const product = p.productId ? await tx.product.findUnique({ where: { id: p.productId } }) : null;
      const scheme = p.schemeId ? await tx.scheme.findUnique({ where: { id: p.schemeId }, include: { rates: true } }) : null;
      const policy = await createPolicyWithSchedule(tx, {
        tenantId: user.tenantId, customerId: customer.id, secondHolderId, ownerId: p.ownerId, proposalId: p.id, policyNumber,
        firstHolderCif: p.firstHolderCif, secondHolderCif: p.jointAccount ? p.secondHolderCif : null, folioNo: p.productType === "MutualFund" ? p.folioNo : null,
        productType: p.productType, partner: p.insurer, productName: p.productName, productId: p.productId, schemeId: p.schemeId,
        premiumAmount: p.premium, frequency: p.frequency, startDate: p.startDate, sipDay: needsSipDay(p.productType, p.frequency) ? p.sipDay : null, termMonths: p.termMonths, sumAssured: p.sumInsured,
        premiumPayingTermMonths: p.premiumPayingTermMonths, nominee: p.nominee, nomineeRelation: p.nomineeRelation, customValues: (p.customValues ?? undefined) as Prisma.InputJsonValue | undefined,
        bankDetailsEnc: p.bankDetailsEnc, rateAtOpen: p.rateAtOpen ?? (scheme ? rateOn(scheme.rates, p.startDate)?.rate : null), invoiceRule: product?.invoiceRule,
      });
      await tx.proposal.update({ where: { id: p.id }, data: { status: "Issued", policyNumber, customerId: customer.id, secondHolderId } });
      await audit(tx, user, { entity: "Policy", entityId: policy.id, action: "Issue", summary: `${policyNumber} issued from proposal ${p.proposalNo} · ${customer.name} · ${p.insurer} ${p.productName}` });
      if (p.quotation?.leadId) await advanceStage(tx, p.quotation.leadId, "Customer");
      return { ok: true, id: customer.id };
    });
    revalidatePath("/", "layout");
    return res;
  } catch (e) {
    if (e instanceof IssueRefused) return { ok: false, error: e.message, duplicate: e.duplicate };
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return { ok: false, error: `${numberLabel} ${policyNumber} already exists` };
    }
    throw e;
  }
}

/**
 * The proposal's one Save (owner, 3 Nov 2026), in order: policy details, account holders, Aadhaar / PAN, then – when a
 * policy number is typed – issue. Each part is saved by its own action (same checks and change log as before) and
 * the first refusal stops the rest; parts saved before it stay saved. Details are skipped while the start date and
 * the policy number are both blank, so holders and Aadhaar / PAN can be saved early.
 */
export async function saveProposal(prev: ActionResult, form: FormData): Promise<ActionResult> {
  const text = (k: string) => String(form.get(k) ?? "").trim();
  // Mutual funds have no policy number box: the folio number issues them, and the policy is numbered
  // FOLIO-proposal no. so several SIPs can share one folio (owner, 6 Nov 2026).
  const folio = text("folioNo").toUpperCase();
  if (!text("policyNumber") && folio) {
    const user = await authorize("Proposal.Create");
    const mf = await db.proposal.findFirst({ where: { id: text("proposalId"), tenantId: user.tenantId, productType: "MutualFund", status: { not: "Issued" } }, select: { proposalNo: true } });
    if (mf) form.set("policyNumber", `${folio}-${mf.proposalNo}`);
  }
  const issuing = !!text("policyNumber");
  const saved: string[] = [];
  const stop = (r: ActionResult): ActionResult => ({ ...r, error: saved.length ? `${r.error} (${saved.join(" and ")} saved)` : r.error });
  const notes: string[] = [];

  // Insurance with a policy number: name every missing detail at once, from what is typed, before saving anything.
  if (issuing) {
    const user = await authorize("Proposal.Create");
    const p = await db.proposal.findFirst({
      where: { id: text("proposalId"), tenantId: user.tenantId, productType: "Insurance", status: { not: "Issued" } },
      include: { product: { include: { schemes: { where: { active: true }, select: { id: true, tenureMonths: true } } } }, quotationItem: { select: { category: true } } },
    });
    if (p) {
      const scheme = p.product?.schemes.find((s) => s.id === text("schemeId"));
      const missing = missingInsuranceDetails({
        health: isHealthCover({ invoiceRule: p.product?.invoiceRule, category: p.quotationItem?.category }), hasPlans: !!p.product?.schemes.length,
        pptShown: !p.product || p.product.fields.includes("premiumPayingTerm"),
        startDate: text("startDate"), sumAssured: form.has("sumInsured") ? text("sumInsured") : p.sumInsured, schemeId: scheme?.id,
        termMonths: text("term") || scheme?.tenureMonths, premiumPayingTermMonths: text("premiumPayingTerm"), premiumOk: form.has("premium") ? Number(text("premium")) > 0 : p.premium.gt(0),
      });
      if (missing.length) return { ok: false, error: `Fill in before the policy number: ${missing.join(", ")}` };
    }
  }

  if (text("startDate") || issuing) {
    const r = await savePolicyDetails(prev, form);
    if (!r.ok) return stop(r);
    saved.push("policy details");
  }
  if (form.has("extras")) {
    const r = await saveProductFields(form, issuing);
    if (!r.ok) return stop(r);
    saved.push("product details");
  }
  if (form.has("jointAccount")) {
    const r = await saveJointAccount(prev, form);
    if (!r.ok) return stop(r);
    if (r.message) notes.push(r.message);
    saved.push("account holders");
  }
  if (text("aadhaar") || text("pan") || form.get("consent") === "on") {
    const r = await saveKyc(prev, form);
    if (!r.ok) return stop(r);
    if (r.message === "Consent recorded" && !text("aadhaar") && !text("pan")) notes.push("Consent recorded");
    saved.push("Aadhaar / PAN");
  }
  if (!issuing) {
    // Folio number (mutual funds), account number (post office schemes) or policy number.
    const user = await authorize("Proposal.Create");
    const kind = await db.proposal.findFirst({ where: { id: text("proposalId"), tenantId: user.tenantId }, select: { productType: true } });
    const number = policyNumberLabel(kind?.productType).toLowerCase();
    const where = text("startDate") ? `it stays in Proposals until the ${number} is entered` : `add the start date before the ${number}`;
    return { ok: true, message: [`Proposal saved – ${where}`, ...notes].join(". ") };
  }
  const issued = await issuePolicy(prev, form);
  return issued.ok ? { ...issued, message: "Policy issued; customer and renewals created" } : stop({ ...issued, error: `Policy not issued: ${issued.error}` });
}

/**
 * What the product asks for in Settings (nominee, custom fields, bank details) and, for a post office scheme, the
 * branch. A required one may be left blank until the policy number is entered.
 */
async function saveProductFields(form: FormData, issuing: boolean): Promise<ActionResult> {
  const user = await authorize("Proposal.Create");
  const proposalId = String(form.get("proposalId") ?? "");
  return db.$transaction(async (tx): Promise<ActionResult> => {
    const r = await loadProposal(tx, user, proposalId);
    if ("error" in r) return { ok: false, error: r.error };
    const { p } = r;
    if (p.status === "Issued") return { ok: false, error: "Policy already issued" };
    const product = p.productId ? await tx.product.findUnique({ where: { id: p.productId }, include: { customFields: { orderBy: { sort: "asc" } } } }) : null;

    const before = (p.customValues ?? {}) as Record<string, string | number>;
    const savedBank = p.bankDetailsEnc ? decryptJson<Record<string, string>>(p.bankDetailsEnc) : null;
    // A proposal without a catalogue product keeps what it has; only the post office branch applies to it.
    const extras = product ? readExtras(form, product, issuing, savedBank) : null;
    if (extras && "error" in extras) return { ok: false, error: extras.error, fieldErrors: { [extras.field]: extras.error } };

    const values = { ...before };
    for (const f of product?.customFields ?? []) delete values[f.label];
    Object.assign(values, extras?.customValues);
    if (form.has("poBranch")) {
      delete values[PO_BRANCH];
      const picked = String(form.get("poBranch"));
      if (picked && picked === before[PO_BRANCH]) values[PO_BRANCH] = picked; // kept even if since removed from the list
      else if (picked) {
        const branch = await resolveDropdown(tx, user, "postOfficeBranch", picked, String(form.get("poBranchOther") ?? ""));
        if ("error" in branch) return { ok: false, error: branch.error };
        values[PO_BRANCH] = branch.value;
      }
    }

    const data: Prisma.ProposalUpdateInput = {};
    const changed: string[] = [];
    if (JSON.stringify(Object.entries(values).sort()) !== JSON.stringify(Object.entries(before).sort())) {
      data.customValues = values;
      changed.push("product fields");
    }
    if (extras && product?.fields.includes("nominee") && (extras.nominee !== p.nominee || extras.nomineeRelation !== p.nomineeRelation)) {
      Object.assign(data, { nominee: extras.nominee, nomineeRelation: extras.nomineeRelation });
      changed.push("nominee");
    }
    if (extras?.bank && JSON.stringify(Object.entries(extras.bank).sort()) !== JSON.stringify(Object.entries(savedBank ?? {}).sort())) {
      try {
        data.bankDetailsEnc = encryptJson(extras.bank);
      } catch (e) {
        if (e instanceof EncryptionKeyMissing) return { ok: false, error: e.message };
        throw e;
      }
      changed.push("bank details");
    }
    if (changed.length) {
      await tx.proposal.update({ where: { id: p.id }, data });
      await audit(tx, user, { entity: "Proposal", entityId: p.id, action: "Updated", summary: `${p.proposalNo}: ${changed.join(", ")} saved` });
    }
    return { ok: true };
  });
}

const jointSchema = z.object({
  proposalId: z.string().min(1),
  jointAccount: z.enum(["on", "off"]),
  secondHolderId: z.string().trim().default(""),
  secondHolderName: z.string().trim().max(80).default(""),
  secondHolderMobile: z.union([z.literal(""), z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a 10-digit mobile number")]).default(""),
  // CIFs given by the post office / insurer to each holder (optional until issued, typed like the policy number)
  firstHolderCif: z.string().trim().toUpperCase().max(40, "CIF is too long").default(""),
  secondHolderCif: z.string().trim().toUpperCase().max(40, "CIF is too long").default(""),
  folioNo: z.string().trim().toUpperCase().max(40, "Folio number is too long").default(""), // mutual funds only
});

/**
 * Account holders: the holder's CIF from the company (single or joint), and for a joint account (#12):
 * the proposal's customer is the first holder; the second is an existing customer, or a new
 * person (name + mobile) – a customer with that mobile is linked instead. Editable until the policy is issued; logged.
 */
export async function saveJointAccount(_: ActionResult, form: FormData): Promise<ActionResult> {
  const user = await authorize("Proposal.Create");
  const parsed = jointSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return { ok: false, error: i.message, fieldErrors: { [String(i.path[0])]: i.message } };
  }
  const v = parsed.data;
  const res = await db.$transaction(async (tx): Promise<ActionResult> => {
    const r = await loadProposal(tx, user, v.proposalId);
    if ("error" in r) return { ok: false, error: r.error };
    const { p } = r;
    if (p.status === "Issued") return { ok: false, error: "Policy already issued; the holders can't be changed here" };
    // Company CIFs only for post office products; a folio only for mutual funds (owner, 3 Nov 2026). Values already
    // stored on other products are kept as they are.
    const postal = isPostal({ productType: p.productType, partner: p.insurer });
    if (!postal) Object.assign(v, { firstHolderCif: p.firstHolderCif ?? "", secondHolderCif: p.secondHolderCif ?? "" });
    const folioNo = p.productType === "MutualFund" ? v.folioNo || null : p.folioNo;
    const folioText = p.productType === "MutualFund" ? ` · folio ${folioNo ?? "—"}` : "";

    // The company CIF belongs to one person per company (Post Office, LIC…).
    const firstPerson = { customerId: p.customerId ?? (await customerByMobile(tx, user.tenantId, p.mobile))?.id, mobile: p.mobile };
    if (postal && v.firstHolderCif) {
      const duplicate = await duplicateCompanyCif(tx, user.tenantId, p.insurer, v.firstHolderCif, firstPerson, p.id);
      if (duplicate) return { ok: false, error: `${v.firstHolderCif}: ${duplicateMessage(duplicate)}`, duplicate, fieldErrors: { firstHolderCif: "Already used" } };
    }

    if (v.jointAccount === "off") {
      // Single holder: only the holder's CIF from the company is kept.
      const cif = v.firstHolderCif || null;
      if (!p.jointAccount && p.firstHolderCif === cif && p.folioNo === folioNo) return { ok: true };
      await tx.proposal.update({ where: { id: p.id }, data: { jointAccount: false, secondHolderId: null, secondHolderName: null, secondHolderMobile: null, firstHolderCif: cif, secondHolderCif: postal ? null : p.secondHolderCif, folioNo } });
      await audit(tx, user, {
        entity: "Proposal", entityId: p.id, action: "Updated",
        summary: `${p.proposalNo}: ${[p.jointAccount && "joint account removed", postal && `holder CIF ${cif ?? "—"}`].filter(Boolean).join(" · ") || "account holders"}${folioText}`,
        before: { cif: p.firstHolderCif, folio: p.folioNo }, after: { cif, folio: folioNo },
      });
      return { ok: true };
    }

    const picked = await pickSecondHolder(tx, user.tenantId, v, { customerId: p.customerId, mobile: p.mobile });
    if ("error" in picked) return { ok: false, error: picked.error, fieldErrors: { [picked.field]: "Required" } };
    const { second, message } = picked;
    const unchanged = p.jointAccount && (p.firstHolderCif ?? "") === v.firstHolderCif && (p.secondHolderCif ?? "") === v.secondHolderCif && p.folioNo === folioNo
      && (second ? p.secondHolderId === second.id : !p.secondHolderId && p.secondHolderName === v.secondHolderName && p.secondHolderMobile === v.secondHolderMobile);
    if (unchanged) return { ok: true, message }; // nothing to save or log

    if (v.firstHolderCif && v.firstHolderCif === v.secondHolderCif) return { ok: false, error: "The two holders can't have the same CIF", fieldErrors: { secondHolderCif: "Same CIF" } };
    if (postal && v.secondHolderCif) {
      const secondPerson = second ? { customerId: second.id, mobile: second.mobile } : { mobile: v.secondHolderMobile };
      const duplicate = await duplicateCompanyCif(tx, user.tenantId, p.insurer, v.secondHolderCif, secondPerson, p.id);
      if (duplicate) return { ok: false, error: `${v.secondHolderCif}: ${duplicateMessage(duplicate)}`, duplicate, fieldErrors: { secondHolderCif: "Already used" } };
    }
    const cifs = { firstHolderCif: v.firstHolderCif || null, secondHolderCif: v.secondHolderCif || null, folioNo };
    await tx.proposal.update({
      where: { id: p.id },
      data: second
        ? { jointAccount: true, secondHolderId: second.id, secondHolderName: null, secondHolderMobile: null, ...cifs }
        : { jointAccount: true, secondHolderId: null, secondHolderName: v.secondHolderName, secondHolderMobile: v.secondHolderMobile, ...cifs },
    });
    await audit(tx, user, {
      entity: "Proposal", entityId: p.id, action: "Updated",
      summary: `${p.proposalNo}: joint account – second holder ${second ? second.name : `${v.secondHolderName} (new customer on issue)`}`
        + (postal ? ` · company CIFs ${v.firstHolderCif || "—"} / ${v.secondHolderCif || "—"}` : "") + folioText,
    });
    return { ok: true, message };
  });
  if (res.ok) revalidatePath(`/proposals/${v.proposalId}`);
  return res;
}

/** Second-holder picker: customers matching a name or mobile (mobile shown in full). */
export async function searchCustomers(q: string): Promise<{ id: string; name: string; cifNo: string; mobile: string }[]> {
  const user = await authorize("Proposal.Create");
  const text = q.trim();
  if (text.length < 2) return [];
  const rows = await db.customer.findMany({
    where: {
      tenantId: user.tenantId,
      OR: [{ name: { contains: text, mode: "insensitive" } }, { mobile: { contains: text } }, { mobiles: { some: { number: { contains: text } } } }],
    },
    select: { id: true, name: true, cifNo: true, mobile: true },
    orderBy: { name: "asc" },
    take: 8,
  });
  return rows.map((c) => ({ ...c, mobile: maskMobile(c.mobile) }));
}
