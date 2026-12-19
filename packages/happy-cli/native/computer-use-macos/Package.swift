// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "HappyComputerMacOS",
    platforms: [
        // Keep equal to MACOS_DEPLOYMENT_TARGET, the helper's LSMinimumSystemVersion (#20418).
        .macOS("13.4")
    ],
    products: [
        .library(
            name: "HappyComputerMacOSCore",
            targets: ["HappyComputerMacOSCore"]
        ),
        .executable(
            name: "happy-computer-macos",
            targets: ["happy-computer-macos"]
        )
    ],
    targets: [
        .target(
            name: "HappyComputerMacOSCore",
            path: "Sources/HappyComputerMacOSCore"
        ),
        .executableTarget(
            name: "happy-computer-macos",
            dependencies: ["HappyComputerMacOSCore"],
            path: "Sources/HappyComputerMacOS"
        ),
        .testTarget(
            name: "HappyComputerMacOSTests",
            dependencies: ["HappyComputerMacOSCore"],
            path: "Tests/HappyComputerMacOSTests"
        )
    ]
)
