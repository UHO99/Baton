CREATE TABLE "azure_links" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"base_url" text NOT NULL,
	"token_sealed" text NOT NULL,
	"ado_project_id" text NOT NULL,
	"ado_project" text NOT NULL,
	"repo_id" text NOT NULL,
	"repo_name" text NOT NULL,
	"full_name" text NOT NULL,
	"web_url" text NOT NULL,
	"clone_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"hook_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hook_secret_sealed" text,
	"policy_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_webhook_at" timestamp with time zone,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "azure_links" ADD CONSTRAINT "azure_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "azure_links" ADD CONSTRAINT "azure_links_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "azure_links" ADD CONSTRAINT "azure_links_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "azure_links_repo" ON "azure_links" USING btree ("base_url","repo_id");