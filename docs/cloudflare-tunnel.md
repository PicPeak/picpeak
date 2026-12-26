# Optional Cloudflare Tunnel Setup

Cloudflare Tunnel (`cloudflared`) lets you publish a home or NAS PicPeak installation over HTTPS without opening router ports, managing dynamic DNS, or provisioning TLS certificates. It also works behind Carrier-Grade NAT (CGNAT).

This setup is **strictly optional** and disabled by default.

## Prerequisites

- A domain name whose DNS is managed by Cloudflare (Cloudflare's Free plan works).
- A Cloudflare Zero Trust account (free tier available).

## Privacy & Trust Trade-Off

Cloudflare terminates TLS at its edge and proxies requests through the tunnel to your PicPeak container. **Cloudflare can see all traffic in transit**, including login credentials, session cookies, gallery metadata, and photo/video bytes. If you require end-to-end encryption directly between clients and your server, use a standard reverse proxy (such as Caddy, Traefik, or Nginx with Let's Encrypt) instead.

---

## Option A: Standard Compose (`docker-compose.production.yml`)

### 1. Create the tunnel in Cloudflare Zero Trust

1. Open the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/) and go to **Networks → Tunnels**.
2. Click **Create a tunnel**, choose **Cloudflared**, and name it (e.g. `picpeak`).
3. On the **Install and run a connector** screen, copy only the long tunnel token string (not the full `cloudflared` command).
4. On the **Public Hostname** tab, add a route:
   - **Subdomain / Domain:** e.g. `gallery.example.com`
   - **Service Type:** `HTTP`
   - **URL:** `frontend:80`
   - *Important:* Use `frontend:80`, **not** `localhost:3000`. Inside Docker, `localhost` refers to the `cloudflared` container itself, whereas `frontend:80` reaches PicPeak's Nginx container over `picpeak-network`.

### 2. Configure `.env` and start the profile

Add the following to your `.env` file alongside `docker-compose.production.yml`:

```env
# Enable the optional cloudflared service
COMPOSE_PROFILES=cloudflare
CLOUDFLARE_TUNNEL_TOKEN=<paste-your-tunnel-token>

# Public HTTPS address and proxy settings
FRONTEND_URL=https://gallery.example.com
TRUST_PROXY=2
COOKIE_SECURE=true

# Optional: keep port 3000 bound to loopback only since traffic enters via the tunnel
PICPEAK_BIND_ADDRESS=127.0.0.1
```

> **Why `TRUST_PROXY=2`?** Requests pass through two proxies before reaching the PicPeak backend: Cloudflare's edge (`cloudflared`) and PicPeak's internal `frontend` Nginx container (which already preserves `X-Forwarded-Proto` and appends `X-Forwarded-For`). Setting `TRUST_PROXY=2` ensures rate limiting and audit logs record the visitor's real IP rather than `cloudflared`'s internal Docker address.
>
> **HSTS:** Leave `ENABLE_HSTS=false` (the default) if you manage HSTS in Cloudflare's SSL/TLS settings, to avoid duplicate `Strict-Transport-Security` headers.
>
> **Multiple profiles:** If you also use `updater` or `clamav`, list them comma-separated: `COMPOSE_PROFILES=cloudflare,updater`.

Start or update the stack:

```bash
docker compose -f docker-compose.production.yml up -d
```

---

## Option B: All-in-One (`aio`) Container (NAS Installs)

If you run the single-container `ghcr.io/picpeak/picpeak/aio` image on a NAS (Synology, TrueNAS, Unraid, etc.), run `cloudflared` on the same Docker network and point the Cloudflare Public Hostname to `http://picpeak:3000`:

```yaml
services:
  picpeak:
    image: ghcr.io/picpeak/picpeak/aio:main
    container_name: picpeak
    environment:
      - FRONTEND_URL=https://gallery.example.com
      - TRUST_PROXY=1
      - COOKIE_SECURE=true
    volumes:
      - ./data:/data
    restart: unless-stopped

  cloudflared:
    image: cloudflare/cloudflared:2026.12.0
    container_name: picpeak-cloudflared
    command: tunnel --no-autoupdate run
    environment:
      - TUNNEL_TOKEN=${CLOUDFLARE_TUNNEL_TOKEN}
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    depends_on:
      - picpeak
    restart: unless-stopped
```

> **Why `TRUST_PROXY=1` for AIO?** Unlike the multi-container Compose stack, the all-in-one container serves the frontend and API directly from Node on port `3000` with no internal Nginx container, so Cloudflare Tunnel (`cloudflared`) is the single proxy hop in front of PicPeak.
>
> **Setting the token on a NAS:** Put `CLOUDFLARE_TUNNEL_TOKEN=<your-token>` in a `.env` file alongside the compose file, or enter `TUNNEL_TOKEN` directly in your NAS container manager's environment variables UI.

---

## 3. Verify Your Setup

1. **Tunnel connected:**
   ```bash
   docker logs --tail 20 picpeak-cloudflared
   ```
   Look for `Registered tunnel connection` lines (usually 4 connections across Cloudflare edge locations).
2. **Health check over HTTPS:** Open `https://gallery.example.com/api/health` in a browser — it should return HTTP `200`.
3. **Deployment diagnostics (`picpeak doctor`):** Run the built-in health check to verify `FRONTEND_URL`, `TRUST_PROXY`, `COOKIE_SECURE`, and `/api/health`:
   ```bash
   # Compose:
   docker exec picpeak-backend picpeak doctor
   # All-in-One (AIO):
   docker exec picpeak picpeak doctor
   ```
4. **Real client IP:** Log in to PicPeak and check **Admin → Activity** (or backend logs) to confirm your public IP is recorded rather than a `172.x.x.x` Docker IP.

---

## 4. Operational Limits & Troubleshooting

- **100 MB per-request upload limit (Cloudflare Free/Pro):** Cloudflare enforces a 100 MB maximum HTTP request body size on Free and Pro plans; larger single requests fail with HTTP `413` at Cloudflare before reaching PicPeak. Keep PicPeak's **Max upload batch size** at or below `95 MB` (the default) and rely on PicPeak's chunked upload path for large videos and high-resolution sets.
- **100-second origin idle timeout (`524`):** Cloudflare closes proxied HTTP requests if the origin sends no data for 100 seconds. On slower NAS or Raspberry Pi hardware, very large on-the-fly ZIP downloads can hit this limit; keeping pre-built gallery ZIP caching enabled avoids it.
- **Home upload bandwidth & thumbnail caching:** Because PicPeak gallery endpoints are authenticated, Cloudflare does not cache `/api/gallery/...` image responses at its edge by default. Gallery page loads still pull thumbnails and previews over your home ISP's upload connection unless paired with external S3-compatible / Cloudflare R2 storage.
- **`502 Bad Gateway` right after setup:** Usually means the Cloudflare Public Hostname points to `localhost:3000` instead of `frontend:80` (or `picpeak:3000` for AIO), or the `frontend` container is still starting up.
- **Login loop / session not sticking:** Confirm `FRONTEND_URL` starts with `https://` and matches the exact Cloudflare hostname, and `COOKIE_SECURE=true` is set.
- **Token handling:** The compose service passes the token via `TUNNEL_TOKEN` (not a `--token` CLI flag) so it does not appear in process listings, and runs with a read-only root filesystem and all Linux capabilities dropped.

---

## Disabling the Tunnel

Remove `cloudflare` from `COMPOSE_PROFILES` in `.env` (or unset `COMPOSE_PROFILES`) and run:

```bash
docker compose -f docker-compose.production.yml up -d --remove-orphans
```
