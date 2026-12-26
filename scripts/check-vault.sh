#!/bin/bash
# Run in a disposable clean export. This test uses a generated admin password
# and a dummy Samba account. No production mounts or listener ports.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ! -e .env && ! -e data && ! -e local && ! -e secrets ]] || exit 1
unset COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES LAN_IP TAIL_IP MAC_UID CONSOLE_HOSTS CACHE_STATS
export MINI_VAULT_HOME="$PWD/bin/test-vault"
name=mini-vault-check-$$
mkdir -p bin
./init.sh
node scripts/vault.mjs init
printf '\nCOMPOSE_PROJECT_NAME=%s\nCOMPOSE_FILE=compose.yaml:compose.override.yaml:compose.backup.yaml\n' "$name" >>.env
cat >compose.override.yaml <<'YAML'
services:
  web:
    ports: !override ["127.0.0.1::10443"]
YAML
[[ $(docker compose config --format json |node -pe 'JSON.parse(require("fs").readFileSync(0)).name') == "$name" ]]
cleanup(){
 docker compose -p "$name" down --volumes --timeout 2
 if [[ -f bin/restore.log ]];then
  v=$(awk '/^New Samba volume /{print $4}' bin/restore.log)
  if [[ "$v" =~ ^mini-restore-[a-f0-9-]{36}$ ]];then docker volume rm "$v";fi
 fi
}
trap cleanup EXIT
# This disposable project binds only to loopback. Exercise the real gate
# first, then use a fixture-only config for the headless functional suite.
docker compose up -d --no-build --wait --wait-timeout 50
ep=$(docker compose port web 10443)
CONSOLE_HOSTS="$ep" docker compose up -d --no-deps --no-build api
for i in {1..40};do
  if curl --noproxy '*' -ksf --max-time 2 "https://$ep/health"|grep -q '"ok":true';then break;fi
  sleep 0.25
done
test "$(curl -sk --noproxy '*' -A 'HeadlessChrome' -o /dev/null -w '%{http_code}' "https://$ep/desktop")" = 403
grep -qx "COMPOSE_PROJECT_NAME=$name" .env
sed '/# reject-headless$/d' nginx.conf >bin/fixture.conf
cat bin/fixture.conf >nginx.conf
docker compose exec -T web nginx -s reload
sleep 1
node --input-type=module - "$ep" <<'JS'
import https from "node:https"
import fs from "node:fs"
import assert from "node:assert/strict"
const host=process.argv[2]
assert.ok(host.startsWith("127.0.0.1:"))
let token=""
const post=(path,data={})=>new Promise((resolve,reject)=>{
 const req=https.request("https://"+host+path,{method:"POST",rejectUnauthorized:false,headers:{Origin:"https://"+host,"Content-Type":"application/json",Authorization:"Bearer "+token}},res=>{
 let text=""
 res.on("data",c=>text+=c)
 res.on("end",()=>resolve({code:res.statusCode,...JSON.parse(text)}))
 })
 req.on("error",reject).end(JSON.stringify(data))
})
assert.equal((await post("/backup",{op:"list"})).code,401)
token=(await post("/login",{username:"root",password:fs.readFileSync("secrets/access.txt","utf8").trim()})).id
assert.ok(token)
assert.equal((await post("/users/save",{login:"fixture",label:"Test",create:true,enabled:true,password:"fixture-only-7926"})).code,200)
const settings=await post("/settings")
assert.equal((await post("/settings/save",{...settings.ui,name:"Restore fixture"})).code,200)
const snapshot=await post("/backup",{op:"create"})
assert.equal(snapshot.code,200,snapshot.error)
assert.equal((await post("/backup",{op:"verify",name:snapshot.checked})).code,200)
console.log("Auth, create and verify passed")
const {chromium}=await import("playwright-core")
const b=await chromium.launch({channel:"chrome",args:["--no-proxy-server","--disable-background-networking"]})
try{
 const context=await b.newContext({ignoreHTTPSErrors:true});const page=await context.newPage()
 page.setDefaultTimeout(7000)
 await page.goto("https://"+host+"/settings/backup")
 await page.click("#secret")
 await page.fill("#secret",fs.readFileSync("secrets/access.txt","utf8").trim())
 await page.click("#gate button")
 await page.getByRole("button",{name:"校验",exact:true}).first().click()
 await page.waitForFunction(()=>document.querySelector("#vaultNote").textContent.includes("完整性校验通过"))
 assert.equal(await page.locator("#apply").isVisible(),false)
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/backup.png"})
 const other=await page.context().newPage()
 await other.goto("https://"+host+"/settings/backup")
 await other.waitForSelector("#vaultRows button")
 assert.ok(await other.locator("#login").isHidden())
 await other.close()
 for(const [button,original] of [["#exportKey",process.env.MINI_VAULT_HOME+"/Recovery/console.key"],["#vaultRows button",process.env.MINI_VAULT_HOME+"/Archives/"+snapshot.checked]]){
  await page.locator(button).first().click()
  await page.click("#stepPassword");await page.fill("#stepPassword",fs.readFileSync("secrets/access.txt","utf8").trim())
  const download=page.waitForEvent("download")
  await page.click("#stepUp .primary")
  assert.deepEqual(fs.readFileSync(await (await download).path()),fs.readFileSync(original))
 }
 console.log("Verified cross-tab session and exact bytes of both protected downloads")
 await page.click("#opsTab")
 await page.waitForSelector(".opGraph")
 assert.equal(await page.locator(".opGraph").count(),12)
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/operations.png",fullPage:true})
 await page.click('[data-view="audit"]')
 await page.waitForSelector(".opRow")
 assert.match(await page.locator("#opsPane").textContent(),/下载恢复密钥/)
 await page.click('[data-view="notifications"]')
 await page.waitForSelector(".opRow")
 await page.click("#markRead")
 await page.click("#dockerTab")
 await page.locator("#list .tile").first().click()
 await page.waitForSelector("#info .inspect dl")
 assert.ok(await page.locator("#info .inspect").textContent().then(t=>t.includes("内存")))
 console.log("Operations history, notifications, audit and Docker detail passed")
 console.log("Recovery UI and on-demand verification passed")
}finally{await b.close()}
JS
file=$(find "$MINI_VAULT_HOME/Archives" -type f -name '*.nasbak' |head -1)
node scripts/vault.mjs restore "$file" bin/restore --new-volume |tee bin/restore.log
for f in .env compose.override.yaml local/console.json data/root.json data/settings.json secrets/lan.key;do cmp "$f" "bin/restore/$f";done
! node scripts/vault.mjs restore "$file" bin/restore || exit 1
vol=$(awk '/^New Samba volume /{print $4}' bin/restore.log)
[[ "$vol" =~ ^mini-restore-[a-f0-9-]{36}$ ]]
docker run --rm --network none --entrypoint /usr/bin/pdbedit -v "$vol:/var/lib/samba" mini-console-accounts:local -L | grep -q '^fixture:'
echo 'Restored encrypted deployment and SMB account verified in a new volume'
