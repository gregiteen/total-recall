import Foundation
import CoreWLAN

// Credentials enter exclusively through stdin; never print requests or OS errors.
struct Request: Decodable {
    let ssid: String
    let passphrase: String?
}

func associate() throws -> Bool {
    guard CommandLine.arguments.count == 2,
          let interface = CWWiFiClient.shared().interface(withName: CommandLine.arguments[1]) else { return false }
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard data.count <= 4096 else { return false }
    let request = try JSONDecoder().decode(Request.self, from: data)
    let ssidData = Data(request.ssid.utf8)
    guard !ssidData.isEmpty, ssidData.count <= 32 else { return false }
    let networks = try interface.scanForNetworks(withSSID: ssidData)
    let personal = request.passphrase != nil
    let candidates = networks.filter { network in
        guard network.ssidData == ssidData else { return false }
        if personal {
            if network.supportsSecurity(.wpa2Personal) { return true }
            if #available(macOS 10.15, *) {
                return network.supportsSecurity(.wpa3Personal)
            }
            return false
        }
        return network.supportsSecurity(.none)
    }
    guard let network = candidates.max(by: { $0.rssiValue < $1.rssiValue }) else { return false }
    try interface.associate(to: network, password: request.passphrase)
    return interface.ssidData() == ssidData
}

do {
    if try associate() {
        print("ASSOCIATED")
        exit(0)
    }
} catch {
    // Intentionally suppress potentially sensitive underlying errors.
}
exit(1)
