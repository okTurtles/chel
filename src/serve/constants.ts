export const CREDITS_WORKER_TASK_TIME_INTERVAL = 300e3
export const OWNER_SIZE_TOTAL_WORKER_TASK_TIME_INTERVAL = 30e3

// Rate: How many credits are charged per byte stored per second.
// Using BigInt for precision. Using 'picocredits' so that ~1k 'credits' cover
// about 100MiB for a period of one year, while allowing granularity and precision.
export const PICOCREDITS_PER_BYTESECOND = BigInt(10)

export const MEGABYTE = 1048576

// Hard ceiling on the size of a `POST /event` request body, enforced by
// middleware before the route handler runs (see `src/serve/routes.ts`).
// `server.signup.maxFirstMessageBytes` cannot usefully exceed it, so it is
// bounded by this value both when validating `chel.toml` (see
// `src/validateConfig.ts`) and when reading the setting at startup.
export const MAX_EVENT_BODY_BYTES = MEGABYTE
