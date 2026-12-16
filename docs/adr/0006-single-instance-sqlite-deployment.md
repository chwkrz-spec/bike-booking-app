# Run the MVP as a single-instance Node.js and SQLite monolith on Railway

Deploy the pilot and MVP as a single-instance (`numReplicas: 1`) Node.js 24 monolith on Railway (`europe-west4`) with a persistent SSD volume storing the `node:sqlite` database in `WAL` mode, protected by volume snapshots and continuous off-site WAL replication (`Litestream` to EU object storage). Keeping the in-process synchronous SQLite engine and background timers (`email_outbox` polling and Checkout Resume Link expiry timers) in one long-lived process preserves atomic `BEGIN IMMEDIATE` stock reservation across channels without a premature async PostgreSQL rewrite or serverless CPU-throttling workarounds.

Horizontal scaling remains locked to one container replica and deployments incur a brief (2–5 second) container switchover while the volume reattaches. Reopen this decision and migrate persistence to managed PostgreSQL (enabling `2+` replicas) — or move the Docker image to dedicated EU VPS infrastructure if only PaaS compute cost grows — when any of these exit triggers is reached:

- sustained `SQLITE_BUSY` write-lock contention during peak booking windows;
- a business or Partner SLA requirement for zero-downtime daytime deployments (`numReplicas >= 2`);
- separate services (such as automated KSeF invoicing workers or BI reporting tools) requiring concurrent network database access;
- PaaS compute billing consistently exceeding $50–$80 per month.
