#!/bin/sh
# Ejecutable fijo de los binarios falsos (ver helpers/fake-exec.ts): corre el cuerpo que está al lado del symlink.
if [ ! -f "$0.body" ]; then
  # La precarga de helpers/fake-exec.ts corre este script sin cuerpo.
  [ "$1" = --precarga ] && exit 0
  echo "fake-exec: falta $0.body" >&2
  exit 127
fi
. "$0.body"
