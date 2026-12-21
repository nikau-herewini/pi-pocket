// Generic tool-result preview descriptors (`details.previews`) and the handlers browser modules register via
// `pocket.toolPreview`. `extension-ui.js` fills in the lookup and `transcript-activity.js` asks it; neither imports
// the other. No imports, so Node tests it directly.

export const TOOL_PREVIEW_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const TOOL_PREVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const MAX_TOOL_PREVIEWS = 16;
export const MAX_TOOL_PREVIEW_LABEL = 64;

let find = () => undefined;
const listeners = new Set();

function cleanLabel(value) {
    if (typeof value !== "string") {
        return undefined;
    }

    const trimmed = value.replace(/[\r\n\t]+/g, " ").trim();

    if (trimmed === "") {
        return undefined;
    }

    return trimmed.length > MAX_TOOL_PREVIEW_LABEL
        ? `${trimmed.slice(0, MAX_TOOL_PREVIEW_LABEL - 1)}…`
        : trimmed;
}

/** Extract valid, deduplicated preview descriptors from untrusted tool details. */
export function sanitizeToolPreviews(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }

    const out = [];
    const seen = new Set();

    for (const item of raw) {
        if (out.length >= MAX_TOOL_PREVIEWS) {
            break;
        }

        if (item === null || typeof item !== "object") {
            continue;
        }

        const { kind, id, label } = item;

        if (
            typeof kind !== "string" ||
            !TOOL_PREVIEW_KIND.test(kind) ||
            typeof id !== "string" ||
            !TOOL_PREVIEW_ID.test(id)
        ) {
            continue;
        }

        const key = `${kind}\0${id}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        const clean = cleanLabel(label);

        out.push(clean === undefined ? { kind, id } : { kind, id, label: clean });
    }

    return out;
}

/** Collect all valid preview descriptors from a direct tool result or a `codemode` call list. */
export function toolPreviewsOf(callName, result) {
    const details = result?.details;
    const out = [];
    const seen = new Set();

    const addFrom = (raw) => {
        for (const item of sanitizeToolPreviews(raw)) {
            if (out.length >= MAX_TOOL_PREVIEWS) {
                return;
            }

            const key = `${item.kind}\0${item.id}`;

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            out.push(item);
        }
    };

    if (!result?.isError) {
        addFrom(details?.previews);
    }

    if (callName === "codemode" && Array.isArray(details?.calls)) {
        for (const nested of details.calls) {
            if (nested?.status === "ok") {
                addFrom(nested.previews);
            }
        }
    }

    return out;
}

/** `lookup(kind)` returns the handler registered by a live browser module for `kind`, or undefined. */
export function setToolPreviews(lookup) {
    find = lookup;
}

export const toolPreviewOf = (kind) => find(String(kind));

/** A module added, updated, or removed a `toolPreview` handler: tool call steps draw again. */
export function toolPreviewsChanged() {
    for (const listener of [...listeners]) {
        listener();
    }
}

export function onToolPreviews(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}
