/**
 * Validation and sanitization for generic tool-result preview descriptors (`details.previews`).
 * Browser modules register handlers for a `kind` through `pocket.toolPreview`.
 */

export type ToolPreviewDescriptor = {
    readonly kind: string;
    readonly id: string;
    readonly label?: string;
};

export const TOOL_PREVIEW_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const TOOL_PREVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const MAX_TOOL_PREVIEWS = 16;
export const MAX_TOOL_PREVIEW_LABEL = 64;

function cleanLabel(value: unknown): string | undefined {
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
export function sanitizeToolPreviews(raw: unknown): ToolPreviewDescriptor[] {
    if (!Array.isArray(raw)) {
        return [];
    }

    const out: ToolPreviewDescriptor[] = [];
    const seen = new Set<string>();

    for (const item of raw) {
        if (out.length >= MAX_TOOL_PREVIEWS) {
            break;
        }

        if (item === null || typeof item !== "object") {
            continue;
        }

        const { kind, id, label } = item as { kind?: unknown; id?: unknown; label?: unknown };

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
