SHELL := /bin/sh
.DEFAULT_GOAL := help

# Container runtime: Docker if its daemon answers, otherwise podman. Override with COMPOSE=...
COMPOSE ?= $(shell \
	if docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then echo "docker compose"; \
	elif podman compose version >/dev/null 2>&1; then echo "podman compose"; fi)
RUNTIME := $(firstword $(COMPOSE))

# LocalStack starts the Lambda containers through this socket (see compose.yaml).
ifeq ($(RUNTIME),podman)
CONTAINER_SOCK ?= $(shell podman info --format '{{.Host.RemoteSocket.Path}}')
else
CONTAINER_SOCK ?= /var/run/docker.sock
endif

LOCALSTACK_PORT ?= 4660
LOCALSTACK_CONTAINER := webhook-pipeline-localstack

export CONTAINER_SOCK LOCALSTACK_PORT RUNTIME
export PODMAN_COMPOSE_WARNING_LOGS := false

.PHONY: help install lint up logs down

help: ## List the targets
	@awk 'BEGIN {FS = ":.*## "} /^[a-z-]+:.*## / {printf "  %-15s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

node_modules: package-lock.json
	npm ci --no-audit --no-fund
	@touch node_modules

install: node_modules ## Install the pinned dev dependencies

lint: node_modules ## ESLint and Prettier
	npm run --silent lint

up: ## Start LocalStack and wait until it is healthy
	@test -n "$(RUNTIME)" || { echo "No container runtime found. Install Docker or podman."; exit 1; }
	@test -S "$(CONTAINER_SOCK)" || { echo "No container socket at $(CONTAINER_SOCK). With podman: systemctl --user start podman.socket"; exit 1; }
	$(COMPOSE) up --detach --wait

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
