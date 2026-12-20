CREATE TABLE "spec_notion_pages" (
	"spec_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"page_id" text NOT NULL,
	"url" text,
	"hash" text,
	"synced_at" timestamp with time zone,
	"notified_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "import_tickets" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "import_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "pulled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "pull_error" text;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_database_id" text;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_database_title" text;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_database_url" text;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_mapping" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_submit_status" text;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_status_options" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_import_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD COLUMN "spec_pulled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ticket_notion_pages" ADD COLUMN "notion_status" text;--> statement-breakpoint
ALTER TABLE "ticket_notion_pages" ADD COLUMN "body_managed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "ticket_notion_pages" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "spec_notion_pages" ADD CONSTRAINT "spec_notion_pages_spec_id_specs_id_fk" FOREIGN KEY ("spec_id") REFERENCES "public"."specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_notion_pages" ADD CONSTRAINT "spec_notion_pages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "spec_notion_pages_page" ON "spec_notion_pages" USING btree ("project_id","page_id");