# SignVision deployment

## Build images off the EC2

Use an x86-64 Docker host (or Buildx with amd64 emulation). Do not build on the 1 GB EC2.

```bash
docker compose build web api
docker pull --platform linux/amd64 redis:7-alpine
docker save signvision-web:latest signvision-api:latest redis:7-alpine \
  | ssh ubuntu@YOUR_EC2 "docker load"
scp compose.yaml .env.example ubuntu@YOUR_EC2:signvision/
```

Before using a public domain, point its DNS A record to the EC2 and allow inbound TCP 80/443.

## Prepare and start the EC2

Create 2 GB swap once:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

On the EC2, copy `.env.example` to `.env`, set `DOMAIN` and a private `GROQ_API_KEY`, then start the already loaded images:

```bash
cp .env.example .env
# Edit .env without sharing or committing it.
docker compose up -d --no-build
docker compose ps
docker compose logs -f web api
```

Caddy provisions HTTPS for a public domain. Use `DOMAIN=:80` only for local HTTP smoke tests. API and Redis ports are internal to Compose and are not published.

## Android APK

After deployment, set the GitHub repository variable `VITE_API_URL` to `https://YOUR_DOMAIN/api`. Push to `capacitor-app` or run the **Build SignVision Android APK** workflow with the URL as `api_url`; download `SignVision-debug-apk` from the run's Artifacts. The APK contains the local sign files; CWASA still needs its CDN.

## Rollback

Keep the previous Compose file and image archive. Restore them and run `docker compose up -d --no-build`. Do not rebuild on the EC2.
