-- The journal of the changes a HIP-3 DEX went through (listed, halted, resumed, fee scale, growth mode, roles, caps,
-- stake). Nothing upstream keeps them. Written by the HIP-3 events tracker only when a change held for the
-- confirmation time; `time` is the minute the change was first seen in, so a replay of the same change is the same
-- row and the unique key refuses it. About ten rows a day, no retention.
CREATE TABLE "hip3_dex_event" (
    "id" BIGSERIAL NOT NULL,
    "time" TIMESTAMPTZ(3) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL,
    "dex" VARCHAR(32) NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "from_value" VARCHAR(64),
    "to_value" VARCHAR(64),
    "source" VARCHAR(16) NOT NULL,

    CONSTRAINT "hip3_dex_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "hip3_dex_event_dex_kind_time_key" ON "hip3_dex_event"("dex", "kind", "time");

-- "The events of this DEX": one range of this index, newest first.
CREATE INDEX "hip3_dex_event_dex_time_idx" ON "hip3_dex_event"("dex", "time");
