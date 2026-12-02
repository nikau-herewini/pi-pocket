import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const state = { limited: true, answered: false };
let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

before(async () => {
    if (real.skip) {
        return;
    }

    // Only the session's own model is limited: another one is there to go on with.
    const model = scriptedModel((_context, _options, _faux, requestModel) => {
        if (state.limited && requestModel.id === "faux-1") {
            throw new Error("529 overloaded_error");
        }

        state.answered = true;

        return fauxAssistantMessage([fauxText(`answered by ${requestModel.id}`)]);
    });

    app = await openApp(model, undefined, undefined, { minWaitMs: 50, backoffMs: [60_000] });
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "limit-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the live line explains why Pi waits and has Retry now, which sends the request",
    real,
    async () => {
        const id = await newSession(app);
        const line = async () =>
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify(document.querySelector(".live-line")?.innerText ?? "")`,
                ),
            ) as string;

        await app.commands.submit(id, owner(app), { text: "hello", requestId: "w-1" });
        await until(() => app.limits.waitFor(Number(id)) !== undefined, "the wait");
        await page.navigate(`${base}/s/${id}`);
        await until(
            async () => /Waiting to retry.*faux is overloaded.*Retry now/s.test(await line()),
            "the live line",
            20_000,
        );

        // On a phone the line wraps: Retry now stays in the column, and the conversation does not scroll sideways.
        await page.setViewport(VIEWPORTS.mobile);

        const fits = JSON.parse(
            await page.evaluate(`
                const scroller = document.querySelector(".pane > .scroller");
                const retry = document.querySelector(".live-retry").getBoundingClientRect();

                return JSON.stringify(retry.right <= innerWidth && scroller.scrollWidth <= scroller.clientWidth);
            `),
        );

        assert.equal(
            fits,
            true,
            "Retry now is on screen and the conversation does not scroll sideways",
        );
        assert.equal(
            await page.evaluate(
                `return String(!!document.querySelector('[data-part="live-stop"]'))`,
            ),
            "true",
            "Stop is available on a phone",
        );

        state.limited = false;
        await page.click({ selector: ".live-retry" });
        await until(() => state.answered, "the answer");
    },
);

test("Switch model opens the picker, and a model picked there goes on at once", real, async () => {
    state.limited = true;
    state.answered = false;
    const id = await newSession(app);
    const wait = async () => app.limits.waitFor(Number(id)) !== undefined;
    const inPage = (script: string) => page.evaluate(script);

    await app.commands.submit(id, owner(app), { text: "switch me", requestId: "w-3" });
    await until(wait, "the wait");
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            (await inPage(
                `return String(!!document.querySelector('[data-part="live-switch-model"]'))`,
            )) === "true",
        "the Switch model button",
        20_000,
    );

    // On a phone the line wraps: the button stays in the column, and the conversation does not scroll sideways.
    await page.setViewport(VIEWPORTS.mobile);

    const fits = JSON.parse(
        await inPage(`
            const scroller = document.querySelector(".pane > .scroller");
            const button = document.querySelector('[data-part="live-switch-model"]').getBoundingClientRect();

            return JSON.stringify(button.right <= innerWidth && scroller.scrollWidth <= scroller.clientWidth);
        `),
    );

    assert.equal(fits, true, "Switch model is on screen, without sideways scrolling");

    // Opening and dismissing the picker changes nothing about the wait.
    await page.click({ selector: '[data-part="live-switch-model"]' });
    await until(
        async () =>
            (await inPage(`return String(!!document.querySelector(".pop-menu-row"))`)) === "true",
        "the model picker",
    );
    const marked = JSON.parse(
        await inPage(
            `return JSON.stringify([...document.querySelectorAll('.pop-menu-row[data-limited="true"]')].map((row) => row.textContent + " " + row.title))`,
        ),
    ) as string[];

    assert.equal(marked.length, 1, "only the model the wait holds is marked");
    assert.match(marked[0]!, /faux-1 .*limited now/);
    await page.press("Escape");
    await until(
        async () =>
            (await inPage(`return String(!document.querySelector(".pop-menu-row"))`)) === "true",
        "the picker to close",
    );
    assert.ok(await wait(), "the wait is still there");

    // The picker's other choice goes on with the run. A tap a moment after the sheet closed is let go, as the app
    // does for an impatient second tap: a person takes longer.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await page.click({ selector: '[data-part="live-switch-model"]' });
    await until(
        async () =>
            (await inPage(`return String(!!document.querySelector(".pop-menu-row"))`)) === "true",
        "the model picker again",
    );
    await inPage(`
        [...document.querySelectorAll(".pop-menu-row")].find((each) => each.textContent.includes("faux-2")).click();

        return "null";
    `);
    await until(async () => !(await wait()), "the wait to end");
    await until(() => state.answered, "the answer");

    const replies = (await app.transcripts.allEntries(id, false)).filter(
        (entry) => entry.kind === "assistant",
    );

    assert.equal(replies.at(-1)?.model, "faux-2", "the answer came from the model picked");
});

test("Stop cancels a retry wait on a phone", real, async () => {
    state.limited = true;
    const id = await newSession(app);

    await app.commands.submit(id, owner(app), { text: "stop me", requestId: "w-2" });
    await until(() => app.limits.waitFor(Number(id)) !== undefined, "the wait");
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            (await page.evaluate(`return !!document.querySelector('[data-part="live-stop"]')`)) ===
            "true",
        "the Stop button",
        20_000,
    );
    await page.click({ selector: '[data-part="live-stop"]' });
    await until(() => app.limits.waitFor(Number(id)) === undefined, "the wait ends");
});
