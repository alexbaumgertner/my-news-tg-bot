CREATE TABLE "telegram_channel_state" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "telegram_channel_state_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"source_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"last_message_id" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_channel_state_source_channel_uq" UNIQUE("source_id","channel_id")
);
--> statement-breakpoint
ALTER TABLE "telegram_channel_state" ADD CONSTRAINT "telegram_channel_state_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;