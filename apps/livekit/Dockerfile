# syntax=docker/dockerfile:1.7
# LiveKit server without its rule that turns off AV1 for Firefox. That rule is for AV1 SVC,
# which Slopcast never sends, so Firefox viewers can watch AV1 streams.
# To update, bump both versions to match upstream's Dockerfile for that tag.
ARG LIVEKIT_VERSION=v1.14.1

FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine3.24 AS builder
ARG LIVEKIT_VERSION
ARG TARGETARCH
RUN apk add --no-cache git
RUN git clone --depth 1 --branch "$LIVEKIT_VERSION" https://github.com/livekit/livekit.git /src
WORKDIR /src
COPY firefox-av1.patch /tmp/
RUN git apply /tmp/firefox-av1.patch
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
  CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -trimpath -o /livekit-server ./cmd/server

FROM livekit/livekit-server:${LIVEKIT_VERSION}
COPY --from=builder /livekit-server /livekit-server
