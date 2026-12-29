const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const TIMEOUT = 300000;

async function editorPath() {
    if (process.env.VSCODE_PATH) return process.env.VSCODE_PATH;
    const { downloadAndUnzipVSCode } = await import("@vscode/test-electron");
    return await downloadAndUnzipVSCode("stable");
}

async function main() {
    if (!process.argv[2]) throw new Error("Usage: node test/editor/run.js <package.vsix>");
    const vsix = path.resolve(process.argv[2]);
    const editor = await editorPath();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "veles-"));
    const workspace = path.join(folder, "project");
    const report = path.join(folder, "report.txt");
    fs.cpSync(path.join(ROOT, "test", "project"), workspace, { recursive: true });

    const { ELECTRON_RUN_AS_NODE, ...environment } = process.env;
    const result = spawnSync(editor, [
        "--no-sandbox",
        "--disable-gpu",
        "--disable-updates",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        `--user-data-dir=${path.join(folder, "data")}`,
        `--extensions-dir=${path.join(folder, "extensions")}`,
        `--extensionDevelopmentPath=${__dirname}`,
        `--extensionTestsPath=${path.join(__dirname, "suite.js")}`,
        workspace
    ], { env: { ...environment, VELES_VSIX: vsix, VELES_REPORT: report }, stdio: "inherit", timeout: TIMEOUT });

    if (fs.existsSync(report)) console.log(fs.readFileSync(report, "utf8"));

    try {
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
        console.log(`Could not delete ${folder}: ${error.message}`);
    }

    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`The tests failed in the editor (exit code: ${result.status ?? result.signal}).`);
}

main().catch(error => {
    console.error(error.message);
    process.exit(1);
});
