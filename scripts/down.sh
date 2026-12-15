#!/bin/bash
# Safe to repeat. Keep containers, volumes, network and tailnet identities for the next start.
source "$(dirname "$0")/stack.sh"
for n in $APP $CONTENT; do
  if docker container inspect $n >/dev/null 2>&1; then docker stop -t 30 $n >/dev/null; echo "[$n] stopped"; else echo "[$n] not created"; fi
done
