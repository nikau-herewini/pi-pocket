export interface ToolPreviewDescriptor {
    kind: string;
    id: string;
    label?: string;
}

export function sanitizeToolPreviews(raw: unknown): ToolPreviewDescriptor[];
export function toolPreviewsOf(callName: string, result: unknown): ToolPreviewDescriptor[];
