# Working on Salon

Salon is developed in this public repository. Everything committed here is public.

## Never commit
- Secrets: `infra/prod.env`, token keys, API keys (`.gitignore` covers the usual files).
- Run outputs, evidence and reports: write them under `.run/` (ignored).
- Personal or client details: real hostnames, tailnet names, home paths, account names, client names.
- Agent session ids, internal review files and notes on how test reference values were obtained.

## Before you push
- `npm test` on a fresh stack. Give each stack its own `CORE_STACK_NAME`, `CORE_PROXY_PORT` and
  `CORE_UPSTREAM_PORT`; a stack uses the next ten ports. Remove the container, its `-workerd` volume
  and its `artifacts-platform:<name>` image afterwards.
- A new guard gets a negative control in `tests/negative-controls.sh` that makes its test fail.
- Record decisions in `docs/DECISIONS.md` with the alternatives considered.
