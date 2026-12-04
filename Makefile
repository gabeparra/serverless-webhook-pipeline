SHELL := /bin/sh
.DEFAULT_GOAL := help

# Container runtime: Docker if its daemon answers, otherwise podman. Override with COMPOSE=...
COMPOSE ?= $(shell \
	if docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then echo "docker compose"; \
	elif podman compose version >/dev/null 2>&1; then echo "podman compose"; fi)
RUNTIME := $(firstword $(COMPOSE))

# LocalStack starts the Lambda containers through this socket (see compose.yaml).
ifeq ($(RUNTIME),podman)
# Bake the function into its image. Copying a zip into a stopped Lambda container
# through Podman's Docker API can fail with a broken pipe.
export LAMBDA_PREBUILD_IMAGES := 1
CONTAINER_SOCK ?= $(shell podman info --format '{{.Host.RemoteSocket.Path}}')
else
CONTAINER_SOCK ?= /var/run/docker.sock
endif

LOCALSTACK_PORT ?= 4660
STACK ?= webhook-pipeline
LOCALSTACK_CONTAINER := webhook-pipeline-localstack
CFN_LINT_VERSION := 1.61.0
PYTHON_IMAGE := docker.io/library/python:3.13.18-slim-trixie

export CONTAINER_SOCK LOCALSTACK_PORT STACK RUNTIME
# Stops podman printing a notice that it hands "podman compose" to an external provider.
export PODMAN_COMPOSE_WARNING_LOGS := false

# Every AWS call made from here goes to LocalStack with throwaway credentials. Setting the
# endpoint for the whole Makefile means no target can reach a real account by accident.
export AWS_ENDPOINT_URL := http://127.0.0.1:$(LOCALSTACK_PORT)
export AWS_REGION := us-east-1
export AWS_DEFAULT_REGION := us-east-1
export AWS_ACCESS_KEY_ID := test
export AWS_SECRET_ACCESS_KEY := test
export AWS_PAGER :=

.PHONY: help install lint lint-template unit up deploy integration test demo logs down

help: ## List the targets
	@awk 'BEGIN {FS = ":.*## "} /^[a-z-]+:.*## / {printf "  %-15s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

node_modules: package-lock.json
	npm ci --no-audit --no-fund
	@touch node_modules

install: node_modules ## Install the pinned dev dependencies

lint: node_modules ## ESLint and Prettier
	npm run --silent lint

lint-template: ## Validate template.yaml with cfn-lint (runs in a container)
	@test -n "$(RUNTIME)" || { echo "No container runtime found. Install Docker or podman."; exit 1; }
	$(RUNTIME) run --rm --security-opt label=disable -v "$(CURDIR)":/work:ro -w /work \
		$(PYTHON_IMAGE) sh -c "pip install --quiet --disable-pip-version-check --root-user-action=ignore cfn-lint==$(CFN_LINT_VERSION) && cfn-lint template.yaml && echo 'cfn-lint: no findings'"

unit: node_modules ## Unit tests (no AWS, no containers)
	npm test --silent

up: ## Start LocalStack and wait until it is healthy
	@test -n "$(RUNTIME)" || { echo "No container runtime found. Install Docker or podman."; exit 1; }
	@test -S "$(CONTAINER_SOCK)" || { echo "No container socket at $(CONTAINER_SOCK). With podman: systemctl --user start podman.socket"; exit 1; }
	$(COMPOSE) up --detach --wait

deploy: ## Package and deploy the stack to LocalStack
	./scripts/deploy-local.sh

integration: node_modules ## Integration tests against the deployed stack
	npm run --silent test:integration

test: lint lint-template unit up deploy integration ## Everything: lint, unit, deploy to LocalStack, integration

demo: node_modules up deploy ## Send a few webhooks out of order and print the resulting state
	node scripts/demo.mjs

logs: ## Follow the LocalStack log
	$(COMPOSE) logs --follow localstack

down: ## Stop LocalStack and remove everything it created
	$(COMPOSE) stop
	@# LocalStack starts the function containers itself, so compose does not know about them.
	@# It removes them when it shuts down cleanly. This catches the ones left after a crash,
	@# which would otherwise keep the network from being removed.
	@leftover=$$($(RUNTIME) ps --all --quiet --filter "name=^$(LOCALSTACK_CONTAINER)-lambda-"); \
		if [ -n "$$leftover" ]; then $(RUNTIME) rm --force $$leftover >/dev/null; fi
	$(COMPOSE) down --volumes --remove-orphans
	rm -rf .build
