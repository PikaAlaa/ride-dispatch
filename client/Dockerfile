# Client tier: static rider app + reverse proxy to the API.
FROM nginx:stable-alpine

# The official image renders *.template files with envsubst at start-up.
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY public/ /usr/share/nginx/html/

# Address of the server tier, e.g. "server:3000" (compose) or "10.0.2.10:3000" (EC2).
ENV API_UPSTREAM=server:3000
# S3 endpoint that holds the site images. Empty = use the built-in fallback image.
ENV ASSETS_HOST=""

EXPOSE 80

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1/healthz"]
