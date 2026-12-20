"use strict";
// Development-only: real ArcaneMP executable (run from a copy in .tmp/) + an isolated PostgreSQL WASM server, with ms-sql.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const dgram = require("node:dgram");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { PGlite } = require("@electric-sql/pglite");
const { PGLiteSocketServer } = require("@electric-sql/pglite-socket");
const { Repository } = require("../server/database/repository");
const { loadConfig: loadSqlConfig } = require("../../ms-sql/server/config");
const { createSql } = require("../../ms-sql/server");
const SMOKE_SCHEMA = "ms_smoke"; // created by ms-sql at startup
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function availablePort() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const port = 22000 + crypto.randomInt(2500), tcp = net.createServer(), udp = dgram.createSocket("udp4");
    try {
      await new Promise((resolve, reject) => { tcp.once("error", reject); tcp.listen(port, "127.0.0.1", resolve); });
      await new Promise((resolve, reject) => { udp.once("error", reject); udp.bind(port, "127.0.0.1", resolve); });
      return port;
    } catch { /* Try another unused TCP/UDP pair. */ }
    finally { if (tcp.listening) await new Promise(resolve => tcp.close(resolve)); try { udp.close(); } catch {} }
  }
  throw new Error("No free TCP/UDP port");
}
// One isolated runtime per scenario: real ArcaneMPServer.exe in .tmp/, its own PGlite, a copy of every resource without secrets.
const SCENARIOS = {
  full: { menu: undefined, expectMenu: true },
  menuOff: { menu: "false", expectMenu: false, lean: true },
  menuBanana: { menu: "banana", failClosed: "Invalid MS_CUSTOM_MENU", lean: true },
  // Pre-0.7.0 table. PostgreSQL upgrades it in place (ALTER ... IF NOT EXISTS), so MS_CHARACTER_SCHEMA_OUTDATED is not reachable
  // with a user that may ALTER; with ALTER refused the statement itself fails first (SQL_ERROR). The code is covered by
  // ms-character/test/repository.test.js with an injected sql.
  outdatedUpgrade: { outdatedTable: "upgrade", expectMenu: true },
  outdatedRefused: { outdatedTable: "refused", failClosed: "ms-character] startup failed" }
};
async function runScenario(name) {
  const scenario = SCENARIOS[name];
  const root = path.resolve(__dirname, "../../.."), resource = path.resolve(__dirname, "..");
  const directory = path.join(root, ".tmp", "ms-core-postgres-" + crypto.randomBytes(5).toString("hex"));
  fs.mkdirSync(path.join(directory, "resources"), { recursive: true });
  const destination = path.join(directory, "resources", "ms-core");
  // Copy a resource without secrets (.env) and with production node_modules only (dev deps are scoped @...).
  function copyResource(source, target) {
    fs.cpSync(source, target, { recursive: true, filter: file =>
      !path.relative(source, file).split(path.sep).includes("node_modules") && !path.basename(file).startsWith(".env") });
    if (!fs.existsSync(path.join(source, "node_modules"))) return;
    for (const entry of fs.readdirSync(path.join(source, "node_modules"), { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith("@") && !entry.name.startsWith(".")) {
        fs.cpSync(path.join(source, "node_modules", entry.name), path.join(target, "node_modules", entry.name), { recursive: true });
      }
    }
  }
  copyResource(resource, destination);
  // The packaged ms-core must carry the menu page that the manifest lists ("files": client/menu/**).
  if (!fs.existsSync(path.join(destination, "client", "menu", "index.html"))) throw new Error("client/menu/index.html missing from ms-core");
  if (scenario.menu !== undefined) fs.writeFileSync(path.join(destination, ".env"), "MS_CUSTOM_MENU=" + scenario.menu + "\n");
  copyResource(path.join(root, "resources", "ms-sql"), path.join(directory, "resources", "ms-sql"));
  copyResource(path.join(root, "resources", "ms-character"), path.join(directory, "resources", "ms-character"));
  // ms-spawn has no database; its .env is not copied (secrets rule), so the example defaults become the smoke .env.
  copyResource(path.join(root, "resources", "ms-spawn"), path.join(directory, "resources", "ms-spawn"));
  fs.copyFileSync(path.join(root, "resources", "ms-spawn", ".env.example"), path.join(directory, "resources", "ms-spawn", ".env"));
  // ms-hud keeps its data in ms-sql and has no secrets of its own; copied without .env like the others.
  copyResource(path.join(root, "resources", "ms-hud"), path.join(directory, "resources", "ms-hud"));
  // ms-inventory has no database settings either (it persists through ms-sql) and every variable has a default: its .env is not copied,
  // so it boots on the defaults, against the game's real InventoryCatalog and the same embedded PGlite as ms-sql.
  copyResource(path.join(root, "resources", "ms-inventory"), path.join(directory, "resources", "ms-inventory"));
  // Optional: the sample gamemode is not part of every checkout.
  if (fs.existsSync(path.join(root, "resources", "my-gamemode"))) fs.cpSync(path.join(root, "resources", "my-gamemode"), path.join(directory, "resources", "my-gamemode"), { recursive: true });
  const probe = path.join(directory, "resources", "ms-smoke"); fs.mkdirSync(probe);
  fs.writeFileSync(path.join(probe, "package.json"), JSON.stringify({ name: "ms-smoke", mafiahub: { serverScripts: ["main.js"], resourceDependencies: ["ms-sql", "ms-core", "ms-character", "ms-spawn", "ms-hud", "ms-inventory"] } }));
  fs.writeFileSync(path.join(probe, "main.js"), `Events.on("resourceStart", async name => {
    if(name!=="ms-smoke") return; const core=Exports.get("ms-core","Core");
    const sql=Exports.get("ms-sql","Sql");
    if(!sql || sql.dialect!=="postgres" || !sql.isReady()) throw new Error("Invalid ms-sql export");
    if(core.version!=="0.11.1" || core.Users.isReady(12345)!==false || await core.Users.hasPermission(12345,"admin")!==false) throw new Error("Invalid core export");
    const utils=Exports.get("ms-core","Utils");
    if(!utils || utils.side!=="server" || typeof utils.getClosestObject!=="function" || utils.getClosestObject({x:0,y:0,z:-9e6},1)!==null || utils.getClosestPed({x:0,y:0,z:-9e6})!==null || utils.getNearbyPeds({x:0,y:0,z:-9e6}).length!==0 || utils.getClosestPlayer({x:0,y:0,z:-9e6})!==null || utils.getNearbyPlayers({x:0,y:0,z:-9e6}).length!==0) throw new Error("Invalid ms-core Utils export");
    let utilsPolls=0; let clientOnly=""; try { utils.raycastFromCamera(); } catch (error) { clientOnly=error.code; }
    if(utils.getNearbyObjects({x:0,y:0,z:-9e6},1).length!==0 || clientOnly!=="CLIENT_ONLY" || utils.math.groupdigits(1234567.5)!=="1 234 567,5" || utils.math.round(1.005,2)!==1.01 || utils.math.clamp(5,0,3)!==3 || utils.math.lerp(0,10,0.5)!==5 || Math.round(utils.getRelativeCoords({x:0,y:0,z:0},90,{x:100,y:0,z:0}).y)!==100 || await utils.waitFor(()=>(++utilsPolls>2?utilsPolls:null),undefined,2000,10)!==3) throw new Error("Invalid ms-core Utils helpers");
    const cb=Exports.get("ms-core","Callback");
    if(!cb) throw new Error("Invalid ms-core Callback export");
    const offCb=cb.register("ms-smoke:ping",()=>"pong");
    if(cb.isRegistered("ms-smoke:ping")!==true) throw new Error("Invalid ms-core Callback export");
    offCb();
    const cbMissing=await cb.await("ms-smoke:ping",987654).then(()=>"resolved",error=>error&&error.code);
    if(cb.isRegistered("ms-smoke:ping")!==false || cbMissing!=="PLAYER_NOT_FOUND") throw new Error("Invalid ms-core Callback behaviour: "+cbMissing);
    const cmds=Exports.get("ms-core","Commands");
    if(!cmds) throw new Error("Invalid ms-core Commands export");
    const offCmd=cmds.add(["smokeping","sp"],{resource:"ms-smoke",params:[{name:"n",type:"integer",optional:true}]},()=>{});
    if(cmds.has("SP")!==true || !cmds.list().some(e=>e.usage==="Uso: /smokeping [n]")) throw new Error("Invalid ms-core Commands behaviour");
    offCmd();
    if(cmds.has("smokeping")!==false) throw new Error("Invalid ms-core Commands behaviour");
    if(!core.Menu || core.Menu.enabled!==${scenario.expectMenu === true} || core.Menu.isOpen(1)!==false) throw new Error("Invalid core menu export");
    const characters=Exports.get("ms-character","Characters");
    if(!characters || characters.version!=="0.10.0" || characters.isPlaying(12345)!==false || characters.getSelected(12345)!==null || typeof characters.confirmApplying!=="function" || characters.confirmApplying(12345,"smoke-session","1")!==false) throw new Error("Invalid character export");
    const spawn=Exports.get("ms-spawn","Spawn");
    if(!spawn || spawn.version!=="0.5.3" || spawn.isReady()!==true || spawn.locations().length!==6 || spawn.locations().some(l=>"x" in l)) throw new Error("Invalid spawn export");
    const hud=Exports.get("ms-hud","Hud");
    if(!hud || hud.version!=="0.3.0" || hud.isReady()!==true) throw new Error("Invalid hud export");
    if(Exports.get("ms-core","Commands")?.has("hud")!==true) throw new Error("ms-hud /hud command not registered");
    const inventory=Exports.get("ms-inventory","Inventory");
    if(!inventory || inventory.version!=="0.1.0") throw new Error("Invalid inventory export");
    // The tables are created asynchronously by the resource's own start (under the ms-sql lock): wait for isReady() instead of assuming it.
    for(let waited=0; inventory.isReady()!==true && waited<150; waited++) await new Promise(resolve=>setTimeout(resolve,100));
    const inventoryItems=inventory.items();
    if(inventory.isReady()!==true || inventoryItems.ok!==true || !inventoryItems.items.some(item=>item.name==="galleon") || inventory.getItem("galleon").ok!==true || inventory.getGalleons(12345).ok!==false || inventory.getItem("no_such_item").code!=="UNKNOWN_ITEM") throw new Error("Invalid inventory readiness");
    console.log("MS_CORE_POSTGRES_PROBE_OK"); });`);
  const engine = await PGlite.create(), server = new PGLiteSocketServer({ db: engine, host: "127.0.0.1", port: 0, maxConnections: 8 });
  let child, admin, adminSql;
  try {
    await server.start();
    const connection = "postgresql://postgres:postgres@" + server.getServerConn() + "/postgres";
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MS_")));
    // Exercise automatic loading, using only isolated test credentials. The database belongs to ms-sql.
    fs.writeFileSync(path.join(directory, "resources", "ms-sql", ".env"), "MS_SQL_URL=" + connection + "\nMS_SQL_SCHEMA=" + SMOKE_SCHEMA + "\nMS_SQL_POOL_SIZE=2\n");
    fs.writeFileSync(path.join(directory, "server.json"), JSON.stringify({ host: "127.0.0.1", port: await availablePort(), maxplayers: 2,
      password: crypto.randomBytes(24).toString("hex"), "package-secret": crypto.randomBytes(32).toString("hex"), "server-token": "" }));
    adminSql = createSql({ config: loadSqlConfig({ MS_SQL_URL: connection, MS_SQL_SCHEMA: SMOKE_SCHEMA, MS_SQL_POOL_SIZE: "1" }, { envFile: null }) });
    await adminSql.awaitConnection(10000);
    admin = new Repository(adminSql);
    if (scenario.outdatedTable) {
      // A pre-0.7.0 table without play_seconds, and an event trigger that refuses ALTER TABLE so the in-place upgrade fails.
      await admin.createTables();
      await new (require("../../ms-character/server/database/repository").Repository)(adminSql).createTables();
      await adminSql.query("ALTER TABLE ms_characters DROP COLUMN play_seconds");
      if (scenario.outdatedTable === "refused") {
      await adminSql.query("CREATE FUNCTION ms_smoke.refuse_alter() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'smoke: alter refused'; END $$");
      await adminSql.query("CREATE EVENT TRIGGER ms_smoke_refuse_alter ON ddl_command_start WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION ms_smoke.refuse_alter()");
      }
    }
    child = spawn(path.join(root, "ArcaneMPServer.exe"), [], { cwd: directory, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    const logPath = path.join(directory, "logs", "hogwarts-mp.log");
    const log = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : output;
    async function waitFor(predicate, limit = 25000) {
      const deadline = Date.now() + limit;
      while (Date.now() < deadline && child.exitCode === null) { if (predicate(log())) return; await delay(100); }
      throw new Error("Runtime startup/reload failed: " + log().slice(-6000));
    }
    const stop = async () => {
      const exit = once(child, "exit"); child.stdin.end("stop\n");
      let alarm;
      const timeout = new Promise((resolve, reject) => { alarm = setTimeout(() => reject(new Error("Shutdown timeout")), 12000); alarm.unref(); });
      return (await Promise.race([exit, timeout]).finally(() => clearTimeout(alarm)))[0];
    };
    if (scenario.failClosed) {
      // Invalid flag: ms-core refuses to start, so the probe (which needs the Core export) never reports OK.
      await waitFor(text => text.includes(scenario.failClosed) && text.includes("Server successfully started"));
      await delay(1500);
      if (log().includes("MS_CORE_POSTGRES_PROBE_OK") || log().includes("character lobby ready")) throw new Error("the runtime started although it must fail closed");
      await stop();
      console.log("PASS [" + name + "]: failed closed (" + scenario.failClosed + "), probe never ran");
      return directory;
    }
    await waitFor(text => text.includes("MS_CORE_POSTGRES_PROBE_OK") && text.includes("character lobby ready") && text.includes("ms-spawn ready") && text.includes("[ms-hud] HUD ready") && /\[ms-inventory\] (?:tables ready, )?started/.test(text) && text.includes("Server successfully started"));
    const registered = await admin.register(null, crypto.createHash("sha256").update("isolated-smoke-account").digest("hex"), { hardwareId: "isolated-smoke-device" });
    if (registered.userId !== "1" || registered.allowlist !== "pending") throw new Error("Numeric PostgreSQL ID failed");
    await admin.setAllowlist("1", "approved", "console:smoke");
    child.stdin.write("ensure ms-core\n");
    await waitFor(text => (text.match(/MS_CORE_POSTGRES_PROBE_OK/g) || []).length >= 2);
    const code = await stop();
    if (code !== 0 || log().toLowerCase().includes("[error]")) throw new Error(log().slice(-6000));
    const tables = await adminSql.scalar("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='ms_characters'");
    if (!tables) throw new Error("ms-character tables missing");
    const column = await adminSql.scalar("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='ms_characters' AND column_name='play_seconds'");
    if (!column) throw new Error("ms_characters.play_seconds missing");
    for (const table of ["ms_inventories", "ms_inventory_log"]) {
      if (!await adminSql.scalar("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='" + table + "'")) throw new Error("ms-inventory table missing: " + table);
    }
    console.log("PASS [" + name + "]: PostgreSQL schema, numeric registration, external approval, ms-core (Menu.enabled=" + (scenario.expectMenu === true) + "), ms-character, ms-spawn, ms-hud and ms-inventory (isReady, tables) exports, play_seconds, ensure and clean shutdown");
    return directory;
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, "exit").catch(() => {}); }
    if (adminSql) await adminSql.close(); await server.stop(); await engine.close();
  }
}
async function main() {
  // Optional filter: node smoke-runtime.js menuOff outdated
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENARIOS);
  for (const name of names) {
    if (!SCENARIOS[name]) throw new Error("Unknown smoke scenario: " + name);
    console.log("Isolated runtime logs: " + await runScenario(name));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
