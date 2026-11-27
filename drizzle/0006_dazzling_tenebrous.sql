CREATE TABLE `aiProviderQuota` (
	`providerKey` varchar(96) NOT NULL,
	`dayKey` int NOT NULL,
	`requests` int NOT NULL DEFAULT 0,
	`promptTokens` bigint NOT NULL DEFAULT 0,
	`completionTokens` bigint NOT NULL DEFAULT 0,
	`rateLimited` int NOT NULL DEFAULT 0,
	`cooldownUntil` bigint NOT NULL DEFAULT 0,
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `aiProviderQuota_providerKey_dayKey_pk` PRIMARY KEY(`providerKey`,`dayKey`)
);
--> statement-breakpoint
CREATE TABLE `rateLimitCounters` (
	`bucketKey` varchar(64) NOT NULL,
	`policy` varchar(32) NOT NULL,
	`w0Start` bigint NOT NULL DEFAULT 0,
	`w0Count` int NOT NULL DEFAULT 0,
	`w1Start` bigint NOT NULL DEFAULT 0,
	`w1Count` int NOT NULL DEFAULT 0,
	`w2Start` bigint NOT NULL DEFAULT 0,
	`w2Count` int NOT NULL DEFAULT 0,
	`expiresAt` bigint NOT NULL,
	CONSTRAINT `rateLimitCounters_bucketKey` PRIMARY KEY(`bucketKey`)
);
--> statement-breakpoint
CREATE TABLE `rateLimitSlots` (
	`bucketKey` varchar(64) NOT NULL,
	`slot` int NOT NULL,
	`token` varchar(36),
	`expiresAtMs` bigint NOT NULL DEFAULT 0,
	CONSTRAINT `rateLimitSlots_bucketKey_slot_pk` PRIMARY KEY(`bucketKey`,`slot`)
);
--> statement-breakpoint
CREATE INDEX `rate_limit_counters_expires_idx` ON `rateLimitCounters` (`expiresAt`);--> statement-breakpoint
CREATE INDEX `rate_limit_slots_expires_idx` ON `rateLimitSlots` (`expiresAtMs`);