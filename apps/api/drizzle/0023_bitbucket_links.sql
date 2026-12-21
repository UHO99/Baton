CREATE TABLE "bitbucket_links" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"token_sealed" text NOT NULL,
	"email_sealed" text,
	"workspace" text NOT NULL,
	"repo_slug" text NOT NULL,
	"repo_uuid" text NOT NULL,
	"full_name" text NOT NULL,
	"web_url" text NOT NULL,
	"clone_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"hook_uuid" text,
	"hook_secret_sealed" text,
	"restriction_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_webhook_at" timestamp with time zone,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bitbucket_links" ADD CONSTRAINT "bitbucket_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bitbucket_links" ADD CONSTRAINT "bitbucket_links_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bitbucket_links" ADD CONSTRAINT "bitbucket_links_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bitbucket_links_repo" ON "bitbucket_links" USING btree ("repo_uuid");