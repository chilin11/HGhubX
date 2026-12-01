HGhubX owned-video experimental display pipeline

Runtime: ONNX Runtime 1.29.0 QNN EP, Qualcomm QNN runtime 2.42.0 (only HTP V79 libraries bundled).
Qualcomm AI Model Hub License was accepted by the project user. Original license text is included.
ONNX Runtime upstream MIT license is included.

Model: AOT-GAN, Qualcomm AI Hub Models v0.66.0 floating ONNX asset.
Source: https://qaihub-public-assets.s3.us-west-2.amazonaws.com/qai-hub-models/models/aotgan/releases/v0.66.0/aotgan-onnx-float.zip
The local derived aotgan-256-htp16 changes static input size and rewrites variance calculations for FP16 safety.
These changes are implemented in tools/wm-models/build_models.py, not an official 256-pixel checkpoint.
The checkpoint is trained in the CelebA-HQ face domain; no general video quality guarantee is made.

The current researchmm/AOT-GAN-for-Inpainting upstream LICENSE (Apache-2.0) is included verbatim.
Historical local model metadata calls the upstream license MIT; that label is not a legal verification.
Weight-specific redistribution conditions and training-data implications must be reviewed before public release.
This diagnostic build is not a production release or a legal determination.

License texts retrieved from:
https://raw.githubusercontent.com/researchmm/AOT-GAN-for-Inpainting/master/LICENSE
https://raw.githubusercontent.com/microsoft/onnxruntime/main/LICENSE
