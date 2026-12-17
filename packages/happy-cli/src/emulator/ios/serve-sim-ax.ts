/**
 * Accessibility tree fetching and normalization for `serve-sim`'s `/ax` HTTP endpoint.
 *
 * Normalizes pixel frames against the first root's screen bounds into 0..1 coordinates
 * ready for `tap`, `swipe`, and `gesture`, while enforcing a node cap to keep output bounded.
 */

import { IosEmulatorError } from './errors'
import type { NormalizedAxFrame, NormalizedAxNode } from './types'

const AX_REQUEST_TIMEOUT_MS = 5_000
const MAX_ERROR_BODY_LENGTH = 512
export const DEFAULT_MAX_AX_NODES = 500

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function numeric(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function readFrame(value: unknown): NormalizedAxFrame {
    const frame = asRecord(value)
    return {
        x: numeric(frame.x),
        y: numeric(frame.y),
        width: numeric(frame.width),
        height: numeric(frame.height),
    }
}

/**
 * Falls back to a unit screen so a malformed or empty root never divides by zero.
 */
function resolveScreenFrame(roots: unknown[]): NormalizedAxFrame {
    const first = readFrame(asRecord(roots[0]).frame)
    return first.width > 0 && first.height > 0 ? first : { x: 0, y: 0, width: 1, height: 1 }
}

function round4(value: number): number {
    return Math.round(value * 10_000) / 10_000
}

function normalizeFrame(frame: NormalizedAxFrame, screen: NormalizedAxFrame): NormalizedAxFrame {
    return {
        x: round4((frame.x - screen.x) / screen.width),
        y: round4((frame.y - screen.y) / screen.height),
        width: round4(frame.width / screen.width),
        height: round4(frame.height / screen.height),
    }
}

function normalizeNode(
    raw: unknown,
    screen: NormalizedAxFrame,
    budget: { remaining: number }
): NormalizedAxNode {
    budget.remaining -= 1
    const node = asRecord(raw)
    const rawChildren = Array.isArray(node.children) ? node.children : []
    const children: NormalizedAxNode[] = []
    for (const child of rawChildren) {
        if (budget.remaining <= 0) {
            break
        }
        children.push(normalizeNode(child, screen, budget))
    }

    const normalized: NormalizedAxNode = {
        role: asString(node.role_description) || asString(node.role),
        type: asString(node.type),
        label: asString(node.AXLabel) || asString(node.label),
        value: asString(node.AXValue) || asString(node.value),
        enabled: node.enabled !== false,
        frame: normalizeFrame(readFrame(node.frame), screen),
        children,
    }
    const uniqueId = asString(node.AXUniqueId) || asString(node.id)
    if (uniqueId) {
        normalized.id = uniqueId
    }
    if (children.length < rawChildren.length) {
        normalized.truncated = true
    }
    return normalized
}

export function normalizeServeSimAxTree(
    roots: unknown[],
    maxNodes = DEFAULT_MAX_AX_NODES
): NormalizedAxNode[] {
    const screen = resolveScreenFrame(roots)
    const budget = { remaining: Math.max(1, maxNodes) }
    const normalized: NormalizedAxNode[] = []
    for (const root of roots) {
        if (budget.remaining <= 0) {
            break
        }
        normalized.push(normalizeNode(root, screen, budget))
    }
    return normalized
}

/**
 * Slices a string to at most `maxCodeUnits` UTF-16 code units without splitting
 * a UTF-16 surrogate pair (e.g. an emoji right at the boundary).
 */
export function sliceSurrogateSafe(text: string, maxCodeUnits: number): string {
    if (maxCodeUnits <= 0) {
        return ''
    }
    if (text.length <= maxCodeUnits) {
        return text
    }
    const lastCodeUnit = text.charCodeAt(maxCodeUnits - 1)
    // High surrogate range: 0xD800..0xDBFF
    const end = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxCodeUnits - 1 : maxCodeUnits
    return text.slice(0, end)
}

export interface RequestAxTreeOptions {
    fetchFn?: typeof fetch
    timeoutMs?: number
    maxNodes?: number
}

export async function requestServeSimAccessibilityTree(
    axUrl: string,
    options: RequestAxTreeOptions = {}
): Promise<NormalizedAxNode[]> {
    const fetchFn = options.fetchFn ?? globalThis.fetch
    const timeoutMs = options.timeoutMs ?? AX_REQUEST_TIMEOUT_MS

    try {
        const response = await fetchFn(axUrl, {
            signal: AbortSignal.timeout(timeoutMs),
        })
        const body = await response.text()
        if (!response.ok) {
            const detail = sliceSurrogateSafe(body, MAX_ERROR_BODY_LENGTH) || response.statusText
            const retry =
                response.status === 503 ? ' Accessibility may still be warming up; retry.' : ''
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `serve-sim AX request failed (${response.status}): ${detail}.${retry}`
            )
        }

        let tree: unknown
        try {
            tree = JSON.parse(body)
        } catch {
            throw new IosEmulatorError('emulator_error', 'serve-sim AX returned invalid JSON.')
        }

        if (
            !Array.isArray(tree) ||
            tree.some((node) => typeof node !== 'object' || node === null || Array.isArray(node))
        ) {
            throw new IosEmulatorError('emulator_error', 'serve-sim AX returned an invalid tree.')
        }

        return normalizeServeSimAxTree(tree, options.maxNodes)
    } catch (error) {
        if (error instanceof IosEmulatorError) {
            throw error
        }
        const detail =
            error instanceof Error && error.name === 'TimeoutError'
                ? 'request timed out'
                : error instanceof Error
                  ? error.message
                  : 'unknown request failure'
        throw new IosEmulatorError('emulator_helper_failed', `Unable to read serve-sim AX: ${detail}`, {
            cause: error,
        })
    }
}
