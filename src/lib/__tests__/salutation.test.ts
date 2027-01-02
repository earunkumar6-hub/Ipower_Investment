import { describe, expect, it } from "vitest";
import { customerVersion } from "@/lib/customer-version";
import { salutedName } from "@/lib/salutation";

describe("receipt salutation", () => {
  it("Mr. by gender, Mrs. / Miss by marital status, the name alone otherwise", () => {
    expect(salutedName("Ganesan M", "Male")).toBe("Mr. Ganesan M");
    expect(salutedName("Kavitha S", "Female", "Married")).toBe("Mrs. Kavitha S");
    expect(salutedName("Divya R", "Female", "Single")).toBe("Miss Divya R");
    expect(salutedName("Divya R", "Female")).toBe("Divya R");
    expect(salutedName("Arjun N", null)).toBe("Arjun N");
    expect(salutedName("Arjun N", "Other")).toBe("Arjun N");
    expect(salutedName("Dr. Meena", "Female")).toBe("Dr. Meena");
    expect(salutedName("Srinivasan", "Male")).toBe("Mr. Srinivasan");
  });
  it("a change of gender counts as a change for the Edit details clash check", () => {
    const c = { name: "A", email: null, address: null, mobiles: [] };
    expect(customerVersion({ ...c, gender: "Male" })).not.toBe(customerVersion(c));
  });
});
