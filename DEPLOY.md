# SignVision single-EC2 deployment

## Build on your laptop

Use an x86-64 Docker host (or Buildx with amd64 emulation). Never build these images on the 1 GB EC2:

```bash
docker compose build web api
docker pull --platform linux/amd64 redis:7-alpine
ssh ubuntu@YOUR_EC2 "mkdir -p signvision"
docker save signvision-web:latest signvision-api:latest redis:7-alpine \
  | ssh ubuntu@YOUR_EC2 "docker load"
scp compose.yaml .env.example ubuntu@YOUR_EC2:signvision/
```

The EC2 needs Docker Engine and Compose, and inbound TCP 80/443. Configure your DNS A/AAAA record to the EC2 before using a public domain.

## Prepare and start the EC2

Create 2 GB of swap once:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

In `signvision/`, copy `.env.example` to `.env`, set `DOMAIN` to your domain and replace `GROQ_API_KEY`. Keep `.env` private. Then start the prebuilt images:

```bash
cp .env.example .env
# Edit .env before starting
docker compose up -d --no-build
docker compose ps
docker compose logs -f web api
```

Caddy provisions HTTPS for a public domain. Use `DOMAIN=:80` only for local HTTP testing. API and Redis ports are internal to the Compose network.

## Rollback

Keep the previous Compose file, `.env`, and saved image archive. Restore the previous Compose file and images, then run `docker compose up -d --no-build`. Do not rebuild on the EC2.
