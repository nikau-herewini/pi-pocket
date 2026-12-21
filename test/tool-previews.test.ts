import assert from "node:assert/strict";
import test from "node:test";
import { MAX_TOOL_PREVIEWS, sanitizeToolPreviews } from "../src/server/tool-previews.ts";
import { toolPreviewsOf } from "../web/tool-previews.js";

test("sanitizeToolPreviews keeps valid unique descriptors and drops invalid ones", () => {
    const longLabel = "x".repeat(80);
    const out = sanitizeToolPreviews([
        { kind: "glb", id: "abc123", label: "  My\nModel\t" },
        { kind: "glb", id: "abc123", label: "Duplicate" },
        { kind: "x.cad.step", id: "item:1_2-3.step", label: longLabel },
        { kind: "UPPER", id: "ok" },
        { kind: "glb", id: "../escape" },
        { kind: "glb", id: "has space" },
        null,
        "nope",
    ]);

    assert.deepEqual(out, [
        { kind: "glb", id: "abc123", label: "My Model" },
        { kind: "x.cad.step", id: "item:1_2-3.step", label: `${"x".repeat(63)}…` },
    ]);
});

test("sanitizeToolPreviews caps the number of descriptors per call", () => {
    const many = Array.from({ length: MAX_TOOL_PREVIEWS + 5 }, (_, index) => ({
        kind: "glb",
        id: `item-${index}`,
    }));

    assert.equal(sanitizeToolPreviews(many).length, MAX_TOOL_PREVIEWS);
});

test("toolPreviewsOf extracts direct and nested codemode previews while ignoring errors", () => {
    const direct = { kind: "glb", id: "direct-1" };
    const nested = { kind: "geojson", id: "map-1", label: "Show map" };
    const failed = { kind: "glb", id: "failed-1" };
    const codemodeDetails = {
        calls: [
            { name: "make_map", status: "ok", previews: [nested] },
            { name: "make_map", status: "ok", previews: [nested] },
            { name: "make_glb", status: "error", previews: [failed] },
            { name: "make_glb", status: "ok", previews: [{ kind: "BAD", id: "x" }] },
        ],
    };

    assert.deepEqual(toolPreviewsOf("make_glb", { details: { previews: [direct] } }), [direct]);
    assert.deepEqual(
        toolPreviewsOf("make_glb", { isError: true, details: { previews: [direct] } }),
        [],
    );
    assert.deepEqual(toolPreviewsOf("codemode", { details: codemodeDetails }), [nested]);
    assert.deepEqual(toolPreviewsOf("other", { details: codemodeDetails }), []);
});
