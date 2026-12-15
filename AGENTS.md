# Working on Salon

Treat every commit as public.

## Never commit

- Secrets, including `infra/prod.env`, token keys and API keys. Check staged files.
- Run output, evidence or reports. Use the ignored `.run/` directory.
- Personal or client details, including real hostnames, tailnet names, home paths and account names.
- Agent session IDs, internal reviews or notes on the origin of test reference values.

## Before you push

- Run `npm test` on a [fresh stack](README.md#run-it). Set a unique `CORE_STACK_NAME`
  and reserve ten ports starting at `CORE_PROXY_PORT`. Set `CORE_UPSTREAM_PORT` to `CORE_PROXY_PORT + 1`.
  Afterwards remove the test container, its `-workerd` volume and its `artifacts-platform:<name>` image.
- For each new guard, add a [negative control](tests/negative-controls.sh) that removes
  the guard and makes its test fail.
- Record [decisions](docs/DECISIONS.md) and the alternatives you considered.
