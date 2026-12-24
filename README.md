# Dispatch26 — ride-hailing & real-time driver dispatch (prototype)

ECE4307 Cloud Computing — final project, case study 26.
A small, working mock of a ride-hailing backend, built to be deployed on AWS
with least-privilege IAM, a jump server, GitHub Actions CI/CD and Cloudflare
Zero-Trust protection.

| Tier | What it is | Runs on |
|---|---|---|
| Client | Rider web app + ops page, nginx reverse proxy | `ride-client` EC2 (public subnet) |
| Server | Dispatch API + payment worker (Node.js), Redis GEO index | `ride-server` EC2 (private subnet) |
| Database | PostgreSQL 16 (trips, payments, receipts) | `ride-db` EC2 (private subnet) |
| Jump | SSH / Session Manager entry point to the private tier | `ride-jump` EC2 (public subnet) |

What the mock shows from the case study:

- **Geospatial matching** — drivers report every 4 s into a Redis GEO index; `GEOSEARCH` finds the nearest free driver.
- **Trip & dynamic pricing** — ETA, fare estimate and a zone-based surge multiplier (demand ÷ supply).
- **Payments & receipts** — trip completion returns immediately; a queue worker bills the card and writes the receipt (retries + dead-letter list).
- **Bonus: post-quantum decryption** — receipts are sealed with ML-KEM-768 + AES-256-GCM before they reach PostgreSQL and decrypted by the API on read (`server/src/pqc.js`).
- **Bonus: S3 + Lambda** — site images come from a private S3 bucket; a Lambda function emails an alert on server errors or a map outage (`infra/05-bonus.sh`).
- **Platform** — circuit breaker around the map API, masked phone numbers, per-route latency with the caller's country.

## Run it on your laptop

```bash
docker compose up -d --build --wait
./scripts/smoke.sh http://localhost:8080     # 12 checks, one full ride
open http://localhost:8080                   # rider app  (/admin = ops page)
docker compose down -v
```

Unit tests only: `cd server && npm ci && npm test`

## Deploy it on AWS (CloudShell, admin IAM user, us-east-1)

```bash
git clone https://github.com/<owner>/<repo>.git && cd <repo>
chmod +x infra/*.sh deploy/*.sh scripts/*.sh && cd infra
./01-iam.sh                                  # Step 1: groups, users, scoped policies, instance roles
MY_IP=<your public IP> ./02-network.sh       # Step 2: VPC, subnets, NAT, security groups
./03-compute.sh                              # Step 2: ECR, logs, DB password, 4 instances
(cd .. && ./deploy/release.sh)               # first deploy + smoke test
./04-github-oidc.sh <owner> <repo>           # Step 3: keyless deploy role for GitHub Actions
ALERT_EMAIL=<you@example.com> ./05-bonus.sh  # Bonus: post-quantum key, S3 images, Lambda alert
# ... Cloudflare (Step 4) and monitoring (Step 5): see the Implementation Guide
./99-cleanup.sh --with-iam                   # Step 5: delete everything
```

## Layout

```
client/     nginx + static rider app            server/   API, worker, unit tests
deploy/     release.sh, ssm-run.sh, remote-deploy.sh (runs on the instances)
infra/      numbered AWS CLI scripts, IAM policies, first-boot scripts
scripts/    smoke.sh (CI), attacks.sh (WAF test), load.sh (monitoring traffic)
.github/    CI/CD workflow
```

## Security notes

- No AWS access keys anywhere: people use IAM users in scoped groups, servers use instance roles, GitHub uses OIDC.
- Secrets (database password, tunnel token, post-quantum key seed) live in SSM Parameter Store and are read at deploy time.
- Run `scripts/attacks.sh` only against your own domain.
