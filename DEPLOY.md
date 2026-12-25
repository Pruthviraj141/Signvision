# SignVision deployment

## First deployment

Build the web app on the PC with `cd web && npm ci && npm run build` (its `prebuild` script exports the browser classifier using Python with `joblib` and `scikit-learn`). The PC Docker daemon is unavailable for this deployment, so copy the deployment files, `backend/`, `data/Initial-sigml-files/`, and `web/dist/` to `/opt/signvision`; the EC2 build does not run npm. If a PC Docker daemon is available in another setup, build amd64 images there and transfer them with `docker save | ssh ... docker load`.

Install Docker Engine/Compose on the EC2 host. Create 2 GB swap once:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Create a clean private `.env` from `.env.example`, set `DOMAIN` and the Groq key, and run `chmod 600 .env`. Never copy a local `.env`, PEM, or signing key.

Build and start the three services on the server (use `--no-build` instead if images were transferred):

```bash
cd /opt/signvision
REVISION=the-40-character-commit-sha-copied-from-the-PC
SOURCE_REVISION="$REVISION" IMAGE_TAG="$REVISION" docker compose up -d --build --wait
docker compose ps
docker compose logs -f web api redis
```

Only Caddy publishes ports 80/443. Keep the `caddy_data` volume for certificate persistence. If certificate issuance is rate-limited, stop and resolve that before retrying.

## Updates and rollback

Pushes to `main` run backend tests, build both images in GitHub Actions, and publish commit-SHA plus `latest` tags to GHCR. After both packages are public, the EC2 systemd timer checks for new image revisions every two minutes. It switches to the revision recorded in the image labels and rolls back to the last healthy revision if Compose health checks fail.

View timer logs with `journalctl -u signvision-deploy.service`. To roll back manually, set `IMAGE_TAG` to the previous commit SHA and run `docker compose up -d --wait`. Do not run `docker compose down -v`.

The timer updates images only. Changes to `compose.yaml`, `.env`, Caddy/server settings, systemd files, or deployment scripts must be copied and applied deliberately on the EC2 host; they are not synchronized by image pulls.

## Android

Set the repository variable `VITE_API_URL` to `https://YOUR_DOMAIN/api`, then run the `Build SignVision Android APK` workflow on `main` and download its `SignVision-debug-apk` artifact. Uninstall the previous debug APK before installing the new one. CWASA requires its CDN, so the app is not fully offline.
