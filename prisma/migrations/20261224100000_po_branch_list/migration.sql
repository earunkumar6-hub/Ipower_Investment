-- Post office branch: from a required custom field on the post office products to a list kept in Settings →
-- Dropdown values, picked on the proposal (owner, 24 Dec 2026). The branches already offered move into the list;
-- values saved on policies and proposals (customValues) are untouched.
INSERT INTO "DropdownOption" ("id", "tenantId", "list", "value", "sort")
SELECT md5(random()::text || clock_timestamp()::text || x."tenantId" || x.value), x."tenantId", 'postOfficeBranch', x.value, x.sort
FROM (
  SELECT p."tenantId", o.value, min(o.ord)::int AS sort
  FROM "ProductCustomField" f
  JOIN "Product" p ON p.id = f."productId"
  CROSS JOIN LATERAL unnest(f.options) WITH ORDINALITY AS o(value, ord)
  WHERE lower(f.label) = 'post office branch'
  GROUP BY p."tenantId", o.value
) x;

DELETE FROM "ProductCustomField" WHERE lower(label) = 'post office branch';
