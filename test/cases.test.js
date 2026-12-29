const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const { Client, uriOf } = require("./client");

const SERVER = path.join(path.resolve(__dirname, ".."), "bin", process.platform === "win32" ? "veles-analyzer.exe" : "veles-analyzer");
const PORTS = "(x: in u8, result: out u8)";

let folder;
let client;

beforeEach(() => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "veles-")));
});

afterEach(async () => {
    const code = await client.close();
    fs.rmSync(folder, { recursive: true, force: true });
    assert.equal(code, 0);
});

function write(files) {
    for (const [name, text] of Object.entries(files)) {
        const file = path.join(folder, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }
}

function options(projects, files) {
    return {
        projects: projects.map(([name, ...includes]) => ({ folder: name && path.join(folder, name), includePaths: includes.map(include => path.join(folder, include)) })),
        files: files.map(file => path.join(folder, file))
    };
}

async function start(projects, files) {
    client = new Client(SERVER);
    await client.request("initialize", { processId: process.pid, capabilities: {}, initializationOptions: options(projects, files) });
    client.notify("initialized", {});
}

function open(name) {
    const file = path.join(folder, name);
    return client.open(file, fs.readFileSync(file, "utf8"));
}

function messages(name) {
    return (client.diagnostics.get(uriOf(path.join(folder, name))) || []).map(problem => problem.message);
}

async function single(text) {
    write({ "Top.vel": text });
    await start([["."]], ["Top.vel"]);
    return open("Top.vel");
}

function at(name, searched, offset = 0) {
    const text = fs.readFileSync(path.join(folder, name), "utf8");
    const index = text.indexOf(searched);
    assert.notEqual(index, -1, searched);
    const lines = text.slice(0, index + offset).split("\n");
    return { textDocument: { uri: uriOf(path.join(folder, name)) }, position: { line: lines.length - 1, character: lines[lines.length - 1].length } };
}

async function renamed(name, searched, offset, newName) {
    const { changes } = await client.request("textDocument/rename", { ...at(name, searched, offset), newName });
    const result = {};

    for (const [uri, edits] of Object.entries(changes)) {
        const file = decodeURIComponent(uri.split("/").pop());
        const text = fs.readFileSync(path.join(folder, file), "utf8");
        const starts = text.split("\n").reduce((list, line) => [...list, list[list.length - 1] + line.length + 1], [0]);
        const spans = edits.map(({ range, newText }) => [starts[range.start.line] + range.start.character, starts[range.end.line] + range.end.character, newText]);
        result[file] = spans.sort((a, b) => b[0] - a[0]).reduce((old, [first, last, inserted]) => old.slice(0, first) + inserted + old.slice(last), text);
    }

    return result;
}

async function compiles(files) {
    for (const [name, text] of Object.entries(files)) {
        const file = path.join(folder, name);
        assert.deepEqual(await client.change(file, text), [], text);
        await client.change(file, fs.readFileSync(file, "utf8"));
    }
}

async function hover(name, searched, offset = 0) {
    return (await client.request("textDocument/hover", at(name, searched, offset))).contents.value;
}

async function labels(text) {
    const marked = text.replace("|", "");
    write({ "Top.vel": marked });
    await client.change(path.join(folder, "Top.vel"), marked);
    const lines = text.slice(0, text.indexOf("|")).split("\n");
    const position = { line: lines.length - 1, character: lines[lines.length - 1].length };
    const items = await client.request("textDocument/completion", { textDocument: { uri: uriOf(path.join(folder, "Top.vel")) }, position });
    return items.map(item => item.label);
}

test("a library uses the include paths of the project", async () => {
    write({
        "proj/Top.vel": "#[include \"X.vel\"]\nmodule Top(a: in u8, y: out u8) { let i = X { a }; y = i.y + typo; }\n",
        "lib/X.vel": "#[include \"Y.vel\"]\nmodule X(a: in u8, y: out u8) { y = a + STEP; }\n",
        "more/Y.vel": "const STEP = 1;\n"
    });
    await start([["proj", "lib", "more"]], ["proj/Top.vel"]);
    assert.deepEqual((await open("proj/Top.vel")).map(problem => problem.message), ["Cannot find 'typo' in this scope."]);
    assert.deepEqual(messages("lib/X.vel"), []);
});

test("a file outside of every folder uses the general include paths", async () => {
    write({ "single/Top.vel": "#[include \"A.vel\"]\nconst B = A;\n", "libs/A.vel": "const A = 1;\n" });
    await start([["", "libs"]], []);
    assert.deepEqual(await open("single/Top.vel"), []);
});

test("an included file that appears without an event is read", async () => {
    write({ "proj/Top.vel": "#[include \"X.vel\"]\nconst B = A;\n" });
    fs.mkdirSync(path.join(folder, "lib"));
    await start([["proj", "lib"]], ["proj/Top.vel"]);
    assert.match((await open("proj/Top.vel"))[0].message, /Cannot find included file/);
    write({ "lib/X.vel": "const A = 1;\n" });
    assert.deepEqual(await client.change(path.join(folder, "proj/Top.vel"), "#[include \"X.vel\"]\nconst C = A;\n"), []);
});

test("a file that cannot be read is reported at its include", async () => {
    write({ "Top.vel": "#[include \"X.vel\"]\nconst B = 1;\n", "X.vel": Buffer.from([0x2f, 0x2f, 0xfe, 0xf0, 0x0a]) });
    await start([["."]], ["Top.vel", "X.vel"]);
    const [problem] = await open("Top.vel");
    assert.match(problem.message, /Failed to read file .*UTF-8/);
    assert.equal(problem.range.start.line, 0);
});

test("files that include each other are checked together", async () => {
    write({ "A.vel": "#[include \"B.vel\"]\nconst A = COUNT;\n", "B.vel": "#[include \"A.vel\", \"C.vel\"]\nconst B = COUNT;\n", "C.vel": "const COUNT = 1;\nconst C = A;\n" });
    await start([["."]], ["A.vel", "B.vel", "C.vel"]);
    assert.deepEqual(await open("C.vel"), []);
    const references = await client.request("textDocument/references", { ...at("C.vel", "COUNT"), context: { includeDeclaration: true } });
    assert.equal(references.length, 3);
});

test("many errors are published quickly", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `    let s${i}: u8 = a + MISSING;\n`).join("");
    const begin = Date.now();
    const problems = await single(`module T(a: in u8, y: out u8) {\n${lines}    y = a;\n}\n`);
    assert.equal(problems.length, 2000);
    assert.ok(Date.now() - begin < 5000, `${Date.now() - begin} ms`);
});

test("deep loops end with an error", async () => {
    const [problem] = await single("module T(a: in u8, y: out u8) {\n    comb {\n        y = a;\n        for i in 0..200 { for j in 0..200 { for k in 0..200 { y = a; } } }\n    }\n}\n");
    assert.match(problem.message, /at most 1048576 iterations/);
});

test("removed files and folders are forgotten", async () => {
    write({ "a/L.vel": "const L = 1;\n", "b/Old.vel": "#[include \"../a/L.vel\"]\nconst OLD = nope;\n", "b/sub/Deep.vel": "const DEEP = 1;\n" });
    await start([["a"], ["b"]], ["a/L.vel", "b/Old.vel", "b/sub/Deep.vel"]);
    await open("a/L.vel");
    assert.equal(messages("b/Old.vel").length, 1);
    const symbols = async query => (await client.request("workspace/symbol", { query })).map(symbol => symbol.name);
    assert.deepEqual(await symbols("deep"), ["DEEP"]);
    fs.rmSync(path.join(folder, "b/sub"), { recursive: true });
    client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(path.join(folder, "b/sub")), type: 3 }] });
    assert.deepEqual(await symbols("deep"), []);
    client.notify("workspace/didChangeConfiguration", { settings: options([["a"]], ["a/L.vel"]) });
    await client.until(() => messages("b/Old.vel").length === 0, "the removed folder");
    assert.deepEqual(await symbols("old"), []);
});

test("instances with the same name in both branches", async () => {
    const text = `const FAST = 0;\nmodule A${PORTS} { result = x; }\nmodule B${PORTS} { result = x + 1; }\nmodule T(x: in u8, y: out u8) { if FAST == 1 { let core = A { x }; } else { let core = B { x }; } y = core.result; }\n`;
    assert.deepEqual(await single(text), []);
    assert.match(await hover("Top.vel", "core.result", 5), /^[^-]*Output of `B`[^-]*$/);
    const result = await renamed("Top.vel", "result: out", 0, "zz");
    assert.equal(result["Top.vel"].match(/\bzz\b/g).length, 5);
    await compiles(result);
});

test("enums with the same name in both branches", async () => {
    const text = "const FAST = 0;\nmodule T(x: in bool, y: out bool) {\n    if FAST == 1 { enum S: u8 { Idle = 1, Run = 2 } } else { enum S: u8 { Idle = 7, Run = 9, Stop = 11 } }\n    let s: S = if x { S::Idle } else { S::Stop };\n    y = s == S::Idle;\n}\n";
    assert.deepEqual(await single(text), []);
    assert.match(await hover("Top.vel", "S::Idle", 3), /= `7`/);
    const result = await renamed("Top.vel", "Idle = 7", 0, "Zed");
    assert.equal(result["Top.vel"].match(/\bZed\b/g).length, 4);
    await compiles(result);
    await compiles(await renamed("Top.vel", "S::Stop", 3, "Halt"));
});

test("a constant of a loop stays in the loop", async () => {
    const text = "const W = 8;\nmodule T(a: in u8, y: out u8, z: out u8) {\n    for i in 0..2 { const W = 4; let p: u<W> = a[i + W - 1:i]; }\n    let q: u<W> = a;\n    y = q;\n    z = p[0] as u8;\n}\n";
    assert.deepEqual(await single(text), []);
    assert.match(await hover("Top.vel", "q: u<W>", 5), /Constant = `8`/);
    await compiles(await renamed("Top.vel", "W = 8", 0, "WW"));
    await compiles(await renamed("Top.vel", "W = 4", 0, "WW"));
});

test("signals of loops in both branches belong together", async () => {
    const text = "const FAST = 0;\nmodule T(a: in u8, y: out bool) {\n    if FAST == 1 { for i in 0..2 { let bits = a[i]; } } else { for i in 0..4 { let bits = a[i + 1]; } }\n    y = bits[0];\n}\n";
    assert.deepEqual(await single(text), []);
    const result = await renamed("Top.vel", "bits[0]", 0, "zz");
    assert.equal(result["Top.vel"].match(/\bzz\b/g).length, 3);
    await compiles(result);
});

test("a constant that two designs define for a shared file", async () => {
    const top = width => `#[include "Common.vel"]\nconst WIDTH = ${width};\nmodule T(a: in u<WIDTH>, y: out u<WIDTH>) { let c = Core { a }; y = c.y; }\n`;
    write({ "Common.vel": "module Core(a: in u<WIDTH>, y: out u<WIDTH>) { y = a; }\n", "T.vel": top(8), "U.vel": top(16) });
    await start([["."]], ["Common.vel", "T.vel", "U.vel"]);
    assert.deepEqual(await open("T.vel"), []);
    const result = await renamed("T.vel", "WIDTH", 0, "ZW");
    assert.deepEqual(Object.keys(result).sort(), ["Common.vel", "T.vel", "U.vel"]);
    for (const text of Object.values(result)) assert.ok(!text.includes("WIDTH"));
});

test("names of array elements cannot be taken", async () => {
    await single("module T(a: in u8, y: out bool) {\n    for i in 0..2 { let x = a[i]; }\n    let other = a[3];\n    let b_0 = a[2];\n    y = x[0] && other && b_0;\n}\n");
    await assert.rejects(renamed("Top.vel", "other", 0, "x_0"), /already used/);
    await assert.rejects(renamed("Top.vel", "x = a", 0, "b"), /already used/);
    await compiles(await renamed("Top.vel", "other", 0, "x_a"));
});

test("hover counts the copies of nested loops", async () => {
    await single("module T(d: in u8, y: out u8) {\n    for r in 0..2 { for c in 0..3 { let cell: u8 = ((r * 2 + c) as u8) + d; } }\n    y = cell[1][2];\n}\n");
    assert.match(await hover("Top.vel", "cell"), /repeated 6 times/);
});

test("completion knows the place", async () => {
    const head = "const N = 4;\ntype Word = u8;\nenum State { Idle, Run }\n";
    await single(head);
    const has = (items, wanted, unwanted) => {
        for (const name of wanted) assert.ok(items.includes(name), `${name} in ${items}`);
        for (const name of unwanted) assert.ok(!items.includes(name), `${name} in ${items}`);
    };
    has(await labels(`${head}module T(a: in u<|>, y: out u<N>) { y = a; }`), ["N", "clog2"], ["module"]);
    has(await labels(`${head}module T(\n    #[if |]\n    a: in u8, y: out u8) { y = a; }`), ["N"], ["seq"]);
    has(await labels(`${head}module T(#[if N > 1] a: in u8, y: |) { y = a; }`), ["in", "out"], ["N"]);
    has(await labels(`${head}module T(a: in u8, y: out reg u8 = |) { }`), ["N"], ["in"]);
    has(await labels(`${head}type B = |;`), ["u8", "Word", "State"], ["N", "cat"]);
    has(await labels(`${head}module T(a: in u8) { enum Q { | } }`), [], ["let", "N"]);
    has(await labels(`${head}module T(a: in u8) { enum Q { A, | } }`), [], ["let", "N"]);
});

function contains(items, wanted, unwanted) {
    for (const name of wanted) assert.ok(items.includes(name), `${name} in ${items}`);
    for (const name of unwanted) assert.ok(!items.includes(name), `${name} in ${items}`);
}

test("a file that was only included answers after it is opened", async () => {
    write({ "T.vel": "#[include \"X.vel\"]\nconst T = X;\n", "X.vel": "const X = 5;\n", "O.vel": "const O = 1;\n" });
    await start([], []);
    await open("O.vel");
    await open("T.vel");
    client.notify("textDocument/didClose", { textDocument: { uri: uriOf(path.join(folder, "T.vel")) } });
    await client.request("textDocument/documentSymbol", { textDocument: { uri: uriOf(path.join(folder, "O.vel")) } });
    await open("X.vel");
    assert.match(await hover("X.vel", "X = 5"), /Constant = `5`/);
});

test("an edit only rebuilds the designs that hold the file", async () => {
    const files = { "C.vel": Array.from({ length: 1000 }, (_, i) => `const C${i} = ${i};\n`).join("") };
    for (let i = 0; i < 200; i++) files[`M${i}.vel`] = `#[include "C.vel"]\nmodule M${i}(a: in u8, y: out u8) { y = a; }\n`;
    write(files);
    await start([["."]], Object.keys(files));
    await open("C.vel");
    await open("M0.vel");
    const begin = Date.now();
    for (let i = 0; i < 5; i++) await client.change(path.join(folder, "M0.vel"), `${files["M0.vel"]}// ${i}\n`);
    assert.ok(Date.now() - begin < 1500, `${Date.now() - begin} ms`);
});

test("rename separates names that collide by mistake", async () => {
    await single("module T(a: in u8, y: out bool) {\n    let q = a[0];\n    let q = a[1];\n    for i in 0..2 { let t = a[i]; }\n    for j in 0..2 { let t = a[j + 2]; }\n    y = q && t[0];\n}\n");
    assert.equal((await renamed("Top.vel", "q = a[1]", 0, "qq"))["Top.vel"].match(/\bqq\b/g).length, 1);
    assert.equal((await renamed("Top.vel", "t = a[j", 0, "tt"))["Top.vel"].match(/\btt\b/g).length, 1);
});

test("rename refuses when a syntax error hides uses", async () => {
    const text = "module T(clk: in clock, rst: in reset, y: out u8) {\n    reg count: u8 = 0;\n    let other = 1 as u8;\n    seq { if count == 5 { count <- 0 } else { count <- count + 1; } }\n    y = count + other;\n}\n";
    assert.notDeepEqual(await single(text), []);
    await assert.rejects(renamed("Top.vel", "count", 0, "ticks"), /fix the syntax errors/);
    assert.ok((await renamed("Top.vel", "other", 0, "more"))["Top.vel"].includes("count + more"));
});

test("completion after initial values, directives and branches", async () => {
    await single("");
    const head = "enum S { Idle = 1, Run }\n";
    const port = "module T(clk: in clock, start: in bool, q: out reg u8 = 0) {\n";
    contains(await labels(`${head}${port}    |\n}`), ["let", "seq", "comb", "for"], ["cat", "true"]);
    contains(await labels(`${head}module T(q: out u8) {\n    |\n}`), ["let", "seq"], ["cat"]);
    contains(await labels(`${head}${port} reg s: S = S::Idle; seq { match s { S::Idle => q <- 1, S::Run => { | } } }\n}`), ["match", "for", "q"], ["cat", "let"]);
    contains(await labels("#[include \"Lib.vel\"]\n\n|\n"), ["module", "const", "enum"], ["as"]);
    contains(await labels("module T(\n    #[if 1 > 0]\n    |\n    q: out u8) { q = 0; }"), [], ["as"]);
    contains(await labels(`${port}    let k: u8 = if start { 1 } else { | };\n}`), ["cat", "true", "start"], ["let", "seq"]);
    contains(await labels(`${port}    let k: u8 = if start { 1 } else if start { | } else { 2 };\n}`), ["cat"], ["let"]);
    contains(await labels(`${port}    seq { q <- if start { 1 } else { | }; }\n}`), ["cat"], ["match"]);
    contains(await labels(`${port}    seq { if start { q <- 1; } else { | } }\n}`), ["match", "q"], ["cat"]);
    contains(await labels(`${port}    if 1 > 0 { let a = 1 as u8; } else { | }\n}`), ["let", "seq"], ["cat"]);
    contains(await labels(`module C(e: in bool, y: out u8) { y = 1; }\n${port}    let c = C { e: if start { | } else { false } };\n}`), ["cat", "true"], ["let"]);
    contains(await labels(`${port}    for lane in 0..4 { const W = lane; let b = | }\n}`), ["lane", "W"], []);
    contains(await labels(`${port}    for lane in 0..4 { const W = lane; let b = lane as u8; }\n    let z = |;\n}`), ["start"], ["lane", "W"]);
});

test("completion does not repeat punctuation", async () => {
    await single("");
    const core = "module Core(enable: in bool, y: out u8) { y = 0; }\n";

    const inserted = async (text, label) => {
        const marked = text.replace("|", "");
        await client.change(path.join(folder, "Top.vel"), marked);
        const position = { line: text.slice(0, text.indexOf("|")).split("\n").length - 1, character: text.slice(0, text.indexOf("|")).split("\n").pop().length };
        const items = await client.request("textDocument/completion", { textDocument: { uri: uriOf(path.join(folder, "Top.vel")) }, position });
        const item = items.find(item => item.label === label);
        return item.insertText || item.label;
    };

    assert.equal(await inserted(`${core}module T(go: in bool) { let c = Core { ena|: go }; }`, "enable"), "enable");
    assert.equal(await inserted(`${core}module T(go: in bool) { let c = Core { ena| }; }`, "enable"), "enable: $0");
    assert.equal(await inserted(`${core}module T(go: in bool) { let c = Co| { enable: go }; }`, "Core"), "Core");
    assert.equal(await inserted(`${core}module T(q: out u8) { q = cl|(8); }`, "clog2"), "clog2");
    assert.equal(await inserted(`${core}module T(q: out u8) { q = cl|; }`, "clog2"), "clog2($0)");
});

test("hover shows the right comment and the whole header", async () => {
    await single("// Durumlar\nenum State { Idle, Run }\n// Sayar\nmodule T(\n    clk: in clock, // 1) saat\n    // Adım\n    step: in u8,\n    y: out u8 /* ) */\n) {\n    y = step;\n}\n// Tek satır\nmodule U(a: in u8, y: out u8) { y = a; }\n");
    assert.ok(!(await hover("Top.vel", "Idle")).includes("Durumlar"));
    assert.ok((await hover("Top.vel", "State")).includes("Durumlar"));
    assert.ok((await hover("Top.vel", "step: in")).includes("Adım"));
    assert.ok(!(await hover("Top.vel", "a: in u8, y: out")).includes("Tek"));
    assert.match(await hover("Top.vel", "T(\n"), /y: out u8[^]*Sayar/);
});
