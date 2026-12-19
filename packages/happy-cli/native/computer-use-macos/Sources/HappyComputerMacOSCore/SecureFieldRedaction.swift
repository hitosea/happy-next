import Foundation

/// Central policy for password and other secure text controls.
///
/// macOS exposes password fields as `AXSecureTextField` (usually through the subrole, and
/// for some toolkits directly as the role). Their real value must never be returned in a
/// rendered snapshot, focused-element summary, or verification preview.
public enum SecureFieldRedaction {
    public static let placeholder = "[redacted]"

    public static let secureRoles: Set<String> = [
        "AXSecureTextField",
        "AXSecureTextArea",
    ]

    public static let secureSubroles: Set<String> = [
        "AXSecureTextField",
        "AXSecureTextSubrole",
        "AXPasswordField",
    ]

    public static func isSecureRoleOrSubrole(role: String?, subrole: String?) -> Bool {
        if let role, secureRoles.contains(role) {
            return true
        }
        if let subrole, secureSubroles.contains(subrole) {
            return true
        }
        return false
    }

    /// Checks explicit AX secure roles/subroles first, then descriptive metadata that
    /// toolkits use when they implement a password field with a plain text role.
    public static func shouldRedact(
        role: String?,
        subrole: String?,
        roleDescription: String? = nil,
        title: String? = nil,
        description: String? = nil,
        placeholder: String? = nil
    ) -> Bool {
        if isSecureRoleOrSubrole(role: role, subrole: subrole) {
            return true
        }
        let haystack = [
            role ?? "",
            subrole ?? "",
            roleDescription ?? "",
            title ?? "",
            description ?? "",
            placeholder ?? "",
        ].joined(separator: " ").lowercased()
        return haystack.contains("secure") ||
            haystack.contains("password") ||
            haystack.contains("passcode") ||
            haystack.contains("verification code") ||
            haystack.contains("one-time code")
    }

    /// Returns the redacted value string for a secure element, or nil for a normal control.
    public static func redactedValueIfSecure(
        role: String?,
        subrole: String?,
        roleDescription: String? = nil,
        title: String? = nil,
        description: String? = nil,
        placeholder: String? = nil
    ) -> String? {
        shouldRedact(
            role: role,
            subrole: subrole,
            roleDescription: roleDescription,
            title: title,
            description: description,
            placeholder: placeholder
        ) ? placeholder : nil
    }
}
