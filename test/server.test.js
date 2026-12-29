const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { Client, uriOf } = require("./client");

const ROOT = path.resolve(__dirname, "..");
const SERVER = path.join(ROOT, "bin", process.platform === "win32" ? "veles-analyzer.exe" : "veles-analyzer");

let folder;
let top;
let counter;
let source;
let library;
let client;
let legend;

async function start(directory, files) {
    const started = new Client(SERVER);
    const result = await started.request("initialize", {
        processId: process.pid,
        capabilities: {},
        initializationOptions: { projects: [{ folder: directory, includePaths: [] }], files }
    });
    started.notify("initialized", {});
    return [started, result];
}

function positionOf(text, searched, offset = 0) {
    const index = text.indexOf(searched);
    assert.notEqual(index, -1, searched);
    const lines = text.slice(0, index + offset).split("\n");
    return { line: lines.length - 1, character: lines[lines.length - 1].length };
}

function at(searched, offset = 0, text = source, file = top) {
    return { textDocument: { uri: uriOf(file) }, position: positionOf(text, searched, offset) };
}

function applied(text, edits) {
    const lines = text.split("\n");
    const offsetOf = ({ line, character }) => lines.slice(0, line).reduce((sum, item) => sum + item.length + 1, 0) + character;
    const sorted = edits.map(edit => [offsetOf(edit.range.start), offsetOf(edit.range.end), edit.newText]).sort((a, b) => b[0] - a[0]);
    return sorted.reduce((result, [first, last, inserted]) => result.slice(0, first) + inserted + result.slice(last), text);
}

async function labels(text, searched) {
    await client.change(top, text);
    const items = await client.request("textDocument/completion", at(searched, searched.length, text));
    await client.change(top, source);
    return items.sort((a, b) => a.sortText < b.sortText ? -1 : 1).map(item => item.label);
}

before(async () => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "veles-")));
    fs.cpSync(path.join(__dirname, "project"), folder, { recursive: true });
    top = path.join(folder, "Top.vel");
    counter = path.join(folder, "lib", "Counter.vel");

    for (const file of [top, counter]) fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
    source = fs.readFileSync(top, "utf8");
    library = fs.readFileSync(counter, "utf8");
    const [started, result] = await start(folder, [top, counter]);
    client = started;
    legend = result.capabilities.semanticTokensProvider.legend;
});

after(async () => {
    const code = await client.close();
    fs.rmSync(folder, { recursive: true, force: true });
    assert.equal(code, 0);
});

test("a correct file has no errors", async () => {
    assert.deepEqual(await client.open(top, source), []);
    assert.deepEqual(client.diagnostics.get(uriOf(counter)) || [], []);
});

test("errors appear while typing and disappear again", async () => {
    const [problem] = await client.change(top, source.replace("total = doubled", "total = missing"));
    assert.match(problem.message, /Cannot find 'missing'/);
    assert.deepEqual(problem.range.start, positionOf(source, "doubled + part"));
    assert.deepEqual(await client.change(top, source), []);
});

test("an error in an included file is shown there", async () => {
    await client.open(counter, library);
    const [problem] = await client.change(counter, library.replace("value + 1", "value + limit[0]"));
    assert.match(problem.message, /u8/);
    assert.deepEqual(client.diagnostics.get(uriOf(top)), []);
    assert.deepEqual(await client.change(counter, library), []);
});

test("one half written line does not hide the rest of the module", async () => {
    const problems = await client.change(top, source.replace("limit: LIMIT }", "limit: LIMIT. }"));
    assert.equal(problems.length, 1);
    const symbols = await client.request("textDocument/documentSymbol", { textDocument: { uri: uriOf(top) } });
    assert.ok(symbols[1].children.some(child => child.name === "doubled"));
    await client.change(top, source);
});

test("hover shows the type and the width", async () => {
    const hover = async (...position) => (await client.request("textDocument/hover", at(...position))).contents.value;
    assert.match(await hover("doubled ="), /let doubled: u8 = counter\.value[^]*Signal, `u8`, 8 bits/);
    assert.match(await hover("limit: LIMIT"), /Input of `Counter`, `u8`, 8 bits/);
    assert.match(await hover("LANES {"), /Constant = `2`/);
    assert.match(await hover("Run;"), /Variant of `Phase`, 3 bits = `4`/);
    assert.match(await hover("Counter {"), /value: out reg u8[^]*Counts up to a limit\./);
    assert.match(await hover("lane: in", 0, library, counter), /switched off/);
});

test("a definition is found in another file", async () => {
    const [port] = await client.request("textDocument/definition", at("value + counter"));
    assert.equal(port.uri, uriOf(counter));
    assert.deepEqual(port.range.start, positionOf(library, "value: out"));
    const [element] = await client.request("textDocument/definition", at("part[1]"));
    assert.deepEqual(element.range.start, positionOf(source, "part = Counter"));
});

test("references are found in every file", async () => {
    const references = await client.request("textDocument/references", { ...at("LANES {"), context: { includeDeclaration: true } });
    assert.deepEqual(references.map(item => path.basename(item.uri)).sort(), ["Counter.vel", "Counter.vel", "Counter.vel", "Top.vel"]);
});

test("rename keeps shorthand connections correct", async () => {
    const signal = await client.request("textDocument/rename", { ...at("enable: in bool"), newName: "active" });
    const renamed = applied(source, signal.changes[uriOf(top)]);
    assert.match(renamed, /Counter \{ enable: active, limit/);
    assert.match(renamed, /Counter \{ enable: active, limit: 3/);
    const port = await client.request("textDocument/rename", { ...at("enable: in", 0, library, counter), newName: "active" });
    assert.match(applied(source, port.changes[uriOf(top)]), /Counter \{ active: enable, limit/);
    assert.match(applied(library, port.changes[uriOf(counter)]), /if active && !done/);
});

test("rename refuses names that cannot work", async () => {
    const rename = newName => client.request("textDocument/rename", { ...at("doubled ="), newName });
    await assert.rejects(rename("total"), /already used/);
    await assert.rejects(rename("u8"), /cannot be used/);
    await assert.rejects(rename("seq"), /cannot be used/);
    await assert.rejects(rename("2x"), /cannot be used/);
});

test("completion knows outputs, inputs, variants and scopes", async () => {
    assert.deepEqual(await labels(source.replace("counter.value + counter", "counter. + counter"), "doubled = counter."), ["done", "value"]);
    assert.deepEqual(await labels(source.replace("enable, limit: LIMIT }", "enable,  }"), "enable, "), ["limit", "clk", "rst"]);
    assert.deepEqual(await labels(source.replace("Phase::Idle", "Phase::"), "= Phase::"), ["Idle", "Run"]);
    const values = await labels(source.replace("total = doubled", "total = "), "total = ");
    assert.ok(values.includes("doubled") && values.includes("LIMIT") && values.includes("cat"));
    assert.ok(!values.includes("lane") && !values.includes("limit"));
});

test("colors tell the kinds of names apart", async () => {
    const { data } = await client.request("textDocument/semanticTokens/full", { textDocument: { uri: uriOf(top) } });
    const kinds = new Map();
    let [row, column] = [0, 0];

    for (let i = 0; i < data.length; i += 5) {
        column = data[i] ? data[i + 1] : column + data[i + 1];
        row += data[i];
        kinds.set(`${row}:${column}`, legend.tokenTypes[data[i + 3]]);
    }

    const kindOf = searched => {
        const { line, character } = positionOf(source, searched);
        return kinds.get(`${line}:${character}`);
    };

    assert.equal(kindOf("Counter {"), "class");
    assert.equal(kindOf("Phase = "), "enum");
    assert.equal(kindOf("Run;"), "enumMember");
    assert.equal(kindOf("value + counter"), "property");
    assert.equal(kindOf("enable: in"), "parameter");
    assert.equal(kindOf("doubled ="), "variable");
});

test("a file that is created later is found", async () => {
    const extra = path.join(folder, "Extra.vel");
    const changed = source.replace("lib/Counter.vel\"", "lib/Counter.vel\", \"Extra.vel\"").replace("LIMIT = 9", "LIMIT = EXTRA");
    const problems = await client.change(top, changed);
    assert.ok(problems.some(problem => /Cannot find included file 'Extra.vel'/.test(problem.message)));
    fs.writeFileSync(extra, "const EXTRA = 5;\n");
    client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(extra), type: 1 }] });
    await client.until(() => client.diagnostics.get(uriOf(top)).length === 0, "the new file");
    await client.change(top, source);
});
