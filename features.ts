import * as vscode from "vscode";
import { AnalyzerServer, toRange } from "./server";

export interface Supplement {
    hover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined;
    describe(item: vscode.CompletionItem): void;
}

interface Fallback {
    capability: string;
    register: () => vscode.Disposable;
    active?: vscode.Disposable;
}

const METHODS: Record<string, string> = {
    hoverProvider: "textDocument/hover",
    definitionProvider: "textDocument/definition",
    referencesProvider: "textDocument/references",
    documentHighlightProvider: "textDocument/documentHighlight",
    renameProvider: "textDocument/rename",
    completionProvider: "textDocument/completion",
    semanticTokensProvider: "textDocument/semanticTokens/full",
    documentSymbolProvider: "textDocument/documentSymbol",
    workspaceSymbolProvider: "workspace/symbol"
};

const SNIPPET_FORMAT = 2;
const KEEP_WHITESPACE = 1;
const COMPLETION_ATTEMPTS = 8;

const interrupted = (): Error => new vscode.CancellationError();
const unanswered = (): Error => new Error("The analyzer could not answer, try again.");

function toList<T>(result: any, convert: (item: any) => T): T[] | undefined {
    if (!result) return undefined;
    return (Array.isArray(result) ? result : [result]).map(convert);
}

function toText(value: any): string | vscode.MarkdownString | undefined {
    if (!value) return undefined;
    if (typeof value === "string") return value;
    return value.kind === "markdown" ? new vscode.MarkdownString(value.value) : value.value;
}

function toMarkdown(value: any): vscode.MarkdownString {
    if (typeof value === "string") return new vscode.MarkdownString(value);
    if (value.language) return new vscode.MarkdownString().appendCodeblock(value.value, value.language);
    return value.kind === "plaintext" ? new vscode.MarkdownString().appendText(value.value) : new vscode.MarkdownString(value.value);
}

function toPosition(position: any): vscode.Position {
    return new vscode.Position(position.line, position.character);
}

function toLocation(item: any): vscode.Location {
    return new vscode.Location(vscode.Uri.parse(item.uri), item.range ? toRange(item.range) : new vscode.Range(0, 0, 0, 0));
}

function toLink(item: any): vscode.LocationLink {
    if (!item.targetUri) {
        const location = toLocation(item);
        return { targetUri: location.uri, targetRange: location.range };
    }

    return {
        originSelectionRange: item.originSelectionRange && toRange(item.originSelectionRange),
        targetUri: vscode.Uri.parse(item.targetUri),
        targetRange: toRange(item.targetRange),
        targetSelectionRange: toRange(item.targetSelectionRange)
    };
}

function toLocations(result: any): vscode.Location[] | vscode.LocationLink[] | undefined {
    const items = toList(result, item => item);
    return items?.some(item => item.targetUri) ? items.map(toLink) : items?.map(toLocation);
}

function toTextEdit(item: any): vscode.TextEdit {
    return new vscode.TextEdit(toRange(item.range), item.newText);
}

function toCommand(item: any): vscode.Command | undefined {
    return item && { title: item.title, command: item.command, arguments: item.arguments };
}

function toWorkspaceEdit(item: any): vscode.WorkspaceEdit {
    const result = new vscode.WorkspaceEdit();

    const replace = (uri: string, edits: any[]): void => {
        for (const edit of edits) result.replace(vscode.Uri.parse(uri), toRange(edit.range), edit.newText);
    };

    if (item.documentChanges) {
        for (const change of item.documentChanges) {
            switch (change.kind) {
                case "create": result.createFile(vscode.Uri.parse(change.uri), change.options); break;
                case "rename": result.renameFile(vscode.Uri.parse(change.oldUri), vscode.Uri.parse(change.newUri), change.options); break;
                case "delete": result.deleteFile(vscode.Uri.parse(change.uri), change.options); break;
                default: replace(change.textDocument.uri, change.edits);
            }
        }
    } else {
        for (const [uri, edits] of Object.entries<any[]>(item.changes || {})) replace(uri, edits);
    }

    return result;
}

function toCompletionRange(edit: any): vscode.Range | { inserting: vscode.Range; replacing: vscode.Range } {
    return edit.range ? toRange(edit.range) : { inserting: toRange(edit.insert), replacing: toRange(edit.replace) };
}

function limitRange(range: vscode.Range, end: vscode.Position): vscode.Range {
    return range.end.isAfter(end) ? new vscode.Range(range.start, end) : range;
}

function limitCompletion(item: vscode.CompletionItem, end: vscode.Position): void {
    if (item.range instanceof vscode.Range) {
        item.range = limitRange(item.range, end);
    } else if (item.range) {
        item.range = { inserting: limitRange(item.range.inserting, end), replacing: limitRange(item.range.replacing, end) };
    }
}

function toCompletion(item: any, defaults: any): vscode.CompletionItem {
    const label = item.labelDetails ? { label: item.label, detail: item.labelDetails.detail, description: item.labelDetails.description } : item.label;
    const result = new vscode.CompletionItem(label, item.kind ? item.kind - 1 : undefined);
    const text = item.textEdit?.newText ?? (defaults.editRange && item.textEditText) ?? item.insertText ?? item.label;
    const format = item.insertTextFormat ?? defaults.insertTextFormat;

    if (item.textEdit) {
        result.range = toCompletionRange(item.textEdit);
    } else if (defaults.editRange) {
        result.range = toCompletionRange(defaults.editRange.insert ? defaults.editRange : { range: defaults.editRange });
    }

    result.insertText = format === SNIPPET_FORMAT ? new vscode.SnippetString(text) : text;
    result.tags = item.tags || (item.deprecated ? [vscode.CompletionItemTag.Deprecated] : undefined);
    result.detail = item.detail;
    result.documentation = toText(item.documentation);
    result.sortText = item.sortText;
    result.filterText = item.filterText;
    result.preselect = item.preselect;
    result.commitCharacters = item.commitCharacters ?? defaults.commitCharacters;
    result.keepWhitespace = (item.insertTextMode ?? defaults.insertTextMode) === KEEP_WHITESPACE || undefined;
    result.additionalTextEdits = item.additionalTextEdits?.map(toTextEdit);
    result.command = toCommand(item.command);
    return result;
}

function toDocumentSymbol(item: any): vscode.DocumentSymbol {
    const selection = toRange(item.selectionRange);
    const result = new vscode.DocumentSymbol(item.name || "?", item.detail || "", item.kind - 1, toRange(item.range).union(selection), selection);
    result.tags = item.tags;
    result.children = (item.children || []).map(toDocumentSymbol);
    return result;
}

function toSymbolInformation(item: any): vscode.SymbolInformation {
    const result = new vscode.SymbolInformation(item.name, item.kind - 1, item.containerName || "", toLocation(item.location));
    result.tags = item.tags;
    return result;
}

function fromPosition(position: vscode.Position): unknown {
    return { line: position.line, character: position.character };
}

function identify(document: vscode.TextDocument): unknown {
    return { uri: document.uri.toString() };
}

function locate(document: vscode.TextDocument, position: vscode.Position): object {
    return { textDocument: identify(document), position: fromPosition(position) };
}

export class LanguageFeatures implements vscode.Disposable {
    private readonly fallbacks: Fallback[] = [];
    private readonly subscription: vscode.Disposable;
    private registered: vscode.Disposable[] = [];

    constructor(
        private readonly server: AnalyzerServer,
        private readonly selector: vscode.DocumentFilter,
        private readonly supplement: Supplement
    ) {
        this.subscription = server.onDidChangeState(() => this.update());
    }

    fallback(capability: string, register: () => vscode.Disposable): void {
        this.fallbacks.push({ capability, register });
    }

    dispose(): void {
        this.subscription.dispose();
        for (const provider of this.registered) provider.dispose();
        for (const fallback of this.fallbacks) fallback.active?.dispose();
    }

    private offers(capability: string): boolean {
        return this.server.supports(capability, METHODS[capability]);
    }

    private update(): void {
        if (this.server.state === "starting") return;
        const previous = this.registered;
        this.registered = this.server.state === "running" ? this.register() : [];

        for (const fallback of this.fallbacks) {
            const offered = this.offers(fallback.capability);

            if (offered) {
                fallback.active?.dispose();
                fallback.active = undefined;
            } else if (!fallback.active) {
                fallback.active = fallback.register();
            }
        }

        for (const provider of previous) provider.dispose();
    }

    private register(): vscode.Disposable[] {
        const { server, selector } = this;
        const capabilities = server.capabilities;
        const providers: vscode.Disposable[] = [];

        const add = (capability: string, register: () => vscode.Disposable): void => {
            if (this.offers(capability)) providers.push(register());
        };

        const locations = async (method: string, document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken) =>
            toLocations(await server.request(method, locate(document, position), token));

        add("hoverProvider", () => vscode.languages.registerHoverProvider(selector, {
            provideHover: (document, position, token) => this.hover(document, position, token)
        }));

        add("definitionProvider", () => vscode.languages.registerDefinitionProvider(selector, {
            provideDefinition: (document, position, token) => locations("textDocument/definition", document, position, token)
        }));

        add("referencesProvider", () => vscode.languages.registerReferenceProvider(selector, {
            async provideReferences(document, position, context, token) {
                const parameters = { ...locate(document, position), context: { includeDeclaration: context.includeDeclaration } };
                return toList(await server.request("textDocument/references", parameters, token), toLocation);
            }
        }));

        add("documentHighlightProvider", () => vscode.languages.registerDocumentHighlightProvider(selector, {
            async provideDocumentHighlights(document, position, token) {
                const result = await server.request("textDocument/documentHighlight", locate(document, position), token);
                return toList(result, item => new vscode.DocumentHighlight(toRange(item.range), (item.kind || 1) - 1));
            }
        }));

        add("renameProvider", () => vscode.languages.registerRenameProvider(selector, {
            provideRenameEdits: (document, position, name, token) => this.rename(document, position, name, token),
            prepareRename: capabilities.renameProvider.prepareProvider && server.supports("renameProvider", "textDocument/prepareRename")
                ? (document, position, token) => this.prepareRename(document, position, token)
                : undefined
        }));

        add("completionProvider", () => this.registerCompletion(capabilities.completionProvider));

        add("semanticTokensProvider", () => {
            const { legend, full } = capabilities.semanticTokensProvider;
            if (!full) return new vscode.Disposable(() => undefined);

            return vscode.languages.registerDocumentSemanticTokensProvider(selector, {
                onDidChangeSemanticTokens: server.onDidAnalyze,
                async provideDocumentSemanticTokens(document, token) {
                    const result = await server.request("textDocument/semanticTokens/full", { textDocument: identify(document) }, token, { interrupted });
                    return result && new vscode.SemanticTokens(new Uint32Array(result.data), result.resultId);
                }
            }, new vscode.SemanticTokensLegend(legend.tokenTypes, legend.tokenModifiers));
        });

        add("documentSymbolProvider", () => vscode.languages.registerDocumentSymbolProvider(selector, {
            async provideDocumentSymbols(document, token) {
                const result = await server.request("textDocument/documentSymbol", { textDocument: identify(document) }, token);
                return result?.[0]?.location ? toList(result, toSymbolInformation) : toList(result, toDocumentSymbol);
            }
        }));

        add("workspaceSymbolProvider", () => vscode.languages.registerWorkspaceSymbolProvider({
            provideWorkspaceSymbols: async (query, token) => toList(await server.request("workspace/symbol", { query }, token), toSymbolInformation)
        }));

        return providers;
    }

    private async hover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
        const result = await this.server.request("textDocument/hover", locate(document, position), token);
        const contents = toList(result?.contents, toMarkdown)?.filter(content => content.value);
        if (contents?.length) return new vscode.Hover(contents, result.range && toRange(result.range));
        return token.isCancellationRequested ? undefined : this.supplement.hover(document, position);
    }

    private async prepareRename(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Range | { range: vscode.Range; placeholder: string }> {
        const result = await this.server.request("textDocument/prepareRename", locate(document, position), token, { report: true, interrupted: unanswered });
        if (result?.start) return toRange(result);
        if (result?.range) return { range: toRange(result.range), placeholder: result.placeholder ?? document.getText(toRange(result.range)) };
        const word = result?.defaultBehavior && document.getWordRangeAtPosition(position);
        if (word) return word;
        throw new Error("This element cannot be renamed.");
    }

    private async rename(document: vscode.TextDocument, position: vscode.Position, newName: string, token: vscode.CancellationToken): Promise<vscode.WorkspaceEdit> {
        const result = await this.server.request("textDocument/rename", { ...locate(document, position), newName }, token, { report: true, interrupted: unanswered });
        if (!result) throw new Error("This element cannot be renamed.");
        return toWorkspaceEdit(result);
    }

    private async complete(document: vscode.TextDocument, position: vscode.Position, parameters: unknown, token: vscode.CancellationToken): Promise<{ result: any; late: boolean } | undefined> {
        const prefix = (): string | undefined => position.line < document.lineCount ? document.lineAt(position.line).text.slice(0, position.character) : undefined;
        const original = prefix();

        for (let attempt = 0; attempt < COMPLETION_ATTEMPTS; attempt++) {
            try {
                return { result: await this.server.request("textDocument/completion", parameters, token, { interrupted }), late: attempt > 0 };
            } catch {
                if (token.isCancellationRequested || !this.offers("completionProvider") || prefix() !== original) return undefined;
            }
        }

        return undefined;
    }

    private registerCompletion(options: any): vscode.Disposable {
        const { server } = this;
        const triggers: string[] = options.triggerCharacters || [];
        const originals = new WeakMap<vscode.CompletionItem, any>();

        return vscode.languages.registerCompletionItemProvider(this.selector, {
            provideCompletionItems: async (document, position, token, context) => {
                const known = !context.triggerCharacter || triggers.includes(context.triggerCharacter);

                const parameters = {
                    ...locate(document, position),
                    context: { triggerKind: known ? context.triggerKind + 1 : 1, triggerCharacter: known ? context.triggerCharacter : undefined }
                };

                const answer = await this.complete(document, position, parameters, token);
                if (!answer) return undefined;
                const { result, late } = answer;
                const defaults = result?.itemDefaults || {};
                const items: vscode.CompletionItem[] = [];

                for (const original of Array.isArray(result) ? result : result?.items || []) {
                    const item = toCompletion(original, defaults);
                    if (late) limitCompletion(item, position);
                    this.supplement.describe(item);
                    originals.set(item, { data: defaults.data, ...original });
                    items.push(item);
                }

                return new vscode.CompletionList(items, Boolean(result?.isIncomplete));
            },
            resolveCompletionItem: options.resolveProvider ? async (item, token) => {
                const original = originals.get(item);
                const result = original && await server.request("completionItem/resolve", original, token);
                if (!result) return item;
                item.detail = result.detail ?? item.detail;
                item.documentation = toText(result.documentation) ?? item.documentation;
                item.additionalTextEdits = result.additionalTextEdits?.map(toTextEdit) ?? item.additionalTextEdits;
                return item;
            } : undefined
        }, ...triggers);
    }
}
