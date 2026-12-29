const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MACOS_VERSION = "11.0";
const WINDOWS = process.platform === "win32";
const EXTENSION = WINDOWS ? ".exe" : "";
const COMPILER = path.join("..", "Zircon", "bin", `zirconc${EXTENSION}`);
const SERVER = path.join("bin", `veles-analyzer${EXTENSION}`);

function fail(message) {
    console.error(message);
    process.exit(1);
}

function run(command, args) {
    console.log([command, ...args].join(" "));
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) fail(`Could not run ${command}: ${result.error.message}`);
    if (result.status !== 0) process.exit(result.status || 1);
}

function compile() {
    if (!fs.existsSync(COMPILER)) fail(`${COMPILER} was not found. The Zircon repository has to be next to this one.`);
    run(COMPILER, ["server/Main.zir", "-o", SERVER, "-I../Veles", ...(WINDOWS ? ["-lDbgHelp"] : []), "-O2"]);
}

function finish(prebuilt) {
    if (WINDOWS) {
        fs.copyFileSync(prebuilt, SERVER);
    } else if (process.platform === "darwin") {
        run("cc", ["-arch", "arm64", `-mmacosx-version-min=${MACOS_VERSION}`, prebuilt, "-o", SERVER]);
    } else {
        run("cc", ["-static", "-no-pie", prebuilt, "-o", SERVER, "-pthread"]);
    }
}

process.chdir(path.resolve(__dirname, ".."));
fs.mkdirSync("bin", { recursive: true });

if (process.env.VELES_ANALYZER_PREBUILT) {
    finish(process.env.VELES_ANALYZER_PREBUILT);
} else {
    compile();
}
