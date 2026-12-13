COMPOSE = docker compose -f infra/docker-compose.yml

.PHONY: db-up db-down migrate test lint

db-up:
	$(COMPOSE) up -d --wait db

db-down:
	$(COMPOSE) down

# Applies infra/db/migrations to both the main and the test database.
migrate:
	$(COMPOSE) run --rm migrate
	$(COMPOSE) run --rm migrate-test

test:
	uv run pytest

lint:
	uv run ruff check
