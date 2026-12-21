import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";

test(
    "toolPreview extension point renders direct and nested codemode previews and opens the module sheet",
    { skip: findBrowser() === undefined ? "no Chromium installed" : false },
    async (t) => {
        const app = await openApp(scriptedModel());
        const extensionsDir = join(app.dataDir, "extensions");

        mkdirSync(join(extensionsDir, "demo-preview"), { recursive: true });
        writeFileSync(
            join(extensionsDir, "demo-preview.ts"),
            `/** Demo preview extension. */
export default function setup(_host, web) {
    web.client("demo-preview", { access: "view" });
}
`,
        );
        writeFileSync(
            join(extensionsDir, "demo-preview", "index.js"),
            `export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;

    pocket.sheet({
        id: "viewer",
        title: "Demo preview",
        component: ({ preview }) => html\`<div data-demo-preview=\${JSON.stringify(preview)}>
            Preview \${preview.kind}:\${preview.id}
        </div>\`,
    });
    pocket.toolPreview({
        id: "demo",
        kind: "demo.item",
        label: "Open demo",
        sheet: "viewer",
    });
}
`,
        );

        await app.setExtensionEnabled(owner(app), "demo-preview.ts", true);

        const session = await newSession(app);
        const handle = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const server = createServer((request, response) => {
            void handle(request, response);
        });
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "tool-preview-ui-")),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
            cleanUp();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        const codemodeDetails = {
            calls: [
                {
                    name: "make_demo",
                    status: "ok",
                    previews: [{ kind: "demo.item", id: "nested-1", label: "Inspect nested" }],
                },
                {
                    name: "make_demo",
                    status: "error",
                    previews: [{ kind: "demo.item", id: "failed-1" }],
                },
            ],
        };

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(UserEntry, session, {
                model: [{ role: "user", content: "Run demo", timestamp: Date.now() }],
            });
            const calls = ["make_demo", "codemode"];

            await tx.appendEntry(AssistantEntry, session, {
                model: [
                    fauxAssistantMessage(
                        calls.map((name) => fauxToolCall(name, {}, { id: name })),
                        { stopReason: "toolUse" },
                    ),
                ],
            });

            for (const name of calls) {
                await tx.appendEntry(ToolResultEntry, session, {
                    model: [
                        {
                            role: "toolResult",
                            toolCallId: name,
                            toolName: name,
                            isError: false,
                            timestamp: Date.now(),
                            content: [{ type: "text", text: "Done." }],
                            details:
                                name === "codemode"
                                    ? codemodeDetails
                                    : {
                                          previews: [
                                              { kind: "demo.item", id: "direct-1" },
                                              { kind: "unregistered.kind", id: "ignored-1" },
                                          ],
                                      },
                        },
                    ],
                    data: { diagnostics: [] },
                });
            }
        }, context);

        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const inPage = async <T>(body: string) => JSON.parse(await page.evaluate(body)) as T;
        const query = (expression: string) =>
            inPage<boolean>(`return JSON.stringify(Boolean(${expression}))`);
        const actions = `document.querySelectorAll('.ext-tool-preview')`;
        const wait = (predicate: string, label: string) =>
            until(() => query(predicate), label, 30_000);

        await page.setViewport({ width: 1100, height: 800, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${session}`);
        const activity = `document.querySelector('[data-part="activity-head"]')`;

        await wait(`${activity} || ${actions}.length`, "activity");
        await page.evaluate(`if (!${actions}.length) ${activity}.click()`);
        await wait(`${actions}.length === 2`, "two registered preview buttons");

        const labels = await inPage<string[]>(
            `return JSON.stringify([...${actions}].map((button) => button.textContent.trim()))`,
        );

        assert.deepEqual(labels, ["Open demo", "Inspect nested"]);

        await page.evaluate(`${actions}[0].click()`);
        await wait(`document.querySelector('[data-demo-preview]')`, "extension sheet opened");

        const payload = await inPage<{
            kind: string;
            id: string;
            conversationId: number;
            callId: string;
            toolName: string;
        }>(
            `return document.querySelector('[data-demo-preview]').getAttribute('data-demo-preview')`,
        );

        assert.deepEqual(payload, {
            kind: "demo.item",
            id: "direct-1",
            conversationId: session,
            callId: "make_demo",
            toolName: "make_demo",
        });
    },
);
