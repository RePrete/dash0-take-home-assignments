PORT ?= 3003
n ?= 1
batch ?= 1
every ?= 0
sleep ?= 0
API_KEY = $(shell grep '^API_KEYS=' .env | cut -d= -f2 | cut -d, -f1)

.PHONY: start stop send-logs

start: ## Run in the foreground with live logs (Ctrl+C to stop)
	@node --import tsx scripts/server.mjs start

stop: ## Gracefully stop the server started by make start
	@node scripts/server.mjs stop

send-logs: ## Send n batches of batch logs each (usage: make send-logs n=100 batch=100 every=4 sleep=500)
	@idx=1; req=0; \
	while [ $$req -lt $(n) ]; do \
		payload='['; \
		for j in $$(seq 1 $(batch)); do \
			[ $$j -gt 1 ] && payload="$$payload,"; \
			payload="$$payload{\"timestamp\":\"$$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"info\",\"message\":\"test log $$idx\"}"; \
			idx=$$((idx + 1)); \
		done; \
		payload="$$payload]"; \
		curl -s -X POST http://localhost:$(PORT)/logs/json \
			-H 'content-type: application/json' \
			-H 'Authorization: Bearer $(API_KEY)' \
			-d "$$payload"; \
		echo; \
		req=$$((req + 1)); \
		if [ $(every) -gt 0 ] && [ $$((req % $(every))) -eq 0 ] && [ $$req -lt $(n) ]; then \
			sleep "$$(awk -v ms=$(sleep) 'BEGIN {print ms/1000}')"; \
		fi; \
	done
