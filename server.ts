import * as vscode from "vscode";
import { ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ServerProject {
    folder: string;
    includePaths: string[];
}

export interface ServerOptions {
    projects: ServerProject[];
    files: string[];
}

export type ServerState = "starting" | "running" | "stopped";

export interface RequestOptions {
    interrupted?: () => Error;
    report?: boolean;
}

interface Message {
    id?: number | string | null;
    method?: string;
    params?: any;
    result?: any;
    error?: { code: number; message: string };
}

const COPY_PATTERN = /^veles-analyzer-[0-9a-f]{16}(?:\.exe)?$/;
const CRASH_WINDOW = 180000;
const CRASH_LIMIT = 5;
const RESTART_DELAY = 1000;
const EXIT_DELAY = 1000;
const START_LIMIT = 5000;
const METHOD_NOT_FOUND = -32601;
const INTERRUPTIONS = [-32800, -32801, -32802];
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const CLIENT_CAPABILITIES = {
    general: { positionEncodings: ["utf-16"] },
    workspace: {
        workspaceEdit: { documentChanges: true, resourceOperations: ["create", "rename", "delete"] },
        didChangeConfiguration: { dynamicRegistration: false },
        didChangeWatchedFiles: { dynamicRegistration: false },
        symbol: { dynamicRegistration: false }
    },
    textDocument: {
        synchronization: { dynamicRegistration: false },
        publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] }, versionSupport: true },
        hover: { contentFormat: ["markdown", "plaintext"] },
        definition: { linkSupport: true },
        references: {},
        documentHighlight: {},
        rename: { prepareSupport: true, prepareSupportDefaultBehavior: 1 },
        completion: {
            contextSupport: true,
            insertTextMode: 2,
            completionItem: {
                snippetSupport: true,
                labelDetailsSupport: true,
                documentationFormat: ["markdown"],
                tagSupport: { valueSet: [1] },
                deprecatedSupport: true,
                preselectSupport: true,
                insertReplaceSupport: true,
                commitCharactersSupport: true,
                insertTextModeSupport: { valueSet: [1, 2] },
                resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] }
            }
        },
        semanticTokens: {
            requests: { full: true },
            tokenTypes: ["class", "enum", "type", "typeParameter", "parameter", "variable", "property", "enumMember", "function"],
            tokenModifiers: ["declaration", "readonly", "defaultLibrary"],
            formats: ["relative"],
            serverCancelSupport: true
        },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true }
    }
};

export function toRange(range: any): vscode.Range {
    return new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
}

function toDiagnostic(item: any): vscode.Diagnostic {
    const severity = item.severity === 2 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
    const diagnostic = new vscode.Diagnostic(toRange(item.range), item.message, severity);
    diagnostic.source = item.source;
    diagnostic.tags = item.tags;

    if (item.relatedInformation) {
        diagnostic.relatedInformation = item.relatedInformation.map((related: any) => new vscode.DiagnosticRelatedInformation(
            new vscode.Location(vscode.Uri.parse(related.location.uri), toRange(related.location.range)),
            related.message
        ));
    }

    return diagnostic;
}

function wellFormed(text: string): string {
    return text.replace(LONE_SURROGATE, "\uFFFD");
}

function isChecked(document: vscode.TextDocument): boolean {
    return document.languageId === "veles" && document.uri.scheme === "file";
}

export class AnalyzerServer implements vscode.Disposable {
    private process: ChildProcess | undefined;
    private executable = "";
    private options: ServerOptions = { projects: [], files: [] };
    private sentOptions = "";
    private buffer = Buffer.alloc(0);
    private ready = false;
    private currentState: ServerState = "starting";
    private announced: any = {};
    private lastRequest = 0;
    private readonly missing = new Set<string>();
    private readonly pending = new Map<number, (message?: Message) => void>();
    private failed = false;
    private waiting = false;
    private crashes: number[] = [];
    private restartTimer: ReturnType<typeof setTimeout> | undefined;
    private changeTimer: ReturnType<typeof setTimeout> | undefined;
    private startTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly changes = new Map<string, number>();
    private readonly status = vscode.languages.createLanguageStatusItem("veles.server", { language: "veles", scheme: "file" });
    private readonly subscriptions: vscode.Disposable[] = [];
    private readonly stateChanged = new vscode.EventEmitter<void>();
    private readonly analyzed = new vscode.EventEmitter<void>();
    readonly onDidChangeState = this.stateChanged.event;
    readonly onDidAnalyze = this.analyzed.event;

    constructor(
        private readonly storage: string,
        private readonly diagnostics: vscode.DiagnosticCollection,
        private readonly output: vscode.OutputChannel,
        private readonly giveUp: () => void
    ) {
        this.status.name = "Veles Analyzer";
        this.status.text = "Veles Analyzer";

        this.subscriptions.push(
            this.status,
            this.stateChanged,
            this.analyzed,
            vscode.workspace.onDidOpenTextDocument(document => this.open(document)),
            vscode.workspace.onDidChangeTextDocument(event => this.change(event)),
            vscode.workspace.onDidCloseTextDocument(document => this.close(document))
        );
    }

    get active(): boolean {
        return this.executable !== "" && !this.failed;
    }

    get state(): ServerState {
        return this.currentState;
    }

    get capabilities(): any {
        return this.ready ? this.announced : {};
    }

    supports(capability: string, method: string): boolean {
        return Boolean(this.capabilities[capability]) && !this.missing.has(method);
    }

    request(method: string, params: unknown, token?: vscode.CancellationToken, options: RequestOptions = {}): Promise<any> {
        return new Promise((resolve, reject) => {
            const interrupt = (): void => {
                if (options.interrupted) reject(options.interrupted()); else resolve(undefined);
            };

            if (!this.process || !this.ready || token?.isCancellationRequested) {
                interrupt();
                return;
            }

            const id = ++this.lastRequest;

            const cancellation = token?.onCancellationRequested(() => {
                if (!this.pending.delete(id)) return;
                cancellation?.dispose();
                this.notify("$/cancelRequest", { id });
                interrupt();
            });

            this.pending.set(id, message => {
                cancellation?.dispose();
                const error = message?.error;

                if (!message || error && INTERRUPTIONS.includes(error.code)) {
                    interrupt();
                } else if (!error) {
                    resolve(message.result ?? undefined);
                } else if (error.code === METHOD_NOT_FOUND) {
                    interrupt();
                    if (this.missing.has(method)) return;
                    this.missing.add(method);
                    this.enter("running");
                } else if (options.report) {
                    reject(new Error(error.message));
                } else {
                    this.output.appendLine(`${method}: ${error.message}`);
                    resolve(undefined);
                }
            });

            this.write(this.process, { id, method, params });
        });
    }

    private enter(state: ServerState): void {
        clearTimeout(this.startTimer);
        if (state === "starting") this.startTimer = setTimeout(() => this.enter("stopped"), START_LIMIT);
        if (state === this.currentState && state !== "running") return;
        this.currentState = state;
        this.stateChanged.fire();
    }

    private abandon(): void {
        const requests = [...this.pending.values()];
        this.pending.clear();
        for (const settle of requests) settle();
    }

    configure(executable: string | undefined, options: ServerOptions, force = false): void {
        const changed = (executable || "") !== this.executable;
        this.options = options;

        if (changed) {
            if (this.executable) fs.unwatchFile(this.executable);
            this.executable = executable || "";
            if (this.executable) fs.watchFile(this.executable, { interval: 2000 }, current => { if (current.isFile()) this.restart(); });
        }

        if (changed || this.failed || force) {
            this.restart();
        } else if (this.executable) {
            this.sendOptions();
        } else {
            this.enter("stopped");
        }
    }

    private sendOptions(): void {
        const text = JSON.stringify(this.options);
        if (!this.ready || text === this.sentOptions) return;
        this.sentOptions = text;
        this.notify("workspace/didChangeConfiguration", { settings: this.options });
        this.analyzed.fire();
    }

    fileChanged(uri: vscode.Uri, type: number): void {
        const key = uri.toString();
        const previous = this.changes.get(key);
        this.changes.set(key, previous !== undefined && previous !== type ? 1 : type);
        clearTimeout(this.changeTimer);

        this.changeTimer = setTimeout(() => {
            const changes = [...this.changes].map(([uri, type]) => ({ uri, type }));
            this.changes.clear();
            if (this.ready) this.notify("workspace/didChangeWatchedFiles", { changes });
        }, 50);
    }

    dispose(): void {
        if (this.executable) fs.unwatchFile(this.executable);
        this.executable = "";
        clearTimeout(this.changeTimer);
        this.stop();
        clearTimeout(this.startTimer);
        for (const subscription of this.subscriptions) subscription.dispose();
    }

    private restart(): void {
        this.crashes = [];
        this.failed = false;
        this.stop();
        this.diagnostics.clear();
        this.start();
    }

    private stop(): void {
        clearTimeout(this.restartTimer);
        this.waiting = false;
        this.status.busy = false;
        const child = this.process;
        this.process = undefined;
        this.ready = false;
        this.abandon();
        if (!child) return;
        const timer = setTimeout(() => child.kill(), EXIT_DELAY);
        child.once("exit", () => clearTimeout(timer));
        this.write(child, { id: "shutdown", method: "shutdown" });
        this.write(child, { method: "exit" });
        child.stdin?.end();
    }

    private copy(): string {
        const stat = fs.statSync(this.executable);
        const name = createHash("sha1").update(`${this.executable}|${stat.mtimeMs}|${stat.size}`).digest("hex").slice(0, 16);
        const target = path.join(this.storage, `veles-analyzer-${name}${path.extname(this.executable)}`);
        fs.mkdirSync(this.storage, { recursive: true });

        for (const entry of fs.readdirSync(this.storage)) {
            const file = path.join(this.storage, entry);
            if (!COPY_PATTERN.test(entry) || file === target) continue;

            try {
                fs.unlinkSync(file);
            } catch {
                continue;
            }
        }

        if (!fs.existsSync(target)) {
            const temporary = `${target}.${process.pid}`;

            try {
                fs.copyFileSync(this.executable, temporary);
                fs.renameSync(temporary, target);
            } catch (error) {
                fs.rmSync(temporary, { force: true });
                if (!fs.existsSync(target)) throw error;
            }
        }

        return target;
    }

    private start(): void {
        if (!this.executable || this.process || this.failed) {
            if (!this.process) this.enter("stopped");
            return;
        }

        this.enter("starting");
        let child: ChildProcess;

        try {
            child = spawn(this.copy(), [], { cwd: this.storage, windowsHide: true, stdio: "pipe" });
        } catch (error) {
            this.crashed(`Could not start the analyzer: ${String(error)}`);
            return;
        }

        this.process = child;
        this.buffer = Buffer.alloc(0);
        child.stdin?.on("error", () => undefined);
        child.stderr?.on("data", (data: Buffer) => this.output.append(data.toString("utf8")));
        child.stdout?.on("data", (data: Buffer) => { if (this.process === child) this.receive(data); });
        child.once("error", error => { if (this.process === child) this.crashed(`Could not start the analyzer: ${String(error)}`); });
        child.once("exit", code => { if (this.process === child) this.crashed(`The analyzer stopped unexpectedly (exit code: ${code}).`); });
        this.sentOptions = JSON.stringify(this.options);
        this.write(child, { id: "initialize", method: "initialize", params: { processId: process.pid, capabilities: CLIENT_CAPABILITIES, initializationOptions: this.options } });
    }

    private crashed(reason: string): void {
        const started = this.ready;
        this.output.appendLine(reason);
        this.process = undefined;
        this.ready = false;
        this.status.busy = false;
        this.abandon();
        const now = Date.now();
        this.crashes = [...this.crashes.filter(time => now - time < CRASH_WINDOW), now];

        if (this.crashes.length >= CRASH_LIMIT || (!started && this.crashes.length > 1)) {
            this.failed = true;
            this.output.appendLine("The analyzer does not start or stopped too often; files are checked with velesc until the settings change or the analyzer is rebuilt.");
            this.diagnostics.clear();
            this.enter("stopped");
            this.giveUp();
        } else if (this.crashes.length === 1) {
            this.enter("starting");
            this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY);
        } else {
            this.waiting = true;
            this.enter("stopped");
        }
    }

    private receive(data: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, data]);

        for (;;) {
            const end = this.buffer.indexOf("\r\n\r\n");
            if (end < 0) return;
            const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.toString("ascii", 0, end))?.[1]);
            const start = end + 4;
            if (this.buffer.length < start + length) return;
            const message: Message = JSON.parse(this.buffer.toString("utf8", start, start + length));
            this.buffer = this.buffer.subarray(start + length);
            this.handle(message);
        }
    }

    private handle(message: Message): void {
        if (message.id === "initialize" && !message.method) {
            this.ready = true;
            this.announced = message.result?.capabilities || {};
            this.missing.clear();
            this.notify("initialized", {});
            this.sendOptions();
            this.diagnostics.clear();
            for (const document of vscode.workspace.textDocuments) this.open(document);
            this.enter("running");
        } else if (message.method === "textDocument/publishDiagnostics") {
            this.publish(message.params);
        } else if (message.method === "$/veles/status") {
            this.status.busy = message.params.busy;
            if (!message.params.busy) this.analyzed.fire();
        } else if (typeof message.id === "number" && !message.method) {
            const settle = this.pending.get(message.id);
            this.pending.delete(message.id);
            settle?.(message);
        } else if (message.id !== undefined && message.id !== null && message.method && this.process) {
            this.write(this.process, { id: message.id, error: { code: METHOD_NOT_FOUND, message: `Unknown method '${message.method}'.` } });
        }
    }

    private publish(params: any): void {
        const uri = vscode.Uri.parse(params.uri);
        const key = uri.toString();

        if (params.version !== undefined) {
            const document = vscode.workspace.textDocuments.find(document => document.uri.toString() === key);
            if (document && document.version !== params.version) return;
        }

        this.diagnostics.set(uri, params.diagnostics.map(toDiagnostic));
    }

    private wake(): void {
        if (!this.waiting) return;
        this.waiting = false;
        this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY);
    }

    private open(document: vscode.TextDocument): void {
        if (!isChecked(document)) return;
        this.wake();
        if (!this.ready) return;
        const { uri, languageId, version } = document;
        this.notify("textDocument/didOpen", { textDocument: { uri: uri.toString(), languageId, version, text: wellFormed(document.getText()) } });
    }

    private change(event: vscode.TextDocumentChangeEvent): void {
        if (!isChecked(event.document) || !event.contentChanges.length) return;

        this.wake();
        if (!this.ready) return;
        const contentChanges = event.contentChanges.map(change => ({ range: { start: change.range.start, end: change.range.end }, text: wellFormed(change.text) }));
        this.notify("textDocument/didChange", { textDocument: { uri: event.document.uri.toString(), version: event.document.version }, contentChanges });
    }

    private close(document: vscode.TextDocument): void {
        if (this.ready && isChecked(document)) this.notify("textDocument/didClose", { textDocument: { uri: document.uri.toString() } });
    }

    private notify(method: string, params: unknown): void {
        if (this.process) this.write(this.process, { method, params });
    }

    private write(child: ChildProcess, message: Message): void {
        if (!child.stdin?.writable) return;
        const text = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
        child.stdin.write(`Content-Length: ${text.length}\r\n\r\n`);
        child.stdin.write(text);
    }
}
