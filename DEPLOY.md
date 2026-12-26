# FekoYaha Deployment Guide

## Cloudflare Deployment

### Prerequisites

1. **Cloudflare Account** - [Create one free](https://dash.cloudflare.com/sign-up)
2. **Wrangler CLI** (already installed in project)

### Step 1: Login to Cloudflare

```bash
npx wrangler login
```

This opens a browser to authenticate.

### Step 2: Create R2 Bucket

```bash
npx wrangler r2 bucket create fekoyaha-files
```

### Step 3: Create KV Namespace (the admin's list of rooms)

```bash
npx wrangler kv namespace create KV
```

Copy the ID from output and update `wrangler.toml`:
```toml
[[kv_namespaces]]
binding = "KV"
id = "YOUR_KV_ID_HERE"
```

### Step 4: Deploy

```bash
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
```

When the frontend changed too, deploy the Worker **before** pushing to `main`.
Pushing publishes the frontend right away, and it can need the new Worker.

Your app will be live at: `https://fekoyaha.<your-subdomain>.workers.dev`

### Custom Domain (Optional)

1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com)
2. Workers & Pages → Your Worker → Triggers
3. Add Custom Domain

---

## Architecture: two parts

FekoYaha is deployed in two pieces:

- **Frontend** (this repo's `app/`, built with Vite to `dist/`) is a static
  React site hosted on **GitHub Pages**. It deploys automatically on push to
  `main` via `.github/workflows/deploy.yml`, and talks to the backend over
  HTTPS + WebSocket.
- **Backend** (`src/`) runs on **Cloudflare Workers** with Durable Objects
  (rooms), R2 (files) and KV (room tracking). Deploy it with `npm run deploy`.

The frontend finds the backend automatically: `localhost` uses a local
`wrangler dev`, production uses the Worker URL (see `app/lib/config.ts`).

---

## Limits

Anyone can use the site without signing in, so these keep it inside
Cloudflare's free plan. They count per visitor address where it says so.

| What | Limit | Where |
|---|---|---|
| Stored files | 4 GB in all, 1 GB per room, deleted after 7 days | `src/budget.ts` |
| Uploads | 100 MB per file, 500 MB a day per address, 4 GB a day in all | `src/files.ts`, `src/budget.ts` |
| Messages | 10,000 characters; the newest 1,000 (or 1.8 MB) are kept | `src/room.ts` |
| Sending | 20 at once, then one every 2 seconds; 300 a minute per address | `src/room.ts`, `wrangler.toml` |
| People | 200 connections per room | `src/room.ts` |
| PINs | 6 to 32 characters; 100 wrong ones an hour per room | `src/room.ts` |
| Joining; creating, uploading, PINs, admin | 120; 30 each, a minute per address | `wrangler.toml` |

R2's free 10 GB is for every bucket on the account together. If your other
buckets hold more than 3 GB, lower `MAX_TOTAL_BYTES` in `src/budget.ts`.

The first upload after a deploy starts the daily clean-up, which deletes files
that are older than 7 days. Files from before 26 December 2026 are kept
(`KEPT_BEFORE` in `src/budget.ts`). Don't add an R2 lifecycle rule for the
bucket, because it would delete those too.

On the Workers Paid plan a flood of requests can still cost money. Set a spend
limit for Workers and Durable Objects in the dashboard's billing settings; R2 and
KV don't have one.

---

## Environment Variables

For production, you can add secrets:

```bash
npx wrangler secret put SECRET_NAME
```
