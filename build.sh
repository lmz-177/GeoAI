#!/bin/sh
# 远端构建：把静态入口 + 服务端脚本 + 启动脚本复制进 dist/
set -eu
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist
cp server.js package.json run.sh dist/
if [ -f secret.js ]; then cp secret.js dist/; fi
cp math.html dist/
cp icon.svg icon-192.png icon-512.png icon-512-maskable.png manifest.webmanifest dist/
if [ -d screenshots ]; then cp -R screenshots dist/; fi
chmod +x dist/run.sh
node --check dist/server.js
