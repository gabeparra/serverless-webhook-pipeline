#!/bin/sh
# Runs the AWS CLI against LocalStack. Uses the aws on PATH when there is one, otherwise the
# pinned amazon/aws-cli image (force that with AWS_CLI=container).
set -eu

AWS_CLI_IMAGE=docker.io/amazon/aws-cli:2.43.2

if [ "${AWS_CLI:-auto}" != "container" ] && command -v aws >/dev/null 2>&1; then
  exec aws "$@"
fi

# Docker runs the container as root, which would leave root-owned files in .build/. Rootless
# podman maps root in the container to my own user, so it needs no flag.
user_flag=""
if [ "${RUNTIME:-docker}" = "docker" ]; then
  user_flag="--user $(id -u):$(id -g)"
fi
# Host networking lets the container reach LocalStack at the same 127.0.0.1 address the host
# uses. With a hostname instead of an IP the CLI would address the bucket as <bucket>.<host>,
# which does not resolve.
# shellcheck disable=SC2086
exec "${RUNTIME:-docker}" run --rm --network host --security-opt label=disable $user_flag \
  -v "$PWD":/work -w /work \
  -e AWS_ENDPOINT_URL -e AWS_DEFAULT_REGION -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  -e AWS_PAGER="" \
  "$AWS_CLI_IMAGE" "$@"
