#!/bin/sh
# シンボリックリンク経由でも、アプリ本体の隣にある実行ファイルを使う。
SOURCE=$0
while [ -L "$SOURCE" ]; do
  DIR=$(CDPATH= cd -- "$(dirname "$SOURCE")" && pwd) || exit 1
  LINK=$(readlink "$SOURCE") || exit 1
  case $LINK in
    /*) SOURCE=$LINK ;;
    *) SOURCE=$DIR/$LINK ;;
  esac
done
HERE=$(CDPATH= cd -- "$(dirname "$SOURCE")" && pwd) || exit 1
export ELECTRON_RUN_AS_NODE=1
exec "$HERE/ytProxy" "$HERE/../Resources/app/bin/ytproxy.js" "$@"
