const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const TIMEOUT = 60000;
const lines = [];

function report(line) {
    lines.push(line);
    fs.writeFileSync(process.env.VELES_REPORT, lines.join("\n"));
}

async function until(condition, description) {
    const end = Date.now() + TIMEOUT;

    while (Date.now() < end) {
        const value = await condition();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
    }

    throw new Error(`Timed out: ${description}`);
}

async function check(name, action) {
    try {
        await action();
        report(`ok   ${name}`);
    } catch (error) {
        report(`FAIL ${name}: ${error.stack}`);
        throw error;
    }
}

function positionOf(document, text, offset = 0) {
    const index = document.getText().indexOf(text);
    assert.notEqual(index, -1, text);
    return document.positionAt(index + offset);
}

exports.run = async () => {
    const execute = vscode.commands.executeCommand;
    let extension;
    let document;

    await check("the package is installed", async () => {
        await execute("workbench.extensions.installExtension", vscode.Uri.file(process.env.VELES_VSIX));
        extension = await until(() => vscode.extensions.getExtension("bithynia.veles-analyzer"), "the installed extension");
        const server = path.join(extension.extensionPath, "bin", process.platform === "win32" ? "veles-analyzer.exe" : "veles-analyzer");
        fs.accessSync(server, fs.constants.X_OK);
    });

    await check("the extension starts", async () => {
        document = await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, "Top.vel"));
        await vscode.window.showTextDocument(document);
        await until(() => extension.isActive, "the activation");
    });

    await check("the server that comes with the extension answers", async () => {
        const hovers = await until(async () => {
            const found = await execute("vscode.executeHoverProvider", document.uri, positionOf(document, "doubled ="));
            return found?.length ? found : undefined;
        }, "the hover");
        assert.match(hovers[0].contents[0].value, /Signal, `u8`, 8 bits/);
        assert.deepEqual(vscode.languages.getDiagnostics(document.uri), []);
    });

    await check("the colors of the server are used with every theme", async () => {
        const { enabled } = vscode.workspace.getConfiguration("editor", document).get("semanticHighlighting");
        assert.equal(enabled, true);
    });

    await check("a definition is found in another file", async () => {
        const [definition] = await execute("vscode.executeDefinitionProvider", document.uri, positionOf(document, "Counter {", 1));
        assert.equal(path.basename((definition.uri || definition.targetUri).fsPath), "Counter.vel");
    });

    await check("errors appear while typing", async () => {
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, positionOf(document, "    busy = "), "    let extra = missing;\n");
        await vscode.workspace.applyEdit(edit);
        const diagnostics = await until(() => {
            const found = vscode.languages.getDiagnostics(document.uri);
            return found.length ? found : undefined;
        }, "the error");
        assert.match(diagnostics[0].message, /missing/);
    });

    await check("keywords and functions are explained", async () => {
        const hovers = await execute("vscode.executeHoverProvider", document.uri, positionOf(document, "seq {", 1));
        assert.match(hovers[0].contents[0].value, /Sequential block/);
        const { items } = await execute("vscode.executeCompletionItemProvider", document.uri, positionOf(document, "missing", 0));
        assert.match(items.find(item => item.label === "cat").detail, /cat\(values/);
        assert.ok(items.some(item => item.label === "doubled"));
    });
};
