ALTER TABLE "knowledge_chunks" ALTER COLUMN "embedding" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ALTER COLUMN "embedding_model" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ALTER COLUMN "embedding_dimensions" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_embedding_all_or_none_check" CHECK (("knowledge_chunks"."embedding" is null) = ("knowledge_chunks"."embedding_model" is null) and ("knowledge_chunks"."embedding" is null) = ("knowledge_chunks"."embedding_dimensions" is null));