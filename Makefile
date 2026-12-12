.DEFAULT_GOAL := help
SHELL := /bin/zsh
DC := docker compose
PROJECT := opencode-go-proxy

help:  ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?##' $(MAKEFILE_LIST) | \
	  awk 'BEGIN {FS = ":.*?## "}; {printf "  %-15s %s\n", $$1, $$2}'

init:  ## Create .env from .env.example if absent
	@test -f .env || cp .env.example .env

check:  ## Syntax check + unit tests
	@node --check cursor-opencode-proxy.js
	@npm test

config:  ## Validate compose file
	@$(DC) -p $(PROJECT) config -q

build:  ## Build image
	@$(DC) -p $(PROJECT) build

up:  ## Start stack locally
	@$(DC) -p $(PROJECT) up -d --build

down:  ## Stop stack
	@$(DC) -p $(PROJECT) down --remove-orphans

logs:  ## Follow logs
	@$(DC) -p $(PROJECT) logs -f

ps:  ## Show containers
	@$(DC) -p $(PROJECT) ps

push:  ## Push current branch to GitLab first, then GitHub (never automatic)
	@branch="$$(git branch --show-current)"; \
	for remote in gitlab github; do \
		if git remote get-url "$$remote" >/dev/null 2>&1; then \
			echo "==> pushing $$branch to $$remote"; \
			git push "$$remote" "$$branch"; \
		fi; \
	done
