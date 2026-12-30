#!/bin/sh
# Ejecutable fijo de los binarios falsos (ver helpers/fake-exec.ts): corre el cuerpo que está al lado del symlink.
[ -f "$0.body" ] || exit 0
. "$0.body"
