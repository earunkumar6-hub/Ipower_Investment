-- Customers carry a gender for "Mr." / "Mrs." on receipts (owner, 2 Jan 2027).
ALTER TABLE "Customer" ADD COLUMN "gender" "Gender";

-- Existing customers: take it from their lead, else their latest e-Sevai entry – only when name AND mobile agree
-- (family members share numbers).
UPDATE "Customer" c SET "gender" = (
  SELECT l."gender" FROM "Lead" l
  JOIN "LeadMobile" lm ON lm."leadId" = l."id"
  JOIN "CustomerMobile" cm ON cm."number" = lm."number" AND cm."customerId" = c."id"
  WHERE l."tenantId" = c."tenantId" AND l."gender" IS NOT NULL AND lower(trim(l."name")) = lower(trim(c."name"))
  ORDER BY l."createdAt" DESC LIMIT 1
);

UPDATE "Customer" c SET "gender" = (
  SELECT s."gender" FROM "ServiceTransaction" s
  WHERE s."customerId" = c."id" AND s."gender" IS NOT NULL AND lower(trim(s."customerName")) = lower(trim(c."name"))
  ORDER BY s."createdAt" DESC LIMIT 1
) WHERE c."gender" IS NULL;
