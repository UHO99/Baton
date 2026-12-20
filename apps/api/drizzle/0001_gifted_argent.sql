ALTER TABLE "spec_drafts" ADD COLUMN "answers" jsonb;--> statement-breakpoint
ALTER TABLE "spec_drafts" ADD COLUMN "based_on_draft_id" uuid;