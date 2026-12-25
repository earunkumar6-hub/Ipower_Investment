import type { Tx } from "@/lib/db";

// Joint account (#12): who the second holder is. Shared by the proposal and by "Add product directly".

/** The customer whose main or extra mobile this is (oldest first). */
export function customerByMobile(tx: Pick<Tx, "customer">, tenantId: string, mobile: string) {
  return tx.customer.findFirst({ where: { tenantId, OR: [{ mobile }, { mobiles: { some: { number: mobile } } }] }, orderBy: { createdAt: "asc" } });
}

export type SecondHolderInput = { secondHolderId: string; secondHolderName: string; secondHolderMobile: string };
export type SecondHolder =
  | { error: string; field: string }
  /** `second` = an existing customer; null = a new person (name + mobile), made a customer with the policy. */
  | { second: { id: string; name: string; mobile: string } | null; message?: string };

export async function pickSecondHolder(tx: Pick<Tx, "customer">, tenantId: string, v: SecondHolderInput, first: { customerId?: string | null; mobile: string }): Promise<SecondHolder> {
  const select = { id: true, name: true, mobile: true } as const;
  let second: { id: string; name: string; mobile: string } | null = null;
  let message: string | undefined;
  if (v.secondHolderId) {
    second = await tx.customer.findFirst({ where: { id: v.secondHolderId, tenantId }, select });
    if (!second) return { error: "Pick the second holder again", field: "secondHolderId" };
  } else {
    if (!v.secondHolderName && !v.secondHolderMobile) return { error: "Pick the second holder, or untick Joint account", field: "secondHolderId" };
    if (v.secondHolderName.length < 2) return { error: "Enter the second holder's name", field: "secondHolderName" };
    if (!v.secondHolderMobile) return { error: "Enter the second holder's mobile", field: "secondHolderMobile" };
    if (v.secondHolderMobile === first.mobile) return { error: "That is the first holder's mobile", field: "secondHolderMobile" };
    const match = await customerByMobile(tx, tenantId, v.secondHolderMobile);
    if (match) {
      second = { id: match.id, name: match.name, mobile: match.mobile ?? v.secondHolderMobile };
      message = `This mobile belongs to customer ${match.name}; linked them as the second holder`;
    }
  }
  if (second && second.id === first.customerId) return { error: "The second holder can't be the first holder", field: "secondHolderId" };
  return { second, message };
}
