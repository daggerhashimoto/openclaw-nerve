import CryptoKit
import Foundation
import Security

/// Opens push payloads sealed by Nerve (server/lib/native-push/crypto.ts):
/// AES-256-GCM, 12-byte nonce, 16-byte tag appended to the ciphertext, the
/// device id as associated data, base64url without padding on the wire.
enum PayloadCrypto {
    static let keyBytes = 32
    private static let nonceBytes = 12
    private static let tagBytes = 16

    enum CryptoError: Error {
        case badKey
        case badNonce
        case badCiphertext
        case badPlaintext
    }

    static func newKey() -> Data {
        var bytes = [UInt8](repeating: 0, count: keyBytes)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        precondition(status == errSecSuccess, "Secure random failed")
        return Data(bytes)
    }

    /// Throws when the key, device id or tag does not match.
    static func open(key: Data, deviceId: String, nonce: String, ciphertext: String) throws -> String {
        guard key.count == keyBytes else { throw CryptoError.badKey }
        guard let nonceData = Data(base64URLEncoded: nonce), nonceData.count == nonceBytes else {
            throw CryptoError.badNonce
        }
        guard let sealed = Data(base64URLEncoded: ciphertext), sealed.count >= tagBytes else {
            throw CryptoError.badCiphertext
        }

        let box = try AES.GCM.SealedBox(
            nonce: AES.GCM.Nonce(data: nonceData),
            ciphertext: sealed.dropLast(tagBytes),
            tag: sealed.suffix(tagBytes)
        )
        let opened = try AES.GCM.open(
            box,
            using: SymmetricKey(data: key),
            authenticating: Data(deviceId.utf8)
        )
        guard let text = String(data: opened, encoding: .utf8) else {
            throw CryptoError.badPlaintext
        }
        return text
    }
}
