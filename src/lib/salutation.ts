import type { Gender, MaritalStatus } from "@prisma/client";

/**
 * "Mr. Ganesan M" / "Mrs. Kavitha S" (married) / "Miss Divya R" (single) on receipts. The name alone when we don't know
 * which – gender not recorded, or a woman's marital status not recorded – or a title is already typed.
 */
export function salutedName(name: string, gender: Gender | null | undefined, maritalStatus?: MaritalStatus | null) {
  const title = gender === "Male" ? "Mr." : gender === "Female" ? (maritalStatus === "Married" ? "Mrs." : maritalStatus === "Single" ? "Miss" : "") : "";
  if (!title || /^(mr|mrs|ms|miss|dr|smt|shri|sri|thiru|tmt)\b/i.test(name.trim())) return name;
  return `${title} ${name}`;
}
