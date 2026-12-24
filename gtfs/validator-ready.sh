#!/bin/sh
# Does the validators' server (src/validator.ts) answer on its socket? For the
# container's health check: the socket's file alone proves nothing.
printf 'GET /healthz HTTP/1.0\r\n\r\n' | nc -w 4 "local:$GTFS_VALIDATOR_SOCKET" | grep -q '^HTTP/1.1 200 '
