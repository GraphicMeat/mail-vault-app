// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

// MailVault patch (see README.md): the view always fills its superview, and the preview rotates
// with the device through AVCaptureDevice.RotationCoordinator (iOS 17+), or from this view's own
// window scene on older systems. Upstream sized the view to the screen at launch and read the
// orientation from UIApplication.shared.windows, which left the preview half-width and 90° off on
// a foldable or resized scene.

import AVFoundation
import UIKit

class CameraView: UIView {
  var videoPreviewLayer: AVCaptureVideoPreviewLayer?
  private var rotationCoordinator: AnyObject?
  private var rotationObservation: NSKeyValueObservation?

  func interfaceOrientationToVideoOrientation(_ orientation: UIInterfaceOrientation)
    -> AVCaptureVideoOrientation
  {
    switch orientation {
    case UIInterfaceOrientation.portrait:
      return AVCaptureVideoOrientation.portrait
    case UIInterfaceOrientation.portraitUpsideDown:
      return AVCaptureVideoOrientation.portraitUpsideDown
    case UIInterfaceOrientation.landscapeLeft:
      return AVCaptureVideoOrientation.landscapeLeft
    case UIInterfaceOrientation.landscapeRight:
      return AVCaptureVideoOrientation.landscapeRight
    default:
      return AVCaptureVideoOrientation.portrait
    }
  }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    fillSuperview()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    fillSuperview()
    if let sublayers = self.layer.sublayers {
      for layer in sublayers {
        layer.frame = self.bounds
      }
    }
    applyInterfaceOrientation()
  }

  /// The webview's container can be any size (split view, a folding screen, a resized scene).
  private func fillSuperview() {
    guard let superview = self.superview else { return }
    if self.frame != superview.bounds {
      self.frame = superview.bounds
    }
  }

  /// Pre-iOS 17 only: the coordinator owns the angle once it exists.
  private func applyInterfaceOrientation() {
    if rotationCoordinator != nil { return }
    guard let connection = self.videoPreviewLayer?.connection,
      let interfaceOrientation = self.window?.windowScene?.interfaceOrientation
    else { return }
    if connection.isVideoOrientationSupported {
      connection.videoOrientation = interfaceOrientationToVideoOrientation(interfaceOrientation)
    }
  }

  func addPreviewLayer(_ previewLayer: AVCaptureVideoPreviewLayer?, device: AVCaptureDevice?) {
    guard let previewLayer = previewLayer else { return }
    previewLayer.videoGravity = AVLayerVideoGravity.resizeAspectFill
    fillSuperview()
    previewLayer.frame = self.bounds
    self.layer.addSublayer(previewLayer)
    self.videoPreviewLayer = previewLayer

    if #available(iOS 17.0, *), let device = device {
      let coordinator = AVCaptureDevice.RotationCoordinator(
        device: device, previewLayer: previewLayer)
      rotationCoordinator = coordinator
      applyRotationAngle(coordinator.videoRotationAngleForHorizonLevelPreview)
      rotationObservation = coordinator.observe(
        \.videoRotationAngleForHorizonLevelPreview, options: [.new]
      ) { [weak self] _, change in
        guard let angle = change.newValue else { return }
        DispatchQueue.main.async { self?.applyRotationAngle(angle) }
      }
    } else {
      applyInterfaceOrientation()
    }
  }

  @available(iOS 17.0, *)
  private func applyRotationAngle(_ angle: CGFloat) {
    guard let connection = self.videoPreviewLayer?.connection,
      connection.isVideoRotationAngleSupported(angle)
    else { return }
    connection.videoRotationAngle = angle
  }

  func removePreviewLayer() {
    rotationObservation?.invalidate()
    rotationObservation = nil
    rotationCoordinator = nil
    if self.videoPreviewLayer != nil {
      self.videoPreviewLayer!.removeFromSuperlayer()
      self.videoPreviewLayer = nil
    }
  }
}
