-- D-222: how an agent replies (tone, length, chat or email, sign-off, guidance), saved from the
-- Configuration tab. Existing agents keep the default style ({} reads as the defaults).
ALTER TABLE "agents" ADD COLUMN "reply_style" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_reply_style_check" CHECK (jsonb_typeof("agents"."reply_style") = 'object');--> statement-breakpoint
GRANT UPDATE (reply_style) ON agents TO weir_app;
