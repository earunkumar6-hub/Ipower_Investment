-- Nominee relationship (Spouse, Son … or typed under Other).
ALTER TABLE "Policy" ADD COLUMN "nomineeRelation" TEXT;
ALTER TABLE "Proposal" ADD COLUMN "nomineeRelation" TEXT;
