const { spawn } = require("node:child_process");

const TIMEOUT = 60000;

class Client {
    constructor(executable) {
        this.buffer = Buffer.alloc(0);
        this.replies = new Map();
        this.diagnostics = new Map();
        this.versions = new Map();
        this.waiting = new Set();
        this.errors = "";
        this.busy = false;
        this.next = 0;
        this.process = spawn(executable, [], { stdio: "pipe" });
        this.process.stdin.on("error", () => undefined);
        this.process.stderr.on("data", data => { this.errors += data; });
        this.process.stdout.on("data", data => this.receive(data));
        this.process.on("error", error => { this.errors += error.message; this.stop(null); });
        this.process.on("exit", (code, signal) => this.stop(code ?? signal));
    }

    stop(code) {
        this.exit = { code };
        this.wake();
    }

    wake() {
        for (const check of [...this.waiting]) check();
    }

    receive(data) {
        this.buffer = Buffer.concat([this.buffer, data]);

        for (;;) {
            const end = this.buffer.indexOf("\r\n\r\n");
            if (end < 0) break;
            const length = Number(/Content-Length: (\d+)/.exec(this.buffer.toString("ascii", 0, end))[1]);
            if (this.buffer.length < end + 4 + length) break;
            const message = JSON.parse(this.buffer.toString("utf8", end + 4, end + 4 + length));
            this.buffer = this.buffer.subarray(end + 4 + length);
            this.handle(message);
        }

        this.wake();
    }

    handle(message) {
        if (message.method === "$/veles/status") {
            this.busy = message.params.busy;
        } else if (message.method === "textDocument/publishDiagnostics") {
            this.diagnostics.set(message.params.uri, message.params.diagnostics);
            this.versions.set(message.params.uri, message.params.version);
        } else if (message.id !== undefined) {
            this.replies.set(message.id, message);
        }
    }

    until(condition, description) {
        return new Promise((resolve, reject) => {
            const finish = (action, value) => {
                clearTimeout(timer);
                this.waiting.delete(check);
                action(value);
            };

            const check = () => {
                if (condition()) finish(resolve);
                else if (this.exit) finish(reject, new Error(`The server stopped (${this.exit.code}) while waiting for ${description}. ${this.errors}`));
            };

            const timer = setTimeout(() => finish(reject, new Error(`No answer: ${description}. ${this.errors}`)), TIMEOUT);
            this.waiting.add(check);
            check();
        });
    }

    send(message) {
        const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
        this.process.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.process.stdin.write(body);
    }

    notify(method, params) {
        this.send({ method, params });
    }

    async request(method, params) {
        const id = ++this.next;
        this.send({ id, method, params });
        await this.until(() => this.replies.has(id), method);
        const reply = this.replies.get(id);
        if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
        return reply.result;
    }

    async open(file, text) {
        const uri = uriOf(file);
        this.notify("textDocument/didOpen", { textDocument: { uri, languageId: "veles", version: 1, text } });
        return await this.checked(uri, 1);
    }

    async change(file, text) {
        const uri = uriOf(file);
        const version = this.versions.get(uri) + 1;
        this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
        return await this.checked(uri, version);
    }

    async checked(uri, version) {
        await this.until(() => this.versions.get(uri) === version && !this.busy, `the diagnostics of ${uri}`);
        return this.diagnostics.get(uri);
    }

    async close() {
        await this.request("shutdown");
        this.notify("exit");
        await this.until(() => this.exit, "the exit");
        return this.exit.code;
    }
}

function uriOf(file) {
    const segments = file.split(/[\\/]/).map(encodeURIComponent);
    return (process.platform === "win32" ? "file:///" : "file://") + segments.join("/");
}

module.exports = { Client, uriOf };
