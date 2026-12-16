import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const env = {
  ...readDotenv("apps/api/.env"),
  ...process.env,
};

const action = process.argv[2] || "help";
const whoami = ["whoami", "--auth-flow", "cli", "--skill-name", "baidu-drive", "--skill-version", "v1.7.8", "--json", "--no-check-update"];
const bdpan = env.BDPAN_PATH?.trim() || "bdpan";
const quarkSkillDir = env.QUARK_SKILL_DIR?.trim() || "/www/server/quarkclouddrive-1.0.14";
const quarkCli = join(quarkSkillDir, "scripts", "quark-drive.cjs");

const commands = {
  "baidu-whoami": {
    description: "Check whether bdpan is logged in.",
    command: quoteCommand([bdpan, ...whoami]),
  },
  "quark-login": {
    description: "Start Quark skill login.",
    command: `cd ${quoteShell(quarkSkillDir)} && CODEX_ENV=1 AI_AGENT=codex node scripts/quark-drive.cjs login`,
  },
  "quark-whoami": {
    description: "Check whether Quark skill is logged in.",
    command: `cd ${quoteShell(quarkSkillDir)} && CODEX_ENV=1 AI_AGENT=codex node scripts/quark-drive.cjs get-user-info`,
  },
};

if (action === "help" || action === "--help" || action === "-h") {
  printHelp();
  process.exit(0);
}

if (action === "baidu-whoami") {
  const result = spawnSync(bdpan, whoami, { encoding: "utf8", env, shell: false });
  let state;
  try { state = JSON.parse(result.stdout); } catch { fail("无法检查百度网盘登录状态"); }
  if (result.status !== 0 || typeof state?.authenticated !== "boolean" || typeof state?.has_valid_token !== "boolean") {
    fail("无法检查百度网盘登录状态");
  }
  console.log(state.authenticated && state.has_valid_token ? "服务器级百度网盘已登录" : "服务器级百度网盘未登录");
} else if (action === "quark-login") {
  ensureQuarkCli();
  run(process.execPath, [quarkCli, "login"], { cwd: quarkSkillDir, env: quarkEnv() });
} else if (action === "quark-whoami") {
  ensureQuarkCli();
  run(process.execPath, [quarkCli, "get-user-info"], { cwd: quarkSkillDir, env: quarkEnv() });
} else {
  printHelp();
  fail(`Unknown storage auth action: ${action}`);
}

function printHelp() {
  console.log("Wallpaper Manager storage CLI diagnostic helper");
  console.log("");
  console.log("Business authorization must be completed in the admin console: 网盘账号 -> 新增账号 -> 授权.");
  console.log("These commands only test server-level CLI availability and do not create managed storage accounts.");
  console.log("");
  console.log("Usage:");
  console.log("  npm run auth:storage -- baidu-whoami");
  console.log("  npm run auth:storage -- quark-login");
  console.log("  npm run auth:storage -- quark-whoami");
  console.log("");
  console.log("Resolved commands:");
  for (const [key, item] of Object.entries(commands)) {
    console.log(`- ${key}: ${item.description}`);
    console.log(`  ${item.command}`);
  }
}

function run(command, args, options = {}) {
  console.log(`Running: ${quoteCommand([command, ...args])}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    stdio: "inherit",
    shell: false,
  });
  if (result.error) fail(result.error.message);
  process.exit(typeof result.status === "number" ? result.status : 1);
}

function ensureQuarkCli() {
  if (!existsSync(quarkCli)) {
    fail(`Quark skill CLI not found: ${quarkCli}`);
  }
}

function quarkEnv() {
  return {
    CODEX_ENV: "1",
    AI_AGENT: "codex",
  };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function quoteCommand(parts) {
  return parts.map(quoteShell).join(" ");
}

function quoteShell(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function readDotenv(path) {
  const fullPath = join(process.cwd(), path);
  if (!existsSync(fullPath)) return {};
  return Object.fromEntries(
    readFileSync(fullPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const index = line.indexOf("=");
        return index === -1 ? [line, ""] : [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}
