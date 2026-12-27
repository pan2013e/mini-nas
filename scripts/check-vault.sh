#!/bin/bash
# Run in a disposable clean export. This test uses a generated admin password
# and a dummy Samba account. No production mounts or listener ports.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ! -e .env && ! -e data && ! -e local && ! -e secrets ]] || exit 1
unset COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES LAN_IP TAIL_IP MAC_UID CONSOLE_HOSTS CACHE_STATS
export MINI_VAULT_HOME="$PWD/bin/test-vault"
name=mini-vault-check-$$
export ACCOUNTS_IMAGE="$name-accounts:check"
mkdir -p bin
npm ci --prefix scripts --ignore-scripts --no-audit --no-fund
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
 docker image rm "$ACCOUNTS_IMAGE" >/dev/null 2>&1 || true
 if [[ -f bin/restore.log ]];then
  v=$(awk '/^New Samba volume /{print $4}' bin/restore.log)
  if [[ "$v" =~ ^mini-restore-[a-f0-9-]{36}$ ]];then docker volume rm "$v";fi
 fi
}
trap cleanup EXIT
# Bounded, entirely synthetic monitoring history, imported on first start.
node --input-type=module <<'SEED'
import fs from "node:fs"
const now=Date.now()
const rows=[]
for(let i=43200;i>0;i-=i>1440?10:1) {
  const cpu=31+15*Math.sin(i/350)+5*Math.cos(i/10)+((i%270)===0?35:0)
  rows.push({at:now-i*60000,cpu,gpu:cpu/2,temp:42+cpu/2,gpuTemp:40+cpu/3,watts:3+cpu/3,ram:42+cpu/5,disk:57,rx:cpu/7,tx:cpu/27,reads:cpu/10,writes:cpu/17,running:6})
}
fs.writeFileSync("data/history.json",JSON.stringify(rows))
SEED
# This disposable project binds only to loopback. Exercise the real gate
# first, then use a fixture-only config for the headless functional suite.
docker compose build accounts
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
const original=fs.readFileSync("secrets/access.txt","utf8").trim()
const confirmation=original.slice(0,32)
token=(await post("/login",{username:"root",password:original})).id
assert.equal((await post("/password",{current:original,password:confirmation})).code,200)
token=(await post("/login",{username:"root",password:confirmation})).id
assert.ok(token)
assert.equal((await post("/users/save",{confirmation,login:"fixture",label:"Test",create:true,enabled:true,password:"fixture-only-7926"})).code,200)
const settings=await post("/settings")
assert.equal((await post("/settings/save",{...settings.ui,name:"Restore fixture",monitoring:{...settings.ui.monitoring,expectedHost:true}})).code,200)
fs.copyFileSync("data/settings.json","bin/saved-settings.json")
assert.equal((await post("/operations",{hours:100000})).code,400)
const snapshot=await post("/backup",{op:"create"})
assert.equal(snapshot.code,200,snapshot.error)
assert.equal((await post("/backup",{op:"verify",name:snapshot.checked})).code,200)
console.log("Auth, create and verify passed")
const {chromium}=await import("./scripts/node_modules/playwright-core/index.mjs")
const b=await chromium.launch({channel:"chrome",args:["--no-proxy-server","--disable-background-networking"]})
try{
 const context=await b.newContext({ignoreHTTPSErrors:true});const page=await context.newPage()
 page.setDefaultTimeout(7000)
 await page.goto("https://"+host+"/settings/backup")
 await page.click("#secret")
 await page.fill("#secret",confirmation)
 await page.click("#gate button")
 await page.getByRole("button",{name:"校验",exact:true}).first().click()
 await page.waitForFunction(()=>document.querySelector("#vaultNote").textContent.includes("完整性校验通过"))
 assert.equal(await page.locator("#apply").isVisible(),true)
 assert.equal(await page.isChecked("#autoConsoleBackup"),false)
 for(const value of [true,false]){
    await page.setChecked("#autoConsoleBackup",value)
    await page.click("#apply")
    if(!value){
      await page.click("#stepPassword")
      await page.fill("#stepPassword",confirmation)
      await page.click("#stepUp .primary")
    }
    await page.waitForFunction(()=>document.getElementById("prefResult").textContent.includes("已保存"))
    await page.reload()
    await page.waitForSelector("#vaultRows button")
    assert.equal(await page.isChecked("#autoConsoleBackup"),value)
 }
 assert.equal((await post("/files/backup",{current:"incorrect"})).code,403)
 assert.equal((await post("/files/backup",{current:confirmation})).code,409)
 console.log("Opt-in schedule persistence and file request guards passed")
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/backup.png"})
 const other=await page.context().newPage()
 await other.goto("https://"+host+"/settings/backup")
 await other.waitForSelector("#vaultRows button")
 assert.ok(await other.locator("#login").isHidden())
 await other.close()
 for(const [button,original] of [["#exportKey",process.env.MINI_VAULT_HOME+"/Recovery/console.key"],["#vaultRows button",process.env.MINI_VAULT_HOME+"/Archives/"+snapshot.checked]]){
  await page.locator(button).first().click()
  await page.click("#stepPassword");await page.fill("#stepPassword",confirmation)
  const download=page.waitForEvent("download")
  await page.click("#stepUp .primary")
  assert.deepEqual(fs.readFileSync(await (await download).path()),fs.readFileSync(original))
 }
 console.log("Verified cross-tab session and exact bytes of both protected downloads")
 await page.click("#opsTab")
 await page.waitForSelector(".opGraph")
 assert.equal(await page.locator(".opGraph").count(),12)
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/operations.png",fullPage:true})
 await page.selectOption("#opsHours","168")
 await page.waitForFunction(()=>document.getElementById("opsSummary").textContent.includes("10 分钟"))
 await page.selectOption("#opsHours","720")
 await page.waitForFunction(()=>document.getElementById("opsSummary").textContent.includes("60 分钟"))
 assert.ok(await page.locator(".opGraph canvas").count()>=10)
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/month.png",fullPage:true})
 await page.click('[data-view="audit"]')
 await page.waitForSelector(".opRow")
 assert.match(await page.locator("#opsPane").textContent(),/下载恢复密钥/)
 await page.click('[data-view="notifications"]')
 await page.waitForSelector(".opRow")
 await page.selectOption("#opsLevel","info")
 await page.waitForSelector(".opRow [data-level=info]")
 await page.selectOption("#opsLevel","warning")
 await page.waitForSelector(".opRow [data-level=warning]")
 await page.selectOption("#opsLevel","")
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/notices.png"})
 await page.click("#markRead")
 await page.click("#settingsTab")
 await page.click("[data-section=monitoring]")
 await page.waitForSelector("#temperatureLevel0")
 await page.fill("#temperatureLevel0","80")
 await page.selectOption("#alarm-host","critical")
 await page.click("#addException")
 await page.fill("#alarmOverrides input","demo_check")
 await page.locator("#alarmOverrides select").last().selectOption("info")
 await page.click("#apply")
 await page.waitForFunction(()=>document.getElementById("prefResult").textContent.includes("已保存"))
 await page.reload()
 await page.waitForSelector("#temperatureLevel0")
 assert.equal(await page.inputValue("#temperatureLevel0"),"80")
 assert.equal(await page.inputValue("#alarm-host"),"critical")
 assert.equal(await page.inputValue("#alarmOverrides input"),"demo_check")
 if(process.env.PREVIEW_DIR)await page.screenshot({path:process.env.PREVIEW_DIR+"/alerts.png",fullPage:true})
 console.log("Week / month, severity filters and saved thresholds passed")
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
for f in .env compose.override.yaml local/console.json data/root.json secrets/lan.key;do cmp "$f" "bin/restore/$f";done
cmp bin/saved-settings.json bin/restore/data/settings.json
! node scripts/vault.mjs restore "$file" bin/restore || exit 1
vol=$(awk '/^New Samba volume /{print $4}' bin/restore.log)
[[ "$vol" =~ ^mini-restore-[a-f0-9-]{36}$ ]]
docker run --rm --network none --entrypoint /usr/bin/pdbedit -v "$vol:/var/lib/samba" "$ACCOUNTS_IMAGE" -L | grep -q '^fixture:'
echo 'Restored encrypted deployment and SMB account verified in a new volume'
