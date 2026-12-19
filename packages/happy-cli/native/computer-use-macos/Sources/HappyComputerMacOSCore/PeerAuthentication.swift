import Darwin
import Foundation

/// Authentication primitives for the local Unix-socket JSON-line bridge.
///
/// The bridge is only reachable by processes running under the same macOS user account
/// (`getpeereid` on the accepted socket) and every request must present the bearer token
/// loaded from the helper's environment. Token comparison is constant time so a local
/// process cannot learn the token byte by byte from response timing.
public enum PeerAuthentication {
    /// Effective UID/GID of the connected peer, or nil when the kernel cannot report them.
    public static func peerCredentials(of fileDescriptor: Int32) -> (uid: uid_t, gid: gid_t)? {
        var uid = uid_t(0)
        var gid = gid_t(0)
        guard getpeereid(fileDescriptor, &uid, &gid) == 0 else {
            return nil
        }
        return (uid, gid)
    }

    /// True only when the socket peer runs as the same user as this helper.
    public static func isSameUserPeer(fileDescriptor: Int32) -> Bool {
        guard let credentials = peerCredentials(of: fileDescriptor) else {
            return false
        }
        return credentials.uid == getuid()
    }

    /// Constant-time string comparison over UTF-8 bytes. Different lengths always fail.
    public static func constantTimeEquals(_ lhs: String?, _ rhs: String) -> Bool {
        guard let lhs else {
            return false
        }
        let left = Array(lhs.utf8)
        let right = Array(rhs.utf8)
        var difference = left.count ^ right.count
        let count = max(left.count, right.count)
        for index in 0..<count {
            let a = index < left.count ? left[index] : 0
            let b = index < right.count ? right[index] : 0
            difference |= Int(a ^ b)
        }
        return difference == 0
    }
}
