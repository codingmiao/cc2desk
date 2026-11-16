#!/usr/bin/env bash
# 打包 cc2desk 便携版（复用 node_modules/node-pty，免 electron-builder）。
# 在仓库根目录运行：bash package.sh
set -e
cd "$(dirname "$0")"

rm -rf dist/cc2desk-win dist/cc2desk-win.zip
PKG="dist/cc2desk-win"
mkdir -p "$PKG/resources/app/node_modules"

# 1. electron 运行时（electron.exe -> cc2desk.exe）
cp -r node_modules/electron/dist/. "$PKG/"
mv "$PKG/electron.exe" "$PKG/cc2desk.exe"

# 2. app 代码 + 图标 + package.json
cp -r out "$PKG/resources/app/out"
cp package.json "$PKG/resources/app/package.json"
cp icon.png icon.ico "$PKG/resources/app/"

# 3. node-pty 运行时（lib + win32-x64 prebuild + package.json，删 pdb）
NP="$PKG/resources/app/node_modules/node-pty"
mkdir -p "$NP"
cp node_modules/node-pty/package.json "$NP/"
cp -r node_modules/node-pty/lib "$NP/lib"
mkdir -p "$NP/prebuilds"
cp -r node_modules/node-pty/prebuilds/win32-x64 "$NP/prebuilds/win32-x64"
find "$NP" -name "*.pdb" -delete

# 4. EXE 文件图标（rcedit 需已安装：优先项目 node_modules，其次 /tmp/rcedit）
node -e "
const p=require('path');let rc;
for(const b of ['node_modules','/tmp/rcedit/node_modules']){try{rc=require(p.join(b,'rcedit'));break}catch{}}
if(!rc){console.error('rcedit not found（npm i -D rcedit 或准备 /tmp/rcedit）');process.exit(1)}
rc('$PKG/cc2desk.exe',{icon:'icon.ico'}).then(()=>console.log('icon ok')).catch(e=>{console.error(e.message);process.exit(1)})
"

# 5. 压缩
cd dist
powershell.exe -NoProfile -Command "Compress-Archive -Path 'cc2desk-win' -DestinationPath 'cc2desk-win.zip' -Force"

echo "=== done ==="
ls -la cc2desk-win.zip
du -sh cc2desk-win
