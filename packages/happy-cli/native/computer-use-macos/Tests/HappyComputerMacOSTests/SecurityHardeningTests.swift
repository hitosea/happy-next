import XCTest
@testable import HappyComputerMacOSCore

final class SecurityHardeningTests: XCTestCase {
    func testConstantTimeTokenComparison() {
        XCTAssertTrue(PeerAuthentication.constantTimeEquals("secret-token", "secret-token"))
        XCTAssertFalse(PeerAuthentication.constantTimeEquals("secret-token", "secret-tokeN"))
        XCTAssertFalse(PeerAuthentication.constantTimeEquals("secret", "secret-token"))
        XCTAssertFalse(PeerAuthentication.constantTimeEquals(nil, "secret-token"))
        XCTAssertFalse(PeerAuthentication.constantTimeEquals("", "secret-token"))
    }

    func testSecureFieldRedactionRolesAndSubroles() {
        XCTAssertTrue(SecureFieldRedaction.isSecureRoleOrSubrole(role: "AXSecureTextField", subrole: nil))
        XCTAssertTrue(
            SecureFieldRedaction.isSecureRoleOrSubrole(role: "AXTextField", subrole: "AXSecureTextField")
        )
        XCTAssertFalse(
            SecureFieldRedaction.isSecureRoleOrSubrole(role: "AXTextField", subrole: "AXStandardWindow")
        )
        XCTAssertEqual(
            SecureFieldRedaction.redactedValueIfSecure(role: "AXSecureTextField", subrole: nil),
            "[redacted]"
        )
        XCTAssertNil(
            SecureFieldRedaction.redactedValueIfSecure(role: "AXTextField", subrole: nil)
        )
    }
}
