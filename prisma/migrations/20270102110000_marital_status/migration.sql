-- Receipts print "Mrs." or "Miss" by marital status (owner, 2 Jan 2027). Nothing to copy: it was never recorded.
CREATE TYPE "MaritalStatus" AS ENUM ('Single', 'Married');
ALTER TABLE "Lead" ADD COLUMN "maritalStatus" "MaritalStatus";
ALTER TABLE "Customer" ADD COLUMN "maritalStatus" "MaritalStatus";
