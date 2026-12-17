/**
 * Error hierarchy for the iOS Simulator emulator backend.
 */

export type IosEmulatorErrorCode =
    | 'emulator_not_macos'
    | 'emulator_simctl_unavailable'
    | 'emulator_serve_sim_unavailable'
    | 'emulator_device_not_found'
    | 'emulator_no_active'
    | 'emulator_helper_failed'
    | 'emulator_input_blocked'
    | 'emulator_invalid_argument'
    | 'emulator_error'

export class IosEmulatorError extends Error {
    readonly code: IosEmulatorErrorCode

    constructor(code: IosEmulatorErrorCode, message: string, options?: { cause?: unknown }) {
        super(message, options)
        this.code = code
        this.name = 'IosEmulatorError'
    }
}

export const IOS_EMULATOR_MESSAGES = {
    requiresMacos: 'iOS Simulator requires macOS with Xcode Command Line Tools.',
    simctlUnavailable:
        'Xcode Simulator tools (`xcrun simctl`) are unavailable. Install full Xcode, open it once, then select it with `sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer`.',
    serveSimUnavailable:
        'serve-sim is unavailable. Install optional dependency `serve-sim` (macOS only) or ensure `serve-sim` is available on PATH.',
    noSimulatorsFound: 'No available iOS simulators found. Add one in Xcode Settings > Platforms.',
    serveSimNoEndpoints: 'serve-sim did not return stream endpoints.',
    serveSimEndpointUnreachable: 'serve-sim started but its stream endpoint is not reachable.',
    deviceHubInputBlocked:
        "Xcode's Device Hub has taken over input for this simulator, so taps and typing won't reach it. Quit Device Hub, then attach the simulator again.",
} as const
