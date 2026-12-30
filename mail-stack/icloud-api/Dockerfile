ARG DOCKER_HUB_MIRROR=docker.m.daocloud.io

FROM ${DOCKER_HUB_MIRROR}/library/postgres:17-alpine AS postgres-runtime

ARG ALPINE_MIRROR=mirrors.aliyun.com
RUN sed -i "s#dl-cdn.alpinelinux.org#${ALPINE_MIRROR}#g" /etc/apk/repositories \
    && apk add --no-cache util-linux

COPY docker/postgres-entrypoint.sh /usr/local/bin/icloud-api-postgres-entrypoint
COPY docker/postgres-persist-credentials.sh /docker-entrypoint-initdb.d/001-icloud-api-persist-credentials.sh
RUN sed -i 's/\r$//' \
        /usr/local/bin/icloud-api-postgres-entrypoint \
        /docker-entrypoint-initdb.d/001-icloud-api-persist-credentials.sh \
    && chmod 755 \
        /usr/local/bin/icloud-api-postgres-entrypoint \
        /docker-entrypoint-initdb.d/001-icloud-api-persist-credentials.sh

ENTRYPOINT ["/usr/local/bin/icloud-api-postgres-entrypoint"]
CMD ["postgres"]

FROM ${DOCKER_HUB_MIRROR}/library/golang:1.26-alpine AS go-builder

ARG GOPROXY=https://goproxy.cn
ENV GOPROXY=${GOPROXY} \
    GOTOOLCHAIN=local

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build \
    -trimpath \
    -ldflags="-s -w" \
    -o /out/icloud-api \
    ./cmd/icloud-api
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/mail-prune ./cmd/mail-prune
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/mail-check ./cmd/mail-check

FROM ${DOCKER_HUB_MIRROR}/library/alpine:3.22 AS runtime

ARG ALPINE_MIRROR=mirrors.aliyun.com
RUN sed -i "s#dl-cdn.alpinelinux.org#${ALPINE_MIRROR}#g" /etc/apk/repositories \
    && apk add --no-cache ca-certificates tzdata util-linux \
    && addgroup -S -g 10001 app \
    && adduser -S -D -H -u 10001 -G app app \
    && mkdir -p /app/data /app/keys /app/mail-archive /app/viewer \
    && chmod 700 /app/data /app/keys /app/mail-archive /app/viewer \
    && chown -R app:app /app

WORKDIR /app

COPY --from=go-builder --chown=app:app /out/icloud-api /app/icloud-api
COPY --from=go-builder --chown=app:app /out/mail-prune /app/mail-prune
COPY --from=go-builder --chown=app:app /out/mail-check /app/mail-check
COPY --chown=app:app swagger-ui/ /app/swagger-ui/
COPY --chown=app:app docker/icloud-api-entrypoint.sh /usr/local/bin/icloud-api-entrypoint
COPY --chown=app:app docker/keys-maintenance.sh /usr/local/bin/icloud-api-keys-maintenance
RUN sed -i 's/\r$//' \
        /usr/local/bin/icloud-api-entrypoint \
        /usr/local/bin/icloud-api-keys-maintenance \
    && chmod 755 \
        /usr/local/bin/icloud-api-entrypoint \
        /usr/local/bin/icloud-api-keys-maintenance


USER app

EXPOSE 8080 1993

ENTRYPOINT ["/usr/local/bin/icloud-api-entrypoint"]
