#!/bin/sh
# Packages the SAM template and deploys it to LocalStack with plain CloudFormation commands.
# The Makefile exports the endpoint, region and the fake credentials this relies on.
set -eu

: "${STACK:?STACK is not set, run this through make}"
: "${AWS_ENDPOINT_URL:?AWS_ENDPOINT_URL is not set, run this through make}"

aws="$(dirname "$0")/aws-local.sh"
bucket="${STACK}-artifacts"
mkdir -p .build

"$aws" s3api head-bucket --bucket "$bucket" >/dev/null 2>&1 || "$aws" s3 mb "s3://$bucket"

# The command prints an upload progress bar, so its output is shown only if it fails.
echo "==> package: zip src/ and upload it"
if ! package_output=$("$aws" cloudformation package \
  --template-file template.yaml \
  --s3-bucket "$bucket" \
  --output-template-file .build/packaged.yaml 2>&1); then
  echo "$package_output" >&2
  exit 1
fi

# Short timeouts so the dead letter queue tests finish in seconds. The template defaults are
# the values to start from on AWS.
echo "==> deploy stack $STACK"
"$aws" cloudformation deploy \
  --template-file .build/packaged.yaml \
  --stack-name "$STACK" \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    StageName=local \
    WorkerTimeoutSeconds=5 \
    QueueVisibilityTimeoutSeconds=5 \
    MaxReceiveCount=3

output() {
  "$aws" cloudformation describe-stacks --stack-name "$STACK" --output text \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue"
}

# CloudFormation cannot create a SecureString parameter, and a secret has no place in a
# template anyway, so the signing secrets are written next to the stack.
echo "==> put the signing secrets"
"$aws" ssm put-parameter \
  --name "$(output SecretsParameterName)" \
  --type SecureString \
  --overwrite \
  --value file://config/local-webhook-secrets.json >/dev/null

# LocalStack starts a container per function on first use, and on a fresh machine it pulls
# the Lambda base image first. Doing that here, with an empty batch, keeps the wait out of
# the queue's five second visibility timeout.
echo "==> warm up the worker"
"$aws" lambda invoke \
  --function-name "${STACK}-worker" \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 300 \
  --payload '{"Records":[]}' \
  .build/warmup.json >/dev/null

echo "==> deployed: $AWS_ENDPOINT_URL/_aws/execute-api/$(output ApiId)/$(output StageName)"
