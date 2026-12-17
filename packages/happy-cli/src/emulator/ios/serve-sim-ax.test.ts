import { describe, expect, it } from 'vitest'
import { IosEmulatorError } from './errors'
import {
    normalizeServeSimAxTree,
    requestServeSimAccessibilityTree,
    sliceSurrogateSafe,
} from './serve-sim-ax'

describe('serve-sim accessibility tree normalization', () => {
    it('normalizes pixel frames to 0..1 coordinates against the first root screen frame', () => {
        const rawTree = [
            {
                role_description: 'application',
                type: 'Application',
                AXLabel: 'Settings',
                AXValue: '',
                AXUniqueId: 'com.apple.Preferences',
                enabled: true,
                frame: { x: 0, y: 0, width: 400, height: 800 },
                children: [
                    {
                        role_description: 'button',
                        type: 'Button',
                        AXLabel: 'Wi-Fi',
                        AXValue: 'On',
                        AXUniqueId: 'wifi-btn',
                        enabled: true,
                        frame: { x: 20, y: 100, width: 360, height: 44 },
                        children: [],
                    },
                    {
                        role_description: 'button',
                        type: 'Button',
                        AXLabel: 'Disabled Item',
                        enabled: false,
                        frame: { x: 100, y: 200, width: 200, height: 50 },
                    },
                ],
            },
        ]

        const normalized = normalizeServeSimAxTree(rawTree)
        expect(normalized).toEqual([
            {
                role: 'application',
                type: 'Application',
                label: 'Settings',
                value: '',
                id: 'com.apple.Preferences',
                enabled: true,
                frame: { x: 0, y: 0, width: 1, height: 1 },
                children: [
                    {
                        role: 'button',
                        type: 'Button',
                        label: 'Wi-Fi',
                        value: 'On',
                        id: 'wifi-btn',
                        enabled: true,
                        frame: { x: 0.05, y: 0.125, width: 0.9, height: 0.055 },
                        children: [],
                    },
                    {
                        role: 'button',
                        type: 'Button',
                        label: 'Disabled Item',
                        value: '',
                        enabled: false,
                        frame: { x: 0.25, y: 0.25, width: 0.5, height: 0.0625 },
                        children: [],
                    },
                ],
            },
        ])
    })

    it('handles offset root frames and zero-sized malformed roots safely', () => {
        const offsetTree = [
            {
                frame: { x: 10, y: 20, width: 200, height: 400 },
                children: [{ frame: { x: 60, y: 120, width: 100, height: 100 } }],
            },
        ]
        const normalizedOffset = normalizeServeSimAxTree(offsetTree)
        expect(normalizedOffset[0].children[0].frame).toEqual({
            x: 0.25,
            y: 0.25,
            width: 0.5,
            height: 0.25,
        })

        const malformed = [{ frame: { x: 0, y: 0, width: 0, height: 0 } }]
        const normalizedMalformed = normalizeServeSimAxTree(malformed)
        expect(normalizedMalformed[0].frame).toEqual({ x: 0, y: 0, width: 0, height: 0 })
    })

    it('enforces maxNodes cap and sets truncated flag on parent nodes', () => {
        const rawTree = [
            {
                AXLabel: 'Root',
                frame: { x: 0, y: 0, width: 100, height: 100 },
                children: [
                    { AXLabel: 'C1', frame: { x: 0, y: 0, width: 10, height: 10 } },
                    { AXLabel: 'C2', frame: { x: 10, y: 0, width: 10, height: 10 } },
                    { AXLabel: 'C3', frame: { x: 20, y: 0, width: 10, height: 10 } },
                ],
            },
        ]

        const capped = normalizeServeSimAxTree(rawTree, 3)
        expect(capped[0].children).toHaveLength(2)
        expect(capped[0].truncated).toBe(true)
    })
})

describe('requestServeSimAccessibilityTree', () => {
    it('fetches and normalizes AX JSON', async () => {
        const tree = await requestServeSimAccessibilityTree('http://127.0.0.1:9999/ax', {
            fetchFn: async () =>
                new Response(
                    JSON.stringify([
                        {
                            role_description: 'application',
                            AXLabel: 'Home',
                            frame: { x: 0, y: 0, width: 390, height: 844 },
                        },
                    ]),
                    { status: 200 }
                ),
        })
        expect(tree).toHaveLength(1)
        expect(tree[0].label).toBe('Home')
        expect(tree[0].frame).toEqual({ x: 0, y: 0, width: 1, height: 1 })
    })

    it('caps failed AX error bodies without splitting surrogate pairs (emojis)', async () => {
        expect(sliceSurrogateSafe(`${'a'.repeat(511)}😀rest`, 512)).toBe('a'.repeat(511))
        await expect(
            requestServeSimAccessibilityTree('http://127.0.0.1:9/ax', {
                fetchFn: async () => new Response(`${'a'.repeat(511)}😀rest`, { status: 500 }),
            })
        ).rejects.toThrow(`serve-sim AX request failed (500): ${'a'.repeat(511)}.`)
    })

    it('adds warmup hint on 503 and rejects invalid JSON or non-array trees', async () => {
        await expect(
            requestServeSimAccessibilityTree('http://127.0.0.1:9/ax', {
                fetchFn: async () => new Response('warming up', { status: 503 }),
            })
        ).rejects.toThrow(/Accessibility may still be warming up/)

        await expect(
            requestServeSimAccessibilityTree('http://127.0.0.1:9/ax', {
                fetchFn: async () => new Response('{not json', { status: 200 }),
            })
        ).rejects.toThrow(IosEmulatorError)

        await expect(
            requestServeSimAccessibilityTree('http://127.0.0.1:9/ax', {
                fetchFn: async () => new Response(JSON.stringify({ not: 'array' }), { status: 200 }),
            })
        ).rejects.toThrow(/invalid tree/)
    })
})
