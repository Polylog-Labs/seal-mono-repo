// Prints "file<TAB>payload" for each image, read with Apple's Vision framework.
import Foundation
import Vision

for path in CommandLine.arguments.dropFirst() {
  let request = VNDetectBarcodesRequest()
  request.symbologies = [.qr]
  try? VNImageRequestHandler(url: URL(fileURLWithPath: path)).perform([request])
  let payload = request.results?.first?.payloadStringValue ?? ""
  print("\(URL(fileURLWithPath: path).lastPathComponent)\t\(payload)")
}
