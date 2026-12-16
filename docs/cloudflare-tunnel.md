# Optional Cloudflare Tunnel Setup

Cloudflare Tunnel (`cloudflared`) lets you publish a home or NAS PicPeak installation over HTTPS without opening router ports, managing dynamic DNS, or provisioning TLS certificates. It also works behind Carrier-Grade NAT (CGNAT).

This setup is **strictly optional** and disabled by default.

## Privacy & Trust Trade-Off

Cloudflare terminates TLS at its edge and proxies requests through the tunnel to your PicPeak container. **Cloudflare can see all traffic in transit**, including login credentials, session cookies, gallery metadata, and photo/video bytes. If you require end-to-end encryption directly between clients and your server, use a standard reverse proxy (such as Caddy, Traefik, or Nginx with Let's Encrypt) instead.

---

## 1. Create a Tunnel in Cloudflare Zero Trust

1. Open the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/) and go to **Networks → Tunnels**.
2. Click **Create a tunnel**, choose **Cloudflared**, and give it a name (e.g. `picpeak`).
3. Copy the tunnel token shown under **Install and run a connector** (you only need the token string, not the full `cloudflared` command).
4. Under the tunnel's **Public Hostname** tab, add a hostname:
   - **Subdomain / Domain:** e.g. `gallery.example.com`
   - **Service Type:** `HTTP`
   - **URL:**
     - Standard `docker-compose.production.yml`: `frontend:80`
     - All-in-one (`aio`) container on the same Docker network: `picpeak:80` (or `host.docker.internal:3000` if running `cloudflared` separately)

---

## 2. Configure `.env` and Start the Profile

Add the following to your `.env` file alongside `docker-compose.production.yml`:

```env
# Enable the optional cloudflared service
COMPOSE_PROFILES=cloudflare
CLOUDFLARE_TUNNEL_TOKEN=<paste-your-tunnel-token>

# Public HTTPS address and proxy settings
FRONTEND_URL=https://gallery.example.com
TRUST_PROXY=2
COOKIE_SECURE=true

# Optional: bind the host port to loopback only since traffic enters via the tunnel
PICPEAK_BIND_ADDRESS=127.0.0.1
```

> **Why `TRUST_PROXY=2`?** Requests pass through two proxies before reaching the PicPeak backend: Cloudflare's edge (`cloudflared`) and the internal `frontend` Nginx container. Setting `TRUST_PROXY=2` ensures rate limiting and audit logs see the visitor's real IP rather than `cloudflared`'s Docker bridge address.
>
> If you also enable another profile (such as `updater` or `clamav`), list them comma-separated: `COMPOSE_PROFILES=cloudflare,updater`.

Start or update the stack:

```bash
docker compose -f docker-compose.production.yml up -d
```

Verify that `picpeak-cloudflared` is connected:

```bash
docker logs --tail 20 picpeak-cloudflared
```

---

## 3. Operational Limits & Practical Notes

- **100 MB per-request upload limit (Cloudflare Free/Pro):** Cloudflare enforces a 100 MB maximum HTTP request body size on Free and Pro plans. Requests larger than 100 MB fail with HTTP `413` at Cloudflare before reaching PicPeak. Keep PicPeak's **Max upload batch size** at or below `95 MB` (the default) and rely on PicPeak's chunked upload path for large videos and high-resolution sets.
- **100-second origin idle timeout (`524`):** Cloudflare closes proxied HTTP requests if the origin sends no data for 100 seconds. On slower NAS or Raspberry Pi hardware, very large on-the-fly ZIP downloads can hit this limit; leaving pre-built gallery ZIP caching enabled avoids it.
- **Home upload bandwidth & thumbnail caching:** Because PicPeak gallery endpoints are authenticated, Cloudflare does not cache `/api/gallery/...` image responses at its edge by default. Every gallery page load still pulls thumbnails and previews over your home ISP's upload connection unless you pair PicPeak with external S3-compatible / Cloudflare R2 storage.
- **Token handling:** The compose service passes the token via the `TUNNEL_TOKEN` environment variable rather than a `--token` CLI argument so it does not appear in process listings.

---

## Disabling the Tunnel

Remove `cloudflare` from `COMPOSE_PROFILES` in `.env` (or unset `COMPOSE_PROFILES`) and run:

```bash
docker compose -f docker-compose.production.yml up -d --remove-orphans
```
