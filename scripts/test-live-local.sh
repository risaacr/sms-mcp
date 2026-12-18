#!/bin/bash
# Run the suite, SQL tests included, against a THROWAWAY Postgres (docker, 127.0.0.1, removed on exit).
# Nothing here can reach LifeDB or the phone: every LIFEDB_* is overridden and no gateway variable is set.
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="sms-mcp-test-$$"; PW=throwaway
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD="$PW" -p 127.0.0.1::5432 "${PG_IMAGE:-postgres:17}" >/dev/null
PORT=$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')
# The init-time server answers on the socket only, so ask over TCP.
for _ in $(seq 1 60); do docker exec "$NAME" psql -h 127.0.0.1 -U postgres -qtAc 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE sms_messages (
  id serial PRIMARY KEY, message_id text, direction text NOT NULL, phone_number text, message text,
  sim_number integer, received_at timestamptz, raw_payload jsonb, status text DEFAULT 'new', read_at timestamptz,
  created_at timestamptz DEFAULT now(), source text DEFAULT 'phone');
CREATE UNIQUE INDEX sms_messages_incoming_message_id_uniq ON sms_messages (message_id, direction)
  WHERE message_id IS NOT NULL AND direction = 'incoming';
SQL
unset SMS_GATEWAY_URL SMS_GATEWAY_USER SMS_GATEWAY_PASS LIFEDB_URL
export LIFEDB_HOST=127.0.0.1 LIFEDB_PORT="$PORT" LIFEDB_USER=postgres LIFEDB_PASSWORD="$PW" LIFEDB_NAME=postgres
export SMS_MCP_THROWAWAY_DB=1
npx vitest run "$@"
