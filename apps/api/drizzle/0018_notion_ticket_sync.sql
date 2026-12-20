CREATE TABLE "notion_ticket_sync" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"token_sealed" text NOT NULL,
	"database_id" text NOT NULL,
	"database_title" text DEFAULT '' NOT NULL,
	"database_url" text,
	"mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_sync" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_notion_pages" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"page_id" text,
	"url" text,
	"hash" text,
	"synced_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD CONSTRAINT "notion_ticket_sync_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD CONSTRAINT "notion_ticket_sync_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notion_ticket_sync" ADD CONSTRAINT "notion_ticket_sync_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_notion_pages" ADD CONSTRAINT "ticket_notion_pages_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_notion_pages" ADD CONSTRAINT "ticket_notion_pages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;