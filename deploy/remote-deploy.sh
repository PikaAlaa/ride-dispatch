#!/bin/bash
# Runs ON an EC2 instance, as root, through SSM Run Command (no SSH, no keys).
# Pulls the new image from ECR, restarts the containers for this tier, waits
# for the health check, and rolls back to the previous image if it fails.
#
#   remote-deploy.sh <server|client> <ecr-registry> <image-tag> [region]
set -euo pipefail
export HOME=/root
umask 077

TIER="${1:?tier}"
REGISTRY="${2:?registry}"
TAG="${3:?tag}"
REGION="${4:-us-east-1}"
SERVER_IP="${SERVER_IP:-10.0.2.10}"
DB_IP="${DB_IP:-10.0.2.20}"

mkdir -p /opt/ride

# Secrets come from SSM Parameter Store at deploy time - never from Git.
param() {
  aws ssm get-parameter --region "$REGION" --name "$1" --with-decryption \
    --query Parameter.Value --output text 2>/dev/null || true
}

logs() { # logs <group-suffix> <stream>
  echo "--log-driver awslogs --log-opt awslogs-region=$REGION --log-opt awslogs-group=/ride/$1 --log-opt awslogs-stream=$2"
}

current_image() { docker inspect -f '{{.Config.Image}}' "$1" 2>/dev/null || true; }
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = "true" ]; }

wait_healthy() {
  local name="$1" status
  for _ in $(seq 1 45); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null || echo missing)
    [ "$status" = "healthy" ] && return 0
    sleep 2
  done
  echo "!! $name did not become healthy (last status: $status)"
  docker logs --tail 30 "$name" 2>&1 || true
  return 1
}

aws ecr get-login-password --region "$REGION" |
  docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
docker network inspect ride-net >/dev/null 2>&1 || docker network create ride-net >/dev/null

start_server() { # start_server <image>
  docker rm -f ride-api ride-worker >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run -d --name ride-api --network ride-net --restart unless-stopped \
    -p 3000:3000 --env-file /opt/ride/server.env $(logs server api) "$1" >/dev/null
  # shellcheck disable=SC2046
  docker run -d --name ride-worker --network ride-net --restart unless-stopped \
    --no-healthcheck --env-file /opt/ride/server.env $(logs server worker) \
    "$1" node src/worker.js >/dev/null
}

start_client() { # start_client <image>
  docker rm -f ride-client >/dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run -d --name ride-client --network ride-net --restart unless-stopped \
    -p 80:80 -e "API_UPSTREAM=$SERVER_IP:3000" \
    -e "ASSETS_HOST=ride-assets-${REGISTRY%%.*}.s3.$REGION.amazonaws.com" $(logs client nginx) "$1" >/dev/null
}

case "$TIER" in
  server)
    IMAGE="$REGISTRY/ride-server:$TAG"
    PREVIOUS=$(current_image ride-api)
    docker pull -q "$IMAGE"

    DB_PASSWORD=$(param /ride/db/password)
    [ -n "$DB_PASSWORD" ] || { echo "!! parameter /ride/db/password is missing"; exit 1; }
    # Post-quantum receipt key (bonus). Missing parameter = feature off.
    PQ_SEED=$(param /ride/server/pq-seed)
    cat > /opt/ride/server.env <<EOF
REDIS_URL=redis://ride-redis:6379
DB_HOST=$DB_IP
DB_USER=ride
DB_NAME=ride
DB_PASSWORD=$DB_PASSWORD
APP_REGION=$REGION
APP_VERSION=$TAG
SIM_DRIVERS=25
PQ_SEED=$PQ_SEED
EOF

    # Redis keeps running across deploys (driver positions live there).
    if ! running ride-redis; then
      docker rm -f ride-redis >/dev/null 2>&1 || true
      docker run -d --name ride-redis --network ride-net --restart unless-stopped \
        redis:7-alpine >/dev/null
    fi

    start_server "$IMAGE"
    if ! wait_healthy ride-api; then
      if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$IMAGE" ]; then
        echo "!! rolling back to $PREVIOUS"
        sed -i "s/^APP_VERSION=.*/APP_VERSION=${PREVIOUS##*:}/" /opt/ride/server.env
        start_server "$PREVIOUS"
        wait_healthy ride-api || true
      fi
      exit 1
    fi
    ;;

  client)
    IMAGE="$REGISTRY/ride-client:$TAG"
    PREVIOUS=$(current_image ride-client)
    docker pull -q "$IMAGE"

    start_client "$IMAGE"
    if ! wait_healthy ride-client; then
      if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$IMAGE" ]; then
        echo "!! rolling back to $PREVIOUS"
        start_client "$PREVIOUS"
        wait_healthy ride-client || true
      fi
      exit 1
    fi

    # Cloudflare Tunnel agent (Step 4). Started only once the token exists.
    TOKEN=$(param /ride/client/tunnel-token)
    if [ -n "$TOKEN" ]; then
      printf 'TUNNEL_TOKEN=%s\n' "$TOKEN" > /opt/ride/tunnel.env
      if ! running ride-tunnel; then
        docker rm -f ride-tunnel >/dev/null 2>&1 || true
        # shellcheck disable=SC2046
        docker run -d --name ride-tunnel --network ride-net --restart unless-stopped \
          --env-file /opt/ride/tunnel.env $(logs client cloudflared) \
          cloudflare/cloudflared:latest tunnel --no-autoupdate run >/dev/null
      fi
    else
      echo "-- no /ride/client/tunnel-token yet: cloudflared not started (see Step 4)"
    fi
    ;;

  *)
    echo "unknown tier: $TIER"
    exit 2
    ;;
esac

docker image prune -f >/dev/null 2>&1 || true
echo "== $TIER deployed: $TAG"
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
