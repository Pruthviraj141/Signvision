#!/usr/bin/env bash
set -Eeuo pipefail

cd /opt/signvision
api_image=ghcr.io/pruthviraj141/signvision-api
web_image=ghcr.io/pruthviraj141/signvision-web
state_file=/var/lib/signvision/last-good-revision

docker pull "${api_image}:latest"
docker pull "${web_image}:latest"

new_revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "${api_image}:latest")"
web_revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "${web_image}:latest")"
if [[ ! "$new_revision" =~ ^[0-9a-f]{40}$ || "$new_revision" != "$web_revision" ]]; then
    echo "Latest API and web image revisions are missing or inconsistent." >&2
    exit 1
fi

previous_revision=""
if [[ -r "$state_file" ]]; then
    previous_revision="$(<"$state_file")"
else
    current_api="$(docker compose images -q api | head -n 1)"
    if [[ -n "$current_api" ]]; then
        previous_revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$current_api" 2>/dev/null || true)"
    fi
fi

docker tag "${api_image}:latest" "${api_image}:${new_revision}"
docker tag "${web_image}:latest" "${web_image}:${new_revision}"
if ! IMAGE_TAG="$new_revision" docker compose up -d --wait; then
    if [[ "$previous_revision" =~ ^[0-9a-f]{40}$ ]]; then
        echo "New revision unhealthy; restoring ${previous_revision}." >&2
        IMAGE_TAG="$previous_revision" docker compose up -d --wait
    else
        echo "New revision unhealthy and no previous revision is available." >&2
    fi
    exit 1
fi

install -d -m 0755 "$(dirname "$state_file")"
printf '%s\n' "$new_revision" > "$state_file"

for image in "$api_image" "$web_image"; do
    while IFS= read -r tag; do
        [[ -z "$tag" || "$tag" == "latest" || "$tag" == "$new_revision" || "$tag" == "$previous_revision" ]] && continue
        docker image rm "${image}:${tag}" >/dev/null
    done < <(docker image ls "$image" --format '{{.Tag}}')
done

echo "Deployed revision ${new_revision}."
