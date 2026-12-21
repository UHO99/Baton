CREATE TABLE "gitlab_links" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"base_url" text NOT NULL,
	"token_sealed" text NOT NULL,
	"gl_project_id" bigint NOT NULL,
	"full_name" text NOT NULL,
	"web_url" text NOT NULL,
	"clone_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"hook_id" bigint,
	"hook_secret_sealed" text,
	"protected" boolean DEFAULT false NOT NULL,
	"read_token_sealed" text,
	"read_token_user" text,
	"read_token_expires_at" timestamp with time zone,
	"last_webhook_at" timestamp with time zone,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gitlab_links" ADD CONSTRAINT "gitlab_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_links" ADD CONSTRAINT "gitlab_links_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_links" ADD CONSTRAINT "gitlab_links_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_links_project" ON "gitlab_links" USING btree ("base_url","gl_project_id");